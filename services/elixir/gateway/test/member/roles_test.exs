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

  defp reply(roles, extra \\ %{}) do
    Map.merge(
      %{revision: 7, roles: roles, assignments: [], channels: [%{id: "general"}], effectivePermissions: []},
      extra
    )
  end

  defp roles(count), do: for(n <- 1..count, do: %{"id" => "role-#{n}"})

  test "a roles reply with an unknown field or more than 250 roles is refused" do
    for {reply, status} <- [
          {reply(roles(250)), 200},
          {reply(roles(251)), 503},
          {reply([]), 503},
          {reply(roles(1), %{secret: "internal"}), 503}
        ] do
      task = Task.async(fn -> get(auth(random()), community() <> "/roles") end)
      {from, %{"op" => "roles"}} = command()
      respond(from, reply)
      assert Task.await(task).status == status
    end
  end

  test "an owner can save 250 roles but not 251" do
    body = fn count ->
      channels = [%{id: "general", overwrites: []}]
      Jason.encode!(%{revision: 7, roles: roles(count), assignments: [], channels: channels})
    end

    task = Task.async(fn -> put(auth(random()), community() <> "/roles", body.(250)) end)
    {from, %{"op" => "replace_roles", "roles" => sent}} = command()
    assert sent == roles(250)
    respond(from, %{revision: 8})
    assert Task.await(task).status == 200

    assert put(auth(random()), community() <> "/roles", body.(251)).status == 422
    refute_received {:"$gen_call", _, _}
  end
end
