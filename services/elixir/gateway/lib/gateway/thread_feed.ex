defmodule Intercord.Gateway.ThreadFeed do
  @moduledoc """
  Tells the members of a private thread that it has a new message, or that they
  were added, as `{:thread, thread, channel, message}` to the sockets that asked.

  Nobody else may learn that the thread exists. So the worker first says who is in
  it, with the sign-in of whoever wrote, and then which sign-ins of those people may
  read the channel. An unclear answer sends nothing. Moderators who see the thread
  without being in it hear nothing here, as in Discord.

  A thread is asked about at most once a second, and one question is open at a
  time. What happens meanwhile is one notice, with the newest message.
  """

  use GenServer

  alias Intercord.Gateway.Member.ThreadMembers
  alias Intercord.Gateway.MemberStore

  @batch 256
  @rest_ms 1_000
  # As in `NoticeTurns`, so that others get their turn with the worker.
  @pause_ms 25
  @max_waiting 200

  @type scope :: {origin :: String.t(), community :: String.t()}

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Send the calling socket the notices of its sign-in."
  @spec follow(scope, sign_in :: String.t(), member :: String.t()) :: :ok
  def follow(scope, sign_in, member), do: GenServer.cast(__MODULE__, {:follow, self(), {scope, sign_in, member}})

  @doc """
  Announce `{:message, id, author}` or `{:added, member}`. `sign_in` belongs to
  whoever did it, and is not a bearer: an old one would end the sign-in.
  """
  def publish(scope, thread, channel, sign_in, event),
    do: GenServer.cast(__MODULE__, {:publish, {scope, thread}, channel, sign_in, event})

  @impl true
  def init(_), do: {:ok, %{sockets: %{}, waiting: %{}, resting: MapSet.new(), number: 0, check: nil}}

  @impl true
  def handle_cast({:follow, pid, who}, state) do
    if not is_map_key(state.sockets, pid), do: Process.monitor(pid)
    {:noreply, put_in(state.sockets[pid], who)}
  end

  def handle_cast({:publish, key, channel, sign_in, event}, state) do
    if map_size(state.waiting) < @max_waiting or is_map_key(state.waiting, key) do
      new = %{number: state.number, message: nil, authors: [], added: []}
      entry = state.waiting |> Map.get(key, new) |> Map.merge(%{channel: channel, sign_in: sign_in}) |> add(event)
      {:noreply, next(%{state | waiting: Map.put(state.waiting, key, entry), number: state.number + 1})}
    else
      {:noreply, state}
    end
  end

  defp add(entry, {:added, member}), do: %{entry | added: [member | entry.added]}

  defp add(entry, {:message, id, author}),
    do: %{entry | message: newest(entry.message, id), authors: Enum.uniq([author | entry.authors])}

  defp newest(nil, id), do: id
  defp newest(old, id), do: Enum.max_by([old, id], fn "fmsg-" <> number -> String.to_integer(number) end)

  @impl true
  def handle_info({ref, pids}, %{check: {%{ref: ref}, {_, thread} = key, entry}} = state) do
    Process.demonitor(ref, [:flush])
    for pid <- pids, do: send(pid, {:thread, thread, entry.channel, entry.message})
    Process.send_after(self(), {:rested, key}, @rest_ms)
    Process.send_after(self(), :next, @pause_ms)
    {:noreply, %{state | check: :pause, resting: MapSet.put(state.resting, key)}}
  end

  def handle_info(:next, state), do: {:noreply, next(%{state | check: nil})}
  def handle_info({:rested, key}, state), do: {:noreply, next(update_in(state.resting, &MapSet.delete(&1, key)))}
  def handle_info({:DOWN, _, :process, pid, _}, state), do: {:noreply, %{state | sockets: Map.delete(state.sockets, pid)}}
  def handle_info(_, state), do: {:noreply, state}

  defp next(%{check: nil} = state) do
    ready = Enum.reject(state.waiting, fn {key, _} -> key in state.resting end)

    case Enum.min_by(ready, fn {_, entry} -> entry.number end, fn -> nil end) do
      nil ->
        state

      {{scope, thread} = key, entry} ->
        state = %{state | waiting: Map.delete(state.waiting, key)}
        sockets = for {pid, {^scope, sign_in, member}} <- state.sockets, concerns?(entry, member), do: {pid, sign_in, member}

        if sockets == [],
          do: next(state),
          else: %{state | check: {Task.async(fn -> readers(thread, entry, sockets) end), key, entry}}
    end
  end

  defp next(state), do: state

  # Whoever wrote everything in this notice knows it.
  defp concerns?(entry, member),
    do: member in entry.added or (entry.message != nil and entry.authors != [member])

  defp readers(thread, entry, sockets) do
    with {:ok, reply} <- MemberStore.check(%{op: "thread_members", session: entry.sign_in, thread: thread}),
         true <- ThreadMembers.valid?(reply) do
      inside = MapSet.new(reply["members"], & &1["id"])

      # A sign-in can have several sockets, and one answer is enough for them.
      for({pid, sign_in, member} <- sockets, member in inside, do: {sign_in, pid})
      |> Enum.group_by(&elem(&1, 0), &elem(&1, 1))
      |> Enum.chunk_every(@batch)
      |> Enum.flat_map(&allowed(&1, entry.channel))
    else
      _ -> []
    end
  end

  defp allowed(batch, channel) do
    case MemberStore.request(%{op: "channel_readers", channel: channel, sessions: Enum.map(batch, &elem(&1, 0))}) do
      {:ok, %{"allowed" => allowed}} when is_list(allowed) and length(allowed) == length(batch) ->
        for {{_, pids}, true} <- Enum.zip(batch, allowed), pid <- pids, do: pid

      _ ->
        []
    end
  end
end
