defmodule Intercord.Gateway.Member.ThreadNoticesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed, MemberStore, ThreadFeed}
  alias Intercord.Gateway.Member.ThreadMembers

  @origin "https://intercord.test"
  @time "2026-01-02T03:04:05.000Z"

  setup do
    start_supervised!(ThreadFeed)
    :persistent_term.put({MemberStore, :private_threads}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :private_threads}) end)
    %{ann: person("ann"), bob: person("bob"), cara: person("cara")}
  end

  # A person has one sign-in, which is also the bearer's digest of their socket here.
  defp person(name) do
    token = random()
    %{name: name, token: token, session: sha(token), id: "m_" <> random(), sign_in: sha("sign-in" <> token)}
  end

  defp known(who), do: %{active(who.id) | sign_in: who.sign_in}

  defp socket(who, says) do
    parent = self()

    pid =
      spawn_link(fn ->
        {:push, frames, state} = ChannelLiveSocket.init({@origin, id(), who.session, nil})
        send(parent, {:frames, who.name, decoded(frames)})
        loop(parent, who.name, state)
      end)

    for key <- [who.session, who.sign_in], do: answer(%{"op" => "auth", "session" => key}, known(who))
    name = who.name
    assert_receive {:frames, ^name, [%{"op" => "ready"}]}, 5_000
    for frame <- says, do: send(pid, {:client, Jason.encode!(frame)})
    if %{op: "threads"} in says, do: follows(pid)
    pid
  end

  defp follows(pid) do
    if not is_map_key(:sys.get_state(ThreadFeed).sockets, pid) do
      Process.sleep(5)
      follows(pid)
    end
  end

  defp loop(parent, name, state) do
    result =
      receive do
        {:client, text} -> ChannelLiveSocket.handle_in({text, opcode: :text}, state)
        message -> ChannelLiveSocket.handle_info(message, state)
      end

    case result do
      {:ok, state} -> loop(parent, name, state)
      {:push, frames, state} -> send(parent, {:frames, name, decoded(frames)}) && loop(parent, name, state)
      {:stop, _, code, _} -> send(parent, {:closed, name, code})
    end
  end

  defp decoded(frames), do: for({:text, text} <- List.wrap(frames), do: Jason.decode!(text))

  # Never in the line of that member's own requests, which others would wait for.
  defp asks(who, reply) do
    assert_receive {:"$gen_call", from, {{:from, place, _, _}, bytes, _}}, 5_000
    assert Jason.decode!(bytes) == %{"op" => "thread_members", "thread" => "thread-1", "session" => who.sign_in}
    assert place == {:host, {:host, "thread_members"}}
    respond(from, reply)
  end

  defp inside(people),
    do: %{members: Enum.map(people, &%{id: &1.id, addedAt: @time}), canAdd: true, canRemove: true}

  # Which sign-ins the gateway asks about, after which only `allowed` may read.
  defp readers(allowed) do
    {from, %{"op" => "channel_readers", "channel" => "general", "sessions" => sessions} = command} = command()
    assert map_size(command) == 3
    respond(from, %{allowed: Enum.map(sessions, &(&1 in Enum.map(allowed, fn who -> who.sign_in end)))})
    Enum.sort(sessions)
  end

  defp sign_ins(people), do: people |> Enum.map(& &1.sign_in) |> Enum.sort()

  defp say(who, event), do: ThreadFeed.publish({@origin, id()}, "thread-1", "general", who.sign_in, event)

  defp notice(message), do: %{"op" => "thread", "thread" => "thread-1", "channel" => "general", "message" => message}

  defp request_as(who, method, path, body) do
    Task.async(fn -> dispatch(auth(who.token), @endpoint, method, community() <> path, Jason.encode!(body)) end)
  end

  defp thread(who),
    do: %{id: "thread-1", channelId: "general", title: "Secret", authorId: who.id, tags: [], starterId: "fmsg-2",
          pinned: false, locked: false, archived: false, visibility: "private", invitable: true, createdAt: @time, activityAt: @time}

  test "a new message is told to the thread's members who can read the channel, and to nobody else", ctx do
    %{ann: ann, bob: bob, cara: cara} = ctx
    [dan, moderator] = for name <- ["dan", "moderator"], do: person(name)
    quiet = person("quiet")
    for who <- [ann, bob, cara, dan, moderator], do: socket(who, [%{op: "threads"}])
    # In the thread, but this client did not ask.
    socket(quiet, [%{op: "unread"}])

    task = request_as(ann, :post, "/threads/thread-1/messages", %{nonce: "n", content: "Psst"})
    answer(%{"op" => "auth", "session" => ann.session}, known(ann))
    message = %{id: "fmsg-3", authorId: ann.id, content: "Psst", createdAt: @time}
    answer(%{"op" => "forum_reply", "session" => ann.session, "thread" => "thread-1", "nonce" => "n", "content" => "Psst"},
      %{thread: thread(ann), message: message, replay: false})
    assert Task.await(task).status == 200

    # The question goes out in the name of the writer's sign-in, never their bearer.
    asks(ann, inside([ann, bob, dan, quiet]))
    # Dan is in the thread and has lost the channel. Nobody asks about the others.
    assert readers([bob]) == sign_ins([bob, dan])
    expected = notice("fmsg-3")
    assert_receive {:frames, "bob", [^expected]}, 1_000
    refute_receive {:"$gen_call", _, _}, 100
    refute_received {:frames, _, _}
    refute_received {:closed, _, _}

    # A forum has no such members, so its threads stay silent.
    task = request_as(ann, :post, "/threads/thread-1/messages", %{nonce: "n", content: "Psst"})
    answer(%{"op" => "auth", "session" => ann.session}, known(ann))
    {from, %{"op" => "forum_reply"}} = command()
    respond(from, %{thread: Map.delete(thread(ann), :invitable), message: message, replay: false})
    assert Task.await(task).status == 200
    refute_receive {:"$gen_call", _, _}, 1_100
  end

  test "whoever is added is told, and the others are not", ctx do
    %{ann: ann, bob: bob, cara: cara} = ctx
    for who <- [ann, bob, cara], do: socket(who, [%{op: "threads"}])
    url = "/threads/thread-1/members/" <> bob.id
    body = %{membership: ThreadMembers.seal(ctx.config, {"thread-1", bob.id}, 3), requestId: "r"}

    for {method, reply} <- [put: %{changed: true}, put: %{changed: false}, delete: %{changed: true}, put: %{ok: false, error: "denied"}] do
      task = request_as(ann, method, url, body)
      {from, %{"op" => "thread_member"}} = command()
      respond(from, reply)

      if method == :put and reply[:changed] do
        answer(%{"op" => "auth", "session" => ann.session}, known(ann))
        starter = %{id: "fmsg-2", authorId: ann.id, content: "Psst", createdAt: @time}
        answer(%{"op" => "forum_thread_page", "session" => ann.sign_in, "thread" => "thread-1", "before" => 1},
          %{thread: thread(ann), starter: starter, messages: [], nextBefore: nil})
        asks(ann, inside([ann, bob]))
        assert readers([ann, bob]) == sign_ins([bob])
        expected = Map.delete(notice(nil), "message")
        assert_receive {:frames, "bob", [^expected]}, 1_000
      end

      Task.await(task)
      refute_receive {:"$gen_call", _, _}, 50
      refute_received {:frames, _, _}
    end

    # A moderator who joins needs no notice of it.
    own = %{body | membership: ThreadMembers.seal(ctx.config, {"thread-1", ann.id}, 1)}
    task = request_as(ann, :put, "/threads/thread-1/members/" <> ann.id, own)
    {from, %{"op" => "thread_member"}} = command()
    respond(from, %{changed: true})
    answer(%{"op" => "auth", "session" => ann.session}, known(ann))
    assert Task.await(task).status == 200
    refute_receive {:"$gen_call", _, _}, 1_100
  end

  test "an unclear answer tells nobody, and what happens meanwhile is one notice", ctx do
    %{ann: ann, bob: bob, cara: cara} = ctx
    for who <- [ann, bob], do: socket(who, [%{op: "threads"}])
    phone = %{bob | name: "phone"}
    socket(phone, [%{op: "threads"}])

    for {reply, n} <- Enum.with_index([%{ok: false, error: "not_found"}, Map.delete(inside([ann, bob]), :canAdd)]) do
      say(ann, {:message, "fmsg-#{n + 3}", ann.id})
      asks(ann, reply)
      refute_receive {:"$gen_call", _, _}, 1_100
    end

    say(ann, {:message, "fmsg-9", ann.id})
    {from, %{"op" => "thread_members"}} = command()
    say(ann, {:message, "fmsg-11", ann.id})
    say(bob, {:message, "fmsg-10", bob.id})
    say(bob, {:added, cara.id})
    respond(from, inside([ann, bob]))
    {from, %{"op" => "channel_readers"}} = command()
    respond(from, %{allowed: [true, true]})
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}

    # Both wrote, so both hear of the newest. One sign-in is asked about once.
    asks(bob, inside([ann, bob]))
    assert readers([ann, bob]) == sign_ins([ann, bob])
    expected = notice("fmsg-11")
    for name <- ["ann", "bob", "phone"], do: assert_receive({:frames, ^name, [^expected]}, 1_000)
    refute_receive {:"$gen_call", _, _}, 1_100
    # Nobody but the writer is here for the next one, so nothing is asked.
    ThreadFeed.publish({@origin, "another-community"}, "thread-1", "general", ann.sign_in, {:message, "fmsg-12", ann.id})
    refute_receive {:"$gen_call", _, _}, 100
  end

  test "a watcher hears of changes after a check of their own, and an outsider learns nothing", ctx do
    %{ann: ann, bob: bob, cara: cara} = ctx
    watch = %{op: "watch", thread: "thread-1"}
    publish = &LiveFeed.publish_thread(@origin, id(), "thread-1", &1)

    # The same frame for a hidden thread, a missing one and one of another kind.
    for {error, name} <- [{"not_found", "cara"}, {"invalid", "other"}] do
      socket(%{cara | name: name}, [%{op: "threads"}, watch])
      publish.(:create)
      asks(cara, %{ok: false, error: error})
      assert_receive {:frames, ^name, [%{"op" => "unwatched", "thread" => "thread-1"} = frame]}, 2_000
      assert map_size(frame) == 2
    end

    pid = socket(bob, [%{op: "threads"}, watch])
    asks(bob, inside([ann, bob]))
    assert_receive {:frames, "bob", [%{"op" => "watching", "thread" => "thread-1"}]}, 2_000

    # Its client reads the thread already, so it needs no other notice.
    say(ann, {:message, "fmsg-3", ann.id})
    asks(ann, inside([ann, bob]))
    readers([bob])

    for kind <- [:create, :update] do
      publish.(kind)
      LiveFeed.publish_thread(@origin, id(), "thread-2", kind)
      LiveFeed.publish_message(@origin, id(), "thread-1", kind)
      asks(bob, inside([ann, bob]))
      kind = Atom.to_string(kind)
      assert_receive {:frames, "bob", [frame]}, 2_000
      assert frame == %{"op" => "message", "thread" => "thread-1", "kind" => kind}
    end

    # An answer that makes no sense is no permission.
    publish.(:update)
    asks(bob, %{})
    refute_receive {:frames, _, _}, 300
    asks(bob, %{ok: false, error: "not_found"})
    assert_receive {:frames, "bob", [%{"op" => "unwatched", "thread" => "thread-1"}]}, 2_000
    publish.(:update)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}

    for bad <- [%{op: "watch", thread: "general"}, %{op: "threads", all: true}] do
      closing = person("closing")
      socket(closing, [bad])
      assert_receive {:closed, "closing", 1008}, 1_000
    end

    assert Process.alive?(pid)
  end

  test "a change of rights asks about the watched thread at once", ctx do
    %{ann: ann, bob: bob} = ctx
    socket(bob, [%{op: "watch", thread: "thread-1"}])
    asks(bob, inside([ann, bob]))
    assert_receive {:frames, "bob", [%{"op" => "watching"}]}, 2_000

    LiveFeed.publish_catalog(@origin, id())
    answer(%{"op" => "auth", "session" => bob.sign_in}, known(bob))
    assert_receive {:frames, "bob", [%{"op" => "event"}]}, 2_000
    asks(bob, %{ok: false, error: "not_found"})
    assert_receive {:frames, "bob", [%{"op" => "unwatched", "thread" => "thread-1"}]}, 2_000
  end

  test "a notice is not lost while a watch waits for its answer, and typing elsewhere is over", ctx do
    %{ann: ann, bob: bob} = ctx
    pid = socket(bob, [%{op: "threads"}, %{op: "watch", channel: "general", typing: true}])
    answer(%{"op" => "channel_read", "channel" => "general", "session" => bob.sign_in}, %{})
    assert_receive {:frames, "bob", [%{"op" => "watching", "channel" => "general"}]}, 2_000

    send(pid, {:client, Jason.encode!(%{op: "watch", thread: "thread-1"})})
    {from, %{"op" => "thread_members"}} = command()
    say(ann, {:message, "fmsg-3", ann.id})
    asks(ann, inside([ann, bob]))
    readers([bob])
    expected = notice("fmsg-3")
    assert_receive {:frames, "bob", [^expected]}, 1_000
    respond(from, inside([ann, bob]))
    assert_receive {:frames, "bob", [%{"op" => "watching", "thread" => "thread-1"}]}, 2_000

    LiveFeed.publish_typing(@origin, id(), "general", ann.id)
    refute_receive {:frames, _, _}, 3_000
  end

  test "all who are added meanwhile are told, and a closed socket is forgotten", ctx do
    %{ann: ann, bob: bob, cara: cara} = ctx
    pid = socket(bob, [%{op: "threads"}])
    socket(cara, [%{op: "threads"}])
    say(ann, {:added, bob.id})
    {from, %{"op" => "thread_members"}} = command()
    for who <- [cara, bob], do: say(ann, {:added, who.id})
    respond(from, %{ok: false, error: "not_found"})
    asks(ann, inside([ann, bob, cara]))
    readers([bob, cara])
    expected = Map.delete(notice(nil), "message")
    for name <- ["bob", "cara"], do: assert_receive({:frames, ^name, [^expected]}, 1_000)

    Process.unlink(pid)
    ref = Process.monitor(pid)
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^ref, _, _, _}, 1_000
    assert map_size(:sys.get_state(ThreadFeed).sockets) == 1
  end

  test "each route tells watchers only of what changed or may have", ctx do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    ann = ctx.ann
    member = "/threads/thread-1/members/" <> ctx.bob.id
    body = %{membership: ThreadMembers.seal(ctx.config, {"thread-1", ctx.bob.id}, 3), requestId: "r"}
    message = %{id: "fmsg-3", authorId: ann.id, content: "Psst", createdAt: @time}
    changed = %{changed: true}

    for {method, path, body, good, kind} <- [
          {:post, "/threads/thread-1/messages", %{nonce: "n", content: "Psst"}, %{thread: thread(ann), message: message, replay: false}, "create"},
          {:patch, "/threads/thread-1", %{nonce: "n", locked: false}, %{thread: thread(ann), replay: false}, "update"},
          {:put, member, body, changed, "update"},
          {:delete, member, body, changed, "update"},
          {:delete, "/threads/thread-1/members/@me", %{requestId: "r"}, changed, "update"}
        ],
        {reply, told} <- [{good, kind}, {nil, "update"}, {%{ok: false, error: "not_found"}, nil}, {%{changed: false}, nil}],
        reply != %{changed: false} or good == changed do
      task = request_as(ann, method, path, body)
      if method == :post, do: answer(%{"op" => "auth", "session" => ann.session}, known(ann))
      {from, _} = command()
      if reply, do: respond(from, reply), else: GenServer.reply(from, nil)
      if method == :put and reply == changed, do: answer(%{"op" => "auth", "session" => ann.session}, %{ok: false, error: "unauthorized"})
      Task.await(task)
      :sys.get_state(LiveFeed)

      if told, do: assert_received({:message, {:thread, "thread-1"}, ^told}, "#{method} #{path}")
      refute_received {:message, _, _}
      refute_received {:live, _}
      refute_received {:"$gen_call", _, _}
    end
  end
end
