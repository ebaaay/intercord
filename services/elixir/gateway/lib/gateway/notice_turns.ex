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

  The turn goes round the channels in which someone waits, and within a channel
  round the members. So a busy channel costs another one about one check in each
  round, however many people watch it, and the sockets of one member only wait
  for each other. A socket that has just named a channel goes ahead of the
  others, but at most every second time, in a round of its own.
  """

  use GenServer

  alias Intercord.Gateway.MemberStore

  # A check takes the worker about 8 ms and the read that follows a notice about
  # as much. With this pause both together leave it more than half of its time.
  @pause_ms 25

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  Have the calling socket's channel checked once for `who`, the sign-in and its
  member. The answer is the message `{:notice_checked, channel, result, began}`
  with the result of the worker's command and the monotonic time at which the
  check began. Ask again only after it.
  """
  def ask(kind, who, channel) when kind in [:answer, :notice],
    do: GenServer.cast(__MODULE__, {:ask, self(), kind, who, channel})

  @doc """
  Check this channel instead, if the check has not begun. With `nil` the turn is
  not used, and the answer is `{:notice_checked, nil, :unused, began}`.
  """
  def change(channel), do: GenServer.cast(__MODULE__, {:change, self(), channel})

  # `asked` has the sockets that wait. `places` has the place in the round of
  # each channel, and of each member in a channel: the lowest number is next.
  @impl true
  def init(_), do: {:ok, %{asked: %{}, places: %{}, number: 0, last: :notice, check: nil, resting: false}}

  @impl true
  def handle_cast({:ask, pid, kind, who, channel}, state),
    do: {:noreply, state |> join(pid, kind, who, channel) |> next()}

  def handle_cast({:change, pid, channel}, state) do
    case Map.pop(state.asked, pid) do
      {nil, _} -> {:noreply, state}
      {%{who: who}, asked} -> {:noreply, join(%{state | asked: asked}, pid, :answer, who, channel)}
    end
  end

  @impl true
  def handle_info({ref, result}, %{check: {%{ref: ref}, pid, channel, began}} = state) do
    Process.demonitor(ref, [:flush])
    send(pid, {:notice_checked, channel, result, began})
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

  defp join(%{number: number} = state, pid, kind, who, channel) do
    turn = %{kind: kind, who: who, channel: channel, number: number}
    places = Enum.reduce(keys(turn), state.places, &Map.put_new(&2, &1, number))
    %{state | asked: Map.put(state.asked, pid, turn), places: places, number: number + 1}
  end

  defp next(%{check: nil, resting: false, asked: asked} = state) when asked != %{} do
    preferred = if state.last == :answer, do: :notice, else: :answer

    {pid, turn} =
      Enum.min_by(asked, fn {_, turn} ->
        [channel, member] = Enum.map(keys(turn), &state.places[&1])
        {turn.kind != preferred, channel, member, turn.number}
      end)

    if Process.alive?(pid),
      do: check(state, pid, turn),
      else: next(%{state | asked: Map.filter(asked, fn {pid, _} -> Process.alive?(pid) end)})
  end

  defp next(state), do: state

  # The channel and its member go to the end of their rounds. A place is
  # forgotten when nobody waits for it.
  defp check(%{number: number} = state, pid, %{channel: channel, who: {sign_in, _}} = turn) do
    command = %{op: "channel_read", session: sign_in, channel: channel}
    asked = Map.delete(state.asked, pid)
    waiting = for {_, turn} <- asked, key <- keys(turn), do: key
    places = state.places |> Map.merge(Map.new(keys(turn), &{&1, number})) |> Map.take(waiting)
    check = {Task.async(fn -> MemberStore.request(command) end), pid, channel, now()}
    %{state | asked: asked, places: places, number: number + 1, last: turn.kind, check: check}
  end

  defp keys(%{kind: kind, channel: channel, who: {_, member}}), do: [{kind, channel}, {kind, channel, member}]

  defp now, do: System.monotonic_time()
end
