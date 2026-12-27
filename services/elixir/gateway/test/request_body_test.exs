defmodule Intercord.Gateway.RequestBodyTest do
  # Requests over a real connection. `Phoenix.ConnTest` has none, so it cannot
  # notice when a request and the next one on its connection get out of step.
  use ExUnit.Case, async: false
  import Intercord.Gateway.MemberCase, only: [active: 1, command: 0, member_gateway: 1, random: 0, respond: 2]
  alias Intercord.Gateway.{LabStore, RequestBody, Retro}

  @token String.duplicate("A", 43)

  setup do
    server =
      start_supervised!(
        {Bandit, plug: Intercord.Gateway.Endpoint, ip: :loopback, port: 0, startup_log: false}
      )

    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    {:ok, socket} = :gen_tcp.connect(~c"localhost", port, [:binary, active: false, nodelay: true])
    %{socket: socket}
  end

  describe "member gateway" do
    setup do: member_gateway(%{community: Retro.id()})

    for {name, method, path, body, status} <- [
          {"accepted and refused later", "POST", "/membership/join", ~s({}), 422},
          {"not JSON", "POST", "/membership/join", ~s({"proof"), 400},
          {"larger than allowed", "POST", "/membership/join", :large, 413},
          {"an upload", "POST", "/attachments", ~s({}), 422}
        ] do
      test "the next request is intact after a body that is #{name}", %{socket: socket} do
        path = "/v1/communities/#{Retro.id()}#{unquote(path)}"
        request = Task.async(fn -> exchange(socket, unquote(method), path, unquote(body)) end)

        if unquote(path) == "/attachments" do
          {from, %{"op" => "auth"}} = command()
          respond(from, active("m_" <> random()))
        end

        assert Task.await(request) == unquote(status)
        # Only this path without a session answers 401. A damaged one does not.
        assert next(socket, "/v1/communities/#{Retro.id()}/channels") == 401
        assert next(socket, "/v1/communities/#{Retro.id()}/channels") == 401
      end
    end
  end

  test "the next request is intact after a body that the demo refuses", %{socket: socket} do
    Application.put_env(:gateway, :lab, token_hash: :crypto.hash(:sha256, @token))
    on_exit(fn -> Application.delete_env(:gateway, :lab) end)
    path = "/v1/channels/general/messages"
    assert exchange(socket, "POST", path, ~s({"content":7})) == 422
    assert next(socket, "/.well-known/communities") == 200
    assert next(socket, "/.well-known/communities") == 200
  end

  test "the next request is intact after a post that the demo accepts", %{socket: socket} do
    path = Path.join(System.tmp_dir!(), "request-body-#{System.unique_integer([:positive])}")
    hash = :crypto.hash(:sha256, @token)
    opts = [origin: "https://intercord.test", token_hash: hash, path: path, limit: 10]
    Application.put_env(:gateway, :lab, opts)

    on_exit(fn ->
      Application.delete_env(:gateway, :lab)
      File.rm(path)
    end)

    start_supervised!({LabStore, opts})
    body = ~s({"content":"hello","nonce":"request-body-test"})
    assert exchange(socket, "POST", "/v1/channels/general/messages", body) == 200
    assert next(socket, "/.well-known/communities") == 200
  end

  test "a second read finds an empty body, not the next request" do
    conn = Plug.Test.conn("POST", "/", "first") |> RequestBody.start()
    assert RequestBody.read(conn, 100) == {:ok, "first"}
    assert RequestBody.read(conn, 100) == {:ok, ""}
  end

  describe "a file on a slow line" do
    # Reads as an upload does, with shorter times: a second for each piece, and
    # five in all, or half of one.
    defmodule Slow do
      def init(opts), do: opts

      def call(conn, _) do
        conn = RequestBody.start(conn)

        time = if conn.request_path == "/short", do: 500, else: 5_000

        answer =
          case RequestBody.read_slowly(conn, 2_000_000, time, 1_000) do
            {:ok, data} -> Integer.to_string(byte_size(data))
            other -> inspect(other)
          end

        conn |> RequestBody.finish() |> Plug.Conn.send_resp(200, answer)
      end
    end

    setup do
      server =
        start_supervised!({Bandit, plug: Slow, ip: :loopback, port: 0, startup_log: false},
          id: :slow
        )

      {:ok, {_, port}} = ThousandIsland.listener_info(server)
      {:ok, socket} = :gen_tcp.connect(~c"localhost", port, [:binary, active: false, nodelay: true])
      %{socket: socket}
    end

    # Pieces of 512 KiB, the last one shorter, with a pause before each.
    defp send_file(socket, size, pause) do
      send_head(socket, "POST", "/", ["content-length: #{size}\r\n"])

      for at <- 0..div(size - 1, 524_288) do
        Process.sleep(pause)
        :gen_tcp.send(socket, String.duplicate("x", min(524_288, size - at * 524_288)))
      end

      {:ok, answer} = :gen_tcp.recv(socket, 0, 3_000)
      answer
    end

    test "arrives whole if it keeps coming, and the connection goes on", %{socket: socket} do
      # In all longer than one piece may take.
      for size <- [2_000_000, 1_572_864, 3] do
        assert send_file(socket, size, 300) =~ ~r/\r\n\r\n#{size}\z/
      end
    end

    test "is refused at the first byte too many", %{socket: socket} do
      assert send_file(socket, 2_000_001, 0) =~ ":too_large"
    end

    test "ends if it stops for too long", %{socket: socket} do
      started = System.monotonic_time(:millisecond)
      send_head(socket, "POST", "/", ["content-length: 2000000\r\n"])
      assert {:ok, "HTTP/1.1 408" <> _} = :gen_tcp.recv(socket, 0, 4_000)
      assert System.monotonic_time(:millisecond) - started < 4_000
    end

    test "ends after its time in all, although it keeps coming", %{socket: socket} do
      send_head(socket, "POST", "/short", ["content-length: 2000000\r\n"])

      for _ <- 1..4 do
        Process.sleep(250)
        :gen_tcp.send(socket, String.duplicate("x", 500_000))
      end

      # The answer can be lost, because the connection closes with bytes unread.
      case :gen_tcp.recv(socket, 0, 3_000) do
        {:ok, answer} -> assert "HTTP/1.1 408" <> _ = answer
        {:error, reason} -> assert reason != :timeout
      end
    end
  end

  describe "a body that nobody wants" do
    # Answers at once and then drops the body for a limited time.
    def init(opts), do: opts

    def call(conn, _) do
      limit = %{"/" => 5_000, "/stalled" => 300, "/late" => 0}[conn.request_path]
      conn |> Plug.Conn.send_resp(200, "ok") |> RequestBody.discard(limit)
    end

    setup context do
      server =
        start_supervised!(
          {Bandit, plug: __MODULE__, ip: :loopback, port: 0, startup_log: false},
          id: :discarding
        )

      {:ok, {_, port}} = ThousandIsland.listener_info(server)
      {:ok, socket} = :gen_tcp.connect(~c"localhost", port, [:binary, active: false, nodelay: true])
      send_head(socket, "POST", context[:path] || "/", ["content-length: 6000000\r\n"])
      assert status(socket) == 200
      %{socket: socket}
    end

    test "is dropped, and the connection goes on", %{socket: socket} do
      :ok = :gen_tcp.send(socket, String.duplicate(" ", 6_000_000))
      assert next(socket, "/") == 200
    end

    @tag path: "/stalled"
    test "closes the connection if it stops coming", %{socket: socket} do
      :ok = :gen_tcp.send(socket, String.duplicate(" ", 100_000))
      assert {:error, reason} = :gen_tcp.recv(socket, 0, 3_000)
      assert reason != :timeout
    end

    @tag path: "/late"
    test "closes the connection when the time is over, although more is coming", %{socket: socket} do
      :gen_tcp.send(socket, String.duplicate(" ", 6_000_000))
      assert {:error, reason} = :gen_tcp.recv(socket, 0, 3_000)
      assert reason != :timeout
    end
  end

  # The body follows in a packet of its own, as it does for most clients.
  defp exchange(socket, method, path, body) do
    body = if body == :large, do: String.duplicate(" ", 300 * 1024), else: body

    send_head(socket, method, path, [
      "authorization: Bearer #{@token}\r\n",
      "content-type: application/json\r\n",
      "content-length: #{byte_size(body)}\r\n"
    ])

    Process.sleep(50)
    :ok = :gen_tcp.send(socket, body)
    status(socket)
  end

  defp next(socket, path) do
    send_head(socket, "GET", path, [])
    status(socket)
  end

  defp send_head(socket, method, path, headers) do
    :ok =
      :gen_tcp.send(socket, [
        "#{method} #{path} HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\n",
        headers,
        "\r\n"
      ])
  end

  defp status(socket, data \\ "") do
    {:ok, more} = :gen_tcp.recv(socket, 0, 5_000)
    data = data <> more

    with [head, body] <- String.split(data, "\r\n\r\n", parts: 2),
         [_, length] <- Regex.run(~r/\r\ncontent-length: (\d+)/i, head),
         true <- byte_size(body) >= String.to_integer(length) do
      <<"HTTP/1.1 ", status::binary-size(3), _::binary>> = head
      String.to_integer(status)
    else
      _ -> status(socket, data)
    end
  end
end
