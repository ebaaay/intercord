defmodule Intercord.Gateway.UnixSocketTest do
  # Reads the settings of a real release, so it changes the environment.
  use ExUnit.Case, async: false

  alias Intercord.Gateway.WebSocketFile

  @runtime Path.expand("../../../../config/runtime.exs", __DIR__)

  defp http(changes) do
    changes = Map.merge(%{"INTERCORD_ORIGIN" => "https://chat.example", "PORT" => nil, "INTERCORD_GATEWAY_SOCKET" => nil}, changes)
    before = Map.new(changes, fn {name, _} -> {name, System.get_env(name)} end)
    set = fn values -> Enum.each(values, fn {name, value} -> if value, do: System.put_env(name, value), else: System.delete_env(name) end) end
    set.(changes)

    try do
      Config.Reader.read!(@runtime, env: :prod)[:gateway][Intercord.Gateway.Endpoint][:http]
    after
      set.(before)
    end
  end

  test "a port needs no preparation" do
    for endpoint <- [[server: true, http: [ip: {127, 0, 0, 1}, port: 4100]], [server: false], []] do
      assert {WebSocketFile.check!(endpoint), WebSocketFile.open!(endpoint)} == {:ok, :ok}
    end
  end

  test "the gateway listens on a loopback port unless a socket is set" do
    assert http(%{"PORT" => "4100"}) == [ip: {127, 0, 0, 1}, port: 4100]
    assert http(%{"INTERCORD_GATEWAY_SOCKET" => "/run/x/web.sock"}) == [ip: {:local, "/run/x/web.sock"}, port: 0]
    assert_raise RuntimeError, ~r/absolute path/, fn -> http(%{"INTERCORD_GATEWAY_SOCKET" => "web.sock"}) end
  end

  @tag skip: match?({:win32, _}, :os.type()) && "Windows has no Unix sockets here"
  test "the web server answers on the socket" do
    folder = Path.join(System.tmp_dir!(), "gateway-#{System.unique_integer([:positive])}")
    File.mkdir!(folder)
    on_exit(fn -> File.rm_rf!(folder) end)
    path = Path.join(folder, "web.sock")
    options = http(%{"INTERCORD_GATEWAY_SOCKET" => path})
    endpoint = [server: true, http: options]

    # Others could take its place in a folder that they can write to.
    for mode <- [0o777, 0o1777, 0o770] do
      File.chmod!(folder, mode)
      assert_raise RuntimeError, ~r/^Others can write to/, fn -> WebSocketFile.check!(endpoint) end
    end

    File.chmod!(folder, 0o750)
    assert WebSocketFile.check!(endpoint) == :ok
    start_supervised!({Bandit, [plug: Intercord.Gateway.Endpoint, startup_log: false] ++ options})

    assert WebSocketFile.open!(endpoint) == :ok
    assert Bitwise.band(File.stat!(path).mode, 0o777) == 0o660
    assert_raise RuntimeError, ~r/^An old socket is in the way/, fn -> WebSocketFile.check!(endpoint) end

    {:ok, socket} = :gen_tcp.connect({:local, path}, 0, [:binary, active: false])
    :ok = :gen_tcp.send(socket, "GET /health HTTP/1.1\r\nHost: chat.example\r\nConnection: close\r\n\r\n")
    {:ok, answer} = :gen_tcp.recv(socket, 0, 5000)
    assert answer =~ ~r/^HTTP\/1\.1 200 /
  end
end
