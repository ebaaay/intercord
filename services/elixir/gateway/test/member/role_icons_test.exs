defmodule Intercord.Gateway.Member.RoleIconsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{CommunityIcon, LiveFeed, MemberStore}

  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 2::32, 3::32, 8, 6, 0, 0, 0>>
  @hash :crypto.hash(:sha256, @png) |> Base.encode16(case: :lower) |> binary_part(0, 32)

  setup do
    :persistent_term.put({MemberStore, :expressions}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :expressions}) end)
    %{token: random()}
  end

  @path "/api/v10/guilds/123/roles/20"
  @sign_in String.duplicate("b", 64)
  @image "data:image/png;base64," <> Base.encode64("original")

  defp row(changes) do
    Map.merge(
      %{
        "id" => "helper",
        "discordId" => "20",
        "name" => "Helper",
        "position" => 1,
        "color" => "#ff0000",
        "hoist" => true,
        "permissions" => "1024",
        "editable" => true,
        "icon" => nil,
        "emoji" => nil
      },
      changes
    )
  end

  defp everyone,
    do: row(%{"id" => "everyone", "discordId" => "123", "name" => "@everyone", "position" => 0, "color" => nil})

  defp roles(changes \\ %{}), do: %{roles: [row(changes), everyone()], own: "268435456"}

  defp asked(token, body, reply, path \\ @path) do
    task = Task.async(fn -> dispatch(auth(token), @endpoint, "PATCH", path, Jason.encode!(body)) end)
    member = "m_" <> String.duplicate("b", 43)
    answer(%{"op" => "auth", "session" => sha(token)}, %{member: member, active: true, sign_in: @sign_in})
    answer(%{"op" => "role_settings", "session" => @sign_in, "guild" => "123"}, reply)
    task
  end

  defp saved(expected, reply) do
    {from, params} = command()
    assert {"gw-" <> _, params} = Map.pop!(params, "request_id")
    set = %{"op" => "role_icon_set", "session" => @sign_in, "role" => "helper"}
    assert params == Map.merge(set, expected)
    respond(from, reply)
  end

  defp code(task, status), do: json_response(Task.await(task), status)["code"]

  defp told?(told) do
    :sys.get_state(LiveFeed)
    if told, do: assert_received({:live, %{kind: "update"}}), else: refute_received({:live, _})
  end

  test "a role gets the cleaned picture, an emoji or nothing", %{token: token, config: config} do
    thumbnail_service(config)
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    hash = CommunityIcon.hash(thumbnail())
    none = %{"source" => nil, "image" => nil, "emoji" => nil, "from" => nil}
    image = %{"type" => "image/png", "data" => Base.encode64(thumbnail())}
    picture = %{none | "source" => sha("original"), "image" => image}

    for {there, body, set, icon, emoji} <- [
          {%{}, %{icon: @image}, picture, hash, nil},
          # One replaces the other.
          {%{"emoji" => "🎉"}, %{icon: @image, unicode_emoji: nil}, %{picture | "from" => "🎉"}, hash, nil},
          {%{"icon" => @hash}, %{unicode_emoji: "🛡️"}, %{none | "emoji" => "🛡️", "from" => @hash}, nil, "🛡️"},
          {%{"icon" => @hash}, %{icon: nil}, %{none | "from" => @hash}, nil, nil},
          {%{"emoji" => "🎉"}, %{icon: nil, unicode_emoji: nil}, %{none | "from" => "🎉"}, nil, nil}
        ] do
      task = asked(token, body, roles(there))
      saved(set, %{icon: icon, emoji: emoji, changed: true, retry: false})

      assert json_response(Task.await(task), 200) == %{
               "id" => "20",
               "intercord_id" => "helper",
               "name" => "Helper",
               "position" => 1,
               "color" => 0xFF0000,
               "intercord_color" => "#ff0000",
               "hoist" => true,
               "permissions" => "1024",
               "managed" => false,
               "mentionable" => false,
               "icon" => icon,
               "unicode_emoji" => emoji
             }

      told?(true)
      if body[:icon], do: assert_received({:media, ~s({"version":1,"side":128,"still":true}), "original"})
    end

    # What is not there cannot be removed, and the other kind stays.
    for {there, body} <- [{%{"emoji" => "🎉"}, %{icon: nil}}, {%{"icon" => @hash}, %{unicode_emoji: nil}}, {%{}, %{icon: nil}}] do
      response = json_response(Task.await(asked(token, body, roles(there))), 200)
      assert {response["icon"], response["unicode_emoji"]} == {there["icon"], there["emoji"]}
    end

    refute_received {:"$gen_call", _, _}
    told?(false)
  end

  test "the last change wins, and an unclear one is told", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    set = %{"source" => nil, "image" => nil, "emoji" => "🛡️", "from" => nil}
    task = asked(token, %{unicode_emoji: "🛡️"}, roles())
    saved(set, %{ok: false, error: "conflict"})
    answer(%{"op" => "role_settings", "session" => @sign_in, "guild" => "123"}, roles(%{"emoji" => "🎉"}))
    saved(%{set | "from" => "🎉"}, %{icon: nil, emoji: "🛡️", changed: true, retry: false})
    assert json_response(Task.await(task), 200)["unicode_emoji"] == "🛡️"
    told?(true)

    for {reply, status, code, told} <- [
          {%{ok: false, error: "denied"}, 403, 50013, false},
          {%{ok: false, error: "invalid"}, 400, 50035, false},
          {%{ok: false, error: "unavailable"}, 503, 0, false},
          {%{ok: false, error: "unknown"}, 503, 0, true},
          {%{icon: @hash, emoji: nil, changed: true, retry: false}, 503, 0, true}
        ] do
      task = asked(token, %{unicode_emoji: "🛡️"}, roles())
      saved(set, reply)
      assert code(task, status) == code
      told?(told)
    end
  end

  test "without the right over this role nobody looks at the picture", %{token: token, config: config} do
    thumbnail_service(config)
    body = %{icon: @image}
    assert code(asked(token, body, %{ok: false, error: "denied"}), 403) == 50013
    assert code(asked(token, body, roles(%{"editable" => false})), 403) == 50013
    assert code(asked(token, body, roles(), "/api/v10/guilds/123/roles/123"), 403) == 50013
    assert code(asked(token, body, roles(), "/api/v10/guilds/123/roles/21"), 404) == 10011
    assert code(asked(token, body, %{ok: false, error: "not_found"}), 404) == 10004
    assert code(asked(token, body, %{roles: [Map.delete(row(%{}), "discordId"), everyone()], own: "0"}), 503) == 0
    assert code(asked(token, body, %{roles: [row(%{"icon" => "x"}), everyone()], own: "0"}), 503) == 0

    for bad <- [
          %{},
          # Never ignored: these have routes of their own.
          %{icon: @image, name: "New"},
          %{permissions: "8"},
          %{icon: @image, unicode_emoji: "🛡️"},
          %{icon: 1},
          %{icon: "data:image/gif;base64,R0lGODlh"},
          %{icon: "data:image/png;base64," <> Base.encode64(:binary.copy("x", 262_145))},
          %{unicode_emoji: ""},
          %{unicode_emoji: String.duplicate("🛡️", 10)}
        ],
        do: assert(code(asked(token, bad, roles()), 400) == 50035)

    refute_received {:media, _, _}
    refute_received {:"$gen_call", _, _}

    for {path, conn, status} <- [
          {@path, request(), 401},
          {@path <> "?a=1", auth(token), 400},
          {"/api/v10/guilds/0/roles/20", auth(token), 404}
        ],
        do: assert(dispatch(conn, @endpoint, "PATCH", path, "{}").status == status)

    for method <- ["GET", "PUT", "POST", "DELETE"],
        do: assert(dispatch(auth(token), @endpoint, method, @path, nil).status == 404)

    refute_received {:"$gen_call", _, _}
  end

  test "a picture needs a session, the role and the hash that the role has now", %{token: token} do
    path = community() <> "/role-icons/helper/"
    command = %{"op" => "role_icon_get", "session" => sha(token), "role" => "helper"}
    picture = %{hash: @hash, type: "image/png", data: Base.encode64(@png)}
    other = String.duplicate("0", 32)

    read = fn hash, reply ->
      task = Task.async(fn -> get(auth(token), path <> hash) end)
      answer(command, reply)
      Task.await(task)
    end

    assert CommunityIcon.hash(@png) == @hash
    response = read.(@hash, %{icon: picture})
    assert {response.status, response.resp_body} == {200, @png}

    for {key, value} <- [
          {"content-type", "image/png"},
          {"cache-control", "no-store"},
          {"x-content-type-options", "nosniff"},
          {"content-security-policy", "default-src 'none'; sandbox"}
        ],
        do: assert(get_resp_header(response, key) == [value])

    for {hash, icon} <- [{other, picture}, {@hash, nil}, {@hash, %{emoji: "🛡️"}}],
        do: assert(json_response(read.(hash, %{icon: icon}), 404) == %{"error" => "Not Found"})

    assert read.(@hash, %{ok: false, error: "unauthorized"}).status == 401

    for wrong <- [
          %{icon: %{picture | data: Base.encode64(@png <> "x")}},
          %{icon: %{picture | type: "image/jpeg"}},
          %{icon: picture, name: "x"}
        ],
        do: assert(read.(@hash, wrong).status == 503)

    assert get(request(), path <> @hash).status == 401

    for bad <- ["", "x", String.upcase(@hash), @hash <> "/1"],
        do: assert(get(auth(token), path <> bad).status == 404)

    for {known, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put({MemberStore, :expressions}, known)
      assert get(auth(token), path <> @hash).status == status
    end

    refute_received {:"$gen_call", _, _}
  end
end
