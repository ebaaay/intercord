defmodule Intercord.Gateway.LabStore do
  @moduledoc """
  Single-node store for the Retro Games lab only. Each nonce row contains
  both the original request fingerprint and the current message or tombstone.
  An ordered index of live message keys per channel is rebuilt on restart.
  """

  use GenServer
  use Intercord.Gateway.Redacted

  alias Intercord.Gateway.{DiscordHistory, LiveFeed, Retro}

  @page_size 50
  @window_ms 10_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  def latest_message_ids, do: call(:latest_message_ids)
  def messages(channel, before \\ nil), do: call({:messages, channel, before})

  def post(channel, nonce, content, reply_to \\ nil),
    do: call({:post, channel, nonce, content, reply_to})

  def edit(channel, id, content), do: call({:change, channel, id, {:edit, content}})
  def delete(channel, id), do: call({:change, channel, id, :delete})

  def discord_write(channel, fixtures, target, action),
    do: call({:discord_write, channel, fixtures, target, action})

  defp call(request) do
    GenServer.call(__MODULE__, request)
  catch
    :exit, _ -> {:error, :service_unavailable}
  end

  @impl true
  def init(opts) do
    path = Keyword.fetch!(opts, :path)
    origin = Keyword.fetch!(opts, :origin)
    File.mkdir_p!(Path.dirname(path))
    {:ok, table} = :dets.open_file(__MODULE__, file: String.to_charlist(path), type: :set)

    state = %{
      table: table,
      origin: origin,
      sequence: 0,
      index: %{},
      discord_ids: %{},
      local_ids: %{},
      last_discord_id: nil,
      sent: [],
      limit: Keyword.get(opts, :limit, 10)
    }

    {restored, timestamps} =
      :dets.foldl(
        fn
          {{^origin, _, _} = key, order, message}, acc ->
            # Existing lab rows predate edits and store the original message.
            restore(acc, key, order, message)

          {{^origin, _, _} = key, order, message, _hash}, acc ->
            restore(acc, key, order, message)

          {{:deleted_creation_time, ^origin, order}, created_at}, {acc, times} ->
            {acc, Map.put(times, order, {created_at, true})}

          _, acc ->
            acc
        end,
        {state, %{}},
        table
      )

    # DETS has no iteration order. Replaying the sequence preserves IDs even
    # when multiple posts share a millisecond or the system clock moved back.
    restored =
      Enum.reduce(Enum.sort(timestamps), restored, fn {order, {created_at, deleted}}, acc ->
        assign_id(acc, order, created_at, deleted)
      end)

    {:ok, restored}
  end

  defp restore({state, times}, key, order, message) do
    time = {message && message.createdAt, is_nil(message)}
    {index(state, key, order, message), Map.put_new(times, order, time)}
  end

  defp assign_id(state, order, created_at, deleted) do
    id = DiscordHistory.next_guest_id(created_at, state.last_discord_id)
    local = message_id(order)
    ids = Map.put(state.discord_ids, local, {id, deleted})
    reverse = Map.put(state.local_ids, Integer.to_string(id), local)
    %{state | discord_ids: ids, local_ids: reverse, last_discord_id: id}
  end

  @impl true
  def terminate(_reason, state), do: :dets.close(state.table)

  @impl true
  def handle_call(:latest_message_ids, _from, state) do
    latest =
      Map.new(state.index, fn {channel, tree} ->
        {order, _} = :gb_trees.largest(tree)
        {channel, message_id(order)}
      end)

    {:reply, {:ok, latest}, state}
  end

  def handle_call({:messages, channel, before}, _from, state) do
    tree = Map.get(state.index, channel, :gb_trees.empty())

    result =
      with {:ok, messages} <- page(state, tree, before, []) do
        keys = Enum.flat_map(messages, &[&1.id, &1[:replyTo]])
        {:ok, messages, Map.take(state.discord_ids, keys)}
      end

    {:reply, result, state}
  end

  # Resolve IDs and capture the acknowledgement in the same call as the write.
  # A retry can refer to a deleted parent or a row outside the recent page.
  def handle_call({:discord_write, channel, fixtures, target, action}, _from, state) do
    id = local_id(state, fixtures, target)

    if target && is_nil(id) do
      {:reply, {:error, :not_found}, state}
    else
      request =
        case action do
          {:post, nonce, content} -> {:post, channel, nonce, content, id}
          change -> {:change, channel, id, change}
        end

      case write(request, state) do
        {:reply, {:ok, row}, updated} ->
          ids = Map.take(updated.discord_ids, [row.id, row[:replyTo]])
          {:reply, {:ok, row, ids}, updated}

        error ->
          error
      end
    end
  end

  def handle_call(request, _from, state), do: write(request, state)

  defp local_id(_state, _fixtures, nil), do: nil

  defp local_id(state, fixtures, wire) do
    state.local_ids[wire] ||
      Enum.find_value(fixtures, fn {local, {id, _}} ->
        if Integer.to_string(id) == wire, do: local
      end)
  end

  defp write({:post, channel, nonce, content, reply_to}, state) do
    # Only one community and one authenticated author exist in this adapter.
    key = {state.origin, channel, nonce}
    hash = fingerprint(content, reply_to)

    case fetch(state.table, key) do
      {:ok, _, nil, ^hash} ->
        {:reply, {:error, 410}, state}

      {:ok, _, message, ^hash} ->
        {:reply, {:ok, message}, state}

      {:ok, _, _, _} ->
        {:reply, {:error, :conflict}, state}

      :missing ->
        if is_nil(reply_to) or target(state, channel, reply_to) != nil do
          order = state.sequence + 1

          message = %{
            id: message_id(order),
            authorId: "guest",
            content: content,
            createdAt: timestamp()
          }

          message = if reply_to, do: Map.put(message, :replyTo, reply_to), else: message
          persist(state, key, order, message, hash)
        else
          {:reply, {:error, :not_found}, state}
        end

      :unavailable ->
        {:reply, {:error, :service_unavailable}, state}
    end
  end

  defp write({:change, channel, id, action}, state) do
    case target(state, channel, id) do
      :fixture ->
        {:reply, {:error, :forbidden}, state}

      nil ->
        {:reply, {:error, :not_found}, state}

      key ->
        case fetch(state.table, key) do
          {:ok, order, %{authorId: "guest", id: ^id} = message, hash} ->
            updated =
              case action do
                :delete -> nil
                {:edit, content} -> Map.merge(message, %{content: content, editedAt: timestamp()})
              end

            persist(state, key, order, updated, hash, message.createdAt)

          _ ->
            {:reply, {:error, :service_unavailable}, state}
        end
    end
  end

  defp message_id(order), do: "guest-#{order}"

  defp timestamp,
    do: DateTime.utc_now() |> DateTime.truncate(:millisecond) |> DateTime.to_iso8601()

  defp fingerprint(content, reply_to) do
    :crypto.hash(:sha256, :erlang.term_to_binary({content, reply_to}))
  end

  defp fetch(table, key) do
    case :dets.lookup(table, key) do
      [{^key, order, message, hash}] -> {:ok, order, message, hash}
      [{^key, order, message}] -> {:ok, order, message, fingerprint(message.content, nil)}
      [] -> :missing
      {:error, _} -> :unavailable
    end
  end

  defp target(state, channel, "guest-" <> suffix = id) when byte_size(suffix) <= 20 do
    with {order, ""} <- Integer.parse(suffix),
         ^id <- message_id(order),
         {:ok, tree} <- Map.fetch(state.index, channel),
         {:value, key} <- :gb_trees.lookup(order, tree) do
      key
    else
      _ -> nil
    end
  end

  defp target(_state, channel, id) do
    if Enum.any?(Retro.messages(channel), &(&1.id == id)), do: :fixture
  end

  defp page(state, tree, before, messages) do
    if length(messages) == @page_size or :gb_trees.is_empty(tree) do
      {:ok, messages}
    else
      {order, key, rest} = :gb_trees.take_largest(tree)

      # Skip newer rows in memory before reading any message bodies from DETS.
      if before && elem(Map.fetch!(state.discord_ids, message_id(order)), 0) >= before do
        page(state, rest, before, messages)
      else
        case fetch(state.table, key) do
          {:ok, ^order, %{} = message, _} -> page(state, rest, before, [message | messages])
          _ -> {:error, :service_unavailable}
        end
      end
    end
  end

  defp persist(state, key, order, message, hash, created_at \\ nil) do
    now = System.monotonic_time(:millisecond)
    sent = Enum.filter(state.sent, &(&1 > now - @window_ms))

    if length(sent) >= state.limit do
      {:reply, {:error, :too_many_requests}, state}
    else
      row = {key, order, message, hash}

      # Keep the nonce row readable by older builds. A separate timestamp
      # survives deletion without retaining the content of the parent.
      rows =
        if message,
          do: [row],
          else: [row, {{:deleted_creation_time, state.origin, order}, created_at}]

      with :ok <- :dets.insert(state.table, rows),
           :ok <- :dets.sync(state.table) do
        state =
          cond do
            order > state.sequence ->
              assign_id(state, order, message.createdAt, false)

            is_nil(message) ->
              update_in(state.discord_ids[message_id(order)], &put_elem(&1, 1, true))

            true ->
              state
          end

        # Publish in store order only after sync. Nonce replays skip persist.
        {_, channel, _} = key

        kind =
          cond do
            is_nil(message) -> :delete
            order > state.sequence -> :create
            true -> :update
          end

        previous = newest(state.index[channel])
        state = index(%{state | sent: [now | sent]}, key, order, message)
        LiveFeed.publish(channel, kind, newest(state.index[channel]) != previous)
        {:reply, {:ok, message || %{id: message_id(order)}}, state}
      else
        # Reopen the store before accepting a retry after a failed sync.
        {:error, _} -> {:stop, :shutdown, {:error, :service_unavailable}, state}
      end
    end
  end

  defp newest(nil), do: nil
  defp newest(tree), do: elem(:gb_trees.largest(tree), 0)

  defp index(state, {_, channel, _} = key, order, message) do
    tree = Map.get(state.index, channel, :gb_trees.empty())

    tree =
      if message, do: :gb_trees.enter(order, key, tree), else: :gb_trees.delete_any(order, tree)

    index =
      if :gb_trees.is_empty(tree),
        do: Map.delete(state.index, channel),
        else: Map.put(state.index, channel, tree)

    %{state | sequence: max(order, state.sequence), index: index}
  end
end
