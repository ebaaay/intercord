defmodule Intercord.Gateway.Member.MessagesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.MemberHistory

  @messages "/v1/channels/general/messages"

  test "a post denied by storage after successful auth cannot succeed", %{private: key} do
    alice = "m_" <> random()
    bob = "m_" <> random()
    a = join(key, alice)
    b = join(key, bob)
    session = sha(a)
    content = "Alice's pending message"
    payload = Jason.encode!(%{nonce: "pending-a", content: content})
    pending = Task.async(fn -> post(auth(a), @messages, payload) end)
    {from, command} = command()
    assert command == %{"op" => "auth", "session" => session}

    # Hold the positive auth reply until the independent revoke has completed.
    revoke = Task.async(fn -> delete(auth(a), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => session}, %{})
    assert Task.await(revoke).status == 204
    respond(from, active(alice))

    answer(
      %{
        "op" => "post",
        "session" => session,
        "channel" => "general",
        "nonce" => "pending-a",
        "content" => content
      },
      %{ok: false, error: "unauthorized"}
    )

    assert Task.await(pending) |> json_response(401) == %{"error" => "Unauthorized"}
    refute_received {:"$gen_call", _, _}

    sent = send_message(bob, b, "Bob can still send", "msg-1")
    history = Task.async(fn -> get(auth(b), @messages) end)

    answer(%{"op" => "history", "channel" => "general", "session" => sha(b)}, %{
      members: [alice, bob],
      messages: [sent]
    })

    assert Task.await(history) |> json_response(200) == [sent]
  end

  test "a refused announcement answers 403 and an allowed one is posted" do
    author = "m_" <> random()
    token = random()
    session = sha(token)
    message = member_message(1, author, %{"content" => "News"})
    body = %{"nonce" => "news-1", "content" => "News"}
    command = Map.merge(body, %{"op" => "post", "channel" => "news", "session" => session})

    for {reply, status, expected} <- [
          {%{ok: false, error: "denied"}, 403, nil},
          {%{message: message, replay: false}, 200, message}
        ] do
      sent = Task.async(fn -> post(auth(token), "/v1/channels/news/messages", Jason.encode!(body)) end)
      answer(%{"op" => "auth", "session" => session}, active(author))
      answer(command, reply)
      response = Task.await(sent) |> json_response(status)
      if expected, do: assert(response == expected)
    end
  end

  test "member message attachments are checked against the post and projected only to opted-in history" do
    author = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)
    id = "att-" <> String.duplicate("a", 64)
    meta = %{"id" => id, "filename" => "memo.txt", "contentType" => "text/plain", "size" => 5,
             "sha256" => sha("hello")}
    message = member_message(1, author, %{"content" => "", "attachments" => [meta]})
    data = %{"attachments" => [id], "content" => "", "nonce" => "message-1"}

    for {reply, expected} <- [
          {message, 200},
          {put_in(message["attachments"], [Map.put(meta, "data", "aGVsbG8=")]), 503},
          {put_in(message["attachments"], [%{meta | "id" => "att-" <> String.duplicate("b", 64)}]), 503}
        ] do
      sent = Task.async(fn -> post(auth(token), @messages, Jason.encode!(data)) end)
      answer(%{"op" => "auth", "session" => session}, active(author))
      command = Map.merge(data, %{"op" => "post", "channel" => "general", "session" => session})
      answer(command, %{message: reply, replay: false})
      response = Task.await(sent)
      assert response.status == expected
      if expected == 200, do: assert(json_response(response, 200) == message)
    end

    duplicate = Task.async(fn ->
      post(auth(token), @messages, Jason.encode!(%{data | "attachments" => [id, id]}))
    end)

    answer(%{"op" => "auth", "session" => session}, active(author))
    assert Task.await(duplicate).status == 422
    refute_received {:"$gen_call", _, _}

    upload_body = %{
      "channel" => "general", "nonce" => "upload-1", "filename" => "memo.txt",
      "contentType" => "text/plain", "data" => "aGVsbG8=", "scoped" => true
    }

    path = community() <> "/attachments"
    refused = Task.async(fn -> post(auth(token), path, Jason.encode!(%{upload_body | "scoped" => false})) end)
    answer(%{"op" => "auth", "session" => session}, active(author))
    assert Task.await(refused).status == 422
    refute_received {:"$gen_call", _, _}
    pending = Task.async(fn -> post(auth(token), path, Jason.encode!(upload_body)) end)
    answer(%{"op" => "auth", "session" => session}, active(author))
    upload_command = Map.merge(upload_body, %{"op" => "attachment_upload", "session" => sha(author)})
    upload_response = Map.merge(meta, %{
      "data" => "aGVsbG8=", "channelId" => "general",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    })
    answer(upload_command, %{attachment: upload_response, replay: false})
    assert Task.await(pending) |> json_response(200) == %{"attachment" => upload_response}

    legacy = message |> Map.delete("attachments") |> Map.put("content", "[Attachment]")

    for {suffix, expected} <- [{"?limit=50", legacy}, {"?limit=50&attachments=1", message}] do
      pending = Task.async(fn -> get(auth(token), @messages <> suffix) end)

      answer(%{"op" => "history_page", "session" => session, "channel" => "general"}, %{
        members: [author],
        authors: [author],
        messages: [message],
        nextBefore: nil
      })

      assert Task.await(pending) |> json_response(200) == %{
               "messages" => [expected],
               "authors" => [author],
               "nextCursor" => nil
             }
    end
  end

  test "member history pages are authenticated, cursor-bound and return page authors without the active roster",
       %{config: config} do
    alice = "m_" <> random()
    active_bob = "m_" <> random()
    departed = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)

    first = member_message(1, alice)
    second = member_message(2, departed)

    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)

    answer(
      %{"op" => "history_page", "session" => session, "channel" => "general"},
      %{
        members: [alice, active_bob],
        authors: [alice, departed],
        messages: [first, second],
        nextBefore: nil
      }
    )

    response = Task.await(task) |> json_response(200)

    assert response == %{
             "messages" => [first, second],
             "authors" => [alice, departed],
             "nextCursor" => nil
           }

    refute Map.has_key?(response, "members")

    cursor = MemberHistory.encode(9, config, "general")

    for query <- ["limit=50&cursor=#{cursor}", "cursor=#{cursor}&limit=50"] do
      task = Task.async(fn -> get(auth(token), @messages <> "?" <> query) end)

      answer(
        %{"op" => "history_page", "session" => session, "channel" => "general", "before" => 9},
        %{
          members: [alice],
          authors: [alice],
          messages: [member_message(7, alice)],
          nextBefore: nil
        }
      )

      assert Task.await(task) |> json_response(200) == %{
               "messages" => [member_message(7, alice)],
               "authors" => [alice],
               "nextCursor" => nil
             }
    end

    # A cursor is bound to its channel; mismatches fail before storage is called.
    other = MemberHistory.encode(9, config, "news")
    assert get(auth(token), @messages <> "?limit=50&cursor=#{other}").status == 400

    assert get(auth(token), "/v1/channels/news/messages?limit=50&cursor=#{cursor}").status ==
             400

    refute_received {:"$gen_call", _, _}

    news =
      Task.async(fn ->
        get(auth(token), "/v1/channels/news/messages?limit=50&cursor=#{other}")
      end)

    answer(
      %{"op" => "history_page", "session" => session, "channel" => "news", "before" => 9},
      %{
        members: [alice],
        authors: [alice],
        messages: [member_message(7, alice)],
        nextBefore: nil
      }
    )

    assert Task.await(news) |> json_response(200) == %{
             "messages" => [member_message(7, alice)],
             "authors" => [alice],
             "nextCursor" => nil
           }

    # A 50-row page signs its oldest selected sequence as the opaque next cursor.
    rows = Enum.map(1..50, &member_message(&1, alice))
    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)

    answer(
      %{"op" => "history_page", "session" => session, "channel" => "general"},
      %{members: [alice], authors: [alice], messages: rows, nextBefore: 1}
    )

    page = Task.await(task) |> json_response(200)
    assert length(page["messages"]) == 50
    assert MemberHistory.decode(page["nextCursor"], config, "general") == {:ok, 1}
    refute page["nextCursor"] == cursor
  end

  test "strict member history queries reject malformed, duplicate and unknown parameters before storage",
       %{config: config} do
    alice = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    cursor = MemberHistory.encode(5, config, "general")

    for query <- [
          "cursor=#{cursor}",
          "limit=51",
          "limit=050",
          "limit=50&extra=1",
          "limit=50&limit=50",
          "limit=50&cursor=",
          "limit=50&cursor=invalid",
          "limit=50&cursor=#{cursor}&cursor=#{cursor}",
          "limit=50&cursor=#{cursor}&extra=1",
          "limit=50&before=5",
          "limit=50&"
        ] do
      assert get(auth(token), @messages <> "?" <> query).status == 400, query
    end

    payload = Jason.encode!(%{nonce: "n", content: "hello"})
    assert post(auth(token), @messages <> "?limit=50", payload).status == 400
    assert delete(auth(token), @messages <> "?limit=50").status == 400
    assert get(auth(token), community() <> "/channels?limit=50").status == 400
    assert get(auth(token), @messages <> "/extra?limit=50").status == 400
    refute_received {:"$gen_call", _, _}

    # Authentication precedes query parsing, and anonymous reads never fall back.
    for query <- ["limit=50", "limit=50&cursor=bad", "limit=51"] do
      conn = get(request(), @messages <> "?" <> query)
      assert json_response(conn, 401) == %{"error" => "Unauthorized"}
    end

    refute_received {:"$gen_call", _, _}

    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)

    answer(
      %{"op" => "history_page", "session" => sha(token), "channel" => "general"},
      %{members: [alice], authors: [], messages: [], nextBefore: nil}
    )

    assert Task.await(task) |> json_response(200) == %{
             "messages" => [],
             "authors" => [],
             "nextCursor" => nil
           }
  end

  test "member history worker replies must match the exact page contract or fail closed", %{
    config: config
  } do
    alice = "m_" <> random()
    bob = "m_" <> random()
    departed = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)
    command = %{"op" => "history_page", "session" => session, "channel" => "general"}

    base = %{
      members: [alice, bob],
      authors: [alice, bob],
      messages: [member_message(1, alice), member_message(4, bob)],
      nextBefore: nil
    }

    fifty = Enum.map(1..50, &member_message(&1, alice))
    valid_fifty = %{members: [alice], authors: [alice], messages: fifty, nextBefore: 1}

    # Sequence gaps are allowed, and a full page may sign its oldest sequence.
    for response <- [base, valid_fifty] do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)
      answer(command, response)
      body = Task.await(task) |> json_response(200)
      assert body["messages"] == response.messages
      assert body["authors"] == response.authors

      if response.nextBefore do
        assert MemberHistory.decode(body["nextCursor"], config, "general") == {:ok, 1}
      else
        assert body["nextCursor"] == nil
      end
    end

    invalid = [
      Map.put(base, :extra, true),
      Map.delete(base, :members),
      Map.delete(base, :authors),
      Map.delete(base, :messages),
      Map.delete(base, :nextBefore),
      %{base | members: nil},
      %{base | members: [alice, alice]},
      %{base | members: ["guest"]},
      %{base | members: [1]},
      %{base | authors: nil},
      %{base | authors: [alice, alice]},
      %{base | authors: [alice]},
      %{base | authors: [alice, bob, departed]},
      %{base | authors: ["guest", "guest", "guest"]},
      %{
        base
        | messages: [
            member_message(1, alice, %{"editedAt" => "2026-01-02T03:04:05.000Z"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            Map.delete(member_message(1, alice), "content"),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"content" => ""}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"id" => "msg-0"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"id" => "msg-01"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"id" => "m-1"}),
            member_message(4, bob)
          ]
      },
      %{base | messages: [member_message(1, "guest"), member_message(4, bob)]},
      %{
        base
        | messages: [
            member_message(1, alice, %{"createdAt" => "2026-01-02T03:04:05Z"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"extra" => true}),
            member_message(4, bob)
          ]
      },
      %{base | messages: [member_message(4, bob), member_message(1, alice)]},
      %{base | messages: [member_message(1, alice), member_message(1, alice)]},
      %{base | nextBefore: "1"},
      %{base | nextBefore: 0},
      %{base | nextBefore: -1},
      %{base | nextBefore: 9_223_372_036_854_775_808},
      %{base | nextBefore: 1},
      %{valid_fifty | nextBefore: 2},
      %{valid_fifty | nextBefore: 51},
      %{valid_fifty | authors: [alice, bob]},
      %{valid_fifty | members: [alice, alice]}
    ]

    for response <- invalid do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)
      answer(command, response)
      assert Task.await(task).status == 503
      refute_received {:"$gen_call", _, _}
    end

    # Cursor pages must contain only rows strictly older than the requested sequence.
    cursor = MemberHistory.encode(10, config, "general")

    cursor_command = %{
      "op" => "history_page",
      "session" => session,
      "channel" => "general",
      "before" => 10
    }

    for response <- [
          %{
            members: [alice, bob],
            authors: [alice, bob],
            messages: [member_message(9, alice), member_message(10, bob)],
            nextBefore: nil
          },
          %{
            members: [alice],
            authors: [alice],
            messages: [member_message(11, alice)],
            nextBefore: nil
          }
        ] do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50&cursor=#{cursor}") end)
      answer(cursor_command, response)
      assert Task.await(task).status == 503
      refute_received {:"$gen_call", _, _}
    end

    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50&cursor=#{cursor}") end)

    answer(cursor_command, %{
      members: [alice, bob],
      authors: [alice, bob],
      messages: [member_message(1, alice), member_message(4, bob)],
      nextBefore: nil
    })

    assert Task.await(task) |> json_response(200) == %{
             "messages" => [member_message(1, alice), member_message(4, bob)],
             "authors" => [alice, bob],
             "nextCursor" => nil
           }
  end

  test "member history authorization failures fail closed without retry or fallback" do
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)
    command = %{"op" => "history_page", "session" => session, "channel" => "general"}

    for {error, status} <- [
          {"unauthorized", 401},
          {"denied", 403},
          {"invalid", 422},
          {"unavailable", 503}
        ] do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)
      answer(command, %{ok: false, error: error})
      assert Task.await(task).status == status
      refute_received {:"$gen_call", _, _}
    end
  end

  test "the recent list refuses a message whose author is not a listed member" do
    author = "m_" <> random()
    message = member_message(1, author)

    for channel <- ["general", "other"],
        {members, status} <- [{[author], 200}, {["m_" <> random()], 503}, {[], 503}] do
      task = Task.async(fn -> get(auth(random()), "/v1/channels/#{channel}/messages") end)
      {from, %{"op" => "history", "channel" => ^channel}} = command()
      respond(from, %{members: members, messages: [message]})
      assert Task.await(task).status == status
    end
  end

  test "a message carries at most four attachments, in a post and from the worker" do
    author = "m_" <> random()
    ids = for n <- 1..5, do: "att-" <> String.duplicate("#{n}", 64)

    message = fn count ->
      attachments =
        for id <- Enum.take(ids, count),
            do: %{id: id, filename: "a", contentType: "text/plain", size: 1, sha256: sha("a")}

      member_message(1, author, %{"attachments" => attachments})
    end

    send_ids = fn count ->
      body = Jason.encode!(%{nonce: "n", content: "seeded 1", attachments: Enum.take(ids, count)})
      task = Task.async(fn -> post(auth(random()), @messages, body) end)
      {from, %{"op" => "auth"}} = command()
      respond(from, active(author))
      task
    end

    task = send_ids.(4)
    {from, %{"op" => "post", "attachments" => sent}} = command()
    assert sent == Enum.take(ids, 4)
    respond(from, %{message: message.(4), replay: false})
    assert Task.await(task).status == 200

    assert Task.await(send_ids.(5)).status == 422
    refute_received {:"$gen_call", _, _}

    for {count, status} <- [{4, 200}, {5, 503}] do
      task = Task.async(fn -> get(auth(random()), @messages) end)
      {from, %{"op" => "history"}} = command()
      respond(from, %{members: [author], messages: [message.(count)]})
      assert Task.await(task).status == status
    end
  end

  test "a post needs an ID of 1 to 128 allowed characters" do
    author = "m_" <> random()

    for nonce <- ["", String.duplicate("a", 129), "a b", "a\n", 1, nil] do
      body = Jason.encode!(%{nonce: nonce, content: "Hi"})
      task = Task.async(fn -> post(auth(random()), @messages, body) end)
      {from, %{"op" => "auth"}} = command()
      respond(from, active(author))
      assert Task.await(task).status == 422, inspect(nonce)
      refute_received {:"$gen_call", _, _}
    end
  end

  test "a query string on a path that is no message route is refused" do
    for path <- ["/v1/channels", "/v1/channels/general", "/v1/channels/a.b/messages", "/v1/other"] do
      assert get(auth(random()), path <> "?limit=50").status == 400
    end

    refute_received {:"$gen_call", _, _}
  end

  defp member_message(sequence, author, overrides \\ %{}) do
    Map.merge(
      %{
        "id" => "msg-#{sequence}",
        "authorId" => author,
        "content" => "seeded #{sequence}",
        "createdAt" => "2026-01-02T03:04:05.000Z"
      },
      overrides
    )
  end
end
