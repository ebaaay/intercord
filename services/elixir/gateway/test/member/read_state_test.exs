defmodule Intercord.Gateway.Member.ReadStateTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed, ReadFeed}

  @origin "https://intercord.test"
  # The longest wait before a socket passes a notice on, and some more.
  @notice_ms 2_200

  defp path, do: community() <> "/read-state"

  defp mark(channel \\ "general", message \\ "msg-5", unread \\ false),
    do: %{"channel" => channel, "message" => message, "unread" => unread}

  defp send_marks(token, fields), do: post(auth(token), path(), Jason.encode!(fields))

  test "a member reads their positions" do
    token = random()

    positions = [
      %{"channel" => "general", "message" => "msg-9223372036854775807"},
      %{"channel" => "news", "message" => nil}
    ]

    task = Task.async(fn -> get(auth(token), path()) end)
    answer(%{"op" => "read_state", "session" => sha(token)}, %{revision: 3, positions: positions})
    assert Task.await(task) |> json_response(200) == %{"revision" => 3, "positions" => positions}
  end

  test "mention counts are opt-in and every position has a valid count" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, false)
    on_exit(fn -> :persistent_term.erase(key) end)
    token = random()
    path = path() <> "?mentions=true"
    assert get(auth(token), path).status == 404
    :persistent_term.put(key, true)

    row = %{"channel" => "news", "message" => nil, "mentions" => 100}
    command = %{"op" => "read_state", "session" => sha(token), "mentions" => true}

    for {revision, positions, status} <- [
          {0, [], 200}, {0, [row], 503}, {1, [row], 200}, {1, [row, row], 503},
          {1, [%{row | "mentions" => 101}], 503}, {1, [%{row | "mentions" => 0.0}], 503},
          {1, [Map.delete(row, "mentions")], 200},
          {1, [row, %{"channel" => "general", "message" => "msg-1"}], 503}
        ] do
      task = Task.async(fn -> get(auth(token), path) end)
      answer(command, %{revision: revision, positions: positions})
      response = Task.await(task)
      assert response.status == status
      if status == 200, do: assert(Jason.decode!(response.resp_body) == %{"positions" => positions, "revision" => revision})
    end

    task = Task.async(fn -> get(auth(token), path()) end)
    answer(Map.delete(command, "mentions"), %{revision: 1, positions: [row]})
    assert Task.await(task).status == 503

    marks = [mark()]
    command = %{command | "op" => "mark_read"} |> Map.merge(%{"revision" => 1, "marks" => marks})
    fields = %{revision: 1, marks: marks, mentions: true}
    task = Task.async(fn -> send_marks(token, fields) end)
    answer(command, %{member: "m_" <> random(), sign_in: sha("other"), changed: true, revision: 2, positions: [row]})
    assert json_response(Task.await(task), 200) == %{"revision" => 2, "positions" => [row]}

    bare = Map.delete(row, "mentions")
    task = Task.async(fn -> send_marks(token, fields) end)
    answer(command, %{member: "m_" <> random(), sign_in: sha("other"), changed: true, revision: 2, positions: [bare]})
    assert json_response(Task.await(task), 200) == %{"revision" => 2, "positions" => [bare]}

    task = Task.async(fn -> send_marks(token, fields) end)
    answer(command, %{member: "m_" <> random(), sign_in: "bad", changed: true, revision: 2, positions: [row]})
    assert Task.await(task).status == 503
    refute_received {:"$gen_call", _, _}
  end

  test "marks reach the worker as sent, and only the state comes back" do
    token = random()
    member = "m_" <> random()
    marks = [mark(), mark("news", "msg-2", true)]
    task = Task.async(fn -> send_marks(token, %{revision: 3, marks: marks}) end)

    answer(
      %{"op" => "mark_read", "session" => sha(token), "revision" => 3, "marks" => marks},
      %{
        member: member,
        sign_in: sha("sign-in"),
        changed: true,
        revision: 4,
        positions: [%{channel: "general", message: "msg-5"}]
      }
    )

    assert Task.await(task) |> json_response(200) == %{
             "revision" => 4,
             "positions" => [%{"channel" => "general", "message" => "msg-5"}]
           }
  end

  test "a request that breaks a rule never reaches the worker" do
    token = random()
    assert get(request(), path()).status == 401
    assert post(request(), path(), Jason.encode!(%{revision: 0, marks: [mark()]})).status == 401
    assert get(auth(token), path() <> "?member=m_1").status == 400
    assert get(auth(token), path() <> "/m_" <> random()).status == 404

    for fields <- [
          %{},
          %{revision: 0},
          %{marks: [mark()]},
          %{revision: -1, marks: [mark()]},
          %{revision: 9_007_199_254_740_992, marks: [mark()]},
          %{revision: "0", marks: [mark()]},
          %{revision: 0, marks: []},
          %{revision: 0, marks: mark()},
          %{revision: 0, marks: [mark()], member: "m_" <> random()},
          %{revision: 0, marks: [mark(), mark("general", "msg-6")]},
          %{revision: 0, marks: for(n <- 0..200, do: mark("c#{n}"))},
          %{revision: 0, marks: [Map.delete(mark(), "unread")]},
          %{revision: 0, marks: [Map.put(mark(), "extra", 1)]},
          %{revision: 0, marks: [%{mark() | "unread" => nil}]},
          %{revision: 0, marks: [mark("a/b")]},
          %{revision: 0, marks: [mark(nil)]}
          | for id <- [
                  "",
                  "5",
                  "msg-",
                  "msg-0",
                  "msg-05",
                  "msg-5\n",
                  "msg-9223372036854775808",
                  5,
                  nil
                ] do
              %{revision: 0, marks: [mark("general", id)]}
            end
        ] do
      assert send_marks(token, fields).status == 422, inspect(fields)
    end

    refute_received {:"$gen_call", _, _}
  end

  test "refusals keep their meaning and a strange worker reply is not passed on" do
    token = random()

    for {error, status} <- [{"unauthorized", 401}, {"rate_limited", 429}, {"unavailable", 503}] do
      task = Task.async(fn -> send_marks(token, %{revision: 0, marks: [mark()]}) end)
      {from, _} = command()
      respond(from, %{ok: false, error: error})
      assert Task.await(task).status == status
    end

    good = %{member: "m_" <> random(), sign_in: sha("sign-in"), changed: false, revision: 1, positions: []}

    for bad <- [
          Map.delete(good, :member),
          Map.delete(good, :sign_in),
          %{good | member: "someone"},
          %{good | changed: nil},
          %{good | revision: -1},
          Map.put(good, :extra, 1),
          %{good | positions: [%{channel: "general"}]},
          %{good | positions: [%{channel: "general", message: "msg-0"}]},
          %{good | positions: List.duplicate(%{channel: "general", message: nil}, 2)}
        ] do
      task = Task.async(fn -> send_marks(token, %{revision: 0, marks: [mark()]}) end)
      {from, _} = command()
      respond(from, bad)
      assert Task.await(task).status == 503, inspect(bad)
    end
  end

  test "an unclear mark tells the member's other devices to reread" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    member = "m_" <> random()
    token = random()
    socket = sha("other")
    changer = sha("changer")
    other = device(member, sha(random()), socket)

    task = Task.async(fn -> send_marks(token, %{revision: 0, marks: [mark()], mentions: true}) end)
    {from, %{"op" => "mark_read", "mentions" => true}} = command()
    respond(from, %{ok: false, error: "unknown"})
    {from, %{"op" => "auth", "session" => session}} = command()
    assert session == sha(token)
    respond(from, Map.put(active(member), :sign_in, changer))

    assert Task.await(task).status == 503
    answer(%{"op" => "auth", "session" => socket}, active(member))
    assert_receive {:pushed, ^other, frame}
    assert frame == %{"op" => "reads"}

    task = Task.async(fn -> send_marks(token, %{revision: 0, marks: [mark()]}) end)
    {from, %{"op" => "mark_read"}} = command()
    GenServer.reply(from, nil)
    {from, %{"op" => "auth", "session" => ^session}} = command()
    GenServer.reply(from, :not_sent)
    assert Task.await(task).status == 503
    refute_receive {:pushed, ^other, _}, @notice_ms
  end

  test "a strange answer to a read is a 503 and is not passed on" do
    good = %{revision: 0, positions: []}

    for bad <- [%{}, Map.delete(good, :positions), Map.put(good, :member, "m_1"), %{good | revision: -1}] do
      token = random()
      task = Task.async(fn -> get(auth(token), path()) end)
      answer(%{"op" => "read_state", "session" => sha(token)}, bad)
      reply = Task.await(task)
      assert reply.status == 503, inspect(bad)
      refute reply.resp_body =~ "m_1"
    end
  end

  test "the community says whether it keeps read state" do
    for {reply, expected} <- [{%{}, nil}, {%{readState: 1}, %{"version" => 1}}] do
      task = Task.async(fn -> get(request(), community()) end)
      {from, %{"op" => "ping"}} = command()
      respond(from, Map.merge(%{origin: @origin, communityId: id(), direct: true}, reply))
      {from, %{"op" => "settings"}} = command()
      respond(from, %{name: "Retro", branding: %{version: 1}})
      assert (Task.await(task) |> json_response(200))["readState"] == expected
    end
  end

  # A socket process as the web server runs it. It asks for read notices. The
  # worker knows the device by `sign_in` for as long as it stays signed in.
  defp device(member, session, sign_in, scope \\ {@origin, id()}) do
    parent = self()
    {origin, community} = scope

    pid =
      spawn_link(fn ->
        {:push, _, state} = ChannelLiveSocket.init({origin, community, session, nil})

        {:push, [{:text, first}], state} =
          ChannelLiveSocket.handle_in({~s({"op":"reads"}), opcode: :text}, state)

        send(parent, {:pushed, self(), Jason.decode!(first)})

        Stream.repeatedly(fn -> receive do: (message -> message) end)
        |> Enum.reduce(state, fn message, state ->
          case ChannelLiveSocket.handle_info(message, state) do
            {:ok, state} ->
              state

            {:push, frames, state} ->
              for {:text, text} <- frames,
                  do: send(parent, {:pushed, self(), Jason.decode!(text)})

              state

            {:stop, _, code, state} ->
              send(parent, {:closed, self(), code})
              state
          end
        end)
      end)

    # Only the first check may use the bearer. It can be replaced after that.
    for known <- [session, sign_in, sign_in],
        do: answer(%{"op" => "auth", "session" => known}, %{active(member) | sign_in: sign_in})

    assert_receive {:pushed, ^pid, %{"op" => "reads"} = frame}
    assert map_size(frame) == 1
    pid
  end

  test "only the member's other devices hear of a change, without its content" do
    key = {Intercord.Gateway.MemberStore, :mention_counts}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    {me, token} = {"m_" <> random(), random()}
    # This device has renewed its session since its socket opened, so the mark
    # comes with another bearer than the socket did.
    mine = device(me, sha("old bearer"), sha("mine"))
    other = device(me, sha(random()), sha("other"))
    stranger = device("m_" <> random(), sha(random()), sha("stranger"))
    elsewhere = device(me, sha(random()), sha("elsewhere"), {@origin, "another-community"})

    marking = fn changed ->
      task = Task.async(fn -> send_marks(token, %{revision: 0, marks: [mark()], mentions: true}) end)
      {from, %{"op" => "mark_read", "mentions" => true}} = command()
      respond(from, %{member: me, sign_in: sha("mine"), changed: changed, revision: 1, positions: [%{channel: "general", message: "msg-5"}]})
      assert Task.await(task).status == 200
    end

    marking.(true)
    # The other device's session is checked again before anything is sent.
    answer(%{"op" => "auth", "session" => sha("other")}, active(me))
    assert_receive {:pushed, ^other, frame}
    assert frame == %{"op" => "reads"}

    marking.(false)
    refute_receive {:"$gen_call", _, _}, @notice_ms
    refute_received {:pushed, _, _}
    for pid <- [mine, stranger, elsewhere], do: assert(Process.alive?(pid))

    # A session that has ended learns nothing more.
    marking.(true)
    {from, %{"op" => "auth"}} = command()
    respond(from, %{ok: false, error: "unauthorized"})
    assert_receive {:closed, ^other, 1008}
    refute_received {:pushed, _, _}
  end

  # Each notice costs a check by the one storage worker. A member can have many
  # sockets and repeat a mark, so that must not grow with the number of changes.
  test "many changes together cost each device one check" do
    me = "m_" <> random()
    others = for name <- ["first", "second"], do: device(me, sha(random()), sha(name))
    for _ <- 1..50, do: ReadFeed.publish({@origin, id()}, me, "changer")
    refute_receive {:"$gen_call", _, _}, 500

    asked =
      for _ <- others do
        {from, %{"op" => "auth", "session" => session}} = command()
        respond(from, active(me))
        session
      end

    assert Enum.sort(asked) == Enum.sort([sha("first"), sha("second")])
    for pid <- others, do: assert_receive({:pushed, ^pid, %{"op" => "reads"}})
    refute_receive {:"$gen_call", _, _}, @notice_ms

    # A later change is announced again.
    ReadFeed.publish({@origin, id()}, me, sha("first"))
    answer(%{"op" => "auth", "session" => sha("second")}, active(me))
    assert_receive {:pushed, _, %{"op" => "reads"}}
  end

  test "asking twice does not double the notices, and a busy worker is asked again" do
    session = sha(random())
    member = "m_" <> random()
    scope = {@origin, id()}

    tasks =
      Task.async(fn ->
        for _ <- 1..2, do: :ok = ReadFeed.subscribe(scope, session)
        ReadFeed.publish(scope, member, "another")
        assert_receive {:reads, "another"}
        refute_receive {:reads, _}, 20
      end)

    for _ <- 1..2, do: answer(%{"op" => "auth", "session" => session}, active(member))
    Task.await(tasks)

    state = %{
      origin: @origin,
      community: id(),
      sign_in: session,
      epoch: "e",
      seq: 0,
      monitor: make_ref()
    }

    ask = fn reply ->
      task =
        Task.async(fn ->
          result = ChannelLiveSocket.handle_info(:follow_reads, state)
          if match?({:ok, _}, result), do: assert_receive(:follow_reads, 2_000)
          result
        end)

      {from, _} = command()
      respond(from, reply)
      Task.await(task)
    end

    assert {:ok, ^state} = ask.(%{ok: false, error: "unavailable"})
    assert {:stop, :normal, 1008, ^state} = ask.(%{ok: false, error: "unauthorized"})
  end

  # An older client closes on a frame that it does not know.
  test "a socket that did not ask hears of no change" do
    {me, session} = {"m_" <> random(), sha(random())}
    parent = self()

    spawn_link(fn ->
      {:push, _, _} = ChannelLiveSocket.init({@origin, id(), session, nil})
      send(parent, :connected)

      receive do
        message -> send(parent, {:heard, message})
      after
        200 -> send(parent, :silence)
      end
    end)

    for known <- [session, sha(me)], do: answer(%{"op" => "auth", "session" => known}, active(me))
    assert_receive :connected
    ReadFeed.publish({@origin, id()}, me, "another")
    assert_receive :silence, 1_000
    refute_received {:heard, _}
  end

  test "a socket that did not ask gets no frame, and members are not told to reload" do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    token = random()
    task = Task.async(fn -> send_marks(token, %{revision: 0, marks: [mark()]}) end)
    {from, _} = command()
    respond(from, %{member: "m_" <> random(), sign_in: "s", changed: true, revision: 1, positions: []})
    assert Task.await(task).status == 200
    :sys.get_state(LiveFeed)
    refute_received {:live, _}
    refute_received {:reads, _}
  end
end
