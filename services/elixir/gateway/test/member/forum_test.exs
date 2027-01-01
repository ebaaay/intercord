defmodule Intercord.Gateway.Member.ForumTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.LiveFeed

  @origin "https://intercord.test"

  test "forum routes forward authenticated commands and strip worker envelopes" do
    member = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    task =
      Task.async(fn ->
        post(
          auth(token),
          community() <> "/forums/help/threads",
          Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
        )
      end)

    answer(%{"op" => "auth", "session" => sha(token)}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => sha(token),
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: false}
    )

    assert Task.await(task) |> json_response(200) == %{"thread" => thread, "starter" => starter}

    list_task =
      Task.async(fn ->
        get(auth(token), community() <> "/forums/help/threads?sort=created&limit=10")
      end)

    answer(
      %{
        "op" => "forum_list",
        "session" => sha(token),
        "channel" => "help",
        "sort" => "created",
        "limit" => 10
      },
      %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(list_task) |> json_response(200) == %{
             "threads" => [%{"thread" => thread, "starter" => starter}],
             "nextCursor" => nil
           }
  end

  test "only clients that ask learn after how many minutes a thread closes" do
    member = "m_" <> random()
    token = random()
    at = "2026-01-02T03:04:05.000Z"

    thread = %{
      "id" => "thread-1",
      "channelId" => "general",
      "title" => "Title",
      "authorId" => member,
      "tags" => [],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => at,
      "activityAt" => at
    }

    starter = %{"id" => "fmsg-2", "authorId" => member, "content" => "Starter", "createdAt" => at}
    reply = %{starter | "id" => "fmsg-3"}
    threads = &(community() <> "/forums/general/threads" <> &1)
    one = &(community() <> "/threads/thread-1" <> &1)
    start = Jason.encode!(%{nonce: "n", title: "Title", tags: [], content: "Starter"})
    text = Jason.encode!(%{nonce: "n", content: "Starter"})
    both = %{"thread" => thread, "starter" => starter}
    next = %{"thread" => %{thread | "id" => "thread-7", "starterId" => "fmsg-8"}, "starter" => %{starter | "id" => "fmsg-8"}}

    for {op, auth?, ask, expected} <- [
          {"forum_post", true, &post(&1, threads.(&2), start), both},
          {"forum_list", false, &get(&1, threads.(&2)), %{"threads" => [both, next], "nextCursor" => nil}},
          {"forum_thread", false, &get(&1, one.(&2)), %{"thread" => thread, "messages" => [starter]}},
          {"forum_reply", true, &post(&1, one.("/messages" <> &2), text), %{"thread" => thread, "message" => reply}},
          {"forum_update", false, &patch(&1, one.(&2), ~s({"nonce":"n","archived":false})), %{"thread" => thread}},
          {"forum_thread_page", true, &get(&1, one.(if(&2 == "", do: "?limit=50", else: &2 <> "&limit=50"))),
           Map.merge(both, %{"messages" => [], "nextCursor" => nil})}
        ],
        {minutes, status} <- [{60, 200}, {10_080, 200}, {61, 503}, {nil, 503}, {60.0, 503}, {:none, 200}],
        query <- ["", "?autoArchive=true"] do
      task = Task.async(fn -> ask.(auth(token), query) end)
      if auth?, do: answer(%{"op" => "auth", "session" => sha(token)}, active(member))
      # A thread from before the host's upgrade has none.
      long = &if(minutes == :none, do: &1, else: Map.put(&1, "autoArchive", minutes))

      full =
        case expected do
          %{"threads" => items} -> %{expected | "threads" => Enum.map(items, &%{&1 | "thread" => long.(&1["thread"])})}
          _ -> %{expected | "thread" => long.(thread)}
        end

      reply =
        case op do
          "forum_thread" -> full
          "forum_thread_page" -> full |> Map.delete("nextCursor") |> Map.put("nextBefore", nil)
          _ -> Map.put(full, "replay", false)
        end

      assert {from, %{"op" => ^op}} = command()
      respond(from, reply)
      body = Task.await(task) |> json_response(status)
      if status == 200, do: assert(body == if(query == "", do: expected, else: full))
    end
  end

  test "a duration reaches the worker, and its answer must have the same one" do
    member = "m_" <> random()
    token = random()
    at = "2026-01-02T03:04:05.000Z"
    starter = %{"id" => "fmsg-2", "authorId" => member, "content" => "Starter", "createdAt" => at}

    thread = %{
      "id" => "thread-1", "channelId" => "general", "title" => "Title", "authorId" => member, "tags" => [],
      "starterId" => "fmsg-2", "pinned" => false, "locked" => false, "archived" => false,
      "visibility" => "public", "createdAt" => at, "activityAt" => at
    }

    threads = community() <> "/forums/general/threads?autoArchive=true"
    one = community() <> "/threads/thread-1?autoArchive=true"
    start = %{"nonce" => "n", "title" => "Title", "tags" => [], "content" => "Starter"}

    for minutes <- [60, 1_440, 4_320, 10_080], {told, status} <- [{minutes, 200}, {61, 503}, {if(minutes == 60, do: 1_440, else: 60), 503}, {nil, 503}] do
      long = if told, do: Map.put(thread, "autoArchive", told), else: thread

      task = Task.async(fn -> post(auth(token), threads, Jason.encode!(Map.put(start, "autoArchive", minutes))) end)
      answer(%{"op" => "auth", "session" => sha(token)}, active(member))
      command = Map.merge(start, %{"op" => "forum_post", "session" => sha(token), "channel" => "general", "auto_archive" => minutes})
      answer(command, %{thread: long, starter: starter, replay: false})
      assert Task.await(task).status == status

      task = Task.async(fn -> patch(auth(token), one, Jason.encode!(%{nonce: "n", locked: false, autoArchive: minutes})) end)
      command = %{"op" => "forum_update", "session" => sha(token), "thread" => "thread-1", "nonce" => "n", "locked" => false, "auto_archive" => minutes}
      answer(command, %{thread: long, replay: false})
      result = Task.await(task)
      assert result.status == status
      if status == 200, do: assert(json_response(result, 200) == %{"thread" => long})
    end

    # Before the host's upgrade, and from a worker that does not know the field.
    task = Task.async(fn -> patch(auth(token), one, ~s({"nonce":"n","autoArchive":60})) end)
    answer(%{"op" => "forum_update", "session" => sha(token), "thread" => "thread-1", "nonce" => "n", "auto_archive" => 60}, %{ok: false, error: "invalid"})
    assert Task.await(task).status == 422

    for wrong <- [nil, 0, 61, 1_441, 60.0, "60", true, [60]] do
      task = Task.async(fn -> post(auth(token), threads, Jason.encode!(Map.put(start, "autoArchive", wrong))) end)
      answer(%{"op" => "auth", "session" => sha(token)}, active(member))
      assert Task.await(task).status == 422
      assert patch(auth(token), one, Jason.encode!(%{nonce: "n", autoArchive: wrong})).status == 422
    end

    refute_received {:"$gen_call", _, _}
  end

  test "forum routes forward visibility and bind public and private responses" do
    member = "m_" <> random()
    token = random()
    session = sha(token)

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    private_thread = %{thread | "visibility" => "private"}

    for {visibility, response_thread} <- [{"public", thread}, {"private", private_thread}] do
      nonce = "post-" <> visibility

      post_task =
        Task.async(fn ->
          post(
            auth(token),
            community() <> "/forums/help/threads",
            Jason.encode!(%{
              nonce: nonce,
              title: "A bug",
              tags: ["bug"],
              content: "Details",
              visibility: visibility
            })
          )
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))

      answer(
        %{
          "op" => "forum_post",
          "session" => session,
          "channel" => "help",
          "nonce" => nonce,
          "title" => "A bug",
          "tags" => ["bug"],
          "content" => "Details",
          "visibility" => visibility
        },
        %{thread: response_thread, starter: starter, replay: false}
      )

      assert Task.await(post_task) |> json_response(200) == %{
               "thread" => response_thread,
               "starter" => starter
             }

      list_task =
        Task.async(fn ->
          get(auth(token), community() <> "/forums/help/threads?visibility=" <> visibility)
        end)

      answer(
        %{
          "op" => "forum_list",
          "session" => session,
          "channel" => "help",
          "visibility" => visibility
        },
        %{threads: [%{thread: response_thread, starter: starter}], nextCursor: nil, replay: false}
      )

      assert Task.await(list_task) |> json_response(200) == %{
               "threads" => [%{"thread" => response_thread, "starter" => starter}],
               "nextCursor" => nil
             }
    end

    # An omitted visibility still defaults to public, so a private acknowledgement is rejected.
    task =
      Task.async(fn ->
        post(
          auth(token),
          community() <> "/forums/help/threads",
          Jason.encode!(%{nonce: "post-default", title: "A bug", tags: ["bug"], content: "Details"})
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-default",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: private_thread, starter: starter, replay: false}
    )

    assert Task.await(task).status == 503

    # A private list request never accepts a public entry.
    task =
      Task.async(fn ->
        get(auth(token), community() <> "/forums/help/threads?visibility=private")
      end)

    answer(
      %{"op" => "forum_list", "session" => session, "channel" => "help", "visibility" => "private"},
      %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(task).status == 503

    for body <- [
          %{
            nonce: "bad",
            title: "A bug",
            tags: ["bug"],
            content: "Details",
            visibility: "secret"
          },
          %{
            nonce: "bad",
            title: "A bug",
            tags: ["bug"],
            content: "Details",
            visibility: nil
          },
          %{nonce: "bad", title: "A bug", tags: ["bug"], content: "Details", visibility: 1}
        ] do
      bad_task =
        Task.async(fn ->
          post(auth(token), community() <> "/forums/help/threads", Jason.encode!(body))
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))
      assert Task.await(bad_task).status == 422
      refute_received {:"$gen_call", _, _}
    end
  end

  test "forum thread not_found worker errors return 404" do
    member = "m_" <> random()
    token = random()
    session = sha(token)

    task = Task.async(fn -> get(auth(token), community() <> "/threads/thread-1") end)

    answer(
      %{"op" => "forum_thread", "session" => session, "thread" => "thread-1"},
      %{ok: false, error: "not_found"}
    )

    assert Task.await(task).status == 404

    task =
      Task.async(fn ->
        post(
          auth(token),
          community() <> "/threads/thread-1/messages",
          Jason.encode!(%{nonce: "reply-1", content: "A reply"})
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_reply",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "reply-1",
        "content" => "A reply"
      },
      %{ok: false, error: "not_found"}
    )

    assert Task.await(task).status == 404

    task =
      Task.async(fn ->
        patch(
          auth(token),
          community() <> "/threads/thread-1",
          Jason.encode!(%{nonce: "update-1", locked: true})
        )
      end)

    answer(
      %{
        "op" => "forum_update",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "update-1",
        "locked" => true
      },
      %{ok: false, error: "not_found"}
    )

    assert Task.await(task).status == 404
  end

  test "forum routes reject malformed query and worker responses before returning data" do
    token = random()

    for query <- [
          "limit=0",
          "visibility=secret",
          "visibility=",
          "visibility=public&visibility=private"
        ] do
      assert get(auth(token), community() <> "/forums/help/threads?" <> query).status == 400
    end

    refute_received { :"$gen_call", _, _ }

    task =
      Task.async(fn ->
        get(auth(token), community() <> "/forums/help/threads")
      end)

    answer(
      %{"op" => "forum_list", "session" => sha(token), "channel" => "help"},
      %{threads: [%{"unexpected" => true}], nextCursor: nil, replay: false}
    )

    assert Task.await(task).status == 503

    for body <- [
          %{nonce: "n", pinned: true, bogus: true},
          %{nonce: "n", locked: "yes"},
          %{nonce: "n"}
        ] do
      assert patch(auth(token), community() <> "/threads/thread-1", Jason.encode!(body)).status ==
               422
    end

    for path <- [
          community() <> "/threads/thread-0",
          community() <> "/threads/thread-9223372036854775808"
        ] do
      assert patch(auth(token), path, Jason.encode!(%{nonce: "n", locked: true})).status == 404
      assert get(auth(token), path).status == 404
    end

    refute_received {:"$gen_call", _, _}
  end

  test "forum list and detail responses bind channel, starter, order and canonical data" do
    member = "m_" <> random()
    other = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    reply = %{
      "id" => "fmsg-3",
      "authorId" => member,
      "content" => "A reply",
      "createdAt" => "2026-01-02T03:05:00.000Z"
    }

    list_command = %{"op" => "forum_list", "session" => sha(token), "channel" => "help"}

    bad_list = fn entries, cursor ->
      task =
        Task.async(fn -> get(auth(token), community() <> "/forums/help/threads") end)

      answer(list_command, %{threads: entries, nextCursor: cursor, replay: false})
      assert Task.await(task).status == 503
    end

    good_entry = %{thread: thread, starter: starter}
    bad_list.([%{thread: %{thread | "channelId" => "other"}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "archived" => true}, starter: starter}], nil)
    bad_list.([%{thread: thread, starter: %{starter | "id" => "fmsg-9"}}], nil)
    bad_list.([%{thread: thread, starter: %{starter | "authorId" => other}}], nil)
    bad_list.([%{thread: thread, starter: %{starter | "createdAt" => "2026-01-02T03:04:06.000Z"}}], nil)
    bad_list.([good_entry, good_entry], nil)
    bad_list.([%{thread: %{thread | "tags" => ["bug", "bug"]}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "activityAt" => "2026-01-02T03:04:04.000Z"}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "activityAt" => "2026-13-40T99:99:99.000Z"}, starter: starter}], nil)
    bad_list.([%{thread: Map.delete(thread, "visibility"), starter: starter}], nil)
    bad_list.([%{thread: %{thread | "visibility" => "secret"}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "visibility" => "private"}, starter: starter}], nil)
    bad_list.([good_entry], "not-a-cursor")
    bad_list.([good_entry], "VFC1.abcd")
    bad_list.([good_entry], "vfc1." <> String.duplicate("a", 1024))
    bad_list.([good_entry], "vfc1.0000")
    bad_list.([], "vfc1.0000")

    task = Task.async(fn -> get(auth(token), community() <> "/forums/help/threads") end)
    answer(list_command, %{threads: [good_entry], nextCursor: nil, replay: false})

    assert Task.await(task) |> json_response(200) == %{
             "threads" => [%{"thread" => thread, "starter" => starter}],
             "nextCursor" => nil
           }

    detail_command = %{"op" => "forum_thread", "session" => sha(token), "thread" => "thread-1"}

    bad_detail = fn detail ->
      task = Task.async(fn -> get(auth(token), community() <> "/threads/thread-1") end)
      answer(detail_command, detail)
      assert Task.await(task).status == 503
    end

    bad_detail.(%{thread: %{thread | "id" => "thread-2"}, messages: [starter, reply]})
    bad_detail.(%{thread: thread, messages: [reply]})
    bad_detail.(%{thread: thread, messages: [%{starter | "authorId" => other}, reply]})
    bad_detail.(%{thread: thread, messages: [%{starter | "createdAt" => "2026-01-02T03:04:06.000Z"}, reply]})
    bad_detail.(%{thread: thread, messages: [starter, %{reply | "id" => "fmsg-2"}]})
    bad_detail.(%{thread: thread, messages: [starter, %{reply | "id" => "fmsg-1"}, reply]})
    bad_detail.(%{thread: thread, messages: [starter, reply, %{reply | "id" => "fmsg-3"}]})
    bad_detail.(%{thread: %{thread | "createdAt" => "2026-13-40T99:99:99.000Z"}, messages: [starter, reply]})
    bad_detail.(%{thread: Map.delete(thread, "visibility"), messages: [starter, reply]})
    bad_detail.(%{thread: %{thread | "visibility" => "secret"}, messages: [starter, reply]})
    bad_detail.(%{thread: Map.put(thread, "extra", true), messages: [starter, reply]})

    task = Task.async(fn -> get(auth(token), community() <> "/threads/thread-1") end)
    answer(detail_command, %{thread: thread, messages: [starter, reply]})

    assert Task.await(task) |> json_response(200) == %{
             "thread" => thread,
             "messages" => [starter, reply]
           }

    private_thread = %{thread | "visibility" => "private"}

    task = Task.async(fn -> get(auth(token), community() <> "/threads/thread-1") end)
    answer(detail_command, %{thread: private_thread, messages: [starter, reply]})

    assert Task.await(task) |> json_response(200) == %{
             "thread" => private_thread,
             "messages" => [starter, reply]
           }
  end

  test "forum list pages stay within the requested limit and cursor bounds" do
    member = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    first = %{thread: thread, starter: starter}

    second = %{
      thread: %{thread | "id" => "thread-2", "starterId" => "fmsg-4"},
      starter: %{starter | "id" => "fmsg-4"}
    }

    command = %{
      "op" => "forum_list",
      "session" => sha(token),
      "channel" => "help",
      "limit" => 1
    }

    bad = fn entries, cursor ->
      task =
        Task.async(fn -> get(auth(token), community() <> "/forums/help/threads?limit=1") end)

      answer(command, %{threads: entries, nextCursor: cursor, replay: false})
      assert Task.await(task).status == 503
    end

    # A cursor-free page may not exceed the requested limit.
    bad.([first, second], nil)

    # A non-nil cursor requires a full page of `limit` entries.
    bad.([], "vfc1." <> String.duplicate("0", 46))

    # Worker cursors are vfc1 tokens with even-length lowercase hex. Current
    # cursors have a 14-byte header (46..592 payload hex characters); legacy
    # cursors omit the flags byte and start at 44.
    for cursor <- [
          "not-a-cursor",
          "VFC1." <> String.duplicate("0", 46),
          "vfc1.0000",
          "vfc1." <> String.duplicate("0", 42),
          "vfc1." <> String.duplicate("0", 45),
          "vfc1." <> String.duplicate("0", 47),
          "vfc1." <> String.duplicate("g", 46),
          "vfc1." <> String.duplicate("0", 594)
        ] do
      bad.([first], cursor)
    end

    minimum = forum_cursor("a", "thread-1")
    legacy_minimum = forum_cursor("a", "thread-1", legacy: true)
    valid = forum_cursor("help", "thread-1")
    private_archived = forum_cursor("help", "thread-1", archived: true, private: true)

    maximum =
      forum_cursor(String.duplicate("c", 128), "thread-9223372036854775807",
        tag: String.duplicate("t", 128)
      )

    assert byte_size(minimum) == 51
    assert byte_size(legacy_minimum) == 49
    assert byte_size(valid) == 57
    assert byte_size(private_archived) == 57
    assert byte_size(maximum) == 597

    for cursor <- [minimum, legacy_minimum, valid, private_archived, maximum] do
      task =
        Task.async(fn -> get(auth(token), community() <> "/forums/help/threads?limit=1") end)

      answer(command, %{threads: [first], nextCursor: cursor, replay: false})

      assert Task.await(task) |> json_response(200) == %{
               "threads" => [%{"thread" => thread, "starter" => starter}],
               "nextCursor" => cursor
             }
    end
  end

  test "forum list forwards the archived filter and binds archived state" do
    member = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    archived_thread = %{thread | "archived" => true}

    for value <- ["yes", "1", "TRUE", ""] do
      assert get(auth(token), community() <> "/forums/help/threads?archived=" <> value).status ==
               400
    end

    assert get(auth(token), community() <> "/forums/help/threads?archived=true&archived=false").status ==
             400

    refute_received {:"$gen_call", _, _}

    task =
      Task.async(fn -> get(auth(token), community() <> "/forums/help/threads?archived=true") end)

    answer(
      %{
        "op" => "forum_list",
        "session" => sha(token),
        "channel" => "help",
        "archived" => true
      },
      %{threads: [%{thread: archived_thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(task) |> json_response(200) == %{
             "threads" => [%{"thread" => archived_thread, "starter" => starter}],
             "nextCursor" => nil
           }

    # Open lists never accept archived entries; archived lists never accept open ones.
    for {path, command, reply} <- [
          {
            "/forums/help/threads",
            %{"op" => "forum_list", "session" => sha(token), "channel" => "help"},
            %{
              threads: [%{thread: archived_thread, starter: starter}],
              nextCursor: nil,
              replay: false
            }
          },
          {
            "/forums/help/threads?archived=true",
            %{
              "op" => "forum_list",
              "session" => sha(token),
              "channel" => "help",
              "archived" => true
            },
            %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
          }
        ] do
      task = Task.async(fn -> get(auth(token), community() <> path) end)
      answer(command, reply)
      assert Task.await(task).status == 503
    end

    task =
      Task.async(fn -> get(auth(token), community() <> "/forums/help/threads?archived=false") end)

    answer(
      %{
        "op" => "forum_list",
        "session" => sha(token),
        "channel" => "help",
        "archived" => false
      },
      %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(task) |> json_response(200) == %{
             "threads" => [%{"thread" => thread, "starter" => starter}],
             "nextCursor" => nil
           }
  end

  test "forum mutation acknowledgements must match the authenticated command" do
    member = "m_" <> random()
    other = "m_" <> random()
    token = random()
    session = sha(token)

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    reply = %{
      "id" => "fmsg-3",
      "authorId" => member,
      "content" => "A reply",
      "createdAt" => "2026-01-02T03:05:00.000Z"
    }

    post_body = %{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"}

    post_command = %{
      "op" => "forum_post",
      "session" => session,
      "channel" => "help",
      "nonce" => "post-1",
      "title" => "A bug",
      "tags" => ["bug"],
      "content" => "Details"
    }

    bad_post = fn response ->
      task =
        Task.async(fn ->
          post(auth(token), community() <> "/forums/help/threads", Jason.encode!(post_body))
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))
      answer(post_command, response)
      assert Task.await(task).status == 503
    end

    bad_post.(%{thread: %{thread | "channelId" => "other"}, starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "title" => "Changed"}, starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "tags" => ["question"]}, starter: starter, replay: false})
    bad_post.(%{thread: thread, starter: %{starter | "content" => "Changed"}, replay: false})
    bad_post.(%{thread: %{thread | "authorId" => other}, starter: %{starter | "authorId" => other}, replay: false})
    bad_post.(%{thread: thread, starter: %{starter | "createdAt" => "2026-01-02T03:04:06.000Z"}, replay: false})
    bad_post.(%{thread: Map.delete(thread, "visibility"), starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "visibility" => "private"}, starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "visibility" => "secret"}, starter: starter, replay: false})

    task =
      Task.async(fn ->
        post(auth(token), community() <> "/forums/help/threads", Jason.encode!(post_body))
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(post_command, %{thread: thread, starter: starter, replay: false})

    assert Task.await(task) |> json_response(200) == %{"thread" => thread, "starter" => starter}

    reply_body = %{nonce: "reply-1", content: "A reply"}

    reply_command = %{
      "op" => "forum_reply",
      "session" => session,
      "thread" => "thread-1",
      "nonce" => "reply-1",
      "content" => "A reply"
    }

    bad_reply = fn response ->
      task =
        Task.async(fn ->
          post(
            auth(token),
            community() <> "/threads/thread-1/messages",
            Jason.encode!(reply_body)
          )
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))
      answer(reply_command, response)
      assert Task.await(task).status == 503
    end

    bad_reply.(%{thread: %{thread | "id" => "thread-2"}, message: reply, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "authorId" => other}, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "content" => "Changed"}, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "id" => "fmsg-2"}, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "id" => "fmsg-1"}, replay: false})
    bad_reply.(%{thread: Map.delete(thread, "visibility"), message: reply, replay: false})

    task =
      Task.async(fn ->
        post(
          auth(token),
          community() <> "/threads/thread-1/messages",
          Jason.encode!(reply_body)
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(reply_command, %{thread: thread, message: reply, replay: false})

    assert Task.await(task) |> json_response(200) == %{"thread" => thread, "message" => reply}

    update_command = %{
      "op" => "forum_update",
      "session" => session,
      "thread" => "thread-1",
      "nonce" => "update-1",
      "locked" => true
    }

    bad_update = fn response ->
      task =
        Task.async(fn ->
          patch(
            auth(token),
            community() <> "/threads/thread-1",
            Jason.encode!(%{nonce: "update-1", locked: true})
          )
        end)

      answer(update_command, response)
      assert Task.await(task).status == 503
    end

    bad_update.(%{thread: thread, replay: false})
    bad_update.(%{thread: %{thread | "id" => "thread-2", "locked" => true}, replay: false})
    bad_update.(%{thread: %{thread | "locked" => true, "activityAt" => "2026-01-02T03:04:04.000Z"}, replay: false})
    bad_update.(%{thread: %{thread | "locked" => true}, replay: false, extra: true})
    bad_update.(%{thread: Map.delete(thread, "visibility"), replay: false})

    updated = %{thread | "locked" => true}

    task =
      Task.async(fn ->
        patch(
          auth(token),
          community() <> "/threads/thread-1",
          Jason.encode!(%{nonce: "update-1", locked: true})
        )
      end)

    answer(update_command, %{thread: updated, replay: false})
    assert Task.await(task) |> json_response(200) == %{"thread" => updated}
  end

  test "a forum write tells no other client, since not everyone may see the thread" do
    member = "m_" <> random()
    token = random()
    session = sha(token)

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    reply = %{
      "id" => "fmsg-3",
      "authorId" => member,
      "content" => "A reply",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    invalid_post = Task.async(fn ->
      post(
        auth(token),
        community() <> "/forums/help/threads",
        Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: "no"}
    )

    assert Task.await(invalid_post).status == 503

    invalid_reply = Task.async(fn ->
      post(
        auth(token),
        community() <> "/threads/thread-1/messages",
        Jason.encode!(%{nonce: "reply-1", content: "A reply"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_reply",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "reply-1",
        "content" => "A reply"
      },
      %{thread: thread, message: %{reply | "id" => "msg-3"}, replay: false}
    )

    assert Task.await(invalid_reply).status == 503

    invalid_update = Task.async(fn ->
      patch(
        auth(token),
        community() <> "/threads/thread-1",
        Jason.encode!(%{nonce: "update-1", locked: true})
      )
    end)

    answer(
      %{
        "op" => "forum_update",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "update-1",
        "locked" => true
      },
      %{thread: %{thread | "locked" => "yes"}, replay: false}
    )

    assert Task.await(invalid_update).status == 503
    refute_receive {:live, _}

    post_task = Task.async(fn ->
      post(
        auth(token),
        community() <> "/forums/help/threads",
        Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: false}
    )

    assert Task.await(post_task) |> json_response(200) == %{"thread" => thread, "starter" => starter}
    refute_receive {:live, _}

    replay_task = Task.async(fn ->
      post(
        auth(token),
        community() <> "/forums/help/threads",
        Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: true}
    )

    assert Task.await(replay_task) |> json_response(200) ==
             %{"thread" => thread, "starter" => starter}

    refute_receive {:live, _}

    reply_task = Task.async(fn ->
      post(
        auth(token),
        community() <> "/threads/thread-1/messages",
        Jason.encode!(%{nonce: "reply-1", content: "A reply"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_reply",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "reply-1",
        "content" => "A reply"
      },
      %{thread: thread, message: reply, replay: false}
    )

    assert Task.await(reply_task) |> json_response(200) ==
             %{"thread" => thread, "message" => reply}

    refute_receive {:live, _}

    updated = %{thread | "locked" => true}

    update_task = Task.async(fn ->
      patch(
        auth(token),
        community() <> "/threads/thread-1",
        Jason.encode!(%{nonce: "update-1", locked: true})
      )
    end)

    answer(
      %{
        "op" => "forum_update",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "update-1",
        "locked" => true
      },
      %{thread: updated, replay: false}
    )

    assert Task.await(update_task) |> json_response(200) == %{"thread" => updated}
    refute_receive {:live, _}
  end

  # Mirrors the worker's vfc1 cursor layout: pinned, archived/visibility flags,
  # big-endian order, channel, sort code and optional tag/thread bindings. The
  # legacy layout omits the flags byte.
  test "only the thread list takes a query string" do
    for path <- ["/threads/thread-1", "/threads", "/forums/help", "/forums/help/threads/", "/forums/a.b/threads"],
        query <- ["limit=10", "x=1"] do
      assert get(auth(random()), community() <> path <> "?" <> query).status == 400, path
    end

    # A write takes one parameter, and nothing takes it twice.
    asked = "autoArchive=true"

    for query <- [asked <> "&" <> asked, asked <> "&", "&" <> asked, asked <> "&x=1", "autoArchive=1", "autoArchive", "limit=50"],
        {method, path} <- [get: "/threads/thread-1", get: "/forums/general/threads", post: "/forums/general/threads",
                           post: "/threads/thread-1/messages", patch: "/threads/thread-1"],
        method != :get or query != "limit=50" do
      conn = auth(random()) |> dispatch(@endpoint, method, community() <> path <> "?" <> query, "{}")
      assert conn.status == 400, "#{method} #{path}?#{query}"
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a thread names each tag once, in a post and from the worker" do
    author = "m_" <> random()

    post_with = fn tags ->
      body = Jason.encode!(%{nonce: "n", title: "A bug", tags: tags, content: "Details"})
      task = Task.async(fn -> post(auth(random()), community() <> "/forums/help/threads", body) end)
      {from, %{"op" => "auth"}} = command()
      respond(from, active(author))
      task
    end

    for tags <- [["bug", "bug"], ["bug", "other", "bug"], [""]] do
      assert Task.await(post_with.(tags)).status == 422, inspect(tags)
      refute_received {:"$gen_call", _, _}
    end

    time = "2026-01-02T03:04:05.000Z"

    thread = %{
      id: "thread-1",
      channelId: "help",
      title: "A bug",
      authorId: author,
      tags: ["bug", "other"],
      starterId: "fmsg-2",
      pinned: false,
      locked: false,
      archived: false,
      visibility: "public",
      createdAt: time,
      activityAt: time
    }

    starter = %{id: "fmsg-2", authorId: author, content: "Details", createdAt: time}

    for {tags, status} <- [{["bug", "other"], 200}, {["bug", "bug"], 503}] do
      task = Task.async(fn -> get(auth(random()), community() <> "/threads/thread-1") end)
      {from, %{"op" => "forum_thread"}} = command()
      respond(from, %{thread: %{thread | tags: tags}, messages: [starter]})
      assert Task.await(task).status == status
    end
  end

  defp forum_cursor(channel, thread, options \\ []) do
    tag = Keyword.get(options, :tag, "")
    order = Keyword.get(options, :order, 1)
    archived = if Keyword.get(options, :archived, false), do: 1, else: 0
    private = if Keyword.get(options, :private, false), do: 2, else: 0
    flags = archived + private
    legacy = Keyword.get(options, :legacy, false)

    payload =
      if legacy do
        <<0::8, order::unsigned-big-64, byte_size(channel)::8, channel::binary, 0::8,
          byte_size(tag)::8, tag::binary, byte_size(thread)::8, thread::binary>>
      else
        <<0::8, flags::8, order::unsigned-big-64, byte_size(channel)::8, channel::binary, 0::8,
          byte_size(tag)::8, tag::binary, byte_size(thread)::8, thread::binary>>
      end

    "vfc1." <> Base.encode16(payload, case: :lower)
  end
end
