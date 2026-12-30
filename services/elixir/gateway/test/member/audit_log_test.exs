defmodule Intercord.Gateway.Member.AuditLogTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  import ExUnit.CaptureLog

  setup do
    %{token: random(), actor: "m_" <> random()}
  end

  defp path(query \\ ""), do: community() <> "/audit-log" <> query
  defp read(token, query), do: Task.async(fn -> get(auth(token), path(query)) end)

  # What the worker is asked for, its answer, and the reply.
  defp page(token, answer, query \\ "", asked \\ %{"limit" => 50}) do
    task = read(token, query)
    answer(Map.merge(%{"op" => "audit_log", "session" => sha(token)}, asked), answer)
    Task.await(task)
  end

  defp entry(actor, id \\ "900"), do: %{id: id, action: 20, actor: actor}

  test "entries have Discord's names, and nothing is invented", %{token: token, actor: actor} do
    target = "m_" <> random()

    entries = [
      Map.merge(entry(actor, "903"), %{target: target, reason: "Spam", channel: "general", count: 1}),
      Map.merge(entry(actor, "902"), %{
        action: 31,
        cut: true,
        changes: [
          %{key: "hoist", id: "mods", old: false, new: true},
          %{key: "deny", id: "general", about: "mods", new: "2048"},
          %{key: "position", old: 3},
          %{key: "$add", about: "mods", new: "Mods"}
        ]
      }),
      # A number and a key that only a newer worker knows, and an action of the host.
      %{id: "901", action: 143, actor: nil, changes: [%{key: "newKey2", old: "same", new: "same"}]}
    ]

    assert token |> page(%{entries: entries, next: "901"}) |> json_response(200) == %{
             "entries" => [
               %{
                 "id" => "903",
                 "action_type" => 20,
                 "user_id" => actor,
                 "target_id" => target,
                 "reason" => "Spam",
                 "options" => %{"channel_id" => "general", "count" => "1"}
               },
               %{
                 "id" => "902",
                 "action_type" => 31,
                 "user_id" => actor,
                 "target_id" => nil,
                 "cut" => true,
                 "changes" => [
                   %{"key" => "hoist", "target_id" => "mods", "old_value" => false, "new_value" => true},
                   %{"key" => "deny", "target_id" => "general", "about_id" => "mods", "new_value" => "2048"},
                   %{"key" => "position", "old_value" => 3},
                   %{"key" => "$add", "about_id" => "mods", "new_value" => "Mods"}
                 ]
               },
               %{
                 "id" => "901",
                 "action_type" => 143,
                 "user_id" => nil,
                 "target_id" => nil,
                 "changes" => [%{"key" => "newKey2", "old_value" => "same", "new_value" => "same"}]
               }
             ],
             "next" => "901"
           }
  end

  test "accepts an entry at the field limits", %{token: token, actor: actor} do
    max = 9_223_372_036_854_775_807
    id = Integer.to_string(max)
    target = String.duplicate("t", 128)
    reason = String.duplicate("🛠", 512)
    text = String.duplicate("🛠", 256)

    changes = [
      %{key: String.duplicate("x", 64), id: target, old: -max, new: text}
      | for(n <- 2..25, do: %{key: "future#{n}", new: n})
    ]

    item =
      Map.merge(entry(actor, id), %{
        action: 65_535,
        reason: reason,
        changes: changes,
        count: max,
        cut: true
      })

    assert %{"entries" => [shown], "next" => ^id} =
             token |> page(%{entries: [item], next: id}) |> json_response(200)

    assert %{
             "id" => ^id,
             "action_type" => 65_535,
             "reason" => ^reason,
             "options" => %{"count" => ^id},
             "cut" => true,
             "changes" => [first | rest]
           } = shown

    assert %{"old_value" => -max, "new_value" => text, "target_id" => target} ==
             Map.delete(first, "key")

    assert length(rest) == 24
  end

  test "a query is passed on only in its one form", %{token: token, actor: actor} do
    empty = %{entries: [], next: nil}

    for {query, asked} <- [
          {"?limit=1", %{"limit" => 1}},
          {"?before=9223372036854775807", %{"limit" => 50, "before" => "9223372036854775807"}},
          {"?action=24&actor=#{actor}&limit=5&before=7",
           %{"limit" => 5, "before" => "7", "action" => 24, "actor" => actor}}
        ] do
      assert token |> page(empty, query, asked) |> json_response(200) == %{"entries" => [], "next" => nil}
    end

    for query <- ~w(?limit=0 ?limit=51 ?limit=05 ?limit= ?limit ?limit=1&limit=2 ?before=0 ?before=-1
                    ?before=9223372036854775808 ?before=1%30 ?actor=guest ?action=0 ?action=65536
                    ?action=ban ?after=1 ?limit=1& ?reason=x) do
      assert Task.await(read(token, query)).status == 400, query
    end

    assert get(request(), path()).status == 401
    assert post(auth(token), path(), "{}").status == 404
    refute_received {:"$gen_call", _, _}
  end

  test "a refusal keeps its meaning, and an older worker has no log", %{token: token} do
    for {error, status} <- [{"denied", 403}, {"unauthorized", 401}, {"unavailable", 503}, {"invalid", 404}] do
      reply = page(token, %{ok: false, error: error})
      assert reply |> json_response(status) |> Map.keys() == ["error"], error
    end
  end

  test "an answer that does not fit is refused, and no log line has its text", context do
    %{token: token, actor: actor} = context
    good = Map.merge(entry(actor), %{target: "help", reason: "Secret reason"})
    change = %{key: "name", old: "Secret name"}
    changed = &Map.put(good, :changes, [&1])

    bad =
      [
        Map.put(good, :extra, 1),
        Map.delete(good, :actor),
        %{good | id: 900},
        %{good | id: "0900"},
        %{good | action: 0},
        %{good | action: "20"},
        %{good | actor: "somebody"},
        %{good | target: nil},
        %{good | target: "two words"},
        %{good | reason: "Secret\nreason"},
        Map.put(good, :count, 0),
        Map.put(good, :cut, false),
        Map.put(good, :changes, []),
        Map.put(good, :changes, List.duplicate(change, 26)),
        changed.(%{key: "name"}),
        changed.(%{change | key: "Bad key"}),
        changed.(%{change | old: nil}),
        changed.(%{change | old: 1.5}),
        changed.(%{change | old: ["Secret"]}),
        changed.(%{change | old: String.duplicate("é", 257)}),
        changed.(Map.put(change, :about, "")),
        changed.(Map.put(change, :extra, 1))
      ]
      |> Enum.map(&%{entries: [&1], next: nil})

    bad =
      bad ++
        [
          %{entries: [good]},
          %{entries: [good], next: nil, more: false},
          %{entries: List.duplicate(good, 2), next: nil},
          %{entries: [good, %{good | id: "901"}], next: nil},
          # Without a filter the page ends with the last entry looked at.
          %{entries: [good], next: "899"},
          %{entries: [], next: "899"},
          %{entries: [good], next: 900},
          %{entries: [good], next: "x"}
        ]

    log =
      capture_log(fn ->
        assert page(token, %{entries: [changed.(change)], next: "900"}).status == 200

        for answer <- bad do
          reply = page(token, answer)
          assert reply.status == 503, inspect(answer)
          refute reply.resp_body =~ "Secret"
        end
      end)

    refute log =~ "Secret"

    # The page that was asked for.
    asked = %{"limit" => 1, "before" => "900", "action" => 20}
    query = "?limit=1&before=900&action=20"
    earlier = %{good | id: "899"}
    assert page(token, %{entries: [earlier], next: "899"}, query, asked).status == 200
    assert page(token, %{entries: [earlier], next: "5"}, query, asked).status == 200
    assert page(token, %{entries: [], next: "5"}, query, asked).status == 200

    for answer <- [
          %{entries: [good], next: nil},
          %{entries: [earlier, %{good | id: "898"}], next: nil},
          %{entries: [%{earlier | action: 22}], next: nil},
          %{entries: [earlier], next: "900"},
          %{entries: [], next: "900"}
        ] do
      assert page(token, answer, query, asked).status == 503, inspect(answer)
    end

    by_actor = %{"limit" => 50, "actor" => actor}
    other = %{entries: [%{good | actor: "m_" <> random()}], next: nil}
    assert page(token, other, "?actor=#{actor}", by_actor).status == 503
  end

  test "the community says whether it keeps a log" do
    for {reply, status, expected} <- [
          {%{}, 200, nil},
          {%{auditLog: 1}, 200, %{"version" => 1}},
          {%{auditLog: 2}, 503, nil}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      {from, %{"op" => "ping"}} = command()
      respond(from, Map.merge(%{origin: "https://intercord.test", communityId: id(), direct: true}, reply))

      if status == 200 do
        {from, %{"op" => "settings"}} = command()
        respond(from, %{name: "Retro", branding: %{version: 1}})
      end

      assert (Task.await(task) |> json_response(status))["auditLog"] == expected
    end
  end
end
