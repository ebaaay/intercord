defmodule Intercord.Gateway.Member.DiscordApiTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  @path "/api/v10/channels/123/messages"
  @time "2026-12-29T19:00:00.000Z"
  @max "18446744073709551615"
  @unavailable %{"message" => "Service Unavailable", "code" => 0}

  setup do
    token = random()
    key = {Intercord.Gateway.MemberStore, :discord_mentions}
    :persistent_term.put(key, true)
    stickers = {Intercord.Gateway.MemberStore, :message_stickers}
    :persistent_term.put(stickers, false)
    on_exit(fn -> for key <- [key, stickers], do: :persistent_term.erase(key) end)

    %{
      key: key,
      token: token,
      command: %{
        "op" => "discord_messages",
        "session" => sha(token),
        "channel" => "123",
        "limit" => 50,
        "mentions" => true
      }
    }
  end

  defp person(letter, id \\ "7") do
    member = "m_" <> String.duplicate(letter, 43)

    %{
      "id" => id,
      "username" => member,
      "global_name" => nil,
      "avatar" => nil,
      "discriminator" => "0",
      "intercord_id" => member
    }
  end

  defp row do
    file = "att-" <> String.duplicate("f", 64)

    %{
      "id" => "9007199254740993",
      "channel_id" => "123",
      "content" => "reply",
      "type" => 19,
      "timestamp" => @time,
      "edited_timestamp" => @time,
      "intercord_id" => "msg-2",
      "tts" => false,
      "flags" => 0,
      "pinned" => false,
      "mention_everyone" => true,
      "mentions" => [person("b")],
      "mention_roles" => ["88"],
      "embeds" => [],
      "referenced_message" => nil,
      "author" => %{person("a") | "id" => @max},
      "attachments" => [
        %{
          "id" => "54",
          "filename" => "a.txt",
          "size" => 1,
          "content_type" => "text/plain",
          "url" => "https://intercord.test#{community()}/attachments/#{file}",
          "intercord_id" => file
        }
      ],
      "message_reference" => %{
        "type" => 0,
        "guild_id" => "77",
        "channel_id" => "123",
        "message_id" => "20",
        "intercord_id" => "msg-1"
      }
    }
  end

  defp read(context, reply, query \\ "", changes \\ %{}) do
    task = Task.async(fn -> get(auth(context.token), @path <> query) end)
    answer(Map.merge(context.command, changes), reply)
    Task.await(task)
  end

  test "stickers are asked for if the worker has them, and may stand alone", context do
    :persistent_term.put({Intercord.Gateway.MemberStore, :message_stickers}, true)
    item = %{"id" => "9", "name" => "Retro cat", "format_type" => 1}
    asked = %{"stickers" => true}
    bare = Map.merge(row(), %{"content" => "", "attachments" => [], "sticker_items" => [item]})

    for message <- [bare, %{bare | "content" => "Look"}, row()],
        do: assert(context |> read(%{messages: [message]}, "", asked) |> json_response(200) == [message])

    for wrong <- [
          Map.delete(bare, "sticker_items"),
          %{bare | "sticker_items" => []},
          %{bare | "sticker_items" => [item, item]},
          %{bare | "sticker_items" => [Map.delete(item, "format_type")]},
          %{bare | "sticker_items" => [%{item | "format_type" => 2}]},
          %{bare | "sticker_items" => [%{item | "name" => "a"}]},
          %{bare | "sticker_items" => "9"}
        ],
        do: assert(read(context, %{messages: [wrong]}, "", asked).status == 503)
  end

  test "returns a JSON array with the worker's full row and recognizes either query order",
       context do
    deleted = row()
    live = deleted |> Map.delete("referenced_message") |> Map.put("pinned", true)

    plain =
      Map.drop(deleted, ["referenced_message", "message_reference"])
      |> Map.merge(%{"type" => 0, "edited_timestamp" => nil, "attachments" => [],
                   "mentions" => [], "mention_roles" => [], "mention_everyone" => false})

    for {query, command, message} <- [
          {"", %{}, deleted},
          {"?limit=1", %{"limit" => 1}, plain},
          {"?before=#{@max}", %{"before" => @max}, live},
          {"?limit=50&before=#{@max}", %{"before" => @max}, deleted},
          {"?before=#{@max}&limit=3", %{"limit" => 3, "before" => @max}, live}
        ] do
      assert context |> read(%{messages: [message]}, query, command) |> json_response(200) == [
               message
             ]
    end

    assert context |> read(%{messages: []}) |> json_response(200) == []
  end

  test "asks for mentions only a worker that offers them", context do
    bare = Map.merge(row(), %{"mentions" => [], "mention_roles" => [], "mention_everyone" => false})
    :persistent_term.put(context.key, false)
    older = %{context | command: Map.delete(context.command, "mentions")}
    assert older |> read(%{messages: [bare]}) |> json_response(200) == [bare]

    # Between two workers nobody knows, and an empty list would be wrong.
    :persistent_term.erase(context.key)
    # Another process asks, because this one stands in for the worker.
    task = Task.async(fn -> get(auth(context.token), @path) end)
    refute_receive {:"$gen_call", _, _}
    assert Task.await(task) |> json_response(503) == @unavailable
  end

  test "limits the people and roles that a message mentions", context do
    people = for n <- 1..502, do: person("b", "#{n}")
    roles = for n <- 1..502, do: "#{n}"

    for {count, status} <- [{501, 200}, {502, 503}],
        {key, named} <- [{"mentions", people}, {"mention_roles", roles}] do
      message = Map.put(row(), key, Enum.take(named, count))
      assert read(context, %{messages: [message]}).status == status, "#{count} #{key}"
    end
  end

  test "accepts complete and partial author profiles", context do
    profile = %{
      "username" => "arcade.user",
      "global_name" => "Arcade 🕹",
      "avatar" => "a_" <> String.duplicate("f", 32)
    }

    for fields <- [profile, Map.delete(profile, "username"), %{"username" => profile["username"]}] do
      message = update_in(row()["author"], &Map.merge(&1, fields))
      assert context |> read(%{messages: [message]}) |> json_response(200) == [message]
    end
  end

  test "requires a single member bearer and strictly parses the two query parameters", %{
    token: token
  } do
    for conn <- [request(), put_req_header(request(), "authorization", "Basic #{token}")] do
      assert get(conn, @path) |> json_response(401) == %{
               "message" => "401: Unauthorized",
               "code" => 0
             }
    end

    for query <- [
          "limit=0",
          "limit=51",
          "limit=01",
          "limit=+1",
          "limit=1&limit=1",
          "limit=%31",
          "before=0",
          "before=01",
          "before=18446744073709551616",
          "before=%31",
          "before=1&before=2",
          "before=1&limit=2&before=1",
          "before=",
          "limit=",
          "limit=2&",
          "after=1",
          "around=1"
        ] do
      assert get(auth(token), @path <> "?" <> query) |> json_response(400) ==
               %{"message" => "Invalid Form Body", "code" => 50035},
             query
    end

    refute_received {:"$gen_call", _, _}
  end

  test "returns Discord errors and preserves the v1 error body", context do
    for {worker, status, body} <- [
          {%{error: "unauthorized"}, 401, %{"message" => "401: Unauthorized", "code" => 0}},
          {%{error: "unauthorized", because: "kicked"}, 401,
           %{"message" => "401: Unauthorized", "code" => 0, "intercord_code" => "kicked"}},
          {%{error: "unauthorized", because: "banned"}, 401,
           %{"message" => "401: Unauthorized", "code" => 0, "intercord_code" => "banned"}},
          {%{error: "denied"}, 403, %{"message" => "Missing Access", "code" => 50001}},
          {%{error: "banned"}, 403,
           %{"message" => "Missing Access", "code" => 50001, "intercord_code" => "banned"}},
          {%{error: "not_found"}, 400, %{"message" => "Invalid Form Body", "code" => 50035}},
          {%{error: "invalid"}, 404, %{"message" => "404: Not Found", "code" => 0}},
          {%{error: "unavailable"}, 503, %{"message" => "Service Unavailable", "code" => 0}}
        ] do
      assert context |> read(Map.put(worker, :ok, false)) |> json_response(status) == body
    end

    reply =
      read(context, %{ok: false, error: "rate_limited", retryAfterMs: 1500, slowmode: false})

    assert get_resp_header(reply, "retry-after") == ["2"]

    assert json_response(reply, 429) == %{
             "message" => "You are being rate limited.",
             "retry_after" => 1.5,
             "global" => false
           }

    response = get(request(), community() <> "/channels/general/messages")
    assert response.status == 401
    assert response.resp_body == ~s({"error":"Unauthorized"})
    assert get(request(), community() <> "/discord").resp_body == ~s({"error":"Not Found"})

    task = Task.async(fn -> get(auth(context.token), "/v1/channels/general/messages") end)

    answer(
      %{"op" => "history", "session" => context.command["session"], "channel" => "general"},
      %{
        members: [],
        messages: []
      }
    )

    assert Task.await(task).resp_body == "[]"
  end

  test "refuses a malformed worker reply even when only one field is wrong", context do
    good = row()

    refuse = fn rows ->
      assert context |> read(%{messages: rows}) |> json_response(503) == @unavailable
    end

    for path <- [[], ["author"], ["mentions", Access.at(0)], ["attachments", Access.at(0)], ["message_reference"]] do
      fields = if path == [], do: good, else: get_in(good, path)

      variants =
        [Map.put(fields, "unexpected", nil)] ++
          for {key, _} <- fields,
              changed <- [Map.put(fields, key, %{}), Map.delete(fields, key)],
              key != "referenced_message" or Map.has_key?(changed, key),
              do: changed

      for changed <- variants do
        row = if path == [], do: changed, else: put_in(good, path, changed)
        refuse.([row])
      end
    end

    for bad <- [
          Map.put(good, "channel_id", "124"),
          Map.put(good, "type", 1),
          Map.put(good, "id", "01"),
          Map.put(good, "intercord_id", "msg-9223372036854775808"),
          Map.put(good, "mentions", [person("b"), person("b")]),
          Map.put(good, "mention_roles", ["88", "88"]),
          Map.put(good, "mention_roles", ["everyone"]),
          put_in(good, ["message_reference", "intercord_id"], "msg-2"),
          put_in(good, ["attachments", Access.at(0), "url"], "https://elsewhere.test/file")
        ] do
      refuse.([bad])
    end

    for {key, wrong} <- [
          {"username", "Arcade"},
          {"global_name", "\u200B\u2800"},
          {"global_name", "arcade\u202e"},
          {"global_name", String.duplicate("é", 33)},
          {"avatar", "https://example.test/avatar.png"},
          {"avatar", String.duplicate("A", 32)}
        ] do
      refuse.([put_in(good, ["author", key], wrong)])
    end

    refuse.([good, good])
    refuse.([good, %{good | "intercord_id" => "msg-3"}])

    assert context
           |> read(%{messages: [good, good]}, "?limit=1", %{"limit" => 1})
           |> json_response(503) == @unavailable

    assert context |> read(%{messages: [], extra: true}) |> json_response(503) == @unavailable
  end
end
