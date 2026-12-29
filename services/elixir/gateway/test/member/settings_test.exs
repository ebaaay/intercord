defmodule Intercord.Gateway.Member.SettingsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.LiveFeed

  @origin "https://intercord.test"
  # Stored before the rules for saving, so it is sent back as it is.
  @from %{"name" => "Retro\u200B ", "description" => nil, "direct" => true}
  @change %{revision: 4, from: @from, name: "Arcade", description: "Classic games", direct: false, request_id: "req-1"}

  defp save(token, body), do: Task.async(fn -> put(auth(token), community() <> "/settings", Jason.encode!(body)) end)
  defp read(token), do: Task.async(fn -> get(auth(token), community() <> "/settings") end)

  defp told? do
    :sys.get_state(LiveFeed)

    receive do
      {:live, %{kind: "update"}} -> true
    after
      0 -> false
    end
  end

  test "a save sends the exact command and tells connected members" do
    token = random()
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    sent = %{
      "op" => "update_settings",
      "session" => sha(token),
      "revision" => 4,
      "from" => @from,
      "name" => "Arcade",
      "description" => "Classic games",
      "direct" => false,
      "request_id" => "req-1"
    }

    # A repeated request wrote nothing, so there is nothing to tell again.
    for retry <- [false, true] do
      task = save(token, @change)
      answer(sent, %{revision: 5, retry: retry})
      assert json_response(Task.await(task), 200) == %{"revision" => 5, "retry" => retry}
      assert told?() == not retry
    end

    # Nothing changed, so there is nothing to tell.
    task = save(token, %{@change | description: nil})
    answer(%{sent | "description" => nil}, %{revision: 4, retry: false})
    assert json_response(Task.await(task), 200) == %{"revision" => 4, "retry" => false}
    refute told?()
  end

  test "a refusal reaches the client and tells nobody" do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    for {error, status} <- [
          {"unauthorized", 401},
          {"denied", 403},
          {"conflict", 409},
          {"invalid", 422}
        ] do
      for start <- [&save(&1, @change), &read/1] do
        task = start.(random())
        {from, _} = command()
        respond(from, %{ok: false, error: error})
        assert Task.await(task).status == status
      end
    end

    refute told?()
  end

  test "when the answer to a save is lost, members reload in case it was saved" do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    for lost <- [%{ok: false, error: "unknown"}, %{revision: 9, retry: false}] do
      task = save(random(), @change)
      {from, _} = command()
      respond(from, lost)
      assert Task.await(task).status == 503
      assert told?()
    end

    # Reading changes nothing, and a command that was never sent did not either.
    task = read(random())
    {from, _} = command()
    respond(from, %{ok: false, error: "unknown"})
    assert Task.await(task).status == 503
    task = save(random(), @change)
    {from, _} = command()
    GenServer.reply(from, :not_sent)
    assert Task.await(task).status == 503
    refute told?()
  end

  test "too many saves pass on the wait" do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    task = save(random(), @change)
    {from, _} = command()
    respond(from, %{ok: false, error: "rate_limited", retryAfterMs: 1500, slowmode: false})
    assert %{"retryAfterMs" => 1500} = json_response(Task.await(task), 429)
    refute told?()
  end

  test "the limits of a save and of a stored value differ" do
    for {field, longest} <- [name: 100, description: 160] do
      task = save(random(), Map.put(@change, field, String.duplicate("a", longest)))
      {from, _} = command()
      respond(from, %{revision: 5, retry: false})
      assert Task.await(task).status == 200
      assert put(auth(random()), community() <> "/settings", Jason.encode!(Map.put(@change, field, String.duplicate("a", longest + 1)))).status == 422
    end

    stored = %{revision: 0, name: "Retro", description: nil, direct: true}

    for {field, value, status} <- [
          # 100 emoji are 200 units, too long to save but still shown.
          {:name, String.duplicate("😀", 100), 200},
          {:name, "Re\u200Btro", 200},
          {:name, String.duplicate("a", 101), 503},
          {:description, String.duplicate("😀", 160), 200},
          {:description, String.duplicate("😀", 161), 503}
        ] do
      task = read(random())
      {from, _} = command()
      respond(from, Map.put(stored, field, value))
      assert Task.await(task).status == status, "#{field} #{value}"
    end
  end

  test "a request without a session, or with a bad field, never reaches the worker" do
    path = community() <> "/settings"
    assert get(request(), path).status == 401
    assert put(request(), path, Jason.encode!(@change)).status == 401
    assert get(auth(random()), path <> "?x=1").status == 400
    assert get(auth(random()), path <> "/other").status == 404

    bad =
      [
        Map.delete(@change, :description),
        Map.delete(@change, :from),
        Map.put(@change, :from, Map.delete(@from, "description")),
        Map.put(@change, :from, Map.put(@from, "icon", nil)),
        Map.put(@change, :from, %{@from | "name" => nil}),
        Map.put(@change, :from, %{@from | "description" => 1}),
        Map.put(@change, :from, %{@from | "direct" => "true"}),
        Map.put(@change, :icon, "https://intercord.test/a.png"),
        Map.put(@change, :request_id, "a b"),
        Map.put(@change, :direct, "false")
      ] ++
        for(
          {field, value} <- [
            name: nil,
            name: 1,
            name: "A ",
            name: "",
            name: "A\u200Bb",
            description: "",
            description: 1,
            description: "Games ",
            # Shown if an operator stored it, but not to be saved.
            description: "Ga\u200Bmes",
            description: "Ga\u2067mes",
            description: String.duplicate("😀", 81)
          ],
          do: Map.put(@change, field, value)
        ) ++
        for revision <- [-1, 1.5, "4", nil, 9_007_199_254_740_991], do: Map.put(@change, :revision, revision)

    for body <- bad do
      assert put(auth(random()), path, Jason.encode!(body)).status == 422, inspect(body)
    end

    twice = String.replace(Jason.encode!(@change), "{", ~s({"name":"Other",), global: false)
    assert put(auth(random()), path, twice).status == 400
    refute_received {:"$gen_call", _, _}
  end

  test "the editor gets exactly the values and their revision" do
    settings = %{revision: 0, name: "Retro Games", description: nil, direct: true}
    task = read(random())
    {from, params} = command()
    assert %{"op" => "editable_settings"} = params
    respond(from, settings)

    assert json_response(Task.await(task), 200) ==
             %{"revision" => 0, "name" => "Retro Games", "description" => nil, "direct" => true}
  end

  test "a worker reply that makes no sense is unavailable" do
    settings = %{revision: 0, name: "Retro Games", description: nil, direct: true}

    for {start, replies} <- [
          {&read/1,
           [
             Map.delete(settings, :description),
             Map.put(settings, :owner, "m_"),
             %{settings | direct: 1},
             %{settings | revision: -1},
             %{settings | name: "Re\u202Etro"}
           ]},
          {&save(&1, @change),
           [
             %{revision: 5},
             %{revision: 6, retry: false},
             %{revision: 3, retry: false},
             %{revision: 4, retry: true},
             %{revision: 5, retry: false, name: "Arcade"}
           ]}
        ],
        reply <- replies do
      task = start.(random())
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == 503, inspect(reply)
    end
  end
end
