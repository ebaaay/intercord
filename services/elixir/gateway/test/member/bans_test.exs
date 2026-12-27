defmodule Intercord.Gateway.Member.BansTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.MemberProof

  setup do
    %{token: random(), target: "m_" <> random(), by: "m_" <> random()}
  end

  # In its own process, so that the answers do not fill this one's mailbox.
  defp send_json(token, path, body),
    do: Task.async(fn -> post(auth(token), community() <> path, Jason.encode!(body)) end)

  defp read(token, query),
    do: Task.async(fn -> get(auth(token), community() <> "/bans" <> query) end)

  test "ban and unban forward the exact command and check the answer", context do
    %{token: token, target: target} = context

    for {path, op} <- [{"/bans", "ban"}, {"/bans/removals", "unban"}], reason <- [nil, "spam"] do
      body = %{target: target, request_id: "req-1"}
      body = if reason, do: Map.put(body, :reason, reason), else: body

      expected =
        body
        |> Map.new(fn {key, value} -> {Atom.to_string(key), value} end)
        |> Map.merge(%{"op" => op, "session" => sha(token)})

      task = send_json(token, path, body)
      answer(expected, %{member: target, retry: false})
      assert Task.await(task) |> json_response(200) == %{"member_id" => target, "retry" => false}

      for {error, status} <- [
            {"denied", 403},
            {"conflict", 409},
            {"unauthorized", 401},
            {"unavailable", 503}
          ] do
        task = send_json(token, path, body)
        answer(expected, %{ok: false, error: error})
        reply = Task.await(task)
        assert json_response(reply, status) |> Map.keys() == ["error"]
      end

      for bad <- [
            %{member: context.by, retry: false},
            %{member: target},
            %{member: target, retry: 1}
          ] do
        task = send_json(token, path, body)
        answer(expected, bad)
        assert Task.await(task).status == 503
      end

      for bad <- [
            Map.delete(body, :target),
            Map.delete(body, :request_id),
            %{body | target: "guest"},
            %{body | request_id: "bad/id"},
            Map.put(body, :target_generation, 1),
            Map.put(body, :reason, "a\nb"),
            Map.put(body, :reason, nil)
          ] do
        assert Task.await(send_json(token, path, bad)).status == 422
      end

      assert post(request(), community() <> path, Jason.encode!(body)).status == 401
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a kicked or banned member learns that, and nothing of it stays for the next request", %{token: token} do
    path = community() <> "/channels"

    told = fn reply ->
      task =
        Task.async(fn ->
          first = get(auth(token), path)
          # The proxy may send somebody else's request down the same connection.
          {json_response(first, 401), json_response(get(request(), path), 401)}
        end)

      answer(%{"op" => "channels", "session" => sha(token)}, Map.merge(%{ok: false, error: "unauthorized"}, reply))
      Task.await(task)
    end

    plain = %{"error" => "Unauthorized"}

    for why <- ["kicked", "banned"] do
      assert told.(%{because: why}) == {Map.put(plain, "code", why), plain}
    end

    # Only these words are passed on.
    for reply <- [%{}, %{because: "left"}, %{because: "<b>x</b>"}, %{because: nil}, %{because: ["kicked"]}] do
      assert told.(reply) == {plain, plain}
    end
  end

  test "the list is one checked page at a time", %{token: token, target: target, by: by} do
    ban = %{
      member: target,
      discordId: "175928847299117063",
      by: by,
      at: 1_800_000_000_000,
      reason: "spam"
    }

    ask = %{"op" => "bans", "session" => sha(token)}

    for page <- [
          %{bans: [], more: false},
          %{bans: [ban], more: false},
          %{bans: [%{ban | discordId: nil, reason: nil}], more: false}
        ] do
      task = read(token, "")
      answer(ask, page)
      assert Task.await(task) |> json_response(200) == page |> Jason.encode!() |> Jason.decode!()
    end

    first = "m_" <> String.duplicate("-", 43)
    task = read(token, "?after=" <> first)
    answer(Map.put(ask, "after", first), %{bans: [ban], more: false})
    assert Task.await(task).status == 200

    for bad <- [
          %{bans: [ban], more: true},
          %{bans: [ban, ban], more: false},
          %{bans: [Map.put(ban, :extra, 1)], more: false},
          %{bans: [%{ban | discordId: "0"}], more: false},
          %{bans: [%{ban | discordId: "18446744073709551616"}], more: false},
          %{bans: [%{ban | by: target}], more: false},
          %{bans: [%{ban | at: 0}], more: false},
          %{bans: [%{ban | reason: "a\nb"}], more: false},
          %{bans: []}
        ] do
      task = read(token, "")
      answer(ask, bad)
      assert Task.await(task).status == 503
    end

    for query <- [
          "?after=",
          "?after=guest",
          "?after=#{first}&after=#{first}",
          "?limit=1",
          "?" <> first
        ] do
      assert Task.await(read(token, query)).status == 400
    end

    assert get(request(), community() <> "/bans").status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "a banned person is told so, and nobody without a valid proof is", %{
    private: key,
    config: config
  } do
    me = "m_" <> random()
    told = %{"error" => "Forbidden", "code" => "banned"}
    proof = issue(key, me)

    task = Task.async(fn -> resume(proof.token) end)
    {from, %{"op" => "resume"}} = command()
    respond(from, %{ok: false, error: "banned"})
    assert Task.await(task) |> json_response(403) == told

    {:ok, verified} = MemberProof.verify(config, issue(key, me).token)
    offer = MemberProof.offer(config, verified, 0)

    for {error, body} <- [{"banned", told}, {"denied", %{"error" => "Forbidden"}}] do
      task = Task.async(fn -> accept(offer, 0) end)
      {from, %{"op" => "join"}} = command()
      respond(from, %{ok: false, error: error})
      assert Task.await(task) |> json_response(403) == body
    end

    # A forged proof or offer never reaches the store that knows the bans.
    for reply <- [resume(proof.token <> "x"), accept(offer <> "x", 0)] do
      refute Map.has_key?(json_response(reply, reply.status), "code")
    end

    refute_received {:"$gen_call", _, _}
  end
end
