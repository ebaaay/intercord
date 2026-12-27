defmodule Intercord.Gateway.VoiceGatewayTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()

  import Phoenix.ConnTest
  import Plug.Conn
  alias Intercord.Gateway.{LiveFeed, MemberProof, MemberStore, VoiceGrant, VoiceLeases}

  @endpoint Intercord.Gateway.Endpoint
  @origin "https://intercord.test"

  # The test process stands in for the storage worker.
  setup %{community: community} do
    config = %{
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

  defp command do
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 1_000
    {from, Jason.decode!(bytes)}
  end

  defp respond(from, reply),
    do: GenServer.reply(from, reply |> Map.put_new(:ok, true) |> Jason.encode!() |> Jason.decode!())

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

  # Somebody else in the same call.
  defp other(context) do
    token = MemberProof.mint()
    %{context | token: token, session: MemberProof.digest(token), member: "m_" <> MemberProof.mint()}
  end

  # Answer one review as the worker would. `allowed?` gets each seat.
  defp review(allowed?) do
    {from, %{"op" => "voice_review", "seats" => seats} = command} = command()
    assert map_size(command) == 2
    respond(from, %{allowed: Enum.map(seats, allowed?)})
    seats
  end

  # The seats of one member have lost their right.
  defp without(context), do: &(&1["member"] != context.member)

  defp live, do: for(seat <- subscribe().seats, do: seat.seat_id)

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

    # A second seat of the session shares the binding and has its own ID.
    {_, second} = join(context)
    assert second["session"] == claims["session"]
    assert second["seat_id"] != claims["seat_id"]

    token = MemberProof.mint()
    {_, foreign} = join(%{context | token: token, session: MemberProof.digest(token)})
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
      {_, claims} = join(context)
      subscribe()
      task = call(:delete, context.token, path, nil)
      {from, _} = command()
      respond(from, reply)
      Task.await(task)
      assert_cancelled(claims, :seats, :session)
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

  test "a kick, timeout, role, channel or owner change ends exactly the seats without a right", context do
    owner = MemberProof.mint()

    for {method, path, body, reply} <- authority_changes() do
      {lease, claims} = join(context)
      neighbour = other(context)
      {kept, kept_claims} = join(neighbour)
      subscribe()
      task = call(method, owner, path, body)
      {from, _} = command()
      respond(from, reply)

      seats = review(without(context))
      asked = &%{"member" => &1.member, "generation" => 3, "channel" => "voice", "seat" => "publish"}
      assert Enum.sort(seats) == Enum.sort([asked.(context), asked.(neighbour)])

      # The seat has ended before the answer, and the other one goes on.
      assert %{status: 200} = Task.await(task)
      assert_cancelled(claims, :seats, :authority)
      refute_received {:voice_cancel, _}
      assert voice(:post, context.token, "/grant", %{lease: lease}) |> Task.await() |> response(403)
      assert grant(neighbour, kept)["seat_id"] == kept_claims["seat_id"]
      assert live() == [kept_claims["seat_id"]]
      start_fresh()
    end
  end

  test "a change that takes nothing from anybody in a call ends no seat", context do
    for {method, path, body, reply} <- authority_changes() do
      {_, claims} = join(context)
      subscribe()
      task = call(method, MemberProof.mint(), path, body)
      {from, _} = command()
      respond(from, reply)
      review(fn _ -> true end)
      assert Task.await(task).status == 200
      refute_received {:voice_cancel, _}
      assert live() == [claims["seat_id"]]

      # Without anybody in a call, the worker is not asked.
      start_fresh()
      task = call(method, MemberProof.mint(), path, body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == 200
      refute_received {:"$gen_call", _, _}
      start_fresh()
    end
  end

  test "a review without a clear answer ends every seat", context do
    [{method, path, body, reply} | _] = authority_changes()

    unclear = [
      nil,
      :not_sent,
      refuse("unavailable"),
      refuse("unknown"),
      # A worker from before this command.
      refuse("invalid"),
      %{},
      %{allowed: [true]},
      %{allowed: [true, true, true]},
      %{allowed: [true, 1]},
      %{allowed: [true, nil]},
      %{allowed: [true, true], more: 1}
    ]

    for answer <- unclear do
      join(context)
      join(other(context))
      subscribe()
      task = call(method, MemberProof.mint(), path, body)
      {from, _} = command()
      respond(from, reply)
      {from, %{"op" => "voice_review"}} = command()
      if is_map(answer), do: respond(from, answer), else: GenServer.reply(from, answer)
      # The change itself was saved, and nobody is left in a call.
      assert Task.await(task).status == 200, inspect(answer)
      assert_received {:voice_cancel, %{target: :community, reason: :authority, seats: [_, _]}}
      assert live() == []
      start_fresh()
    end
  end

  test "a long list is reviewed in parts, and one unclear part ends every seat", context do
    seat = %{generation: 3, channel: "voice", seat: "listen"}
    expires = System.system_time(:millisecond) + 60_000

    fill = fn ->
      for n <- 1..70 do
        {:ok, reservation} = VoiceLeases.reserve(scope(), "session-#{n}")
        {:ok, _} = VoiceLeases.admit(reservation, Map.merge(seat, %{member: "m_#{n}", session_expires: expires}))
      end
    end

    [{method, path, body, reply} | _] = authority_changes()

    change = fn ->
      task = call(method, context.token, path, body)
      {from, _} = command()
      respond(from, reply)
      task
    end

    fill.()
    task = change.()
    gone = ["m_7", "m_70"]
    parts = for _ <- 1..2, do: review(&(&1["member"] not in gone))
    assert Enum.map(parts, &length/1) == [64, 6]
    assert parts |> Enum.concat() |> Enum.uniq() |> length() == 70
    assert Task.await(task).status == 200
    assert length(live()) == 68

    task = change.()
    review(fn _ -> true end)
    {from, _} = command()
    respond(from, refuse("unavailable"))
    assert Task.await(task).status == 200
    assert live() == []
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

  test "an admission authorized before a change is decided again after it", context do
    owner = MemberProof.mint()

    for {method, path, body, reply} <- authority_changes(), {answer, status} <- [{:denied, 403}, {:admitted, 200}] do
      # The worker has allowed the seat, but its answer is still on the way.
      admission = voice(:post, context.token, "/admit", %{channel_id: "voice", seat: "publish"})
      {admission_from, %{"op" => "voice_admit"} = first} = command()

      change = call(method, owner, path, body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(change).status == 200
      respond(admission_from, admitted(context))

      # The old answer does not count, whatever the change was.
      {from, second} = command()
      assert second == first
      assert live() == []
      respond(from, if(answer == :denied, do: refuse("denied"), else: admitted(context)))
      assert Task.await(admission).status == status
      assert length(live()) == if(answer == :denied, do: 0, else: 1)
      start_fresh()
    end
  end

  test "an admission gives up when rights keep changing", context do
    [{method, path, body, reply} | _] = authority_changes()
    admission = voice(:post, context.token, "/admit", %{channel_id: "voice", seat: "publish"})

    for _ <- 1..3 do
      {admission_from, %{"op" => "voice_admit"}} = command()
      change = call(method, MemberProof.mint(), path, body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(change).status == 200
      respond(admission_from, admitted(context))
    end

    assert Task.await(admission).status == 409
    refute_received {:"$gen_call", _, _}
    assert live() == []
  end

  test "an admission authorized before a logout or an unclear change leaves no lease after it", context do
    [{method, path, body, _} | _] = authority_changes()
    logout = {:delete, context.token, "/membership/session", nil, %{}, 204}
    unclear = {method, MemberProof.mint(), path, body, refuse("unknown"), 503}

    for {method, actor, path, body, reply, status} <- [logout, unclear] do
      admission = voice(:post, context.token, "/admit", %{channel_id: "voice", seat: "publish"})
      {admission_from, %{"op" => "voice_admit"}} = command()
      change = call(method, actor, path, body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(change).status == status

      respond(admission_from, admitted(context))
      assert Task.await(admission).status == 409
      assert live() == []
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
    review(without(context))
    assert Task.await(kick).status == 200

    respond(renewal_from, admitted(context))
    assert Task.await(renewal).status == 403
    assert subscribe().seats == []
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
    for _ <- 1..32, do: send(self(), :noise)
    all_unavailable.()
    for _ <- 1..32, do: assert_received(:noise)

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

  test "a lease process that does not answer gives 503 and no false success", context do
    {lease, _} = join(context)
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    :sys.suspend(VoiceLeases)
    [{method, path, body, reply} | _] = authority_changes()

    kick = call(method, MemberProof.mint(), path, body)
    {from, _} = command()
    respond(from, reply)

    [leave, logout] =
      for {token, path} <- [
            {MemberProof.mint(), "/membership"},
            {context.token, "/membership/session"}
          ] do
        task = call(:delete, token, path, nil)
        {from, _} = command()
        respond(from, %{})
        task
      end

    others =
      for {method, path, body} <- [
            {:post, "/grant", %{lease: lease}},
            {:post, "/renew", %{lease: lease}},
            {:delete, "/lease", %{lease: lease}},
            {:post, "/admit", %{channel_id: "voice", seat: "publish"}}
          ],
          do: voice(method, context.token, path, body)

    for task <- [kick, leave, logout | others], do: assert(Task.await(task, 15_000).status == 503)
    refute_received {:"$gen_call", _, _}

    # The kick and the departure were saved, so clients still reload.
    for _ <- 1..2, do: assert_receive({:live, %{kind: "update"}})

    # The queued revocations still take effect.
    :sys.resume(VoiceLeases)
    assert subscribe().seats == []
  end

  test "a change of rights waits for a slow lease process, then reports success", context do
    {lease, claims} = join(context)
    subscribe()
    :sys.suspend(VoiceLeases)

    changes =
      for {method, path, body, reply} <- authority_changes() do
        task = call(method, MemberProof.mint(), path, body)
        {from, _} = command()
        respond(from, reply)
        task
      end

    # The seat may still be live, so nothing says that the change is done.
    assert Enum.all?(Task.yield_many(changes, 200), fn {_, result} -> result == nil end)
    refute_received {:voice_cancel, _}

    :sys.resume(VoiceLeases)
    # Each change that still finds the seat asks about it.
    answer_reviews(changes, without(context))
    assert Enum.all?(changes, &(Task.await(&1).status == 200))
    assert_cancelled(claims, :seats, :authority)
    refuse_lease(context, lease)
  end

  test "a dead lease process leaves no seat open after rights were taken away", context do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)

    for {method, path, body, reply} <- authority_changes() do
      {lease, _} = join(context)
      # The worker has allowed another seat, but its answer is still on the way.
      admission = voice(:post, context.token, "/admit", %{channel_id: "voice", seat: "publish"})
      {admission_from, %{"op" => "voice_admit"}} = command()

      # An SFU sees the process stop and closes every seat it holds.
      {:ok, _, server} = VoiceLeases.subscribe(scope())
      monitor = Process.monitor(server)
      :ok = stop_supervised(VoiceLeases)
      assert_receive {:DOWN, ^monitor, :process, _, _}

      change = call(method, MemberProof.mint(), path, body)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(change).status == 503
      # The change was saved, so clients still reload.
      assert_receive {:live, %{kind: "update"}}

      start_supervised!(VoiceLeases)
      respond(admission_from, admitted(context))
      assert Task.await(admission).status == 409
      refuse_lease(context, lease)
      assert subscribe().seats == []
      start_fresh()
    end
  end

  test "a lease process that dies during a change leaves no seat open", context do
    {lease, _} = join(context)
    server = Process.whereis(VoiceLeases)
    :sys.suspend(server)
    [{method, path, body, reply} | _] = authority_changes()
    change = call(method, MemberProof.mint(), path, body)
    {from, _} = command()
    respond(from, reply)
    assert Task.yield(change, 200) == nil

    monitor = Process.monitor(server)
    Process.exit(server, :kill)
    assert_receive {:DOWN, ^monitor, :process, _, :killed}
    assert Task.await(change).status == 503

    # Its supervisor starts it again without any lease.
    wait_until(fn -> is_pid(Process.whereis(VoiceLeases)) end)
    refuse_lease(context, lease)
    assert subscribe().seats == []
  end

  test "of two changes at once, the later one ends a seat that was opened in between", context do
    [{method, path, body, reply}, {method2, path2, body2, reply2} | _] = authority_changes()
    {_, claims} = join(context)
    subscribe()
    first = call(method, MemberProof.mint(), path, body)
    {first_from, _} = command()
    second = call(method2, MemberProof.mint(), path2, body2)
    {second_from, _} = command()

    respond(second_from, reply2)
    review(without(context))
    assert Task.await(second).status == 200
    assert_cancelled(claims, :seats, :authority)

    # The first change is still open. One seat is admitted, another is on its way.
    {lease, claims} = join(context)
    neighbour = other(context)
    admission = voice(:post, neighbour.token, "/admit", %{channel_id: "voice", seat: "publish"})
    {admission_from, _} = command()

    respond(first_from, reply)
    review(without(context))
    assert Task.await(first).status == 200
    assert_cancelled(claims, :seats, :authority)
    respond(admission_from, admitted(neighbour))
    {again, %{"op" => "voice_admit"}} = command()
    respond(again, admitted(neighbour))
    assert Task.await(admission).status == 200
    refuse_lease(context, lease)
    assert length(live()) == 1

    # Both answers at the same moment. Each review sees the seats that are left.
    {_, _} = join(context)
    tasks = for _ <- 1..2, do: call(method, MemberProof.mint(), path, body)
    froms = for _ <- tasks, do: elem(command(), 0)
    for from <- froms, do: respond(from, reply)
    answer_reviews(tasks, without(context))
    assert Enum.map(tasks, &Task.await(&1).status) == [200, 200]
    assert length(live()) == 1
  end

  test "a seat whose review is under way cannot be renewed past it", context do
    {lease, _} = join(context)
    [{method, path, body, reply} | _] = authority_changes()
    change = call(method, MemberProof.mint(), path, body)
    {from, _} = command()
    respond(from, reply)
    {review_from, %{"op" => "voice_review"}} = command()

    # The worker answered this renewal before the change.
    renewal = voice(:post, context.token, "/renew", %{lease: lease})
    {renewal_from, %{"op" => "voice_admit"}} = command()
    respond(renewal_from, admitted(context))
    assert Task.await(renewal).status == 200

    respond(review_from, %{allowed: [false]})
    assert Task.await(change).status == 200
    refuse_lease(context, lease)
    assert live() == []
  end

  # Answer every review until all `tasks` are done.
  defp answer_reviews(tasks, allowed?) do
    receive do
      {:"$gen_call", from, {_, bytes, _}} ->
        %{"op" => "voice_review", "seats" => seats} = Jason.decode!(bytes)
        respond(from, %{allowed: Enum.map(seats, allowed?)})
        answer_reviews(tasks, allowed?)
    after
      50 ->
        if Enum.any?(tasks, &Process.alive?(&1.pid)), do: answer_reviews(tasks, allowed?), else: :ok
    end
  end

  # Neither a new grant nor a renewal, and the worker is not even asked.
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
