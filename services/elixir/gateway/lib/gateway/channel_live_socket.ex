defmodule Intercord.Gateway.ChannelLiveSocket do
  @moduledoc """
  Authenticated, content-free notices: the channel catalog changed, or another
  device of the same member changed what they have read (`ReadFeed`).
  """
  @behaviour WebSock

  alias Intercord.Gateway.{LiveFeed, MemberStore, ReadFeed}

  @max_frame 256
  @max_retries 5
  @retry_ms 250
  @max_pending 32

  @impl true
  def init({origin, community, session, cursor}) do
    with :ok <- authorize(session),
         {:ok, frames, feed} <- LiveFeed.subscribe_catalog(origin, community, cursor),
         :ok <- authorize(session) do
      ready = List.last(frames)

      state = %{
        origin: origin,
        community: community,
        session: session,
        epoch: ready.epoch,
        seq: ready.seq,
        monitor: Process.monitor(feed)
      }

      {:push, Enum.map(frames, &encode/1), state}
    else
      {:error, :temporary} -> {:stop, :normal, 1013, nil}
      _ -> {:stop, :normal, 1008, nil}
    end
  end

  @impl true
  def handle_in({data, opcode: :text}, state) when byte_size(data) <= @max_frame do
    case Jason.decode(data) do
      {:ok, %{"op" => "ping"} = ping} when map_size(ping) == 1 ->
        deliver(%{op: "pong", epoch: state.epoch, seq: state.seq}, state)

      # Only on request: an older client closes on a frame it does not know.
      {:ok, %{"op" => "reads"} = ask} when map_size(ask) == 1 ->
        handle_info(:follow_reads, state)

      _ ->
        {:stop, :normal, 1008, state}
    end
  end

  def handle_in(_, state), do: {:stop, :normal, 1008, state}

  @impl true
  def handle_info({:live, event}, state) do
    deliver(event, %{state | seq: event.seq})
  end

  # The first frame says that later changes will be announced, so a client that
  # reads its state now misses none.
  def handle_info(:follow_reads, state) do
    case ReadFeed.subscribe({state.origin, state.community}, state.session) do
      :ok ->
        {:push, [encode(%{op: "reads"})], state}

      {:error, :revoked} ->
        {:stop, :normal, 1008, state}

      {:error, :temporary} ->
        Process.send_after(self(), :follow_reads, :rand.uniform(@retry_ms * @max_retries))
        {:ok, state}
    end
  end

  def handle_info({:reads, session}, %{session: session} = state), do: {:ok, state}
  def handle_info({:reads, _}, state), do: deliver(%{op: "reads"}, state)

  def handle_info({:reauthorize, attempt}, %{pending: frames} = state),
    do: flush(frames, attempt, Map.delete(state, :pending))

  def handle_info({:DOWN, ref, :process, _, _}, %{monitor: ref} = state),
    do: {:stop, {:shutdown, :restart}, state}

  def handle_info(_, state), do: {:ok, state}

  defp authorize(session) do
    case MemberStore.request(%{op: "auth", session: session}) do
      {:ok, %{"active" => true, "member" => member}} when is_binary(member) -> :ok
      {:error, code} when code in [401, 403] -> {:error, :revoked}
      _ -> {:error, :temporary}
    end
  end

  # While a retry is pending, later frames wait behind it so that the sequence
  # stays in order. Only the retry itself starts another timer.
  defp deliver(frame, %{pending: frames} = state) when length(frames) < @max_pending,
    do: {:ok, %{state | pending: frames ++ [frame]}}

  defp deliver(_, %{pending: _} = state), do: {:stop, :normal, 1013, state}
  defp deliver(frame, state), do: flush([frame], 0, state)

  # One event makes every socket ask the store at once, which can fill its
  # queue. A random wait spreads them out. Nothing is sent before the check.
  defp flush(frames, attempt, state) do
    case authorize(state.session) do
      :ok ->
        {:push, Enum.map(frames, &encode/1), state}

      {:error, :revoked} ->
        {:stop, :normal, 1008, state}

      {:error, :temporary} when attempt < @max_retries ->
        wait = :rand.uniform(@retry_ms * (attempt + 1))
        Process.send_after(self(), {:reauthorize, attempt + 1}, wait)
        {:ok, Map.put(state, :pending, frames)}

      {:error, :temporary} ->
        {:stop, :normal, 1013, state}
    end
  end

  defp encode(frame), do: {:text, Jason.encode!(frame)}
end
