defmodule Intercord.Gateway.VoiceGatewayTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()

  import Phoenix.ConnTest
  import Plug.Conn
  alias Intercord.Gateway.{MemberProof, MemberStore, VoiceGrant, VoiceLeases}

  @endpoint Intercord.Gateway.Endpoint
  @origin "https://intercord.test"

  # The test process stands in for the storage worker.
  setup %{community: community} do
    config = %{
      voice_enabled: true,
      origin: @origin,
      community: community,
      issuer: "https://id.intercord.test",
      public: :crypto.strong_rand_bytes(32),
      key: :crypto.strong_rand_bytes(32)
    }

    Process.register(self(), MemberStore)
    start_supervised!(VoiceLeases)
    :error = Application.fetch_env(:gateway, :membership)
    Application.put_env(:gateway, :membership, config)
    on_exit(fn -> Application.delete_env(:gateway, :membership) end)

    token = MemberProof.mint()

    %{
      config: config,
      token: token,
      session: MemberProof.digest(token),
      member: "m_" <> MemberProof.mint()
    }
  end

  defp id, do: Application.fetch_env!(:gateway, :membership).community
  defp community, do: "/v1/communities/" <> id()
  defp scope, do: {@origin, id()}

  defp request do
    build_conn()
    |> Map.put(:host, "intercord.test")
    |> put_req_header("x-forwarded-proto", "https")
    |> put_req_header("content-type", "application/json")
  end

  defp call(method, token, path, body) do
    Task.async(fn ->
      request()
      |> put_req_header("authorization", "Bearer " <> token)
      |> dispatch(@endpoint, method, community() <> path, body && Jason.encode!(body))
    end)
  end

  defp voice(method, token, path, body), do: call(method, token, "/voice" <> path, body)

  defp command(wait \\ 1_000) do
    assert_receive {:"$gen_call", from, {_, bytes, _}}, wait
    {from, Jason.decode!(bytes)}
  end

  defp respond(from, reply),
    do:
      GenServer.reply(from, reply |> Map.put_new(:ok, true) |> Jason.encode!() |> Jason.decode!())

  defp review(allowed) do
    {from, %{"op" => "voice_review", "seats" => seats}} = command()
    respond(from, %{allowed: Enum.map(seats, allowed)})
  end

  defp refuse(error), do: %{ok: false, error: error}

  defp admitted(context, fields \\ %{}) do
    Map.merge(
      %{
        member: context.member,
        generation: 3,
        channel: "voice",
        seat: "publish",
        expires: System.system_time(:millisecond) + 800_000
      },
      fields
    )
  end

  # Admit a seat and return its lease with the claims an SFU would verify.
  defp join(context, fields \\ %{}) do
    task = voice(:post, context.token, "/admit", %{channel_id: "voice", seat: "publish"})
    {from, command} = command()

    assert command == %{
             "op" => "voice_admit",
             "session" => context.session,
             "channel" => "voice",
             "seat" => "publish"
           }

    respond(from, admitted(context, fields))
    lease = Task.await(task) |> json_response(200)
    assert_lease(lease)
    claims = grant(context, lease["lease"])
    assert claims["expires_at"] == lease["expires_at"]
    {lease["lease"], claims}
  end

  defp assert_lease(body) do
    assert %{"version" => 1, "channel_id" => "voice", "seat" => "publish"} = body
    assert body |> Map.keys() |> Enum.sort() == ~w(channel_id expires_at lease seat version)
    assert MemberProof.token?(body["lease"])
    assert is_integer(body["expires_at"])
  end

  defp grant(context, lease) do
    response =
      voice(:post, context.token, "/grant", %{lease: lease}) |> Task.await() |> json_response(200)

    assert %{"version" => 1, "channel_id" => "voice", "seat" => "publish"} = response
    assert response |> Map.keys() |> Enum.sort() == ~w(channel_id expires_at grant seat version)
    {:ok, claims} = VoiceGrant.verify(VoiceGrant.public_key(context.config), response["grant"])
    assert claims["expires_at"] == response["expires_at"]
    claims
  end

  defp subscribe do
    {:ok, snapshot, _} = VoiceLeases.subscribe(scope())
    snapshot
  end

  defp assert_cancelled(claims, target, reason) do
    scope = scope()
    assert_received {:voice_cancel, %{scope: ^scope, target: ^target, reason: ^reason, seats: seats}}
    assert seats == [%{seat_id: claims["seat_id"], expires_at: claims["expires_at"]}]
  end

  test "a grant carries the worker's generation and a session binding", context do
    {lease, claims} = join(context)

    assert %{
             "version" => 2,
             "generation" => 3,
             "channel_id" => "voice",
             "seat" => "publish"
           } = claims

    assert claims["member"] == context.member
    assert claims["origin"] == @origin and claims["community"] == id()

    # No claim is the bearer, its digest, the lease or a plain hash of one.
    secrets = [context.token, context.session, lease]

    hashes =
      for secret <- secrets, raw = :crypto.hash(:sha256, secret), encode <- [:hex, :base64] do
        case encode do
          :hex -> Base.encode16(raw, case: :lower)
          :base64 -> Base.url_encode64(raw, padding: false)
        end
      end

    json = Jason.encode!(claims)
    for value <- secrets ++ hashes, do: refute(json =~ value)

    # None of the SFU's identifiers work at the gateway.
    for value <- [claims["session"], claims["seat_id"]] do
      assert voice(:post, context.token, "/grant", %{lease: value}) |> Task.await() |> response(403)
    end

    renew = voice(:post, claims["session"], "/renew", %{lease: lease})
    assert Task.await(renew) |> response(403)

    assert Task.await(voice(:delete, context.token, "/lease", %{lease: lease})).status == 204
    {_, second} = join(context)
    assert second["session"] == claims["session"]
    assert second["seat_id"] != claims["seat_id"]

    token = MemberProof.mint()
    {_, foreign} = join(%{context | token: token, session: MemberProof.digest(token), member: "m_" <> MemberProof.mint()})
    assert foreign["session"] != claims["session"]
  end

  test "admission needs exact input and one exact worker reply", context do
    valid = %{channel_id: "voice", seat: "publish"}

    for body <- [
          %{valid | seat: "speak"},
          %{valid | channel_id: "bad/id"},
          Map.put(valid, :generation, 3),
          Map.delete(valid, :seat)
        ] do
      assert voice(:post, context.token, "/admit", body) |> Task.await() |> response(403)
    end

    refute_received {:"$gen_call", _, _}
    now = System.system_time(:millisecond)

    for {reply, status} <- [
          {refuse("denied"), 403},
          {refuse("unauthorized"), 401},
          {refuse("unavailable"), 503},
          {admitted(context, %{seat: "listen"}), 503},
          {admitted(context, %{channel: "other"}), 503},
          {admitted(context, %{member: "guest"}), 503},
          {admitted(context, %{generation: 0}), 503},
          {admitted(context, %{generation: "3"}), 503},
          {admitted(context, %{generation: 9_007_199_254_740_992}), 503},
          {admitted(context, %{expires: now - 1}), 503},
          {admitted(context, %{expires: now + 960_000}), 503},
          {admitted(context, %{extra: true}), 503},
          {Map.delete(admitted(context), :generation), 503}
        ] do
      task = voice(:post, context.token, "/admit", valid)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == status
    end

    assert subscribe().seats == []
  end

  test "a lease and its grant belong to one session", context do
    {lease, _} = join(context)

    for {token, body} <- [
          {MemberProof.mint(), %{lease: lease}},
          {context.token, %{lease: MemberProof.mint()}},
          {context.token, %{lease: lease, seat: "publish"}}
        ],
        path <- ["/grant", "/renew"] do
      assert voice(:post, token, path, body) |> Task.await() |> response(403)
    end

    path = community() <> "/voice/grant"
    assert post(request(), path, Jason.encode!(%{lease: lease})).status == 401
  end

  test "renewal repeats the admission and keeps the seat ID", context do
    {lease, claims} = join(context)
    subscribe()

    task = voice(:post, context.token, "/renew", %{lease: lease})
    {from, command} = command()

    assert command == %{
             "op" => "voice_admit",
             "session" => context.session,
             "channel" => "voice",
             "seat" => "publish"
           }

    respond(from, admitted(context))
    renewed = Task.await(task) |> json_response(200)
    assert_lease(renewed)
    assert renewed["lease"] == lease
    assert renewed["expires_at"] >= claims["expires_at"]
    next = grant(context, lease)
    assert next["seat_id"] == claims["seat_id"]
    assert next["expires_at"] == renewed["expires_at"]

    # A temporary failure neither extends nor ends the lease.
    task = voice(:post, context.token, "/renew", %{lease: lease})
    {from, _} = command()
    respond(from, refuse("unavailable"))
    assert Task.await(task).status == 503
    assert grant(context, lease)["seat_id"] == claims["seat_id"]
    refute_received {:voice_cancel, _}

    # Neither does one that found no place in the line.
    task = voice(:post, context.token, "/renew", %{lease: lease})
    {from, _} = command()
    GenServer.reply(from, {:full, 700})
    assert json_response(Task.await(task), 429)["retryAfterMs"] == 700
    assert grant(context, lease)["seat_id"] == claims["seat_id"]
    refute_received {:voice_cancel, _}
  end

  test "a denied renewal cancels the seat", context do
    for {reply, status} <- [
          {refuse("denied"), 403},
          {refuse("unauthorized"), 401},
          {admitted(context, %{generation: 5}), 403},
          {admitted(context, %{member: "m_" <> MemberProof.mint()}), 403}
        ] do
      {lease, claims} = join(context)
      assert [_] = subscribe().seats
      task = voice(:post, context.token, "/renew", %{lease: lease})
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == status
      assert_cancelled(claims, :seats, :denied)
      # Neither a grant nor a second renewal asks the worker again.
      for path <- ["/grant", "/renew"] do
        assert voice(:post, context.token, path, %{lease: lease})
               |> Task.await()
               |> json_response(403) == %{"error" => "Forbidden"}
      end

      refute_received {:"$gen_call", _, _}
      start_fresh()
    end
  end

  test "leaving the channel cancels the seat", context do
    {lease, claims} = join(context)
    subscribe()
    assert voice(:delete, context.token, "/lease", %{lease: lease}) |> Task.await() |> response(204)
    assert_cancelled(claims, :seats, :leave)
    assert voice(:post, context.token, "/grant", %{lease: lease}) |> Task.await() |> response(403)
  end

  test "ending the session cancels its seats", context do
    for path <- ["/membership/session", "/membership"],
        reply <- [%{}, refuse("unavailable"), refuse("unauthorized")] do
      {lease, claims} = join(context)
      subscribe()
      task = call(:delete, context.token, path, nil)
      {from, _} = command()
      respond(from, reply)
      Task.await(task)

      if path == "/membership" and reply == refuse("unavailable") do
        refute_received {:voice_cancel, _}
        assert grant(context, lease)["seat_id"] == claims["seat_id"]
      else
        assert_cancelled(claims, :seats, :session)
      end

      start_fresh()
    end

    # An owner who may not leave keeps the session and the seat.
    join(context)
    subscribe()
    task = call(:delete, context.token, "/membership", nil)
    {from, _} = command()
    respond(from, refuse("denied"))
    assert Task.await(task).status == 403
    refute_received {:voice_cancel, _}
  end

  defp authority_changes do
    target = "m_" <> MemberProof.mint()

    channel = %{
      id: "general",
      name: "general",
      type: "text",
      parentId: nil,
      position: 0,
      topic: nil,
      slowmode: 0
    }

    [
      {:post, "/moderation/kicks", %{target: target, target_generation: 3, request_id: "k"},
       %{member: target, generation: 3, revision: 4, retry: false}},
      {:post, "/moderation/timeouts",
       %{target: target, target_generation: 3, duration_seconds: 60, request_id: "t"},
       %{
         member: target,
         generation: 3,
         until: System.system_time(:millisecond) + 60_000,
         revision: 1,
         retry: false
       }},
      {:put, "/roles",
       %{revision: 1, roles: [], assignments: [], channels: [%{id: "general", overwrites: []}]},
       %{revision: 2}},
      {:put, "/channels", %{revision: 1, channels: [channel]}, %{revision: 2}},
      {:post, "/ownership/transfer", %{target: target, target_generation: 3, revision: 1},
       %{member: target, revision: 2, retry: false}}
    ]
  end

  defp kick do
    [{method, path, body, reply} | _] = authority_changes()
    task = call(method, MemberProof.mint(), path, body)
    {from, _} = command()
    {task, from, reply}
  end

  test "a change whose outcome is unknown cancels, and a refused one does not", context do
    owner = MemberProof.mint()

    for {method, path, body, _} <- authority_changes() do
      {_, claims} = join(context)
      subscribe()

      for {error, status} <- [{"denied", 403}, {"conflict", 409}] do
        task = call(method, owner, path, body)
        {from, _} = command()
        respond(from, refuse(error))
        assert Task.await(task).status == status
      end

      refute_received {:voice_cancel, _}

      # `unknown` is a commit whose result was lost.
      task = call(method, owner, path, body)
      {from, _} = command()
      respond(from, refuse("unknown"))
      assert Task.await(task).status == 503
      assert_cancelled(claims, :community, :authority)
      start_fresh()
    end
  end

  test "expiry cancels the seat", context do
    {_, claims} = join(context, %{expires: System.system_time(:millisecond) + 2_000})
    assert claims["expires_at"] - claims["issued_at"] <= 2_000
    subscribe()
    assert_receive {:voice_cancel, %{target: :seats, reason: :expired, seats: [seat]}}, 10_000
    assert seat.seat_id == claims["seat_id"]
  end

  test "an admission authorized before a kick or logout leaves no lease after it", context do
    owner = MemberProof.mint()
    logout = {:delete, "/membership/session", nil, %{}}

    for {method, path, body, reply} <- [logout | authority_changes()] do
      # The worker has allowed the seat, but its answer is still on the way.
      admission = voice(:post, context.token, "/admit", %{channel_id: "voice", seat: "publish"})
      {admission_from, %{"op" => "voice_admit"}} = command()

      actor = if path == "/membership/session", do: context.token, else: owner
      change = call(method, actor, path, body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(change).status in [200, 204]

      respond(admission_from, admitted(context))
      assert Task.await(admission).status == 409
      assert subscribe().seats == []
      start_fresh()
    end
  end

  test "a renewal authorized before a kick does not restore the lease", context do
    {lease, _} = join(context)
    renewal = voice(:post, context.token, "/renew", %{lease: lease})
    {renewal_from, _} = command()

    [{method, path, body, reply} | _] = authority_changes()
    kick = call(method, MemberProof.mint(), path, body)
    {from, _} = command()
    respond(from, reply)
    review(fn _ -> false end)
    assert Task.await(kick).status == 200

    respond(renewal_from, admitted(context))
    assert Task.await(renewal).status == 403
    assert subscribe().seats == []
  end

  test "a leave that finds no place in the line says when to try again and ends nobody's seat", context do
    {_, _} = join(context)
    subscribe()
    leave = call(:delete, context.token, "/membership", nil)
    {from, %{"op" => "leave"}} = command()
    GenServer.reply(from, {:full, 1_200})
    conn = Task.await(leave)
    assert json_response(conn, 429) == %{"error" => "Too Many Requests", "retryAfterMs" => 1_200, "reason" => "burst"}
    assert get_resp_header(conn, "retry-after") == ["2"]
    refute_receive {:voice_cancel, _}, 100
    assert [_] = subscribe().seats
  end

  test "a command that was never sent ends nobody's seat", context do
    {_, _} = join(context)
    subscribe()
    outsider = MemberProof.mint()

    # The worker answers an unknown bearer without touching storage.
    for {method, path, body, _} <- authority_changes() do
      task = call(method, outsider, path, body)
      {from, _} = command()
      respond(from, refuse("unauthorized"))
      assert Task.await(task).status == 401
    end

    leave = {:delete, "/membership", nil, nil}

    all_unavailable = fn ->
      for {method, path, body, _} <- [leave | authority_changes()] do
        assert call(method, outsider, path, body) |> Task.await() |> response(503)
      end

      refute_received {:"$gen_call", _, _}
      refute_received {:voice_cancel, _}
    end

    # The store's queue is full.
    for _ <- 1..1_024, do: send(self(), :noise)
    all_unavailable.()
    for _ <- 1..1_024, do: assert_received(:noise)

    # The store is stopped, then running without a worker.
    Process.unregister(MemberStore)
    all_unavailable.()
    store = Map.take(context.config, [:origin, :community]) |> Map.put(:executable, "/no/such/worker")
    start_supervised!({MemberStore, store})
    all_unavailable.()

    assert [_] = subscribe().seats
  end

  test "a command that was sent but not answered ends the community's seats", context do
    {_, claims} = join(context)
    subscribe()
    [{method, path, body, _} | _] = authority_changes()
    task = call(method, MemberProof.mint(), path, body)
    {from, _} = command()
    GenServer.reply(from, nil)
    assert Task.await(task).status == 503
    assert_cancelled(claims, :community, :authority)
  end

  test "a refused admission gives its place back at once", context do
    body = %{channel_id: "voice", seat: "publish"}

    for reply <- [refuse("unauthorized"), refuse("denied"), refuse("unavailable"), %{}],
        _ <- 1..5 do
      task = voice(:post, MemberProof.mint(), "/admit", body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status in [401, 403, 503]
      assert :sys.get_state(VoiceLeases).reservations == %{}
    end

    # One session may wait for four answers. The fifth is not sent.
    waiting =
      for _ <- 1..4 do
        task = voice(:post, context.token, "/admit", body)
        {from, _} = command()
        {task, from}
      end

    assert voice(:post, context.token, "/admit", body) |> Task.await() |> response(429)
    refute_received {:"$gen_call", _, _}

    for {task, from} <- waiting do
      respond(from, admitted(context))
      assert Task.await(task).status == 200
    end

    # Each one replaced the one before, and another sign-in replaces none of them.
    assert [_] = subscribe().seats
    other = voice(:post, MemberProof.mint(), "/admit", body)
    {from, _} = command()
    respond(from, admitted(context))
    assert Task.await(other).status == 409

    assert :sys.get_state(VoiceLeases).reservations == %{}
  end

  test "a grant is dated before the lease lookup", context do
    {lease, _} = join(context)
    server = Process.whereis(VoiceLeases)
    :sys.suspend(server)
    task = voice(:post, context.token, "/grant", %{lease: lease})
    wait_for_call(server)
    asked = System.system_time(:millisecond)
    Process.sleep(5)
    :sys.resume(server)

    %{"grant" => grant} = Task.await(task) |> json_response(200)
    {:ok, claims} = VoiceGrant.verify(VoiceGrant.public_key(context.config), grant)
    assert claims["issued_at"] <= asked
  end

  defp wait_for_call(server) do
    if Process.info(server, :message_queue_len) == {:message_queue_len, 0} do
      Process.sleep(1)
      wait_for_call(server)
    end
  end

  test "a slow lease process queues cancellation after a committed change", context do
    {lease, claims} = join(context)
    subscribe()
    server = Process.whereis(VoiceLeases)
    {change, from, reply} = kick()
    :sys.suspend(server)

    try do
      respond(from, reply)
      wait_for_call(server)
      assert Task.yield(change, 5_050) == nil
    after
      :sys.resume(server)
    end

    assert Task.await(change).status == 503
    assert_cancelled(claims, :community, :authority)
    refuse_lease(context, lease)
  end

  test "a lease process that dies during a change leaves no seat open", context do
    {lease, _} = join(context)
    server = Process.whereis(VoiceLeases)
    {change, from, reply} = kick()

    monitor = Process.monitor(server)
    Process.exit(server, :kill)
    assert_receive {:DOWN, ^monitor, :process, _, :killed}
    wait_until(fn -> is_pid(Process.whereis(VoiceLeases)) end)
    # The new process does not know of the change and admits a seat before it.
    {_, _} = join(context)
    respond(from, reply)
    assert Task.await(change).status == 503
    refuse_lease(context, lease)
    assert subscribe().seats == []
  end

  test "two moderators both succeed while a review is open", context do
    {_, claims} = join(context)
    subscribe()
    {first, from, reply} = kick()
    respond(from, reply)
    {review_from, %{"op" => "voice_review"}} = command()

    {second, from, reply} = kick()
    respond(from, reply)
    review(fn _ -> true end)
    assert Task.await(second).status == 200
    respond(review_from, %{allowed: [false]})
    assert Task.await(first).status == 200
    assert_cancelled(claims, :seats, :authority)
  end

  test "a kept seat keeps its grant, but its older renewal cannot extend it", context do
    {lease, claims} = join(context)
    token = MemberProof.mint()
    other = %{context | token: token, session: MemberProof.digest(token), member: "m_" <> MemberProof.mint()}
    {refused, denied} = join(other)
    subscribe()
    renewal = voice(:post, context.token, "/renew", %{lease: lease})
    {renewal_from, _} = command()

    {change, from, reply} = kick()
    respond(from, reply)
    review(&(&1["member"] == context.member))
    assert Task.await(change).status == 200
    assert_cancelled(denied, :seats, :authority)
    refuse_lease(other, refused)
    respond(renewal_from, admitted(context))
    assert Task.await(renewal).status == 409
    assert grant(context, lease)["expires_at"] == claims["expires_at"]
  end

  test "a late answer is asked for again, and the refused seats do not wait for it" do
    seats = for index <- 1..70, do: add_seat(scope(), "session-#{index}", "room#{div(index, 64)}")
    subscribe()
    {change, from, reply} = kick()
    respond(from, reply)
    {from, %{"op" => "voice_review", "seats" => batch}} = command()
    assert length(batch) == 64
    refused = hd(batch)["member"]
    respond(from, %{allowed: Enum.map(batch, &(&1["member"] != refused))})
    {_late, %{"seats" => rest}} = command()
    assert length(rest) == 6
    # The refused one has ended before the next batch has an answer.
    assert_received {:voice_cancel, %{target: :seats, reason: :authority, seats: [ended]}}
    assert ended.seat_id == Enum.find(seats, &(&1.member == refused)).seat_id

    # Only these six are asked about again.
    {from, %{"op" => "voice_review", "seats" => ^rest}} = command(2_000)
    # An answer that leaves one out counts for none of them.
    respond(from, %{allowed: List.duplicate(true, 5)})
    {from, %{"op" => "voice_review", "seats" => ^rest}} = command(2_000)
    respond(from, %{allowed: [false | List.duplicate(true, 5)]})
    assert Task.await(change).status == 200
    assert_received {:voice_cancel, %{seats: [_]}}
    refute_received {:voice_cancel, _}
    assert length(subscribe().seats) == 68
  end

  test "without any answer only the unchecked seats end, after five seconds" do
    for index <- 1..70, do: add_seat(scope(), "session-#{index}", "room#{div(index, 64)}")
    foreign = {@origin, "foreign"}
    outside = add_seat(foreign, "foreign", "voice")
    {change, from, reply} = kick()
    respond(from, reply)
    began = System.monotonic_time(:millisecond)
    review(fn _ -> true end)
    asked = silence(change, 0)
    assert asked in 2..8
    assert System.monotonic_time(:millisecond) - began in 4_000..6_500
    assert Task.await(change).status == 503
    assert {:ok, _} = VoiceLeases.lookup(foreign, outside.token, outside.session)
    assert length(subscribe().seats) == 64
  end

  test "an ownership transfer with unchecked seats is checked again when it is repeated" do
    for index <- 1..6, do: add_seat(scope(), "session-#{index}", "voice")
    {:post, path, body, reply} = List.keyfind(authority_changes(), "/ownership/transfer", 1)
    change = call(:post, MemberProof.mint(), path, body)
    {from, _} = command()
    respond(from, reply)
    silence(change, 0)
    assert Task.await(change).status == 503

    add_seat(scope(), "session", "voice")
    repeated = call(:post, MemberProof.mint(), path, body)
    {from, _} = command()
    respond(from, %{reply | retry: true})
    review(fn _ -> false end)
    assert Task.await(repeated).status == 200
    assert subscribe().seats == []
  end

  # Leaves every review unanswered until the change is over.
  defp silence(%{pid: pid} = change, asked) do
    receive do
      {:"$gen_call", _, {_, bytes, _}} ->
        assert %{"op" => "voice_review", "seats" => [_, _, _, _, _, _]} = Jason.decode!(bytes)
        silence(change, asked + 1)
    after
      20 -> if Process.alive?(pid), do: silence(change, asked), else: asked
    end
  end

  defp add_seat(scope, session, channel) do
    {:ok, reservation} = VoiceLeases.reserve(scope, session)

    {:ok, lease} =
      VoiceLeases.admit(reservation, %{
        member: "m_" <> MemberProof.mint(),
        generation: 3,
        channel: channel,
        seat: "listen",
        session_expires: System.system_time(:millisecond) + 60_000
      })

    lease
  end

  defmodule UnfinishedBody do
    def read_req_body(test, _) when is_pid(test) do
      send(test, {:reading, self()})
      receive do
        :cut_off -> {:error, :closed}
      end
    end

    def read_req_body(nil, _), do: {:error, :closed}
    def send_resp(_, _, _, body), do: {:ok, body, nil}
  end

  defp unread_body do
    parent = self()
    Task.async(fn ->
      conn = Plug.Test.conn("POST", community() <> "/moderation/kicks")
      %{conn | host: "intercord.test", adapter: {UnfinishedBody, parent}}
      |> put_req_header("x-forwarded-proto", "https")
      |> put_req_header("content-type", "application/json")
      |> put_req_header("authorization", "Bearer " <> MemberProof.mint())
      |> Intercord.Gateway.MemberGateway.call([])
    end)
  end

  test "an unfinished body does not block a moderator", context do
    {lease, claims} = join(context)
    unfinished = unread_body()
    assert_receive {:reading, reader}
    {change, from, reply} = kick()
    respond(from, reply)
    review(fn _ -> true end)
    assert Task.await(change).status == 200
    send(reader, :cut_off)
    assert Task.await(unfinished).status == 400
    assert grant(context, lease)["seat_id"] == claims["seat_id"]
  end

  test "cutting off a request before dispatch leaves the seat open", context do
    {lease, claims} = join(context)
    subscribe()
    unfinished = unread_body()
    assert_receive {:reading, _}
    Task.shutdown(unfinished, :brutal_kill)
    refute_receive {:voice_cancel, _}, 200
    assert grant(context, lease)["seat_id"] == claims["seat_id"]
  end

  test "with voice off a change does not wait for the lease process", context do
    Application.put_env(:gateway, :membership, %{context.config | voice_enabled: false})
    :sys.suspend(VoiceLeases)
    try do
      {change, from, reply} = kick()
      respond(from, reply)
      assert Task.await(change).status == 200
    after
      :sys.resume(VoiceLeases)
    end
  end

  defp refuse_lease(context, lease) do
    for path <- ["/grant", "/renew"],
        do: assert(voice(:post, context.token, path, %{lease: lease}) |> Task.await() |> response(403))

    refute_received {:"$gen_call", _, _}
  end

  defp wait_until(done?, attempts \\ 100) do
    cond do
      done?.() ->
        :ok

      attempts > 0 ->
        Process.sleep(20)
        wait_until(done?, attempts - 1)

      true ->
        flunk("timed out")
    end
  end

  # Drop subscriptions and leases between loop iterations.
  defp start_fresh do
    :ok = stop_supervised(VoiceLeases)
    start_supervised!(VoiceLeases)
    flush()
  end

  defp flush do
    receive do
      {:voice_cancel, _} -> flush()
    after
      0 -> :ok
    end
  end
end
