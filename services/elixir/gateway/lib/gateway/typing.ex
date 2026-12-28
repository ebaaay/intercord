defmodule Intercord.Gateway.Typing do
  @moduledoc "Ephemeral typing marks with one idle worker check at a time and no queue."
  use GenServer

  alias Intercord.Gateway.{MemberStore, NoticeTurns}

  @lifetime 10_000
  @member_interval 5_000
  @channel_interval 1_000
  # One check every 400 ms bounds the marks to about 28, including the sweep
  # interval. The shorter member and channel cooldowns retain fewer keys.
  @check_interval 400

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
  def handle_call({:clear, scope, member}, _, state) do
    :ets.match_delete(__MODULE__, {scope, member, :_, :_, :_})

    job =
      case state.job do
        {ref, {:start, {key, author, _, _, _}}} ->
          if matches?(key, author, scope, member), do: {ref, nil}, else: state.job

        _ ->
          state.job
      end

    {:reply, :ok, %{state | job: job}}
  end

  def handle_call(request, _, %{job: nil} = state) do
    now = now()
    if state.next <= now, do: begin_check(request, now, state), else: {:reply, :ok, state}
  end

  def handle_call(_, _, state), do: {:reply, :ok, state}

  defp begin_check({:start, {origin, community, channel} = scope, sign_in, member}, now, state) do
    key = {origin, community, member}

    if Map.get(state.members, key, now) <= now and Map.get(state.channels, scope, now) <= now and
         not Enum.any?(:ets.lookup(__MODULE__, scope), fn {_, author, _, _, expires} ->
           author == member and expires > now
         end) do
      mark = {scope, member, version(), System.system_time(:second), now + @lifetime}
      state = put_in(state.members[key], now + @member_interval)
      state = put_in(state.channels[scope], now + @channel_interval)
      check(state, {:start, mark}, fn -> allowed_to_post?(sign_in, channel) end)
    else
      {:reply, :ok, state}
    end
  end

  defp begin_check({:poll, pid, {_, _, channel} = scope, sign_in, marks}, _, state),
    do: check(state, {:poll, pid, scope, marks}, fn -> read(%{op: "channel_read", session: sign_in, channel: channel}) end)

  defp check(state, job, request),
    do: {:reply, :ok, %{state | job: {Task.async(request).ref, job}}}

  @impl true
  def handle_info({ref, result}, %{job: {ref, job}} = state) do
    Process.demonitor(ref, [:flush])
    now = now()

    case {job, result} do
      {{:start, {_, _, _, _, expires} = mark}, true} when expires > now ->
        :ets.insert(__MODULE__, mark)

      {{:poll, pid, scope, marks}, result} ->
        send(pid, {:typing_checked, scope, marks, result == {:ok, %{}}})

      _ ->
        :ok
    end

    {:noreply, %{state | job: nil, next: now + @check_interval}}
  end

  def handle_info(:expire, state) do
    now = now()
    :ets.select_delete(__MODULE__, [{{:_, :_, :_, :_, :"$1"}, [{:"=<", :"$1", now}], [true]}])
    Process.send_after(self(), :expire, 1_000)
    {:noreply, %{state | members: prune(state.members, now), channels: prune(state.channels, now)}}
  end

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
