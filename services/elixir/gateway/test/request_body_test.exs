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

  describe "a body that nobody wants" do
    # Answers at once and then drops the body, for at most 300 ms, or 0 ms.
    def init(opts), do: opts

    def call(conn, _) do
      limit = if conn.request_path == "/late", do: 0, else: 300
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
