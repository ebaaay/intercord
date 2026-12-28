defmodule Intercord.Gateway.Member.TypingTest do
  use ExUnit.Case, async: false, parameterize: [%{community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"}]
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, Typing}
  @origin "https://intercord.test"

  setup %{test: test, config: config} do
    suffix = test |> :erlang.phash2() |> Integer.to_string(16) |> String.downcase() |> String.pad_leading(12, "0")
    Application.put_env(:gateway, :membership, %{config | community: "7c9e6679-7425-40de-944b-" <> suffix})
    server = start_supervised!({Bandit, plug: @endpoint, ip: {127, 0, 0, 1}, port: 0, startup_log: false})
    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    %{port: port}
  end

  defp socket(port, member \\ "m_" <> random()) do
    {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])
    token = random()
    sign_in = active(member).sign_in

    :ok =
      :gen_tcp.send(socket, [
        "GET #{community()}/channels/live HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\n",
        "authorization: Bearer #{token}\r\nconnection: Upgrade\r\nupgrade: websocket\r\n",
        "sec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
      ])

    for session <- [sha(token), sha(token), sign_in], do: answer(%{"op" => "auth", "session" => session}, active(member))
    assert "HTTP/1.1 101" <> _ = headers(socket, "")
    assert %{"op" => "ready"} = frame(socket)
    {socket, token, member, sign_in}
  end

  defp headers(socket, bytes) do
    if String.ends_with?(bytes, "\r\n\r\n") do
      bytes
    else
      {:ok, byte} = :gen_tcp.recv(socket, 1, 5_000)
      headers(socket, bytes <> byte)
    end
  end

  defp say(socket, frame) do
    data = Jason.encode!(frame)
    :ok = :gen_tcp.send(socket, <<0x81, 1::1, byte_size(data)::7, 0::32, data::binary>>)
  end

  defp frame(socket) do
    assert {:ok, <<0x81, size>>} = :gen_tcp.recv(socket, 2, 5_000)
    assert {:ok, data} = :gen_tcp.recv(socket, size, 5_000)
    Jason.decode!(data)
  end

  defp watch(port, typing, member \\ "m_" <> random()) do
    {socket, token, _, sign_in} = socket(port, member)
    watch = %{op: "watch", channel: "general"}
    say(socket, if(typing, do: Map.put(watch, :typing, true), else: watch))
    answer(%{"op" => "channel_read", "session" => sign_in, "channel" => "general"}, %{})
    assert frame(socket) == %{"op" => "watching", "channel" => "general"}
    {socket, token, member, sign_in}
  end

  defp idle(expected) do
    assert_receive {:"$gen_call", from, {:idle, {_, bytes, _}}}, 5_000
    assert Jason.decode!(bytes) == expected
    from
  end

  defp trigger(socket, sign_in, reply, channel \\ "general") do
    say(socket, %{op: "typing", channel: channel})
    idle(%{"op" => "directory", "session" => sign_in}) |> respond(reply)
  end

  defp directory(channels), do: %{version: 1, head: %{channels: channels}}
  defp allowed(channel \\ "general"), do: directory([%{id: channel, canSend: true}])
  defp scope(channel), do: {@origin, id(), channel}
  defp marks(channel \\ "general"), do: :ets.lookup(Typing, scope(channel))

  test "only opted-in readers outside the typist's devices receive the exact event", %{port: port} do
    {sender, _, member, sign_in} = socket(port)
    {own, _, _, _} = watch(port, true, member)
    {old, _, _, _} = watch(port, false)
    {reader, _, _, reads} = watch(port, true)
    {hidden, _, _, denied} = watch(port, true)
    trigger(sender, sign_in, allowed())

    sessions =
      for _ <- 1..2 do
        assert_receive {:"$gen_call", from, {:idle, {_, bytes, _}}}, 5_000
        assert %{"op" => "channel_read", "session" => session, "channel" => "general"} = Jason.decode!(bytes)
        respond(from, if(session == reads, do: %{}, else: %{ok: false, error: "denied"}))
        session
      end

    assert Enum.sort(sessions) == Enum.sort([reads, denied])
    assert %{"timestamp" => timestamp} = event = frame(reader)
    assert event == %{"op" => "typing", "channel" => "general", "member" => member, "timestamp" => timestamp}
    assert abs(System.system_time(:second) - timestamp) <= 2
    for socket <- [own, old, hidden], do: assert(:gen_tcp.recv(socket, 0, 50) == {:error, :timeout})
  end

  test "missing send, hidden, timed out, kicked, banned and signed out cannot start", %{port: port} do
    for {channel, reply} <- [
          {"no-send", directory([%{id: "no-send", canSend: false}])},
          {"hidden", directory([])},
          {"timeout", put_in(allowed("timeout"), [:head, :timedOutUntil], 9_999_999_999_999)},
          {"kick", %{ok: false, error: "unauthorized", because: "kicked"}},
          {"ban", %{ok: false, error: "unauthorized", because: "banned"}},
          {"signout", %{ok: false, error: "unauthorized"}}
        ] do
      {sender, _, _, sign_in} = socket(port)
      trigger(sender, sign_in, reply, channel)
      Process.sleep(40)
      assert marks(channel) == []
    end
  end

  test "a post ends its author's mark and another mark expires from memory", %{port: port} do
    {sender, token, member, sign_in} = socket(port)
    trigger(sender, sign_in, allowed())
    Process.sleep(50)
    assert [_] = marks()
    send_message(member, token, "hello", "msg-1")
    assert marks() == []

    {second, _, _, second_sign_in} = socket(port)
    trigger(second, second_sign_in, allowed("other"), "other")
    Process.sleep(50)
    assert [_] = marks("other")
    Process.sleep(11_000)
    assert :ets.lookup(Typing, scope("other")) == []
  end

  test "member and channel limits apply across sockets and normal notices take priority", %{port: port} do
    {sender, _, member, sign_in} = socket(port)
    {device, _, _, _} = socket(port, member)
    {other, _, _, other_sign_in} = socket(port)
    {reader, _, _, reads} = watch(port, false)
    trigger(sender, sign_in, allowed())
    Process.sleep(50)
    for index <- 1..20, do: say(device, %{op: "typing", channel: "channel-#{index}"})
    say(other, %{op: "typing", channel: "general"})
    refute_receive {:"$gen_call", _, {:idle, _}}, 150

    {free, _, _, _} = socket(port)
    LiveFeed.publish_message(@origin, id(), "general", :create)
    {from, %{"op" => "channel_read", "session" => ^reads}} = command()
    say(free, %{op: "typing", channel: "free"})
    refute_receive {:"$gen_call", _, {:idle, _}}, 150
    respond(from, %{})
    assert frame(reader) == %{"op" => "message", "channel" => "general", "kind" => "create"}

    Process.sleep(1_000)
    trigger(other, other_sign_in, allowed("available"), "available")
  end

  test "a socket drops a checked typing frame when a message notice waits behind it", %{port: port} do
    {sender, _, _, sign_in} = socket(port)
    {reader, _, member, reads} = watch(port, true)
    listeners = :sys.get_state(LiveFeed)[{:catalog, {@origin, id()}}].listeners
    [{pid, ^member}] = Enum.filter(Map.values(listeners), fn {_, owner} -> owner == member end)
    trigger(sender, sign_in, allowed())
    from = idle(%{"op" => "channel_read", "session" => reads, "channel" => "general"})

    :erlang.suspend_process(pid)

    try do
      respond(from, %{})
      assert_receive_after_check(pid)
      LiveFeed.publish_message(@origin, id(), "general", :create)
      :sys.get_state(LiveFeed)
    after
      :erlang.resume_process(pid)
    end

    answer(%{"op" => "channel_read", "session" => reads, "channel" => "general"}, %{})
    assert frame(reader) == %{"op" => "message", "channel" => "general", "kind" => "create"}
    assert :gen_tcp.recv(reader, 0, 500) == {:error, :timeout}
  end

  defp assert_receive_after_check(pid, tries \\ 100) do
    {:messages, messages} = Process.info(pid, :messages)

    unless Enum.any?(messages, &match?({:typing_checked, _, _, _}, &1)) do
      assert tries > 0
      Process.sleep(10)
      assert_receive_after_check(pid, tries - 1)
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

  test "the mark table refuses new entries at its hard limit", %{port: port} do
    {sender, _, _, sign_in} = socket(port)
    expires = System.monotonic_time(:millisecond) + 5_000
    full = scope("full")

    :sys.replace_state(Typing, fn state ->
      for member <- 1..128, do: :ets.insert(Typing, {full, member, member, 0, expires})
      state
    end)

    try do
      trigger(sender, sign_in, allowed())
      Process.sleep(50)
      assert marks() == []
    after
      :sys.replace_state(Typing, fn state ->
        :ets.delete(Typing, full)
        state
      end)
    end
  end
end
