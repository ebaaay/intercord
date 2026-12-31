defmodule Intercord.Gateway.Member.UnreadFeedTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, UnreadFeed}

  @origin "https://intercord.test"

  setup do
    start_supervised!(UnreadFeed)
    :ok
  end

  # A socket process that passes on what the feed sends it.
  defp follower(sign_in, member \\ "m_" <> random(), scope \\ {@origin, id()}, mentions \\ false) do
    parent = self()

    pid =
      spawn_link(fn ->
        if mentions, do: UnreadFeed.follow_mentions(scope, sign_in, member), else: UnreadFeed.follow(scope, sign_in, member)
        :sys.get_state(UnreadFeed)
        send(parent, {:follows, self()})
        for message <- Stream.repeatedly(fn -> receive do: (message -> message) end), do: send(parent, {:heard, self(), message})
      end)

    assert_receive {:follows, ^pid}
    pid
  end

  defp publish(channel, message, author \\ "m_author", scope \\ {@origin, id()}, age \\ 0) do
    created_at = DateTime.utc_now(:millisecond) |> DateTime.add(-age, :millisecond) |> DateTime.to_iso8601()
    UnreadFeed.publish(scope, channel, message, author, created_at)
  end

  defp asked(channel) do
    {from, %{"op" => "channel_readers", "channel" => ^channel, "sessions" => sessions} = command} = command()
    assert map_size(command) == 3
    {from, sessions}
  end

  test "only confirmed members hear of a new message, after one question for all of them" do
    [reader, denied] = for name <- ["reader", "denied"], do: follower(name)
    phone = follower("reader")
    author = follower("author", "m_author")
    elsewhere = follower("elsewhere", "m_other", {@origin, "another-community"})
    publish("general", "msg-7")
    {from, sessions} = asked("general")
    assert Enum.sort(sessions) == ["denied", "reader"]
    refute_received {:heard, _, _}
    respond(from, %{allowed: Enum.map(sessions, &(&1 == "reader"))})
    for pid <- [reader, phone], do: assert_receive({:heard, ^pid, {:unread, "general", "msg-7"}})
    refute_receive {:"$gen_call", _, _}, 100
    for pid <- [denied, author, elsewhere], do: refute_received({:heard, ^pid, _})
  end

  test "a busy channel is asked about once a second, for its newest message, and does not hold up others" do
    pid = follower("reader")
    publish("general", "msg-1")
    {first, _} = asked("general")
    for number <- 2..60, do: publish("general", "msg-#{number}")
    # A repeated post is announced again with its old number.
    publish("general", "msg-3")
    publish("news", "msg-4")
    refute_receive {:"$gen_call", _, _}, 50
    respond(first, %{allowed: [true]})
    started = System.monotonic_time(:millisecond)
    {news, _} = asked("news")
    respond(news, %{allowed: [true]})
    {second, _} = asked("general")
    assert System.monotonic_time(:millisecond) - started >= 900
    respond(second, %{allowed: [true]})
    for {channel, message} <- [{"general", "msg-1"}, {"news", "msg-4"}, {"general", "msg-60"}],
        do: assert_receive({:heard, ^pid, {:unread, ^channel, ^message}})
    refute_receive {:"$gen_call", _, _}, 1_200
  end

  test "a burst includes both mentions even when its newest post is the reader's own" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, false)
    on_exit(fn -> :persistent_term.erase(key) end)
    :persistent_term.put(key, true)
    scope = {@origin, id()}
    mentioned = follower("reader", "m_reader", scope, true)
    legacy = follower("reader", "m_reader")
    other = follower("other")
    hidden = follower("hidden", "m_hidden", scope, true)

    publish("general", "msg-1", "m_reader")
    {first, %{"sessions" => sessions, "messages" => %{"from" => "msg-1", "to" => "msg-1"}}} = command()
    publish("general", "msg-7")
    publish("general", "msg-8")
    publish("general", "msg-9", "m_reader")
    respond(first, %{allowed: Enum.map(sessions, &(&1 == "other")), mentions: [0, 0]})
    assert_receive {:heard, ^other, {:unread, "general", "msg-1"}}

    {from, command} = command()
    assert command["messages"] == %{"from" => "msg-7", "to" => "msg-9"}
    sessions = command["sessions"]
    respond(from, %{allowed: Enum.map(sessions, &(&1 != "hidden")), mentions: Enum.map(sessions, &if(&1 == "reader", do: 2, else: 0))})
    assert_receive {:heard, ^mentioned, {:unread, "general", "msg-9", 2}}
    assert_receive {:heard, ^other, {:unread, "general", "msg-9"}}
    refute_received {:heard, ^legacy, _}
    refute_received {:heard, ^hidden, _}

    for {bad, n} <- Enum.with_index([:length, :hidden, :limit, :span, :float, :unclear]) do
      channel = "bad#{n}"
      publish(channel, "msg-1")
      {from, %{"channel" => ^channel, "sessions" => sessions}} = command()
      counts =
        case bad do
          :length -> [0]
          :hidden -> Enum.map(sessions, &if(&1 == "hidden", do: 1, else: 0))
          :limit -> Enum.map(sessions, &if(&1 == "reader", do: 101, else: 0))
          :span -> Enum.map(sessions, &if(&1 == "reader", do: 2, else: 0))
          :float -> Enum.map(sessions, &if(&1 == "reader", do: 0.0, else: 0))
          :unclear -> nil
        end

      reply =
        if bad == :unclear,
          do: %{ok: false, error: "unknown"},
          else: %{allowed: Enum.map(sessions, &(&1 != "hidden")), mentions: counts}

      respond(from, reply)
    end

    refute_receive {:heard, _, _}, 100
  end

  test "an opted-in socket falls back to bare notices with an older worker" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, false)
    on_exit(fn -> :persistent_term.erase(key) end)
    pid = follower("reader", "m_reader", {@origin, id()}, true)
    publish("general", "msg-1")
    {from, ["reader"]} = asked("general")
    respond(from, %{allowed: [true]})
    assert_receive {:heard, ^pid, {:unread, "general", "msg-1"}}
  end

  test "a later replay cannot extend a new range or repeat a counted notice" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    pid = follower("reader", "m_reader", {@origin, id()}, true)
    publish("general", "msg-5")
    {first, %{"messages" => %{"from" => "msg-5", "to" => "msg-5"}}} = command()
    publish("general", "msg-5")
    publish("general", "msg-6")
    publish("general", "msg-7", "m_reader")
    respond(first, %{allowed: [true], mentions: [1]})
    assert_receive {:heard, ^pid, {:unread, "general", "msg-5", 1}}

    {second, %{"messages" => %{"from" => "msg-6", "to" => "msg-7"}}} = command()
    respond(second, %{allowed: [true], mentions: [0]})
    publish("general", "msg-5")
    {from, ["reader"]} = asked("general")
    respond(from, %{allowed: [true]})
    assert_receive {:heard, ^pid, {:unread, "general", "msg-5"}}
  end

  test "watermarks advance without listeners and evict the oldest channel" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    scope = {@origin, id()}

    :sys.replace_state(UnreadFeed, fn state ->
      watermarks = Map.new(0..399, fn n -> {{scope, "c#{n}"}, {5, n}} end)
      %{state | watermarks: watermarks, number: 400}
    end)

    publish("general", "msg-6")
    assert %{watermarks: watermarks} = :sys.get_state(UnreadFeed)
    assert map_size(watermarks) == 400
    assert watermarks[{scope, "general"}] |> elem(0) == 6
    refute Map.has_key?(watermarks, {scope, "c0"})

    modern = follower("new", "m_reader", scope, true)
    legacy = follower("old", "m_reader")

    for {channel, age} <- [{"general", 0}, {"c0", 61_000}] do
      publish(channel, "msg-5", "m_author", scope, age)
      {from, sessions} = asked(channel)
      assert Enum.sort(sessions) == ["new", "old"]
      respond(from, %{allowed: [true, true]})
      for pid <- [modern, legacy], do: assert_receive({:heard, ^pid, {:unread, ^channel, "msg-5"}})
    end
  end

  test "an old replay cannot extend a fresh range and a slightly fast clock still counts" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    scope = {@origin, id()}
    pid = follower("reader", "m_reader", scope, true)

    publish("other", "msg-1")
    {first, _} = command()
    publish("general", "msg-5", "m_author", scope, 61_000)
    publish("general", "msg-7", "m_author", scope, -2_000)
    respond(first, %{allowed: [true], mentions: [0]})
    {from, %{"channel" => "general", "messages" => %{"from" => "msg-7", "to" => "msg-7"}}} = command()
    respond(from, %{allowed: [true], mentions: [1]})
    assert_receive {:heard, ^pid, {:unread, "general", "msg-7", 1}}
  end

  test "a question without a clear answer sends nothing and blocks nothing" do
    for name <- ["a", "b"], do: follower(name)

    for {reply, number} <- Enum.with_index([
          %{ok: false, error: "unavailable"},
          # A worker from before this command.
          %{ok: false, error: "invalid"},
          %{allowed: [true]},
          %{allowed: [true, 1]},
          %{allowed: [true, true], extra: 1},
          %{}
        ]) do
      publish("c#{number}", "msg-1")
      {from, _} = asked("c#{number}")
      respond(from, reply)
    end

    refute_receive {:heard, _, _}, 100
    publish("general", "msg-2")
    {from, _} = asked("general")
    respond(from, %{allowed: [true, true]})
    for _ <- 1..2, do: assert_receive({:heard, _, {:unread, "general", "msg-2"}})
  end

  test "many members are asked about in parts, and the waiting channels have a limit" do
    # They keep what they hear. This process also stands in for the store, which
    # refuses commands while many messages wait for it.
    for n <- 1..300 do
      pid = spawn_link(fn -> receive do: (:never -> :ok) end)
      GenServer.cast(UnreadFeed, {:follow, pid, {{@origin, id()}, "s-#{n}", "m_" <> random()}})
    end

    publish("general", "msg-1")
    {from, first} = asked("general")
    for n <- 1..205, do: publish("c#{n}", "msg-1")
    respond(from, %{allowed: List.duplicate(true, length(first))})
    {from, second} = asked("general")
    assert {length(first), length(second)} == {256, 44}
    assert Enum.uniq(first ++ second) |> length() == 300
    assert map_size(:sys.get_state(UnreadFeed).waiting) == 200
    respond(from, %{ok: false, error: "unavailable"})
  end

  test "a socket that has closed is not asked about" do
    pid = follower("gone")
    Process.unlink(pid)
    Process.exit(pid, :kill)
    # The feed hears of it a moment later, and a message before that is allowed to
    # ask once more.
    assert Enum.any?(1..100, fn _ ->
             Process.sleep(10)
             not is_map_key(:sys.get_state(UnreadFeed).sockets, pid)
           end)

    follower("reader")
    publish("general", "msg-1")
    assert {_, ["reader"]} = asked("general")
  end

  test "a stored post is announced and a refused one is not" do
    {token, member} = {random(), "m_" <> random()}
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    pid = follower("reader", "m_reader", {@origin, id()}, true)
    path = community() <> "/channels/general/messages"

    for reply <- [%{ok: false, error: "denied"}, %{ok: false, error: "unknown"}, :replayed] do
      task = Task.async(fn -> post(auth(token), path, Jason.encode!(%{content: "Hi", nonce: "n-1"})) end)
      answer(%{"op" => "auth", "session" => sha(token)}, active(member))
      {from, %{"op" => "post"}} = command()
      message = %{id: "msg-9", authorId: member, content: "Hi", createdAt: DateTime.utc_now(:millisecond) |> DateTime.to_iso8601()}
      respond(from, if(reply == :replayed, do: %{message: message, replay: true}, else: reply))
      Task.await(task)
      if reply == :replayed do
        {from, %{"sessions" => ["reader"], "messages" => %{"from" => "msg-9", "to" => "msg-9"}}} = command()
        respond(from, %{allowed: [true], mentions: [1]})
        assert_receive {:heard, ^pid, {:unread, "general", "msg-9", 1}}
      else
        refute_receive {:"$gen_call", _, _}, 100
      end
    end
  end

  test "an edited or deleted message is not announced as a new one" do
    {token, member} = {random(), "m_" <> random()}
    follower("reader")
    path = community() <> "/channels/general/messages/msg-9"
    at = "2026-01-02T03:04:05.000Z"
    edited = %{id: "msg-9", authorId: member, content: "Hello", createdAt: at, editedAt: at}

    for {method, fields, op, reply} <- [
          {:patch, %{content: "Hello", nonce: "n-1"}, "message_edit", %{message: edited, replay: false}},
          {:delete, %{nonce: "n-2"}, "message_delete", %{id: "msg-9", replay: false}}
        ] do
      task = Task.async(fn -> dispatch(auth(token), @endpoint, method, path, Jason.encode!(fields)) end)
      answer(%{"op" => "auth", "session" => sha(token)}, active(member))
      {from, %{"op" => ^op}} = command()
      respond(from, reply)
      assert Task.await(task).status in [200, 204]
      refute_receive {:"$gen_call", _, _}, 100
    end
  end

  test "a socket passes notices on only when asked, without content, and not for the channel it follows" do
    {session, member} = {sha(random()), "m_" <> random()}
    known = Map.put(active(member), :sign_in, "reader")

    task = Task.async(fn -> ChannelLiveSocket.init({@origin, id(), session, nil}) end)
    for key <- [session, "reader"], do: answer(%{"op" => "auth", "session" => key}, known)
    {:push, _, state} = Task.await(task)
    assert :sys.get_state(UnreadFeed).sockets == %{}
    assert {:ok, ^state} = ChannelLiveSocket.handle_in({~s({"op":"unread"}), opcode: :text}, state)
    assert :sys.get_state(UnreadFeed).sockets == %{self() => {{@origin, id()}, "reader", member}}

    notice = {:unread, "general", "msg-7"}
    assert {:push, [{:text, frame}], ^state} = ChannelLiveSocket.handle_info(notice, state)
    assert Jason.decode!(frame) == %{"op" => "unread", "channel" => "general", "message" => "msg-7"}

    watched = %{state | watch: %{state.watch | channel: "general", answer: false}}
    assert {:ok, ^watched} = ChannelLiveSocket.handle_info(notice, watched)
    assert {:push, _, _} = ChannelLiveSocket.handle_info({:unread, "news", "msg-8"}, watched)
    # The first history read may be older than this message.
    asking = %{state | watch: %{state.watch | channel: "general", answer: true}}
    assert {:push, _, _} = ChannelLiveSocket.handle_info(notice, asking)

    assert {:ok, mentions} = ChannelLiveSocket.handle_in({~s({"op":"unread","mentions":true}), opcode: :text}, state)
    assert {:push, [{:text, counted}], ^mentions} = ChannelLiveSocket.handle_info({:unread, "general", "msg-7", 2}, mentions)
    assert Jason.decode!(counted) == Map.put(Jason.decode!(frame), "mentions", 2)
    assert {:push, [{:text, ^frame}], ^state} = ChannelLiveSocket.handle_info({:unread, "general", "msg-7", 2}, state)
    asking = Map.put(asking, :unread_mentions, true)
    assert {:ok, ^asking} = ChannelLiveSocket.handle_info({:unread, "general", "msg-7", 2}, asking)
    assert {:ok, ^asking} = ChannelLiveSocket.handle_info(notice, asking)

    assert {:ok, ^state} = ChannelLiveSocket.handle_in({~s({"op":"unread"}), opcode: :text}, mentions)
    assert :sys.get_state(UnreadFeed).sockets == %{self() => {{@origin, id()}, "reader", member}}

    assert {:stop, :normal, 1008, _} = ChannelLiveSocket.handle_in({~s({"op":"unread","channel":"general"}), opcode: :text}, state)
  end
end
