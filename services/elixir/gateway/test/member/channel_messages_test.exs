defmodule Intercord.Gateway.Member.ChannelMessagesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberHistory}

  @origin "https://intercord.test"
  @time "2026-01-02T03:04:05.000Z"
  @later "2026-01-02T03:05:00.000Z"

  setup do
    token = random()
    %{token: token, session: sha(token), me: "m_" <> random()}
  end

  defp path(suffix \\ ""), do: community() <> "/channels/general/messages" <> suffix

  defp message(number, author, extra \\ %{}) do
    Map.merge(%{"id" => "msg-#{number}", "authorId" => author, "content" => "text", "createdAt" => @time}, extra)
  end

  defp send_json(method, token, path, body),
    do: Task.async(fn -> dispatch(auth(token), @endpoint, method, path, Jason.encode!(body)) end)

  # One write: who is signed in, the command, and the worker's answer.
  defp write(%{token: token, session: session, me: me}, method, path, body, command, reply) do
    task = send_json(method, token, path, body)
    answer(%{"op" => "auth", "session" => session}, active(me))
    answer(Map.merge(command, %{"session" => session, "channel" => "general"}), reply)
    response = Task.await(task)
    refute_received {:"$gen_call", _, _}
    response
  end

  defp listen do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    :ok
  end

  defp announced do
    :sys.get_state(LiveFeed)

    receive do
      {:message, channel, kind} -> {channel, kind}
    after
      0 -> nil
    end
  end

  test "a reply names its parent, and the answer must name it too", context do
    listen()
    body = %{"content" => "answer", "nonce" => "n", "replyTo" => "msg-3"}
    command = Map.merge(body, %{"op" => "post", "current" => true})
    good = message(5, context.me, %{"content" => "answer", "replyTo" => "msg-3"})
    response = write(context, :post, path(), body, command, %{message: good, replay: false})
    assert json_response(response, 200) == good
    assert announced() == {"general", "create"}

    # A repeated post may have been edited, and its parent deleted, since.
    now = Map.merge(good, %{"content" => "fixed", "editedAt" => @later, "parentDeleted" => true})
    response = write(context, :post, path(), body, command, %{message: now, replay: true})
    assert json_response(response, 200) == now

    for {reply, replay} <- [
          {Map.delete(good, "replyTo"), false},
          {%{good | "id" => "msg-9223372036854775808"}, false},
          {Map.put(good, "attachments", false), false},
          {%{good | "replyTo" => "msg-2"}, false},
          {%{good | "replyTo" => "msg-5"}, false},
          {%{good | "content" => "other"}, false},
          {%{good | "content" => "other"}, true},
          {%{good | "authorId" => "m_" <> random()}, false},
          {Map.put(good, "parentDeleted", false), false},
          {Map.put(good, "deletedAt", @time), false},
          {now, false},
          {good, nil}
        ] do
      assert write(context, :post, path(), body, command, %{message: reply, replay: replay}).status == 503
    end

    # A post without a parent, with a file, works on this route as well.
    file = %{"id" => "att-" <> String.duplicate("a", 64), "filename" => "a", "contentType" => "text/plain",
             "size" => 1, "sha256" => String.duplicate("b", 64)}
    body = %{"content" => "", "nonce" => "n", "attachments" => [file["id"]]}
    posted = message(6, context.me, %{"content" => "", "attachments" => [file]})
    response = write(context, :post, path(), body, Map.merge(body, %{"op" => "post", "current" => true}), %{message: posted, replay: false})
    assert json_response(response, 200) == posted
  end

  test "reply mentions and page mentions require worker support and explicit requests", context do
    key = {Intercord.Gateway.MemberStore, :message_mentions}
    :persistent_term.put(key, false)
    on_exit(fn -> :persistent_term.erase(key) end)
    assert get(auth(context.token), path("?with=mentions")).status == 404
    body = %{"content" => "text", "nonce" => "n", "replyTo" => "msg-3", "mentionAuthor" => true}
    task = send_json(:post, context.token, path(), body)
    answer(%{"op" => "auth", "session" => context.session}, active(context.me))
    assert Task.await(task).status == 404
    refute_received {:"$gen_call", _, _}
    :persistent_term.put(key, true)
    row = message(5, context.me, %{"replyTo" => "msg-3"})
    command = Map.merge(body, %{"op" => "post", "current" => true})
    assert write(context, :post, path(), body, command, %{message: row, replay: false}).status == 200

    for bad <- [Map.delete(body, "replyTo"), %{body | "mentionAuthor" => "true"}] do
      task = send_json(:post, context.token, path(), bad)
      answer(%{"op" => "auth", "session" => context.session}, active(context.me))
      assert Task.await(task).status == 422
      refute_received {:"$gen_call", _, _}
    end

    ask = fn query, fields, rows ->
      task = Task.async(fn -> get(auth(context.token), path(query)) end)
      command = %{"op" => "message_page", "session" => context.session, "channel" => "general"}
      reply = %{authors: [context.me], messages: rows, nextBefore: nil, canManage: false,
                change: "5.ab", updated: [], deleted: [], reset: false}
      answer(Map.merge(command, fields), reply)
      Task.await(task)
    end

    bare = ask.("", %{}, [row])
    assert bare.resp_body == ask.("?with=mentions", %{"with" => ["mentions"]}, [row]).resp_body
    mentions = %{"everyone" => false, "members" => ["m_" <> random()], "roles" => ["mods"]}
    named = Map.put(row, "mentions", mentions)
    assert json_response(ask.("?with=reactions,mentions", %{"with" => ["reactions", "mentions"]}, [named]), 200)["messages"] == [named]
    assert ask.("", %{}, [named]).status == 503

    for bad <- [%{mentions | "everyone" => 1}, %{mentions | "members" => ["m_bad"]},
                %{mentions | "members" => [], "roles" => []}, %{mentions | "roles" => ["mods", "mods"]},
                %{mentions | "roles" => ["everyone"]}] do
      assert ask.("?with=mentions", %{"with" => ["mentions"]}, [Map.put(row, "mentions", bad)]).status == 503
    end
  end

  test "dimensions need worker support and reach only those who ask", context do
    key = {Intercord.Gateway.MemberStore, :attachment_dimensions}
    on_exit(fn -> :persistent_term.erase(key) end)

    for {available, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put(key, available)
      assert get(auth(context.token), path("?with=dimensions")).status == status
      refute_received {:"$gen_call", _, _}
    end

    :persistent_term.put(key, true)
    assert get(auth(context.token), path("?with=dimensions,dimensions")).status == 400
    refute_received {:"$gen_call", _, _}

    file = %{"id" => "att-" <> String.duplicate("a", 64), "filename" => "a", "contentType" => "image/png",
             "size" => 1, "sha256" => String.duplicate("b", 64)}
    other = %{file | "id" => "att-" <> String.duplicate("c", 64)}
    row = &message(5, context.me, %{"content" => "", "attachments" => [&1, other]})

    ask = fn query, fields, file, place ->
      task = Task.async(fn -> get(auth(context.token), path(query)) end)
      command = %{"op" => "message_page", "session" => context.session, "channel" => "general"}
      reply = %{authors: [context.me], messages: [], nextBefore: nil, canManage: false,
                change: "5.ab", updated: [], deleted: [], reset: false}
      answer(Map.merge(command, fields), Map.put(reply, place, [row.(file)]))
      Task.await(task)
    end

    with = %{"with" => ["dimensions"]}
    page = &ask.("?with=dimensions", with, &1, :messages)
    sized = &Map.merge(file, %{"width" => &1, "height" => &2})

    for good <- [file, sized.(640, 480), sized.(16_384, 1), sized.(8_000, 5_000)] do
      assert json_response(page.(good), 200)["messages"] == [row.(good)]
    end

    since = Map.put(with, "since", "4.ab")
    changed = ask.("?since=4.ab&with=dimensions", since, sized.(640, 480), :updated)
    assert json_response(changed, 200)["updated"] == [row.(sized.(640, 480))]

    for bad <- [sized.(0, 480), sized.(640, -1), sized.(640.0, 480), sized.("640", 480), sized.(nil, nil),
                sized.(16_385, 1), sized.(8_000, 5_001), Map.put(file, "width", 640), Map.put(sized.(1, 1), "depth", 1)] do
      assert page.(bad).status == 503
    end

    # An older client would refuse the field.
    assert json_response(ask.("", %{}, file, :messages), 200)["messages"] == [row.(file)]
    assert ask.("", %{}, sized.(640, 480), :messages).status == 503
  end

  test "cards need worker support and reach only those who ask", context do
    key = {Intercord.Gateway.MemberStore, :link_previews}
    on_exit(fn -> :persistent_term.erase(key) end)

    for {available, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put(key, available)
      assert get(auth(context.token), path("?with=embeds")).status == status
      refute_received {:"$gen_call", _, _}
    end

    :persistent_term.put(key, true)
    card = %{"type" => "link", "url" => "https://one.example/a?b", "title" => "<b>", "description" => "B", "provider" => %{"name" => "C"}}
    thumbnail = %{"hash" => String.duplicate("a", 32), "width" => 128, "height" => 1}

    ask = fn query, with, embeds ->
      task = Task.async(fn -> get(auth(context.token), path(query)) end)
      command = %{"op" => "message_page", "session" => context.session, "channel" => "general"}
      row = message(5, context.me, %{"embeds" => embeds})
      answer(Map.merge(command, with), %{authors: [context.me], messages: [row], nextBefore: nil, canManage: false,
        change: "5.ab", updated: [], deleted: [], reset: false})
      Task.await(task)
    end

    page = &ask.("?with=embeds", %{"with" => ["embeds"]}, &1)

    for good <- [card, Map.take(card, ["type", "url", "title"]), Map.take(card, ["type", "url", "provider"]),
                 Map.put(card, "thumbnail", thumbnail)] do
      assert [%{"embeds" => [^good]}] = json_response(page.([good]), 200)["messages"]
    end

    # Every link that the worker names is a card here too.
    vectors = Path.expand("../../../../../packages/protocol/link-vectors.json", __DIR__)
    links = for %{"link" => link} when link != nil <- Jason.decode!(File.read!(vectors)), do: link
    assert length(links) > 10
    for link <- links, do: assert([%{"embeds" => [%{"url" => ^link}]}] = json_response(page.([%{card | "url" => link}]), 200)["messages"])

    bad = [
      %{card | "url" => "http://one.example/"},
      %{card | "url" => "javascript:alert(1)"},
      %{card | "url" => "https://name@one.example/"},
      %{card | "url" => "https://one.example:1/"},
      %{card | "url" => "https://one.example/ a"},
      %{card | "url" => "https://one.example/" <> String.duplicate("a", 2029)},
      %{card | "type" => "rich"},
      %{card | "title" => String.duplicate("a", 257)},
      %{card | "title" => "a\u202Eb"},
      %{card | "description" => 1},
      %{card | "provider" => %{"name" => "C", "url" => "https://one.example/"}},
      Map.put(card, "image", %{"url" => "https://one.example/a.png"}),
      Map.take(card, ["type", "url"]),
      Map.put(Map.take(card, ["type", "url"]), "thumbnail", thumbnail),
      Map.put(card, "thumbnail", nil),
      Map.put(card, "thumbnail", %{thumbnail | "width" => 129}),
      Map.put(card, "thumbnail", %{thumbnail | "hash" => "https://one.example/a.png"}),
      Map.put(card, "thumbnail", Map.put(thumbnail, "url", "https://one.example/a.png"))
    ]

    # A wrong card goes alone: its message stays, and so do the others with their cards.
    for embeds <- [[], [card, card], card | Enum.map(bad, &[&1])] do
      plain = message(5, context.me)
      assert json_response(page.(embeds), 200)["messages"] == [plain]
    end

    # An older client would refuse the field, so it gets the message without it.
    assert json_response(ask.("", %{}, [card]), 200)["messages"] == [message(5, context.me)]

    # Next to others, among the changes, and beside a sticker.
    sticker_key = {Intercord.Gateway.MemberStore, :message_stickers}
    on_exit(fn -> :persistent_term.erase(sticker_key) end)
    :persistent_term.put(sticker_key, true)
    stuck = %{"stickers" => [%{"id" => "5", "name" => "Cat"}]}
    good = &message(&1, context.me, Map.put(stuck, "embeds", [card]))
    wrong = &message(&1, context.me, Map.put(stuck, "embeds", [hd(bad)]))
    task = Task.async(fn -> get(auth(context.token), path("?since=1.ab&with=stickers,embeds")) end)
    command = %{"op" => "message_page", "session" => context.session, "channel" => "general", "since" => "1.ab", "with" => ["stickers", "embeds"]}
    answer(command, %{authors: [context.me], messages: [good.(5), wrong.(6)], nextBefore: nil, canManage: false,
      change: "5.ab", updated: [wrong.(3), good.(4)], deleted: [], reset: false})
    seen = json_response(Task.await(task), 200)
    assert seen["messages"] == [good.(5), message(6, context.me, stuck)]
    assert seen["updated"] == [message(3, context.me, stuck), good.(4)]
  end

  test "an edit returns the author's own message with its new text", context do
    listen()
    body = %{"content" => "new", "nonce" => "n"}
    command = Map.merge(body, %{"op" => "message_edit", "message" => "msg-5"})
    good = message(5, context.me, %{"content" => "new", "editedAt" => @later})
    response = write(context, :patch, path("/msg-5"), body, command, %{message: good, replay: false})
    assert json_response(response, 200) == good
    assert announced() == {"general", "update"}

    newer = %{good | "content" => "newest"}
    response = write(context, :patch, path("/msg-5"), body, command, %{message: newer, replay: true})
    assert json_response(response, 200) == newer
    assert announced() == {"general", "update"}

    for reply <- [
          newer,
          Map.delete(good, "editedAt"),
          %{good | "editedAt" => "2026-01-02T03:04:04.999Z"},
          %{good | "editedAt" => nil},
          %{good | "id" => "msg-6"},
          %{good | "authorId" => "m_" <> random()}
        ] do
      assert write(context, :patch, path("/msg-5"), body, command, %{message: reply, replay: false}).status == 503
    end
  end

  test "a deletion names the message and says nothing else", context do
    listen()
    command = %{"op" => "message_delete", "message" => "msg-5", "nonce" => "n"}
    deleted = &write(context, :delete, path("/msg-5"), %{"nonce" => "n"}, command, &1)

    for replay <- [false, true] do
      assert deleted.(%{id: "msg-5", replay: replay}) |> response(204) == ""
      assert announced() == {"general", "delete"}
    end

    for reply <- [%{id: "msg-6", replay: false}, %{id: "msg-5"}, %{id: "msg-5", replay: false, author: context.me}] do
      assert deleted.(reply).status == 503
      # It may have been saved.
      assert announced() == {"general", "delete"}
    end

    for {error, status} <- [
          {"unauthorized", 401},
          {"denied", 403},
          {"not_found", 404},
          {"conflict", 409},
          {"rate_limited", 429}
        ] do
      assert deleted.(%{ok: false, error: error}).status == status
      assert announced() == nil
    end

    limited = deleted.(%{ok: false, error: "rate_limited", retryAfterMs: 1500, slowmode: false})
    assert json_response(limited, 429) == %{"error" => "Too Many Requests", "retryAfterMs" => 1500, "reason" => "burst"}
    assert get_resp_header(limited, "retry-after") == ["2"]
    assert announced() == nil

    assert deleted.(%{ok: false, error: "unknown"}).status == 503
    assert announced() == {"general", "delete"}
  end

  test "malformed writes never reach the worker", %{token: token, session: session, me: me} do
    text = %{"content" => "text", "nonce" => "n"}

    for {method, path, body} <- [
          {:post, path(), Map.put(text, "replyTo", nil)},
          {:post, path(), Map.put(text, "replyTo", 3)},
          {:post, path(), Map.put(text, "replyTo", "msg-0")},
          {:post, path(), Map.put(text, "replyTo", "msg-9223372036854775808")},
          {:post, path(), Map.put(text, "reply_to", "msg-1")},
          {:post, path(), %{text | "content" => ""}},
          {:patch, path("/msg-1"), %{"content" => "text"}},
          {:patch, path("/msg-1"), Map.put(text, "replyTo", "msg-1")},
          {:patch, path("/msg-1"), %{text | "content" => " "}},
          {:patch, path("/msg-1"), %{text | "content" => String.duplicate("x", 2001)}},
          {:patch, path("/msg-1"), %{text | "content" => "a\u0000"}},
          {:delete, path("/msg-1"), %{}},
          {:delete, path("/msg-1"), %{"nonce" => ""}},
          {:delete, path("/msg-1"), %{"nonce" => "n", "reason" => "x"}}
        ] do
      task = send_json(method, token, path, body)
      answer(%{"op" => "auth", "session" => session}, active(me))
      assert Task.await(task).status == 422, inspect({method, body})
      refute_received {:"$gen_call", _, _}
    end

    # The path is wrong, so nobody is asked who is signed in.
    for {method, path, status} <- [
          {:patch, path("/msg-01"), 404},
          {:delete, path("/guest-1"), 404},
          {:delete, path("/msg-1/x"), 404},
          {:patch, path(), 404},
          {:put, path("/msg-1"), 404},
          {:post, path("/msg-1"), 404},
          {:post, community() <> "/channels/gen%20eral/messages", 404},
          {:delete, path("/msg-1?nonce=n"), 400},
          {:post, path("?since=1"), 400}
        ] do
      assert Task.await(send_json(method, token, path, text)).status == status, inspect({method, path})
      refute_received {:"$gen_call", _, _}
    end

    # Without a session, nothing is read or asked.
    for {method, path} <- [{:post, path()}, {:patch, path("/msg-1")}, {:delete, path("/msg-1")}] do
      assert dispatch(request(), @endpoint, method, path, Jason.encode!(text)).status == 401
    end

    assert get(request(), path()).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "a page brings what changed since the client last looked", %{config: config} = context do
    %{token: token, session: session, me: me} = context
    gone = "m_" <> random()
    rows = for n <- 101..150, do: message(n, me)

    reply = %{
      "authors" => Enum.sort([me, gone]),
      "messages" => rows,
      "nextBefore" => 101,
      "canManage" => false,
      "change" => "9." <> String.duplicate("0a", 12),
      "updated" => [message(7, gone, %{"replyTo" => "msg-3", "parentDeleted" => true, "editedAt" => @time})],
      "deleted" => ["msg-3", "msg-12"],
      "reset" => false
    }

    ask = fn query, extra, reply ->
      task = Task.async(fn -> get(auth(token), path(query)) end)
      answer(Map.merge(%{"op" => "message_page", "session" => session, "channel" => "general"}, extra), reply)
      Task.await(task)
    end

    cursor = &MemberHistory.encode(&1, config, "general")
    page = ask.("?since=4.ab", %{"since" => "4.ab"}, reply) |> json_response(200)
    assert page == reply |> Map.delete("nextBefore") |> Map.put("nextCursor", cursor.(101))

    plain = %{reply | "authors" => [me], "updated" => [], "deleted" => []}
    assert ask.("", %{}, plain).status == 200
    assert ask.("?cursor=" <> cursor.(151), %{"before" => 151}, plain).status == 200
    assert ask.("?since=0&cursor=" <> cursor.(151), %{"before" => 151, "since" => "0"}, reply).status == 200
    assert ask.("?since=4.ab", %{"since" => "4.ab"}, %{plain | "reset" => true}).status == 200

    for {query, extra, bad} <- [
          # Changes that nobody asked for, or that a reset makes meaningless.
          {"", %{}, reply},
          {"", %{}, %{plain | "reset" => true}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "reset" => true}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "authors" => [me]}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "deleted" => ["msg-12", "msg-3"]}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "deleted" => ["msg-7"]}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "deleted" => ["msg-101"]}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "deleted" => [3]}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "deleted" => for(n <- 1..101, do: "msg-#{n + 200}")}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "change" => "9/x"}},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "change" => 9}},
          {"?since=4.ab", %{"since" => "4.ab"}, Map.put(reply, "members", [me])},
          {"?since=4.ab", %{"since" => "4.ab"}, Map.delete(reply, "reset")},
          {"?since=4.ab", %{"since" => "4.ab"}, Map.delete(reply, "canManage")},
          {"?since=4.ab", %{"since" => "4.ab"}, %{reply | "canManage" => 1}},
          {"", %{}, %{plain | "messages" => Enum.reverse(rows)}},
          {"", %{}, %{plain | "nextBefore" => 102}},
          {"", %{}, %{plain | "nextBefore" => 101.0}},
          {"", %{}, %{plain | "messages" => tl(rows)}},
          {"?cursor=" <> cursor.(150), %{"before" => 150}, plain}
        ] do
      assert ask.(query, extra, bad).status == 503, inspect({query, Map.keys(bad)})
    end

    for query <-
          ~w(?limit=50 ?since= ?since=-1 ?since=8.AB ?since=8/a ?since=8%2Ea ?since=1&since=1 ?cursor=x ?since=1&extra=1) ++
            ["?since=" <> String.duplicate("a", 65), "?cursor=" <> MemberHistory.encode(9, config, "news")] do
      assert get(auth(token), path(query)).status == 400, query
    end

    refute_received {:"$gen_call", _, _}

    for {error, status} <- [{"unauthorized", 401}, {"denied", 403}, {"unavailable", 503}] do
      assert ask.("", %{}, %{ok: false, error: error}).status == status
    end
  end

  describe "a page around a message or after a cursor" do
    setup do
      key = {Intercord.Gateway.MemberStore, :message_window}
      :persistent_term.put(key, true)
      on_exit(fn -> :persistent_term.erase(key) end)
      %{key: key}
    end

    defp window(numbers, me, cursors) do
      Map.merge(
        %{
          "authors" => [me],
          "messages" => Enum.map(numbers, &message(&1, me)),
          "canManage" => false,
          "change" => "9.ab",
          "updated" => [],
          "deleted" => [],
          "reset" => false
        },
        cursors
      )
    end

    defp ask(context, query, fields, reply) do
      task = Task.async(fn -> get(auth(context.token), path(query)) end)
      command = %{"op" => "message_window", "session" => context.session, "channel" => "general"}
      answer(Map.merge(command, fields), reply)
      Task.await(task)
    end

    test "names the message and leads on in both directions", %{config: config, me: me} = context do
      cursor = &MemberHistory.encode(&1, config, "general")
      both = window(4..6, me, %{"nextBefore" => 4, "nextAfter" => 6})
      page = json_response(ask(context, "?around=msg-5&limit=3", %{"from" => %{"around" => "msg-5"}, "limit" => 3}, both), 200)
      shown = Map.drop(both, ["nextBefore", "nextAfter"])
      assert page == Map.merge(shown, %{"nextCursor" => cursor.(4), "newerCursor" => cursor.(6)})

      # The cursor of either side also works for the other.
      after_4 = %{"from" => %{"after" => 4}, "limit" => 50}
      newer = window(5..6, me, %{"nextAfter" => nil})
      page = json_response(ask(context, "?after=" <> page["nextCursor"], after_4, newer), 200)
      assert page["newerCursor"] == nil
      refute Map.has_key?(page, "nextCursor")
      empty = %{window([], me, %{"nextAfter" => nil}) | "authors" => []}
      assert ask(context, "?after=" <> cursor.(4), after_4, empty).status == 200

      # The extras and the changes are asked for as on any page.
      fields = %{"from" => %{"around" => "msg-5"}, "limit" => 50, "since" => "4.ab", "with" => ["reactions"]}
      changed = %{both | "deleted" => ["msg-1"]}
      assert ask(context, "?with=reactions&since=4.ab&around=msg-5", fields, changed).status == 200

      polls = {Intercord.Gateway.MemberStore, :polls}
      :persistent_term.put(polls, true)
      on_exit(fn -> :persistent_term.erase(polls) end)
      fields = %{"from" => %{"around" => "msg-5"}, "limit" => 50, "with" => ["polls"]}
      page = json_response(ask(context, "?with=polls&around=msg-5", fields, Map.put(both, "canPoll", true)), 200)
      assert page["canPoll"] == true and page["newerCursor"] == cursor.(6)
      assert ask(context, "?with=polls&around=msg-5", fields, both).status == 503

      for {error, status} <- [{"not_found", 404}, {"denied", 403}, {"unauthorized", 401}, {"unavailable", 503}] do
        fields = %{"from" => %{"around" => "msg-5"}, "limit" => 50}
        assert ask(context, "?around=msg-5", fields, %{ok: false, error: error}).status == status
      end
    end

    test "refuses an answer that is not the page asked for", %{config: config, me: me} = context do
      both = window(4..6, me, %{"nextBefore" => 4, "nextAfter" => 6})
      newer = window(5..6, me, %{"nextAfter" => 6})
      cursor = MemberHistory.encode(4, config, "general")

      for {from, limit, bad} <- [
            {%{"around" => "msg-7"}, 3, both},
            {%{"around" => "msg-5"}, 2, both},
            {%{"around" => "msg-5"}, 3, Map.delete(both, "nextAfter")},
            {%{"around" => "msg-5"}, 3, Map.delete(both, "nextBefore")},
            {%{"around" => "msg-5"}, 3, %{both | "nextAfter" => 5}},
            {%{"around" => "msg-5"}, 3, %{both | "nextAfter" => 6.0}},
            {%{"around" => "msg-5"}, 3, %{both | "nextBefore" => 5}},
            {%{"around" => "msg-5"}, 3, %{window([], me, %{"nextBefore" => nil, "nextAfter" => nil}) | "authors" => []}},
            {%{"after" => 4}, 2, Map.put(newer, "nextBefore", 5)},
            {%{"after" => 4}, 2, window(4..5, me, %{"nextAfter" => 5})},
            {%{"after" => 4}, 2, window(5..7, me, %{"nextAfter" => 7})},
            {%{"after" => 4}, 2, %{window([], me, %{"nextAfter" => 4}) | "authors" => []}}
          ] do
        place = if from["around"], do: "around=" <> from["around"], else: "after=" <> cursor
        fields = %{"from" => from, "limit" => limit}
        assert ask(context, "?#{place}&limit=#{limit}", fields, bad).status == 503, inspect({from, limit, bad})
      end

      # The same answers without the fault pass.
      assert ask(context, "?around=msg-5&limit=3", %{"from" => %{"around" => "msg-5"}, "limit" => 3}, both).status == 200
      assert ask(context, "?limit=2&after=" <> cursor, %{"from" => %{"after" => 4}, "limit" => 2}, newer).status == 200

      # The pages from before never have the new cursor.
      task = Task.async(fn -> get(auth(context.token), path()) end)
      answer(%{"op" => "message_page", "session" => context.session, "channel" => "general"}, both)
      assert Task.await(task).status == 503
    end

    test "checks the query before it asks the worker", %{token: token, config: config} = context do
      cursor = MemberHistory.encode(4, config, "general")

      for query <-
            ~w(around= around=5 around=msg-0 around=msg-05 around=msg-9223372036854775808 around=msg%2D5
               around=msg-5&around=msg-5 around=msg-5&limit=0 around=msg-5&limit=51 around=msg-5&limit=05
               around=msg-5&limit= around=msg-5&limit=5&limit=5 around=msg-5&before=msg-9 limit=5 after= after=4) ++
              ["after=msg-4", "after=#{cursor}&cursor=#{cursor}", "after=#{cursor}&around=msg-5",
               "after=#{cursor}&after=#{cursor}", "cursor=#{cursor}&around=msg-5", "cursor=#{cursor}&limit=5",
               "after=" <> MemberHistory.encode(4, config, "news")] do
        assert get(auth(token), path("?" <> query)).status == 400, query
      end

      assert get(request(), path("?around=msg-5")).status == 401

      # An older worker is not asked.
      for {state, status} <- [{false, 404}, {:unknown, 503}], query <- ["?around=msg-5", "?after=" <> cursor] do
        :persistent_term.put(context.key, state)
        assert get(auth(token), path(query)).status == status
      end

      refute_received {:"$gen_call", _, _}
    end

    test "is offered only with a worker that has it" do
      base = %{origin: @origin, communityId: id(), direct: true, messageActions: 1}

      for {ping, expected} <- [
            {base, nil},
            {Map.put(base, :messageWindow, 1), %{"version" => 1}},
            {Map.put(base, :messageWindow, 2), :invalid},
            {base |> Map.put(:messageWindow, 1) |> Map.delete(:messageActions), :invalid}
          ] do
        task = Task.async(fn -> get(request(), community()) end)
        answer(%{"op" => "ping"}, ping)

        if expected == :invalid do
          assert Task.await(task).status == 503
        else
          answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
          assert json_response(Task.await(task), 200)["memberMessageWindow"] == expected
        end
      end
    end
  end

  test "the older route tells watching clients and keeps its exact answers", context do
    %{token: token, session: session, me: me} = context
    listen()
    old = "/v1/channels/general/messages"
    body = %{"content" => "text", "nonce" => "n"}
    response = write(context, :post, old, body, Map.put(body, "op", "post"), %{message: message(1, me), replay: false})
    assert json_response(response, 200) == message(1, me)
    assert announced() == {"general", "create"}

    task = send_json(:post, token, old, Map.put(body, "replyTo", "msg-1"))
    answer(%{"op" => "auth", "session" => session}, active(me))
    assert Task.await(task).status == 422

    # Nobody is told when nothing was posted: not even asked, or refused.
    for error <- ["unavailable", "unauthorized"] do
      task = send_json(:post, token, old, body)
      answer(%{"op" => "auth", "session" => session}, %{ok: false, error: error})
      assert Task.await(task).status in [401, 503]
      assert announced() == nil
    end

    for {reply, told} <- [
          {%{ok: false, error: "rate_limited", retryAfterMs: 900, slowmode: true}, nil},
          {%{ok: false, error: "denied"}, nil},
          {%{ok: false, error: "unknown"}, {"general", "create"}},
          {%{message: message(1, "m_" <> random()), replay: false}, {"general", "create"}}
        ] do
      write(context, :post, old, body, Map.put(body, "op", "post"), reply)
      assert announced() == told, inspect(reply)
    end

    # New fields that a worker sends by mistake do not pass.
    for extra <- [%{"replyTo" => "msg-1"}, %{"editedAt" => @later}] do
      task = Task.async(fn -> get(auth(token), old <> "?limit=50") end)

      answer(%{"op" => "history_page", "session" => session, "channel" => "general"}, %{
        members: [me],
        authors: [me],
        messages: [message(2, me, extra)],
        nextBefore: nil
      })

      assert Task.await(task).status == 503
    end
  end

  test "the host offers this only with a worker that has it" do
    base = %{origin: @origin, communityId: id(), direct: true, historyPagination: 1}

    for {ping, expected} <- [
          {base, nil},
          {Map.put(base, :messageActions, 1), %{"version" => 1}},
          {Map.put(base, :messageActions, 2), :invalid},
          {Map.put(base, :messageActions, nil), :invalid}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, ping)

      if expected == :invalid do
        assert Task.await(task).status == 503
      else
        answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
        assert json_response(Task.await(task), 200)["memberMessageActions"] == expected
      end
    end
  end
end
