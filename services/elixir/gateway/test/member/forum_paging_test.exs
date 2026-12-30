defmodule Intercord.Gateway.Member.ForumPagingTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.Member.ForumCursor

  @created "2026-01-02T03:04:05.000Z"

  setup do
    author = "m_" <> random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "Long",
      "authorId" => author,
      "tags" => [],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "private",
      "createdAt" => @created,
      "activityAt" => @created
    }

    %{author: author, token: random(), thread: thread, starter: message(2, author)}
  end

  defp message(number, author),
    do: %{"id" => "fmsg-#{number}", "authorId" => author, "content" => "Text", "createdAt" => @created}

  defp path(query \\ "limit=50"), do: community() <> "/threads/thread-1?" <> query

  defp read(token, query \\ "limit=50"), do: Task.async(fn -> get(auth(token), path(query)) end)

  defp signed_in(token, member),
    do: answer(%{"op" => "auth", "session" => sha(token)}, active(member))

  defp page(context, numbers, next) do
    %{
      thread: context.thread,
      starter: context.starter,
      messages: Enum.map(numbers, &message(&1, context.author)),
      nextBefore: next
    }
  end

  defp newest_cursor(context) do
    task = read(context.token)
    signed_in(context.token, context.author)

    answer(
      %{"op" => "forum_thread_page", "session" => sha(context.token), "thread" => "thread-1"},
      page(context, 157..206, 157)
    )

    body = Task.await(task) |> json_response(200)
    assert Enum.sort(Map.keys(body)) == ["messages", "nextCursor", "starter", "thread"]
    assert body["starter"] == context.starter
    assert Enum.map(body["messages"], & &1["id"]) == Enum.map(157..206, &"fmsg-#{&1}")
    body["nextCursor"]
  end

  test "pages follow a signed cursor to the first reply", context do
    cursor = newest_cursor(context)
    assert cursor =~ ~r/\Aftc1\.[A-Za-z0-9_-]{11}\.[A-Za-z0-9_-]{43}\z/

    # A new session of the same member can go on, in either query order.
    token = random()
    task = read(token, "cursor=#{cursor}&limit=50")
    signed_in(token, context.author)

    answer(
      %{
        "op" => "forum_thread_page",
        "session" => sha(token),
        "thread" => "thread-1",
        "before" => 157
      },
      page(context, 150..156, nil)
    )

    assert %{"nextCursor" => nil, "messages" => [_ | _]} = Task.await(task) |> json_response(200)

    # A thread with only its starter.
    task = read(token)
    signed_in(token, context.author)
    {from, _} = command()
    respond(from, page(context, [], nil))
    assert %{"messages" => [], "nextCursor" => nil} = Task.await(task) |> json_response(200)
  end

  test "pages hold small numbers and numbers in the form of Discord's IDs", context do
    large = 1_585_446_912_000_000_001
    config = Application.fetch_env!(:gateway, :membership)

    for {before, numbers, next, status} <- [
          {nil, Enum.concat(4..51, [large, large + 1]), 4, 200},
          {nil, large..(large + 49), large, 200},
          {large, 3..6, nil, 200},
          {large, [6, large], nil, 503},
          {nil, Enum.concat(4..51, [large + 1, large]), 4, 503}
        ] do
      cursor = before && ForumCursor.encode(before, config, "thread-1", context.author)
      task = read(context.token, "limit=50" <> if(cursor, do: "&cursor=" <> cursor, else: ""))
      signed_in(context.token, context.author)
      command = %{"op" => "forum_thread_page", "session" => sha(context.token), "thread" => "thread-1"}
      command = if before, do: Map.put(command, "before", before), else: command
      answer(command, page(context, numbers, next))
      conn = Task.await(task)
      assert conn.status == status

      if status == 200 do
        body = json_response(conn, 200)
        assert Enum.map(body["messages"], & &1["id"]) == Enum.map(numbers, &"fmsg-#{&1}")
        expected = next && ForumCursor.encode(next, config, "thread-1", context.author)
        assert body["nextCursor"] == expected
      end
    end
  end

  test "a cursor is useless to another member, thread, community or key", context do
    cursor = newest_cursor(context)
    config = Application.fetch_env!(:gateway, :membership)
    other = "m_" <> random()
    encode = &ForumCursor.encode(157, &1, &2, &3)
    assert cursor == encode.(config, "thread-1", context.author)

    {head, last} = String.split_at(cursor, -1)
    respelled = head <> if(last == "A", do: "B", else: "A")

    for {member, token} <- [
          {other, cursor},
          {context.author, encode.(config, "thread-2", context.author)},
          {context.author, encode.(%{config | community: "other"}, "thread-1", context.author)},
          {context.author, encode.(%{config | origin: "https://b.test"}, "thread-1", context.author)},
          {context.author,
           encode.(%{config | key: :crypto.strong_rand_bytes(32)}, "thread-1", context.author)},
          {context.author, Intercord.Gateway.MemberHistory.encode(157, config, "thread-1")},
          {context.author, respelled},
          {context.author, cursor <> "A"},
          {context.author, "157"},
          {context.author, ""}
        ] do
      task = read(context.token, "limit=50&cursor=" <> token)
      signed_in(context.token, member)
      assert Task.await(task).status == 400
      refute_received {:"$gen_call", _, _}
    end
  end

  test "bad queries and missing sessions never reach the store", context do
    for query <- [
          "limit=51",
          "limit=50&limit=50",
          "cursor=",
          "before=5&limit=50",
          "limit=50&extra=1",
          "limit=50&cursor=" <> String.duplicate("a", 300)
        ] do
      assert get(auth(context.token), path(query)).status == 400
    end

    assert get(request(), path()).status == 401
    assert get(auth(context.token), community() <> "/threads/thread-0?limit=50").status == 400
    assert post(auth(context.token), path(), "{}").status == 400
    refute_received {:"$gen_call", _, _}
  end

  test "a hidden thread and an old worker answer without data", context do
    for {error, status} <- [{"not_found", 404}, {"unauthorized", 401}, {"invalid", 422}] do
      task = read(context.token)
      signed_in(context.token, context.author)
      {from, _} = command()
      respond(from, %{ok: false, error: error})
      conn = Task.await(task)
      assert conn.status == status
      refute conn.resp_body =~ "Long"
    end
  end

  test "a page that could hide or repeat replies is refused", context do
    good = page(context, 157..206, 157)

    for {before, bad} <- [
          {nil, %{good | nextBefore: 156}},
          {nil, %{good | nextBefore: "157"}},
          {nil, page(context, 158..206, 158)},
          {nil, page(context, 156..206, 156)},
          {nil, page(context, [5, 4], nil)},
          {nil, page(context, [4, 4], nil)},
          {nil, page(context, [2, 3], nil)},
          {nil, page(context, [1, 3], nil)},
          {nil, %{good | starter: message(3, context.author)}},
          {nil, %{good | thread: %{context.thread | "id" => "thread-2"}}},
          {nil, Map.delete(good, :nextBefore)},
          {nil, Map.put(good, :extra, 1)},
          {157, page(context, [156, 157], nil)}
        ] do
      config = Application.fetch_env!(:gateway, :membership)

      query =
        if before,
          do: "limit=50&cursor=" <> ForumCursor.encode(before, config, "thread-1", context.author),
          else: "limit=50"

      task = read(context.token, query)
      signed_in(context.token, context.author)
      {from, _} = command()
      respond(from, bad)
      assert Task.await(task).status == 503
    end
  end

  test "metadata names forum pages only for worker version 1" do
    for {capability, expected} <- [{:absent, :absent}, {1, true}, {2, :invalid}, {nil, :invalid}, {true, :invalid}] do
      task = Task.async(fn -> get(request(), community()) end)
      ping = %{origin: "https://intercord.test", communityId: id(), direct: true}
      ping = if capability == :absent, do: ping, else: Map.put(ping, :forumPagination, capability)
      answer(%{"op" => "ping"}, ping)

      if expected == :invalid do
        assert Task.await(task).status == 503
      else
        answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
        body = Task.await(task) |> json_response(200)
        assert Map.get(body, "forumPagination", :absent) ==
                 if(expected == true, do: %{"version" => 1}, else: :absent)
      end
    end
  end
end
