defmodule Intercord.Gateway.Member.ReactionsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberHistory}
  alias Intercord.Gateway.Member.Reactions

  @origin "https://intercord.test"
  @vectors Path.expand("../../../../storage-mongo/tests/reaction-emoji.json", __DIR__)
  @thumb "👍"

  setup do
    token = random()
    %{token: token, session: sha(token), me: "m_" <> random()}
  end

  defp path(suffix), do: community() <> "/channels/general/messages/msg-5/reactions" <> suffix
  defp encoded(emoji), do: URI.encode(emoji, &URI.char_unreserved?/1)
  defp seen(emoji, count, me), do: %{"emoji" => emoji, "count" => count, "me" => me}

  defp ask(%{token: token, session: session}, method, path, body, command, reply) do
    task = Task.async(fn -> dispatch(auth(token), @endpoint, method, path, body && Jason.encode!(body)) end)
    answer(Map.merge(command, %{"session" => session, "channel" => "general", "message" => "msg-5"}), reply)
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

  test "emoji have the form that the worker and the client expect" do
    vectors = @vectors |> File.read!() |> Jason.decode!()
    for emoji <- List.flatten(vectors["accepted"]) ++ vectors["unknown"], do: assert(Reactions.valid_emoji?(emoji), emoji)
    for text <- vectors["malformed"] ++ [nil, 1, <<255>>], do: refute(Reactions.valid_emoji?(text), inspect(text))
  end

  test "every write reaches the worker as one command and returns the reactions", context do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    member = "m_" <> random()
    heart = "❤️"
    own = &%{"op" => "react", "emoji" => &1, "reacted" => &2}
    remove = &Map.merge(%{"op" => "reactions_remove", "nonce" => "n"}, &1)
    nonce = %{"nonce" => "n"}
    list = [seen(@thumb, 2, true), seen(heart, 9_007_199_254_740_991, false)]

    for {method, suffix, body, command} <- [
          {:put, "/" <> encoded(@thumb) <> "/@me", nil, own.(@thumb, true)},
          # Clients encode differently. The worker gets the same text.
          {:put, "/1%ef%b8%8f%E2%83%A3/@me", nil, own.("1️⃣", true)},
          {:put, "/*%EF%B8%8F%E2%83%A3/@me", nil, own.("*️⃣", true)},
          {:delete, "/" <> encoded(heart) <> "/@me", nil, own.(heart, false)},
          {:delete, "/#{encoded(heart)}/#{member}", nonce, remove.(%{"emoji" => heart, "member" => member})},
          {:delete, "/" <> encoded(heart), nonce, remove.(%{"emoji" => heart})},
          {:delete, "", nonce, remove.(%{})}
        ] do
      label = "#{method} #{suffix}"
      response = ask(context, method, path(suffix), body, command, %{changed: true, reactions: list})
      assert json_response(response, 200) == %{"reactions" => list}, label
      assert announced() == {"general", "update"}, label

      # Nothing changed, so nobody reads the channel again.
      response = ask(context, method, path(suffix), body, command, %{changed: false, reactions: []})
      assert json_response(response, 200) == %{"reactions" => []}, label
      assert announced() == nil, label

      for {error, status} <- [
            {"unauthorized", 401},
            {"denied", 403},
            {"not_found", 404},
            {"conflict", 409},
            {"invalid", 422},
            {"rate_limited", 429},
            {"unavailable", 503}
          ] do
        assert ask(context, method, path(suffix), body, command, %{ok: false, error: error}).status == status
        assert announced() == nil, "#{label} #{error}"
      end

      # It may have been saved.
      assert ask(context, method, path(suffix), body, command, %{ok: false, error: "unknown"}).status == 503
      assert announced() == {"general", "update"}, label
    end

    limited = %{ok: false, error: "rate_limited", retryAfterMs: 400, slowmode: false}
    response = ask(context, :put, path("/#{encoded(@thumb)}/@me"), nil, own.(@thumb, true), limited)
    assert json_response(response, 429) == %{"error" => "Too Many Requests", "retryAfterMs" => 400, "reason" => "burst"}
  end

  test "an answer that makes no sense is not passed on", context do
    command = %{"op" => "react", "emoji" => @thumb, "reacted" => true}
    good = seen(@thumb, 1, true)
    many = for n <- 0..20, do: seen(<<0x1F347 + n::utf8>>, 1, false)

    for {reactions, status} <- [
          {Enum.take(many, 20), 200},
          {many, 503},
          {[good, good], 503},
          {[%{good | "count" => 0}], 503},
          {[%{good | "count" => 1.0}], 503},
          {[%{good | "count" => 9_007_199_254_740_992}], 503},
          {[%{good | "me" => 1}], 503},
          {[%{good | "emoji" => "a"}], 503},
          {[Map.put(good, "members", [])], 503},
          {[Map.delete(good, "me")], 503},
          {%{}, 503},
          {nil, 503}
        ] do
      reply = %{changed: true, reactions: reactions}
      assert ask(context, :put, path("/#{encoded(@thumb)}/@me"), nil, command, reply).status == status, inspect(reactions)
    end

    for reply <- [%{reactions: [good]}, %{changed: 1, reactions: [good]}, %{changed: true, reactions: [good], id: "msg-5"}] do
      assert ask(context, :put, path("/#{encoded(@thumb)}/@me"), nil, command, reply).status == 503
    end
  end

  test "who reacted comes in pages", %{me: me} = context do
    command = %{"op" => "reactors", "emoji" => @thumb}
    people = Enum.sort(for _ <- 1..100, do: "m_" <> random())
    page = &ask(context, :get, path("/" <> encoded(@thumb) <> &1), nil, Map.merge(command, &2), &3)
    assert json_response(page.("", %{}, %{members: people, more: true}), 200) == %{"members" => people, "more" => true}
    assert json_response(page.("", %{}, %{members: [], more: false}), 200) == %{"members" => [], "more" => false}
    [first | rest] = people
    after_first = "?after=" <> first
    assert page.(after_first, %{"after" => first}, %{members: rest, more: false}).status == 200

    for {query, extra, reply} <- [
          {after_first, %{"after" => first}, %{members: people, more: false}},
          {"", %{}, %{members: rest, more: true}},
          {"", %{}, %{members: Enum.reverse(people), more: false}},
          {"", %{}, %{members: [me, me], more: false}},
          {"", %{}, %{members: people ++ ["m_" <> String.duplicate("z", 43)], more: false}},
          {"", %{}, %{members: ["bob"], more: false}},
          {"", %{}, %{members: people}},
          {"", %{}, %{members: people, more: false, count: 100}}
        ] do
      assert page.(query, extra, reply).status == 503
    end

    for {error, status} <- [{"unauthorized", 401}, {"denied", 403}, {"not_found", 404}] do
      assert page.("", %{}, %{ok: false, error: error}).status == status
    end
  end

  test "malformed requests never reach the worker", %{token: token, me: me} do
    thumb = "/" <> encoded(@thumb)
    messages = community() <> "/channels/general/messages/"

    for {method, path, body, status} <- [
          {:put, path("/a/@me"), nil, 422},
          {:put, path("/%F0%9F%91/@me"), nil, 422},
          {:put, path("/%ZZ/@me"), nil, 422},
          {:put, path("//@me"), nil, 422},
          {:put, path(thumb <> encoded(@thumb) <> "/@me"), nil, 422},
          {:put, path(thumb <> "/" <> me), %{nonce: "n"}, 404},
          {:put, path(thumb), nil, 404},
          {:post, path(thumb <> "/@me"), nil, 404},
          {:delete, path(thumb <> "/bob"), %{nonce: "n"}, 422},
          {:delete, path(thumb <> "/@you"), %{nonce: "n"}, 422},
          {:delete, path(thumb <> "/" <> me), %{}, 422},
          {:delete, path(thumb), %{nonce: ""}, 422},
          {:delete, path(""), %{nonce: "n", reason: "x"}, 422},
          {:delete, path(thumb <> "/@me/x"), nil, 404},
          {:get, path(""), nil, 404},
          {:get, path(thumb <> "/@me"), nil, 404},
          {:get, path(thumb <> "?after=bob"), nil, 400},
          {:get, path(thumb <> "?after=#{me}&after=#{me}"), nil, 400},
          {:get, path(thumb <> "?limit=5"), nil, 400},
          {:put, path(thumb <> "/@me?x=1"), nil, 400},
          {:put, messages <> "msg-0/reactions" <> thumb <> "/@me", nil, 404},
          {:get, messages <> "5/reactions" <> thumb, nil, 404},
          {:put, community() <> "/channels/gen%20eral/messages/msg-5/reactions" <> thumb <> "/@me", nil, 404}
        ] do
      response = dispatch(auth(token), @endpoint, method, path, body && Jason.encode!(body))
      assert response.status == status, inspect({method, path})
    end

    for {method, suffix} <- [{:put, thumb <> "/@me"}, {:delete, ""}, {:get, thumb}] do
      assert dispatch(request(), @endpoint, method, path(suffix), nil).status == 401
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a page has reactions only for a client that asks", %{token: token, session: session, me: me, config: config} do
    message = %{"id" => "msg-5", "authorId" => me, "content" => "text", "createdAt" => "2026-01-02T03:04:05.000Z"}
    list = [seen(@thumb, 2, true)]
    with_list = Map.put(message, "reactions", list)

    reply = %{
      "authors" => [me],
      "messages" => [with_list],
      "nextBefore" => nil,
      "canManage" => false,
      "change" => "0",
      "updated" => [],
      "deleted" => [],
      "reset" => false
    }

    page = fn query, extra, reply ->
      task = Task.async(fn -> get(auth(token), community() <> "/channels/general/messages" <> query) end)
      answer(Map.merge(%{"op" => "message_page", "session" => session, "channel" => "general"}, extra), reply)
      Task.await(task)
    end

    asked = %{"with" => ["reactions"]}
    assert json_response(page.("?with=reactions", asked, reply), 200)["messages"] == [with_list]
    assert page.("?with=reactions", asked, %{reply | "messages" => [message]}).status == 200
    changed = %{reply | "updated" => [%{with_list | "id" => "msg-2"}]}
    cursor = MemberHistory.encode(9, config, "general")
    all = %{"with" => ["reactions"], "since" => "4.ab", "before" => 9}
    assert page.("?since=4.ab&with=reactions&cursor=" <> cursor, all, changed).status == 200

    for bad <- [[], [%{seen(@thumb, 2, true) | "count" => 0}], nil] do
      assert page.("?with=reactions", asked, %{reply | "messages" => [%{with_list | "reactions" => bad}]}).status == 503
    end

    # Nobody asked, so an older client would refuse the page.
    assert page.("", %{}, reply).status == 503

    for query <- ~w(?with= ?with=pins ?with=reactions,pins ?with=reactions&with=reactions) do
      assert get(auth(token), community() <> "/channels/general/messages" <> query).status == 400, query
    end

    refute_received {:"$gen_call", _, _}
  end

  test "the host offers this only with a worker that has it" do
    base = %{origin: @origin, communityId: id(), direct: true, historyPagination: 1, messageActions: 1}

    for {ping, expected} <- [
          {base, nil},
          {Map.put(base, :messageReactions, 1), %{"version" => 1}},
          {Map.put(base, :messageReactions, 2), :invalid},
          {base |> Map.put(:messageReactions, 1) |> Map.delete(:messageActions), :invalid}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, ping)

      if expected == :invalid do
        assert Task.await(task).status == 503
      else
        answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
        assert json_response(Task.await(task), 200)["memberMessageReactions"] == expected
      end
    end
  end
end
