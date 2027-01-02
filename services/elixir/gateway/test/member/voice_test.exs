defmodule Intercord.Gateway.Member.VoiceTest do
  # Who gets a voice socket. What it does is in voice_socket_test.exs.
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.VoiceWire

  @wire [{"connection", "upgrade"}, {"upgrade", "websocket"}, {"sec-websocket-version", "13"}, {"sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ=="}]

  defp path, do: community() <> "/voice/live"
  defp wire(conn), do: Enum.reduce(@wire, conn, fn {key, value}, conn -> put_req_header(conn, key, value) end)

  test "without a valid sign-in there is no socket, and the status says why" do
    for conn <- [request(), auth("short"), put_req_header(request(), "authorization", random())],
        do: assert(get(wire(conn), path()).status == 401)

    # Never in the address.
    assert get(wire(request()), path() <> "?token=" <> random()).status == 400
    assert get(wire(auth(random())), path() <> "?seq=1").status == 400
    refute_received {:"$gen_call", _, _}

    member = "m_" <> random()

    for {answer, status} <- [
          {%{ok: false, error: "unauthorized"}, 401},
          {%{ok: false, error: "denied"}, 403},
          {%{ok: false, error: "unavailable"}, 503},
          {%{active(member) | active: false}, 403},
          {Map.delete(active(member), :sign_in), 403}
        ] do
      token = random()
      task = Task.async(fn -> get(wire(auth(token)), path()) end)
      answer(%{"op" => "auth", "session" => sha(token)}, answer)
      assert Task.await(task).status == status
    end

    task = Task.async(fn -> get(auth(random()), path()) end)
    {from, _} = command()
    respond(from, active(member))
    assert Task.await(task).status == 400
  end

  test "only at its own address, and the earlier routes are gone" do
    for conn <- [%{auth(random()) | host: "other.test"}, put_req_header(auth(random()), "x-forwarded-proto", "http")],
        do: assert(get(wire(conn), path()).status == 404)

    assert post(auth(random()), path(), "{}").status == 404
    for name <- ["admit", "renew", "grant"], do: assert(post(auth(random()), community() <> "/voice/" <> name, "{}").status == 404)
    assert delete(auth(random()), community() <> "/voice/lease").status == 404
    assert get(wire(auth(random())), community() <> "/voice/live/x").status == 404
    refute_received {:"$gen_call", _, _}
  end

  defp offered(config, key \\ "voiceChat", ping \\ %{historyPagination: 1, memberDirectory: 1, voicePictures: 1}) do
    Application.put_env(:gateway, :membership, config)
    task = Task.async(fn -> get(request(), community()) end)
    answer(%{"op" => "ping"}, Map.merge(%{origin: config.origin, communityId: id(), direct: true}, ping))
    answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
    Map.fetch(json_response(Task.await(task), 200), key)
  end

  # Clients that find another value have no voice. Without the key they end a call that runs.
  # So neither the SFU nor the calls have to run here: a short loss must not end a call for good.
  test "the community says that it has voice only by the operator's setting", %{config: config} do
    exact = %{"version" => 1, "transport" => "sfu", "encryption" => "dtls-srtp", "audioOnly" => true}
    assert Process.whereis(Intercord.Gateway.VoiceSfu) == nil and Process.whereis(Intercord.Gateway.VoiceCalls) == nil
    assert offered(config) == {:ok, exact}
    for config <- [Map.delete(config, :voice_enabled), %{config | voice_enabled: false}, %{config | voice_enabled: nil}], do: assert(offered(config) == :error)
  end

  test "cameras and screens are beside it, if the worker knows them", %{config: config} do
    exact = %{"version" => 2, "transport" => "sfu", "encryption" => "dtls-srtp", "camera" => true, "screen" => true}
    assert offered(config, "voiceChatV2") == {:ok, exact}
    assert offered(%{config | voice_enabled: false}, "voiceChatV2") == :error

    for ping <- [%{}, %{voicePictures: 1}, %{historyPagination: 1, memberDirectory: 1}, %{historyPagination: 1, memberDirectory: 1, voicePictures: 2}] do
      assert offered(config, "voiceChatV2", ping) == :error
      assert {:ok, %{"version" => 1}} = offered(config, "voiceChat", ping)
    end
  end

  test "stages are beside it, once the operator has upgraded the community", %{config: config} do
    ping = %{historyPagination: 1, memberDirectory: 1, stageChannels: 1, discordApi: %{version: 1, guildId: "81"}}
    assert offered(config, "stageChannels", ping) == {:ok, %{"version" => 1}}
    assert offered(%{config | voice_enabled: false}, "stageChannels", ping) == :error
    for change <- [%{stageChannels: 2}, %{stageChannels: true}], do: assert(offered(config, "stageChannels", Map.merge(ping, change)) == :error)
    for name <- [:stageChannels, :discordApi], do: assert(offered(config, "stageChannels", Map.delete(ping, name)) == :error)
    assert offered(config) |> elem(0) == :ok
  end

  test "without the operator's setting there is no voice, also for a member", %{config: config} do
    for config <- [Map.delete(config, :voice_enabled), %{config | voice_enabled: false}] do
      Application.put_env(:gateway, :membership, config)
      assert get(wire(auth(random())), path()).status == 404
      refute_received {:"$gen_call", _, _}
    end
  end

  test "a member gets a socket that takes one large message, and no browser gets one without the bearer" do
    server = start_supervised!({Bandit, plug: Intercord.Gateway.Endpoint, ip: {127, 0, 0, 1}, port: 0, startup_log: false})
    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    VoiceWire.open(:guest, port, path())
    assert_receive {:guest, :status, 401}

    ann = VoiceWire.open(:ann, port, path(), [{"authorization", "Bearer " <> random()}])
    {from, %{"op" => "auth"}} = command()
    respond(from, active("m_" <> random()))
    join = ~s({"version":1,"seq":1,"type":"join","channel_id":"voice","seat":"listen","muted":false,"deafened":false,"takeover":false,"resume":false})
    VoiceWire.raw(ann, VoiceWire.frame(1, String.pad_trailing(join, 61_440)))
    # It was read. The calls do not run here, so nobody gets a seat.
    assert_receive {:ann, "closed", %{"reason" => "unavailable"}}

    # Nobody gets compression, so a small frame cannot become a large one.
    headers = [{"authorization", "Bearer " <> random()}, {"sec-websocket-extensions", "permessage-deflate"}]
    bob = VoiceWire.open(:bob, port, path(), headers)
    {from, %{"op" => "auth"}} = command()
    respond(from, active("m_" <> random()))
    deflate = :zlib.open()
    :ok = :zlib.deflateInit(deflate, :default, :deflated, -15, 8, :default)
    small = IO.iodata_to_binary(:zlib.deflate(deflate, join, :sync))
    small = binary_part(small, 0, byte_size(small) - 4)
    [<<first>> | rest] = VoiceWire.frame(1, small)
    VoiceWire.raw(bob, [<<first + 64>> | rest])
    assert_receive {:bob, :end, 1002}
    refute_received {:"$gen_call", _, _}
  end
end
