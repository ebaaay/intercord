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
  defp follower(sign_in, member \\ "m_" <> random(), scope \\ {@origin, id()}) do
    parent = self()

    pid =
      spawn_link(fn ->
        UnreadFeed.follow(scope, sign_in, member)
        send(parent, {:follows, self()})
        for message <- Stream.repeatedly(fn -> receive do: (message -> message) end), do: send(parent, {:heard, self(), message})
      end)

    assert_receive {:follows, ^pid}
    pid
  end

  defp publish(channel, message, author \\ "m_author", scope \\ {@origin, id()}),
    do: UnreadFeed.publish(scope, channel, message, author)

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
    follower("reader")
    path = community() <> "/channels/general/messages"

    for {reply, told} <- [{%{ok: false, error: "denied"}, false}, {:stored, true}] do
      task = Task.async(fn -> post(auth(token), path, Jason.encode!(%{content: "Hi", nonce: "n-1"})) end)
      answer(%{"op" => "auth", "session" => sha(token)}, active(member))
      {from, %{"op" => "post"}} = command()
      message = %{id: "msg-9", authorId: member, content: "Hi", createdAt: "2026-01-02T03:04:05.000Z"}
      respond(from, if(told, do: %{message: message, replay: false}, else: reply))
      Task.await(task)
      if told, do: assert({_, ["reader"]} = asked("general")), else: refute_receive({:"$gen_call", _, _}, 100)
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

    assert {:stop, :normal, 1008, _} = ChannelLiveSocket.handle_in({~s({"op":"unread","channel":"general"}), opcode: :text}, state)
  end
end
