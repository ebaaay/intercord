defmodule Intercord.Gateway.LiveFeed do
  @moduledoc """
  Single-node channel cursors. A join and its replay run in one call so a
  concurrent write is either in the replay or delivered to the new listener.
  The log holds invalidations only. Readers re-fetch authorized history.
  """
  use GenServer

  alias Intercord.Gateway.{Retro, VoiceLeases}

  @window 32

  def start_link(_opts), do: GenServer.start_link(__MODULE__, %{}, name: __MODULE__)

  def publish(channel, kind) when kind in [:create, :update, :delete] do
    GenServer.cast(__MODULE__, {:publish, channel, kind})
  end

  # Returns an error when the voice seats of the community may still be live. A
  # caller that changed someone's authority must not report success then.
  def publish_catalog(origin, community) when is_binary(origin) and is_binary(community) do
    revoked =
      if Process.whereis(VoiceLeases),
        do: VoiceLeases.revoke_scope({origin, community}),
        else: :ok

    GenServer.cast(__MODULE__, {:publish, {:catalog, {origin, community}}, :update})
    revoked
  end

  def subscribe(channel, cursor) do
    GenServer.call(__MODULE__, {:subscribe, channel, cursor})
  end

  def subscribe_catalog(origin, community, cursor) do
    GenServer.call(__MODULE__, {:subscribe_catalog, {origin, community}, cursor})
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

  def handle_call({:subscribe_catalog, scope, cursor}, {pid, _}, state) do
    subscribe_stream(state, {:catalog, scope}, cursor, pid)
  end

  defp subscribe_stream(state, key, cursor, pid) do
    current = stream(state, key)
    ready = %{op: "ready", epoch: current.epoch, seq: current.seq}
    frames = replay(current, cursor, ready)
    next = put_in(current.listeners[Process.monitor(pid)], pid)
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
    for {_, pid} <- current.listeners, do: send(pid, {:live, event})
    next = %{current | seq: seq, recent: Enum.take([event | current.recent], @window)}
    {:noreply, Map.put(state, channel, next)}
  end

  @impl true
  def handle_info({:DOWN, ref, :process, _, _}, state) do
    # The lab has a fixed set of channels. No state is kept for a dead socket.
    {:noreply,
     Map.new(state, fn {channel, current} ->
       {channel, %{current | listeners: Map.delete(current.listeners, ref)}}
     end)}
  end
end
