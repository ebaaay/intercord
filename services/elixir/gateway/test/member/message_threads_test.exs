defmodule Intercord.Gateway.Member.MessageThreadsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberStore}

  @origin "https://intercord.test"
  @at "2026-01-02T03:04:05.000Z"
  @flag {MemberStore, :message_threads}

  setup do
    :persistent_term.put(@flag, true)
    on_exit(fn -> :persistent_term.erase(@flag) end)
    me = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-8", "channelId" => "general", "title" => "Title", "authorId" => me, "tags" => [],
      "starterId" => "fmsg-9", "pinned" => false, "locked" => false, "archived" => false,
      "visibility" => "public", "createdAt" => @at, "activityAt" => @at
    }

    starter = %{"id" => "fmsg-9", "authorId" => me, "content" => "Starter", "createdAt" => @at}
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    %{me: me, token: token, thread: thread, starter: starter, started: Map.put(thread, "sourceId", "msg-7")}
  end

  defp start(context, extra, reply, query \\ "?source=true") do
    body = Map.merge(%{"nonce" => "n", "title" => "Title", "tags" => [], "content" => "Starter"}, extra)
    task = Task.async(fn -> post(auth(context.token), community() <> "/forums/general/threads" <> query, Jason.encode!(body)) end)
    answer(%{"op" => "auth", "session" => sha(context.token)}, active(context.me))

    if reply,
      do: answer(Map.merge(body, %{"op" => "forum_post", "session" => sha(context.token), "channel" => "general"}), reply)

    response = Task.await(task)
    refute_received {:"$gen_call", _, _}
    response
  end

  defp announced do
    :sys.get_state(LiveFeed)

    receive do
      {:message, channel, kind} -> {channel, kind}
    after
      0 -> nil
    end
  end

  test "a thread from a message tells the channel, and only who asks learns its message", context do
    %{started: started, starter: starter, thread: thread} = context
    reply = %{thread: started, starter: starter, replay: false}

    for {query, told} <- [{"?source=true", started}, {"", thread}, {"?autoArchive=true&source=true", started}] do
      assert json_response(start(context, %{"source" => "msg-7"}, reply, query), 200) == %{"thread" => told, "starter" => starter}
      assert announced() == {"general", "update"}
    end

    # A thread of its own changes no message.
    assert start(context, %{}, %{reply | thread: thread}).status == 200
    assert announced() == nil

    # The answer must be about the message that was asked for.
    for {asked, answered} <- [
          {%{"source" => "msg-7"}, thread},
          {%{"source" => "msg-7"}, %{started | "sourceId" => "msg-6"}},
          {%{"source" => "msg-7"}, %{started | "sourceId" => "msg-07"}},
          {%{"source" => "msg-7"}, %{started | "visibility" => "private"}},
          {%{}, started}
        ] do
      assert start(context, asked, %{reply | thread: answered}).status == 503
      announced()
    end
  end

  test "the worker's refusals say what is wrong, and tell nobody else", context do
    for {error, status} <- [
          {"not_found", 404},
          {"conflict", 409},
          {"denied", 403},
          {"invalid", 422},
          {"too_many", 429}
        ] do
      assert start(context, %{"source" => "msg-7"}, %{ok: false, error: error}).status == status
      assert announced() == nil
    end

    # It may have been saved.
    assert start(context, %{"source" => "msg-7"}, %{ok: false, error: "unknown"}).status == 503
    assert announced() == {"general", "update"}
  end

  test "wrong requests never reach the worker", context do
    for source <- [nil, 7, "7", "msg-0", "msg-07", "fmsg-7", "msg-9223372036854775808", ["msg-7"]] do
      assert start(context, %{"source" => source}, nil).status == 422, inspect(source)
    end

    assert start(context, %{"source" => "msg-7", "visibility" => "private"}, nil).status == 422

    # An older worker refuses the whole request, or never shows the thread at its message.
    for {flag, status} <- [{false, 422}, {:unknown, 503}] do
      :persistent_term.put(@flag, flag)
      assert start(context, %{"source" => "msg-7"}, nil).status == status
    end

    for query <- ["?source=true&source=true", "?source=false", "?source=true&", "?source=true&limit=5"],
        do: assert(post(auth(context.token), community() <> "/forums/general/threads" <> query, "{}").status == 400)
  end

  test "lists, threads and changes name the message only for who asks", context do
    %{started: started, starter: starter, thread: thread, token: token} = context
    one = community() <> "/threads/thread-8"

    for {query, told} <- [{"", thread}, {"?source=true", started}] do
      task = Task.async(fn -> get(auth(token), community() <> "/forums/general/threads" <> query) end)
      answer(%{"op" => "forum_list", "session" => sha(token), "channel" => "general"},
        %{threads: [%{thread: started, starter: starter}], nextCursor: nil, replay: false})
      assert json_response(Task.await(task), 200)["threads"] == [%{"thread" => told, "starter" => starter}]

      task = Task.async(fn -> get(auth(token), one <> query) end)
      answer(%{"op" => "forum_thread", "session" => sha(token), "thread" => "thread-8"}, %{thread: started, messages: [starter]})
      assert json_response(Task.await(task), 200)["thread"] == told

      task = Task.async(fn -> patch(auth(token), one <> query, ~s({"nonce":"n","locked":false})) end)
      answer(%{"op" => "forum_update", "session" => sha(token), "thread" => "thread-8", "nonce" => "n", "locked" => false},
        %{thread: started, replay: false})
      assert json_response(Task.await(task), 200) == %{"thread" => told}
    end
  end

  test "a page shows the thread below its message, if the client asks", context do
    %{started: started, me: me, token: token} = context
    path = community() <> "/channels/general/messages"
    started = Map.put(started, "autoArchive", 1_440)
    message = &Map.merge(%{"id" => "msg-7", "authorId" => me, "content" => "text", "createdAt" => @at}, &1)

    page = fn message ->
      %{"authors" => [me], "messages" => [message], "canManage" => false, "change" => "9.ab", "updated" => [message],
        "deleted" => [], "reset" => false, "nextBefore" => nil}
    end

    ask = fn with_, reply ->
      query = if with_ == [], do: "", else: "&with=" <> Enum.join(with_, ",")
      task = Task.async(fn -> get(auth(token), path <> "?since=0" <> query) end)
      command = %{"op" => "message_page", "session" => sha(token), "channel" => "general", "since" => "0"}
      answer(if(with_ == [], do: command, else: Map.put(command, "with", with_)), reply)
      Task.await(task)
    end

    shown = page.(message.(%{"thread" => started}))
    assert json_response(ask.(["threads"], shown), 200) == shown |> Map.delete("nextBefore") |> Map.put("nextCursor", nil)
    assert ask.(["threads"], page.(message.(%{}))).status == 200
    assert ask.([], shown).status == 503

    # Nothing of a private thread, or of another message, goes through.
    for wrong <- [
          nil,
          "thread-8",
          Map.delete(started, "sourceId"),
          %{started | "sourceId" => "msg-6"},
          %{started | "visibility" => "private"},
          %{started | "visibility" => "private"} |> Map.delete("sourceId") |> Map.put("invitable", true),
          %{started | "title" => ""},
          Map.put(started, "extra", 1)
        ],
        do: assert(ask.(["threads"], page.(message.(%{"thread" => wrong}))).status == 503, inspect(wrong))

    for {flag, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put(@flag, flag)
      assert get(auth(token), path <> "?with=threads").status == status
    end

    refute_received {:"$gen_call", _, _}
  end
end
