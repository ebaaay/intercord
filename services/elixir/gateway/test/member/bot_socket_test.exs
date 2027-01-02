defmodule Intercord.Gateway.Member.BotSocketTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  alias Intercord.Gateway.{BotSessions, LiveFeed}

  setup :bots

  setup :quick

  test "a library signs in and learns only what the bot sees", %{port: port, bot: bot} do
    rest_snapshots()
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1, properties: %{}}})
    assert %{"session" => session} = reply(signed(bot))
    assert session == bot.session
    assert %{"bots" => true, "guild" => "77"} = reply(guild(bot))
    assert %{"t" => "READY", "s" => 1, "d" => ready} = frame(client)
    assert %{"v" => 10, "guilds" => [%{"id" => "77", "unavailable" => true}], "shard" => [0, 1], "user" => %{"bot" => true, "global_name" => "Dice"}} = ready
    assert ready["resume_gateway_url"] == "wss://intercord.test/api/v10/gateway/live"
    assert ready["application"]["id"] == bot.id
    assert %{"t" => "GUILD_CREATE", "s" => 2, "d" => guild} = frame(client)
    assert [%{"id" => "88"}] = guild["channels"]
    refute inspect(guild) =~ "intercord"
  end

  test "the address and the sign-ins that are left", %{port: port, bot: bot} do
    open(port, bot)
    conn = answer_later(fn -> get(as(bot), "/api/v10/gateway/bot") end, [signed(bot)])

    assert %{"url" => "wss://intercord.test/api/v10/gateway/live", "shards" => 1, "session_start_limit" => %{"total" => 1000, "remaining" => 999, "max_concurrency" => 1}} =
             json_response(conn, 200)
  end

  test "a notice has the channel read after the last message, and the answer goes out in order", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    notice(config)
    assert after_id(reply(page([row(3), row(2)]))) == {"88", id(1), 50}
    assert %{"t" => "MESSAGE_CREATE", "s" => 3, "d" => message} = frame(client)
    assert %{"content" => "text 2", "guild_id" => "77", "channel_id" => "88"} = message
    refute inspect(message) =~ "intercord_"
    assert %{"s" => 4, "d" => %{"content" => "text 3"}} = frame(client)
    notice(config)
    assert after_id(reply(page([]))) == {"88", id(3), 50}
    quiet(client)
    # Another channel, an edit or a deletion is nothing that it would be told.
    notice(config, "other")
    LiveFeed.publish_message(config.origin, config.community, "general", :update)
    :sys.get_state(LiveFeed)
    nothing_asked(100)
  end

  test "a message from the moment of the sign-in is not left for later", %{port: port, bot: bot, config: config} do
    rest_snapshots()
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 33_281}})
    reply(signed(bot))
    {from, %{"op" => "discord_guild"}} = next_command()
    notice(config, "hidden")
    notice(config)
    :sys.get_state(LiveFeed)
    {_, shown} = guild(bot)
    respond(from, shown)
    for name <- ["READY", "GUILD_CREATE"], do: assert(%{"t" => ^name} = frame(client))
    assert after_id(reply(page([row(2)]))) == {"88", id(1), 50}
    assert frame(client)["d"]["id"] == id(2)
    nothing_asked(50)
  end

  test "many notices during a read are one more read", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    notice(config)
    {from, %{"op" => "discord_messages"}} = next_command()
    for _ <- 1..5, do: notice(config)
    :sys.get_state(LiveFeed)
    Process.sleep(20)
    respond(from, page([row(2)]) |> elem(1))
    assert frame(client)["d"]["id"] == id(2)
    assert after_id(reply(page([]))) == {"88", id(2), 50}
    nothing_asked(100)
  end

  @tag timing: %{rest: 50}
  test "changes without an end hold up no message, and messages no snapshot", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    rest_snapshots()
    LiveFeed.publish_catalog(config.origin, config.community)
    notice(config)
    :sys.get_state(LiveFeed)
    asked =
      for n <- 2..4 do
        {from, %{"op" => op}} = next_command()
        # Both are due again before this is answered.
        LiveFeed.publish_catalog(config.origin, config.community)
        notice(config)
        :sys.get_state(LiveFeed)
        respond(from, elem(if(op == "discord_guild", do: guild(bot), else: page([row(n)])), 1))
        op
      end

    assert "discord_guild" in asked and "discord_messages" in asked
    assert %{"t" => "MESSAGE_CREATE"} = frame(client)
  end

  test "a full page is followed by the next one", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    notice(config)
    reply(page(for n <- 51..2//-1, do: row(n)))
    assert after_id(reply(page([row(52)]))) == {"88", id(51), 50}
    assert for(_ <- 2..52, do: frame(client)["d"]["id"]) == Enum.map(2..52, &id/1)
  end

  test "a channel that was empty is read from its first message", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot, 33_281, guild(bot, [channel("general", "88", 0, nil)]))
    notice(config)
    first = reply(page([]))
    assert not is_map_key(first, "after") and not is_map_key(first, "before")
    notice(config)
    reply(page(for n <- 60..11//-1, do: row(n)))
    assert reply(page(for n <- 10..1//-1, do: row(n)))["before"] == id(11)
    assert for(_ <- 1..10, do: frame(client)["d"]["id"]) == Enum.map(1..10, &id/1)
    notice(config)
    assert after_id(reply(page([row(11)]))) == {"88", id(10), 50}
    assert frame(client)["d"]["id"] == id(11)
  end

  @tag timing: %{tick: 50}
  test "without any notice it looks by itself, at one channel after the other", %{port: port, bot: bot} do
    channels = [channel("a", "88", 0, id(1)), channel("b", "89", 1, nil), Map.put(channel("v", "90", 2, nil), "type", 2)]
    {client, _} = open(port, bot, 33_281, guild(bot, channels))
    seen = for _ <- 1..4, do: reply(page([]))["channel"]
    assert seen == ["88", "89", "88", "89"]
    reply(page([row(2)]))
    assert frame(client)["d"]["id"] == id(2)
  end

  test "without the intent the text is empty, except in what the bot wrote or is named in", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot, 513)
    me = user(bot.id, bot.member, "Dice", true)
    notice(config)
    reply(page([row(4, %{"mentions" => [me]}), row(3, %{"author" => me}), row(2)]))
    assert for(_ <- 1..3, do: frame(client)["d"]["content"]) == ["", "text 3", "text 4"]
  end

  @tag timing: %{tick: 50}
  test "without the intent for messages none are read, but the token still is", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot, 1)
    notice(config)
    reply(signed(bot))
    reply({"auth", %{ok: false, error: "unauthorized"}})
    assert frame(client) == {:closed, 4004}
  end

  test "the end of the token closes the connection: before a message, after a change and for good", %{port: port, bot: bot, config: config} do
    gone = %{ok: false, error: "unauthorized", because: "kicked"}
    {client, _} = open(port, bot)
    notice(config)
    reply({"discord_messages", gone})
    assert frame(client) == {:closed, 4004}
    assert :sys.get_state(BotSessions).sessions == %{}
    # Nobody asks the worker again about that token.
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    assert frame(client) == {:closed, 4004}

    other = bot(1)
    {client, _} = open(port, other)
    LiveFeed.publish_catalog(config.origin, config.community)
    reply({"auth", gone})
    assert frame(client) == {:closed, 4004}
    nothing_asked()
  end

  test "a worker in trouble costs no message", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    notice(config)
    reply({"discord_messages", %{ok: false, error: "unavailable"}})
    reply(page([row(2, %{"channel_id" => "89"})]))
    assert after_id(reply(page([row(2)]))) == {"88", id(1), 50}
    assert %{"s" => 3, "d" => %{"content" => "text 2"}} = frame(client)
  end

  test "a wrong first message closes with Discord's code and asks nobody", %{port: port, bot: bot} do
    discord = discord_token()
    good = %{token: bot.token, intents: 513, properties: %{}}

    for {payload, code} <- [
          {%{op: 2, d: %{good | token: discord}}, 4004}, {%{op: 2, d: %{good | token: 5}}, 4004}, {%{op: 2, d: %{good | token: "Bot " <> bot.token}}, 4004},
          {%{op: 6, d: %{token: discord, session_id: "x", seq: 1}}, 4004}, {%{op: 2, d: Map.put(good, :shard, [1, 2])}, 4010},
          {%{op: 2, d: %{good | intents: -1}}, 4013}, {%{op: 2, d: %{good | intents: "1"}}, 4013}, {%{op: 2, d: Map.delete(good, :intents)}, 4013},
          {%{op: 2, d: %{good | intents: 1 + 2}}, 4014}, {%{op: 2, d: %{good | intents: 256}}, 4014}, {%{op: 2, d: nil}, 4002}, {%{op: 6, d: %{token: bot.token}}, 4002},
          {%{op: 3, d: %{}}, 4003}, {%{op: 8, d: %{}}, 4003}, {%{op: 99}, 4001}, {%{d: 1}, 4002}, {"[]", 4002}, {"no json", 4002}, {%{op: 1, d: "x"}, 4002}
        ] do
      client = hello(port)
      tell(client, payload)
      assert {payload, frame(client)} == {payload, {:closed, code}}
    end

    client = hello(port)
    :ok = :gen_tcp.send(client, masked(2, "binary"))
    assert frame(client) == {:closed, 4002}
    client = hello(port)
    tell(client, Jason.encode!(%{op: 1, d: nil, x: String.duplicate("a", 4_096)}))
    assert frame(client) == {:closed, 1009}
    assert frame(open_socket(port, "v=9&encoding=json")) == {:closed, 4012}
    nothing_asked()
  end

  test "only the plain connection of Discord's libraries is accepted" do
    for query <- ["", "?v=10&encoding=etf", "?v=10&encoding=json&compress=zlib-stream", "?v=10&v=10", "?encoding=json", "?v=10&encoding=json"] do
      conn = get(request(), "/api/v10/gateway/live" <> query)
      assert conn.status == 400
    end
  end

  test "a person who signed in with the digest of a token gets no connection", %{port: port, bot: bot} do
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    reply(person())
    assert frame(client) == {:closed, 4004}
    nothing_asked()
  end

  test "nor does one get a message on a connection that the bot has opened", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    notice(config)
    reply(person())
    assert frame(client) == {:closed, 4004}
    nothing_asked()
  end

  @tag timing: %{look: 60_000}
  test "a change in the community has the token checked at once", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    LiveFeed.publish_catalog(config.origin, config.community)
    reply({"auth", %{ok: false, error: "unauthorized", because: "banned"}})
    assert frame(client) == {:closed, 4004}
  end

  test "an unknown token is refused once, and a second sign-in too", %{port: port, bot: bot} do
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    reply({"auth", %{ok: false, error: "unauthorized"}})
    assert frame(client) == {:closed, 4004}
    {client, _} = open(port, bot(1))
    tell(client, %{op: 2, d: %{}})
    assert frame(client) == {:closed, 4005}
  end

  test "heartbeats are answered at any time, and 120 frames in a minute are enough", %{port: port, bot: bot} do
    client = hello(port)
    tell(client, %{op: 1, d: nil})
    assert %{"op" => 11} = frame(client)
    :gen_tcp.close(client)
    {client, _} = open(port, bot)
    for n <- 1..119, do: tell(client, %{op: 1, d: n})
    for _ <- 1..119, do: assert(%{"op" => 11} = frame(client))
    tell(client, %{op: 3, d: %{}})
    assert frame(client) == {:closed, 4008}
  end

  @tag timing: %{identify: 50, silent: 300}
  test "whoever says nothing, or stops beating, is closed", %{port: port, bot: bot} do
    assert frame(hello(port)) == {:closed, 4003}
    {client, _} = open(port, bot)
    for _ <- 1..4 do
      Process.sleep(100)
      tell(client, %{op: 1, d: 2})
      assert %{"op" => 11} = frame(client)
    end

    assert frame(client) == {:closed, 4009}
  end

  test "a bot that signs in all the time has to wait", %{port: port, bot: bot} do
    :sys.replace_state(BotSessions, &%{&1 | gap: 60_000})
    open(port, bot)
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    reply(signed(bot))
    assert %{"op" => 9, "d" => false} = frame(client)
    nothing_asked()
  end

  @tag timing: %{opening: 100}
  test "while the worker does not answer, the token is not called wrong", %{port: port, bot: bot} do
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    busy = fn busy -> receive do
      {:"$gen_call", from, _} -> respond(from, %{ok: false, error: "unavailable"}); busy.(busy)
      after 1_000 -> :ok
    end end
    busy.(busy)
    assert frame(client) == {:closed, 4000}
  end
end
