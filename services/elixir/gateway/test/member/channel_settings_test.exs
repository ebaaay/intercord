defmodule Intercord.Gateway.Member.ChannelSettingsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.LiveFeed

  @tag_input %{"id" => "bug", "name" => "Bug", "required" => true, "restricted" => false}
  @forum %{"guidelines" => "Be kind.", "tags" => [@tag_input]}

  defp path(rest), do: community() <> "/channel-settings" <> rest

  defp send_json(token, method, path, body),
    do: Task.async(fn -> dispatch(auth(token), @endpoint, method, path, Jason.encode!(body)) end)

  test "each change sends the exact command, and the answer comes back" do
    token = random()
    place = %{"parent" => nil, "after" => "general"}

    for {method, rest, body, command} <- [
          {"POST", "", %{"name" => "Ask", "type" => "forum", "parent" => "top", "forum" => @forum},
           %{"op" => "create_channel"}},
          {"POST", "", %{"name" => "Chat", "type" => "voice", "parent" => nil}, %{"op" => "create_channel"}},
          {"PATCH", "/help",
           %{
             "changes" => %{
               "name" => %{"from" => "Help", "to" => "Questions"},
               "topic" => %{"from" => "a\u202Eb", "to" => nil},
               "slowmode" => %{"from" => 0, "to" => 21_600},
               "guidelines" => %{"from" => "", "to" => "Search first."},
               "tags" => %{"from" => [], "to" => [@tag_input]}
             }
           }, %{"op" => "update_channel", "channel" => "help"}},
          {"PATCH", "/news", %{"changes" => %{"type" => %{"from" => "text", "to" => "announcement"}}},
           %{"op" => "update_channel", "channel" => "news"}},
          {"POST", "/help/move", %{"from" => place, "to" => %{"parent" => "top", "after" => nil}},
           %{"op" => "move_channel", "channel" => "help"}},
          {"POST", "/help/delete", %{"name" => "Help"}, %{"op" => "delete_channel", "channel" => "help"}}
        ] do
      body = Map.put(body, "request_id", "req-1")
      task = send_json(token, method, path(rest), body)
      channel = command["channel"] || "c-1"

      answer(body |> Map.merge(command) |> Map.put("session", sha(token)), %{channel: channel, retry: true})
      assert json_response(Task.await(task), 200) == %{"channel" => channel, "retry" => true}
    end
  end

  test "a bad request never reaches the worker" do
    good = %{"name" => "Ask", "type" => "text", "parent" => nil, "request_id" => "r"}
    change = fn field, from, to -> %{"changes" => %{field => %{"from" => from, "to" => to}}, "request_id" => "r"} end
    place = %{"parent" => nil, "after" => nil}
    move = %{"from" => place, "to" => %{place | "after" => "general"}, "request_id" => "r"}

    creations =
      [
        Map.delete(good, "parent"),
        Map.put(good, "topic", "x"),
        Map.put(good, "forum", @forum),
        %{good | "type" => "forum"},
        Map.merge(good, %{"type" => "forum", "forum" => %{@forum | "tags" => []}}),
        Map.merge(good, %{"type" => "forum", "forum" => %{@forum | "guidelines" => " "}}),
        %{good | "type" => "thread"},
        %{good | "type" => "category", "parent" => "top"},
        %{good | "parent" => "a b"},
        %{good | "request_id" => ""}
      ] ++ for name <- ["", " a", "a\nb", "\u3164", String.duplicate("😀", 51), nil], do: %{good | "name" => name}

    changes =
      [
        %{"changes" => %{}, "request_id" => "r"},
        %{"changes" => %{"name" => %{"to" => "a"}}, "request_id" => "r"},
        change.("position", 1, 2),
        change.("name", nil, "a"),
        change.("name", "a", "b "),
        change.("type", "text", "voice"),
        change.("type", "forum", "text"),
        change.("topic", nil, ""),
        change.("topic", nil, String.duplicate("a", 1025)),
        change.("slowmode", 0, 21_601),
        change.("slowmode", 0, 1.5),
        change.("guidelines", "a", ""),
        change.("tags", [], []),
        change.("tags", [], [@tag_input, @tag_input])
      ]

    moves = [
      Map.delete(move, "from"),
      %{move | "to" => %{"parent" => nil}},
      %{move | "to" => %{place | "after" => "help"}},
      %{move | "to" => %{place | "parent" => 1}}
    ]

    for {method, rest, bodies} <- [
          {"POST", "", creations},
          {"PATCH", "/help", changes},
          {"POST", "/help/move", moves},
          {"POST", "/help/delete", [%{"request_id" => "r"}, %{"name" => 1, "request_id" => "r"}]},
          {"POST", "/general/delete", [%{"name" => "general", "request_id" => "r"}]}
        ],
        body <- bodies do
      assert Task.await(send_json(random(), method, path(rest), body)).status == 422, "#{method} #{rest} #{inspect(body)}"
    end

    assert Task.await(send_json(random(), "PATCH", path("/a%20b"), change.("name", "a", "b"))).status == 404
    assert get(auth(random()), path("/a%20b")).status == 404
    assert get(request(), path("/help")).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "the editor gets one channel exactly as it is stored" do
    settings = %{
      "id" => "help",
      "name" => " Help",
      "type" => "forum",
      "parent" => "top",
      "topic" => nil,
      "slowmode" => 5,
      "forum" => @forum,
      "synced" => true
    }

    ask = fn reply ->
      token = random()
      task = Task.async(fn -> get(auth(token), path("/help")) end)
      answer(%{"op" => "channel_settings", "session" => sha(token), "channel" => "help"}, reply)
      Task.await(task)
    end

    assert json_response(ask.(settings), 200) == settings
    assert json_response(ask.(%{settings | "type" => "text", "forum" => nil}), 200)["type"] == "text"

    for bad <- [
          %{settings | "id" => "other"},
          %{settings | "forum" => nil},
          %{settings | "type" => "text"},
          %{settings | "slowmode" => nil},
          Map.put(settings, "overwrites", []),
          Map.delete(settings, "synced")
        ],
        do: assert(ask.(bad).status == 503, inspect(bad))

    for {error, status} <- [{"denied", 403}, {"not_found", 404}, {"unauthorized", 401}],
        do: assert(ask.(%{ok: false, error: error}).status == status)
  end

  test "members reload after a change and after a lost answer, but not after a repeated request" do
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for {reply, status, told} <- [
          {%{channel: "help", retry: false}, 200, true},
          {%{channel: "help", retry: true}, 200, false},
          {%{ok: false, error: "unknown"}, 503, true},
          {%{channel: "other", retry: false}, 503, true},
          {%{ok: false, error: "conflict"}, 409, false},
          {%{ok: false, error: "not_found"}, 404, false},
          {%{ok: false, error: "rate_limited", retryAfterMs: 5, slowmode: false}, 429, false}
        ] do
      body = %{"changes" => %{"slowmode" => %{"from" => 0, "to" => 5}}, "request_id" => "r"}
      task = send_json(random(), "PATCH", path("/help"), body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == status
      :sys.get_state(LiveFeed)

      heard =
        receive do
          {:live, %{kind: "update"}} -> true
        after
          0 -> false
        end

      assert heard == told, inspect(reply)
    end
  end

  test "an answer about another channel is not a success" do
    for reply <- [%{channel: "other", retry: false}, %{channel: "help"}, %{channel: "help", retry: 1}] do
      task = send_json(random(), "POST", path("/help/delete"), %{"name" => "Help", "request_id" => "r"})
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == 503
    end
  end
end
