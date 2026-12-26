defmodule Intercord.Gateway.VoiceGatewayTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest
  import Plug.Conn
  alias Intercord.Gateway.{MemberProof, MemberStore, Retro, VoiceGrant, VoiceLeases}

  @endpoint Intercord.Gateway.Endpoint
  @origin "https://intercord.test"
  @scope {@origin, Retro.id()}
  @community "/v1/communities/" <> Retro.id()

  # The test process stands in for the storage worker.
  setup do
    config = %{
      origin: @origin,
      community: Retro.id(),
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
      |> dispatch(@endpoint, method, @community <> path, body && Jason.encode!(body))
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
    {lease["lease"], grant(context, lease["lease"])}
  end

  defp grant(context, lease) do
    response =
      voice(:post, context.token, "/grant", %{lease: lease}) |> Task.await() |> json_response(200)

    assert response |> Map.keys() |> Enum.sort() == ~w(channel_id expires_at grant seat version)
    {:ok, claims} = VoiceGrant.verify(VoiceGrant.public_key(context.config), response["grant"])
    assert claims["expires_at"] == response["expires_at"]
    claims
  end

  defp subscribe do
    {:ok, snapshot, _} = VoiceLeases.subscribe(@scope)
    snapshot
  end

  defp assert_cancelled(claims, target, reason) do
    assert_received {:voice_cancel, %{scope: @scope, target: ^target, reason: ^reason, seats: seats}}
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
    assert claims["origin"] == @origin and claims["community"] == Retro.id()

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

    path = @community <> "/voice/grant"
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
    assert %{"lease" => ^lease} = Task.await(task) |> json_response(200)
    assert grant(context, lease)["seat_id"] == claims["seat_id"]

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
      assert voice(:post, context.token, "/grant", %{lease: lease}) |> Task.await() |> response(403)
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

  test "a kick, timeout, role, channel or owner change cancels before it reports", context do
    owner = MemberProof.mint()

    for {method, path, body, reply} <- authority_changes() do
      {lease, claims} = join(context)
      subscribe()
      task = call(method, owner, path, body)
      {from, _} = command()
      respond(from, reply)
      assert %{status: 200} = Task.await(task)
      assert_cancelled(claims, :community, :authority)
      assert voice(:post, context.token, "/grant", %{lease: lease}) |> Task.await() |> response(403)
      start_fresh()
    end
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
    {_, claims} = join(context, %{expires: System.system_time(:millisecond) + 300})
    assert claims["expires_at"] - claims["issued_at"] <= 300
    subscribe()
    assert_receive {:voice_cancel, %{target: :seats, reason: :expired, seats: [seat]}}, 2_000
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
    assert Task.await(kick).status == 200

    respond(renewal_from, admitted(context))
    assert Task.await(renewal).status == 403
    assert subscribe().seats == []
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
