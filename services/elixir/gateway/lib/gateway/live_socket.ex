defmodule Intercord.Gateway.LiveSocket do
  @moduledoc "Anonymous, read-only notifications for a single public channel."
  @behaviour WebSock

  alias Intercord.Gateway.{LiveFeed, LiveFrames, Retro}

  def cursor(""), do: {:ok, nil}

  def cursor(query) when byte_size(query) <= 160 do
    # Match raw query pairs to reject duplicate keys and unrelated parameters.
    with ["epoch=" <> epoch, "seq=" <> seq] <- Enum.sort(String.split(query, "&")),
         true <- Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, epoch),
         true <- Regex.match?(~r/\A(0|[1-9][0-9]{0,15})\z/, seq),
         n when n <= 9_007_199_254_740_991 <- String.to_integer(seq) do
      {:ok, {epoch, n}}
    else
      _ -> {:error, :bad_request}
    end
  end

  def cursor(_), do: {:error, :bad_request}

  @impl true
  def init({channel, cursor}) do
    case LiveFeed.subscribe(channel, cursor) do
      {:ok, frames, feed} ->
        ready = List.last(frames)

        state = %{
          channel: channel,
          epoch: ready.epoch,
          seq: ready.seq,
          monitor: Process.monitor(feed)
        }

        {:push, Enum.map(frames, &encode/1), state}

      {:error, _} ->
        {:stop, :normal, 1008, nil}
    end
  end

  # A guest has no name, so each socket has its own count.
  @impl true
  def handle_in(frame, state), do: LiveFrames.count(self(), state, fn -> read(frame, state) end)

  @impl true
  def handle_control(_, state), do: LiveFrames.count(self(), state, fn -> {:ok, state} end)

  defp read({data, opcode: :text}, state) when byte_size(data) <= 256 do
    case Jason.decode(data) do
      {:ok, %{"op" => "ping"} = ping} when map_size(ping) == 1 ->
        deliver(%{op: "pong", epoch: state.epoch, seq: state.seq}, state)

      _ ->
        {:stop, :normal, 1008, state}
    end
  end

  defp read(_, state), do: {:stop, :normal, 1008, state}

  @impl true
  def handle_info({:live, event}, state) do
    deliver(event, %{state | seq: event.seq})
  end

  def handle_info({:DOWN, ref, :process, _, _}, %{monitor: ref} = state),
    do: {:stop, {:shutdown, :restart}, state}

  def handle_info(_, state), do: {:ok, state}

  defp deliver(frame, state) do
    case Retro.authorize(state.channel, :history) do
      :ok -> {:push, encode(frame), state}
      {:error, _} -> {:stop, :normal, 1008, state}
    end
  end

  defp encode(frame), do: {:text, Jason.encode!(frame)}
end
