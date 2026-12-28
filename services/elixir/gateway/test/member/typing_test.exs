defmodule Intercord.Gateway.Member.TypingTest do
  use ExUnit.Case, async: false, parameterize: [%{community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"}]
  use Intercord.Gateway.MemberCase
  alias Intercord.Gateway.{LiveFeed, Typing}
  @origin "https://intercord.test"

  setup do
    clock = :atomics.new(1, signed: true)
    :atomics.put(clock, 1, System.monotonic_time(:millisecond))
    Process.put(:clock, clock)
    Application.put_env(:gateway, :typing_clock, fn -> :atomics.get(clock, 1) end)
    on_exit(fn -> Application.delete_env(:gateway, :typing_clock) end)

    :sys.replace_state(Typing, fn state ->
      :ets.delete_all_objects(Typing)
      %{state | next: Typing.now(), members: %{}, channels: %{}}
    end)

    tcp = [sndbuf: 1_024, send_timeout: 500, send_timeout_close: true]

    server =
      start_supervised!(
        {Bandit,
         plug: @endpoint, ip: {127, 0, 0, 1}, port: 0, startup_log: false, thousand_island_options: [transport_options: tcp]}
      )

    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    %{port: port}
  end

  defp socket(port, options \\ []) do
    {:ok, tcp} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false, recbuf: 1_024, packet: :http_bin])
    member = options[:member] || "m_" <> random()
    token = random()
    sign_in = active(member).sign_in

    :ok =
      :gen_tcp.send(tcp, [
        "GET #{community()}/channels/live HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\n",
        "authorization: Bearer #{token}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n",
        "sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
      ])

    for session <- [sha(token), sha(token), sign_in], do: answer(%{"op" => "auth", "session" => session}, active(member))
    assert {:ok, {:http_response, _, 101, _}} = :gen_tcp.recv(tcp, 0, 5_000)
    upgrade(tcp)
    assert %{"op" => "ready"} = frame(tcp)
    if Keyword.has_key?(options, :watch), do: watch(tcp, sign_in, options[:watch])
    {tcp, token, member, sign_in}
  end

  defp upgrade(tcp) do
    case :gen_tcp.recv(tcp, 0, 5_000) do
      {:ok, {:http_header, _, _, _, _}} -> upgrade(tcp)
      {:ok, :http_eoh} -> :ok = :inet.setopts(tcp, packet: :raw)
    end
  end

  defp say(tcp, frame) do
    data = Jason.encode!(frame)
    :ok = :gen_tcp.send(tcp, <<0x81, 1::1, byte_size(data)::7, 0::32, data::binary>>)
  end

  defp frame(tcp) do
    assert {:ok, <<0x81, size>>} = :gen_tcp.recv(tcp, 2, 5_000)
    assert {:ok, data} = :gen_tcp.recv(tcp, size, 5_000)
    Jason.decode!(data)
  end

  defp watch(tcp, session, typing) do
    options = if typing, do: %{typing: true}, else: %{}
    say(tcp, Map.merge(%{op: "watch", channel: "general"}, options))
    answer(read(session), %{})
    assert %{"op" => "watching", "channel" => "general"} = frame(tcp)
  end

  defp idle do
    assert_receive {:"$gen_call", from, {:idle, {_, bytes, _}}}, 5_000
    {from, Jason.decode!(bytes)}
  end

  defp start(tcp, session, channel, reply) do
    advance()
    say(tcp, %{op: "typing", channel: channel})
    {from, %{"op" => "directory", "session" => ^session}} = idle()
    respond(from, reply)
    finished()
  end

  defp finished, do: await(fn -> :sys.get_state(Typing).job == nil end)

  defp advance(ms \\ 400) do
    finished()
    :atomics.add(Process.get(:clock), 1, ms)
  end

  defp await(condition, left \\ 500)
  defp await(_, 0), do: flunk("condition never became true")

  defp await(condition, left) do
    condition.() ||
      receive do
      after
        10 -> await(condition, left - 1)
      end
  end

  defp read(session), do: %{"op" => "channel_read", "session" => session, "channel" => "general"}
  defp directory(channels), do: %{version: 1, head: %{channels: channels}}
  defp allowed(channel), do: directory([%{id: channel, canSend: true}])
  defp scope(channel), do: {@origin, id(), channel}
  defp marks(channel \\ "general"), do: :ets.lookup(Typing, scope(channel))
  defp listeners, do: :sys.get_state(LiveFeed)[{:catalog, {@origin, id()}}].listeners
  defp pid(member), do: Enum.find_value(listeners(), fn {_, {pid, owner, _}} -> if owner == member, do: pid end)

  test "only opted-in readers outside the typist's devices receive the exact event", %{port: port} do
    {sender, _, member, sign_in} = socket(port)
    {own, _, _, _} = socket(port, member: member, watch: true)
    {old, _, old_member, old_session} = socket(port, watch: true)
    old_pid = pid(old_member)
    {_, %{connection: %{websock_state: %{typing: {_, timer}}}}} = :sys.get_state(old_pid)
    say(old, %{op: "watch", channel: "general"})
    await(fn -> match?({_, %{connection: %{websock_state: %{typing: nil}}}}, :sys.get_state(old_pid)) end)
    assert Process.read_timer(timer) == false
    answer(read(old_session), %{})
    assert %{"op" => "watching"} = frame(old)

    {reader, _, _, reads} = socket(port, watch: true)
    {hidden, _, _, denied} = socket(port, watch: true)
    start(sender, sign_in, "general", allowed("general"))

    sessions =
      for _ <- 1..2 do
        advance()
        {from, %{"session" => session} = command} = idle()
        assert command == read(session)
        respond(from, if(session == reads, do: %{}, else: %{ok: false, error: "denied"}))
        session
      end

    assert Enum.sort(sessions) == Enum.sort([reads, denied])
    assert %{"timestamp" => timestamp} = event = frame(reader)
    assert event == %{"op" => "typing", "channel" => "general", "member" => member, "timestamp" => timestamp}
    assert abs(System.system_time(:second) - timestamp) <= 2
    for tcp <- [own, old, hidden], do: assert(:gen_tcp.recv(tcp, 0, 50) == {:error, :timeout})
  end

  test "missing send, hidden, timed out, kicked, banned and signed out cannot start", %{port: port} do
    denied = for reason <- ["kicked", "banned", nil], do: %{ok: false, error: "unauthorized", because: reason}

    replies = [
      directory([%{id: "general", canSend: false}]),
      directory([]),
      put_in(allowed("general"), [:head, :timedOutUntil], 9_999_999_999_999) | denied
    ]

    for reply <- replies do
      {sender, _, _, sign_in} = socket(port)
      start(sender, sign_in, "general", reply)
      assert marks() == []
      advance(1_001)
    end
  end

  test "post, expiry, catalog, sign-out and the last disconnect clear marks", %{port: port} do
    for event <- [:post, :expire, :catalog, :session, :disconnect] do
      {sender, token, member, sign_in} = socket(port)
      start(sender, sign_in, "general", allowed("general"))
      assert [_] = marks()

      case event do
        :post ->
          send_message(member, token, "hello", "msg-1")

        :expire ->
          advance(10_001)

        :catalog ->
          LiveFeed.publish_catalog(@origin, id())
          answer(%{"op" => "auth", "session" => sign_in}, active(member))

        :session ->
          LiveFeed.end_session(@origin, id(), sha(random()))
          :sys.get_state(LiveFeed)
          assert [_] = marks()
          LiveFeed.end_session(@origin, id(), sha(token))

        :disconnect ->
          {other, _, _, _} = socket(port, member: member)
          assert :ok = :gen_tcp.close(sender)
          await(fn -> Enum.count(listeners(), fn {_, {_, owner, _}} -> owner == member end) == 1 end)
          assert [_] = marks()
          :gen_tcp.close(other)
      end

      await(fn -> marks() == [] end)
      :gen_tcp.close(sender)
      advance(1_001)
    end
  end

  test "a busy typing worker, shared cooldowns and normal notices take priority", %{port: port} do
    {sender, _, member, sign_in} = socket(port)
    {device, _, _, _} = socket(port, member: member)
    {other, _, _, _} = socket(port)
    {reader, _, _, reads} = socket(port, watch: false)
    say(sender, %{op: "typing", channel: "general"})
    {from, %{"op" => "directory", "session" => ^sign_in}} = idle()
    say(other, %{op: "typing", channel: "other"})
    refute_receive {:"$gen_call", _, {:idle, _}}, 150
    respond(from, allowed("general"))
    finished()
    say(other, %{op: "typing", channel: "other"})
    refute_receive {:"$gen_call", _, {:idle, _}}, 150
    advance()
    for i <- 1..20, do: say(device, %{op: "typing", channel: "channel-#{i}"})
    say(other, %{op: "typing", channel: "general"})
    refute_receive {:"$gen_call", _, {:idle, _}}, 150
    advance(5_001)
    say(device, %{op: "typing", channel: "general"})
    refute_receive {:"$gen_call", _, {:idle, _}}, 150

    LiveFeed.publish_message(@origin, id(), "general", :create)
    {normal, %{"op" => "channel_read", "session" => ^reads}} = command()
    say(other, %{op: "typing", channel: "other"})
    refute_receive {:"$gen_call", _, {:idle, _}}, 150
    respond(normal, %{})
    assert %{"op" => "message", "kind" => "create"} = frame(reader)
  end

  test "catalog invalidation cancels an unfinished start and marks are bounded", %{port: port} do
    {sender, _, member, sign_in} = socket(port)
    say(sender, %{op: "typing", channel: "general"})
    {from, %{"op" => "directory", "session" => ^sign_in}} = idle()
    LiveFeed.publish_catalog(@origin, id())
    respond(from, allowed("general"))
    answer(%{"op" => "auth", "session" => sign_in}, active(member))
    finished()
    assert marks() == []

    advance(5_001)
    full = scope("full")

    :sys.replace_state(Typing, fn state ->
      :ets.insert(Typing, for(n <- 1..128, do: {full, n, n, 0, Typing.now() + 5_000}))
      state
    end)

    start(sender, sign_in, "other", allowed("other"))
    assert marks("other") == []
  end

  test "a mailbox backlog or unread TCP socket cannot hold up another reader", %{port: port} do
    for stall <- [:mailbox, :tcp] do
      {slow, _, member, slow_reads} = socket(port, watch: true)
      {reader, _, _, reads} = socket(port, watch: false)
      {sender, _, _, sign_in} = socket(port)
      slow_pid = pid(member)
      monitor = Process.monitor(slow_pid)
      start(sender, sign_in, "general", allowed("general"))
      advance()
      {from, command} = idle()
      assert command == read(slow_reads)

      if stall == :mailbox do
        :erlang.suspend_process(slow_pid)

        try do
          respond(from, %{})

          await(fn ->
            {:messages, messages} = Process.info(slow_pid, :messages)
            Enum.any?(messages, &match?({:typing_checked, _, _, _}, &1))
          end)

          LiveFeed.publish_message(@origin, id(), "general", :create)
          :sys.get_state(LiveFeed)
        after
          :erlang.resume_process(slow_pid)
        end

        for _ <- 1..2 do
          {check, %{"op" => "channel_read"}} = command()
          respond(check, %{})
        end

        assert %{"op" => "message"} = frame(slow)
        :gen_tcp.close(slow)
      else
        flood = Task.async(fn -> :gen_tcp.send(slow, :binary.copy(<<0x89, 0xFD, 0::32, 0::1_000>>, 1_000)) end)

        await(fn ->
          {:current_stacktrace, stack} = Process.info(slow_pid, :current_stacktrace)
          Enum.any?(stack, &match?({:prim_inet, :send, _, _}, &1))
        end)

        assert {:memory, bytes} = Process.info(slow_pid, :memory)
        assert bytes < 2_000_000
        respond(from, %{})
        began = System.monotonic_time(:millisecond)
        LiveFeed.publish_message(@origin, id(), "general", :create)
        answer(read(reads), %{})
        assert System.monotonic_time(:millisecond) - began < 1_500
        Task.shutdown(flood)
      end

      assert %{"op" => "message", "kind" => "create"} = frame(reader)
      assert_receive {:DOWN, ^monitor, :process, ^slow_pid, _}, 5_000
      assert :ets.info(Typing, :size) <= 128
      Enum.each([sender, slow, reader], &:gen_tcp.close/1)
      advance(10_001)
    end
  end

  test "metadata requires the worker's directory, notice and deadline support" do
    base = %{
      origin: @origin,
      communityId: id(),
      direct: true,
      historyPagination: 1,
      memberDirectory: 1,
      messageActions: 1,
      deadlines: 1
    }

    for omitted <- [nil, :memberDirectory, :messageActions, :deadlines] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, Map.delete(base, omitted))
      answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
      assert json_response(Task.await(task), 200)["memberTyping"] == if(omitted, do: nil, else: %{"version" => 1})
    end
  end
end
