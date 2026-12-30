defmodule Intercord.Gateway.Member.SearchTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  import ExUnit.CaptureLog
  alias Intercord.Gateway.{MemberProof, SearchLimit}

  @time "2026-12-30T12:00:00.000Z"
  @at 1_798_632_000_000

  setup do
    start_supervised!({SearchLimit, []})
    :ok
  end

  test "only a valid member POST body can reach the worker" do
    assert dispatch(request(), @endpoint, "POST", path(), "{}").status == 401
    assert dispatch(auth(random()), @endpoint, "GET", path()).status == 404

    assert dispatch(auth(random()), @endpoint, "POST", path() <> "?content=private", "{}").status ==
             400

    for bad <- [
          %{},
          %{"content" => nil},
          %{"content" => 3},
          %{"content" => " \t "},
          %{"content" => "bad\0"},
          %{"content" => String.duplicate("猫", 1025)},
          %{"content" => "apple", "author" => "@name"},
          %{"author" => person(), "channel" => nil},
          %{"content" => "apple", "limit" => 25},
          %{"content" => "apple", "channel" => "a b"}
        ] do
      assert submit(random(), bad).status == 422
    end

    for {key, value} <- [
          {"at", -1},
          {"at", "10"},
          {"at", 9_223_372_036_854_775_808},
          {"channel", ""},
          {"message", "msg-01"},
          {"extra", true}
        ] do
      assert submit(random(), %{"content" => "apple", "before" => Map.put(place(), key, value)}).status ==
               422
    end

    assert submit(random(), %{"content" => "apple", "before" => nil}).status == 422
    refute_received {:"$gen_call", _, _}

    bearer = random()
    task = Task.async(fn -> submit(bearer, %{"content" => "apple"}) end)
    answer(%{"op" => "auth", "session" => MemberProof.digest(bearer)}, %{active: false})
    assert Task.await(task).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "metadata and route only offer search on a capable worker", %{config: config} do
    for version <- [nil, 1] do
      task = Task.async(fn -> dispatch(request(), @endpoint, "GET", community()) end)
      answer(%{"op" => "ping"}, ping(config, version))
      answer(%{"op" => "settings"}, %{name: "Arcade", branding: %{version: 1}})
      metadata = Task.await(task) |> json_response(200)
      assert metadata["memberSearch"] == if(version == 1, do: %{"version" => 1})

      if is_nil(version) do
        task = begin_search(random(), person(), %{"content" => "apple"}, config, version)
        assert Task.await(task).status == 404
        refute_received {:"$gen_call", _, _}
      end
    end

    task = begin_search(random(), person(), %{"content" => "apple"}, config, "1")
    assert Task.await(task).status == 503
    refute_received {:"$gen_call", _, _}
  end

  test "rejects a search capability from a different host or community", %{config: config} do
    for wrong <- [%{config | origin: "https://other.test"}, %{config | community: "other"}] do
      task = begin_search(random(), person(), %{"content" => "apple"}, wrong, 1)
      assert Task.await(task).status == 503
      refute_received {:"$gen_call", _, _}
    end
  end

  test "validates full pages, tied timestamps and the upper query and total bounds", %{
    config: config
  } do
    author = person()
    fields = %{"content" => String.duplicate("猫", 1024)}
    tied = [hit(author, "msg-24"), Map.put(hit(author, "msg-24"), "channel", "other")]
    rows = tied ++ Enum.map(23..1//-1, &hit(author, "msg-#{&1}"))
    page = %{"messages" => rows, "total" => 2000, "atLeast" => true, "next" => place("msg-1")}
    assert search(fields, page, config) |> json_response(200) == page

    for bad <- [
          %{"messages" => [hit(author, "msg-25") | rows], "total" => 26},
          %{"atLeast" => false, "next" => nil},
          %{"next" => place("msg-2")},
          %{"next" => %{"at" => @at - 1, "channel" => "general", "message" => "msg-1"}},
          %{"messages" => Enum.reverse(tied) ++ Enum.drop(rows, 2)}
        ] do
      assert search(fields, Map.merge(page, bad), config).status == 503
    end
  end

  test "the limiter expires at ten seconds and sweeps only ended windows" do
    # Freeze the server's clock to check the exact boundary without sleeping.
    now = 42_000

    state = %{
      "active" => [now - 1000, now - 2000, now - 3000, now - 4000, now - 9999],
      "edge" => [now - 1000, now - 2000, now - 3000, now - 4000, now - 10_000],
      "expired" => [now - 10_000]
    }

    assert {:reply, {:error, {:rate_limited, 1, false}}, ^state} =
             SearchLimit.handle_call({:take, "active"}, self(), state, now)

    assert {:reply, :ok, %{"edge" => [^now | _]}} =
             SearchLimit.handle_call({:take, "edge"}, self(), state, now)

    assert {:noreply, clean} = SearchLimit.sweep(state, now)
    assert clean == Map.delete(state, "expired")
  end

  test "forwards filters and pages, keeps the words out of logs, and gives the same channel refusal",
       %{config: config} do
    author = person()

    fields = %{
      "content" => "private-example-words",
      "author" => author,
      "channel" => "general",
      "before" => place("msg-5")
    }

    page = %{
      "messages" => [hit(author, "msg-4"), hit(author, "msg-3")],
      "total" => 2,
      "atLeast" => true,
      "next" => place("msg-2")
    }

    log = capture_log(fn -> assert search(fields, page, config) |> json_response(200) == page end)
    refute log =~ fields["content"]

    empty = %{"messages" => [], "total" => 0, "atLeast" => true, "next" => place("msg-1")}

    assert search(Map.put(fields, "before", page["next"]), empty, config) |> json_response(200) ==
             empty

    denied =
      Enum.map(["hidden", "missing"], fn channel ->
        search(%{"channel" => channel, "author" => author}, %{ok: false, error: "denied"}, config)
        |> json_response(403)
      end)

    assert [same, same] = denied

    over =
      search(
        %{"content" => "a b c d e f g h i j k"},
        %{ok: false, error: "search_too_many_words"},
        config
      )

    assert %{"code" => "search_too_many_words", "error" => message} = json_response(over, 422)
    assert message =~ "ten different words"
  end

  test "fails closed on malformed hits, totals, or cursors", %{config: config} do
    author = person()
    fields = %{"author" => author, "channel" => "general", "before" => place("msg-5")}
    first = hit(author, "msg-3")
    page = %{"messages" => [first], "total" => 1, "atLeast" => true, "next" => place("msg-2")}

    for bad <- [
          %{"unexpected" => true},
          %{"total" => 0},
          %{"total" => 2001},
          %{"total" => 1.0},
          %{"atLeast" => "true"},
          %{"atLeast" => false},
          %{"next" => nil},
          %{"next" => place("msg-4")},
          %{"next" => Map.put(place("msg-2"), "channel", "hidden")},
          %{"next" => Map.put(place("msg-2"), "at", "time")},
          %{"messages" => [Map.put(first, "channel", "hidden")]},
          %{"messages" => [Map.put(first, "secret", "value")]},
          %{"messages" => [hit(person(), "msg-3")]},
          %{"messages" => [hit(author, "msg-5")]},
          %{"messages" => [first, first], "total" => 2},
          %{"messages" => [hit(author, "msg-2"), first], "total" => 2}
        ] do
      assert search(fields, Map.merge(page, bad), config).status == 503, inspect(bad)
    end
  end

  test "five searches per member across sessions, then Discord's 429 until the window expires",
       %{config: config} do
    member = person()
    fields = %{"content" => "apple"}
    page = %{"messages" => [], "total" => 0, "atLeast" => false, "next" => nil}
    for _ <- 1..5, do: assert(search(fields, page, config, member).status == 200)

    task = authenticate(random(), member, fields)
    limited = Task.await(task)

    assert %{"retry_after" => wait, "global" => false, "message" => "You are being rate limited."} =
             json_response(limited, 429)

    assert wait > 0 and wait <= 10
    assert get_resp_header(limited, "retry-after") == [Integer.to_string(ceil(wait))]
    refute_received {:"$gen_call", _, _}

    assert search(fields, page, config).status == 200

    :sys.replace_state(SearchLimit, fn state ->
      Map.update!(
        state,
        {config.origin, config.community, member},
        &Enum.map(&1, fn time -> time - 10_000 end)
      )
    end)

    assert search(fields, page, config, member).status == 200
  end

  defp path, do: community() <> "/search"
  defp person, do: "m_" <> random()

  defp place(id \\ "msg-3"), do: %{"at" => @at, "channel" => "general", "message" => id}

  defp hit(author, id),
    do: %{
      "channel" => "general",
      "id" => id,
      "authorId" => author,
      "content" => "apple",
      "createdAt" => @time
    }

  defp submit(token, fields),
    do: dispatch(auth(token), @endpoint, "POST", path(), Jason.encode!(fields))

  defp ping(config, version) do
    reply = %{origin: config.origin, communityId: config.community, direct: false}
    if version, do: Map.put(reply, :messageSearch, version), else: reply
  end

  defp begin_search(token, member, fields, config, version) do
    task = authenticate(token, member, fields)
    answer(%{"op" => "ping"}, ping(config, version))
    task
  end

  defp authenticate(token, member, fields) do
    task = Task.async(fn -> submit(token, fields) end)
    answer(%{"op" => "auth", "session" => MemberProof.digest(token)}, active(member))
    task
  end

  defp search(fields, reply, config, member \\ person()) do
    token = random()
    task = begin_search(token, member, fields, config, 1)
    answer(Map.merge(fields, %{"op" => "search", "session" => MemberProof.digest(token)}), reply)
    Task.await(task)
  end
end
