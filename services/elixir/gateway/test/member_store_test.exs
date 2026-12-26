defmodule Intercord.Gateway.MemberStoreTest do
  use ExUnit.Case, async: false
  import ExUnit.CaptureLog

  alias Intercord.Gateway.MemberStore

  defp store do
    config = %{origin: "https://intercord.test", community: "c", executable: "/no/such/worker"}
    pid = start_supervised!({MemberStore, config})
    # Wait for the first failed connection.
    assert %{port: nil} = :sys.get_state(pid)
    pid
  end

  test "a command that never reached the worker is not an unknown outcome" do
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}

    pid = store()
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}

    :sys.suspend(pid)
    for _ <- 1..32, do: send(pid, :noise)
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}
    :sys.resume(pid)

    # A command that waited past its deadline is dropped, not sent late.
    past = System.monotonic_time(:millisecond) - 1
    assert GenServer.call(pid, {past, "{}", 1_024}) == :not_sent
  end

  @tag :tmp_dir
  @tag skip: match?({:win32, _}, :os.type()) && "needs a shell script as the worker"
  test "a worker that needs an upgrade is reported once and tried again later", %{tmp_dir: dir} do
    worker = Path.join(dir, "worker")

    ended = fn code ->
      File.write!(worker, "#!/bin/sh\nsleep 0.1\nexit #{code}\n")
      File.chmod!(worker, 0o700)
    end

    ended.(3)
    config = %{origin: "https://intercord.test", community: "c", executable: worker}

    first =
      capture_log(fn ->
        pid = start_supervised!({MemberStore, config})
        assert %{port: nil, told: 3} = :sys.get_state(pid)
      end)

    assert first =~ "run `intercord-mongo --upgrade`"
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}

    pid = Process.whereis(MemberStore)
    again = fn ->
      send(pid, :connect)
      :sys.get_state(pid)
    end

    # The same problem is not repeated, another one is.
    refute capture_log(again) =~ "intercord-mongo"
    ended.(4)
    assert capture_log(again) =~ "A newer version has upgraded this community"
    # An ordinary failure is no reason to tell the operator to upgrade.
    ended.(1)
    refute capture_log(again) =~ "community"
  end

  test "a command that was sent without a usable answer has an unknown outcome" do
    pid = store()
    echo = System.find_executable("cat") || flunk("cat is required")

    # `cat` takes the frame and returns it, which is not a worker reply.
    :sys.replace_state(pid, fn state ->
      port =
        Port.open({:spawn_executable, String.to_charlist(echo)}, [
          :binary,
          :use_stdio,
          :exit_status,
          {:packet, 4}
        ])

      %{state | port: port}
    end)

    assert MemberStore.request(%{op: "kick"}) == {:error, 503}
    # That closed the connection, so the next command is not sent.
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}
  end

  test "a port that closed before the command is not an unknown outcome" do
    pid = store()
    echo = System.find_executable("cat") || flunk("cat is required")

    :sys.replace_state(pid, fn state ->
      port = Port.open({:spawn_executable, String.to_charlist(echo)}, [:binary, {:packet, 4}])
      Port.close(port)
      %{state | port: port}
    end)

    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}
  end
end
