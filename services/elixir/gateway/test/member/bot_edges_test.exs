defmodule Intercord.Gateway.Member.BotEdgesTest do
  # Mistakes that a review planted and that no other test of bots noticed.
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  setup :bots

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
end
