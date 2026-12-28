defmodule Intercord.Gateway.RequestBody do
  @moduledoc """
  Reads a request body, and keeps the connection in step with it.

  `Plug.Conn.read_body/2` returns a new connection that knows how much of the
  body was read. If the response is sent on the old one, the web server takes
  the body for unread, and drops as many bytes of the next request on the same
  connection. The code that sends a response often no longer has the new one, so
  this module remembers it for the request, and `finish/1` puts it back.
  """

  @piece 65_536
  @file_piece 524_288
  @pause_ms 15_000
  @discard_ms 15_000

  @doc "Forget the earlier request on this connection. Call it first for every request."
  def start(conn) do
    Process.delete(__MODULE__)
    conn
  end

  @doc """
  At most `limit` bytes, or `:too_large`. A second call for the same request
  finds an empty body, never the start of the next request.
  """
  def read(conn, limit) do
    case Plug.Conn.read_body(finish(conn), length: limit, read_length: limit) do
      {:error, _} ->
        :error

      {status, data, conn} ->
        Process.put(__MODULE__, conn.adapter)
        if status == :ok and byte_size(data) <= limit, do: {:ok, data}, else: :too_large
    end
  end

  @doc """
  As `read/2`, for a file on a slow line. It may take `limit_ms` in all, but each
  piece of 512 KiB has to arrive within 15 seconds.
  """
  def read_slowly(conn, limit, limit_ms, pause_ms \\ @pause_ms) do
    deadline = System.monotonic_time(:millisecond) + limit_ms
    read_pieces(finish(conn), limit, deadline, pause_ms, [])
  end

  defp read_pieces(conn, limit, deadline, pause_ms, read) do
    left = max(deadline - System.monotonic_time(:millisecond), 0)
    size = min(@file_piece, limit)
    opts = [length: size, read_length: size, read_timeout: min(left, pause_ms)]

    case Plug.Conn.read_body(conn, opts) do
      {:error, _} ->
        :error

      {status, data, conn} ->
        Process.put(__MODULE__, conn.adapter)
        limit = limit - byte_size(data)

        cond do
          limit < 0 or (limit == 0 and status == :more) -> :too_large
          status == :ok -> {:ok, IO.iodata_to_binary([read | data])}
          true -> read_pieces(conn, limit, deadline, pause_ms, [read | data])
        end
    end
  end

  @doc "The connection to send the response on. Harmless if nothing was read."
  def finish(conn) do
    case Process.get(__MODULE__) do
      nil -> conn
      adapter -> %{conn | adapter: adapter}
    end
  end

  @doc """
  Read and drop what is left of the body, after the response is sent.

  The web server does this itself, but it first collects up to 8 MB in memory,
  also for a request that was refused without a look at its body.
  """
  def discard(conn, limit_ms \\ @discard_ms) do
    discard_until(conn, System.monotonic_time(:millisecond) + limit_ms)
  end

  defp discard_until(conn, deadline) do
    left = deadline - System.monotonic_time(:millisecond)

    if left <= 0 do
      # The web server closes the connection.
      raise Bandit.HTTPError, message: "Request body took too long", plug_status: :request_timeout
    end

    case Plug.Conn.read_body(conn, length: @piece, read_length: @piece, read_timeout: left) do
      {:more, _, conn} -> discard_until(conn, deadline)
      {:ok, _, conn} -> conn
      {:error, _} -> conn
    end
  end
end
