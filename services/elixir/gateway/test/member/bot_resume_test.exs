defmodule Intercord.Gateway.Member.BotResumeTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  alias Intercord.Gateway.{BotSessions, LiveFeed}

  setup :bots
  setup :quick

  defp resume(port, bot, session, seq) do
    client = hello(port)
    tell(client, %{op: 6, d: %{token: bot.token, session_id: session, seq: seq}})
    reply(signed(bot))
    client
  end

  test "a channel that it may no longer read gives nothing, and begins anew when it may", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    notice(config)
    reply({"discord_messages", %{ok: false, error: "denied"}})
    rest_snapshots()
    reply(guild(bot, []))
    assert %{"t" => "CHANNEL_DELETE", "d" => %{"id" => "88"}} = frame(client)
    notice(config)
    nothing_asked(100)
    rest_snapshots()
    LiveFeed.publish_catalog(config.origin, config.community)
    reply(signed(bot))
    reply(guild(bot, [channel("general", "88", 0, id(9))]))
    assert %{"t" => "CHANNEL_CREATE", "d" => %{"id" => "88", "guild_id" => "77"}} = frame(client)
    notice(config)
    assert after_id(reply(page([row(10)]))) == {"88", id(9), 50}
    assert frame(client)["d"]["id"] == id(10)
  end

  test "a channel that is still shown but closed is opened at its newest message", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    notice(config)
    reply({"discord_messages", %{ok: false, error: "denied"}})
    rest_snapshots()
    reply(guild(bot))
    notice(config)
    assert %{"limit" => 1} = params = reply(page([row(7)]))
    refute is_map_key(params, "after")
    quiet(client)
    notice(config)
    assert after_id(reply(page([row(8)]))) == {"88", id(7), 50}
    assert frame(client)["d"]["id"] == id(8)
  end

  test "a change of a channel is told once", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    rest_snapshots()
    LiveFeed.publish_catalog(config.origin, config.community)
    reply(signed(bot))
    reply(guild(bot, [%{channel("general", "88", 0, id(5)) | "topic" => "New"}]))
    assert %{"t" => "CHANNEL_UPDATE", "d" => %{"topic" => "New"}} = frame(client)
    quiet(client)
  end

  test "after a break it goes on with what the client has not seen, then says so", %{port: port, bot: bot, config: config} do
    {client, session} = open(port, bot)
    notice(config)
    reply(page([row(3), row(2)]))
    assert %{"s" => 3} = frame(client)
    assert %{"s" => 4} = frame(client)
    :gen_tcp.close(client)
    client = resume(port, bot, session, 3)
    assert after_id(reply(page([row(4), row(3)]))) == {"88", id(2), 50}
    assert %{"s" => 4, "t" => "MESSAGE_CREATE", "d" => %{"content" => "text 3"}} = frame(client)
    assert %{"s" => 5, "d" => %{"content" => "text 4"}} = frame(client)
    assert %{"s" => 6, "t" => "RESUMED"} = frame(client)
    # Also if only the word of it was lost.
    client = resume(port, bot, session, 5)
    assert after_id(reply(page([]))) == {"88", id(4), 50}
    assert %{"s" => 6, "t" => "RESUMED"} = frame(client)
  end

  test "a place without an event of its own is kept for the next connection", %{port: port, bot: bot, config: config} do
    {client, session} = open(port, bot)
    notice(config)
    reply({"discord_messages", %{ok: false, error: "denied"}})
    rest_snapshots()
    reply(guild(bot))
    notice(config)
    reply(page([row(7)]))
    quiet(client)
    resume(port, bot, session, 2)
    assert after_id(reply(page([]))) == {"88", id(7), 50}
  end

  test "a connection that has lost its session sends nothing, also before it hears of that", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    :sys.replace_state(BotSessions, &put_in(&1.sessions[bot.member].owner, self()))
    notice(config)
    reply(page([row(2)]))
    assert frame(client) == {:closed, 4009}
  end

  test "a resumed channel that is closed by then gives nothing", %{port: port, bot: bot} do
    {client, session} = open(port, bot)
    :gen_tcp.close(client)
    client = resume(port, bot, session, 2)
    reply({"discord_messages", %{ok: false, error: "denied"}})
    assert %{"t" => "RESUMED", "s" => 3} = frame(client)
  end

  test "nobody resumes with another bot, another token, another number or a lost beginning", %{port: port, bot: bot} do
    {_, session} = open(port, bot)
    other = bot(1)
    renewed = %{bot(0) | member: bot.member}

    for {who, id, seq} <- [{other, session, 2}, {renewed, session, 2}, {bot, "x", 2}, {bot, session, 3}, {bot, session, 1}, {bot, session, -1}] do
      client = resume(port, who, id, seq)
      assert %{"op" => 9, "d" => false} = frame(client)
      assert {:closed, 4009} = frame(client)
    end

    nothing_asked()
  end

  test "nothing resumes after the end of the token", %{port: port, bot: bot} do
    {client, session} = open(port, bot)
    :gen_tcp.close(client)
    client = hello(port)
    tell(client, %{op: 6, d: %{token: bot.token, session_id: session, seq: 2}})
    reply({"auth", %{ok: false, error: "unauthorized", because: "kicked"}})
    assert frame(client) == {:closed, 4004}
  end

  test "a bot without a channel hears of one that it got during the break", %{port: port, bot: bot} do
    {client, session} = open(port, bot, 33_281, guild(bot, []))
    :gen_tcp.close(client)
    rest_snapshots()
    client = resume(port, bot, session, 2)
    assert %{"t" => "RESUMED"} = frame(client)
    reply(guild(bot))
    assert %{"t" => "CHANNEL_CREATE", "d" => %{"id" => "88"}} = frame(client)
  end

  @tag timing: %{look: 60_000}, transport: [send_timeout: 1_000, sndbuf: 16_384]
  test "a bot that does not read holds up nobody, loses its connection and then no message", %{port: port, bot: bot, config: config} do
    other = bot(1)
    {slow, session} = open(port, bot)
    {client, _} = open(port, other)
    full = page(for n <- 51..2//-1, do: row(n, %{"content" => String.duplicate("\u{1F3B2}", 2_000)}))
    notice(config)
    reader = Task.async(fn -> for _ <- 2..52, do: frame(client)["d"]["id"] end)
    # Both ask for this page. Only the one that reads asks for the next.
    for _ <- 1..2, do: reply(full)
    reply(page([row(52)]))
    assert Task.await(reader) == Enum.map(2..52, &id/1)
    notice(config)
    reply(page([row(53)]))
    assert frame(client)["d"]["id"] == id(53)
    lost = fn lost, left -> if(:sys.get_state(BotSessions).sessions[bot.member].owner, do: (assert(left > 0); Process.sleep(50); lost.(lost, left - 1))) end
    lost.(lost, 100)
    :gen_tcp.close(slow)
    client = resume(port, bot, session, 2)
    # The old connection may have asked for its next page before it ended.
    answer = fn answer ->
      {from, params} = next_command()
      again? = params["after"] == id(1)
      respond(from, elem(if(again?, do: full, else: page([])), 1))
      unless again?, do: answer.(answer)
    end

    answer.(answer)
    assert for(_ <- 2..51, do: frame(client)["d"]["id"]) == Enum.map(2..51, &id/1)
  end

  # A snapshot of the first connections would take the answer that is meant for the last.
  @tag timing: %{look: 60_000}
  test "a newer connection takes the place of the older one", %{port: port, bot: bot, config: config} do
    {old, session} = open(port, bot)
    new = resume(port, bot, session, 2)
    assert frame(old) == {:closed, 4009}
    reply(page([]))
    assert %{"t" => "RESUMED"} = frame(new)
    {last, _} = open(port, bot)
    assert frame(new) == {:closed, 4009}
    notice(config)
    reply(page([row(2)]))
    assert frame(last)["d"]["id"] == id(2)
    nothing_asked(100)
  end
end
