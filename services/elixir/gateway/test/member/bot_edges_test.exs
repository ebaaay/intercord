defmodule Intercord.Gateway.Member.BotEdgesTest do
  # Mistakes that a review planted and that no other test of bots noticed.
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  alias Intercord.Gateway.{BotSessions, LiveFeed}

  setup :bots
  setup :quick

  test "an answer about an inactive member or another sign-in lets nobody in", %{bot: bot} do
    {"auth", good} = signed(bot)

    for wrong <- [%{good | active: false}, %{good | sign_in: String.duplicate("a", 64)}],
        # A route that asks nothing more: whoever gets in hears 403 here.
        do: assert(answer_later(fn -> get(as(bot), "/api/v10/nowhere") end, [{"auth", wrong}]).status == 503)
  end

  test "a place that the channel does not have, two at once, or a query to a post is 400", %{bot: bot} do
    path = "/api/v10/channels/88/messages"
    unknown = {"discord_messages", %{ok: false, error: "not_found"}}
    conn = answer_later(fn -> get(as(bot), path <> "?after=5") end, [signed(bot), unknown])
    assert %{"code" => 50_035} = json_response(conn, 400)
    assert get(as(bot), path <> "?after=5&before=6").status == 400
    conn = as(bot) |> put_req_header("content-type", "application/json") |> post(path <> "?wait=true", ~s({"content":"hi"}))
    assert conn.status == 400
    nothing_asked()
  end

  test "each place that is kept adds to the others" do
    {:ok, id} = BotSessions.start("bot", "who")
    for place <- [%{"a" => "1"}, %{"b" => "2"}], do: :ok = BotSessions.keep(id, %{}, place)
    assert {:ok, _, %{"a" => "1", "b" => "2"}} = BotSessions.resume(id, "bot", "who", 0)
  end

  @tag timing: %{opening: 1_000}
  test "a library hears that it has resumed, also if the worker is slow", %{port: port, bot: bot} do
    {client, session} = open(port, bot)
    :gen_tcp.close(client)
    client = hello(port)
    tell(client, %{op: 6, d: %{token: bot.token, session_id: session, seq: 2}})
    reply(signed(bot))
    assert {_, %{"op" => "discord_messages"}} = next_command()
    assert %{"t" => "RESUMED"} = frame(client)
  end

  test "without the source of notices a connection ends and the library comes back", %{port: port, bot: bot} do
    {client, _} = open(port, bot)
    :ok = Supervisor.terminate_child(Intercord.Gateway.Supervisor, LiveFeed)
    on_exit(fn -> {:ok, _} = Supervisor.restart_child(Intercord.Gateway.Supervisor, LiveFeed) end)
    assert frame(client) == {:closed, 1012}
  end

  @tag timing: %{look: 60_000}
  test "each refusal of a read closes the channel, and it opens at its newest message", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)

    for error <- ["denied", "not_found", "invalid"] do
      notice(config)
      reply({"discord_messages", %{ok: false, error: error}})
      notice(config)
      assert %{"limit" => 1} = reply(page([row(7)])), error
    end

    quiet(client)
  end

  defp waiting, do: map_size(:sys.get_state(BotSessions).waiting)
  test "strangers in all places keep no bot out and take none from those that are in", %{port: port, bot: bot, config: config} do
    {inside, _} = open(port, bot)
    strangers = for _ <- 1..128, do: hello(port)
    assert waiting() == 128
    other = bot(1)
    {client, _} = open(port, other)
    # Only the oldest had to go, and it need not agree.
    assert frame(hd(strangers)) == {:closed, 1013}
    assert waiting() == 127
    more = for _ <- 1..140, do: hello(port)
    assert waiting() == 128
    assert Enum.all?(Enum.take(more, 12), &(frame(&1) == {:closed, 1013}))
    # Nobody has answered a close, and all the same only these are left.
    wait_until(fn -> connections() == 128 + 2 end)
    tell(List.last(more), %{op: 1, d: nil})
    assert %{"op" => 11} = frame(List.last(more))
    notice(config)
    for _ <- 1..2, do: reply(page([row(2)]))
    for one <- [inside, client], do: assert(frame(one)["d"]["id"] == id(2))
  end

  test "a bot whose place is taken while it signs in stays", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot)
    send(:sys.get_state(BotSessions).sessions[bot.member].owner, :crowded_out)
    notice(config)
    reply(page([row(2)]))
    assert frame(client)["d"]["id"] == id(2)
  end

  @tag timing: %{opening: 5_000, retry: 50}
  test "the gateway stops asking for a connection that is gone", %{port: port, bot: bot} do
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    {from, %{"op" => "auth"}} = command()
    :gen_tcp.close(client)
    wait_until(fn -> waiting() == 0 end)
    respond(from, %{ok: false, error: "unavailable"})
    nothing_asked(300)
  end

  test "a refusal does not wait for the other side to close", %{port: port, bot: bot} do
    for {query, payload, code} <- [{"v=9&encoding=json", nil, 4012}, {"v=10&encoding=json", "no json", 4002}, {"v=10&encoding=json", %{op: 2, d: %{token: "x"}}, 4004}] do
      client = open_socket(port, query)
      if payload, do: assert(%{"op" => 10} = frame(client))
      if payload, do: tell(client, payload)
      assert frame(client) == {:closed, code}
      wait_until(fn -> connections() == 0 end)
    end

    :sys.replace_state(BotSessions, &%{&1 | gap: 60_000})
    open(port, bot)
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    reply(signed(bot))
    assert %{"op" => 9} = frame(client)
    assert frame(client) == {:closed, 4009}
    wait_until(fn -> connections() == 1 end)
  end

  defp wait_until(check, left \\ 100) do
    unless check.() do
      assert left > 0
      Process.sleep(20)
      wait_until(check, left - 1)
    end
  end

  test "an announcement channel is read as well", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot, 33_281, guild(bot, [%{channel("general", "88", 0, id(1)) | "type" => 5}]))
    notice(config)
    reply(page([row(2)]))
    assert frame(client)["d"]["id"] == id(2)
  end

  test "after the last sign-in of a day the code is that of a limit", %{port: port, bot: bot} do
    :sys.replace_state(BotSessions, &put_in(&1.starts[bot.member], {System.monotonic_time(:millisecond), 1_000, nil}))
    client = hello(port)
    tell(client, %{op: 2, d: %{token: bot.token, intents: 1}})
    reply(signed(bot))
    assert frame(client) == {:closed, 4008}
  end

  test "pings count as frames", %{port: port} do
    client = hello(port)
    :ok = :gen_tcp.send(client, for(_ <- 1..121, do: masked(9, "1")))
    for _ <- 1..120, do: assert(frame(client) == 1)
    # The answer to the last one may come before the end.
    assert Enum.find([frame(client), frame(client)], &is_tuple/1) == {:closed, 4008}
  end

  test "without the intent for text there is no file either", %{port: port, bot: bot, config: config} do
    {client, _} = open(port, bot, 513)
    local = "att-" <> String.duplicate("a", 64)
    url = "#{config.origin}/v1/communities/#{config.community}/attachments/#{local}"
    file = %{"id" => "9", "filename" => "a.txt", "size" => 1, "content_type" => "text/plain", "url" => url, "intercord_id" => local}
    notice(config)
    reply(page([row(2, %{"attachments" => [file]})]))
    assert %{"content" => "", "attachments" => []} = frame(client)["d"]
  end

  @tag timing: %{look: 60_000}
  test "a read is the check of the token too", %{port: port, bot: bot, config: config} do
    {_, _} = open(port, bot)
    notice(config)
    {from, %{"op" => "discord_messages"}} = next_command()
    LiveFeed.publish_catalog(config.origin, config.community)
    notice(config)
    :sys.get_state(LiveFeed)
    respond(from, page([]) |> elem(1))
    reply(page([]))
    nothing_asked(150)
  end
end
