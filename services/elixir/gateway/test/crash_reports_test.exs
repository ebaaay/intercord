defmodule Intercord.Gateway.CrashReportsTest do
  # A failing process must not put what it was handling into any log. Every
  # marker stands for a message text, bearer, proof or answer.
  use ExUnit.Case, async: false

  alias Intercord.Gateway.{LabStore, MemberStore, NoticeTurns, UploadSlots, VoiceCalls, VoiceLeases, VoiceSfu, VoiceTurn, WorkerLine}

  @moduletag :capture_log

  # Every log event, also the reports of :proc_lib and supervisors that an
  # operator can turn on.
  setup do
    primary = :logger.get_primary_config()
    {translate, extra} = primary.filters[:logger_translator]
    filters = Keyword.put(primary.filters, :logger_translator, {translate, %{extra | sasl: true}})
    :ok = :logger.set_primary_config(%{primary | filters: filters})
    :ok = :logger.add_handler(__MODULE__, __MODULE__, %{level: :all, config: %{test: self()}})

    on_exit(fn ->
      :logger.remove_handler(__MODULE__)
      :logger.set_primary_config(primary)
    end)

    Process.flag(:trap_exit, true)
    :ok
  end

  def log(event, %{config: %{test: test}}), do: send(test, {:log, event})

  defp store do
    config = %{origin: "https://intercord.test", community: "c", executable: "/no/such/worker"}
    {:ok, pid} = GenServer.start_link(MemberStore, config, name: MemberStore)
    pid
  end

  defp events(found \\ []) do
    receive do
      {:log, event} -> events([event | found])
    after
      100 -> found
    end
  end

  defp text(%{msg: {:string, chardata}, meta: meta}),
    do: IO.chardata_to_string(chardata) <> everything(meta)

  defp text(event), do: everything(event)

  defp everything(term), do: inspect(term, limit: :infinity, printable_limit: :infinity)

  # Both the error report and the :proc_lib report were written, and no log
  # holds a marker.
  defp quiet_exit(pid) do
    assert_receive {:EXIT, ^pid, reason}, 5_000
    events = events()
    assert Enum.any?(events, &(&1.meta[:domain] == [:otp]))
    assert Enum.any?(events, &(&1.meta[:domain] == [:otp, :sasl]))
    assert Enum.any?(events, &(&1.meta[:domain] == [:otp] and text(&1) =~ "failed with "))
    logged = Enum.map_join(events, "\n", &text/1)
    refute logged =~ "MARKER"
    {logged, reason}
  end

  # Waits until a sent message is in the mailbox of a suspended process.
  defp queued(pid, count) do
    case Process.info(pid, :message_queue_len) do
      {:message_queue_len, n} when n >= count -> :ok
      _ -> queued(pid, count)
    end
  end

  # Fail with a marker in the state, in the message that is being handled and in
  # one that is still waiting.
  defp fail_while_holding_markers(pid, kind) do
    :sys.replace_state(pid, &Map.put(&1, :marker, "MARKER-state"))
    :sys.suspend(pid)

    # The caller of a call does not catch, so it fails on the exit reason.
    caller =
      case kind do
        :call ->
          {:ok, caller} = Task.start(fn -> GenServer.call(pid, {:fail, "MARKER-message"}) end)
          Process.monitor(caller)

        :cast ->
          GenServer.cast(pid, {:fail, "MARKER-message"})
          nil
      end

    queued(pid, 1)
    send(pid, {:noise, "MARKER-mailbox"})
    :sys.resume(pid)
    if caller, do: assert_receive({:DOWN, ^caller, _, _, _}, 5_000)
    {logged, reason} = quiet_exit(pid)

    # The exit reason itself still holds what was being handled. It gets into a
    # log only through a process that fails on it, as the caller's report shows.
    if caller do
      assert everything(reason) =~ "MARKER"
      assert logged =~ "failed with :function_clause"
    end

    logged
  end

  test "the member store says where it failed, not what" do
    logged = fail_while_holding_markers(store(), :call)
    assert logged =~ "member_store.ex"
    assert logged =~ "failed with FunctionClauseError"
  end

  test "voice leases, the SFU connection, upload slots and notice turns do not log what they hold" do
    for {module, argument, kind} <- [
          {VoiceLeases, %{leases: %{}, reservations: %{}}, :call},
          {VoiceSfu, [path: "/no/such/socket", scope: {"https://intercord.test", "c"}], :call},
          {UploadSlots, [], :call},
          {NoticeTurns, nil, :cast}
        ] do
      {:ok, pid} = GenServer.start_link(module, argument)
      assert fail_while_holding_markers(pid, kind) =~ "failed with ", inspect(module)
    end
  end

  test "the calls do not log what they hold" do
    start_supervised!(VoiceLeases)
    start_supervised!({VoiceSfu, path: "/no/such/socket", scope: {"https://intercord.test", "c"}})
    turn = %VoiceTurn{urls: [], secret: "MARKER-turn"}
    config = %{origin: "https://intercord.test", community: "c", key: "MARKER-key"}
    {:ok, pid} = GenServer.start_link(VoiceCalls, %{config: config, turn: turn})
    assert fail_while_holding_markers(pid, :call) =~ "failed with FunctionClauseError"
  end

  @tag :tmp_dir
  test "the lab store does not log what it holds", %{tmp_dir: dir} do
    options = [path: Path.join(dir, "lab.dets"), origin: "https://intercord.test"]
    {:ok, pid} = GenServer.start_link(LabStore, options)
    assert fail_while_holding_markers(pid, :call) =~ "failed with "
  end

  test "an answer of the worker that cannot be handled is not logged" do
    pid = store()
    current = %{from: :nobody, id: make_ref(), timer: make_ref(), max_reply: 1_000, names: [], began: 0, authority: nil}
    :sys.replace_state(pid, &%{&1 | port: :worker, current: current})
    send(pid, {:worker, {:data, Jason.encode!(%{ok: true, content: "MARKER-answer"})}})
    quiet_exit(pid)
  end

  test "a waiting command is not logged, and its caller learns only that it failed" do
    pid = store()
    current = %{from: :connect, id: make_ref(), timer: make_ref(), max_reply: 1_000}
    :sys.replace_state(pid, &%{&1 | port: :worker, current: current})

    command = %{op: "post", session: "MARKER-session", content: "MARKER-text"}
    caller = Task.async(fn -> MemberStore.request(command) end)

    Stream.repeatedly(fn -> :sys.get_state(pid).line end)
    |> Enum.find(&(WorkerLine.waiting(&1) == 1))

    spawn(fn -> catch_exit(GenServer.call(pid, :fail)) end)
    assert {_, _} = quiet_exit(pid)
    assert Task.await(caller) == {:error, 503}
  end

  test "a stop for an outside reason does not log the state" do
    pid = store()
    :sys.replace_state(pid, &Map.put(&1, :marker, "MARKER-state"))
    GenServer.stop(pid, :broken)
    assert_receive {:EXIT, ^pid, :broken}
    events = events()
    assert events != []
    refute Enum.map_join(events, "\n", &text/1) =~ "MARKER"
  end
end
