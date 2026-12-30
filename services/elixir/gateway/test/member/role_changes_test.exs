defmodule Intercord.Gateway.Member.RoleChangesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  defp role(id, position),
    do: %{
      id: id,
      name: "Talkers",
      color: nil,
      hoist: false,
      position: position,
      permissions: "1048576"
    }

  defp list, do: %{roles: [Map.put(role("everyone", 0), :editable, true)], own: "268435456"}

  defp routes do
    new = role("role-" <> String.duplicate("A", 22), 1)
    member = "m_" <> random()
    saved = %{retry: false, changed: true, voice: ["talk"]}

    [
      {"GET", "", nil, %{op: "role_settings"}, list()},
      {"POST", "", Map.merge(Map.drop(new, [:id, :position]), %{requestId: "c"}),
       Map.merge(Map.drop(new, [:id, :position]), %{op: "role_create", request_id: "c"}),
       Map.put(saved, :role, new)},
      {"PATCH", "/order", %{from: %{hoist: false}, to: %{hoist: true}, requestId: "u"},
       %{
         op: "role_update",
         role: "order",
         from: %{hoist: false},
         to: %{hoist: true},
         request_id: "u"
       }, Map.put(saved, :role, %{role("order", 1) | hoist: true})},
      {"DELETE", "/talkers", %{requestId: "d"},
       %{op: "role_delete", role: "talkers", request_id: "d"}, saved},
      {"PUT", "/order", %{from: ["a", "b"], to: ["b", "a"], requestId: "o"},
       %{op: "role_move", from: ["a", "b"], to: ["b", "a"], request_id: "o"}, saved},
      {"PUT", "/members/" <> member,
       %{generation: 3, role: "talkers", give: false, requestId: "m"},
       %{
         op: "member_role",
         member: member,
         generation: 3,
         role: "talkers",
         give: false,
         request_id: "m"
       }, saved}
    ]
  end

  defp send_route(conn, method, path, fields),
    do:
      dispatch(
        conn,
        @endpoint,
        method,
        community() <> "/role-settings" <> path,
        fields && Jason.encode!(fields)
      )

  defp wire(map), do: map |> Jason.encode!() |> Jason.decode!()

  test "every route authenticates, validates bodies and replies, and strips voice" do
    token = random()

    for {method, path, input, command, reply} <- routes() do
      assert send_route(request(), method, path, input).status == 401

      if input do
        assert send_route(auth(token), method, path, %{}).status == 422
        assert send_route(auth(token), method, path, Map.put(input, :extra, true)).status == 422
      else
        assert send_route(auth(token), method, path, %{extra: true}).status == 400
      end

      refute_received {:"$gen_call", _, _}

      for {answer, status} <- [
            {reply, 200},
            {Map.put(reply, :extra, true), 503},
            {%{ok: false, error: "invalid"}, if(method == "GET", do: 404, else: 422)}
          ] do
        task = Task.async(fn -> send_route(auth(token), method, path, input) end)
        answer(wire(Map.put(command, :session, sha(token))), answer)
        conn = Task.await(task)
        assert conn.status == status, "#{method} #{path}"
        if status == 200, do: assert(json_response(conn, 200) == wire(Map.delete(reply, :voice)))
      end
    end
  end

  test "metadata offers role management only for the worker's supported version" do
    for {flag, expected, status} <- [
          {%{}, nil, 200},
          {%{memberRoles: %{version: 1}}, %{"version" => 1}, 200},
          {%{memberRoles: %{version: 1, extra: true}}, nil, 503}
        ] do
      task = Task.async(fn -> get(request(), community()) end)

      answer(
        %{"op" => "ping"},
        Map.merge(%{origin: "https://intercord.test", communityId: id(), direct: true}, flag)
      )

      if status == 200,
        do: answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})

      assert json_response(Task.await(task), status)["memberRoles"] == expected
    end
  end
end
