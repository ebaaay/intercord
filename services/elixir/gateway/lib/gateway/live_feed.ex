defmodule Intercord.Gateway.LiveFeed do
  @moduledoc """
  Single-node channel cursors. A join and its replay run in one call so a
  concurrent write is either in the replay or delivered to the new listener.
  The log holds invalidations only. Readers re-fetch authorized history.
  """
  use GenServer

  alias Intercord.Gateway.Retro

  @window 32
  @heartbeat 5_000
  # Of one member, with all their sign-ins together. A client has one socket for
  # each open community, and a lost connection keeps its own for up to 45 seconds.
  @max_member_sockets 20

  def start_link(_opts), do: GenServer.start_link(__MODULE__, %{}, name: __MODULE__)

  def publish(channel, kind, latest_changed \\ false) when kind in [:create, :update, :delete] do
    GenServer.cast(__MODULE__, {:publish, channel, kind, latest_changed})
  end

  # Only tells clients to reload. It takes nobody out of a call: a route that
  # can take rights away is marked `:ends_voice`, and the member gateway ends
  # the seats before it calls this.
  def publish_catalog(origin, community) when is_binary(origin) and is_binary(community) do
    GenServer.cast(__MODULE__, {:publish, {:catalog, {origin, community}}, :update})
  end

  # Only sockets that watch this channel pass it on. Nothing is kept for later: a
  # client that was away reads the channel's changes from the database.
  def publish_message(origin, community, channel, kind)
      when is_binary(channel) and kind in [:create, :update, :delete] do
    GenServer.cast(__MODULE__, {:message, {origin, community}, channel, kind})
  end

  @doc """
  The same for a private thread. Only sockets that watch it use this, and each asks
  the worker again before its client hears of it.
  """
  def publish_thread(origin, community, thread, kind) when kind in [:create, :update],
    do: GenServer.cast(__MODULE__, {:message, {origin, community}, {:thread, thread}, kind})

  @doc "Join poll changes in one channel into a single content-free update."
  def publish_poll_update(origin, community, channel),
    do: GenServer.cast(__MODULE__, {:poll_update, {origin, community}, channel})

  @doc "A member is typing. The sockets decide who may know, and nothing is kept."
  def publish_typing(origin, community, channel, member),
    do: GenServer.cast(__MODULE__, {:tell, {origin, community}, {:typing, channel, member}})

  @doc "Close the sockets of a session that its member ended."
  def end_session(origin, community, session),
    do: GenServer.cast(__MODULE__, {:tell, {origin, community}, {:session_ended, fingerprint(session)}})

  @doc "The worker has replaced a session's bearer, so a sign-out can come with the new one."
  def renew_session(origin, community, session, next),
    do:
      GenServer.cast(
        __MODULE__,
        {:tell, {origin, community}, {:session_renewed, fingerprint(session), fingerprint(next)}}
      )

  @doc """
  Enough to recognize a session, and nothing that the worker would accept. No
  socket keeps or gets the digest of a bearer.
  """
  def fingerprint(session), do: :crypto.hash(:sha256, "live socket" <> session)

  def subscribe(channel, cursor), do: GenServer.call(__MODULE__, {:subscribe, channel, cursor, nil})
  def subscribe_web(channel, cursor), do: GenServer.call(__MODULE__, {:subscribe, channel, cursor, :web})
  def web_written(feed, channel, ref), do: GenServer.cast(feed, {:web_written, channel, ref})

  @doc "`{:error, :full}` when the member has too many sockets already."
  def subscribe_catalog(origin, community, cursor, member \\ nil) do
    GenServer.call(__MODULE__, {:subscribe_catalog, {origin, community}, cursor, member})
  end

  @impl true
  def init(state), do: {:ok, state}

  defp stream(state, channel) do
    Map.get_lazy(state, channel, fn ->
      epoch = Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)
      %{epoch: epoch, seq: 0, recent: [], listeners: %{}}
    end)
  end

  @impl true
  def handle_call({:subscribe, channel, cursor, owner}, {pid, _}, state) do
    access = if owner == :web, do: Intercord.Gateway.PublicLive.authorize(channel), else: Retro.authorize(channel, :history)
    case access do
      :ok -> subscribe_stream(state, channel, cursor, pid, owner)
      error -> {:reply, error, state}
    end
  end

  def handle_call({:subscribe_catalog, scope, cursor, member}, {pid, _}, state) do
    sockets = Enum.count(stream(state, {:catalog, scope}).listeners, fn {_, {_, owner}} -> owner == member end)

    if member == nil or sockets < @max_member_sockets,
      do: subscribe_stream(state, {:catalog, scope}, cursor, pid, member),
      else: {:reply, {:error, :full}, state}
  end

  defp subscribe_stream(state, key, cursor, pid, member) do
    current = stream(state, key)
    ready = %{op: "ready", epoch: current.epoch, seq: current.seq}
    frames = replay(current, cursor, ready)
    ref = Process.monitor(pid)
    {owner, answer} =
      if member == :web,
        do: {{:web, length(frames) - 1}, {:ok, frames, self(), ref}},
        else: {member, {:ok, frames, self()}}

    state = Map.put(state, key, put_in(current.listeners[ref], {pid, owner}))
    {:reply, answer, if(member == :web, do: Map.put_new_lazy(state, :web_tick, &tick/0), else: state)}
  end

  defp replay(_, nil, ready), do: [ready]

  defp replay(%{epoch: epoch, seq: last, recent: recent}, {epoch, seq}, ready)
       when seq <= last and seq >= last - length(recent) do
    recent |> Enum.take(last - seq) |> Enum.reverse([ready])
  end

  defp replay(_, _, ready), do: [%{ready | op: "reset"}, ready]

  @impl true
  def handle_cast({:publish, channel, kind, latest_changed}, state) do
    # Do not even assign a sequence to a write outside the public feed.
    case Intercord.Gateway.PublicLive.authorize(channel) do
      :ok ->
        state =
          if latest_changed and Map.has_key?(state, :web_tick),
            do: update_in(state.web_tick.dirty, &MapSet.put(&1, channel)),
            else: state

        publish_to(state, channel, kind)
      _ -> {:noreply, state}
    end
  end

  def handle_cast({:publish, channel, kind}, state) do
    publish_to(state, channel, kind)
  end

  def handle_cast({:web_written, channel, ref}, state) do
    case get_in(state, [channel, :listeners, ref]) do
      {pid, {:web, n}} when is_integer(n) and n > 0 ->
        {:noreply, put_in(state[channel].listeners[ref], {pid, {:web, n - 1}})}

      _ ->
        {:noreply, state}
    end
  end

  def handle_cast({:message, scope, channel, kind}, state) do
    tell(state, scope, {:message, channel, Atom.to_string(kind)})
  end

  def handle_cast({:poll_update, scope, channel}, state) do
    key = {:catalog, scope}
    current = stream(state, key)
    pending = Map.get(current, :poll_updates, %{})

    if map_size(current.listeners) == 0 or is_map_key(pending, channel) do
      {:noreply, state}
    else
      wait = Application.get_env(:gateway, :poll_update_ms, 1_000)
      timer = Process.send_after(self(), {:poll_update, scope, channel}, wait)
      {:noreply, put_in(state[key][:poll_updates], Map.put(pending, channel, timer))}
    end
  end

  def handle_cast({:tell, scope, message}, state), do: tell(state, scope, message)

  defp publish_to(state, channel, kind) do
    current = stream(state, channel)
    seq = current.seq + 1
    event = %{op: "event", epoch: current.epoch, seq: seq, kind: Atom.to_string(kind)}

    listeners =
      Map.new(current.listeners, fn {ref, listener} -> {ref, enqueue(ref, listener, event)} end)

    next = %{
      current
      | seq: seq,
        listeners: listeners,
        recent: Enum.take([event | current.recent], @window)
    }

    {:noreply, Map.put(state, channel, next)}
  end

  defp enqueue(ref, {pid, {:web, n}}, event) when is_integer(n) and n < @window do
    send(pid, {:web_live, ref, event})
    {pid, {:web, n + 1}}
  end

  defp enqueue(ref, {pid, {:web, @window}}, _) do
    send(pid, {:web_end, ref})
    {pid, {:web, :ended}}
  end

  defp enqueue(_ref, {_pid, {:web, :ended}} = listener, _), do: listener

  defp enqueue(_ref, {pid, _} = listener, event) do
    send(pid, {:live, event})
    listener
  end

  defp tell(state, scope, message) do
    for {_, {pid, _}} <- stream(state, {:catalog, scope}).listeners, do: send(pid, message)
    {:noreply, state}
  end

  defp tick do
    %{timer: :erlang.start_timer(@heartbeat, self(), :web_tick), dirty: MapSet.new(), listeners: %{}}
  end

  @impl true
  def handle_info({:poll_update, scope, channel}, state) do
    pending = get_in(state, [{:catalog, scope}, :poll_updates]) || %{}

    if is_map_key(pending, channel) do
      state
      |> put_in([{:catalog, scope}, :poll_updates], Map.delete(pending, channel))
      |> tell(scope, {:message, channel, "update"})
    else
      {:noreply, state}
    end
  end

  def handle_info({:timeout, timer, :web_tick}, %{web_tick: %{timer: timer, dirty: dirty}} = state) do
    streams = Map.delete(state, :web_tick)
    readers = for {key, stream} <- streams, {ref, {_, {:web, n}} = reader} <- stream.listeners,
                  is_integer(n), do: {key, ref, reader}

    if readers == [] do
      {:noreply, streams}
    else
      {revision, public} = Retro.public_index()
      beat = {:beat, revision, not MapSet.disjoint?(dirty, public)}
      next = Enum.reduce(readers, streams, fn {key, ref, reader}, acc ->
        put_in(acc[key].listeners[ref], enqueue(ref, reader, beat))
      end)
      {:noreply, Map.put(next, :web_tick, tick())}
    end
  end

  def handle_info({:timeout, _, :web_tick}, state), do: {:noreply, state}

  def handle_info({:DOWN, ref, :process, _, _}, state) do
    # The lab has a fixed set of channels. No state is kept for a dead socket.
    {:noreply,
     Map.new(state, fn {channel, current} ->
       {channel, %{current | listeners: Map.delete(current.listeners, ref)}}
     end)}
  end
end
