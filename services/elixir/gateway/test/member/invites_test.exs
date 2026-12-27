defmodule Intercord.Gateway.Member.InvitesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  @id "inv-0123456789abcdef0123456789abcdef"

  defp invite(member, changes \\ %{}) do
    Map.merge(
      %{
        id: @id,
        inviter: member,
        created: 1_800_000_000_000,
        expires: 1_800_003_600_000,
        remaining: 4,
        maxUses: 5
      },
      changes
    )
  end

  defp send_json(token, path, body),
    do: Task.async(fn -> post(auth(token), community() <> path, Jason.encode!(body)) end)

  defp create(token, body \\ %{max_age: 3600, max_uses: 5, request_id: "req-1"}),
    do: send_json(token, "/invites", body)

  test "a new invite returns a code once and sends the worker only its digest" do
    token = random()
    member = "m_" <> random()

    codes =
      for retry <- [false, true] do
        task = create(token)
        {from, command} = command()
        digest = command["digest"]

        assert command == %{
                 "op" => "invite_create",
                 "session" => sha(token),
                 "digest" => digest,
                 "max_age" => 3600,
                 "max_uses" => 5,
                 "request_id" => "req-1"
               }

        respond(from, %{retry: retry, code: true, invite: invite(member)})
        reply = Task.await(task) |> json_response(200)
        assert reply["retry"] == retry

        assert reply["invite"] == %{
                 "id" => @id,
                 "inviter" => member,
                 "created" => 1_800_000_000_000,
                 "expires" => 1_800_003_600_000,
                 "remaining" => 4,
                 "max_uses" => 5
               }

        # The join route takes this code and sends the same digest.
        assert Intercord.Gateway.MemberProof.token?(reply["code"])
        assert sha(reply["code"]) == digest
        reply["code"]
      end

    assert length(Enum.uniq(codes)) == 2
  end

  test "every byte of a code is random" do
    codes =
      for _ <- 1..32 do
        task = create(random())
        {from, _} = command()
        respond(from, %{retry: false, code: true, invite: invite("m_" <> random())})
        reply = Task.await(task) |> json_response(200)
        Base.url_decode64!(reply["code"], padding: false)
      end

    # A position that is fixed or copied from another one would repeat itself.
    columns = codes |> Enum.map(&:binary.bin_to_list/1) |> Enum.zip_with(& &1)
    assert length(columns) == 32
    assert Enum.all?(columns, &(length(Enum.uniq(&1)) > 16))
    assert columns == Enum.uniq(columns)
  end

  test "a repeated request whose first code is in use returns no code" do
    token = random()

    for invite <- [invite("m_" <> random()), nil] do
      task = create(token)
      {from, _} = command()
      respond(from, %{retry: true, code: false, invite: invite})
      reply = Task.await(task) |> json_response(200)
      assert reply["code"] == nil and reply["retry"] == true
      assert is_nil(reply["invite"]) == is_nil(invite)
    end
  end

  test "malformed requests never reach the worker" do
    good = %{max_age: 3600, max_uses: 5, request_id: "req-1"}

    for {path, bodies} <- [
          {"/invites",
           [
             Map.delete(good, :max_age),
             Map.put(good, :extra, 1),
             %{good | max_age: 59},
             %{good | max_age: 604_801},
             %{good | max_age: 60.5},
             %{good | max_uses: 0},
             %{good | max_uses: 1_001},
             %{good | max_uses: "5"},
             %{good | request_id: "bad id"},
             %{good | request_id: nil}
           ]},
          {"/invites/revoke",
           [
             %{id: @id},
             %{id: String.upcase(@id), request_id: "r"},
             %{id: @id <> "0", request_id: "r"},
             %{id: nil, request_id: "r"},
             %{id: @id, request_id: ""},
             %{id: @id, request_id: "r", extra: 1}
           ]}
        ],
        body <- bodies do
      assert post(auth(random()), community() <> path, Jason.encode!(body)).status == 422
    end

    assert get(request(), community() <> "/invites").status == 401
    assert post(request(), community() <> "/invites", Jason.encode!(good)).status == 401
    assert get(auth(random()), community() <> "/invites?x=1").status == 400
    refute_received {:"$gen_call", _, _}
  end

  test "the list shows what the worker allows and never a digest" do
    token = random()
    member = "m_" <> random()
    task = Task.async(fn -> get(auth(token), community() <> "/invites") end)
    {from, command} = command()
    assert command == %{"op" => "invites", "session" => sha(token)}
    by_hand = invite(nil, %{created: nil, maxUses: nil})
    respond(from, %{all: true, invites: [invite(member), by_hand]})
    reply = Task.await(task) |> json_response(200)
    assert reply["all"] == true
    assert Enum.map(reply["invites"], & &1["inviter"]) == [member, nil]

    assert Enum.all?(
             reply["invites"],
             &(Enum.sort(Map.keys(&1)) == ~w(created expires id inviter max_uses remaining))
           )
  end

  test "an invite is revoked by its ID" do
    token = random()
    task = send_json(token, "/invites/revoke", %{id: @id, request_id: "r-1"})
    {from, command} = command()

    assert command == %{
             "op" => "invite_revoke",
             "session" => sha(token),
             "invite" => @id,
             "request_id" => "r-1"
           }

    respond(from, %{invite: @id, retry: false})
    assert Task.await(task) |> json_response(200) == %{"id" => @id, "retry" => false}
  end

  test "refusals keep their status" do
    for {error, status} <- [
          {"denied", 403},
          {"not_found", 404},
          {"conflict", 409},
          {"rate_limited", 429},
          {"too_many", 429},
          {"unauthorized", 401},
          {"unknown", 503}
        ],
        request <- [
          fn -> create(random()) end,
          fn -> send_json(random(), "/invites/revoke", %{id: @id, request_id: "r"}) end
        ] do
      task = request.()
      {from, _} = command()
      GenServer.reply(from, %{"ok" => false, "error" => error})
      reply = Task.await(task)
      assert reply.status == status
      refute reply.resp_body =~ "code"
    end
  end

  test "an answer that the worker cannot mean is refused" do
    member = "m_" <> random()

    for reply <- [
          %{retry: false, code: true, invite: nil},
          %{retry: false, code: false, invite: invite(member)},
          %{retry: true, code: true, invite: nil},
          %{retry: false, code: true, invite: invite("guest")},
          %{retry: false, code: true, invite: invite(member, %{remaining: 6})},
          %{retry: false, code: true, invite: invite(member, %{remaining: 0})},
          %{retry: false, code: true, invite: invite(member, %{id: "x"})},
          %{retry: false, code: true, invite: Map.put(invite(member), :digest, "d")},
          %{retry: false, code: true, invite: invite(nil)},
          %{retry: false, code: true, invite: invite(member), extra: 1}
        ] do
      task = create(random())
      {from, _} = command()
      respond(from, reply)
      assert Task.await(task).status == 503, inspect(reply)
    end

    task = send_json(random(), "/invites/revoke", %{id: @id, request_id: "r"})
    {from, _} = command()
    respond(from, %{invite: "inv-" <> String.duplicate("f", 32), retry: false})
    assert Task.await(task).status == 503
  end
end
