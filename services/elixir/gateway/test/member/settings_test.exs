defmodule Intercord.Gateway.Member.SettingsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.LiveFeed

  @origin "https://intercord.test"
  @change %{revision: 4, name: "Arcade", description: "Classic games", direct: false, request_id: "req-1"}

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
      "name" => "Arcade",
      "description" => "Classic games",
      "direct" => false,
      "request_id" => "req-1"
    }

    # The repeated request tells them again, in case the first answer was lost
    # before the notice went out.
    for retry <- [false, true] do
      task = save(token, @change)
      answer(sent, %{revision: 5, retry: retry})
      assert json_response(Task.await(task), 200) == %{"revision" => 5, "retry" => retry}
      assert told?()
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
          {"invalid", 422},
          {"unknown", 503}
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

  test "a request without a session, or with a bad field, never reaches the worker" do
    path = community() <> "/settings"
    assert get(request(), path).status == 401
    assert put(request(), path, Jason.encode!(@change)).status == 401
    assert get(auth(random()), path <> "?x=1").status == 400
    assert get(auth(random()), path <> "/other").status == 404

    bad =
      [
        Map.delete(@change, :description),
        Map.put(@change, :icon, "https://intercord.test/a.png"),
        Map.put(@change, :request_id, "a b"),
        Map.put(@change, :direct, "false")
      ] ++
        for(
          {field, value} <- [name: nil, name: 1, name: "A ", name: "", description: "", description: 1],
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
