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

  Turns go in order of asking. A socket that has just named a channel goes ahead
  of the others, but at most every second time, so nobody can hold up the notices
  by changing channels.
  """

  use GenServer

  alias Intercord.Gateway.MemberStore

  # A check takes the worker about 8 ms and the read that follows a notice about
  # as much. With this pause both together leave it more than half of its time.
  @pause_ms 25

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc """
  Have the calling socket's channel checked once. The answer is the message
  `{:notice_checked, channel, result}` with the result of the worker's command.
  Ask again only after it.
  """
  def ask(kind, session, channel) when kind in [:answer, :notice],
    do: GenServer.cast(__MODULE__, {:ask, kind, self(), {session, channel}})

  @doc """
  Check this channel instead, if the check has not begun. With `nil` the turn is
  not used, and the answer is `{:notice_checked, nil, :unused}`.
  """
  def change(channel), do: GenServer.cast(__MODULE__, {:change, self(), channel})

  @impl true
  def init(_),
    do: {:ok, %{answer: :queue.new(), notice: :queue.new(), asked: %{}, last: :notice, check: nil, resting: false}}

  @impl true
  def handle_cast({:ask, kind, pid, wish}, state) do
    state = Map.update!(state, kind, &:queue.in(pid, &1))
    {:noreply, next(put_in(state.asked[pid], wish))}
  end

  def handle_cast({:change, pid, channel}, state) do
    case state.asked do
      %{^pid => {session, _}} -> {:noreply, put_in(state.asked[pid], {session, channel})}
      _ -> {:noreply, state}
    end
  end

  @impl true
  def handle_info({ref, result}, %{check: {%{ref: ref}, pid, channel}} = state) do
    Process.demonitor(ref, [:flush])
    send(pid, {:notice_checked, channel, result})
    Process.send_after(self(), :rested, @pause_ms)
    {:noreply, %{state | check: nil, resting: true}}
  end

  def handle_info(:rested, state), do: {:noreply, next(%{state | resting: false})}
  def handle_info(_, state), do: {:noreply, state}

  defp next(%{check: nil, resting: false} = state) do
    order = if state.last == :answer, do: [:notice, :answer], else: [:answer, :notice]

    case Enum.find(order, &(not :queue.is_empty(state[&1]))) do
      nil ->
        state

      kind ->
        {{:value, pid}, rest} = :queue.out(state[kind])
        {{session, channel}, asked} = Map.pop!(state.asked, pid)
        state = %{state | kind => rest, asked: asked}

        cond do
          # The socket closed, or no longer wants anything. That costs no pause.
          not Process.alive?(pid) ->
            next(state)

          channel == nil ->
            send(pid, {:notice_checked, nil, :unused})
            next(state)

          true ->
            command = %{op: "channel_read", session: session, channel: channel}
            %{state | last: kind, check: {Task.async(fn -> MemberStore.request(command) end), pid, channel}}
        end
    end
  end

  defp next(state), do: state
end
