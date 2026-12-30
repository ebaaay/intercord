defmodule Intercord.Gateway.CrashLogTest do
  # Failing requests, sockets, tasks and bare processes. Every marker stands for
  # a message text or a sign-in value.
  use ExUnit.Case, async: false
  import ExUnit.CaptureLog

  defmodule Socket do
    @behaviour WebSock

    @impl true
    def init(state) do
      send(:crash_log_test, {:socket, self()})
      send(self(), {:event, %{text: "MARKER-event"}})
      {:ok, state}
    end

    @impl true
    def handle_in(_, state), do: {:ok, state}

    @impl true
    def handle_info({:event, event}, state), do: {Map.fetch!(event, :missing), state}
  end

  defmodule Server do
    @behaviour Plug

    @impl true
    def init(options), do: options

    # A marker in the state, in the arguments of the stack, or in the error.
    @impl true
    def call(%{path_info: ["socket"]} = conn, _),
      do: WebSockAdapter.upgrade(conn, Socket, %{sign_in: "MARKER-state"}, [])

    def call(%{path_info: ["arguments"]}, _), do: only_nil(marker("MARKER-argument"))
    def call(%{path_info: ["value"]}, _),
      do: {:ok, _} = Application.get_env(:gateway, :unset, {:error, "MARKER-value"})

    def only_nil(nil), do: nil
    # Hides the value from the compiler's type checker.
    def marker(text), do: Enum.random([text])
  end

  # What the web server logs while it answers one request.
  defp served(path, headers \\ "") do
    Process.register(self(), :crash_log_test)
    options = [plug: Server, ip: {127, 0, 0, 1}, port: 0, startup_log: false]
    server = start_supervised!({Bandit, options}, id: :served)
    {:ok, {_, port}} = ThousandIsland.listener_info(server)

    log =
      capture_log(fn ->
        {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])
        :ok = :gen_tcp.send(socket, "GET #{path} HTTP/1.1\r\nhost: localhost\r\n#{headers}\r\n")
        answered(socket)
        # A socket is closed before its process has written its report.
        receive do: ({:socket, pid} -> ended(pid)), after: (0 -> :ok)
        Logger.flush()
      end)

    stop_supervised!(:served)
    Process.unregister(:crash_log_test)
    log
  end

  # A 500 answer keeps the connection, a failed socket closes it.
  defp answered(socket) do
    case :gen_tcp.recv(socket, 0, 5_000) do
      {:ok, "HTTP/1.1 500" <> _} -> :ok
      {:ok, _} -> answered(socket)
      {:error, :closed} -> :ok
    end
  end

  defp ended(pid) do
    monitor = Process.monitor(pid)
    assert_receive {:DOWN, ^monitor, :process, ^pid, _}, 5_000
  end

  defp quiet(log, kind) do
    assert log =~ "failed with #{kind}"
    assert log =~ "crash_log_test.exs:"
    refute log =~ "MARKER"
  end

  test "a failing request logs where and how, not what" do
    quiet(served("/arguments"), "FunctionClauseError")
    quiet(served("/value"), "MatchError")
  end

  test "a failing socket logs neither its event nor its state" do
    upgrade =
      "connection: upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\n" <>
        "sec-websocket-key: #{Base.encode64(:crypto.strong_rand_bytes(16))}\r\n"

    quiet(served("/socket", upgrade), "KeyError")
  end

  test "a failing task or bare process does not log its values" do
    for start <- [&Task.start/1, &{:ok, spawn(&1)}] do
      log =
        capture_log(fn ->
          {:ok, pid} = start.(fn -> Server.only_nil(Server.marker("MARKER-task")) end)
          ended(pid)
          # The runtime reports a bare process just after it has ended.
          Process.sleep(100)
          Logger.flush()
        end)

      quiet(log, "FunctionClauseError")
    end
  end

  test "a reason of an unforeseen shape is left out too, without raising" do
    for crash <- [:odd, {:odd, "MARKER-stack"}, {"MARKER-reason", []}] do
      event = %{msg: {:string, "MARKER-text"}, meta: %{crash_reason: crash, pid: self()}}
      refute inspect(Intercord.Gateway.CrashLog.filter(event, [])) =~ "MARKER"
    end
  end

  # Logger would remove a filter that raises, and write this report as it is.
  test "a report that cannot be rewritten is dropped" do
    crash = {:odd, [{__MODULE__, :run, 0, "MARKER-location"}]}
    event = %{msg: {:string, "MARKER-text"}, meta: %{crash_reason: crash, pid: self()}}
    assert Intercord.Gateway.CrashLog.filter(event, []) == :stop
  end

  # Phoenix would log the raw reason of an error that it renders, values and all.
  test "rendered errors are not logged a second time" do
    endpoint = Application.fetch_env!(:gateway, Intercord.Gateway.Endpoint)
    assert endpoint[:render_errors][:log] == false
  end
end
