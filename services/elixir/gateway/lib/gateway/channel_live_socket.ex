defmodule Intercord.Gateway.ChannelLiveSocket do
  @moduledoc "Authenticated, content-free channel catalog invalidations."
  @behaviour WebSock

  alias Intercord.Gateway.{LiveFeed, MemberStore}

  @max_frame 256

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

      _ ->
        {:stop, :normal, 1008, state}
    end
  end

  def handle_in(_, state), do: {:stop, :normal, 1008, state}

  @impl true
  def handle_info({:live, event}, state) do
    deliver(event, %{state | seq: event.seq})
  end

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

  defp deliver(frame, state) do
    case authorize(state.session) do
      :ok -> {:push, encode(frame), state}
      {:error, :revoked} -> {:stop, :normal, 1008, state}
      {:error, :temporary} -> {:stop, :normal, 1013, state}
    end
  end

  defp encode(frame), do: {:text, Jason.encode!(frame)}
end
