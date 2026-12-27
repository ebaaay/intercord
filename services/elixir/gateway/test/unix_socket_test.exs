defmodule Intercord.Gateway.UnixSocketTest do
  # Reads the settings of a real release, so it changes the environment.
  use ExUnit.Case, async: false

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

  test "the gateway listens on a loopback port unless a socket is set" do
    assert http(%{"PORT" => "4100"}) == [ip: {127, 0, 0, 1}, port: 4100]
    assert http(%{"INTERCORD_GATEWAY_SOCKET" => "/run/x/web.sock"}) == [ip: {:local, "/run/x/web.sock"}, port: 0]
    assert_raise RuntimeError, ~r/absolute path/, fn -> http(%{"INTERCORD_GATEWAY_SOCKET" => "web.sock"}) end
  end

  @tag skip: match?({:win32, _}, :os.type()) && "Windows has no Unix sockets here"
  test "the web server answers on the socket" do
    path = Path.join(System.tmp_dir!(), "gateway-#{System.unique_integer([:positive])}.sock")
    on_exit(fn -> File.rm(path) end)
    options = http(%{"INTERCORD_GATEWAY_SOCKET" => path})
    start_supervised!({Bandit, [plug: Intercord.Gateway.Endpoint, startup_log: false] ++ options})

    {:ok, socket} = :gen_tcp.connect({:local, path}, 0, [:binary, active: false])
    :ok = :gen_tcp.send(socket, "GET /health HTTP/1.1\r\nHost: chat.example\r\nConnection: close\r\n\r\n")
    {:ok, answer} = :gen_tcp.recv(socket, 0, 5000)
    assert answer =~ ~r/^HTTP\/1\.1 200 /
  end
end
