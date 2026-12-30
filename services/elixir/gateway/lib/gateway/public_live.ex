defmodule Intercord.Gateway.PublicLive do
  @moduledoc "Credential-free, newline-delimited guest invalidations."
  use Phoenix.Controller, formats: [:json]
  alias Intercord.Gateway.{LiveFeed, LiveSocket, PublicLiveSlots, Retro}

  @missing {:error, :not_found}
  # Leave after two missed heartbeats even if the feed process is still alive.
  @idle_timeout 10_000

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
    with {:ok, revision} <- current_public(channel),
         {:ok, cursor} <- LiveSocket.cursor(conn.query_string),
         {:ok, frames, feed, ref} <- LiveFeed.subscribe_web(channel, cursor) do
      monitor = Process.monitor(feed)

      state = %{
        channel: channel,
        feed: feed,
        ref: ref,
        monitor: monitor,
        cursor: List.last(frames),
        revision: revision
      }

      try do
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
    with {:ok, _} <- current_public(channel), do: :ok
  end

  defp current_public(channel) do
    if Application.get_env(:gateway, :membership) do
      @missing
    else
      {revision, public} = Retro.public_index()

      if channel == :web_catalog or MapSet.member?(public, channel),
        do: {:ok, revision},
        else: @missing
    end
  end

  defp replay(frame, {:ok, conn}, state) do
    with :ok <- authorize(state.channel), {:ok, _} = sent <- write(conn, frame, state) do
      {:cont, sent}
    else
      _ -> {:halt, {:end, conn}}
    end
  end

  defp loop(conn, state) do
    with {:notice, notice} <- next_notice(state.ref, state.monitor),
         {:ok, revision} <- current_public(state.channel),
         {frame, next} <- frame(notice, state, revision),
         {:ok, updated} <- write(conn, frame, state) do
      loop(updated, next)
    else
      _ -> conn
    end
  end

  defp next_notice(ref, monitor) do
    # Skip the remaining queue when the feed has marked this reader as stalled.
    receive do
      {:web_end, ^ref} -> :end
      {:DOWN, ^monitor, :process, _, _} -> :end
    after
      0 ->
        receive do
          {:web_live, ^ref, notice} -> {:notice, notice}
          {:web_end, ^ref} -> :end
          {:DOWN, ^monitor, :process, _, _} -> :end
        after
          @idle_timeout -> :end
        end
    end
  end

  defp frame({:beat, sampled, activity}, state, current) do
    op =
      cond do
        current != state.revision -> "catalog"
        sampled == current and activity -> "activity"
        true -> "pong"
      end

    {%{op: op, epoch: state.cursor.epoch, seq: state.cursor.seq}, %{state | revision: current}}
  end

  defp frame(event, state, _), do: {event, %{state | cursor: event}}

  defp write(conn, frame, state) do
    with {:ok, next} <- chunk(conn, [Jason.encode!(frame), "\n"]) do
      if frame.op != "ready", do: LiveFeed.web_written(state.feed, state.channel, state.ref)
      {:ok, next}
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
end
