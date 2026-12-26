defmodule Intercord.Gateway.Member.OwnershipTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  test "ownership transfer forwards only the scoped owner command and validates fields" do
    owner = random()
    target = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    body = Jason.encode!(%{target: target, target_generation: 3, revision: 0})
    task = Task.async(fn -> post(auth(token), community() <> "/ownership/transfer", body) end)
    {from, command} = command()

    assert command == %{
             "op" => "transfer_ownership",
             "session" => sha(token),
             "target" => target,
             "target_generation" => 3,
             "revision" => 0
           }

    respond(from, %{member: target, revision: 1, retry: false})

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => target,
             "revision" => 1,
             "retry" => false
           }

    # A request ID reaches the worker unchanged.
    body = %{target: target, target_generation: 3, revision: 0, request_id: "transfer-1"}

    task =
      Task.async(fn ->
        post(auth(token), community() <> "/ownership/transfer", Jason.encode!(body))
      end)

    {from, command} = command()
    assert command["request_id"] == "transfer-1" and map_size(command) == 6
    respond(from, %{member: target, revision: 1, retry: true})
    assert (Task.await(task) |> json_response(200))["retry"] == true

    for invalid <- [
          %{target: owner, target_generation: 0, revision: 0},
          %{target: "guest", target_generation: 1, revision: 0},
          %{target: target, target_generation: 1, revision: 0, extra: true},
          %{target: target, target_generation: 1, revision: 0, request_id: nil},
          %{target: target, target_generation: 1, revision: 0, request_id: 1},
          %{target: target, target_generation: 1, revision: 0, request_id: ""},
          %{target: target, target_generation: 1, revision: 0, request_id: "bad id"},
          %{target: target, target_generation: 1, revision: 0, request_id: "x\n"},
          %{target: target, target_generation: 1, revision: 0, request_id: "x", extra: true}
        ] do
      assert post(auth(token), community() <> "/ownership/transfer", Jason.encode!(invalid)).status ==
               422
    end
  end

  test "ownership consent accepts only the recipient's exact revision" do
    member = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))

    task =
      Task.async(fn ->
        post(auth(token), community() <> "/ownership/consent", Jason.encode!(%{revision: 2}))
      end)

    {from, command} = command()

    assert command == %{
             "op" => "consent_ownership",
             "session" => sha(token),
             "revision" => 2
           }

    respond(from, %{member: member, generation: 4, revision: 2})

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => member,
             "target_generation" => 4,
             "revision" => 2
           }

    for invalid <- [
          %{},
          %{revision: 0, extra: true},
          %{revision: -1},
          %{revision: 9_007_199_254_740_992}
        ] do
      assert post(auth(token), community() <> "/ownership/consent", Jason.encode!(invalid)).status ==
               422
    end
  end

  test "members read ownership revision while only the owner receives targets" do
    owner = "m_" <> random()
    target = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    task = Task.async(fn -> get(auth(token), community() <> "/ownership") end)
    {from, command} = command()
    assert command == %{"op" => "ownership", "session" => sha(token)}
    respond(from, %{owner: owner, revision: 2, targets: [%{member: target, generation: 4}]})

    assert Task.await(task) |> json_response(200) == %{
             "owner" => owner,
             "revision" => 2,
             "targets" => [%{"member" => target, "generation" => 4}]
           }

    task = Task.async(fn -> get(auth(token), community() <> "/ownership") end)
    {from, command} = command()
    assert command == %{"op" => "ownership", "session" => sha(token)}
    respond(from, %{owner: owner, revision: 2, targets: []})

    assert Task.await(task) |> json_response(200) == %{
             "owner" => owner,
             "revision" => 2,
             "targets" => []
           }

    for invalid <- [
          %{owner: owner, revision: 2, targets: [%{member: owner, generation: 1}]},
          %{owner: owner, revision: 2, targets: [%{member: target, generation: 0}]},
          %{owner: owner, revision: 2, targets: [%{member: target, generation: 1, extra: true}]},
          %{owner: "guest", revision: 2, targets: []}
        ] do
      task = Task.async(fn -> get(auth(token), community() <> "/ownership") end)
      {bad_from, _} = command()
      respond(bad_from, invalid)
      assert Task.await(task).status == 503
    end
  end
end
