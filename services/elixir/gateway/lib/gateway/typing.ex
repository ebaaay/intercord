defmodule Intercord.Gateway.Typing do
  @moduledoc """
  Best-effort typing starts on one gateway. Sockets pull only for their opted-in
  watch. Each pull is disposable, with one permission check in flight globally
  and no waiting queue for checks.
  """
  use GenServer

  alias Intercord.Gateway.{MemberStore, NoticeTurns}

  @lifetime 10_000
  @member_interval 5_000
  @channel_interval 1_000
  @max_entries 128

  def start_link(_), do: GenServer.start_link(__MODULE__, [], name: __MODULE__)

  def version, do: System.unique_integer([:monotonic])

  def start(scope, sign_in, member),
    do: GenServer.call(__MODULE__, {:start, scope, sign_in, member})

  def clear(scope, member), do: GenServer.call(__MODULE__, {:clear, scope, member})

  def poll(scope, sign_in, member, seen) do
    case fresh(scope, member, seen) do
      [] -> :ok
      marks -> GenServer.call(__MODULE__, {:poll, self(), scope, sign_in, marks})
    end
  end

  def fresh(scope, member, seen) do
    now = now()

    for {^scope, author, version, _, expires} = mark <- :ets.lookup(__MODULE__, scope),
        author != member and version > seen and expires > now,
        do: mark
  end

  @impl true
  def init(_) do
    :ets.new(__MODULE__, [:named_table, :protected, :bag, read_concurrency: true])
    Process.send_after(self(), :expire, 1_000)
    {:ok, %{members: %{}, channels: %{}, job: nil}}
  end

  @impl true
  def handle_call({:start, {origin, community, channel} = scope, sign_in, member}, _, %{job: nil} = state) do
    key = {origin, community, member}
    now = now()

    if available?(state.members, key, now) and available?(state.channels, scope, now) do
      mark = {scope, member, version(), System.system_time(:second), now + @lifetime}
      task = Task.async(fn -> allowed_to_post?(sign_in, channel) end)

      {:reply, :ok,
       %{
         state
         | members: Map.put(state.members, key, now + @member_interval),
           channels: Map.put(state.channels, scope, now + @channel_interval),
           job: {task.ref, {:start, mark}}
       }}
    else
      {:reply, :ok, state}
    end
  end

  def handle_call({:poll, pid, {_, _, channel} = scope, sign_in, marks}, _, %{job: nil} = state) do
    began = System.monotonic_time()
    task = Task.async(fn -> read(%{op: "channel_read", session: sign_in, channel: channel}) == {:ok, %{}} end)
    {:reply, :ok, %{state | job: {task.ref, {:poll, pid, scope, marks, began}}}}
  end

  def handle_call({:clear, scope, member}, _, state) do
    :ets.match_delete(__MODULE__, {scope, member, :_, :_, :_})

    case state.job do
      {ref, {:start, {^scope, ^member, _, _, _}}} -> {:reply, :ok, %{state | job: {ref, nil}}}
      _ -> {:reply, :ok, state}
    end
  end

  def handle_call(_, _, state), do: {:reply, :ok, state}

  @impl true
  def handle_info({ref, allowed}, %{job: {ref, job}} = state) do
    Process.demonitor(ref, [:flush])
    now = now()

    if allowed do
      case job do
        {:start, {scope, member, _, _, expires} = mark} when expires > now ->
          if :ets.info(__MODULE__, :size) < @max_entries do
            :ets.match_delete(__MODULE__, {scope, member, :_, :_, :_})
            :ets.insert(__MODULE__, mark)
          end

        {:poll, pid, scope, marks, began} ->
          send(pid, {:typing_checked, scope, marks, began})

        _ ->
          :ok
      end
    end

    {:noreply, %{state | job: nil}}
  end

  def handle_info(:expire, state) do
    now = now()
    :ets.select_delete(__MODULE__, [{{:_, :_, :_, :_, :"$1"}, [{:"=<", :"$1", now}], [true]}])
    Process.send_after(self(), :expire, 1_000)
    {:noreply, %{state | members: prune(state.members, now), channels: prune(state.channels, now)}}
  end

  defp available?(limits, key, now),
    do: map_size(limits) < @max_entries and Map.get(limits, key, now) <= now

  defp prune(limits, now), do: Map.reject(limits, fn {_, until} -> until <= now end)

  defp allowed_to_post?(session, channel) do
    with {:ok, %{"version" => 1, "head" => %{"channels" => channels} = head}} when is_list(channels) <-
           read(%{op: "directory", session: session}),
         false <- Map.has_key?(head, "timedOutUntil") do
      Enum.any?(channels, &match?(%{"id" => ^channel, "canSend" => true}, &1))
    else
      _ -> false
    end
  end

  defp read(command) do
    if NoticeTurns.idle?(), do: MemberStore.request(command, :idle)
  end

  defp now, do: System.monotonic_time(:millisecond)
end
