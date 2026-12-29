defmodule Intercord.Gateway.PublicLive do
  @moduledoc "Credential-free, newline-delimited guest invalidations."
  use Phoenix.Controller, formats: [:json]
  alias Intercord.Gateway.{LiveFeed, LiveSocket, PublicLiveSlots, Retro}

  @heartbeat 5_000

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
      catalog = Retro.directory().channels

      try do
        conn =
          conn
          |> put_resp_content_type("application/x-ndjson")
          |> put_resp_header("content-encoding", "identity")
          |> put_resp_header("x-accel-buffering", "no")
          |> close_http1()
          |> send_chunked(200)

        ready = List.last(frames)

        case replay(conn, channel, frames, feed, ref) do
          {:ok, conn} ->
            loop(conn, channel, feed, ref, monitor, ready, catalog, now() + @heartbeat)

          {:end, conn} ->
            conn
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
      Application.get_env(:gateway, :membership) -> {:error, :not_found}
      channel == :web_catalog -> :ok
      true -> Retro.authorize(channel, :history)
    end
  end

  defp replay(conn, channel, frames, feed, ref) do
    Enum.reduce_while(frames, {:ok, conn}, fn frame, {:ok, conn} ->
      case deliver(conn, channel, frame) do
        {:ok, next} ->
          if frame.op != "ready", do: LiveFeed.web_written(feed, channel, ref)
          {:cont, {:ok, next}}

        ended ->
          {:halt, ended}
      end
    end)
  end

  defp loop(conn, channel, feed, ref, monitor, last, catalog, deadline) do
    # Skip the remaining queue when the feed has marked this reader as stalled.
    receive do
      {:web_end, ^ref} -> conn
      {:DOWN, ^monitor, :process, _, _} -> conn
    after
      0 ->
        wait(conn, channel, feed, ref, monitor, last, catalog, deadline)
    end
  end

  defp wait(conn, channel, feed, ref, monitor, last, catalog, deadline) do
    wait = deadline - now()

    notice =
      if wait <= 0 do
        :heartbeat
      else
        receive do
          {:web_live, ^ref, event} -> event
          {:web_end, ^ref} -> :end
          {:DOWN, ^monitor, :process, _, _} -> :end
        after
          wait -> :heartbeat
        end
      end

    case notice do
      :end ->
        conn

      :heartbeat ->
        current = Retro.directory().channels

        frame = %{
          op: if(current == catalog, do: "pong", else: "catalog"),
          epoch: last.epoch,
          seq: last.seq
        }

        case deliver(conn, channel, frame) do
          {:ok, next} ->
            loop(next, channel, feed, ref, monitor, last, current, now() + @heartbeat)

          {:end, conn} ->
            conn
        end

      event ->
        case deliver(conn, channel, event) do
          {:ok, next} ->
            LiveFeed.web_written(feed, channel, ref)
            loop(next, channel, feed, ref, monitor, event, catalog, deadline)

          {:end, conn} ->
            conn
        end
    end
  end

  defp deliver(conn, channel, frame) do
    with :ok <- authorize(channel), {:ok, next} <- chunk(conn, [Jason.encode!(frame), "\n"]) do
      {:ok, next}
    else
      {:error, _} -> {:end, conn}
    end
  end

  defp address(conn) do
    case conn.remote_ip do
      {:local, _} ->
        # This socket is writable only by the gateway and its reverse proxy.
        # On TCP the header is untrusted and has no effect.
        with [value] when byte_size(value) <= 45 <-
               get_req_header(conn, "x-intercord-live-address"),
             {:ok, ip} <- :inet.parse_strict_address(String.to_charlist(value)),
             do: ip,
             else: (_ -> :local)

      peer ->
        peer
    end
  end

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
