defmodule Intercord.Gateway.MemberStoreTest do
  use ExUnit.Case, async: false
  import ExUnit.CaptureLog

  alias Intercord.Gateway.{MemberStore, VoiceLeases, WorkerLine}

  defp store do
    config = %{origin: "https://intercord.test", community: "c", executable: "/no/such/worker"}
    pid = start_supervised!({MemberStore, config})
    # Wait for the first failed connection.
    assert %{port: nil} = :sys.get_state(pid)
    pid
  end

  defp from(deadline), do: {:from, {:short, :anyone}, [], deadline}

  # An attempt is over when its port is closed again.
  defp wait_for(pid, told, tries \\ 250) do
    case :sys.get_state(pid) do
      %{port: nil, told: ^told} ->
        :ok

      _ when tries > 0 ->
        Process.sleep(20)
        wait_for(pid, told, tries - 1)

      state ->
        flunk("the worker did not end: #{inspect(state)}")
    end
  end

  test "a command that never reached the worker is not an unknown outcome" do
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}

    pid = store()
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}

    :sys.suspend(pid)
    for _ <- 1..1_024, do: send(pid, :noise)
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}
    :sys.resume(pid)

    # A command that waited past its deadline is dropped, not sent late.
    past = System.monotonic_time(:millisecond) - 1
    assert GenServer.call(pid, {from(past), "{}", 1_024}) == :not_sent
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
        wait_for(pid, 3)
      end)

    assert first =~ "run `intercord-mongo --upgrade`"
    assert MemberStore.request(%{op: "kick"}) == {:error, :not_sent}

    pid = Process.whereis(MemberStore)

    again = fn code ->
      fn ->
        send(pid, :connect)
        assert %{port: port} = :sys.get_state(pid)
        assert port != nil
        wait_for(pid, code)
      end
    end

    # The same problem is not repeated, another one is.
    refute capture_log(again.(3)) =~ "intercord-mongo"
    ended.(4)
    assert capture_log(again.(4)) =~ "A newer version has upgraded this community"
    # An ordinary failure is no reason to tell the operator to upgrade.
    ended.(1)
    refute capture_log(again.(4)) =~ "community"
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

  # A worker that answers by operation, started the way the gateway starts one.
  defp fake(pid, deadlines) do
    node = System.find_executable("node") || flunk("node is required")

    :sys.replace_state(pid, fn state ->
      port =
        Port.open({:spawn_executable, String.to_charlist(node)}, [
          :binary,
          :use_stdio,
          :exit_status,
          {:packet, 4},
          args: [Path.join(__DIR__, "support/fake_worker.mjs")]
        ])

      %{state | port: port, deadlines: deadlines}
    end)

    # Wait until it runs, so that no test measures its start.
    assert {:ok, _} = MemberStore.request(%{op: "echo"})
  end

  test "restarting the port ends seats and fences new voice decisions" do
    pid = store()
    fake(pid, true)
    start_supervised!(VoiceLeases)
    scope = {"https://intercord.test", "c"}
    :sys.replace_state(pid, &%{&1 | voice_ready_at: System.monotonic_time(:millisecond)})
    assert {:ok, _} = MemberStore.request(%{op: "voice_admit"})
    {:ok, reservation} = VoiceLeases.reserve(scope, "session")
    {:ok, lease} =
      VoiceLeases.admit(reservation, %{
        member: "m_" <> String.duplicate("a", 43), generation: 1, channel: "voice", seat: "listen",
        session_expires: System.system_time(:millisecond) + 60_000
      })
    assert {:ok, %{seats: [_]}, _} = VoiceLeases.subscribe(scope)

    assert {:error, 503} = MemberStore.request(%{op: "exit"})
    assert_receive {:voice_cancel, %{target: :community, seats: [%{seat_id: seat_id}]}}
    assert seat_id == lease.seat_id
    fake(pid, true)
    assert {:error, :not_sent} = MemberStore.request(%{op: "voice_admit"})
    assert {:ok, _} = MemberStore.request(%{op: "echo"})
  end

  test "an oversized answer refuses only its own caller" do
    pid = store()
    fake(pid, true)
    port = :sys.get_state(pid).port
    limit = 1_048_576
    assert {:ok, %{"fill" => _}} = MemberStore.request(%{op: "size", bytes: limit})

    log =
      capture_log(fn ->
        # Commands of others already wait when the large answer arrives.
        test = self()

        for n <- 1..9 do
          command = if n == 1, do: %{op: "size", bytes: limit + 1}, else: %{op: "echo", n: n}
          spawn_link(fn -> send(test, {n, MemberStore.request(command)}) end)
        end

        assert_receive {1, {:error, 503}}, 5_000

        for n <- 2..9 do
          assert_receive {^n, {:ok, %{"received" => received}}}, 5_000
          assert %{"command" => %{"n" => ^n}} = Jason.decode!(received)
        end
      end)

    assert log =~ "Refused an answer of 1048577 bytes. The limit is 1048576."
    # The same worker goes on, with all its sessions.
    assert %{port: ^port, current: nil} = :sys.get_state(pid)
  end

  test "a Discord-shaped page with many mentions fits" do
    fake(store(), true)
    size = 3 * 1024 * 1024
    assert {:ok, %{"fill" => _}} = MemberStore.request(%{op: "discord_messages", bytes: size})
  end

  test "the largest picture fits both ways" do
    fake(store(), true)
    # 1,100,000 bytes as base64, with the other fields.
    size = 4 * div(1_100_000 + 2, 3) + 500

    for {get, set} <- [{"icon_get", "icon_set"}, {"banner_get", "banner_set"}] do
      assert {:ok, %{"fill" => fill}} = MemberStore.request(%{op: get, bytes: size})
      assert byte_size(fill) > size - 100

      command = %{op: set, image: String.duplicate("A", size)}
      assert {:ok, %{"length" => length}} = MemberStore.request(command)
      assert length > size
      assert MemberStore.request(%{command | op: "echo"}) == {:error, 413}
    end
  end

  test "the largest sticker fits" do
    fake(store(), true)
    # 524,288 bytes as base64, with words of four bytes for each character.
    command = %{op: "sticker_add", data: String.duplicate("A", 4 * div(524_288 + 2, 3)), words: String.duplicate("🟩", 330)}
    assert {:ok, %{"length" => length}} = MemberStore.request(command)
    # The worker counts two for each of these characters.
    assert length > byte_size(command.data) + 660
    assert MemberStore.request(%{command | op: "echo"}) == {:error, 413}
  end

  test "64 callers at once cannot get past the queue limit" do
    pid = store()
    fake(pid, true)
    test = self()

    callers =
      for _ <- 1..64 do
        spawn_link(fn ->
          receive do: (:go -> :ok)
          send(test, {:answer, MemberStore.request(%{op: "never"})})
        end)
      end

    for caller <- callers, do: send(caller, :go)

    # One command is with the worker and 31 wait. The other 32 hear at once.
    for _ <- 1..32, do: assert_receive({:answer, {:error, :not_sent}}, 1_000)
    refute_receive {:answer, _}, 200
    assert WorkerLine.waiting(:sys.get_state(pid).line) == 31

    # When the connection ends, only the sent command has an unknown outcome.
    Port.close(:sys.get_state(pid).port)
    send(pid, {:sys.get_state(pid).port, :closed})

    answers =
      for _ <- 1..32 do
        assert_receive {:answer, answer}, 1_000
        answer
      end

    assert Enum.frequencies(answers) == %{{:error, 503} => 1, {:error, :not_sent} => 31}
  end

  # Ask in processes of their own, so that all commands wait in the line together.
  defp ask(commands) do
    test = self()

    for {name, command} <- commands do
      spawn_link(fn -> send(test, {:served, name, MemberStore.request(command)}) end)
      # In this order.
      assert eventually(fn -> waits?(name, command) end)
    end
  end

  defp waits?(_, command) do
    bytes = Jason.encode!(command)
    state = :sys.get_state(MemberStore)
    Enum.any?(WorkerLine.commands(state.line), &(elem(&1, 3) == bytes))
  end

  # In the order in which the worker got them. Answers can overtake each other.
  defp served(count) do
    answers =
      for _ <- 1..count do
        assert_receive {:served, name, {:ok, %{"turn" => turn}}}, 5_000
        {turn, name}
      end

    answers |> Enum.sort() |> Enum.map(&elem(&1, 1))
  end

  defp held(fun) do
    go = Path.join(System.tmp_dir!(), "fake-worker-go-#{System.pid()}-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm(go) end)
    first = Task.async(fn -> MemberStore.request(%{op: "hold", until: go}) end)
    assert eventually(fn -> :sys.get_state(MemberStore).current end)
    result = fun.()
    File.write!(go, "")
    assert {:ok, _} = Task.await(first)
    result
  end

  test "all sign-ins of one member share a turn, also after a renewal" do
    fake(store(), true)

    for {op, fields} <- [
          {"auth", %{session: "phone", member: "ann", sign_in: "ann-1"}},
          {"join", %{session: "desk", member: "ann"}},
          {"renew", %{session: "desk", next: "desk-2", member: "ann"}},
          {"auth", %{session: "bob", member: "bob", sign_in: "bob-1"}}
        ],
        do: assert({:ok, _} = MemberStore.request(Map.put(fields, :op, op)))

    held(fn ->
      ask(for {name, n} <- Enum.with_index(["phone", "ann-1", "desk", "desk-2"]), do: {:ann, %{op: "echo", session: name, n: n}})
      ask(bob: %{op: "echo", session: "bob"})
    end)

    # Bob came last and has his turn after the first of the four.
    assert :bob in Enum.take(served(5), 2)
  end

  test "a check of the gateway does not wait behind the member's own requests" do
    fake(store(), true)
    assert {:ok, _} = MemberStore.request(%{op: "auth", session: "ann", member: "ann"})

    held(fn ->
      ask(for n <- 1..20, do: {:read, %{op: "history", session: "ann", n: n}})
      command = %{op: "directory", session: "ann"}
      test = self()
      spawn_link(fn -> send(test, {:served, :check, MemberStore.check(command)}) end)
      assert eventually(fn -> waits?(:check, command) end)
    end)

    # Others wait for its answer.
    assert :check in Enum.take(served(21), 2)
  end

  test "bearers that nobody knows share one place in the line, and the others keep theirs without the worker" do
    pid = store()
    fake(pid, true)
    assert {:ok, _} = MemberStore.request(%{op: "auth", session: "ann", member: "ann"})
    # Somebody who has not joined gets no session.
    assert {:ok, _} = MemberStore.request(%{op: "auth", session: "eve", member: "eve", active: false})
    assert Map.keys(:sys.get_state(pid).members) == ["ann"]

    held(fn ->
      ask(for n <- 1..6, do: {:unknown, %{op: "echo", session: "x#{n}"}})
      ask(ann: %{op: "echo", session: "ann"})
      %{lanes: lanes} = :sys.get_state(pid).line
      assert %{unknown: %{queue: queue}} = lanes.unknown.asking
      assert :queue.len(queue) == 6
      assert is_map_key(lanes.short.asking, {:member, "ann"})
    end)

    assert length(served(7)) == 7

    assert {:error, 503} = MemberStore.request(%{op: "exit"})
    # A member stays signed in when the worker ends, and does not wait with strangers.
    assert Map.keys(:sys.get_state(pid).members) == ["ann"]
  end

  # The process's own state and answers, without a worker, a caller or a clock.
  defp ask_state(state, session, op) do
    place = WorkerLine.place(%{op: op, session: session})
    far = System.monotonic_time(:millisecond) + 3_600_000
    MemberStore.handle_call({{:from, place, [], far}, "{}", 1_024}, {self(), make_ref()}, state)
  end

  defp fill(state, session, op, count \\ 0) do
    case ask_state(state, session, op) do
      {:noreply, state} -> fill(state, session, op, count + 1)
      {:reply, answer, _} -> {answer, count, state}
    end
  end

  defp busy_state(members) do
    now = System.monotonic_time(:millisecond)
    %{port: :worker, current: %{from: :nobody}, line: WorkerLine.new(), members: Map.new(members, &{&1, {&1, now}})}
  end

  test "a member with too many commands hears when to come back, and others get in" do
    assert {{:full, wait}, 31, state} = fill(busy_state(["ann", "bob"]), "ann", "history")
    assert wait in 100..5_000
    assert {:noreply, state} = ask_state(state, "bob", "history")
    # Without a member there is no time to promise.
    assert {:not_sent, _, _} = fill(state, "x", "history")
  end

  test "a member whose reads are refused can still post and stay in a call" do
    assert {{:full, _}, _, state} = fill(busy_state(["ann"]), "ann", "history")
    assert {{:full, _}, _, state} = fill(state, "ann", "directory")
    assert {:noreply, state} = ask_state(state, "ann", "auth")
    assert {:noreply, state} = ask_state(state, "ann", "post")
    assert {:noreply, _} = ask_state(state, "ann", "voice_admit")
  end

  test "ten devices of one member open together, and the post goes through" do
    fake(store(), true)
    for n <- 1..10, do: assert({:ok, _} = MemberStore.request(%{op: "auth", session: "ann-#{n}", member: "ann"}))
    test = self()

    held(fn ->
      for n <- 1..10, op <- ~w(history directory roles read_state ownership history) do
        spawn_link(fn -> send(test, {:read, MemberStore.request(%{op: op, session: "ann-#{n}"})}) end)
      end

      # Those beyond the limit have their answer, and all others wait.
      assert eventually(fn ->
               {:message_queue_len, refused} = Process.info(self(), :message_queue_len)
               refused > 0 and refused + WorkerLine.waiting(:sys.get_state(MemberStore).line) == 60
             end)

      assert_received {:read, {:error, {:rate_limited, _, false}}}
      ask(post: %{op: "post", session: "ann-3"})
    end)

    assert_receive {:served, :post, {:ok, _}}, 5_000
  end

  test "a command that is late or whose caller is gone never reaches the worker" do
    pid = store()
    fake(pid, true)
    assert {:ok, %{"turn" => turn}} = MemberStore.request(%{op: "echo"})

    late =
      held(fn ->
        soon = System.monotonic_time(:millisecond) + 50
        late = Task.async(fn -> GenServer.call(pid, {from(soon), ~s({"op":"echo","late":1}), 1_024}) end)
        gone = spawn(fn -> MemberStore.request(%{op: "echo", gone: 1}) end)
        assert eventually(fn -> waits?(:gone, %{op: "echo", gone: 1}) end)
        Process.exit(gone, :kill)
        Process.sleep(60)
        late
      end)

    assert Task.await(late) == :not_sent
    # The worker counts what it gets.
    assert {:ok, %{"turn" => next}} = MemberStore.request(%{op: "echo"})
    assert next == turn + 1
  end

  test "a sign-in that nobody has used for long is forgotten" do
    pid = store()
    fake(pid, true)
    assert {:ok, _} = MemberStore.request(%{op: "auth", session: "old", member: "ann"})
    long_ago = System.monotonic_time(:millisecond) - 21 * 60_000
    :sys.replace_state(pid, &%{&1 | swept: long_ago, members: %{"old" => {"ann", long_ago}}})
    assert {:ok, _} = MemberStore.request(%{op: "auth", session: "new", member: "ann"})
    assert Map.keys(:sys.get_state(pid).members) == ["new"]
  end

  test "the worker learns how much time is left, queue included" do
    pid = store()
    fake(pid, true)
    go = Path.join(System.tmp_dir!(), "fake-worker-go-#{System.pid()}-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm(go) end)
    now = fn -> System.monotonic_time(:millisecond) end

    # The first command is answered once this file exists.
    first = Task.async(fn -> MemberStore.request(%{op: "hold", until: go}) end)
    assert eventually(fn -> :sys.get_state(pid).current end)
    asked = now.()
    second = Task.async(fn -> MemberStore.request(%{op: "echo", word: "ä"}) end)
    assert eventually(fn -> WorkerLine.waiting(:sys.get_state(pid).line) == 1 end)
    Process.sleep(300)
    File.write!(go, "")
    assert {:ok, _} = Task.await(first)
    assert {:ok, %{"received" => received}} = Task.await(second)
    passed = now.() - asked

    assert %{"within_ms" => within, "command" => %{"op" => "echo", "word" => "ä"}} =
             Jason.decode!(received)

    # It has waited for at least 300 ms, and for no longer than all of this took.
    assert within in (5_000 - passed)..4_700
  end

  test "a worker that misses its deadline is given up and cannot answer later" do
    pid = store()
    fake(pid, true)
    port = :sys.get_state(pid).port
    started = System.monotonic_time(:millisecond)
    frame = Jason.encode!(%{op: "never"})
    waiting = Task.async(fn -> GenServer.call(pid, {from(started + 60_000), frame, 1_024}) end)
    # Shorten the running timer instead of waiting for the real five seconds.
    assert %{id: id} = eventually(fn -> :sys.get_state(pid).current end)
    send(pid, {:expired, make_ref()})
    assert :sys.get_state(pid).current.id == id
    send(pid, {:expired, id})
    assert Task.await(waiting) == nil
    assert :sys.get_state(pid).port == nil
    # A closed port may still flush for a moment.
    assert eventually(fn -> Port.info(port) == nil end)

    # The timer itself: 300 ms plus the time allowed for a busy machine.
    fake(pid, true)
    started = System.monotonic_time(:millisecond)
    assert GenServer.call(pid, {from(started + 300), frame, 1_024}) == nil
    assert (System.monotonic_time(:millisecond) - started) in 2_000..3_500
    assert MemberStore.request(%{op: "echo"}) == {:error, :not_sent}
  end

  defp eventually(fun, tries \\ 100) do
    fun.() ||
      if tries > 0 do
        Process.sleep(10)
        eventually(fun, tries - 1)
      end
  end

  # Windows cannot start a script as a worker.
  @unix_only if match?({:win32, _}, :os.type()), do: "needs a Unix shell", else: false

  # Tries of 10 ms, for waits in which Node has to start. A busy machine can need seconds for that.
  @start 1_500

  # The store starts this file and sends it a ping, as in production.
  defp executable(mode) do
    node = System.find_executable("node") || flunk("node is required")
    script = Path.join(__DIR__, "support/fake_worker.mjs")
    dir = Path.join(System.tmp_dir!(), "fake-worker-#{System.pid()}")
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)

    path = Path.join(dir, "worker")
    File.write!(path, ~s(#!/bin/sh\nexec "#{node}" "#{script}" #{mode}\n))
    File.chmod!(path, 0o700)
    path
  end

  defp started(mode) do
    config = %{origin: "https://intercord.test", community: "c", executable: executable(mode)}
    start_supervised!({MemberStore, config})
  end

  defp echoed do
    answer = eventually(fn -> with({:error, _} <- MemberStore.request(%{op: "echo"}), do: nil) end, @start)
    assert {:ok, %{"received" => received}} = answer
    Jason.decode!(received)
  end

  @tag skip: @unix_only
  test "the ping decides whether this worker gets deadlines, also after a new start" do
    started("deadlines")
    assert %{"within_ms" => within, "command" => %{"op" => "echo"}} = echoed()
    assert within in 1..5_000

    # The next worker is an older one. The connection comes back by itself.
    executable("older")
    assert MemberStore.request(%{op: "exit"}) == {:error, 503}
    assert MemberStore.request(%{op: "echo"}) == {:error, :not_sent}
    assert echoed() == %{"op" => "echo"}
  end

  @tag skip: @unix_only
  test "each worker connection announces whether it keeps pictures, pins, polls and mentions" do
    on_exit(fn ->
      :persistent_term.erase({MemberStore, :community_icon})
      :persistent_term.erase({MemberStore, :onboarding})
      :persistent_term.erase({MemberStore, :pins})
      :persistent_term.erase({MemberStore, :polls})
      :persistent_term.erase({MemberStore, :message_threads})
      :persistent_term.erase({MemberStore, :pictures})
      :persistent_term.erase({MemberStore, :message_mentions})
      :persistent_term.erase({MemberStore, :mention_counts})
      :persistent_term.erase({MemberStore, :attachment_dimensions})
      :persistent_term.erase({MemberStore, :discord_mentions})
      :persistent_term.erase({MemberStore, :message_window})
      :persistent_term.erase({MemberStore, :expressions})
      :persistent_term.erase({MemberStore, :stickers})
      :persistent_term.erase({MemberStore, :message_stickers})
      :persistent_term.erase({MemberStore, :banner})
      :persistent_term.erase({MemberStore, :bots})
    end)
    started("icon")

    # The store writes them one after the other.
    all? = fn known ->
      Enum.all?(
        [
          MemberStore.community_icon?(),
          MemberStore.onboarding?(),
          MemberStore.pins?(),
          MemberStore.polls?(),
          MemberStore.private_threads?(),
          MemberStore.thread_rights?(),
          MemberStore.message_threads?(),
          MemberStore.pictures?(),
          MemberStore.message_mentions?(),
          MemberStore.mention_counts?(),
          MemberStore.attachment_dimensions?(),
          MemberStore.discord_mentions?(),
          MemberStore.message_window?(),
          MemberStore.expressions?(),
          MemberStore.stickers?(),
          MemberStore.message_stickers?(),
          MemberStore.banner?()
        ],
        &(&1 == known)
      )
    end

    assert eventually(fn -> all?.(true) end, @start)
    # Bots need the ID of the community on Discord's routes.
    assert eventually(fn -> MemberStore.bots() == "77" end, @start)

    executable("older")
    assert MemberStore.request(%{op: "exit"}) == {:error, 503}
    assert MemberStore.message_mentions?() == :unknown
    assert MemberStore.mention_counts?() == :unknown
    assert MemberStore.attachment_dimensions?() == :unknown
    assert MemberStore.discord_mentions?() == :unknown
    assert MemberStore.message_window?() == :unknown
    assert MemberStore.community_icon?() == :unknown
    assert MemberStore.expressions?() == :unknown
    assert MemberStore.stickers?() == :unknown
    assert MemberStore.message_stickers?() == :unknown
    assert MemberStore.banner?() == :unknown
    assert MemberStore.bots() == :unknown
    assert MemberStore.pins?() == :unknown
    assert MemberStore.polls?() == :unknown
    assert MemberStore.private_threads?() == :unknown
    assert MemberStore.onboarding?() == :unknown
    assert MemberStore.thread_rights?() == :unknown
    assert MemberStore.message_threads?() == :unknown
    assert MemberStore.pictures?() == :unknown
    assert eventually(fn -> all?.(false) end, @start)
    assert eventually(fn -> MemberStore.bots() == false end, @start)
    assert MemberStore.request(%{op: "poll_vote", answers: []}) == {:error, 404}
    assert MemberStore.request(%{op: "message_page", with: ["polls"]}) == {:error, 404}
  end

  @tag skip: @unix_only
  test "a worker for another community is never used" do
    pid = started("other")
    assert eventually(fn -> :sys.get_state(pid).port end)
    # Its answer ends the connection, long before the time for a ping is over.
    assert eventually(fn -> :sys.get_state(pid).port == nil end, @start)
    assert MemberStore.request(%{op: "echo"}) == {:error, :not_sent}
  end

  test "an older worker gets the bare command" do
    pid = store()
    fake(pid, false)
    assert {:ok, %{"received" => received}} = MemberStore.request(%{op: "echo"})
    assert Jason.decode!(received) == %{"op" => "echo"}
  end

  test "only a worker that knows its deadline can say that nothing was committed" do
    pid = store()
    fake(pid, true)
    assert MemberStore.request(%{op: "unavailable"}) == {:error, :not_committed}
    assert MemberStore.request(%{op: "unknown"}) == {:error, 503}
    :sys.replace_state(pid, &%{&1 | deadlines: false})
    assert MemberStore.request(%{op: "unavailable"}) == {:error, 503}
    # None of these answers ended the connection.
    assert {:ok, _} = MemberStore.request(%{op: "echo"})
  end
end
