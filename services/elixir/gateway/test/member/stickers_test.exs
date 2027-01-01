defmodule Intercord.Gateway.Member.StickersTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.MemberStore

  @path "/api/v10/guilds/123/stickers"
  @id "1585000000000000000"
  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 2::32, 3::32, 8, 6, 0, 0, 0>>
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

  defp read(token, path, command, reply) do
    task = Task.async(fn -> get(auth(token), path) end)
    answer(command, reply)
    Task.await(task)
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
    for older <- [Map.delete(both, :stickers), %{stickers: 1}, %{both | stickers: 2}], do: assert(shown.(older) == nil)
  end
end
