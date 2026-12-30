defmodule Intercord.Gateway.UnreadFeed do
  @moduledoc """
  Tells members that a channel has a new message, as `{:unread, channel, message}`
  to the sockets that asked for it.

  One message can concern everybody who is online. The storage worker answers for
  up to 256 sign-ins at once which of them may read the channel, and nobody else
  hears of it. A channel is asked about at most once a second, and only one
  question is open at a time. Messages that arrive meanwhile are one notice, of the
  newest. A question without a clear answer sends nothing: clients also read the
  directory now and then.
  """

  use GenServer

  alias Intercord.Gateway.MemberStore

  @batch 256
  @rest_ms 1_000
  # As in `NoticeTurns`, so that a large community leaves the worker time.
  @pause_ms 25
  @max_waiting 200

  @type scope :: {origin :: String.t(), community :: String.t()}

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Send the calling socket the notices of its sign-in."
  @spec follow(scope, sign_in :: String.t(), member :: String.t()) :: :ok
  def follow(scope, sign_in, member),
    do: GenServer.cast(__MODULE__, {:follow, self(), {scope, sign_in, member}})

  @doc "The author has read their own message, so their devices hear nothing."
  @spec publish(scope, channel :: String.t(), message :: String.t(), author :: String.t()) :: :ok
  def publish(scope, channel, message, author),
    do: GenServer.cast(__MODULE__, {:publish, {scope, channel}, message, author})

  @impl true
  def init(_), do: {:ok, %{sockets: %{}, waiting: %{}, resting: MapSet.new(), number: 0, check: nil}}

  @impl true
  def handle_cast({:follow, pid, who}, state) do
    if not is_map_key(state.sockets, pid), do: Process.monitor(pid)
    {:noreply, put_in(state.sockets[pid], who)}
  end

  def handle_cast({:publish, key, message, author}, state) do
    {number, newest, by} = Map.get(state.waiting, key, {state.number, message, author})

    if map_size(state.waiting) < @max_waiting or is_map_key(state.waiting, key) do
      entry = if sequence(message) >= sequence(newest), do: {number, message, author}, else: {number, newest, by}
      {:noreply, next(%{state | waiting: Map.put(state.waiting, key, entry), number: state.number + 1})}
    else
      {:noreply, state}
    end
  end

  @impl true
  def handle_info({ref, result}, %{check: %{ref: ref} = check} = state) do
    Process.demonitor(ref, [:flush])
    {_, channel} = check.key

    with {:ok, %{"allowed" => allowed} = reply} when map_size(reply) == 1 and is_list(allowed) <- result,
         true <- length(allowed) == length(check.asked) and Enum.all?(allowed, &is_boolean/1) do
      for {{_, pids}, true} <- Enum.zip(check.asked, allowed), pid <- pids, do: send(pid, {:unread, channel, check.message})
      Process.send_after(self(), :next_batch, @pause_ms)
      {:noreply, %{state | check: %{check | ref: nil}}}
    else
      _ -> {:noreply, finish(state)}
    end
  end

  def handle_info(:next_batch, %{check: %{batches: []}} = state), do: {:noreply, finish(state)}
  def handle_info(:next_batch, %{check: check} = state), do: {:noreply, %{state | check: ask(check)}}
  def handle_info({:rested, key}, state), do: {:noreply, next(update_in(state.resting, &MapSet.delete(&1, key)))}
  def handle_info({:DOWN, _, :process, pid, _}, state), do: {:noreply, %{state | sockets: Map.delete(state.sockets, pid)}}
  def handle_info(_, state), do: {:noreply, state}

  defp finish(%{check: %{key: key}} = state) do
    Process.send_after(self(), {:rested, key}, @rest_ms)
    next(%{state | check: nil, resting: MapSet.put(state.resting, key)})
  end

  defp next(%{check: nil} = state) do
    ready = Enum.reject(state.waiting, fn {key, _} -> key in state.resting end)

    case Enum.min_by(ready, fn {_, {number, _, _}} -> number end, fn -> nil end) do
      nil ->
        state

      {{scope, _} = key, {_, message, author}} ->
        state = %{state | waiting: Map.delete(state.waiting, key)}

        # A sign-in can have several sockets, and one answer is enough for them.
        listeners =
          for {pid, {^scope, sign_in, member}} <- state.sockets, member != author, reduce: %{} do
            asked -> Map.update(asked, sign_in, [pid], &[pid | &1])
          end

        case Enum.chunk_every(listeners, @batch) do
          [] -> next(state)
          batches -> %{state | check: ask(%{key: key, message: message, batches: batches})}
        end
    end
  end

  defp next(state), do: state

  defp ask(%{key: {_, channel}, batches: [batch | rest]} = check) do
    command = %{op: "channel_readers", channel: channel, sessions: Enum.map(batch, &elem(&1, 0))}
    task = Task.async(fn -> MemberStore.request(command) end)
    Map.merge(check, %{ref: task.ref, asked: batch, batches: rest})
  end

  defp sequence("msg-" <> number), do: String.to_integer(number)
end
