defmodule Intercord.Gateway.Member.ChannelPermissionsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  @none %{"allow" => "0", "deny" => "0"}
  @hide %{"allow" => "0", "deny" => "1024"}
  @edit %{"type" => "role", "id" => "everyone", "from" => @none, "to" => @hide}
  @rule %{"type" => "role", "id" => "everyone", "allow" => "0", "deny" => "18446744073709551615"}

  defp path(rest), do: community() <> "/channel-permissions" <> rest

  defp send_json(token, method, path, body),
    do: Task.async(fn -> dispatch(auth(token), @endpoint, method, path, Jason.encode!(body)) end)

  test "each change sends the exact command, and only its own answer is a success" do
    someone = %{@edit | "type" => "member", "id" => "m_" <> random()}

    for {method, rest, body, op} <- [
          {"PATCH", "/help", %{"changes" => [@edit, someone]}, "update_channel_permissions"},
          {"POST", "/help/sync", %{"from" => [@rule]}, "sync_channel_permissions"},
          {"POST", "/help/sync", %{"from" => []}, "sync_channel_permissions"}
        ],
        {reply, status} <- [
          {%{channel: "help", retry: false, changed: true, voice: ["lounge"]}, 200},
          {%{channel: "help", retry: true, changed: false, voice: []}, 200},
          {%{channel: "other", retry: false, changed: true, voice: []}, 503},
          {%{channel: "help", retry: false}, 503},
          {%{ok: false, error: "too_many"}, 429},
          {%{ok: false, error: "conflict"}, 409},
          {%{ok: false, error: "denied"}, 403},
          {%{ok: false, error: "not_found"}, 404}
        ] do
      token = random()
      body = Map.put(body, "request_id", "req-1")
      task = send_json(token, method, path(rest), body)
      answer(Map.merge(body, %{"op" => op, "channel" => "help", "session" => sha(token)}), reply)
      assert Task.await(task).status == status, inspect({rest, reply})
    end
  end

  test "a bad request never reaches the worker" do
    change = fn edits -> %{"changes" => edits, "request_id" => "r"} end
    sync = fn rules -> %{"from" => rules, "request_id" => "r"} end
    bits = ["", "01", "-1", "+1", "1\n", "1.0", "18446744073709551616", 0, nil]

    changes =
      [
        change.([]),
        change.([@edit, @edit]),
        change.(for n <- 1..51, do: %{@edit | "id" => "r#{n}"}),
        change.([Map.delete(@edit, "from")]),
        change.([Map.put(@edit, "generation", 1)]),
        change.([%{@edit | "type" => "user"}]),
        change.([%{@edit | "id" => "a b"}]),
        change.([%{@edit | "to" => nil}]),
        change.([%{@edit | "to" => %{"allow" => "0"}}]),
        change.(%{}),
        %{change.([@edit]) | "request_id" => ""},
        Map.put(change.([@edit]), "synced", true)
      ] ++
        for(bad <- bits, side <- ["from", "to"], do: change.([%{@edit | side => %{@none | "allow" => bad}}]))

    syncs =
      [
        %{"request_id" => "r"},
        sync.(nil),
        sync.([@rule, @rule]),
        sync.([@edit]),
        sync.(for n <- 1..1001, do: %{@rule | "id" => "r#{n}"})
      ] ++ for bad <- bits, do: sync.([%{@rule | "deny" => bad}])

    for {method, rest, bodies} <- [{"PATCH", "/help", changes}, {"POST", "/help/sync", syncs}], body <- bodies do
      assert Task.await(send_json(random(), method, path(rest), body)).status == 422,
             "#{rest} #{inspect(body, limit: 8)}"
    end

    assert Task.await(send_json(random(), "PATCH", path("/a%20b"), change.([@edit]))).status == 404
    assert get(auth(random()), path("/a%20b")).status == 404
    assert get(auth(random()), path("/help/sync")).status == 404
    assert get(request(), path("/help")).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "a member with the right reads the rules, the roles and what they may change" do
    permissions = %{
      "id" => "help",
      "name" => "Help",
      "type" => "text",
      "parent" => "top",
      "synced" => true,
      "rules" => [@rule],
      "roles" => [%{"id" => "everyone", "permissions" => "68608"}],
      "own" => "18446744073709551615"
    }

    ask = fn reply ->
      token = random()
      task = Task.async(fn -> get(auth(token), path("/help")) end)
      answer(%{"op" => "channel_permissions", "session" => sha(token), "channel" => "help"}, reply)
      Task.await(task)
    end

    assert json_response(ask.(permissions), 200) == permissions
    assert json_response(ask.(%{permissions | "parent" => nil, "rules" => []}), 200)["rules"] == []

    for bad <- [
          %{permissions | "id" => "other"},
          %{permissions | "own" => 1},
          %{permissions | "rules" => [@rule, @rule]},
          %{permissions | "rules" => [Map.put(@rule, "generation", 1)]},
          %{permissions | "roles" => [%{"id" => "everyone"}]},
          %{permissions | "synced" => nil},
          Map.put(permissions, "revision", 1),
          Map.delete(permissions, "own")
        ],
        do: assert(ask.(bad).status == 503, inspect(bad))

    for {error, status} <- [{"denied", 403}, {"not_found", 404}, {"unauthorized", 401}],
        do: assert(ask.(%{ok: false, error: error}).status == status)
  end
end
