defmodule Intercord.Gateway.BotSessions do
  @moduledoc """
  What a bot's connection leaves behind for the next one, and how many there can be.

  A session remembers which message each event had: its ID, never what it says. After
  `RESUME` the gateway reads on from the last one that the bot has, with the rights of
  that moment, so the database is the buffer. Five minutes after the connection is lost
  the session is over. It is also over when the gateway starts again.

  A bot has one session. A newer connection takes it over or replaces it, and from that
  moment the older one cannot record an event here, which it has to do before it sends.
  """

  use GenServer

  @kept_ms 5 * 60_000
  @max_events 1_000
  # Connections that have not said who they are. nginx limits those of one address. When
  # all places are taken, the oldest one ends for a new one. A bot says who it is at once,
  # so whoever fills the places has to come again all the time to stay in them.
  @max_waiting 128
  # As in Discord: one sign-in in five seconds and 1,000 in a day.
  @start_gap_ms 5_000
  @day_ms 24 * 60 * 60_000
  @max_starts 1_000

  def start_link(opts \\ []), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc """
  Count the calling connection among those that have not said who they are. If there are
  too many, the oldest of them is told `:crowded_out`. Nobody else ever is.
  """
  def arrive, do: call(:arrive, :error)

  @doc """
  A new session for the calling process, in place of this member's earlier one. It is
  refused if the last one began just now (`:soon`) or after too many in a day (`:spent`).
  """
  def start(member, fingerprint), do: call({:start, member, fingerprint}, {:error, :soon})

  @doc "How many sessions this member can still start, and in how many milliseconds that changes."
  def starts(member), do: call({:starts, member}, {@max_starts, 0, @max_starts})

  @doc """
  Record events before they are sent: `{number, channel, message}` or `{number, :state}`
  for one that cannot be sent again. `:lost` means that the caller no longer has the session.
  """
  def record(id, events), do: call({:record, id, events}, :lost)

  @doc "Keep what the next connection needs to know, and where a channel begins."
  def keep(id, info, start \\ %{}), do: call({:keep, id, info, start}, :lost)

  @doc """
  Take over a session whose client has seen all events up to `seq`. The answer has the
  kept info and, for each channel, the last message that the client has.
  """
  def resume(id, member, fingerprint, seq), do: call({:resume, id, member, fingerprint, seq}, :error)

  @doc "Nobody can resume it any more."
  def finish(id), do: GenServer.cast(__MODULE__, {:finish, id})

  defp call(message, otherwise) do
    GenServer.call(__MODULE__, message)
  catch
    :exit, _ -> otherwise
  end

  @impl true
  def init(opts),
    do: {:ok, %{sessions: %{}, starts: %{}, waiting: %{}, arrived: 0, kept_ms: Keyword.get(opts, :kept_ms, @kept_ms), gap: Keyword.get(opts, :start_gap_ms, @start_gap_ms)}}

  @impl true
  def handle_call(:arrive, {pid, _}, state) do
    Process.monitor(pid)
    waiting = if map_size(state.waiting) < @max_waiting, do: state.waiting, else: crowd_out(state.waiting)
    {:reply, :ok, %{state | waiting: Map.put(waiting, pid, state.arrived), arrived: state.arrived + 1}}
  end

  def handle_call({:start, member, fingerprint}, {pid, _}, state) do
    {began, count, last} = Map.get(state.starts, member, {now(), 0, nil})
    {began, count} = if now() - began >= @day_ms, do: {now(), 0}, else: {began, count}

    cond do
      last != nil and now() - last < state.gap ->
        {:reply, {:error, :soon}, state}

      count >= @max_starts ->
        {:reply, {:error, :spent}, state}

      true ->
        id = Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
        state = state |> drop(member) |> put_in([:starts, member], {began, count + 1, now()})
        session = %{id: id, fingerprint: fingerprint, info: nil, start: %{}, events: %{}, floor: 0, seq: 0, owner: pid, timer: nil}
        {:reply, {:ok, id}, state |> put_in([:sessions, member], session) |> known(pid)}
    end
  end

  def handle_call({:starts, member}, _, state) do
    {began, count, _} = Map.get(state.starts, member, {now(), 0, nil})
    left = @day_ms - (now() - began)
    {:reply, if(count == 0 or left <= 0, do: {@max_starts, 0, @max_starts}, else: {@max_starts - count, left, @max_starts}), state}
  end

  def handle_call({:record, id, events}, from, state) do
    change(state, id, from, fn session ->
      events
      |> Enum.reduce(session, fn event, session ->
        number = elem(event, 0)
        what = if tuple_size(event) == 3, do: {elem(event, 1), elem(event, 2)}, else: elem(event, 1)
        %{session | events: Map.put(session.events, number, what), seq: number}
      end)
      |> trim()
    end)
  end

  def handle_call({:keep, id, info, start}, from, state),
    do: change(state, id, from, &%{&1 | info: info, start: Map.merge(&1.start, start)})

  def handle_call({:resume, id, member, fingerprint, seq}, {pid, _}, state) do
    with %{id: ^id, fingerprint: ^fingerprint, info: info} = session when info != nil <- state.sessions[member],
         true <- seq >= session.floor and seq <= session.seq,
         {seen, missed} = Map.split_with(session.events, fn {number, _} -> number <= seq end),
         false <- Enum.any?(missed, fn {_, what} -> what == :state end) do
      if session.owner not in [nil, pid], do: send(session.owner, :bot_replaced)
      if session.timer, do: Process.cancel_timer(session.timer)
      session = %{session | events: seen, seq: seq, owner: pid, timer: nil}
      {:reply, {:ok, info, places(session)}, state |> put_in([:sessions, member], session) |> known(pid)}
    else
      _ -> {:reply, :error, state}
    end
  end

  @impl true
  def handle_cast({:finish, id}, state), do: {:noreply, forget(state, id)}

  @impl true
  def handle_info({:DOWN, _, :process, pid, _}, state) do
    state = update_in(state.waiting, &Map.delete(&1, pid))

    case Enum.find(state.sessions, fn {_, session} -> session.owner == pid end) do
      {member, session} ->
        timer = Process.send_after(self(), {:over, session.id}, state.kept_ms)
        {:noreply, put_in(state.sessions[member], %{session | owner: nil, timer: timer})}

      nil ->
        {:noreply, state}
    end
  end

  def handle_info({:over, id}, state) do
    # Somebody may have taken it over while this message was on its way.
    over? = Enum.any?(state.sessions, fn {_, session} -> session.id == id and session.owner == nil end)
    {:noreply, if(over?, do: forget(state, id), else: state)}
  end

  def handle_info(_, state), do: {:noreply, state}

  defp change(state, id, {pid, _}, fun) do
    case Enum.find(state.sessions, fn {_, session} -> session.id == id and session.owner == pid end) do
      {member, session} -> {:reply, :ok, put_in(state.sessions[member], fun.(session))}
      nil -> {:reply, :lost, state}
    end
  end

  defp crowd_out(waiting) do
    {pid, _} = Enum.min_by(waiting, &elem(&1, 1))
    send(pid, :crowded_out)
    Map.delete(waiting, pid)
  end

  # It has said who it is. Its monitor stays for the end of its session.
  defp known(state, pid) do
    if not is_map_key(state.waiting, pid), do: Process.monitor(pid)
    update_in(state.waiting, &Map.delete(&1, pid))
  end

  defp drop(state, member) do
    case state.sessions[member] do
      nil ->
        state

      session ->
        if session.owner, do: send(session.owner, :bot_replaced)
        forget(state, session.id)
    end
  end

  defp forget(state, id), do: %{state | sessions: Map.reject(state.sessions, fn {_, session} -> session.id == id end)}

  # The oldest event is only needed to know where its channel begins.
  defp trim(%{events: events} = session) when map_size(events) <= @max_events, do: session

  defp trim(session) do
    {number, _} = Enum.min_by(session.events, &elem(&1, 0))
    {what, events} = Map.pop!(session.events, number)
    start = with {channel, message} <- what, do: Map.put(session.start, channel, message), else: (_ -> session.start)
    trim(%{session | events: events, floor: number, start: start})
  end

  defp places(session) do
    session.events
    |> Enum.sort()
    |> Enum.reduce(session.start, fn
      {_, {channel, message}}, places -> Map.put(places, channel, message)
      _, places -> places
    end)
  end

  defp now, do: System.monotonic_time(:millisecond)
end
