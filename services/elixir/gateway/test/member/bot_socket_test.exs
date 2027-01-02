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

  @tag timing: %{tick: 50}
  test "without the intent for messages none are read, but the token still is", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot, 1)
    notice(config)
    reply(signed(bot))
    reply({"auth", %{ok: false, error: "unauthorized"}})
    assert frame(client) == {:closed, 4004}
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
