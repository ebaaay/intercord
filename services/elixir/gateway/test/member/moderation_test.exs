defmodule Intercord.Gateway.Member.ModerationTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed}

  @origin "https://intercord.test"

  test "moderation timeout routes forward exact commands, validate state and publish catalog invalidation" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = community() <> "/moderation/timeouts"
    {:ok, [%{epoch: epoch, seq: seq}], _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    task =
      Task.async(fn ->
        post(
          auth(token),
          path,
          Jason.encode!(%{
            target: target,
            target_generation: 3,
            duration_seconds: 60,
            request_id: "req-1"
          })
        )
      end)

    {from, command} = command()

    assert command == %{
             "op" => "apply_timeout",
             "session" => sha(token),
             "target" => target,
             "target_generation" => 3,
             "duration_seconds" => 60,
             "request_id" => "req-1"
           }

    respond(from, %{
      member: target,
      generation: 3,
      until: 1_800_000_000_000,
      revision: 2,
      retry: false
    })

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => target,
             "target_generation" => 3,
             "until" => 1_800_000_000_000,
             "revision" => 2,
             "retry" => false
           }

    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next}}
    assert next == seq + 1

    # An exact retry stays idempotent across the gateway and still invalidates
    # the catalog so the affected member is reauthorized immediately.
    task =
      Task.async(fn ->
        post(
          auth(token),
          path,
          Jason.encode!(%{
            target: target,
            target_generation: 3,
            duration_seconds: 60,
            request_id: "req-1"
          })
        )
      end)

    {from, retry_command} = command()
    assert retry_command == command

    respond(from, %{
      member: target,
      generation: 3,
      until: 1_800_000_000_000,
      revision: 2,
      retry: true
    })

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => target,
             "target_generation" => 3,
             "until" => 1_800_000_000_000,
             "revision" => 2,
             "retry" => true
           }

    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next2}}
    assert next2 == next + 1

    task = Task.async(fn -> get(auth(token), path) end)
    {from, params} = command()
    assert params == %{"op" => "timeouts", "session" => sha(token)}

    respond(from, %{
      members: [%{member: target, generation: 3}],
      timeouts: [
        %{member: target, generation: 3, until: 1_800_000_000_000, revision: 2}
      ]
    })

    assert Task.await(task) |> json_response(200) == %{
             "members" => [%{"member" => target, "generation" => 3}],
             "timeouts" => [
               %{
                 "member" => target,
                 "generation" => 3,
                 "until" => 1_800_000_000_000,
                 "revision" => 2
               }
             ]
           }

    # The published invalidation reauthorizes an existing live socket; a
    # timed-out member is closed instead of receiving the update.
    event = %{op: "event", epoch: epoch, seq: next2, kind: "update"}

    state = %{
      origin: @origin,
      community: id(),
      sign_in: sha(token),
      epoch: epoch,
      seq: next,
      monitor: make_ref()
    }

    socket =
      Task.async(fn -> ChannelLiveSocket.handle_info({:live, event}, state) end)

    answer(%{"op" => "auth", "session" => sha(token)}, %{ok: false, error: "unauthorized"})
    assert {:stop, :normal, 1008, stopped} = Task.await(socket)
    assert stopped == %{state | seq: next2}
  end

  test "moderation timeout input fails closed before any worker dispatch" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = community() <> "/moderation/timeouts"
    base = %{target: target, target_generation: 1, duration_seconds: 60, request_id: "req-1"}

    assert post(request(), path, Jason.encode!(base)).status == 401

    invalid = [
      Map.delete(base, :target),
      Map.delete(base, :target_generation),
      Map.delete(base, :duration_seconds),
      Map.delete(base, :request_id),
      Map.put(base, :extra, true),
      %{base | target: "guest"},
      %{base | target: "m_" <> String.duplicate("a", 42)},
      %{base | target: 1},
      %{base | target_generation: 0},
      %{base | target_generation: -1},
      %{base | target_generation: 9_007_199_254_740_992},
      %{base | target_generation: 1.5},
      %{base | target_generation: "1"},
      %{base | duration_seconds: 0},
      %{base | duration_seconds: -1},
      %{base | duration_seconds: 2_419_201},
      %{base | duration_seconds: 1.5},
      %{base | duration_seconds: true},
      %{base | request_id: ""},
      %{base | request_id: String.duplicate("x", 129)},
      %{base | request_id: "bad id"},
      %{base | request_id: "bad/id"},
      %{base | request_id: 1}
    ]

    for body <- invalid do
      assert post(auth(token), path, Jason.encode!(body)).status == 422
    end

    duplicate =
      ~s({"target":"#{target}","target_generation":1,"duration_seconds":60,"request_id":"a","request_id":"b"})

    assert post(auth(token), path, duplicate).status == 400
    assert get(request(), path).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "moderation timeout responses reject malformed or inconsistent worker state" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    other = "m_" <> random()
    path = community() <> "/moderation/timeouts"

    request_body =
      Jason.encode!(%{
        target: target,
        target_generation: 3,
        duration_seconds: 60,
        request_id: "req-1"
      })

    valid_apply = %{
      member: target,
      generation: 3,
      until: 1_800_000_000_000,
      revision: 2,
      retry: false
    }

    {:ok, [%{epoch: _epoch, seq: _seq}], _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    for response <- [
          %{valid_apply | member: other},
          %{valid_apply | generation: 2},
          %{valid_apply | until: 0},
          %{valid_apply | revision: -1},
          %{valid_apply | retry: "no"},
          Map.delete(valid_apply, :until),
          Map.put(valid_apply, :extra, true)
        ] do
      task = Task.async(fn -> post(auth(token), path, request_body) end)
      {from, _command} = command()
      respond(from, response)
      assert Task.await(task).status == 503
      # It may have been saved, so live connections check their rights again.
      assert_receive {:live, %{kind: "update"}}
    end

    refute_receive {:live, _}

    for response <- [
          %{members: [], timeouts: [], extra: true},
          %{members: [%{member: target, generation: 0}], timeouts: []},
          %{members: [%{member: target, generation: 1, extra: true}], timeouts: []},
          %{
            members: [%{member: target, generation: 1}, %{member: target, generation: 1}],
            timeouts: []
          },
          %{
            members: [%{member: target, generation: 1}, %{member: target, generation: 2}],
            timeouts: []
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: target, generation: 2, until: 1, revision: 0}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: other, generation: 1, until: 1, revision: 0}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: target, generation: 1, until: 0, revision: 0}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: target, generation: 1, until: 1, revision: -1}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [
              %{member: target, generation: 1, until: 1, revision: 0},
              %{member: target, generation: 1, until: 2, revision: 1}
            ]
          }
        ] do
      task = Task.async(fn -> get(auth(token), path) end)
      {from, _command} = command()
      respond(from, response)
      assert Task.await(task).status == 503
    end
  end

  test "moderation kicks forward exact commands and publish catalog invalidation" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = community() <> "/moderation/kicks"
    body = Jason.encode!(%{target: target, target_generation: 3, request_id: "req-1"})
    {:ok, [%{epoch: epoch, seq: seq}], _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    # An exact retry also invalidates the catalog.
    for {retry, offset} <- [{false, 1}, {true, 2}] do
      task = Task.async(fn -> post(auth(token), path, body) end)
      {from, command} = command()

      assert command == %{
               "op" => "kick",
               "session" => sha(token),
               "target" => target,
               "target_generation" => 3,
               "request_id" => "req-1"
             }

      respond(from, %{member: target, generation: 3, revision: 4, retry: retry})

      assert Task.await(task) |> json_response(200) == %{
               "member_id" => target,
               "target_generation" => 3,
               "revision" => 4,
               "retry" => retry
             }

      next = seq + offset
      assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: ^next}}
    end

    # The invalidation closes a kicked member's live socket.
    state = %{
      origin: @origin,
      community: id(),
      sign_in: sha(token),
      epoch: epoch,
      seq: seq,
      monitor: make_ref()
    }

    event = %{op: "event", epoch: epoch, seq: seq + 1, kind: "update"}
    socket = Task.async(fn -> ChannelLiveSocket.handle_info({:live, event}, state) end)
    answer(%{"op" => "auth", "session" => sha(token)}, %{ok: false, error: "unauthorized"})
    assert {:stop, :normal, 1008, _} = Task.await(socket)
  end

  test "moderation kick input fails closed before any worker dispatch" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = community() <> "/moderation/kicks"
    base = %{target: target, target_generation: 1, request_id: "req-1"}

    assert post(request(), path, Jason.encode!(base)).status == 401
    assert post(auth(token), path <> "?extra=true", Jason.encode!(base)).status == 400
    assert get(auth(token), path).status == 404

    for body <- [
          Map.delete(base, :target),
          Map.delete(base, :target_generation),
          Map.delete(base, :request_id),
          Map.put(base, :duration_seconds, 60),
          %{base | target: "guest"},
          %{base | target: 1},
          %{base | target_generation: 0},
          %{base | target_generation: 9_007_199_254_740_992},
          %{base | target_generation: 1.5},
          %{base | target_generation: "1"},
          %{base | request_id: ""},
          %{base | request_id: String.duplicate("x", 129)},
          %{base | request_id: "bad/id"},
          %{base | request_id: 1}
        ] do
      assert post(auth(token), path, Jason.encode!(body)).status == 422
    end

    duplicate =
      ~s({"target":"#{target}","target_generation":1,"request_id":"a","request_id":"b"})

    assert post(auth(token), path, duplicate).status == 400
    refute_received {:"$gen_call", _, _}
  end

  test "a refused kick does not publish, and an unclear one does" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = community() <> "/moderation/kicks"
    body = Jason.encode!(%{target: target, target_generation: 3, request_id: "req-1"})
    valid = %{member: target, generation: 3, revision: 4, retry: false}
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    for {response, status} <- [
          {%{ok: false, error: "denied"}, 403},
          {%{ok: false, error: "conflict"}, 409},
          {%{ok: false, error: "unauthorized"}, 401},
          {%{valid | member: "m_" <> random()}, 503},
          {%{valid | generation: 2}, 503},
          {%{valid | revision: 3}, 503},
          {%{valid | revision: 5}, 503},
          {%{valid | revision: 4.0}, 503},
          {%{valid | retry: "no"}, 503},
          {Map.delete(valid, :retry), 503},
          {Map.put(valid, :extra, true), 503}
        ] do
      task = Task.async(fn -> post(auth(token), path, body) end)
      {from, _command} = command()
      respond(from, response)
      assert Task.await(task).status == status
      if status == 503, do: assert_receive({:live, %{kind: "update"}}), else: refute_receive({:live, _}, 20)
    end

    refute_receive {:live, _}
  end

  @routes [
    {"/moderation/timeouts", "apply_timeout", %{duration_seconds: 60}},
    {"/moderation/timeout-removals", "remove_timeout", %{}},
    {"/moderation/kicks", "kick", %{}}
  ]

  test "a timeout removal forwards the exact command and checks the answer" do
    token = random()
    target = "m_" <> random()
    path = community() <> "/moderation/timeout-removals"
    base = %{target: target, target_generation: 3, request_id: "req-1"}
    reply = %{member: target, generation: 3, revision: 2, retry: false}

    task = Task.async(fn -> post(auth(token), path, Jason.encode!(base)) end)
    {from, command} = command()

    assert command == %{
             "op" => "remove_timeout",
             "session" => sha(token),
             "target" => target,
             "target_generation" => 3,
             "request_id" => "req-1"
           }

    respond(from, reply)

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => target,
             "target_generation" => 3,
             "revision" => 2,
             "retry" => false
           }

    for {error, status} <- [{"denied", 403}, {"conflict", 409}, {"unauthorized", 401}] do
      task = Task.async(fn -> post(auth(token), path, Jason.encode!(base)) end)
      {from, _} = command()
      respond(from, %{ok: false, error: error})
      assert Task.await(task).status == status
    end

    for bad <- [
          %{reply | member: "m_" <> random()},
          %{reply | generation: 2},
          %{reply | revision: 0},
          %{reply | retry: 1},
          Map.delete(reply, :retry),
          Map.put(reply, :until, 1)
        ] do
      task = Task.async(fn -> post(auth(token), path, Jason.encode!(base)) end)
      {from, _} = command()
      respond(from, bad)
      assert Task.await(task).status == 503
    end

    assert post(request(), path, Jason.encode!(base)).status == 401

    for bad <- [
          Map.delete(base, :request_id),
          Map.put(base, :duration_seconds, 60),
          %{base | target: "guest"},
          %{base | target_generation: 0},
          %{base | request_id: "bad/id"}
        ] do
      assert post(auth(token), path, Jason.encode!(bad)).status == 422
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a reason is optional and follows the rule it shares with the worker" do
    cases =
      Path.expand("../../../../storage/fixtures/moderation-reasons.json", __DIR__)
      |> File.read!()
      |> Jason.decode!()

    text = fn entry -> String.duplicate(entry["text"], entry["repeat"] || 1) end
    assert length(cases["accepted"]) >= 8 and length(cases["refused"]) >= 23
    token = random()

    for {path, op, more} <- @routes do
      base = Map.merge(%{target: "m_" <> random(), target_generation: 1, request_id: "r"}, more)

      # Each in its own process: the answers would fill this one's mailbox, and
      # the gateway takes that for a store that is too busy.
      send = fn reason ->
        Task.async(fn ->
          post(auth(token), community() <> path, Jason.encode!(Map.put(base, :reason, reason)))
        end)
      end

      for entry <- cases["accepted"] do
        reason = text.(entry)
        task = send.(reason)
        {from, command} = command()
        assert %{"op" => ^op, "reason" => ^reason} = command
        respond(from, %{ok: false, error: "denied"})
        assert Task.await(task).status == 403
      end

      for reason <- Enum.map(cases["refused"], text) ++ [nil, 1, true, ["x"]] do
        assert Task.await(send.(reason)).status == 422, "#{path} accepted #{inspect(reason)}"
      end
    end

    refute_received {:"$gen_call", _, _}
  end
end
