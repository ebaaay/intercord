defmodule Intercord.Gateway.Member.RenewalTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed, VoiceLeases}

  @origin "https://intercord.test"

  defp renew(token, body), do: post(auth(token), community() <> "/membership/session/renew", body)
  defp scope, do: {@origin, id()}

  defp seat(session) do
    {:ok, reservation} = VoiceLeases.reserve(scope(), session)

    {:ok, lease} =
      VoiceLeases.admit(reservation, %{
        member: "m_" <> random(),
        generation: 1,
        channel: "voice",
        seat: "listen",
        session_expires: System.system_time(:millisecond) + 60_000
      })

    lease.token
  end

  test "sends only digests and answers with metadata, without any bearer" do
    {token, next} = {random(), random()}
    member = "m_" <> random()

    # Twice, as a client does that missed the first answer.
    for _ <- 1..2 do
      task = Task.async(fn -> renew(token, Jason.encode!(%{next: sha(next)})) end)
      answer(%{"op" => "renew", "session" => sha(token), "next" => sha(next)}, active(member))
      conn = Task.await(task)
      assert get_resp_header(conn, "cache-control") == ["no-store"]

      assert %{
               "metadata" =>
                 %{"origin" => @origin, "member_id" => ^member, "remaining_ms" => remaining} =
                   metadata
             } = body = json_response(conn, 200)

      assert map_size(body) == 1 and map_size(metadata) == 4
      assert metadata["community_id"] == id()
      assert remaining in 890_000..900_000
      # Neither a bearer, a digest nor the sign-in ID.
      for secret <- [token, next, sha(token), sha(next), sha(member)],
          do: refute(conn.resp_body =~ secret)
    end
  end

  test "refuses a wrong request before the worker is asked" do
    token = random()
    next = sha(random())

    for {body, status} <- [
          {%{}, 422},
          {%{next: nil}, 422},
          {%{next: String.upcase(next)}, 422},
          {%{next: next <> "0"}, 422},
          {%{next: next <> "\n"}, 422},
          {%{next: random()}, 422},
          {%{next: next, session: next}, 422},
          {[next], 400}
        ] do
      assert renew(token, Jason.encode!(body)).status == status
    end

    assert renew(token, ~s({"next":"#{next}","next":"#{next}"})).status == 400
    for bad <- ["short", ""], do: assert(renew(bad, Jason.encode!(%{next: next})).status == 401)
    refute_received {:"$gen_call", _, _}
  end

  test "passes on each refusal, and only the end of a sign-in ends its voice seats" do
    for {error, status, kept} <- [
          {"rate_limited", 429, true},
          {"invalid", 422, true},
          {"unavailable", 503, true},
          {"unknown", 503, true},
          {"unauthorized", 401, false},
          {"reused", 401, false}
        ] do
      {token, other} = {random(), random()}
      {mine, theirs} = {seat(sha(token)), seat(sha(other))}
      task = Task.async(fn -> renew(token, Jason.encode!(%{next: sha(random())})) end)
      {from, %{"op" => "renew"}} = command()
      respond(from, %{ok: false, error: error})
      assert Task.await(task).status == status
      assert match?({:ok, _}, VoiceLeases.lookup(scope(), mine, sha(token))) == kept, error
      assert {:ok, _} = VoiceLeases.lookup(scope(), theirs, sha(other))
    end
  end

  test "an early renewal hears how long to wait" do
    task = Task.async(fn -> renew(random(), Jason.encode!(%{next: sha(random())})) end)
    {from, _} = command()
    respond(from, %{ok: false, error: "rate_limited", retryAfterMs: 42_001, slowmode: false})
    conn = Task.await(task)
    assert json_response(conn, 429)["retryAfterMs"] == 42_001
    assert get_resp_header(conn, "retry-after") == ["43"]
  end

  test "an answer that is not one for this renewal is an outage, not a new session" do
    member = "m_" <> random()

    for reply <- [
          %{active(member) | active: false},
          %{active(member) | expires: System.system_time(:millisecond) - 1},
          %{active(member) | expires: System.system_time(:millisecond) + 1_000_000},
          %{active(member) | expires: "soon"},
          %{active(member) | member: "guest"},
          %{}
        ] do
      token = random()
      task = Task.async(fn -> renew(token, Jason.encode!(%{next: sha(random())})) end)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == 503
    end
  end

  test "a call goes on with the next bearer, and signing out with it ends the seat" do
    {first, second, third} = {random(), random(), random()}
    member = "m_" <> random()
    lease = seat(sha(first))
    other = seat(sha(random()))

    for {token, next} <- [{first, second}, {second, third}] do
      task = Task.async(fn -> renew(token, Jason.encode!(%{next: sha(next)})) end)
      answer(%{"op" => "renew", "session" => sha(token), "next" => sha(next)}, active(member))
      assert Task.await(task).status == 200
    end

    for token <- [first, second, third] do
      assert {:ok, %{session: session}} = VoiceLeases.lookup(scope(), lease, sha(token))
      # The SFU sees one session throughout.
      assert session == sha(first)
    end

    assert {:error, :expired} = VoiceLeases.lookup(scope(), other, sha(third))
    task = Task.async(fn -> delete(auth(third), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => sha(third)}, %{ended: true})
    assert Task.await(task).status == 204
    assert {:error, :expired} = VoiceLeases.lookup(scope(), lease, sha(third))
  end

  test "a replaced bearer that the worker does not know ends no call, one that ended the sign-in does" do
    unauthorized = %{ok: false, error: "unauthorized"}
    sign_out = fn token -> delete(auth(token), community() <> "/membership/session") end

    for {call, reply, status, kept} <- [
          {sign_out, %{}, 204, true},
          {&delete(auth(&1), community() <> "/membership"), unauthorized, 401, true},
          {&renew(&1, Jason.encode!(%{next: sha(random())})), unauthorized, 401, true},
          {sign_out, %{ended: true}, 204, false},
          {&renew(&1, Jason.encode!(%{next: sha(random())})), %{unauthorized | error: "reused"},
           401, false}
        ] do
      {first, second} = {random(), random()}
      lease = seat(sha(first))
      :ok = VoiceLeases.follow(scope(), sha(first), sha(second))
      task = Task.async(fn -> call.(first) end)
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == status
      assert match?({:ok, _}, VoiceLeases.lookup(scope(), lease, sha(second))) == kept
    end
  end

  test "a renewal is not reported while the voice leases cannot follow it" do
    stop_supervised!(VoiceLeases)
    token = random()
    task = Task.async(fn -> renew(token, Jason.encode!(%{next: sha(random())})) end)
    {from, _} = command()
    respond(from, active("m_" <> random()))
    assert Task.await(task).status == 503
  end

  test "a live socket asks with the sign-in's ID, so replacing the bearer does not end it" do
    session = sha(random())
    member = "m_" <> random()
    parent = self()

    socket =
      Task.async(fn ->
        {:push, _, state} = ChannelLiveSocket.init({@origin, id(), session, nil})
        send(parent, :open)
        event = receive(do: ({:live, _} = event -> event))
        ChannelLiveSocket.handle_info(event, state)
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(%{"op" => "auth", "session" => sha(member)}, active(member))
    assert_receive :open
    LiveFeed.publish_catalog(@origin, id())
    answer(%{"op" => "auth", "session" => sha(member)}, active(member))
    assert {:push, _, state} = Task.await(socket)
    refute inspect(state) =~ session
  end
end
