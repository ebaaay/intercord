defmodule Intercord.Gateway.Member.StickersTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberStore, Thumbnails}

  @path "/api/v10/guilds/123/stickers"
  @id "1585000000000000000"
  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 2::32, 3::32, 8, 6, 0, 0, 0>>
  @sign_in String.duplicate("b", 64)
  @fixed %{"type" => 2, "format_type" => 1, "available" => true, "guild_id" => "123"}

  setup do
    :persistent_term.put({MemberStore, :stickers}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :stickers}) end)
    token = random()
    %{token: token, list: %{"op" => "stickers", "session" => sha(token), "guild" => "123"}}
  end

  defp person(letter \\ "a") do
    member = "m_" <> String.duplicate(letter, 43)

    %{"id" => "81", "username" => member, "global_name" => nil, "avatar" => nil, "discriminator" => "0"}
    |> Map.put("intercord_id", member)
  end

  defp words(changes \\ %{}), do: Map.merge(%{"name" => "Retro cat", "tags" => "cat", "description" => nil}, changes)
  defp sticker(changes \\ %{}), do: words() |> Map.put("id", @id) |> Map.merge(changes)
  defp listed(stickers, adds \\ false, me \\ nil), do: %{stickers: stickers, canAdd: adds, me: me}
  defp may_add(stickers \\ []), do: listed(stickers, true, person("b"))

  defp read(token, path, command, reply) do
    task = Task.async(fn -> get(auth(token), path) end)
    answer(command, reply)
    Task.await(task)
  end

  # A form as browsers and libraries send it.
  defp form(parts) do
    parts = for {name, value} <- parts, do: part(~s(form-data; name="#{name}"), value)
    IO.iodata_to_binary([parts, "--edge--\r\n"])
  end

  defp part(disposition, value),
    do: ["--edge\r\nContent-Disposition: ", disposition, "\r\nContent-Type: image/png\r\n\r\n", value, "\r\n"]

  defp new(changes \\ []),
    do: [name: "Retro cat", tags: "cat", description: "", file: "original"] |> Keyword.merge(changes) |> form()

  defp start(token, method, path, body) do
    type = if method == "POST", do: "multipart/form-data; boundary=edge", else: "application/json"
    conn = token |> auth() |> put_req_header("content-type", type)
    body = if is_map(body), do: Jason.encode!(body), else: body
    task = Task.async(fn -> dispatch(conn, @endpoint, method, path, body) end)
    member = person("b")["intercord_id"]
    answer(%{"op" => "auth", "session" => sha(token)}, %{member: member, active: true, sign_in: @sign_in})
    task
  end

  # Until the worker has said what the member may do.
  defp asked(token, method, path, body, reply) do
    task = start(token, method, path, body)
    answer(%{"op" => "stickers", "session" => @sign_in, "guild" => "123"}, reply)
    task
  end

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

  test "the list and one sticker have Discord's fields", %{token: token, list: list} do
    for row <- [sticker(), sticker(%{"user" => person(), "description" => "It waves"})] do
      reply = listed([row, sticker(%{"id" => "7"})], true, person("b"))
      shown = Map.merge(row, @fixed)
      assert [^shown, %{"id" => "7"}] = json_response(read(token, @path, list, reply), 200)
      assert json_response(read(token, @path <> "/" <> @id, list, reply), 200) == shown
    end

    unknown = read(token, @path <> "/8", list, listed([sticker()]))
    assert json_response(unknown, 404) == %{"message" => "Unknown sticker", "code" => 10060}
  end

  test "a bad reply is not passed on, and an older worker is not asked", %{token: token, list: list} do
    for reply <- [
          %{stickers: [], canAdd: false},
          listed([], true, nil),
          listed([sticker(), sticker()]),
          listed([sticker(%{"name" => "a"})]),
          listed([sticker(%{"tags" => ""})]),
          listed([sticker(%{"description" => "a\nb"})]),
          listed([sticker(%{"creator" => "m_x"})])
        ],
        do: assert(read(token, @path, list, reply).status == 503)

    picture = community() <> "/stickers/" <> @id
    for path <- [@path, picture], do: assert(get(request(), path).status == 401)
    for path <- ["/stickers", "/stickers/x", "/stickers/0"], do: assert(get(auth(token), community() <> path).status == 404)

    for {known, status} <- [{false, 404}, {:unknown, 503}], path <- [@path, picture] do
      :persistent_term.put({MemberStore, :stickers}, known)
      assert get(auth(token), path).status == status
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a sticker is added with the cleaned picture only", %{token: token, config: config} do
    thumbnail_service(config)
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    named = [name: "Retro cat", tags: "cat", file: "original"]

    for {body, description} <- [{new(), nil}, {form(named), nil}, {new(description: "It waves"), "It waves"}] do
      task = asked(token, "POST", @path, body, may_add())
      assert_receive {:media, ~s({"version":1,"side":320,"still":true}), "original"}, 2_000
      words = words(%{"description" => description})
      add = %{"op" => "sticker_add", "words" => words, "data" => Base.encode64(thumbnail())}
      changed(add, %{sticker: @id, changed: true, retry: false})
      shown = words |> Map.merge(@fixed) |> Map.merge(%{"id" => @id, "user" => person("b")})
      assert json_response(Task.await(task), 201) == shown
      told?(true)
    end
  end

  test "without the right or a free place nobody looks at the picture", %{token: token, config: config} do
    thumbnail_service(config)
    full = for n <- 1..5, do: sticker(%{"id" => Integer.to_string(n)})
    # Also if the body is no form: nobody reads it.
    assert code(asked(token, "POST", @path, "x", listed([], false, person("b"))), 403) == 50013
    assert code(asked(token, "POST", @path, new(), may_add(full)), 400) == 30039
    refute_received {:media, _, _}

    # The last place can go meanwhile.
    task = asked(token, "POST", @path, new(), may_add(tl(full)))
    {from, %{"op" => "sticker_add"}} = command()
    respond(from, %{ok: false, error: "conflict"})
    assert code(task, 400) == 30039
  end

  test "a bad form or too large a picture is refused before the thumbnail service", %{token: token, config: config} do
    thumbnail_service(config)
    once = part(~s(form-data; name="name"), "Cat")

    for bad <- [
          "",
          "{}",
          form([]),
          form(name: "Cat", tags: "cat"),
          new(name: "a"),
          new(name: String.duplicate("a", 31)),
          new(name: " Cat"),
          new(name: <<0xFF, 0xFE>>),
          new(tags: ""),
          new(tags: String.duplicate("a", 201)),
          new(description: "a"),
          new(description: String.duplicate("a", 101)),
          new(file: ""),
          new(file: :binary.copy("x", 524_289)),
          new(reason: "x"),
          # Twice, without an end, and with something before the start.
          IO.iodata_to_binary([once, new()]),
          String.replace_suffix(new(), "--\r\n", ""),
          "x" <> new(),
          String.replace(new(), "form-data", "attachment")
        ],
        do: assert(code(asked(token, "POST", @path, bad, may_add()), 400) == 50035)

    assert code(asked(token, "POST", @path, new(file: :binary.copy("x", 720 * 1024)), may_add()), 413) == 40005
    refute_received {:media, _, _}
    refute_received {:"$gen_call", _, _}

    # JSON, as for an emoji, is no form.
    conn = auth(token)
    task = Task.async(fn -> post(conn, @path, Jason.encode!(%{name: "Cat"})) end)
    answer(%{"op" => "auth", "session" => sha(token)}, %{member: "m_b", active: true, sign_in: @sign_in})
    answer(%{"op" => "stickers", "session" => @sign_in, "guild" => "123"}, may_add())
    assert code(task, 400) == 50035

    # The largest one, with a line in it that only looks like an end.
    file = "\r\n--edg" <> :binary.copy("x", 524_288 - 7)
    task = asked(token, "POST", @path, new(file: file), may_add())
    assert_receive {:media, _, ^file}, 2_000
    {from, %{"op" => "sticker_add"}} = command()
    respond(from, %{sticker: @id, changed: true, retry: false})
    assert Task.await(task).status == 201
  end

  test "a picture that the service refuses is not stored", %{token: token, config: config} do
    thumbnail_service(config, "animated")
    assert code(asked(token, "POST", @path, new(), may_add()), 400) == 50035
    assert_received {:media, _, _}
    Thumbnails.put_sides(false)
    assert code(asked(token, "POST", @path, new(), may_add()), 503) == 0
    refute_received {:media, _, _}
  end

  test "a change goes from the words that are there now", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    path = @path <> "/" <> @id
    update = &%{"op" => "sticker_update", "sticker" => @id, "from" => &1, "words" => &2}

    for {body, words} <- [
          {%{name: "Dog"}, words(%{"name" => "Dog"})},
          {%{tags: "dog", description: "It barks"}, words(%{"tags" => "dog", "description" => "It barks"})},
          {%{description: ""}, words()}
        ] do
      task = asked(token, "PATCH", path, body, may_add([sticker()]))
      changed(update.(words(), words), %{sticker: @id, changed: true, retry: false})
      assert json_response(Task.await(task), 200) == words |> Map.put("id", @id) |> Map.merge(@fixed)
      told?(true)
    end

    # Somebody else was faster. Only the field that was sent changes theirs.
    task = asked(token, "PATCH", path, %{name: "Dog"}, may_add([sticker()]))
    changed(update.(words(), words(%{"name" => "Dog"})), %{ok: false, error: "conflict"})
    faster = words(%{"name" => "Cow", "tags" => "cow"})
    reply = may_add([Map.put(faster, "id", @id)])
    answer(%{"op" => "stickers", "session" => @sign_in, "guild" => "123"}, reply)
    changed(update.(faster, %{faster | "name" => "Dog"}), %{sticker: @id, changed: true, retry: false})
    assert %{"name" => "Dog", "tags" => "cow"} = json_response(Task.await(task), 200)
    told?(true)

    for body <- ["{}", %{name: "a"}, %{tags: nil}, %{file: "x"}, %{name: "Dog", id: "5"}],
        do: assert(code(asked(token, "PATCH", path, body, may_add([sticker()])), 400) == 50035)

    # Without a right the body does not matter.
    assert code(asked(token, "PATCH", path, "x", listed([sticker()])), 403) == 50013
    assert code(asked(token, "PATCH", path, %{name: String.duplicate("x", 8_192)}, may_add([sticker()])), 413) == 40005
    assert code(asked(token, "PATCH", @path <> "/8", %{name: "Dog"}, may_add([sticker()])), 404) == 10060
    refute_received {:"$gen_call", _, _}
  end

  test "a removal answers 204, and only an unclear one is told like a change", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)

    for {reply, status, code, told} <- [
          {%{sticker: @id, changed: true, retry: false}, 204, nil, true},
          {%{ok: false, error: "denied"}, 403, 50013, false},
          {%{ok: false, error: "not_found"}, 404, 10060, false},
          {%{ok: false, error: "unknown"}, 503, 0, true}
        ] do
      task = asked(token, "DELETE", @path <> "/" <> @id, nil, listed([sticker()]))
      changed(%{"op" => "sticker_remove", "sticker" => @id}, reply)
      response = Task.await(task)
      assert response.status == status
      if code, do: assert(json_response(response, status)["code"] == code)
      told?(told)
    end

    for method <- ["PUT", "POST"],
        do: assert(dispatch(auth(token), @endpoint, method, @path <> "/1", "{}").status == 404)
  end

  test "a picture has a fixed type and the sides of a sticker", %{token: token} do
    path = community() <> "/stickers/" <> @id
    command = %{"op" => "sticker_get", "session" => sha(token), "sticker" => @id}
    found = %{type: "image/png", data: Base.encode64(@png)}
    response = read(token, path, command, found)
    assert {response.status, response.resp_body} == {200, @png}

    for {key, value} <- [{"content-type", "image/png"}, {"cache-control", "no-store"}, {"x-content-type-options", "nosniff"}],
        do: assert(get_resp_header(response, key) == [value])

    assert read(token, path, command, %{ok: false, error: "not_found"}).status == 404
    assert read(token, path, command, %{ok: false, error: "unauthorized"}).status == 401
    sized = fn side -> Base.encode64(<<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", side::32, 3::32, 8, 6, 0, 0, 0>>) end
    large = Base.encode64(@png <> :binary.copy("x", 524_288))
    assert read(token, path, command, %{found | data: sized.(320)}).status == 200

    for wrong <- [%{found | type: "image/jpeg"}, %{found | data: sized.(321)}, %{found | data: large}],
        do: assert(read(token, path, command, wrong).status == 503)
  end

  test "the metadata names stickers only if all parts can", %{config: config} do
    shown = fn capabilities ->
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, Map.merge(%{origin: config.origin, communityId: id(), direct: false}, capabilities))
      answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
      json_response(Task.await(task), 200)["memberStickers"]
    end

    both = %{discordApi: %{version: 1, guildId: "123"}, stickers: 1}
    assert shown.(both) == %{"version" => 1, "change" => false}
    thumbnail_service(config)
    assert shown.(both) == %{"version" => 1, "change" => true}
    for older <- [Map.delete(both, :stickers), %{stickers: 1}, %{both | stickers: 2}], do: assert(shown.(older) == nil)
  end
end
