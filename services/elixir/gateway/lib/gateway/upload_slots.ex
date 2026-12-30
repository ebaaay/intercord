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
  """

  use GenServer

  @per_member 2
  @total 4
  # The two waits for the worker, the body and the response fit in this.
  @max_ms 90_000
  # Long enough for most uploads that are ahead.
  @wait_ms 2_000
  @busy {:error, {:rate_limited, @wait_ms, false}}

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Take a slot for this process, or say when to try again."
  def take(session), do: call({:take, self(), session})

  @doc "Count the slot of this process for its member as well."
  def admit(member), do: call({:admit, self(), member})

  @doc "Give an authenticated member at most one guild snapshot every two seconds."
  def snapshot(member) do
    GenServer.call(__MODULE__, {:snapshot, member})
  catch
    :exit, _ -> {:error, :not_sent}
  end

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
    {:ok, %{slots: %{}, snapshots: %{}, max_ms: Keyword.get(opts, :max_ms, @max_ms)}}
  end

  @impl true
  def handle_call({:snapshot, member}, _from, %{snapshots: snapshots} = state) do
    now = System.monotonic_time(:millisecond)

    case Map.get(snapshots, member, now) - now do
      wait when wait > 0 ->
        {:reply, {:error, {:rate_limited, wait, false}}, state}

      _ ->
        snapshots = Map.reject(snapshots, fn {_, next} -> next <= now end)
        {:reply, :ok, %{state | snapshots: Map.put(snapshots, member, now + @wait_ms)}}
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

  @impl true
  def handle_info({:DOWN, _, :process, pid, _}, state), do: {:noreply, free(state, pid)}

  # A client can send a chunk now and then, or not read its response. The slot
  # goes when the process has really ended, and its memory with it.
  # The message may be older than the end of its slot.
  def handle_info({:expired, pid, monitor}, state) do
    if match?(%{^pid => %{monitor: ^monitor}}, state.slots), do: Process.exit(pid, :kill)
    {:noreply, state}
  end

  def handle_info(_, state), do: {:noreply, state}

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
