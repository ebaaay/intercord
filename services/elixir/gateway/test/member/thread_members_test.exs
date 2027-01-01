defmodule Intercord.Gateway.Member.ThreadMembersTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.MemberStore
  alias Intercord.Gateway.Member.ThreadMembers

  @origin "https://intercord.test"
  @time "2026-01-02T03:04:05.000Z"
  @alphabet "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

  setup do
    :persistent_term.put({MemberStore, :private_threads}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :private_threads}) end)
    token = random()
    %{token: token, session: sha(token), me: "m_" <> random(), them: "m_" <> random()}
  end

  defp ask(ctx, method, path, body, replies) do
    body = body && Jason.encode!(body)
    task = Task.async(fn -> dispatch(auth(ctx.token), @endpoint, method, community() <> path, body) end)
    for {command, reply} <- replies, do: answer(Map.put_new(command, "session", ctx.session), reply)
    result = Task.await(task)
    refute_received {:"$gen_call", _, _}
    result
  end

  defp thread(author, more \\ %{}) do
    Map.merge(
      %{
        "id" => "thread-1",
        "channelId" => "general",
        "title" => "Secret",
        "authorId" => author,
        "tags" => [],
        "starterId" => "fmsg-2",
        "pinned" => false,
        "locked" => false,
        "archived" => false,
        "visibility" => "private",
        "invitable" => true,
        "createdAt" => @time,
        "activityAt" => @time
      },
      more
    )
  end

  defp message(author, id \\ "fmsg-2"),
    do: %{"id" => id, "authorId" => author, "content" => "Psst", "createdAt" => @time}

  defp list(add, remove, ids),
    do: %{"members" => Enum.map(ids, &%{"id" => &1, "addedAt" => @time}), "canAdd" => add, "canRemove" => remove}

  test "a private thread in a text channel starts, is listed, read, answered and changed", ctx do
    me = ctx.me
    auth = {%{"op" => "auth"}, active(me)}
    start = %{"nonce" => "n", "title" => "Secret", "tags" => [], "content" => "Psst", "visibility" => "private"}
    command = Map.merge(start, %{"op" => "forum_post", "channel" => "general"})
    path = "/forums/general/threads"

    for {more, invitable} <- [{%{}, true}, {%{"invitable" => false}, false}] do
      made = %{"thread" => thread(me, %{"invitable" => invitable}), "starter" => message(me)}
      replies = [auth, {Map.merge(command, more), Map.put(made, "replay", false)}]
      assert ask(ctx, :post, path, Map.merge(start, more), replies) |> json_response(200) == made
    end

    # The worker may not answer for another kind of thread.
    for {more, odd} <- [
          {%{"invitable" => false}, %{}},
          {%{}, %{"invitable" => 1}},
          {%{}, %{"visibility" => "public"}}
        ] do
      reply = %{"thread" => thread(me, odd), "starter" => message(me), "replay" => false}
      assert ask(ctx, :post, path, Map.merge(start, more), [auth, {Map.merge(command, more), reply}]).status == 503
    end

    for bad <- [%{"invitable" => 1}, %{"invitable" => nil}, %{"invitable" => true, "visibility" => "public"}],
        do: assert(ask(ctx, :post, path, Map.merge(start, bad), [auth]).status == 422)

    page = %{"threads" => [%{"thread" => thread(me), "starter" => message(me)}], "nextCursor" => nil}
    listed = %{"op" => "forum_list", "channel" => "general", "visibility" => "private"}
    replies = [{listed, Map.put(page, "replay", false)}]
    assert ask(ctx, :get, path <> "?visibility=private", nil, replies) |> json_response(200) == page

    read = %{"thread" => thread(me), "messages" => [message(me)]}
    replies = [{%{"op" => "forum_thread", "thread" => "thread-1"}, read}]
    assert ask(ctx, :get, "/threads/thread-1", nil, replies) |> json_response(200) == read

    said = %{"thread" => thread(me), "message" => message(me, "fmsg-3")}
    reply = %{"op" => "forum_reply", "thread" => "thread-1", "nonce" => "r", "content" => "Psst"}
    replies = [auth, {reply, Map.put(said, "replay", false)}]
    body = %{nonce: "r", content: "Psst"}
    assert ask(ctx, :post, "/threads/thread-1/messages", body, replies) |> json_response(200) == said

    for change <- [%{"invitable" => false}, %{"locked" => true, "archived" => true}] do
      command = Map.merge(change, %{"op" => "forum_update", "thread" => "thread-1", "nonce" => "u"})
      body = Map.put(change, "nonce", "u")
      after_it = %{"thread" => thread(me, change)}
      replies = [{command, Map.put(after_it, "replay", false)}]
      assert ask(ctx, :patch, "/threads/thread-1", body, replies) |> json_response(200) == after_it
      replies = [{command, %{"thread" => thread(me), "replay" => false}}]
      assert ask(ctx, :patch, "/threads/thread-1", body, replies).status == 503
    end
  end

  test "whoever may change the members gets a sealed membership and invites with it", ctx do
    %{me: me, them: them, config: config} = ctx
    url = "/threads/thread-1/members"
    who = {%{"op" => "thread_members", "thread" => "thread-1"}, list(true, false, [me])}
    assert ask(ctx, :get, url, nil, [who]) |> json_response(200) == list(true, false, [me])

    index = @alphabet |> :binary.match(binary_part(them, 2, 1)) |> elem(0)
    digests = String.duplicate("A", 32) <> digest(index, "b")
    bucket = %{"index" => index, "members" => [%{"id" => them, "roleIds" => [], "generation" => 7}]}
    whole = %{"version" => 1, "digests" => digests, "buckets" => [bucket]}
    asked = %{"op" => "directory", "generations" => true}
    answers = for _ <- 1..2, do: ask(ctx, :get, "#{url}/#{them}", nil, [who, {asked, whole}]) |> json_response(200)
    assert [%{"id" => ^them, "membership" => first}, %{"membership" => second}] = answers
    assert first != second
    assert Enum.all?(answers, &(map_size(&1) == 2))

    # A large directory leaves this group out at first.
    other = rem(index + 1, 64)
    part = %{"index" => other, "members" => [%{"id" => "m_" <> letter(other) <> String.duplicate("A", 42), "roleIds" => []}]}
    both = String.duplicate("A", 32) <> digest(index, "b", other)
    alone = String.duplicate("A", 32) <> digest(other, "b")
    replies = [
      who,
      {asked, %{"version" => 1, "digests" => both, "buckets" => [part]}},
      {Map.put(asked, "known", alone), %{"version" => 1, "digests" => both, "buckets" => [bucket]}}
    ]
    assert %{"membership" => _} = ask(ctx, :get, "#{url}/#{them}", nil, replies) |> json_response(200)

    gone = %{"version" => 1, "digests" => digest_of(other), "buckets" => [part]}
    assert ask(ctx, :get, "#{url}/#{them}", nil, [who, {asked, gone}]).status == 404
    # Without the right to change anybody, the directory is not even asked.
    who = put_elem(who, 1, list(false, false, [me]))
    assert ask(ctx, :get, "#{url}/#{them}", nil, [who]).status == 403
    refused = {elem(who, 0), %{ok: false, error: "not_found"}}
    for path <- [url, "#{url}/#{them}"], do: assert(ask(ctx, :get, path, nil, [refused]).status == 404)

    for {method, present} <- [put: true, delete: false], sealed <- [first, second] do
      command = %{"op" => "thread_member", "thread" => "thread-1", "member" => them, "generation" => 7,
                  "present" => present, "request_id" => "r"}
      body = %{membership: sealed, requestId: "r"}
      for changed <- [true, false] do
        # Then whoever was added is told, which needs the channel.
        told = if present and changed,
          do: [{%{"op" => "auth"}, active(me)},
               {%{"op" => "forum_thread_page", "session" => sha(me), "thread" => "thread-1", "before" => 1}, %{ok: false, error: "unknown"}}],
          else: []
        replies = [{command, %{changed: changed}} | told]
        assert ask(ctx, method, "#{url}/#{them}", body, replies) |> json_response(200) == %{"changed" => changed}
      end

      for {error, status} <- [denied: 403, not_found: 404, conflict: 409, too_many: 429, unknown: 503],
          do: assert(ask(ctx, method, "#{url}/#{them}", body, [{command, %{ok: false, error: error}}]).status == status)

      assert ask(ctx, method, "#{url}/#{them}", body, [{command, %{changed: 1}}]).status == 503
    end

    # It fits one person, thread and community, and nobody can make one up.
    cut = binary_part(first, 0, 47)
    wrong = [
      ThreadMembers.seal(config, {"thread-2", them}, 7),
      ThreadMembers.seal(config, {"thread-1", me}, 7),
      ThreadMembers.seal(%{config | community: "another"}, {"thread-1", them}, 7),
      ThreadMembers.seal(%{config | origin: "https://another.test"}, {"thread-1", them}, 7),
      ThreadMembers.seal(%{config | key: random()}, {"thread-1", them}, 7),
      ThreadMembers.seal(config, {"thread-1", them}, 0),
      cut <> if(String.ends_with?(first, "A"), do: "B", else: "A"), cut, 7, nil
    ]

    for sealed <- wrong,
        do: assert(ask(ctx, :put, "#{url}/#{them}", %{membership: sealed, requestId: "r"}, []).status == 422)

    for body <- [%{}, %{membership: first}, %{membership: first, requestId: "a b"}, %{membership: first, requestId: "r", generation: 7}],
        do: assert(ask(ctx, :put, "#{url}/#{them}", body, []).status == 422)
  end

  test "everybody may leave, and damaged lists are refused", ctx do
    leave = %{"op" => "thread_leave", "thread" => "thread-1", "request_id" => "r"}
    url = "/threads/thread-1/members"
    assert ask(ctx, :delete, url <> "/@me", %{requestId: "r"}, [{leave, %{changed: true}}]) |> json_response(200) == %{"changed" => true}
    assert ask(ctx, :delete, url <> "/@me", %{requestId: "r"}, [{leave, %{ok: false, error: "not_found"}}]).status == 404
    assert ask(ctx, :delete, url <> "/@me", %{}, []).status == 422

    good = list(true, true, [ctx.me])
    [entry] = good["members"]
    bad = [
      Map.put(good, "generation", 1), Map.delete(good, "canAdd"), %{good | "canRemove" => nil},
      %{good | "members" => [entry, entry]}, %{good | "members" => [Map.put(entry, "generation", 2)]},
      %{good | "members" => [%{entry | "addedAt" => "now"}]}, list(true, true, for(_ <- 1..101, do: "m_" <> random()))
    ]
    who = %{"op" => "thread_members", "thread" => "thread-1"}
    for reply <- bad, do: assert(ask(ctx, :get, url, nil, [{who, reply}]).status == 503)

    for {method, path} <- [put: "/@me", get: "/@me", get: "/someone", put: "", delete: "", get: "/@me/x"],
        do: assert(ask(ctx, method, url <> path, if(method != :get, do: %{}), []).status == 404)
    assert ask(ctx, :get, "/threads/thread-01/members", nil, []).status == 404
  end

  test "an older worker is never asked, and only one with private threads advertises them", ctx do
    url = "/threads/thread-1/members"
    start = %{nonce: "n", title: "Secret", tags: [], content: "Psst", visibility: "private"}
    routes = [{:get, url, nil}, {:get, url <> "/" <> ctx.them, nil}, {:put, url <> "/" <> ctx.them, %{}}, {:delete, url <> "/@me", %{}}]

    for {flag, status, refused} <- [{false, 404, 422}, {:unknown, 503, 503}] do
      :persistent_term.put({MemberStore, :private_threads}, flag)
      for {method, path, body} <- routes, do: assert(ask(ctx, method, path, body, []).status == status)
      assert ask(ctx, :patch, "/threads/thread-1", %{nonce: "n", invitable: true}, []).status == refused
      auth = {%{"op" => "auth"}, active(ctx.me)}
      assert ask(ctx, :post, "/forums/general/threads", Map.put(start, :invitable, true), [auth]).status == refused
    end

    # It refuses the start itself, and forums keep their private threads.
    :persistent_term.put({MemberStore, :private_threads}, false)
    command = %{"op" => "forum_post", "channel" => "general"} |> Map.merge(Map.new(start, fn {key, value} -> {"#{key}", value} end))
    replies = [{%{"op" => "auth"}, active(ctx.me)}, {command, %{ok: false, error: "invalid"}}]
    assert ask(ctx, :post, "/forums/general/threads", start, replies).status == 422

    for {flag, expected} <- [
          {%{}, nil},
          {%{textThreads: %{version: 1}}, nil},
          {%{textThreads: %{version: 1, private: 1}}, %{"version" => 1}},
          {%{textThreads: %{version: 1}, memberDirectory: 1, historyPagination: 1}, nil},
          {%{textThreads: %{version: 1, rights: 1}, memberDirectory: 1, historyPagination: 1}, nil},
          {%{textThreads: %{version: 1, autoArchive: 1}}, nil},
          {%{textThreads: %{version: 1, autoArchive: 2}}, nil},
          {%{textThreads: %{version: 1, messages: 1}}, nil},
          {%{textThreads: %{version: 1, messages: 1}, messageActions: 1}, nil},
          {%{textThreads: %{version: 1, messages: 2}, messageActions: 1}, nil},
          {%{textThreads: 1}, :invalid}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, Map.merge(%{origin: @origin, communityId: id(), direct: true}, flag))
      if expected != :invalid, do: answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
      result = Task.await(task)
      if expected == :invalid,
        do: assert(result.status == 503),
        else: for(key <- ["privateThreads", "privateThreadNotices"], do: assert(json_response(result, 200)[key] == expected))

      # The directory says what a member may do with threads, on workers that know it.
      rights = if match?(%{textThreads: %{rights: 1}}, flag), do: %{"version" => 1}
      if expected != :invalid, do: assert(json_response(result, 200)["threadRights"] == rights)

      # Not before the operator has upgraded the community.
      closes = if match?(%{textThreads: %{autoArchive: 1}}, flag), do: %{"version" => 1}
      if expected != :invalid, do: assert(json_response(result, 200)["threadAutoArchive"] == closes)

      # A page shows the thread of a message, so the worker must have such pages.
      shows = if match?(%{textThreads: %{messages: 1}, messageActions: 1}, flag), do: %{"version" => 1}
      if expected != :invalid, do: assert(json_response(result, 200)["messageThreads"] == shows)
    end
  end

  defp letter(index), do: binary_part(@alphabet, index, 1)
  defp digest_of(index), do: String.duplicate("A", 32) <> digest(index, "b")

  defp digest(index, letter, other \\ nil),
    do: Enum.map_join(0..63, &String.duplicate(if(&1 in [index, other], do: letter, else: "A"), 16))
end
