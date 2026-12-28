defmodule Intercord.Gateway.Member.TypingTest do
  use ExUnit.Case, async: false, parameterize: [%{community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"}]
  use Intercord.Gateway.MemberCase
  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed, Typing}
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

    %{port: live_port(sndbuf: 1_024, send_timeout: 500, send_timeout_close: true)}
  end

  defp socket(port, options \\ []) do
    {tcp, _, _, sign_in} = client = live_socket(port, options[:member] || "m_" <> random())
    if Keyword.has_key?(options, :watch), do: watch(tcp, sign_in, options[:watch])
    client
  end

  defp say(tcp, frame) do
    data = Jason.encode!(frame)
    :ok = :gen_tcp.send(tcp, <<0x81, 1::1, byte_size(data)::7, 0::32, data::binary>>)
  end

  defp watch(tcp, session, typing) do
    options = if typing, do: %{typing: true}, else: %{}
    say(tcp, Map.merge(%{op: "watch", channel: "general"}, options))
    answer(read(session), %{})
    assert %{"op" => "watching", "channel" => "general"} = live_frame(tcp)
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
  defp socket_state(pid), do: elem(:sys.get_state(pid), 1).connection.websock_state

  test "only opted-in readers outside the typist's devices receive the exact event", %{port: port} do
    {sender, _, member, sign_in} = socket(port)
    {own, _, _, _} = socket(port, member: member, watch: true)
    {old, _, old_member, old_session} = socket(port, watch: true)
    old_pid = pid(old_member)
    %{typing: {_, timer}} = state = socket_state(old_pid)
    assert {:ok, ^state} = ChannelLiveSocket.handle_info({:timeout, make_ref(), :typing_poll}, state)
    say(old, %{op: "watch", channel: nil, typing: true})
    await(fn -> is_nil(socket_state(old_pid).typing) end)
    assert Process.read_timer(timer) == false
    watch(old, old_session, false)

    {reader, _, _, reads} = socket(port, watch: true)
    {hidden, _, _, denied} = socket(port, watch: true)
    start(sender, sign_in, "general", allowed("general"))
    refute_receive {:"$gen_call", _, {:idle, _}}, 500

    sessions =
      for _ <- 1..2 do
        advance()
        {from, %{"session" => session} = command} = idle()
        assert command == read(session)
        respond(from, if(session == reads, do: %{}, else: %{ok: false, error: "denied"}))
        session
      end

    assert Enum.sort(sessions) == Enum.sort([reads, denied])
    assert %{"timestamp" => timestamp} = event = live_frame(reader)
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
          renewed = sha(random())
          LiveFeed.renew_session(@origin, id(), sha(token), renewed)
          LiveFeed.end_session(@origin, id(), renewed)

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
    assert %{"op" => "message", "kind" => "create"} = live_frame(reader)
  end

  test "invalidation cancels only a matching unfinished start", %{port: port} do
    {sender, _, member, sign_in} = socket(port)

    for cancel <- [false, true] do
      say(sender, %{op: "typing", channel: "general"})
      {from, %{"op" => "directory", "session" => ^sign_in}} = idle()
      if cancel, do: LiveFeed.publish_catalog(@origin, id()), else: Typing.clear(scope("other"), member)
      respond(from, allowed("general"))
      if cancel, do: answer(%{"op" => "auth", "session" => sign_in}, active(member))
      finished()
      assert length(marks()) == if(cancel, do: 0, else: 1)
      Typing.clear(scope("general"), member)
      advance(5_001)
    end
  end

  test "a mailbox backlog or unread TCP socket cannot hold up another reader", %{port: port} do
    {slow, _, member, slow_reads} = socket(port, watch: true)
    {reader, _, _, reads} = socket(port, watch: false)
    {sender, _, _, sign_in} = socket(port)
    slow_pid = pid(member)
    monitor = Process.monitor(slow_pid)
    start(sender, sign_in, "general", allowed("general"))
    advance()
    {from, command} = idle()
    assert command == read(slow_reads)

    send(self(), :waiting_message)
    assert {:ok, _} = ChannelLiveSocket.handle_info({:typing_checked, scope("general"), marks(), true}, socket_state(slow_pid))
    assert_receive :waiting_message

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
    assert %{"op" => "message", "kind" => "create"} = live_frame(reader)
    assert System.monotonic_time(:millisecond) - began < 1_500
    assert_receive {:DOWN, ^monitor, :process, ^slow_pid, {:shutdown, :peer_closed}}, 5_000
    Task.shutdown(flood)
  end
end
