defmodule Intercord.Gateway.Member.BotApiTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  alias Intercord.Gateway.{BotAccess, MemberGateway}

  setup :bots

  @unauthorized %{"message" => "401: Unauthorized", "code" => 0}

  # The worker has named it once.
  defp known(bot), do: answer_later(fn -> get(as(bot), "/api/v10/nowhere") end, [signed(bot)])

  test "another form of token never reaches the worker, and a Discord token is one" do
    discord = discord_token()
    secret = String.duplicate("a", 43)

    for token <- [discord, "", secret, "icb1.7.#{secret}a", "icb1.07.#{secret}", "icb1.7." <> String.duplicate("a", 42), "icb2.7.#{secret}",
                  "icb1.99999999999999999999.#{secret}", "icb1.7.#{secret}\n"],
        path <- ["users/@me", "guilds/77", "nowhere"] do
      # As it would come through, without the check of the test library.
      conn = request() |> Map.update!(:req_headers, &[{"authorization", "Bot " <> token} | &1]) |> get("/api/v10/" <> path)
      assert json_response(conn, 401) == @unauthorized
    end

    conn = request() |> Map.update!(:req_headers, &[{"authorization", "Bot icb1.7.#{secret}"}, {"authorization", "Bearer x"} | &1])
    assert json_response(get(conn, "/api/v10/users/@me"), 401) == @unauthorized
    nothing_asked()
  end

  test "a route that is not for bots is 403 and never asks the worker with the token", %{bot: bot} do
    known(bot)

    for {method, path} <- [
          get: "guilds/77/onboarding", get: "guilds/77/emojis", patch: "guilds/77", delete: "channels/88/messages/1", get: "channels/88",
          put: "guilds/77/onboarding-responses", post: "guilds/77/stickers", patch: "guilds/77/roles/1", get: "gateway", get: "nowhere"
        ] do
      reset(bot)
      conn = dispatch(as(bot), @endpoint, method, "/api/v10/" <> path, "{}")
      assert json_response(conn, 403) == %{"message" => "Bots cannot use this endpoint", "code" => 20_001}
    end

    nothing_asked()
    # Intercord's own routes know no such header at all.
    assert json_response(get(as(bot), community() <> "/channels"), 401) == %{"error" => "Unauthorized"}
    nothing_asked()
  end

  test "a refused token costs the worker one question, and unknown ones wait in their own place", %{bot: bot} do
    task = Task.async(fn -> get(as(bot), "/api/v10/nowhere") end)
    assert_receive {:"$gen_call", from, {{:from, {:unknown, :bots}, [session], _}, _, _}}, 5_000
    assert session == bot.session
    respond(from, %{ok: false, error: "unauthorized", because: "banned"})
    assert json_response(Task.await(task), 401) == Map.put(@unauthorized, "intercord_code", "banned")
    for _ <- 1..20, do: assert(get(as(bot), "/api/v10/nowhere").status == 401)
    nothing_asked()
  end

  test "all bots together wait in the place of one member", %{bot: bot} do
    known(bot)
    task = Task.async(fn -> BotAccess.request(bot, %{op: "discord_messages"}) end)
    assert_receive {:"$gen_call", from, {{:from, {:short, :bots}, _, _}, _, _}}, 5_000
    respond(from, signed(bot) |> elem(1))
    assert_receive {:"$gen_call", from, {{:from, {:read, :bots}, [], _}, _, _}}, 5_000
    respond(from, %{})
    assert {:ok, _} = Task.await(task)
  end

  test "a person who signed in with the digest of a token is refused like an unknown one", %{bot: bot} do
    conn = answer_later(fn -> get(as(bot), "/api/v10/nowhere") end, [person()])
    assert json_response(conn, 401) == @unauthorized
    assert get(as(bot), "/api/v10/nowhere").status == 401
    nothing_asked()
  end

  test "no route for members takes the token of a bot", %{bot: bot, config: config} do
    features = [
      Attachments, AuditLog, AutoMod, Bans, ChannelMessages, ChannelPermissions, ChannelSettings, Directory, DiscordApi, Forum, Icon, Invites,
      MemberDirectory, Messages, Moderation, Onboarding, Ownership, Pictures, Pins, Polls, Reactions, ReadState, RoleChanges, Roles, Search, Settings, ThreadMembers, Voice
    ]

    changes = MemberGateway.membership_changes() ++ Enum.flat_map(features, &Module.concat(Intercord.Gateway.Member, &1).changes())
    assert length(changes) > 50

    reads =
      for path <- ["/channels", "/channels/live", "/channels/general/messages", "/directory", "/roles", "/bans", "/audit-log", "/search", "/invites", "/settings", "/voice/live"],
          do: {"GET", {:community, path}, nil}

    reads = reads ++ for(path <- ["guilds/77", "guilds/77/emojis", "guilds/77/onboarding", "channels/88/messages"], do: {"GET", {:discord, path}, nil})

    for {method, path, _} <- changes ++ reads, kind <- ["Bearer ", "Bot "], not match?({{:discord, _}, "Bot "}, {path, kind}) do
      path =
        case path do
          {:community, path} -> "/v1/communities/" <> config.community <> path
          {:discord, path} -> "/api/v10/" <> path
          path -> path
        end

      conn = request() |> put_req_header("authorization", kind <> bot.token) |> dispatch(@endpoint, method, String.replace(path, ":id", "1"), "{}")
      assert conn.status in 400..499, "#{method} #{path}: #{conn.status}"
    end

    nothing_asked()
  end

  test "a route that is asked too often says when to come back, as Discord does", %{bot: bot} do
    conn = known(bot)
    assert get_resp_header(conn, "x-ratelimit-limit") == ["5"]
    assert get_resp_header(conn, "x-ratelimit-remaining") == ["4"]
    [reset] = get_resp_header(conn, "x-ratelimit-reset")
    [wait] = get_resp_header(conn, "x-ratelimit-reset-after")
    assert String.to_float(reset) > System.system_time(:second) and String.to_float(wait) <= 5.0
    conn = List.last(for _ <- 1..10, do: get(as(bot), "/api/v10/nowhere"))
    assert %{"retry_after" => wait, "global" => false, "message" => "You are being rate limited."} = json_response(conn, 429)
    assert wait <= 5
    assert get_resp_header(conn, "x-ratelimit-scope") == ["user"]
    assert get_resp_header(conn, "x-ratelimit-remaining") == ["0"]
    [header] = get_resp_header(conn, "retry-after")
    assert String.to_integer(header) in 1..5
  end

  test "times in headers are plain numbers" do
    for {ms, text} <- [{1_767_312_300_000, "1767312300.000"}, {1_767_312_345_678, "1767312345.678"}, {5_000, "5.000"}, {1, "0.001"}],
        do: assert(Intercord.Gateway.Member.BotApi.seconds(ms) == text)
  end

  test "fifty requests in a second are the limit of one bot in all", %{bot: bot} do
    known(bot)
    answers = for _ <- 1..120, do: get(as(bot), "/api/v10/nowhere")
    limited = Enum.filter(answers, &(get_resp_header(&1, "x-ratelimit-global") == ["true"]))
    assert %{"global" => true} = json_response(hd(limited), 429)
    assert get_resp_header(hd(limited), "x-ratelimit-scope") == ["global"]
    # The limit of a route is another one.
    assert Enum.any?(answers, &(&1.status == 429 and json_response(&1, 429)["global"] == false))
  end

  test "without a worker that knows bots every answer is the one from before", %{bot: bot} do
    :persistent_term.put({Intercord.Gateway.MemberStore, :bots}, false)

    for {method, path, status} <- [{:get, "channels/88/messages", 401}, {:get, "users/@me", 404}, {:get, "gateway/bot", 404}, {:get, "gateway/live?v=10&encoding=json", 404}, {:post, "channels/88/messages", 404}] do
      conn = dispatch(as(bot), @endpoint, method, "/api/v10/" <> path, "{}")
      member = request() |> put_req_header("authorization", "Bearer x") |> dispatch(@endpoint, method, "/api/v10/" <> path, "{}")
      assert {conn.status, conn.resp_body} == {member.status, member.resp_body}
      assert conn.status == status
      assert get_resp_header(conn, "x-ratelimit-limit") == []
    end

    # Nobody knows yet. That must not look like the end of a token.
    :persistent_term.erase({Intercord.Gateway.MemberStore, :bots})
    assert get(as(bot), "/api/v10/users/@me").status == 503
    nothing_asked()
  end

  test "a member's routes stay as they are, also where bots have one", %{bot: _} do
    for {method, path} <- [get: "users/@me", get: "gateway/bot", post: "channels/88/messages"] do
      conn = dispatch(auth_member(), @endpoint, method, "/api/v10/" <> path, "{}")
      assert json_response(conn, 404) == %{"message" => "404: Not Found", "code" => 0}
      assert get_resp_header(conn, "x-ratelimit-limit") == []
    end

    nothing_asked()
  end

  test "another host or a request without the proxy gets nothing", %{bot: bot} do
    assert as(bot) |> Map.put(:host, "other.test") |> get("/api/v10/users/@me") |> Map.fetch!(:status) == 404
    assert as(bot) |> delete_req_header("x-forwarded-proto") |> get("/api/v10/users/@me") |> Map.fetch!(:status) == 404
    nothing_asked()
  end
end
