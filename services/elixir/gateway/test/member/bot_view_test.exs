defmodule Intercord.Gateway.Member.BotViewTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  setup :bots

  @unauthorized %{"message" => "401: Unauthorized", "code" => 0}

  defp known(bot) do
    answer_later(fn -> get(as(bot), "/api/v10/channels/88/messages") end, [signed(bot), page([])])
  end

  test "a bot reads itself, and its name is asked only once", %{bot: bot} do
    conn = answer_later(fn -> get(as(bot), "/api/v10/users/@me") end, [signed(bot), signed(bot), guild(bot)])

    assert json_response(conn, 200) == %{
             "id" => bot.id, "username" => bot.member, "global_name" => "Dice", "avatar" => nil, "discriminator" => "0",
             "bot" => true, "verified" => true, "mfa_enabled" => false, "flags" => 0, "public_flags" => 0
           }

    conn = answer_later(fn -> get(as(bot), "/api/v10/users/@me") end, [signed(bot)])
    assert json_response(conn, 200)["global_name"] == "Dice"
    conn = answer_later(fn -> get(as(bot), "/api/v10/users/@me") end, [{"auth", %{ok: false, error: "unauthorized"}}])
    assert json_response(conn, 401) == @unauthorized
  end

  test "the guild is the bot's own, in Discord's form", %{bot: bot} do
    conn = answer_later(fn -> get(as(bot), "/api/v10/guilds/77?with_counts=true") end, [signed(bot), guild(bot)])
    shown = json_response(conn, 200)
    assert %{"id" => "77", "owner_id" => "5", "features" => [], "emojis" => []} = shown
    assert [%{"user" => %{"bot" => true}, "deaf" => false}] = shown["members"]
    assert [%{"id" => "88", "guild_id" => "77", "type" => 0}] = shown["channels"]
    refute conn.resp_body =~ "intercord"
  end

  test "a snapshot that shows another member, no bot or another bot is not passed on", %{bot: bot} do
    answer_later(fn -> get(as(bot), "/api/v10/guilds/78") end, [signed(bot)]) |> json_response(404)
    {_, %{guild: good}} = guild(bot)
    [me] = good["members"]
    other = put_in(me["user"]["id"], "6")
    person = update_in(me["user"], &Map.delete(&1, "bot"))

    for {members, n} <- Enum.with_index([[me, other], [person], [other], []]) do
      rest_snapshots()
      bot = bot(n + 1)
      members = Enum.map(members, fn row -> if row == other, do: row, else: put_in(row["user"]["id"], bot.id) end)
      members = Enum.map(members, &put_in(&1["user"]["intercord_id"], bot.member))
      reply = {"discord_guild", %{guild: %{good | "members" => members}}}
      conn = answer_later(fn -> get(as(bot), "/api/v10/guilds/77") end, [signed(bot), reply])
      assert json_response(conn, 503)["code"] == 0
    end
  end

  test "a snapshot without a good owner is not passed on", %{bot: bot} do
    {op, %{guild: good}} = guild(bot)

    for {owner, n} <- Enum.with_index([nil, "x", 5]) do
      rest_snapshots()
      bot = bot(n + 1)
      {_, %{guild: good}} = guild(bot, good["channels"])
      conn = answer_later(fn -> get(as(bot), "/api/v10/guilds/77") end, [signed(bot), {op, %{guild: %{good | "owner_id" => owner}}}])
      assert conn.status == 503
    end
  end

  test "history takes Discord's queries and makes a page of 100 out of two", %{bot: bot} do
    assert known(bot) |> json_response(200) == []
    rows = for n <- 120..1//-1, do: row(n)

    for {query, asked, replies, seen} <- [
          {"limit=100", [%{"limit" => 50}, %{"limit" => 50, "before" => id(71)}], [Enum.slice(rows, 0, 50), Enum.slice(rows, 50, 50)], 120..21//-1},
          {"after=#{id(10)}&limit=60", [%{"limit" => 50, "after" => id(10)}, %{"limit" => 10, "after" => id(60)}],
           [Enum.slice(rows, 60, 50), Enum.slice(rows, 50, 10)], 70..11//-1},
          {"before=#{id(4)}", [%{"limit" => 50, "before" => id(4)}], [Enum.slice(rows, 117, 3)], 3..1//-1}
        ] do
      task = Task.async(fn -> get(as(bot), "/api/v10/channels/88/messages?" <> query) end)

      for {asked, reply} <- Enum.zip(asked, replies) do
        base = %{"op" => "discord_messages", "session" => bot.session, "channel" => "88", "mentions" => true, "stickers" => true, "bots" => true}
        {from, params} = next_command()
        assert params == Map.merge(base, asked)
        respond(from, %{messages: reply})
      end

      conn = Task.await(task)
      assert Enum.map(json_response(conn, 200), & &1["id"]) == Enum.map(seen, &id/1)
      refute conn.resp_body =~ "intercord_id"
    end
  end

  test "a query that Discord or this host does not have never reaches the worker", %{bot: bot} do
    known(bot)
    reset(bot)

    for query <- ["limit=0", "limit=101", "limit=01", "before=1&after=2", "around=5", "after=0", "after=x", "limit=1&limit=2", "x=1", "limit"] do
      conn = get(as(bot), "/api/v10/channels/88/messages?" <> query)
      assert json_response(conn, 400)["code"] == 50_035, query
      reset(bot)
    end

    nothing_asked()
  end

  test "a channel that the bot was not given answers like one that does not exist", %{bot: bot} do
    known(bot)

    for error <- ["denied", "invalid"] do
      conn = answer_later(fn -> get(as(bot), "/api/v10/channels/99/messages") end, [{"discord_messages", %{ok: false, error: error}}])
      assert json_response(conn, 404) == %{"message" => "Unknown Channel", "code" => 10_003}
    end
  end

  test "the end of a token in the middle of its use ends it here too", %{bot: bot} do
    known(bot)
    conn = answer_later(fn -> get(as(bot), "/api/v10/channels/88/messages") end, [{"discord_messages", %{ok: false, error: "unauthorized"}}])
    assert json_response(conn, 401) == @unauthorized
    assert get(as(bot), "/api/v10/channels/88/messages").status == 401
    nothing_asked()
  end

  test "a person who signed in with the digest of a token is no bot on any route", %{bot: _} do
    # The gateway has known each of these tokens as a bot's until this moment.
    for {{path, n}, known} <- Enum.flat_map(Enum.with_index(["users/@me", "guilds/77", "channels/88/messages"]), &[{&1, true}, {&1, false}]) do
      bot = bot(2 * n + if(known, do: 1, else: 2))
      if known, do: answer_later(fn -> get(as(bot), "/api/v10/nowhere") end, [signed(bot)])
      conn = answer_later(fn -> get(as(bot), "/api/v10/" <> path) end, [person()])
      assert json_response(conn, 401) == @unauthorized
      nothing_asked()
      assert get(as(bot), "/api/v10/" <> path).status == 401
      nothing_asked()
    end
  end

  test "each channel has a limit of its own, and its ID is not in the name of it", %{bot: bot} do
    conn = known(bot)
    [bucket] = get_resp_header(conn, "x-ratelimit-bucket")
    refute bucket =~ "88"
    for _ <- 1..10, do: get(as(bot), "/api/v10/channels/88/messages?limit=0")
    assert get(as(bot), "/api/v10/channels/88/messages?limit=0").status == 429
    conn = get(as(bot), "/api/v10/channels/89/messages?limit=0")
    assert conn.status == 400 and get_resp_header(conn, "x-ratelimit-bucket") != [bucket]
  end
end
