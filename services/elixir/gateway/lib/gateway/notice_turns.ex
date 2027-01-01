defmodule Intercord.Gateway.NoticeTurns do
  @moduledoc """
  A hard limit on the permission checks for live message notices.

  One message can concern every connected client, and each needs its own check by
  the one storage worker that also serves all requests. So sockets wait here for
  a turn. This process makes one check at a time for them, and after each check
  comes a pause, whatever the number of clients. A slow worker therefore gets
  fewer checks, not a queue.

  A socket never holds a turn itself. It may have much else to do, or a client
  that no longer reads, and all others would wait for it.

  Turns go in rounds. In one round each channel gets at most one turn, and so
  does each member. So a busy channel costs another one about one check in each
  round, however many people watch it, and so does one member, however many
  sockets and channels they have. What is left over waits for the next round.

  A member's first waiting socket belongs to the present round, the second to the
  one after it, and so on. The lowest round goes first, then the order of asking.
  Whatever is lowest can always go at the start of a round, so nobody starves.

  A socket that has just named a channel goes ahead of the others, but at most
  every second time, in rounds of its own.
  """

  use GenServer

  alias Intercord.Gateway.MemberStore

  # A check takes the worker about 8 ms and the read that follows a notice about
  # as much. With this pause both together leave it more than half of its time.
  @pause_ms 25

  def start_link(_opts), do: GenServer.start_link(__MODULE__, :shared, name: __MODULE__)

  @doc """
  Have the calling socket's channel, or `{:thread, id}` for a private thread,
  checked once for `who`, the sign-in and its
  member. The answer is the message `{:notice_checked, channel, result, began}`
  with the result of the worker's command and the monotonic time at which the
  check began. Ask again only after it.
  """
  def ask(kind, who, channel) when kind in [:answer, :notice],
    do: GenServer.cast(__MODULE__, {:ask, self(), kind, who, channel})

  @doc """
  Have the worker say once whether `who` may post in this channel. This question
  waits beside the socket's other one. The answer is `{:post_checked, channel,
  result, began}`.
  """
  def ask_post(who, channel), do: GenServer.cast(__MODULE__, {:ask, {self(), :post}, :notice, who, channel})

  @doc """
  Check this channel instead, if the check has not begun. With `nil` the turn is
  not used, and the answer is `{:notice_checked, nil, :unused, began}`.

  A socket has one open change at a time. Until that is read, a later one only
  replaces the channel in it.
  """
  def change(channel) do
    cond do
      :ets.insert_new(__MODULE__, {self(), channel}) -> GenServer.cast(__MODULE__, {:change, self()})
      :ets.update_element(__MODULE__, self(), {2, channel}) -> :ok
      # It was read just now.
      true -> change(channel)
    end
  end

  # `asked` has the sockets that wait, as `pid` or `{pid, :post}`. `rounds` has, for each kind, the number of
  # the present round and the channels and members that had their turn in it.
  @impl true
  def init(shared) do
    if shared, do: :ets.new(__MODULE__, [:named_table, :public, write_concurrency: true])
    rounds = %{answer: {0, MapSet.new()}, notice: {0, MapSet.new()}}
    {:ok, %{asked: %{}, rounds: rounds, number: 0, last: :notice, check: nil, resting: false}}
  end

  @impl true
  def handle_cast({:ask, pid, kind, who, channel}, state),
    do: {:noreply, state |> join(pid, kind, who, channel) |> next()}

  def handle_cast({:change, pid}, state) do
    case :ets.take(__MODULE__, pid) do
      [{_, channel}] -> handle_cast({:change, pid, channel}, state)
      [] -> {:noreply, state}
    end
  end

  def handle_cast({:change, pid, channel}, state) do
    case Map.pop(state.asked, pid) do
      {nil, _} -> {:noreply, state}
      {%{who: who}, asked} -> {:noreply, join(%{state | asked: asked}, pid, :answer, who, channel)}
    end
  end

  @impl true
  def handle_info({ref, result}, %{check: {%{ref: ref}, asker, channel, began}} = state) do
    Process.demonitor(ref, [:flush])

    case asker do
      {pid, :post} -> send(pid, {:post_checked, channel, result, began})
      pid -> send(pid, {:notice_checked, channel, result, began})
    end

    Process.send_after(self(), :rested, @pause_ms)
    {:noreply, %{state | check: nil, resting: true}}
  end

  def handle_info(:rested, state), do: {:noreply, next(%{state | resting: false})}
  def handle_info(_, state), do: {:noreply, state}

  # Nothing to check costs neither a turn nor a pause.
  defp join(state, pid, _, _, nil) do
    send(pid, {:notice_checked, nil, :unused, now()})
    state
  end

  defp join(%{number: number} = state, pid, kind, {_, member} = who, channel) do
    {round, _} = state.rounds[kind]
    mine = for {_, %{kind: ^kind, who: {_, ^member}, round: round}} <- state.asked, do: round + 1
    turn = %{kind: kind, who: who, channel: channel, round: Enum.max([round | mine]), number: number}
    %{state | asked: Map.put(state.asked, pid, turn), number: number + 1}
  end

  defp next(%{check: nil, resting: false, asked: asked} = state) when asked != %{} do
    preferred = if state.last == :answer, do: :notice, else: :answer
    kinds = for {_, turn} <- asked, uniq: true, do: turn.kind
    kind = if preferred in kinds, do: preferred, else: hd(kinds)
    waiting = for {_, %{kind: ^kind}} = entry <- asked, do: entry
    {round, served} = state.rounds[kind]

    case Enum.reject(waiting, fn {_, turn} -> Enum.any?(keys(turn), &(&1 in served)) end) do
      [] ->
        next(put_in(state.rounds[kind], {round + 1, MapSet.new()}))

      free ->
        {pid, turn} = Enum.min_by(free, fn {_, turn} -> {turn.round, turn.number} end)

        if waits?(pid),
          do: check(state, pid, turn),
          else: next(%{state | asked: Map.filter(asked, fn {pid, _} -> waits?(pid) end)})
    end
  end

  defp next(state), do: state

  defp check(state, pid, %{kind: kind, channel: channel, who: {sign_in, _}} = turn) do
    command = command(sign_in, channel)
    command = if match?({_, :post}, pid), do: Map.put(command, :post, true), else: command
    {round, served} = state.rounds[kind]
    check = {Task.async(fn -> command |> MemberStore.check() |> seen(channel) end), pid, channel, now()}
    rounds = %{state.rounds | kind => {round, MapSet.union(served, MapSet.new(keys(turn)))}}
    %{state | asked: Map.delete(state.asked, pid), rounds: rounds, last: kind, check: check}
  end

  defp command(sign_in, {:thread, thread}), do: %{op: "thread_members", session: sign_in, thread: thread}
  defp command(sign_in, channel), do: %{op: "channel_read", session: sign_in, channel: channel}

  # Whoever gets the list of its members sees the thread.
  defp seen({:ok, %{"members" => _}}, {:thread, _}), do: {:ok, %{}}
  defp seen({:ok, _}, {:thread, _}), do: {:error, 503}
  defp seen(result, _), do: result

  defp waits?({pid, :post}), do: Process.alive?(pid)
  defp waits?(pid), do: Process.alive?(pid)

  defp keys(%{channel: channel, who: {_, member}}), do: [{:channel, channel}, {:member, member}]

  defp now, do: System.monotonic_time()
end
