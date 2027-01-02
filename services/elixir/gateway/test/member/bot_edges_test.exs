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

  test "without the source of notices a connection ends and the library comes back", %{port: port, bot: bot} do
    {client, _} = open(port, bot)
    :ok = Supervisor.terminate_child(Intercord.Gateway.Supervisor, LiveFeed)
    on_exit(fn -> {:ok, _} = Supervisor.restart_child(Intercord.Gateway.Supervisor, LiveFeed) end)
    assert frame(client) == {:closed, 1012}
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
end
