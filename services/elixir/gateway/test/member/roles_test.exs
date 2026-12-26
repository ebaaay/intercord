defmodule Intercord.Gateway.Member.RolesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  test "roles routes preserve the revisioned worker contract and reject malformed replacement bodies" do
    token = encode(:crypto.strong_rand_bytes(32))
    task = Task.async(fn -> get(auth(token), community() <> "/roles") end)
    {from, params} = command()
    assert params == %{"op" => "roles", "session" => sha(token)}

    respond(from, %{
      revision: 7,
      roles: [%{id: "everyone"}],
      assignments: [],
      channels: [%{id: "general"}],
      effectivePermissions: []
    })

    assert Task.await(task) |> json_response(200) == %{
             "revision" => 7,
             "roles" => [%{"id" => "everyone"}],
             "assignments" => [],
             "channels" => [%{"id" => "general"}],
             "effectivePermissions" => []
           }

    for payload <- [
          Jason.encode!(%{revision: 7, roles: [], assignments: [], channels: []}),
          Jason.encode!(%{revision: 7, roles: [], assignments: [], channels: [%{}, %{}]}),
          Jason.encode!(%{revision: -1, roles: [], assignments: [], channels: [%{}]})
        ] do
      assert put(auth(token), community() <> "/roles", payload).status == 422
      refute_received {:"$gen_call", _, _}
    end
  end
end
