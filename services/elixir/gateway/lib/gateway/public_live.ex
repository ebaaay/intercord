defmodule Intercord.Gateway.PublicLive do
  @moduledoc "Credential-free, newline-delimited guest invalidations."
  use Phoenix.Controller, formats: [:json]
  alias Intercord.Gateway.{LiveFeed, LiveSocket, PublicLiveSlots, Retro}

  @heartbeat 5_000
  @missing {:error, :not_found}

  def stream(conn, %{"scope" => scope}) do
    conn = put_resp_header(conn, "cache-control", "no-store")

    case PublicLiveSlots.take(address(conn)) do
      :ok ->
        try do
          open(conn, if(scope == "catalog", do: :web_catalog, else: scope))
        after
          PublicLiveSlots.release()
        end

      {:error, status} ->
        refuse(put_resp_header(conn, "retry-after", "2"), status)
    end
  end

  defp open(conn, channel) do
    with :ok <- authorize(channel),
         {:ok, cursor} <- LiveSocket.cursor(conn.query_string),
         {:ok, frames, feed, ref} <- LiveFeed.subscribe_web(channel, cursor) do
      monitor = Process.monitor(feed)

      try do
        state = %{
          channel: channel,
          feed: feed,
          ref: ref,
          monitor: monitor,
          cursor: List.last(frames),
          catalog: catalog(feed),
          deadline: now() + @heartbeat
        }

        conn =
          conn
          |> put_resp_content_type("application/x-ndjson")
          |> put_resp_header("content-encoding", "identity")
          |> put_resp_header("x-accel-buffering", "no")
          |> close_http1()
          |> send_chunked(200)

        case Enum.reduce_while(frames, {:ok, conn}, &replay(&1, &2, state)) do
          {:ok, conn} -> loop(conn, state)
          {:end, conn} -> conn
        end
      after
        Process.demonitor(monitor, [:flush])
      end
    else
      {:error, status} -> refuse(conn, status)
    end
  end

  def authorize(channel) do
    cond do
      Application.get_env(:gateway, :membership) -> @missing
      channel == :web_catalog or Retro.authorize(channel, :history) == :ok -> :ok
      true -> @missing
    end
  end

  defp replay(frame, {:ok, conn}, state) do
    case deliver(conn, frame, state) do
      {:ok, _} = sent -> {:cont, sent}
      ended -> {:halt, ended}
    end
  end

  defp loop(conn, state) do
    with {frame, next} <- next_frame(state),
         {:ok, updated} <- deliver(conn, frame, state) do
      loop(updated, next)
    else
      :end -> conn
      {:end, last} -> last
    end
  end

  defp next_frame(%{ref: ref, monitor: monitor, deadline: deadline} = state) do
    # Skip the remaining queue when the feed has marked this reader as stalled.
    receive do
      {:web_end, ^ref} -> :end
      {:DOWN, ^monitor, :process, _, _} -> :end
    after
      0 -> wait(state, deadline - now())
    end
  end

  defp wait(state, delay) when delay <= 0, do: heartbeat(state)

  defp wait(%{ref: ref, monitor: monitor} = state, delay) do
    receive do
      {:web_live, ^ref, event} -> {event, %{state | cursor: event}}
      {:web_end, ^ref} -> :end
      {:DOWN, ^monitor, :process, _, _} -> :end
    after
      delay -> heartbeat(state)
    end
  end

  defp heartbeat(state) do
    current = catalog(state.feed)
    op = if current == state.catalog, do: "pong", else: "catalog"
    frame = %{op: op, epoch: state.cursor.epoch, seq: state.cursor.seq}
    {frame, %{state | catalog: current, deadline: now() + @heartbeat}}
  end

  # The five-second heartbeat batches catalog invalidations.
  # The feed returns in-memory revisions for the public projection, and no IDs
  # or channel names are included in the frame.
  defp catalog(feed) do
    channels = Retro.directory().channels
    {channels, LiveFeed.web_latest(feed, Enum.map(channels, & &1.id))}
  end

  defp deliver(conn, frame, state) do
    with :ok <- authorize(state.channel),
         {:ok, next} <- chunk(conn, [Jason.encode!(frame), "\n"]) do
      if frame.op in ["event", "reset"],
        do: LiveFeed.web_written(state.feed, state.channel, state.ref)

      {:ok, next}
    else
      {:error, _} -> {:end, conn}
    end
  end

  # Only the private Unix listener takes nginx's verified client address.
  defp address(%{remote_ip: {:local, _}} = conn) do
    with [value] when byte_size(value) <= 45 <- get_req_header(conn, "x-intercord-live-address"),
         {:ok, ip} <- :inet.parse_strict_address(:binary.bin_to_list(value)),
         do: ip,
         else: (_ -> :local)
  end

  defp address(conn), do: conn.remote_ip

  defp close_http1(conn) do
    if get_http_protocol(conn) in [:"HTTP/1.0", :"HTTP/1.1"],
      do: put_resp_header(conn, "connection", "close"),
      else: conn
  end

  defp refuse(conn, status) do
    code = Plug.Conn.Status.code(status)
    conn |> put_status(code) |> json(%{error: Plug.Conn.Status.reason_phrase(code)})
  end

  defp now, do: System.monotonic_time(:millisecond)
end
