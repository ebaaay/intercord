defmodule Intercord.Gateway.UploadSlots do
  @moduledoc """
  Admission limits for expensive member requests.

  One upload has up to 12 MiB of JSON, and the gateway and the worker hold
  several copies of it. Without a limit, one member who sends many at once uses
  up the memory of a small host. The requests of others then wait too long, and
  a worker that is started again has forgotten every session.

  A slot is taken in two steps, both before the body is read:

    1. `take/1` counts per session, so a flood is refused without asking the
       worker about each request.
    2. `admit/1` counts per member and in total, once the worker has named the
       member. A stranger never takes a place that counts for others.

  `release/0` gives the slot back when the response is sent. A slot also ends
  with its connection process, so a client that disconnects frees it. A
  connection that holds one for too long is closed.

  Guild snapshots have a limit of their own. A member gets one every two seconds.
  All members together get one at a time, and after each comes a pause of three
  times as long as it took, whatever its size and however slow the machine is.

  Whoever comes too early hears when to come back and gets a numbered place, so
  that not all come back at once. A member with a place goes ahead of those who
  ask for the first time or again, and of those with a later place. One who does
  not come back holds up the next ones only for a short time.
  """

  use GenServer

  @per_member 2
  @total 4
  # The two waits for the worker, the body and the response fit in this.
  @max_ms 90_000
  # Long enough for most uploads that are ahead.
  @wait_ms 2_000
  @busy {:error, {:rate_limited, @wait_ms, false}}
  # The pause after a snapshot, as a multiple of the time that it took.
  @rest 3
  # How far apart the times are that members get: one snapshot with its pause, by
  # the last one. The limit is for these times only, the pause itself has none.
  @spacing_ms 100..2_000
  # The pause after a reader that died. The worker may still have its command.
  @lost_ms 5_000
  # How long a member who was given a time may be late.
  @late_ms 5_000

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Take a slot for this process, or say when to try again."
  def take(session), do: call({:take, self(), session})

  @doc "Count the slot of this process for its member as well."
  def admit(member), do: call({:admit, self(), member})

  @doc """
  Let this process read a guild snapshot for an authenticated member, or say when
  to try again. After `:ok` call `snapshot_done/0` as soon as the worker answered.
  """
  def snapshot(member) do
    GenServer.call(__MODULE__, {:snapshot, member})
  catch
    :exit, _ ->
      # If only the answer is lost, this process may read without knowing it.
      snapshot_done()
      {:error, :not_sent}
  end

  @doc "The worker is done with the snapshot of this process."
  def snapshot_done, do: GenServer.cast(__MODULE__, {:snapshot_done, self()})

  @doc "Give the slot of this process back. Harmless without one."
  def release do
    if Process.delete(__MODULE__), do: GenServer.cast(__MODULE__, {:release, self()})
    :ok
  end

  defp call(message) do
    # Set first. If the answer is lost, the slot may still have been taken.
    Process.put(__MODULE__, true)
    GenServer.call(__MODULE__, message)
  catch
    :exit, _ -> {:error, :not_sent}
  end

  @impl true
  def init(opts) do
    # `snapshots` says for each member when the next one may come: `{:served, at}`
    # after a snapshot, `{:turn, at, place}` for a place in the line. `line` is the
    # first time that nobody was given, and `place` the next number.
    {:ok,
     %{
       slots: %{},
       snapshots: %{},
       reading: nil,
       rested_at: now(),
       line: now(),
       place: 0,
       spacing: 250,
       max_ms: Keyword.get(opts, :max_ms, @max_ms)
     }}
  end

  @impl true
  def handle_call({:snapshot, member}, {pid, _}, state) do
    now = now()
    free = if state.reading, do: now + state.spacing, else: state.rested_at

    turn =
      case state.snapshots[member] do
        {:served, at} when at > now -> at
        {:turn, at, _} when at > now -> at
        {:turn, at, place} when at + @late_ms > now -> after_others(state, place, free, now)
        _ -> max(free, state.line)
      end

    if turn <= now do
      snapshots = state.snapshots |> Map.reject(&over?(&1, now)) |> Map.put(member, {:served, now + @wait_ms})
      {:reply, :ok, %{state | snapshots: snapshots, reading: {pid, Process.monitor(pid), now}}}
    else
      {:reply, {:error, {:rate_limited, turn - now, false}}, line_up(state, member, turn, now)}
    end
  end

  def handle_call({:take, pid, session}, _from, %{slots: slots} = state) do
    if is_map_key(slots, pid) or count(slots, :session, session) >= @per_member do
      {:reply, @busy, state}
    else
      # One connection can use many slots in turn, so its process alone does not
      # name one. The monitor's reference does.
      monitor = Process.monitor(pid)

      slot = %{
        session: session,
        member: nil,
        monitor: monitor,
        timer: Process.send_after(self(), {:expired, pid, monitor}, state.max_ms)
      }

      {:reply, :ok, put_in(state.slots[pid], slot)}
    end
  end

  def handle_call({:admit, pid, member}, _from, %{slots: slots} = state) do
    admitted = Enum.count(slots, fn {_, slot} -> slot.member != nil end)

    cond do
      not is_map_key(slots, pid) -> {:reply, {:error, :not_sent}, state}
      admitted >= @total or count(slots, :member, member) >= @per_member -> {:reply, @busy, state}
      true -> {:reply, :ok, put_in(state.slots[pid].member, member)}
    end
  end

  @impl true
  def handle_cast({:release, pid}, state), do: {:noreply, free(state, pid)}

  def handle_cast({:snapshot_done, pid}, %{reading: {pid, monitor, began}} = state) do
    Process.demonitor(monitor, [:flush])
    {:noreply, rest(state, now() - began)}
  end

  def handle_cast({:snapshot_done, _}, state), do: {:noreply, state}

  @impl true
  def handle_info({:DOWN, monitor, _, _, _}, %{reading: {_, monitor, _}} = state),
    do: {:noreply, %{state | reading: nil, rested_at: now() + @lost_ms}}

  def handle_info({:DOWN, _, :process, pid, _}, state), do: {:noreply, free(state, pid)}

  # A client can send a chunk now and then, or not read its response. The slot
  # goes when the process has really ended, and its memory with it.
  # The message may be older than the end of its slot.
  def handle_info({:expired, pid, monitor}, state) do
    if match?(%{^pid => %{monitor: ^monitor}}, state.slots), do: Process.exit(pid, :kill)
    {:noreply, state}
  end

  def handle_info(_, state), do: {:noreply, state}

  # The first free time for a member who has come back, if nobody with an earlier
  # place may still come. Otherwise a time behind them, or none of them would get
  # a turn while others come back sooner.
  defp after_others(state, place, free, now) do
    case for {_, {:turn, at, earlier}} <- state.snapshots, earlier < place, at + @late_ms > now, do: at do
      [] -> free
      ahead -> Enum.max([free + length(ahead) * state.spacing, min(Enum.max(ahead) + 1, now + @late_ms)])
    end
  end

  # A member whose time has not come yet keeps it, and one who came back keeps the
  # place.
  defp line_up(state, member, turn, now) do
    case state.snapshots[member] do
      {:served, at} when at > now -> state
      {:turn, at, _} when at > now -> state
      {:turn, at, place} when at + @late_ms > now -> line_up_at(state, member, turn, place)
      _ -> line_up_at(%{state | place: state.place + 1}, member, turn, state.place)
    end
  end

  defp line_up_at(state, member, turn, place) do
    line = max(state.line, turn + state.spacing)
    %{state | snapshots: Map.put(state.snapshots, member, {:turn, turn, place}), line: line}
  end

  defp over?({_, {:served, at}}, now), do: at <= now
  defp over?({_, {:turn, at, _}}, now), do: at + @late_ms <= now

  defp rest(state, took) do
    least..most//_ = @spacing_ms
    spacing = ((1 + @rest) * took) |> max(least) |> min(most)
    %{state | reading: nil, rested_at: now() + @rest * took, spacing: spacing}
  end

  defp now, do: System.monotonic_time(:millisecond)

  defp free(state, pid) do
    case pop_in(state.slots[pid]) do
      {nil, _} ->
        state

      {slot, state} ->
        Process.demonitor(slot.monitor, [:flush])
        Process.cancel_timer(slot.timer)
        state
    end
  end

  defp count(slots, key, value), do: Enum.count(slots, fn {_, slot} -> slot[key] == value end)
end
