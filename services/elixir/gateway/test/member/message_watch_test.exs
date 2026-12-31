defmodule Intercord.Gateway.Member.MessageWatchTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed, MemberStore, NoticeTurns}

  @origin "https://intercord.test"

  # A real socket process between the live feed and this test, which stands in
  # for the worker and the client.
  defp socket(session, member \\ "m_" <> random()) do
    parent = self()

    pid =
      spawn_link(fn ->
        {:push, frames, state} = ChannelLiveSocket.init({@origin, id(), session, nil})
        send(parent, {:frames, self(), decoded(frames)})
        loop(parent, state)
      end)

    known = %{active(member) | sign_in: sign_in(session)}
    for key <- [session, sign_in(session)], do: answer(%{"op" => "auth", "session" => key}, known)
    assert_receive {:frames, ^pid, [%{"op" => "ready"}]}, 10_000
    pid
  end

  defp loop(parent, state) do
    result =
      receive do
        {:client, text} -> ChannelLiveSocket.handle_in({text, opcode: :text}, state)
        # Much else to do, or a client that no longer reads.
        {:hold, ref} -> receive do: ({:go, ^ref} -> {:ok, state})
        message -> ChannelLiveSocket.handle_info(message, state)
      end

    case result do
      {:ok, state} ->
        loop(parent, state)

      {:push, frames, state} ->
        send(parent, {:frames, self(), decoded(frames)})
        loop(parent, state)

      {:stop, _, code, _} ->
        send(parent, {:closed, self(), code})
    end
  end

  # The worker names the sign-in once. After that the socket must not show the
  # bearer again, because an old one would end the sign-in.
  defp sign_in(session), do: sha("sign-in" <> session)

  defp decoded(frames), do: for({:text, text} <- List.wrap(frames), do: Jason.decode!(text))
  defp say(pid, frame), do: send(pid, {:client, Jason.encode!(frame)})
  defp publish(channel, kind), do: LiveFeed.publish_message(@origin, id(), channel, kind)

  defp check(session, channel, reply) do
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 10_000
    assert Jason.decode!(bytes) == %{"op" => "channel_read", "session" => sign_in(session), "channel" => channel}
    respond(from, reply)
  end

  defp watching(session, channel \\ "general") do
    pid = socket(session)
    say(pid, %{op: "watch", channel: channel})
    check(session, channel, %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching", "channel" => ^channel}]}, 10_000
    pid
  end

  test "a watching client hears of each kind of change after a fresh check, without content" do
    session = sha(random())
    pid = watching(session)

    for kind <- [:create, :update, :delete] do
      publish("general", kind)
      check(session, "general", %{})
      kind = Atom.to_string(kind)
      assert_receive {:frames, ^pid, [frame]}, 10_000
      assert frame == %{"op" => "message", "channel" => "general", "kind" => kind}
    end

    # Other channels and communities stay silent and cost no check.
    publish("staff", :create)
    LiveFeed.publish_message(@origin, "another-community", "general", :create)
    LiveFeed.publish_message("https://other.test", id(), "general", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}
  end

  test "a pin reaches a watcher only after the worker confirms channel access" do
    :persistent_term.put({MemberStore, :pins}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :pins}) end)
    reader = sha(random())
    hidden = sha(random())
    reader_pid = watching(reader)
    hidden_pid = watching(hidden)
    token = random()
    task = Task.async(fn -> put(auth(token), community() <> "/channels/general/pins/msg-1") end)

    answer(%{"op" => "pin", "channel" => "general", "session" => sha(token), "message" => "msg-1", "pinned" => true},
      %{changed: true})
    assert response(Task.await(task), 204) == ""

    for _ <- 1..2 do
      {from, %{"op" => "channel_read", "channel" => "general", "session" => session}} = command()
      assert session in [sign_in(reader), sign_in(hidden)]
      respond(from, if(session == sign_in(reader), do: %{}, else: %{ok: false, error: "denied"}))
    end

    assert_receive {:frames, ^reader_pid, [%{"op" => "message", "channel" => "general", "kind" => "update"}]}, 10_000
    assert_receive {:frames, ^hidden_pid, [%{"op" => "unwatched", "channel" => "general"}]}, 10_000
    refute_received {:frames, ^hidden_pid, _}
  end

  test "a burst becomes one check and one frame for each kind" do
    session = sha(random())
    pid = watching(session)
    for _ <- 1..40, kind <- [:create, :delete], do: publish("general", kind)
    check(session, "general", %{})
    assert_receive {:frames, ^pid, [%{"kind" => "create"}, %{"kind" => "delete"}]}, 10_000
    refute_receive {:"$gen_call", _, _}, 700
  end

  test "a lost permission stops the notices, and a lost session ends the socket" do
    session = sha(random())
    pid = watching(session)
    publish("general", :create)
    check(session, "general", %{ok: false, error: "denied"})
    assert_receive {:frames, ^pid, [%{"op" => "unwatched", "channel" => "general"}]}, 10_000
    publish("general", :delete)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}

    # Asking again is allowed, and refused the same way.
    say(pid, %{op: "watch", channel: "staff"})
    check(session, "staff", %{ok: false, error: "denied"})
    assert_receive {:frames, ^pid, [%{"op" => "unwatched", "channel" => "staff"}]}, 10_000

    pid = watching(session)
    publish("general", :create)
    check(session, "general", %{ok: false, error: "unauthorized"})
    assert_receive {:closed, ^pid, 1008}, 10_000
    refute_received {:frames, _, _}
  end

  test "a busy worker delays a notice and loses none" do
    session = sha(random())
    pid = watching(session)
    publish("general", :create)
    check(session, "general", %{ok: false, error: "unavailable"})
    publish("general", :delete)
    check(session, "general", %{ok: false, error: "unknown"})
    refute_received {:frames, _, _}
    check(session, "general", %{})
    assert_receive {:frames, ^pid, [%{"kind" => "create"}, %{"kind" => "delete"}]}, 10_000
  end

  test "changing the channel forgets the old one" do
    session = sha(random())
    pid = watching(session)
    publish("general", :create)
    :sys.get_state(LiveFeed)
    say(pid, %{op: "watch", channel: "news"})
    check(session, "news", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching", "channel" => "news"}]}, 10_000
    publish("general", :create)
    refute_receive {:"$gen_call", _, _}, 700

    say(pid, %{op: "watch", channel: nil})
    publish("news", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}
  end

  # The time of each check that arrives within `ms`, each answered with `reply`.
  defp checks(ms, reply, seen \\ []) do
    started = System.monotonic_time(:millisecond)

    receive do
      {:"$gen_call", from, {_, bytes, _}} ->
        if Jason.decode!(bytes)["op"] == "channel_read", do: respond(from, reply)
        now = System.monotonic_time(:millisecond)
        checks(max(ms - (now - started), 0), reply, [now | seen])
    after
      ms -> Enum.reverse(seen)
    end
  end

  defp gaps(times), do: times |> Enum.chunk_every(2, 1, :discard) |> Enum.map(fn [a, b] -> b - a end)

  test "one socket checks at most twice a second, whatever it asks and hears" do
    session = sha(random())
    pid = watching(session)

    # Events all the time.
    spawn_link(fn ->
      for _ <- 1..150 do
        publish("general", :create)
        Process.sleep(10)
      end
    end)

    allowed = checks(1_700, %{})
    assert length(allowed) in 2..4
    assert Enum.all?(gaps(allowed), &(&1 >= 495)), inspect(gaps(allowed))

    # A client that names a refused channel again and again.
    spawn_link(fn ->
      for _ <- 1..150 do
        say(pid, %{op: "watch", channel: "staff"})
        Process.sleep(10)
      end
    end)

    refused = checks(1_700, %{ok: false, error: "denied"})
    assert length(refused) in 2..4
    assert Enum.all?(gaps(refused), &(&1 >= 495)), inspect(gaps(refused))
  end

  test "many sockets share one limit, and each gets its turn" do
    session = sha(random())
    for _ <- 1..12, do: watching(session)
    Process.sleep(600)
    publish("general", :create)

    times =
      for _ <- 1..12 do
        assert_receive {:"$gen_call", from, {_, bytes, _}}, 5_000
        assert Jason.decode!(bytes)["op"] == "channel_read"
        respond(from, %{})
        System.monotonic_time(:millisecond)
      end

    refute_receive {:"$gen_call", _, _}, 200
    # One after the other with a pause, and none twice before all had one.
    assert length(times) == 12
    assert Enum.all?(gaps(times), &(&1 >= 24)), inspect(gaps(times))
    for _ <- 1..12, do: assert_receive({:frames, _, [%{"op" => "message"}]}, 5_000)
  end

  test "a busy worker is asked less and less often" do
    session = sha(random())
    watching(session)
    publish("general", :create)
    waits = 4_200 |> checks(%{ok: false, error: "unavailable"}) |> gaps()
    assert [first, second | _] = waits
    assert first in 990..1_300 and second in 1_490..1_800, inspect(waits)
  end

  test "a change of rights checks the channel before anything happens in it" do
    session = sha(random())
    member = "m_" <> random()
    pid = socket(session, member)
    say(pid, %{op: "watch", channel: "general"})
    check(session, "general", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching"}]}, 10_000

    changed = fn reply ->
      LiveFeed.publish_catalog(@origin, id())

      for _ <- 1..2 do
        {from, asked} = command()

        case asked["op"] do
          "auth" -> respond(from, active(member))
          "channel_read" -> respond(from, reply)
        end
      end

      assert_receive {:frames, ^pid, [%{"op" => "event", "kind" => "update"}]}, 10_000
    end

    # Still allowed: nothing but the directory's own notice.
    changed.(%{})
    refute_receive {:frames, ^pid, _}, 100
    changed.(%{ok: false, error: "denied"})
    assert_receive {:frames, ^pid, [%{"op" => "unwatched", "channel" => "general"}]}, 10_000

    # The next message there is no news to this client.
    publish("general", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}
  end

  test "a change of rights during a check leads to one more check" do
    session = sha(random())
    member = "m_" <> random()
    pid = socket(session, member)
    say(pid, %{op: "watch", channel: "general"})
    check(session, "general", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching"}]}, 10_000
    Process.sleep(600)
    publish("general", :create)
    # The worker has read the old rights, and its answer is on the way.
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 5_000
    assert Jason.decode!(bytes)["op"] == "channel_read"
    LiveFeed.publish_catalog(@origin, id())
    {auth, %{"op" => "auth"}} = command()
    respond(auth, %{active(member) | sign_in: sign_in(session)})
    assert_receive {:frames, ^pid, [%{"op" => "event"}]}, 5_000
    respond(from, %{})
    check(session, "general", %{ok: false, error: "denied"})
    # The old answer let nothing through.
    assert_receive {:frames, ^pid, frames}, 5_000
    assert frames == [%{"op" => "unwatched", "channel" => "general"}]
    refute_receive {:"$gen_call", _, _}, 700
  end

  test "a member has at most 20 sockets, and the next one is asked to come back later" do
    member = "m_" <> random()
    [first | _] = for _ <- 1..20, do: socket(sha(random()), member)
    refused = sha(random())
    parent = self()
    open = fn -> spawn_link(fn -> send(parent, {:init, ChannelLiveSocket.init({@origin, id(), refused, nil})}) end) end
    open.()
    answer(%{"op" => "auth", "session" => refused}, active(member))
    # Not 1008, which would sign the client out.
    assert_receive {:init, {:stop, :normal, 1013, nil}}, 5_000
    # Others are not concerned, and a closed socket makes room.
    socket(sha(random()))
    send(first, {:client, "bye"})
    assert_receive {:closed, ^first, 1008}, 5_000
    # The feed hears of it a moment later.
    listens? = fn {_, stream} -> Enum.any?(stream.listeners, fn {_, {pid, _}} -> pid == first end) end

    assert Enum.any?(1..100, fn _ ->
             Process.sleep(10)
             not Enum.any?(:sys.get_state(LiveFeed), listens?)
           end)

    socket(refused, member)
  end

  test "a bearer that was used twice closes the sockets of its sign-in" do
    [old, new] = for _ <- 1..2, do: random()
    member = "m_" <> random()
    pid = socket(sha(old), member)
    other = socket(sha(random()))
    LiveFeed.renew_session(@origin, id(), sha(old), sha(new))
    next = sha(random())
    task = Task.async(fn -> post(auth(old), community() <> "/membership/session/renew", Jason.encode!(%{next: next})) end)
    answer(%{"op" => "renew", "session" => sha(old), "next" => next}, %{ok: false, error: "reused"})
    assert Task.await(task).status == 401
    assert_receive {:closed, ^pid, 1008}, 5_000
    refute_receive {:closed, ^other, _}, 100
  end

  test "signing out closes that session's sockets at once and no others" do
    token = random()
    mine = watching(sha(token))
    other = watching(sha(random()))
    task = Task.async(fn -> delete(auth(token), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => sha(token)}, %{ended: true})
    assert Task.await(task).status == 204
    assert_receive {:closed, ^mine, 1008}, 5_000
    refute_receive {:closed, ^other, _}, 200

    # A refusal keeps the session.
    kept = random()
    pid = watching(sha(kept))
    task = Task.async(fn -> delete(auth(kept), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => sha(kept)}, %{ok: false, error: "denied"})
    assert Task.await(task).status == 403
    refute_receive {:closed, ^pid, _}, 200
  end

  test "a socket follows its session through renewals to the sign-out" do
    member = "m_" <> random()
    [first, second, third] = tokens = for _ <- 1..3, do: random()
    pid = socket(sha(first), member)
    other = socket(sha(random()))

    for [old, new] <- Enum.chunk_every(tokens, 2, 1, :discard) do
      task = Task.async(fn -> post(auth(old), community() <> "/membership/session/renew", Jason.encode!(%{next: sha(new)})) end)
      answer(%{"op" => "renew", "session" => sha(old), "next" => sha(new)}, active(member))
      assert Task.await(task).status == 200
    end

    # It still asks as the same sign-in.
    say(pid, %{op: "watch", channel: "general"})
    check(sha(first), "general", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching"}]}, 5_000

    # A bearer that nobody uses any more says nothing about this session.
    LiveFeed.end_session(@origin, id(), sha(first))
    refute_receive {:closed, _, _}, 100
    task = Task.async(fn -> delete(auth(third), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => sha(third)}, %{ended: true})
    assert Task.await(task).status == 204
    assert_receive {:closed, ^pid, 1008}, 5_000
    refute_receive {:closed, ^other, _}, 100
    assert second != third
  end

  test "a missing channel and an older worker mean no notices, without asking again" do
    for error <- ["not_found", "invalid"] do
      session = sha(random())
      pid = socket(session)
      say(pid, %{op: "watch", channel: "general"})
      check(session, "general", %{ok: false, error: error})
      assert_receive {:frames, ^pid, [%{"op" => "unwatched"}]}, 10_000
      refute_receive {:"$gen_call", _, _}, 1_200
    end
  end

  # A process of its own instead of the gateway's, and plain processes instead
  # of sockets. Each asks for a channel that names it.
  defp turns do
    {:ok, turns} = GenServer.start_link(NoticeTurns, nil)
    turns
  end

  defp asker(turns, kind, channel, member \\ "member") do
    pid = spawn(fn -> Process.sleep(:infinity) end)
    on_exit(fn -> Process.exit(pid, :kill) end)
    GenServer.cast(turns, {:ask, pid, kind, {member, member}, channel})
    pid
  end

  defp checked_next(reply \\ %{}) do
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 5_000
    respond(from, reply)
    Jason.decode!(bytes)["channel"]
  end

  test "turns go in order, new answers first but only every second time, and a closed socket has none" do
    turns = turns()
    asker(turns, :notice, "first")
    assert_receive {:"$gen_call", from, _}, 5_000
    [_, closed, _] = for n <- 1..3, do: asker(turns, :notice, "notice-#{n}")
    for n <- 1..2, do: asker(turns, :answer, "answer-#{n}")
    Process.exit(closed, :kill)
    # One check at a time.
    refute_receive {:"$gen_call", _, _}, 60
    respond(from, %{})
    assert for(_ <- 1..4, do: checked_next()) == ["answer-1", "notice-1", "answer-2", "notice-3"]
    refute_receive {:"$gen_call", _, _}, 60
  end

  # Who is checked, in order, until `stop` had its turn.
  defp until_checked(stop, seen \\ []) do
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 5_000
    respond(from, %{})
    %{"channel" => channel, "session" => member} = Jason.decode!(bytes)
    if {channel, member} == stop, do: Enum.reverse(seen), else: until_checked(stop, [{channel, member} | seen])
  end

  test "one member with many sockets makes nobody else wait for them" do
    for kind <- [:notice, :answer] do
      turns = turns()
      for _ <- 1..100, do: asker(turns, kind, "general", "greedy")
      for member <- ["bob", "carol"], do: asker(turns, kind, "general", member)
      asker(turns, kind, "news", "dave")
      # The first check had begun before the others came.
      assert length(until_checked({"news", "dave"})) <= 2
      assert length(until_checked({"general", "carol"})) <= 2
      # The greedy member's own sockets go on, one after the other.
      assert for(_ <- 1..3, do: checked_next()) == ["general", "general", "general"]
      GenServer.stop(turns)
    end
  end

  test "a busy channel costs another one a check, whoever watches it" do
    turns = turns()
    for n <- 1..40, do: asker(turns, :notice, "hidden", "staff-#{n}")
    asker(turns, :notice, "general", "bob")
    assert length(until_checked({"general", "bob"})) <= 2

    # Also when both go on: the turn goes round the channels.
    for n <- 1..5, do: asker(turns, :notice, "general", "member-#{n}")
    channels = Enum.map(until_checked({"general", "member-5"}), &elem(&1, 0))
    assert Enum.count(channels, &(&1 == "hidden")) in 4..6
    # Nobody in the busy channel is passed over.
    rest = for _ <- 1..30, do: checked_next()
    assert Enum.uniq(rest) == ["hidden"]
    GenServer.stop(turns)
  end

  # Answers `count` checks. Whoever is in `again` asks once more after its turn,
  # as in channels where something happens all the time. Returns who was checked.
  defp busy(turns, count, again) do
    for _ <- 1..count do
      assert_receive {:"$gen_call", from, {_, bytes, _}}, 5_000
      %{"channel" => channel, "session" => member} = Jason.decode!(bytes)
      if {channel, member} in again, do: asker(turns, :notice, channel, member)
      respond(from, %{})
      {channel, member}
    end
  end

  test "one member who watches many busy channels gets one turn in a round" do
    turns = turns()
    greedy = for n <- 1..20, do: {"busy-#{n}", "greedy"}
    for {channel, member} <- greedy, do: asker(turns, :notice, channel, member)
    crowd = for n <- 1..30, do: {"general", "member-#{n}"}
    for {channel, member} <- crowd, do: asker(turns, :notice, channel, member)
    seen = busy(turns, 62, greedy)
    assert crowd -- seen == []
    # All of the greedy member's channels have had a turn as well.
    assert length(Enum.uniq(seen -- crowd)) == 20
    GenServer.stop(turns)
  end

  test "many watchers, many sockets and many channels together cost a quiet channel a few checks" do
    turns = turns()
    hidden = for n <- 1..40, do: {"hidden", "staff-#{n}"}
    many = for n <- 1..10, do: {"busy-#{n}", "greedy"}
    same = List.duplicate({"general", "greedy"}, 10)
    for {channel, member} <- hidden ++ many ++ same, do: asker(turns, :notice, channel, member)
    busy(turns, 10, hidden ++ many ++ same)

    for _ <- 1..3 do
      asker(turns, :notice, "quiet", "bob")
      seen = busy(turns, 4, hidden ++ many ++ same)
      assert {"quiet", "bob"} in seen, inspect(seen)
    end

    crowd = for n <- 1..10, do: {"general", "member-#{n}"}
    for {channel, member} <- crowd, do: asker(turns, :notice, channel, member)
    assert crowd -- busy(turns, 45, hidden ++ many ++ same) == []
    # Nothing is kept for those who have gone.
    state = :sys.get_state(turns)
    assert map_size(state.asked) <= 60
    assert Enum.all?(state.rounds, fn {_, {_, served}} -> MapSet.size(served) <= 80 end)
    GenServer.stop(turns)
  end

  test "nobody starves, also when both the channel and the member are always busy" do
    turns = turns()
    # Bob's other channel is free in every round, and general is Alice's in each.
    again = [{"general", "alice"}, {"news", "bob"}]
    for {channel, member} <- again, do: asker(turns, :notice, channel, member)
    asker(turns, :notice, "general", "bob")
    assert {"general", "bob"} in busy(turns, 8, again)
    GenServer.stop(turns)
  end

  test "a new answer goes ahead of a round of notices only every second time" do
    turns = turns()
    asker(turns, :notice, "first")
    assert_receive {:"$gen_call", from, _}, 5_000
    for n <- 1..20, do: asker(turns, :answer, "answer", "greedy-#{n}")
    for n <- 1..3, do: asker(turns, :notice, "notice", "member-#{n}")
    respond(from, %{})
    assert for(_ <- 1..6, do: checked_next()) == ["answer", "notice", "answer", "notice", "answer", "notice"]
    GenServer.stop(turns)
  end

  test "a turn that nobody needs any more costs no pause" do
    turns = turns()
    asker(turns, :notice, "first")
    assert_receive {:"$gen_call", from, _}, 5_000

    for _ <- 1..200 do
      pid = asker(turns, :notice, "left")
      GenServer.cast(turns, {:change, pid, nil})
    end

    changed = asker(turns, :notice, "old")
    GenServer.cast(turns, {:change, changed, "last"})
    started = System.monotonic_time(:millisecond)
    respond(from, %{})
    assert checked_next() == "last"
    # With a pause after each of the 200 it would be more than five seconds.
    assert System.monotonic_time(:millisecond) - started < 4_000
  end

  test "a socket that is busy or stuck holds up nobody else" do
    [stuck, other] = for _ <- 1..2, do: (session = sha(random()); {watching(session), session})
    Process.sleep(600)
    ref = make_ref()
    {pid, session} = stuck
    # It has asked for its check and then does nothing more.
    publish("general", :create)
    assert_receive {:"$gen_call", first, _}, 5_000
    Process.sleep(50)
    send(pid, {:hold, ref})
    respond(first, %{})
    assert_receive {:"$gen_call", second, _}, 5_000
    respond(second, %{})
    {free, _} = other
    assert_receive {:frames, ^free, [%{"op" => "message"}]}, 5_000

    for _ <- 1..3 do
      Process.sleep(600)
      publish("general", :update)
      check(elem(other, 1), "general", %{})
      assert_receive {:frames, ^free, [%{"op" => "message", "kind" => "update"}]}, 5_000
    end

    # It catches up with one more check of its own.
    send(pid, {:go, ref})
    check(session, "general", %{})
    assert_receive {:frames, ^pid, _}, 5_000
  end

  test "a check counts only for the channel it was made for" do
    session = sha(random())
    pid = socket(session)
    say(pid, %{op: "watch", channel: "general"})
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 10_000
    assert Jason.decode!(bytes)["channel"] == "general"
    # The client goes on to a channel that it may not read.
    say(pid, %{op: "watch", channel: "staff"})
    Process.sleep(50)
    respond(from, %{})
    check(session, "staff", %{ok: false, error: "denied"})
    assert_receive {:frames, ^pid, frames}, 10_000
    assert frames == [%{"op" => "unwatched", "channel" => "staff"}]
    refute_receive {:frames, _, _}, 100
  end

  test "a socket that changes its channel while it waits is checked once, for the new one" do
    first = socket(sha(random()))
    session = sha(random())
    pid = socket(session)
    say(first, %{op: "watch", channel: "general"})
    assert_receive {:"$gen_call", from, _}, 10_000
    say(pid, %{op: "watch", channel: "general"})
    Process.sleep(50)
    say(pid, %{op: "watch", channel: "news"})
    Process.sleep(50)
    respond(from, %{})
    check(session, "news", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching", "channel" => "news"}]}, 10_000
    refute_receive {:"$gen_call", _, _}, 700
  end

  test "whoever has just opened a channel is answered before the waiting notices" do
    waiting = for _ <- 1..5, do: (session = sha(random()); watching(session); session)
    new = sha(random())
    pid = socket(new)
    Process.sleep(600)
    publish("general", :create)
    assert_receive {:"$gen_call", from, _}, 5_000
    # The other four wait by now.
    Process.sleep(50)
    say(pid, %{op: "watch", channel: "general"})
    Process.sleep(50)
    respond(from, %{})
    check(new, "general", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching"}]}, 5_000

    rest =
      for _ <- 1..4 do
        assert_receive {:"$gen_call", from, {_, bytes, _}}, 5_000
        respond(from, %{})
        Jason.decode!(bytes)["session"]
      end

    assert rest -- Enum.map(waiting, &sign_in/1) == []
  end

  test "a client from before this version never gets a frame it does not know" do
    pid = socket(sha(random()))
    publish("general", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, ^pid, _}
  end

  test "malformed requests end the socket" do
    for frame <- [
          %{op: "watch"},
          %{op: "watch", channel: ""},
          %{op: "watch", channel: "a b"},
          %{op: "watch", channel: 1},
          %{op: "watch", channel: ["general"]},
          %{op: "watch", channel: "general", since: 1},
          %{op: "unwatch"}
        ] do
      pid = socket(sha(random()))
      say(pid, frame)
      assert_receive {:closed, ^pid, 1008}, 10_000
    end

    # One frame is at most 256 bytes.
    pid = socket(sha(random()))
    send(pid, {:client, ~s({"op":"ping"}) <> String.duplicate(" ", 244)})
    assert_receive {:closed, ^pid, 1008}, 10_000
    refute_received {:"$gen_call", _, _}
  end
end
