defmodule Intercord.Gateway.LiveFeed do
  @moduledoc """
  Single-node channel cursors. A join and its replay run in one call so a
  concurrent write is either in the replay or delivered to the new listener.
  The log holds invalidations only. Readers re-fetch authorized history.
  """
  use GenServer

  alias Intercord.Gateway.{Retro, Typing}

  @window 32
  # Of one member, with all their sign-ins together. A client has one socket for
  # each open community, and a lost connection keeps its own for up to 45 seconds.
  @max_member_sockets 20

  def start_link(_opts), do: GenServer.start_link(__MODULE__, %{}, name: __MODULE__)

  def publish(channel, kind) when kind in [:create, :update, :delete] do
    GenServer.cast(__MODULE__, {:publish, channel, kind})
  end

  # Only tells clients to reload. It takes nobody out of a call: a route that
  # can take rights away is marked `:ends_voice`, and the member gateway ends
  # the seats before it calls this.
  def publish_catalog(origin, community) when is_binary(origin) and is_binary(community) do
    Typing.invalidate({origin, community})
    GenServer.cast(__MODULE__, {:publish, {:catalog, {origin, community}}, :update})
  end

  # Only sockets that watch this channel pass it on. Nothing is kept for later: a
  # client that was away reads the channel's changes from the database.
  def publish_message(origin, community, channel, kind)
      when is_binary(channel) and kind in [:create, :update, :delete] do
    GenServer.cast(__MODULE__, {:message, {origin, community}, channel, kind})
  end

  @doc "Close the sockets of a session that its member ended."
  def end_session(origin, community, session),
    do: GenServer.cast(__MODULE__, {:end_session, {origin, community}, fingerprint(session)})

  @doc "The worker has replaced a session's bearer, so a sign-out can come with the new one."
  def renew_session(origin, community, session, next),
    do:
      GenServer.cast(
        __MODULE__,
        {:renew_session, {origin, community}, fingerprint(session), fingerprint(next)}
      )

  # Recognize a session without keeping anything that the worker will accept.
  defp fingerprint(session), do: :crypto.hash(:sha256, "live socket" <> session)

  def subscribe(channel, cursor) do
    GenServer.call(__MODULE__, {:subscribe, channel, cursor})
  end

  @doc "`{:error, :full}` when the member has too many sockets already."
  def subscribe_catalog(origin, community, cursor, member \\ nil, session \\ nil) do
    fingerprints = if session, do: [fingerprint(session)], else: []
    GenServer.call(__MODULE__, {:subscribe_catalog, {origin, community}, cursor, member, fingerprints})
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
  def handle_call({:subscribe, channel, cursor}, {pid, _}, state) do
    case Retro.authorize(channel, :history) do
      :ok ->
        subscribe_stream(state, channel, cursor, pid)

      error ->
        {:reply, error, state}
    end
  end

  def handle_call({:subscribe_catalog, scope, cursor, member, fingerprints}, {pid, _}, state) do
    sockets = Enum.count(stream(state, {:catalog, scope}).listeners, fn {_, {_, owner, _}} -> owner == member end)

    if member == nil or sockets < @max_member_sockets,
      do: subscribe_stream(state, {:catalog, scope}, cursor, pid, {member, fingerprints}),
      else: {:reply, {:error, :full}, state}
  end

  defp subscribe_stream(state, key, cursor, pid, {member, fingerprints} \\ {nil, []}) do
    current = stream(state, key)
    ready = %{op: "ready", epoch: current.epoch, seq: current.seq}
    frames = replay(current, cursor, ready)
    next = put_in(current.listeners[Process.monitor(pid)], {pid, member, fingerprints})
    {:reply, {:ok, frames, self()}, Map.put(state, key, next)}
  end

  defp replay(_, nil, ready), do: [ready]

  defp replay(%{epoch: epoch, seq: last, recent: recent}, {epoch, seq}, ready)
       when seq <= last and seq >= last - length(recent) do
    recent |> Enum.take(last - seq) |> Enum.reverse([ready])
  end

  defp replay(_, _, ready), do: [%{ready | op: "reset"}, ready]

  @impl true
  def handle_cast({:publish, channel, kind}, state) do
    current = stream(state, channel)
    seq = current.seq + 1
    event = %{op: "event", epoch: current.epoch, seq: seq, kind: Atom.to_string(kind)}
    for {_, {pid, _, _}} <- current.listeners, do: send(pid, {:live, event})
    next = %{current | seq: seq, recent: Enum.take([event | current.recent], @window)}
    {:noreply, Map.put(state, channel, next)}
  end

  def handle_cast({:message, scope, channel, kind}, state) do
    for {_, {pid, _, _}} <- stream(state, {:catalog, scope}).listeners,
      do: send(pid, {:message, channel, Atom.to_string(kind)})
    {:noreply, state}
  end

  def handle_cast({:end_session, scope, fingerprint}, state) do
    sockets =
      for {_, {pid, member, fingerprints}} <- stream(state, {:catalog, scope}).listeners,
          fingerprint in fingerprints,
          do: {pid, member}

    for {_, member} <- Enum.uniq_by(sockets, &elem(&1, 1)), do: Typing.invalidate(scope, member)
    for {pid, _} <- sockets, do: send(pid, :session_ended)
    {:noreply, state}
  end

  def handle_cast({:renew_session, scope, old, new}, state) do
    key = {:catalog, scope}
    current = stream(state, key)
    listeners = Map.new(current.listeners, fn {ref, {pid, member, fingerprints}} = entry ->
      if old in fingerprints, do: {ref, {pid, member, [new, old]}}, else: entry
    end)
    {:noreply, Map.put(state, key, %{current | listeners: listeners})}
  end

  @impl true
  def handle_info({:DOWN, ref, :process, _, _}, state) do
    # The lab has a fixed set of channels. No state is kept for a dead socket.
    {:noreply,
     Map.new(state, fn {channel, current} ->
       {gone, listeners} = Map.pop(current.listeners, ref)

       with {:catalog, scope} <- channel, {_, member, _} when member != nil <- gone do
         unless Enum.any?(listeners, fn {_, {_, owner, _}} -> owner == member end),
           do: Typing.invalidate(scope, member)
       end

       {channel, %{current | listeners: listeners}}
     end)}
  end
end
