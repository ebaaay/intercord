defmodule Intercord.Gateway.LabStore do
  @moduledoc """
  Single-node store for the Retro Games lab only. Each DETS row contains
  both the original request fingerprint and the current message or tombstone.
  An ordered index of live message keys per channel is rebuilt on restart.
  """

  use GenServer

  alias Intercord.Gateway.Retro

  @page_size 50
  @window_ms 10_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  def latest_message_ids, do: call(:latest_message_ids)
  def messages(channel), do: call({:messages, channel})

  def post(channel, nonce, content, reply_to \\ nil),
    do: call({:post, channel, nonce, content, reply_to})

  def edit(channel, id, content), do: call({:change, channel, id, {:edit, content}})
  def delete(channel, id), do: call({:change, channel, id, :delete})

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
      sent: [],
      limit: Keyword.get(opts, :limit, 10)
    }

    restored =
      :dets.foldl(
        fn
          {{^origin, _, _} = key, order, message}, acc ->
            # Existing lab rows predate edits and store the original message.
            index(acc, key, order, message)

          {{^origin, _, _} = key, order, message, _hash}, acc ->
            index(acc, key, order, message)

          _, acc ->
            acc
        end,
        state,
        table
      )

    {:ok, restored}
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

  def handle_call({:messages, channel}, _from, state) do
    tree = Map.get(state.index, channel, :gb_trees.empty())
    {:reply, page(state.table, tree, []), state}
  end

  def handle_call({:post, channel, nonce, content, reply_to}, _from, state) do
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

  def handle_call({:change, channel, id, action}, _from, state) do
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

            persist(state, key, order, updated, hash)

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

  defp page(table, tree, messages) do
    if length(messages) == @page_size or :gb_trees.is_empty(tree) do
      {:ok, messages}
    else
      {order, key, rest} = :gb_trees.take_largest(tree)

      case fetch(table, key) do
        {:ok, ^order, %{} = message, _} -> page(table, rest, [message | messages])
        _ -> {:error, :service_unavailable}
      end
    end
  end

  defp persist(state, key, order, message, hash) do
    now = System.monotonic_time(:millisecond)
    sent = Enum.filter(state.sent, &(&1 > now - @window_ms))

    if length(sent) >= state.limit do
      {:reply, {:error, :too_many_requests}, state}
    else
      with :ok <- :dets.insert(state.table, {key, order, message, hash}),
           :ok <- :dets.sync(state.table) do
        state = index(%{state | sent: [now | sent]}, key, order, message)
        {:reply, {:ok, message || %{id: message_id(order)}}, state}
      else
        # Reopen the store before accepting a retry after a failed sync.
        {:error, _} -> {:stop, :shutdown, {:error, :service_unavailable}, state}
      end
    end
  end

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
