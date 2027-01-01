defmodule Intercord.Gateway.Member.EmojiTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.MemberStore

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
