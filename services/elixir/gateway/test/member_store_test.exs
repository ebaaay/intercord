defmodule Intercord.Gateway.MemberStoreTest do
  use ExUnit.Case, async: false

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
