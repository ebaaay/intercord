defmodule Intercord.Gateway.MemberCommunityTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()

  import Phoenix.ConnTest
  import Plug.Conn

  alias Intercord.Gateway.{
    LiveFeed,
    MemberCase,
    MemberConfig,
    MemberProof,
    MemberStore,
    VoiceLeases
  }

  @endpoint Intercord.Gateway.Endpoint
  @origin "https://intercord.test"
  @attachment "att-" <> String.duplicate("a", 64)

  # Every member route below the community path except its metadata, which
  # needs no session and has its own test.
  @routes [
    {:get, "/channels/live"},
    {:get, "/voice/live"},
    {:post, "/membership/resume"},
    {:post, "/membership/join"},
    {:delete, "/membership/session"},
    {:post, "/membership/session/renew"},
    {:delete, "/membership"},
    {:post, "/ownership/transfer"},
    {:post, "/ownership/consent"},
    {:get, "/ownership"},
    {:post, "/moderation/timeouts"},
    {:post, "/moderation/kicks"},
    {:get, "/moderation/timeouts"},
    {:get, "/audit-log"},
    {:get, "/automod"},
    {:put, "/automod"},
    {:get, "/roles"},
    {:put, "/roles"},
    {:get, "/channels"},
    {:get, "/directory"},
    {:post, "/search"},
    {:put, "/channels"},
    {:get, "/attachments/" <> @attachment},
    {:get, "/attachments/" <> @attachment <> "/thumbnail"},
    {:post, "/attachments"},
    {:put, "/settings/icon"},
    {:get, "/emojis/1585000000000000000"},
    {:get, "/stickers/1585000000000000000"},
    {:get, "/banner/" <> String.duplicate("a", 32)},
    {:get, "/role-icons/helper/" <> String.duplicate("a", 32)},
    {:get, "/forums/help/threads"},
    {:post, "/forums/help/threads"},
    {:get, "/threads/thread-1"},
    {:patch, "/threads/thread-1"},
    {:post, "/threads/thread-1/messages"},
    {:get, "/threads/thread-1/members"},
    {:delete, "/threads/thread-1/members/@me"},
    {:put, "/channels/general/messages/msg-1/reactions/%F0%9F%91%8D/@me"},
    {:delete, "/channels/general/messages/msg-1/reactions"},
    {:get, "/channels/general/messages/msg-1/reactions/%F0%9F%91%8D"},
    {:post, "/channels/general/polls"},
    {:put, "/channels/general/polls/msg-1/vote"},
    {:post, "/channels/general/polls/msg-1/end"}
  ]

  # The test process stands in for the storage worker.
  setup %{community: community} do
    config = %{
      voice_enabled: true,
      origin: @origin,
      community: community,
      slug: "retro",
      old_slugs: [],
      issuer: "https://id.intercord.test",
      public: :crypto.strong_rand_bytes(32),
      key: :crypto.strong_rand_bytes(32)
    }

    Process.register(self(), MemberStore)
    start_supervised!(VoiceLeases)
    :error = Application.fetch_env(:gateway, :membership)
    Application.put_env(:gateway, :membership, config)
    on_exit(fn -> Application.delete_env(:gateway, :membership) end)
    :ok
  end

  defp request do
    build_conn()
    |> Map.put(:host, "intercord.test")
    |> put_req_header("x-forwarded-proto", "https")
    |> put_req_header("content-type", "application/json")
  end

  defp send_to(conn, method, path) do
    body = if method in [:post, :put, :patch], do: "{}"
    dispatch(conn, @endpoint, method, path, body)
  end

  defp others(community) do
    known = Enum.map(MemberCase.communities(), & &1.community)

    (known -- [community]) ++
      [
        "0194ad36-298f-7b7a-aee5-a860e50fef24",
        String.upcase(community),
        String.replace(community, "-", ""),
        String.slice(community, 0..-2//1),
        community <> "0",
        "%37" <> String.slice(community, 1..-1//1),
        "retro",
        ""
      ]
  end

  test "routes exist only under the configured community", %{community: community} do
    bearer = "Bearer " <> MemberProof.mint()

    for {method, route} <- @routes do
      # Without a session or a valid body the configured community answers with
      # an error of that route. It is never 404, so the route list is right.
      own = send_to(request(), method, "/v1/communities/" <> community <> route)
      assert own.status in [401, 422], "#{method} #{route}: #{own.status}"

      # The bearer is well formed here. Only the ID in the path is wrong.
      for other <- others(community) do
        conn =
          request()
          |> put_req_header("authorization", bearer)
          |> send_to(method, "/v1/communities/" <> other <> route)

        assert json_response(conn, 404) == %{"error" => "Not Found"}, "#{other}: #{route}"
        assert get_resp_header(conn, "cache-control") == ["no-store"]
      end
    end

    # No request above asked the store, even with a bearer.
    refute_received {:"$gen_call", _, _}
  end

  test "queries and upgrades for another community are refused before the store is asked", %{
    community: community
  } do
    for other <- others(community),
        path <- ["/channels/live?epoch=abc&seq=1", "/forums/help/threads?limit=10"] do
      conn =
        request()
        |> put_req_header("authorization", "Bearer " <> MemberProof.mint())
        |> get("/v1/communities/" <> other <> path)

      assert conn.status == 400
    end

    for other <- others(community) do
      assert get(request(), "/v1/communities/" <> other).status == 404
    end

    refute_received {:"$gen_call", _, _}
  end

  test "only the supported v10 GETs are routed and they require the configured origin" do
    path = "/api/v10/channels/123/messages"
    missing = %{"message" => "404: Not Found", "code" => 0}

    for {method, url} <- [{:post, path}, {:delete, path <> "?limit=1"}, {:get, "/api/v10"},
          {:get, "/api/v10/guilds/123/channels"}, {:put, "/api/v10/guilds/123"},
          {:get, "/api/v10/channels/0123/messages"}] do
      assert send_to(request(), method, url) |> json_response(404) == missing
    end

    conn = %{request() | host: "elsewhere.test"}
    assert get(conn, path) |> json_response(404) == missing
    refute_received {:"$gen_call", _, _}
  end

  test "discovery and metadata name the configured community", %{community: community} do
    assert get(request(), "/.well-known/communities") |> json_response(200) == %{
             "version" => 1,
             "origin" => @origin,
             "default" => "retro",
             "communities" => %{"retro" => community}
           }

    read = fn flags ->
      metadata = Task.async(fn -> get(request(), "/v1/communities/" <> community) end)
      answer("ping", Map.merge(%{origin: @origin, communityId: community, direct: true}, flags))
      answer("settings", %{name: "Arcade", branding: %{version: 1}})
      Task.await(metadata) |> json_response(200)
    end

    legacy = read.(%{})
    assert %{"id" => ^community, "name" => "Arcade"} = legacy
    refute Map.has_key?(legacy, "memberDiscordApi")
    capability = %{"version" => 1, "guildId" => "123"}
    assert read.(%{discordApi: capability}) == Map.put(legacy, "memberDiscordApi", capability)
  end

  test "a renamed address keeps the old retro name as an alias", %{community: community} do
    config = %{origin: @origin, community: community, slug: "arcade", old_slugs: ["retro"]}

    assert {:ok, document} =
             Intercord.Gateway.Member.Directory.dispatch(
               nil,
               config,
               "GET",
               "/.well-known/communities"
             )

    assert document == %{
             version: 1,
             origin: @origin,
             default: "arcade",
             communities: %{"arcade" => community, "retro" => community}
           }
  end

  test "a new address does not publish an unconfigured old name", %{community: community} do
    config = %{origin: @origin, community: community, slug: "arcade", old_slugs: []}

    assert {:ok, %{communities: communities, default: "arcade"}} =
             Intercord.Gateway.Member.Directory.dispatch(
               nil,
               config,
               "GET",
               "/.well-known/communities"
             )

    assert communities == %{"arcade" => community}
  end

  test "a role change reaches only the configured community's live stream", %{
    community: community
  } do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, community, nil)

    change =
      Task.async(fn ->
        request()
        |> put_req_header("authorization", "Bearer " <> MemberProof.mint())
        |> put(
          "/v1/communities/" <> community <> "/roles",
          Jason.encode!(%{
            revision: 0,
            roles: [],
            assignments: [],
            channels: [%{id: "general", overwrites: []}]
          })
        )
      end)

    answer("replace_roles", %{revision: 1})
    assert Task.await(change) |> json_response(200) == %{"revision" => 1}
    assert_receive {:live, %{kind: "update"}}
  end

  test "the configured ID must be a lower-case UUID", %{community: community} do
    assert MemberConfig.community_id?(community)

    for id <- [
          nil,
          "",
          "retro",
          "different",
          String.upcase(community),
          String.replace(community, "-", ""),
          "{" <> community <> "}",
          "urn:uuid:" <> community,
          community <> "\n",
          " " <> community,
          community <> "0",
          String.slice(community, 0..-2//1),
          String.replace(community, "-", "_"),
          "g" <> String.slice(community, 1..-1//1),
          community <> "/roles"
        ] do
      refute MemberConfig.community_id?(id), inspect(id)
    end
  end

  defp answer(op, reply) do
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 1_000
    assert %{"op" => ^op} = Jason.decode!(bytes)
    GenServer.reply(from, reply |> Map.put_new(:ok, true) |> Jason.encode!() |> Jason.decode!())
  end
end
