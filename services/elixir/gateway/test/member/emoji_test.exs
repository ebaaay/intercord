defmodule Intercord.Gateway.Member.EmojiTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberStore, Thumbnails}

  @path "/api/v10/guilds/123/emojis"
  @id "1585000000000000000"
  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 2::32, 3::32, 8, 6, 0, 0, 0>>
  @unavailable %{"message" => "Service Unavailable", "code" => 0}
  @not_found %{"message" => "404: Not Found", "code" => 0}

  setup do
    :persistent_term.put({MemberStore, :expressions}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :expressions}) end)
    token = random()
    %{token: token, list: %{"op" => "emojis", "session" => sha(token), "guild" => "123"}}
  end

  defp person(letter \\ "a") do
    member = "m_" <> String.duplicate(letter, 43)

    %{
      "id" => "81",
      "username" => member,
      "global_name" => nil,
      "avatar" => nil,
      "discriminator" => "0",
      "intercord_id" => member
    }
  end

  defp emoji(changes \\ %{}), do: Map.merge(%{"id" => @id, "name" => "retro", "animated" => false}, changes)
  defp listed(emojis, adds \\ false, me \\ nil), do: %{emojis: emojis, canAdd: adds, me: me}

  defp read(token, path, command, reply) do
    task = Task.async(fn -> get(auth(token), path) end)
    answer(command, reply)
    Task.await(task)
  end

  test "the list and one emoji have Discord's fields", %{token: token, list: list} do
    fixed = %{"roles" => [], "require_colons" => true, "managed" => false, "available" => true}
    plain = Map.merge(emoji(), fixed)
    full = Map.put(plain, "user", person())

    for {row, shown} <- [{emoji(), plain}, {emoji(%{"user" => person()}), full}] do
      reply = listed([row, emoji(%{"id" => "7"})], true, person("b"))
      assert [^shown, %{"id" => "7"}] = json_response(read(token, @path, list, reply), 200)
      assert json_response(read(token, @path <> "/" <> @id, list, reply), 200) == shown
    end

    unknown = read(token, @path <> "/8", list, listed([emoji()]))
    assert json_response(unknown, 404) == %{"message" => "Unknown Emoji", "code" => 10014}
  end

  test "refusals have Discord's form, and a bad reply is not passed on", %{token: token, list: list} do
    for {error, status, code} <- [{"unauthorized", 401, 0}, {"not_found", 404, 10004}, {"unavailable", 503, 0}] do
      assert json_response(read(token, @path, list, %{ok: false, error: error}), status)["code"] == code
    end

    for reply <- [
          %{emojis: [], canAdd: false},
          listed([], true, nil),
          listed([], false, %{person() | "id" => "x"}),
          listed([emoji(), emoji()]),
          listed([emoji(%{"name" => "a b"})]),
          listed([emoji(%{"id" => 1})]),
          listed([emoji(%{"creator" => "m_x"})]),
          listed([emoji(%{"user" => "m_x"})])
        ] do
      assert json_response(read(token, @path, list, reply), 503) == @unavailable
    end
  end

  test "no session, a query, another path or an older worker asks nobody", %{token: token} do
    picture = community() <> "/emojis/" <> @id

    for path <- [@path, @path <> "/" <> @id, picture] do
      assert get(request(), path).status == 401
      assert get(auth(token), path <> "?a=1").status == 400
    end

    for path <- ["/api/v10/guilds/0/emojis", @path <> "/1/2", "/api/v10/guilds/123/stickers"],
        do: assert(json_response(get(auth(token), path), 404) == @not_found)

    for path <- ["/emojis", "/emojis/", "/emojis/x", "/emojis/0", "/emojis/1/2"],
        do: assert(json_response(get(auth(token), community() <> path), 404) == %{"error" => "Not Found"})

    for {known, status} <- [{false, 404}, {:unknown, 503}], path <- [@path, picture] do
      :persistent_term.put({MemberStore, :expressions}, known)
      assert get(auth(token), path).status == status
    end

    refute_received {:"$gen_call", _, _}
  end

  # From here on the sign-in asks, which stays the same if the bearer is replaced.
  @sign_in String.duplicate("b", 64)
  @image "data:image/png;base64," <> Base.encode64("original")
  @new %{name: "retro", image: @image}

  defp start(token, method, path, body) do
    task = Task.async(fn -> dispatch(auth(token), @endpoint, method, path, body && Jason.encode!(body)) end)
    member = person("b")["intercord_id"]
    answer(%{"op" => "auth", "session" => sha(token)}, %{member: member, active: true, sign_in: @sign_in})
    task
  end

  # Until the worker has said what the member may do.
  defp asked(token, method, path, body, reply) do
    task = start(token, method, path, body)
    answer(%{"op" => "emojis", "session" => @sign_in, "guild" => "123"}, reply)
    task
  end

  defp may_add(emojis \\ []), do: listed(emojis, true, person("b"))

  defp changed(expected, reply) do
    {from, params} = command()
    assert {"gw-" <> _, params} = Map.pop!(params, "request_id")
    assert params == Map.put(expected, "session", @sign_in)
    respond(from, reply)
  end

  defp code(task, status), do: json_response(Task.await(task), status)["code"]

  defp told?(told) do
    :sys.get_state(LiveFeed)
    if told, do: assert_received({:live, %{kind: "update"}}), else: refute_received({:live, _})
  end

  test "an emoji is added with the cleaned picture only", %{token: token, config: config} do
    thumbnail_service(config)
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)

    for extra <- [%{}, %{roles: []}] do
      task = asked(token, "POST", @path, Map.merge(@new, extra), may_add())
      assert_receive {:media, ~s({"version":1,"side":128,"still":true}), "original"}, 2_000
      add = %{"op" => "emoji_add", "name" => "retro", "data" => Base.encode64(thumbnail())}
      changed(add, %{emoji: @id, changed: true, retry: false})

      assert json_response(Task.await(task), 201) ==
               Map.merge(emoji(%{"user" => person("b")}), %{
                 "roles" => [],
                 "require_colons" => true,
                 "managed" => false,
                 "available" => true
               })

      told?(true)
    end
  end

  test "without the right or a free place nobody looks at the picture", %{token: token, config: config} do
    thumbnail_service(config)
    full = for n <- 1..50, do: emoji(%{"id" => Integer.to_string(n)})

    # Also if the body is no JSON: nobody reads it.
    assert code(asked(token, "POST", @path, "x", listed([], false, person("b"))), 403) == 50013
    assert code(asked(token, "POST", @path, @new, may_add(full)), 400) == 30008
    refute_received {:media, _, _}
    refute_received {:"$gen_call", _, _}

    # Animated ones have places of their own. The last place can go meanwhile.
    [first | rest] = full
    task = asked(token, "POST", @path, @new, may_add([%{first | "animated" => true} | rest]))
    answer_add(%{ok: false, error: "conflict"})
    assert code(task, 400) == 30008
  end

  test "a rename without a right or with a large body is refused before it is read", %{token: token} do
    path = @path <> "/" <> @id
    large = %{name: "games", roles: [String.duplicate("x", 4_096)]}

    # Also if the body is no JSON: nobody reads it.
    for body <- ["x", large],
        do: assert(code(asked(token, "PATCH", path, body, listed([emoji()])), 403) == 50013)

    assert code(asked(token, "PATCH", path, large, may_add([emoji()])), 413) == 40005
    refute_received {:"$gen_call", _, _}
  end

  defp answer_add(reply) do
    {from, %{"op" => "emoji_add"}} = command()
    respond(from, reply)
  end

  test "a member has two uploads at a time, however many sign-ins they use", %{config: config} do
    thumbnail_service(config)

    held =
      for _ <- 1..2 do
        task = start(random(), "POST", @path, @new)
        {from, %{"op" => "emojis"}} = command()
        {task, from}
      end

    response = Task.await(start(random(), "POST", @path, @new))
    assert %{"message" => "You are being rate limited."} = json_response(response, 429)
    refute_received {:"$gen_call", _, _}

    for {task, from} <- held do
      respond(from, listed([]))
      assert code(task, 403) == 50013
    end
  end

  test "a bad form or too large a picture is refused before the thumbnail service", %{token: token, config: config} do
    thumbnail_service(config)
    data = fn type, bytes -> "data:#{type};base64," <> Base.encode64(bytes) end

    for bad <- [
          "{}",
          %{name: "retro"},
          %{@new | name: "a"},
          %{@new | name: "a b"},
          %{@new | image: nil},
          %{@new | image: "https://elsewhere.test/a.png"},
          %{@new | image: data.("image/gif", "GIF89a")},
          %{@new | image: data.("image/svg+xml", "<svg/>")},
          %{@new | image: data.("image/png", "")},
          # The last bits must be zero.
          %{@new | image: "data:image/png;base64,QR=="},
          %{@new | image: data.("image/png", :binary.copy("x", 262_145))},
          Map.put(@new, :roles, ["5"]),
          Map.put(@new, :reason, "x")
        ],
        do: assert(code(asked(token, "POST", @path, bad, may_add()), 400) == 50035)

    large = %{@new | image: data.("image/png", :binary.copy("x", 512 * 1024))}
    assert code(asked(token, "POST", @path, large, may_add()), 413) == 40005
    refute_received {:media, _, _}
    refute_received {:"$gen_call", _, _}

    most = %{@new | image: data.("image/png", :binary.copy("x", 262_144))}
    task = asked(token, "POST", @path, most, may_add())
    answer_add(%{emoji: @id, changed: true, retry: false})
    assert Task.await(task).status == 201
  end

  test "a picture that the service refuses is not stored", %{token: token, config: config} do
    thumbnail_service(config, "animated")
    assert code(asked(token, "POST", @path, @new, may_add()), 400) == 50035
    assert_received {:media, _, _}

    # One that cannot make pictures small enough is not asked.
    Thumbnails.put_sides(false)
    assert code(asked(token, "POST", @path, @new, may_add()), 503) == 0
    refute_received {:media, _, _}
    refute_received {:"$gen_call", _, _}
  end

  test "renaming goes from the name that is there now", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    path = @path <> "/" <> @id
    rename = &%{"op" => "emoji_rename", "emoji" => @id, "from" => &1, "name" => "games"}

    task = asked(token, "PATCH", path, %{name: "games", roles: []}, may_add([emoji()]))
    changed(rename.("retro"), %{emoji: @id, changed: true, retry: false})
    assert %{"id" => @id, "name" => "games", "roles" => []} = json_response(Task.await(task), 200)
    told?(true)

    # Somebody else was faster. The last one wins.
    task = asked(token, "PATCH", path, %{name: "games"}, may_add([emoji()]))
    changed(rename.("retro"), %{ok: false, error: "conflict"})
    answer(%{"op" => "emojis", "session" => @sign_in, "guild" => "123"}, may_add([emoji(%{"name" => "faster"})]))
    changed(rename.("faster"), %{emoji: @id, changed: false, retry: false})
    assert json_response(Task.await(task), 200)["name"] == "games"
    told?(false)

    for body <- ["{}", %{name: "a"}, %{name: "games", roles: ["5"]}, %{image: @image, name: "games"}],
        do: assert(code(asked(token, "PATCH", path, body, may_add([emoji()])), 400) == 50035)

    refute_received {:"$gen_call", _, _}
  end

  test "a removal answers 204, and only an unclear one is told like a change", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    path = @path <> "/" <> @id
    remove = %{"op" => "emoji_remove", "emoji" => @id}

    for {reply, status, code, told} <- [
          {%{emoji: @id, changed: true, retry: false}, 204, nil, true},
          {%{ok: false, error: "denied"}, 403, 50013, false},
          {%{ok: false, error: "not_found"}, 404, 10014, false},
          {%{ok: false, error: "unavailable"}, 503, 0, false},
          {%{ok: false, error: "unknown"}, 503, 0, true}
        ] do
      task = asked(token, "DELETE", path, nil, listed([emoji()]))
      changed(remove, reply)
      response = Task.await(task)
      assert response.status == status
      if code, do: assert(json_response(response, status)["code"] == code)
      told?(told)
    end

    assert code(asked(token, "DELETE", @path <> "/8", nil, listed([emoji()])), 404) == 10014
    refute_received {:"$gen_call", _, _}
  end

  test "a change needs the whole way: a session, this community and a worker that can", %{token: token} do
    for {method, path} <- [{"POST", @path}, {"PATCH", @path <> "/1"}, {"DELETE", @path <> "/1"}] do
      body = if method != "DELETE", do: Jason.encode!(@new)
      assert dispatch(request(), @endpoint, method, path, body).status == 401
      assert dispatch(auth(token), @endpoint, method, path <> "?a=1", body).status == 400
      other = start(token, method, path, body && @new)
      answer(%{"op" => "emojis", "session" => @sign_in, "guild" => "123"}, %{ok: false, error: "not_found"})
      assert code(other, 404) == 10004
      :persistent_term.put({MemberStore, :expressions}, false)
      assert dispatch(auth(token), @endpoint, method, path, body).status == 404
      :persistent_term.put({MemberStore, :expressions}, true)
    end

    for method <- ["PUT", "POST"],
        do: assert(dispatch(auth(token), @endpoint, method, @path <> "/1", "{}").status == 404)

    refute_received {:"$gen_call", _, _}
  end

  test "the metadata names emoji only if all parts can", %{config: config} do
    shown = fn capabilities ->
      task = Task.async(fn -> get(request(), community()) end)
      ping = %{origin: config.origin, communityId: id(), direct: false}
      answer(%{"op" => "ping"}, Map.merge(ping, capabilities))
      answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
      metadata = json_response(Task.await(task), 200)
      assert metadata["memberEmoji"] == metadata["memberRoleIcons"]
      metadata["memberEmoji"]
    end

    api = %{discordApi: %{version: 1, guildId: "123"}}
    both = Map.put(api, :expressions, 1)
    assert shown.(both) == %{"version" => 1, "change" => false}
    thumbnail_service(config)
    assert shown.(both) == %{"version" => 1, "change" => true}
    Thumbnails.put_sides(false)
    assert shown.(both) == %{"version" => 1, "change" => false}
    for older <- [api, %{expressions: 1}, Map.put(api, :expressions, 2)], do: assert(shown.(older) == nil)
  end

  test "a picture has a fixed type and is not kept by a cache", %{token: token} do
    path = community() <> "/emojis/" <> @id
    command = %{"op" => "emoji_get", "session" => sha(token), "emoji" => @id}
    found = %{type: "image/png", data: Base.encode64(@png)}
    response = read(token, path, command, found)
    assert {response.status, response.resp_body} == {200, @png}

    for {key, value} <- [
          {"content-type", "image/png"},
          {"cache-control", "no-store"},
          {"x-content-type-options", "nosniff"},
          {"content-security-policy", "default-src 'none'; sandbox"}
        ],
        do: assert(get_resp_header(response, key) == [value])

    # Unknown, of another community, or no number that the worker can read.
    for error <- ["not_found", "invalid"] do
      response = read(token, path, command, %{ok: false, error: error})
      assert json_response(response, 404) == %{"error" => "Not Found"}
    end

    assert json_response(read(token, path, command, %{ok: false, error: "unauthorized", because: "kicked"}), 401) ==
             %{"error" => "Unauthorized", "code" => "kicked"}

    for wrong <- [
          %{found | type: "image/jpeg"},
          %{type: "image/gif", data: Base.encode64("GIF89a")},
          %{type: "text/html", data: Base.encode64("<script>")},
          %{found | data: "!"},
          %{found | data: Base.encode64(@png <> :binary.copy("x", 262_144))},
          Map.put(found, :name, "retro")
        ],
        do: assert(read(token, path, command, wrong).status == 503)
  end
end
