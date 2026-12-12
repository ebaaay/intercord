defmodule Intercord.Gateway.LabStore do
  @moduledoc """
  Single-node store for the Retro Games lab only. Each DETS row contains
  both the nonce reservation and the message. Only the latest page per
  channel is cached, rebuilt from the same rows on restart.
  """

  use GenServer

  @page_size 50
  @window_ms 10_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  def latest_message_ids, do: call(:latest_message_ids)
  def messages(channel), do: call({:messages, channel})
  def post(channel, nonce, content), do: call({:post, channel, nonce, content})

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
      recent: %{},
      sent: [],
      limit: Keyword.get(opts, :limit, 10)
    }

    restored =
      :dets.foldl(
        fn
          {{^origin, channel, _nonce}, order, message}, acc ->
            remember(acc, channel, order, message)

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
    latest = Map.new(state.recent, fn {channel, [{_, message} | _]} -> {channel, message.id} end)
    {:reply, {:ok, latest}, state}
  end

  def handle_call({:messages, channel}, _from, state) do
    messages = Map.get(state.recent, channel, []) |> Enum.reverse() |> Enum.map(&elem(&1, 1))
    {:reply, {:ok, messages}, state}
  end

  def handle_call({:post, channel, nonce, content}, _from, state) do
    # Only one community and one authenticated author exist in this adapter.
    key = {state.origin, channel, nonce}

    case :dets.lookup(state.table, key) do
      [{^key, _, %{content: ^content} = message}] -> {:reply, {:ok, message}, state}
      [{^key, _, _}] -> {:reply, {:error, :conflict}, state}
      [] -> append(state, key, channel, content)
      {:error, _} -> {:reply, {:error, :service_unavailable}, state}
    end
  end

  defp append(state, key, channel, content) do
    now = System.monotonic_time(:millisecond)
    sent = Enum.filter(state.sent, &(&1 > now - @window_ms))

    if length(sent) >= state.limit do
      {:reply, {:error, :too_many_requests}, state}
    else
      order = state.sequence + 1

      message = %{
        id: "guest-#{order}",
        authorId: "guest",
        content: content,
        createdAt: DateTime.utc_now() |> DateTime.truncate(:millisecond) |> DateTime.to_iso8601()
      }

      with :ok <- :dets.insert(state.table, {key, order, message}),
           :ok <- :dets.sync(state.table) do
        state = remember(%{state | sent: [now | sent]}, channel, order, message)
        {:reply, {:ok, message}, state}
      else
        # Reopen the store before accepting a retry after a failed sync.
        {:error, _} -> {:stop, :shutdown, {:error, :service_unavailable}, state}
      end
    end
  end

  defp remember(state, channel, order, message) do
    page =
      [{order, message} | Map.get(state.recent, channel, [])]
      |> Enum.sort(:desc)
      |> Enum.take(@page_size)

    %{state | sequence: max(order, state.sequence), recent: Map.put(state.recent, channel, page)}
  end
end
