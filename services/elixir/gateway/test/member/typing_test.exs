defmodule Intercord.Gateway.Member.TypingTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed}

  @origin "https://intercord.test"
  @denied %{ok: false, error: "denied"}

  # Real socket processes on the real live feed. This test is the worker and the clients.
  defp socket(name) do
    parent = self()

    pid =
      spawn_link(fn ->
        {:push, frames, state} = ChannelLiveSocket.init({@origin, id(), sha(name), nil})
        send(parent, {:frames, self(), decoded(frames)})
        loop(parent, state)
      end)

    known = Map.put(active("m_" <> name), :sign_in, name)
    for key <- [sha(name), name], do: answer(%{"op" => "auth", "session" => key}, known)
    assert_receive {:frames, ^pid, [%{"op" => "ready"}]}, 5_000
    pid
  end

  defp loop(parent, state) do
    result =
      receive do
        {:client, frame} -> ChannelLiveSocket.handle_in({Jason.encode!(frame), opcode: :text}, state)
        # As if so much time had passed since the last check of the channel.
        {:age, ms} -> {:ok, update_in(state.watch.read, &(&1 - System.convert_time_unit(ms, :millisecond, :native)))}
        # The same for the worker's answer about posting.
        {:age_post, ms} -> {:ok, update_in(state.typing.may, fn {may, until} -> {may, until - ms} end)}
        # The client's five seconds have passed.
        :rested -> {:ok, put_in(state.typing.next, nil)}
        {:report, pid} -> loop(pid, state)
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

  defp decoded(frames), do: for({:text, text} <- List.wrap(frames), do: Jason.decode!(text))
  defp say(pid, frame), do: send(pid, {:client, frame})
  defp type(pid, channel \\ "general"), do: say(pid, %{op: "typing", channel: channel})

  # The worker's next question must be this one.
  defp check(name, reply, post \\ false, channel \\ "general") do
    {from, asked} = command()
    expected = %{"op" => "channel_read", "session" => name, "channel" => channel}
    assert asked == if(post, do: Map.put(expected, "post", true), else: expected)
    respond(from, reply)
  end

  defp watching(name, channel \\ "general") do
    pid = socket(name)
    say(pid, %{op: "watch", channel: channel, typing: true})
    check(name, %{}, false, channel)
    assert_receive {:frames, ^pid, [%{"op" => "watching"}]}, 5_000
    pid
  end

  defp heard(pid, members) do
    assert_receive {:frames, ^pid, [%{"op" => "typing"} = frame]}, 3_000
    assert frame == %{"op" => "typing", "channel" => "general", "members" => members}
  end

  defp silent(ms \\ 1_500) do
    refute_receive {:frames, _, [%{"op" => "typing"}]}, ms
    refute_received {:"$gen_call", _, _}
  end

  test "readers of the channel hear who types, and nobody else does" do
    [writer, phone, reader] = for name <- ["alice", "alice", "bob"], do: watching(name)
    elsewhere = watching("carol", "news")
    # A client from before this version.
    older = socket("dave")
    say(older, %{op: "watch", channel: "general"})
    check("dave", %{})
    assert_receive {:frames, ^older, [%{"op" => "watching"}]}, 5_000

    type(writer)
    check("alice", %{}, true)
    heard(reader, ["m_alice"])
    for pid <- [writer, phone, elsewhere, older], do: refute_received({:frames, ^pid, _})
    # One mark in five seconds, and a minute without another question. A new watch does not start them again.
    for _ <- 1..20, do: type(writer)
    silent()
    say(writer, %{op: "watch", channel: "general", typing: true})
    check("alice", %{})
    assert_receive {:frames, ^writer, [%{"op" => "watching"}]}, 5_000
    type(writer)
    silent()
    send(writer, :rested)
    type(writer)
    check("alice", %{}, true)
    heard(reader, ["m_alice"])
    send(writer, :rested)
    type(writer)
    heard(reader, ["m_alice"])
    refute_received {:"$gen_call", _, _}
  end

  test "without the right to post nobody hears a mark, and an older worker or a busy one counts as no" do
    [writer, _reader] = for name <- ["alice", "bob"], do: watching(name)

    for reply <- [@denied, %{ok: false, error: "invalid"}, %{ok: false, error: "unavailable"}, %{member: "m_1"}] do
      type(writer)
      check("alice", reply, true)
      for _ <- 1..5, do: type(writer)
      silent(1_200)
      LiveFeed.publish_catalog(@origin, id())
      settle(["alice", "bob"])
    end

    type(writer)
    check("alice", %{ok: false, error: "unauthorized"}, true)
    assert_receive {:closed, ^writer, 1008}, 5_000
  end

  # After a change every socket checks its session and its channel again.
  defp settle(names, denied \\ []) do
    asked =
      for _ <- 1..(2 * length(names)) do
        {from, %{"session" => name} = asked} = command()

        case asked["op"] do
          "auth" -> respond(from, Map.put(active("m_" <> name), :sign_in, name))
          "channel_read" -> respond(from, if(name in denied, do: @denied, else: %{}))
        end

        {asked["op"], name}
      end

    assert Enum.sort(asked) == Enum.sort(for op <- ["auth", "channel_read"], name <- names, do: {op, name})
    for _ <- names, do: assert_receive({:frames, _, [%{"op" => "event"}]}, 5_000)
    for _ <- denied, do: assert_receive({:frames, _, [%{"op" => "unwatched"}]}, 5_000)
  end

  test "a change of rights stops the marks at once for reader and writer, also those on their way" do
    [writer, reader] = for name <- ["alice", "bob"], do: watching(name)
    type(writer)
    check("alice", %{}, true)
    heard(reader, ["m_alice"])

    # The mark waits in the reader's socket when the change comes.
    send(writer, :rested)
    type(writer)
    Process.sleep(200)
    LiveFeed.publish_catalog(@origin, id())
    settle(["alice", "bob"], ["bob"])
    refute_receive {:frames, ^reader, [%{"op" => "typing"}]}, 1_200

    # The writer is asked about again.
    send(writer, :rested)
    type(writer)
    check("alice", @denied, true)
    silent(1_200)
  end

  test "an answer from before the change counts for nobody" do
    [writer, reader] = for name <- ["alice", "bob"], do: watching(name)
    type(writer)
    {from, %{"post" => true}} = command()
    LiveFeed.publish_catalog(@origin, id())
    assert_receive {:"$gen_call", auth, {_, bytes, _}}, 5_000
    Process.sleep(100)
    respond(from, %{})
    respond(auth, Map.put(active("m_" <> Jason.decode!(bytes)["session"]), :sign_in, Jason.decode!(bytes)["session"]))
    for _ <- 1..3 do
      {from, %{"session" => name} = asked} = command()
      refute asked["post"]
      respond(from, if(asked["op"] == "auth", do: Map.put(active("m_" <> name), :sign_in, name), else: %{}))
    end

    refute_receive {:frames, ^reader, [%{"op" => "typing"}]}, 1_500
    type(writer)
    check("alice", %{}, true)
    heard(reader, ["m_alice"])
  end

  # The sockets have answered for their sessions, and the channel is not checked yet.
  defp change(names) do
    LiveFeed.publish_catalog(@origin, id())
    for _ <- names, do: session_checked()
    for _ <- names, do: assert_receive({:frames, _, [%{"op" => "event"}]}, 5_000)
  end

  defp session_checked do
    {from, %{"op" => "auth", "session" => name}} = command()
    respond(from, Map.put(active("m_" <> name), :sign_in, name))
  end

  defp carol_types, do: LiveFeed.publish_typing(@origin, id(), "general", "m_carol")

  test "a reader hears nothing between a change and the check that follows it" do
    reader = watching("bob")
    carol_types()
    heard(reader, ["m_carol"])
    change(["bob"])
    carol_types()
    {from, %{"op" => "channel_read"}} = command()
    carol_types()
    silent()
    respond(from, %{})
    Process.sleep(50)
    carol_types()
    heard(reader, ["m_carol"])

    change(["bob"])
    check("bob", @denied)
    assert_receive {:frames, ^reader, [%{"op" => "unwatched"}]}, 5_000
    carol_types()
    silent()
  end

  test "a reader's check that began before a change does not count after it" do
    reader = watching("bob")
    send(reader, {:age, 61_000})
    carol_types()
    {before, %{"op" => "channel_read"}} = command()
    change(["bob"])
    respond(before, %{})
    Process.sleep(50)
    carol_types()
    # The next check is asked for and has no answer yet.
    {_, %{"op" => "channel_read"}} = command()
    carol_types()
    refute_receive {:frames, ^reader, [%{"op" => "typing"}]}, 1_500
  end

  test "a change while the socket watches nothing counts for its next watch" do
    reader = socket("bob")
    watch = %{op: "watch", channel: "general", typing: true}
    say(reader, watch)
    {before, %{"op" => "channel_read"}} = command()
    say(reader, %{op: "watch", channel: nil})
    change(["bob"])
    say(reader, watch)
    respond(before, %{})

    # The old answer is not used, and the next check has no answer yet.
    {from, %{"op" => "channel_read"}} = command()
    carol_types()
    refute_receive {:frames, ^reader, _}, 1_500
    respond(from, @denied)
    assert_receive {:frames, ^reader, [%{"op" => "unwatched"}]}, 5_000
  end

  test "a reader's check does not count for the next channel" do
    reader = watching("bob")
    carol_types()
    heard(reader, ["m_carol"])
    say(reader, %{op: "watch", channel: "news", typing: true})
    {from, %{"op" => "channel_read", "channel" => "news"}} = command()
    LiveFeed.publish_typing(@origin, id(), "news", "m_carol")
    refute_receive {:frames, ^reader, _}, 1_500
    respond(from, @denied)
    assert_receive {:frames, ^reader, [%{"op" => "unwatched", "channel" => "news"}]}, 5_000
  end

  test "the writer's right to post counts for a minute" do
    [writer, reader] = for name <- ["alice", "bob"], do: watching(name)
    type(writer)
    check("alice", %{}, true)
    heard(reader, ["m_alice"])
    send(writer, {:age_post, 45_000})
    send(writer, :rested)
    type(writer)
    heard(reader, ["m_alice"])
    refute_received {:"$gen_call", _, _}
    send(writer, {:age_post, 15_000})
    send(writer, :rested)
    type(writer)
    check("alice", @denied, true)
    silent()
  end

  test "a mark that waits when rights change is not shown, and the timer stays the only one" do
    reader = watching("bob")
    carol_types()
    Process.sleep(100)
    # Carol is banned, and Bob may still read.
    change(["bob"])
    check("bob", %{})
    Process.sleep(50)
    assert [{_, ["m_dave"]}, _ | _] = frames = dave_types(reader, 60)
    for [{a, _}, {b, _}] <- Enum.chunk_every(frames, 2, 1, :discard), do: assert(b - a > 800)
  end

  # Without a pause for three seconds. The frames and when they came.
  defp dave_types(_, 0), do: []

  defp dave_types(reader, times) do
    LiveFeed.publish_typing(@origin, id(), "general", "m_dave")

    receive do
      {:frames, ^reader, [%{"op" => "typing", "members" => members}]} ->
        [{System.monotonic_time(:millisecond), members} | dave_types(reader, times - 1)]
    after
      50 -> dave_types(reader, times - 1)
    end
  end

  test "a change goes before a mark that fell due while the socket waited for the worker" do
    reader = watching("bob")
    carol_types()
    Process.sleep(50)
    say(reader, %{op: "ping"})
    {ping, %{"op" => "auth"}} = command()
    Process.sleep(1_100)
    LiveFeed.publish_catalog(@origin, id())
    :sys.get_state(LiveFeed)
    respond(ping, Map.put(active("m_bob"), :sign_in, "bob"))
    session_checked()
    check("bob", %{})
    refute_receive {:frames, ^reader, [%{"op" => "typing"}]}, 1_200
  end

  test "a reader's check counts for a minute, then the next mark passes after a new one" do
    [writer, reader] = for name <- ["alice", "bob"], do: watching(name)
    type(writer)
    check("alice", %{}, true)
    heard(reader, ["m_alice"])
    send(reader, {:age, 61_000})
    send(writer, :rested)
    type(writer)
    check("bob", %{})
    silent(1_200)
    send(writer, :rested)
    type(writer)
    heard(reader, ["m_alice"])
    refute_received {:"$gen_call", _, _}
  end

  test "many writers are one frame a second with ten members at most" do
    reader = watching("bob")
    for n <- 1..40, do: LiveFeed.publish_typing(@origin, id(), "general", "m_#{rem(n, 20)}")
    heard(reader, for(n <- 1..10, do: "m_#{n}"))
    silent()
  end

  test "fifty readers and fifty writers cost a hundred questions a minute, and only one is open at a time" do
    names = for n <- 1..100, do: "p#{n}"
    pids = for name <- names, do: watching(name)
    {writers, readers} = Enum.split(pids, 50)
    # This process also stands in for the store, which refuses questions while many
    # messages wait for it. So the frames go to another one.
    {:ok, heard} = Agent.start_link(fn -> MapSet.new() end)
    for pid <- pids, do: send(pid, {:report, spawn_link(fn -> count(heard, pid) end)})
    # The last checks are a minute old, for everybody.
    for pid <- pids, do: send(pid, {:age, 61_000})
    for _ <- 1..3, pid <- writers, do: type(pid)

    {posts, reads} = Enum.split_with(questions([]), & &1["post"])
    assert Enum.sort(Enum.map(posts, & &1["session"])) == Enum.sort(Enum.take(names, 50))
    assert Enum.sort(Enum.map(reads, & &1["session"])) == Enum.sort(Enum.drop(names, 50))

    # From now on nobody asks for a minute, and everybody hears the next marks.
    Agent.update(heard, fn _ -> MapSet.new() end)
    for pid <- writers, do: send(pid, :rested)
    for pid <- writers, do: type(pid)
    refute_receive {:"$gen_call", _, _}, 1_500
    assert MapSet.equal?(Agent.get(heard, & &1), MapSet.new(pids)), "#{length(readers)} readers"
  end

  defp count(heard, pid) do
    receive do: ({:frames, ^pid, [%{"op" => "typing", "members" => [_ | _]}]} -> Agent.update(heard, &MapSet.put(&1, pid)))
    count(heard, pid)
  end

  defp questions(asked) do
    receive do
      {:"$gen_call", from, {_, bytes, _}} ->
        refute_receive {:"$gen_call", _, _}, 5
        respond(from, %{})
        questions([Jason.decode!(bytes) | asked])
    after
      1_500 -> asked
    end
  end

  test "any other typing frame ends the socket" do
    for frame <- [
          %{op: "typing"},
          %{op: "typing", channel: nil},
          %{op: "typing", channel: "a b"},
          %{op: "typing", channel: "general", member: "m_1"},
          %{op: "watch", channel: "general", typing: false},
          %{op: "watch", channel: nil, typing: true}
        ] do
      pid = socket("alice")
      say(pid, frame)
      assert_receive {:closed, ^pid, 1008}, 5_000
    end

    # The client went on to another channel, or never asked for marks.
    pid = socket("alice")
    type(pid)
    refute_receive {:"$gen_call", _, _}, 100
    assert Process.alive?(pid)
  end

  test "the community says whether it has typing marks" do
    for {reply, expected} <- [{%{}, nil}, {%{typing: 1}, %{"version" => 1}}] do
      task = Task.async(fn -> get(request(), community()) end)
      {from, %{"op" => "ping"}} = command()
      respond(from, Map.merge(%{origin: @origin, communityId: id(), direct: true}, reply))
      {from, %{"op" => "settings"}} = command()
      respond(from, %{name: "Retro", branding: %{version: 1}})
      assert (Task.await(task) |> json_response(200))["memberTyping"] == expected
    end
  end
end
