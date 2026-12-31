defmodule Intercord.Gateway.Member.PollsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberStore, UnreadFeed}

  @origin "https://intercord.test"
  @created "2026-01-02T03:04:05.000Z"
  @ends "2026-01-03T03:04:05.000Z"
  @question "Which <@123>?"
  @create %{
    "nonce" => "new",
    "question" => @question,
    "answers" => [%{"text" => "First", "emoji" => "👍"}, %{"text" => "Second"}]
  }

  setup do
    for feature <- [:polls, :pins] do
      :persistent_term.put({MemberStore, feature}, true)
      on_exit(fn -> :persistent_term.erase({MemberStore, feature}) end)
    end

    # No test waits for this timer. `told/0` stands in for it.
    Application.put_env(:gateway, :poll_update_ms, 3_600_000)
    on_exit(fn -> Application.delete_env(:gateway, :poll_update_ms) end)
    token = random()
    %{token: token, session: sha(token), member: "m_" <> random()}
  end

  # The feed answers after everything that it was told before, so these need no
  # time limits.
  defp pending do
    get_in(:sys.get_state(LiveFeed), [{:catalog, {@origin, id()}}, :poll_updates]) || %{}
  end

  defp told do
    send(LiveFeed, {:poll_update, {@origin, id()}, "general"})
    assert pending() == %{}
    kinds()
  end

  # The kinds of the notices so far.
  defp kinds do
    :sys.get_state(LiveFeed)
    receive do: ({:message, "general", kind} -> [kind | kinds()]), after: (0 -> [])
  end

  defp url(suffix), do: community() <> "/channels/general" <> suffix

  defp call(ctx, method, path, payload) do
    body = if is_map(payload), do: Jason.encode!(payload), else: payload
    dispatch(auth(ctx.token), @endpoint, method, url(path), body)
  end

  defp reply(ctx, method, path, payload, expected, result) do
    task = Task.async(fn -> call(ctx, method, path, payload) end)
    answer(Map.merge(expected, %{"session" => ctx.session, "channel" => "general"}), result)
    Task.await(task)
  end

  defp poll(voted \\ false) do
    %{
      "question" => @question,
      "multiple" => false,
      "endsAt" => @ends,
      "ended" => false,
      "voters" => if(voted, do: 1, else: 0),
      "answers" => [
        %{
          "id" => 1,
          "text" => "First",
          "emoji" => "👍",
          "count" => if(voted, do: 1, else: 0),
          "me" => voted
        },
        %{"id" => 2, "text" => "Second", "count" => 0, "me" => false}
      ]
    }
  end

  defp message(ctx, time \\ @created),
    do: %{"id" => "msg-1", "authorId" => ctx.member, "content" => @question, "createdAt" => time}

  defp create(ctx, result, fields \\ @create) do
    task = Task.async(fn -> call(ctx, :post, "/polls", fields) end)
    answer(%{"op" => "auth", "session" => ctx.session}, active(ctx.member))
    command = fields |> Map.put_new("hours", 24) |> Map.put_new("multiple", false)

    answer(
      Map.merge(command, %{
        "op" => "poll_create",
        "session" => ctx.session,
        "channel" => "general"
      }),
      result
    )

    Task.await(task)
  end

  test "creation supplies defaults, tells readers, and returns AutoMod's refusal to the author",
       ctx do
    start_supervised!(UnreadFeed)
    scope = {@origin, id()}
    :persistent_term.put({MemberStore, :mention_counts}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :mention_counts}) end)
    reader = sha("poll-reader")
    UnreadFeed.follow_mentions(scope, reader, "m_" <> random())
    :sys.get_state(UnreadFeed)
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    now = DateTime.utc_now() |> DateTime.truncate(:millisecond)

    msg =
      Map.put(message(ctx, DateTime.to_iso8601(now)), "poll", %{
        poll()
        | "endsAt" => now |> DateTime.add(24, :hour) |> DateTime.to_iso8601()
      })

    assert json_response(create(ctx, %{message: msg, replay: false}), 200) == msg

    answer(
      %{
        "op" => "channel_readers",
        "channel" => "general",
        "sessions" => [reader],
        "messages" => %{"from" => "msg-1", "to" => "msg-1"}
      },
      %{allowed: [true], mentions: [0]}
    )

    assert_receive {:unread, "general", "msg-1"}, 5_000
    assert kinds() == ["create"]

    blocked = create(ctx, %{ok: false, error: "blocked", message: "Use another question."})

    assert %{"code" => "automod", "message" => "Use another question."} =
             json_response(blocked, 422)

    assert create(ctx, %{ok: false, error: "conflict"}).status == 409
    assert :sys.get_state(UnreadFeed).number == 1
    assert told() == []
  end

  test "a repeated creation returns the stored spelling of an emoji and counts no mentions again", ctx do
    start_supervised!(UnreadFeed)
    :persistent_term.put({MemberStore, :mention_counts}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :mention_counts}) end)
    reader = sha("poll-reader")
    UnreadFeed.follow_mentions({@origin, id()}, reader, "m_" <> random())
    :sys.get_state(UnreadFeed)

    # Without its variation selector, and as the worker stores and returns it.
    heart = <<0x2764::utf8>>
    asked = %{@create | "answers" => [%{"text" => "First", "emoji" => heart}, %{"text" => "Second"}]}
    [first, second] = poll()["answers"]
    answers = [%{first | "emoji" => heart <> <<0xFE0F::utf8>>}, second]
    now = DateTime.utc_now() |> DateTime.truncate(:millisecond)

    made = fn time, poll ->
      ends = time |> DateTime.add(24, :hour) |> DateTime.to_iso8601()
      Map.put(message(ctx, DateTime.to_iso8601(time)), "poll", %{poll | "endsAt" => ends})
    end

    msg = made.(now, %{poll() | "answers" => answers})
    readers = %{"op" => "channel_readers", "channel" => "general", "sessions" => [reader]}
    assert json_response(create(ctx, %{message: msg, replay: false}, asked), 200) == msg
    span = %{"from" => "msg-1", "to" => "msg-1"}
    answer(Map.put(readers, "messages", span), %{allowed: [true], mentions: [0]})

    # Somebody has voted meanwhile, which only a repeated request may show.
    voted = made.(now, %{poll() | "answers" => [%{hd(answers) | "count" => 1}, second], "voters" => 1})
    assert create(ctx, %{message: voted, replay: false}, asked).status == 503
    assert json_response(create(ctx, %{message: voted, replay: true}, asked), 200) == voted
    answer(readers, %{allowed: [true]})

    # Nor does one from more than a minute ago, after the feed has forgotten the channel.
    stop_supervised!(UnreadFeed)
    start_supervised!(UnreadFeed)
    UnreadFeed.follow_mentions({@origin, id()}, reader, "m_" <> random())
    :sys.get_state(UnreadFeed)
    old = made.(DateTime.add(now, -61, :second), %{poll() | "answers" => answers})
    assert json_response(create(ctx, %{message: old, replay: true}, asked), 200) == old
    answer(readers, %{allowed: [true]})

    # Another text, or an emoji that is missing or that nobody chose, is not this poll.
    for wrong <- [
          [%{hd(answers) | "text" => "Other"}, second],
          [Map.delete(hd(answers), "emoji"), second],
          [hd(answers), Map.put(second, "emoji", "👍")],
          [%{hd(answers) | "emoji" => "👎"}, second],
          [hd(answers)]
        ] do
      other = made.(now, %{poll() | "answers" => wrong})
      assert create(ctx, %{message: other, replay: false}, asked).status == 503
    end
  end

  test "an emoji may come back in another spelling, but not as another one", ctx do
    [first, second] = poll()["answers"]

    ask = fn asked, stored ->
      answers = for {answer, emoji} <- Enum.zip([first, second], stored), do: Map.put(answer, "emoji", emoji)
      wanted = for {text, emoji} <- Enum.zip(["First", "Second"], asked), do: %{"text" => text, "emoji" => emoji}
      msg = Map.put(message(ctx), "poll", %{poll() | "answers" => answers})
      create(ctx, %{message: msg, replay: false}, %{@create | "answers" => wanted}).status
    end

    # The worker's table gives this couple another skin tone.
    couple = "👨🏼\u200D\u2764\u200D💋\u200D👨🏼"
    assert ask.([couple, "\u2764"], ["👨🏼\u200D\u2764\uFE0F\u200D💋\u200D👨🏻", "\u2764\uFE0F"]) == 200
    assert ask.(["1\uFE0F", "👎"], ["1\uFE0F\u20E3", "👎"]) == 200
    assert ask.(["1\uFE0F", "👎"], ["2\uFE0F\u20E3", "👎"]) == 503
    assert ask.(["👍", "👎"], ["👎", "👍"]) == 503
    assert ask.(["👍", "👎"], ["👍", "👍"]) == 503
  end

  test "the feed tells by itself that a poll changed" do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    # Without the setting of the other tests, and with no limit that a busy machine could miss.
    Application.delete_env(:gateway, :poll_update_ms)
    LiveFeed.publish_poll_update(@origin, id(), "general")
    assert_receive {:message, "general", "update"}, 30_000
    assert told() == []
  end

  test "a socket that closes while a vote waits to be told ends no other", ctx do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    feed = Process.whereis(LiveFeed)
    parent = self()

    other =
      spawn(fn ->
        {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
        send(parent, :listens)
        receive do: (:close -> :ok)
      end)

    assert_receive :listens
    reply = %{changed: true, poll: poll(true)}
    expected = %{"op" => "poll_vote", "message" => "msg-1", "answers" => [1]}
    assert reply(ctx, :put, "/polls/msg-1/vote", %{"answers" => [1]}, expected, reply).status == 200
    monitor = Process.monitor(other)
    send(other, :close)
    assert_receive {:DOWN, ^monitor, :process, _, _}, 5_000

    listens? = fn ->
      listeners = :sys.get_state(LiveFeed)[{:catalog, {@origin, id()}}].listeners
      Enum.any?(listeners, fn {_, {pid, _}} -> pid == other end)
    end

    # The feed has forgotten the socket while the notice still waits.
    assert Enum.any?(1..500, fn _ -> not listens?.() or Process.sleep(10) != :ok end)
    assert Map.keys(pending()) == ["general"]
    assert told() == ["update"]
    assert Process.whereis(LiveFeed) == feed
  end

  test "an answer for another request is unclear, so nobody gets it and watchers look again", ctx do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    msg = Map.put(message(ctx), "poll", poll())

    for wrong <- [
          %{msg | "authorId" => "m_" <> random()},
          %{msg | "content" => "Another question"},
          put_in(msg["poll"]["endsAt"], "2026-01-03T04:04:05.000Z"),
          put_in(msg["poll"]["multiple"], true),
          put_in(msg["poll"]["ended"], true)
        ] do
      assert create(ctx, %{message: wrong, replay: false}).status == 503
      assert kinds() == ["create"]
    end

    assert create(ctx, %{message: msg, replay: false}).status == 200
    assert kinds() == ["create"]

    # A poll that is still open has not been ended.
    expected = %{"op" => "poll_end", "message" => "msg-1"}
    open = %{changed: true, poll: poll()}
    assert reply(ctx, :post, "/polls/msg-1/end", nil, expected, open).status == 503
    assert told() == ["update"]
  end

  test "vote updates are joined, unclear writes also notify, and refusals and no-ops stay quiet",
       ctx do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    vote = fn result ->
      reply(
        ctx,
        :put,
        "/polls/msg-1/vote",
        %{"answers" => [1]},
        %{"op" => "poll_vote", "message" => "msg-1", "answers" => [1]},
        result
      )
    end

    voted = poll(true)

    counted = fn -> assert json_response(vote.(%{changed: true, poll: voted}), 200)["poll"] == voted end
    counted.()
    assert %{"general" => timer} = pending()
    for _ <- 1..4, do: counted.()
    # The others wait for the timer of the first.
    assert pending() == %{"general" => timer}
    assert told() == ["update"]
    assert vote.(%{changed: false, poll: voted}).status == 200
    assert vote.(%{ok: false, error: "conflict"}).status == 409
    assert vote.(%{ok: false, error: "not_found"}).status == 404
    assert told() == []

    assert vote.(%{changed: true, poll: poll()}).status == 503
    assert told() == ["update"]

    ended = %{voted | "ended" => true}

    assert %{"changed" => true, "poll" => ^ended} =
             reply(
               ctx,
               :post,
               "/polls/msg-1/end",
               nil,
               %{"op" => "poll_end", "message" => "msg-1"},
               %{changed: true, poll: ended}
             )
             |> json_response(200)

    assert told() == ["update"]
  end

  test "old workers get no poll commands and malformed requests are refused", ctx do
    :persistent_term.put({MemberStore, :polls}, false)

    for {method, path, body} <- [
          {:post, "/polls", @create},
          {:put, "/polls/msg-1/vote", %{"answers" => []}},
          {:post, "/polls/msg-1/end", nil},
          {:get, "/messages?with=polls", nil}
        ] do
      assert call(ctx, method, path, body).status == 404
    end

    :persistent_term.put({MemberStore, :polls}, true)

    for answers <- [[1, 1], [11], [1.0], "1"] do
      assert call(ctx, :put, "/polls/msg-1/vote", %{"answers" => answers}).status == 422
    end

    assert call(ctx, :post, "/polls/msg-1/end", "{}").status == 400
    assert call(ctx, :put, "/polls/msg-01/vote", %{"answers" => []}).status == 404

    for query <- ~w(polls,polls polls,unknown polls&with=pins) do
      assert call(ctx, :get, "/messages?with=" <> query, nil).status == 400
    end

    refute_received {:"$gen_call", _, _}

    for {flag, expected} <- [
          {%{}, nil},
          {%{messagePolls: 1}, %{"version" => 1}},
          {%{messagePolls: 1.0}, :invalid}
        ] do
      task = Task.async(fn -> get(request(), community()) end)

      answer(
        %{"op" => "ping"},
        Map.merge(%{origin: @origin, communityId: id(), direct: true, messageActions: 1}, flag)
      )

      if expected == :invalid do
        assert Task.await(task).status == 503
      else
        answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
        assert json_response(Task.await(task), 200)["memberPolls"] == expected
      end
    end
  end

  test "pages preserve old bytes, accept mixed extensions and fail closed on damaged polls",
       ctx do
    plain = message(ctx)

    base = %{
      "authors" => [ctx.member],
      "messages" => [plain],
      "nextBefore" => nil,
      "canManage" => false,
      "change" => "0",
      "updated" => [],
      "deleted" => [],
      "reset" => false
    }

    op = %{"op" => "message_page"}
    old = reply(ctx, :get, "/messages", nil, op, base)

    assert response(old, 200) ==
             Jason.encode!(base |> Map.delete("nextBefore") |> Map.put("nextCursor", nil))

    poll = poll(true)
    row = Map.merge(plain, %{"poll" => poll, "pinned" => true})

    for extras <- [["polls", "pins"], ["pins", "polls"]] do
      opts = Map.merge(op, %{"since" => "0", "with" => extras})
      data = Map.merge(base, %{"canPoll" => false, "canPin" => true, "updated" => [row]})

      conn =
        reply(ctx, :get, "/messages?since=0&with=" <> Enum.join(extras, "%2C"), nil, opts, data)

      assert %{"updated" => [^row], "canPoll" => false} = json_response(conn, 200)
    end

    opt_in = &reply(ctx, :get, "/messages?with=polls", nil, Map.put(op, "with", ["polls"]), &1)
    assert opt_in.(base).status == 503
    assert opt_in.(Map.put(base, "canPoll", 1)).status == 503

    assert reply(ctx, :get, "/messages", nil, op, %{
             base
             | "messages" => [Map.put(plain, "poll", poll)]
           }).status == 503

    assert reply(ctx, :get, "/messages", nil, op, Map.put(base, "canPoll", true)).status == 503

    [first, last] = poll["answers"]

    for bad <- [
          %{poll | "answers" => []},
          %{poll | "answers" => List.duplicate(first, 11)},
          %{poll | "answers" => [last]},
          %{poll | "voters" => 2},
          %{poll | "voters" => 1.0},
          %{poll | "answers" => [%{first | "count" => 0}, last]},
          %{poll | "answers" => [%{first | "count" => 2}, last]},
          %{poll | "answers" => [first, %{last | "me" => true}]},
          %{poll | "answers" => [%{first | "emoji" => nil}, last]},
          %{poll | "question" => " "},
          %{poll | "multiple" => 0},
          %{poll | "ended" => nil},
          %{poll | "endsAt" => "tomorrow"},
          Map.put(poll, "extra", true)
        ] do
      bad_page =
        Map.merge(base, %{"canPoll" => true, "messages" => [Map.put(plain, "poll", bad)]})

      assert opt_in.(bad_page).status == 503
    end
  end
end
