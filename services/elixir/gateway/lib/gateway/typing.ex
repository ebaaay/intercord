defmodule Intercord.Gateway.Typing do
  @moduledoc "Ephemeral typing marks with one idle worker check at a time and no queue."
  use GenServer

  alias Intercord.Gateway.{MemberStore, NoticeTurns}

  @lifetime 10_000
  @member_interval 5_000
  @channel_interval 1_000
  @max_entries 128

  def start_link(_), do: GenServer.start_link(__MODULE__, [], name: __MODULE__)

  def version, do: System.unique_integer([:monotonic])

  def start(scope, sign_in, member), do: GenServer.call(__MODULE__, {:start, scope, sign_in, member})
  def clear(scope, member), do: GenServer.call(__MODULE__, {:clear, scope, member})
  def invalidate({origin, community}, member \\ :_), do: clear({origin, community, :_}, member)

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
    {:ok, %{members: %{}, channels: %{}, job: nil, next: now()}}
  end

  @impl true
  def handle_call({:start, {origin, community, channel} = scope, sign_in, member}, _, %{job: nil} = state) do
    key = {origin, community, member}
    now = now()

    if state.next <= now and available?(state.members, key, now) and available?(state.channels, scope, now) and
         not Enum.any?(:ets.lookup(__MODULE__, scope), fn {_, author, _, _, expires} ->
           author == member and expires > now
         end) do
      mark = {scope, member, version(), System.system_time(:second), now + @lifetime}
      state = put_in(state.members[key], now + @member_interval)
      state = put_in(state.channels[scope], now + @channel_interval)
      check(state, now, {:start, mark}, fn -> allowed_to_post?(sign_in, channel) end)
    else
      {:reply, :ok, state}
    end
  end

  def handle_call({:poll, pid, {_, _, channel} = scope, sign_in, marks}, _, %{job: nil} = state) do
    now = now()

    if state.next <= now,
      do:
        check(state, now, {:poll, pid, scope, marks}, fn ->
          read(%{op: "channel_read", session: sign_in, channel: channel})
        end),
      else: {:reply, :ok, state}
  end

  def handle_call({:clear, scope, member}, _, state) do
    :ets.match_delete(__MODULE__, {scope, member, :_, :_, :_})

    case state.job do
      {ref, began, {:start, {key, author, _, _, _}}} ->
        job = if matches?(key, author, scope, member), do: {ref, began, nil}, else: state.job
        {:reply, :ok, %{state | job: job}}

      _ ->
        {:reply, :ok, state}
    end
  end

  def handle_call(_, _, state), do: {:reply, :ok, state}

  defp check(state, now, job, request),
    do: {:reply, :ok, %{state | job: {Task.async(request).ref, now, job}}}

  @impl true
  def handle_info({ref, result}, %{job: {ref, started, job}} = state) do
    Process.demonitor(ref, [:flush])
    now = now()

    case {job, result} do
      {{:start, {_, _, _, _, expires} = mark}, true} when expires > now ->
        if :ets.info(__MODULE__, :size) < @max_entries, do: :ets.insert(__MODULE__, mark)

      {{:poll, pid, scope, marks}, {:ok, reply}} when map_size(reply) == 0 ->
        send(pid, {:typing_checked, scope, marks, true})

      {{:poll, pid, scope, marks}, {:error, code}} when code in [401, 403, 404, 422] ->
        send(pid, {:typing_checked, scope, marks, false})

      _ ->
        :ok
    end

    # Reserve worker time for ordinary requests in proportion to the last check.
    {:noreply, %{state | job: nil, next: now + max(400, (now - started) * 60)}}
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

  defp matches?({origin, community, channel}, author, {origin, community, wanted}, member),
    do: wanted in [:_, channel] and member in [:_, author]

  defp matches?(_, _, _, _), do: false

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

  def now, do: (Application.get_env(:gateway, :typing_clock) || fn -> System.monotonic_time(:millisecond) end).()
end
