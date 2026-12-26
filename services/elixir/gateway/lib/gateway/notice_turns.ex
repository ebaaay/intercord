defmodule Intercord.Gateway.NoticeTurns do
  @moduledoc """
  A hard limit on the permission checks for live message notices.

  One message can concern every connected client, and each needs its own check by
  the one storage worker that also serves all requests. So sockets wait here for
  a turn. Only one checks at a time, and after each check comes a pause, whatever
  the number of clients. A slow worker therefore gets fewer checks, not a queue.

  Turns go in order of asking. A socket that has just named a channel goes ahead
  of the others, but at most every second time, so nobody can hold up the notices
  by changing channels.
  """

  use GenServer

  # A check takes the worker about 8 ms and the read that follows a notice about
  # as much. With this pause both together leave it more than half of its time.
  @pause_ms 25

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  @doc "Ask for one turn. It arrives as the message `:notice_turn`."
  def ask(kind) when kind in [:answer, :notice], do: GenServer.cast(__MODULE__, {:ask, kind, self()})

  @doc "End the turn. One that was not used costs no pause."
  def done(used?), do: GenServer.cast(__MODULE__, {:done, self(), used?})

  @impl true
  def init(_), do: {:ok, %{answer: :queue.new(), notice: :queue.new(), last: :notice, turn: nil, pause: nil}}

  @impl true
  def handle_cast({:ask, kind, pid}, state), do: {:noreply, state |> Map.update!(kind, &:queue.in(pid, &1)) |> next()}

  def handle_cast({:done, pid, used?}, %{turn: {pid, ref}} = state) do
    Process.demonitor(ref, [:flush])
    pause = if used?, do: Process.send_after(self(), :paused, @pause_ms)
    {:noreply, next(%{state | turn: nil, pause: pause})}
  end

  def handle_cast({:done, _, _}, state), do: {:noreply, state}

  @impl true
  def handle_info(:paused, state), do: {:noreply, next(%{state | pause: nil})}

  # The socket closed, before its turn or during it.
  def handle_info({:DOWN, ref, :process, _, _}, %{turn: {_, ref}} = state),
    do: {:noreply, next(%{state | turn: nil})}

  def handle_info(_, state), do: {:noreply, state}

  defp next(%{turn: nil, pause: nil} = state) do
    order = if state.last == :answer, do: [:notice, :answer], else: [:answer, :notice]

    case Enum.find(order, &(not :queue.is_empty(state[&1]))) do
      nil ->
        state

      kind ->
        {{:value, pid}, rest} = :queue.out(state[kind])
        ref = Process.monitor(pid)
        send(pid, :notice_turn)
        %{state | kind => rest, last: kind, turn: {pid, ref}}
    end
  end

  defp next(state), do: state
end
