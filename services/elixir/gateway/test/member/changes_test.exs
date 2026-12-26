defmodule Intercord.Gateway.Member.ChangesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberGateway, VoiceLeases}

  # Whether voice seats end when the route changed something or may have. Use
  # :ends_voice for a route that can take rights from a member.
  @expected [
    {"POST", {:community, "/membership/resume"}, :keeps_voice},
    {"POST", {:community, "/membership/join"}, :keeps_voice},
    {"DELETE", {:community, "/membership/session"}, :keeps_voice},
    {"DELETE", {:community, "/membership"}, :ends_voice},
    {"PUT", {:community, "/channels"}, :ends_voice},
    {"PUT", {:community, "/roles"}, :ends_voice},
    {"POST", {:community, "/moderation/timeouts"}, :ends_voice},
    {"POST", {:community, "/moderation/kicks"}, :ends_voice},
    {"POST", {:community, "/ownership/transfer"}, :ends_voice},
    {"POST", {:community, "/ownership/consent"}, :keeps_voice},
    {"POST", {:community, "/attachments"}, :keeps_voice},
    {"POST", {:community, "/forums/:id/threads"}, :keeps_voice},
    {"POST", {:community, "/threads/:id/messages"}, :keeps_voice},
    {"PATCH", {:community, "/threads/:id"}, :keeps_voice},
    {"POST", "/v1/channels/:id/messages", :keeps_voice},
    {"POST", {:community, "/voice/admit"}, :keeps_voice},
    {"POST", {:community, "/voice/grant"}, :keeps_voice},
    {"POST", {:community, "/voice/renew"}, :keeps_voice},
    {"DELETE", {:community, "/voice/lease"}, :keeps_voice}
  ]

  # Found by their behaviour, so a new feature file cannot be left out.
  defp listed do
    features =
      for module <- Application.spec(:gateway, :modules),
          Code.ensure_loaded!(module),
          MemberGateway in Keyword.get(module.module_info(:attributes), :behaviour, []),
          do: module

    assert length(features) >= 8
    MemberGateway.membership_changes() ++ Enum.flat_map(features, & &1.changes())
  end

  defp url({:community, path}), do: community() <> url(path)
  defp url(path), do: String.replace(path, ":id", "thread-1")

  defp send_empty(conn, method, route),
    do: dispatch(conn, @endpoint, method, url(route), if(method == "DELETE", do: nil, else: "{}"))

  test "every route that is not a GET says whether it ends voice seats" do
    assert Enum.sort(listed()) == Enum.sort(@expected)

    # The route exists and is reached: it refuses a missing session or proof.
    for {method, route, _} <- listed() do
      assert send_empty(request(), method, route).status in [401, 422], "#{method} #{inspect(route)}"
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a method that a feature does not list is refused before the store is asked" do
    known = for {method, route, _} <- listed(), do: {method, route}

    for {_, route} <- known,
        method <- ~w(HEAD OPTIONS POST PUT PATCH DELETE),
        {method, route} not in known do
      assert send_empty(auth(random()), method, route).status == 404, "#{method} #{inspect(route)}"
    end

    refute_received {:"$gen_call", _, _}
  end

  # A valid body and worker reply for every route that ends voice seats.
  defp samples do
    target = "m_" <> random()
    general = %{id: "general", name: "general", type: "text", parentId: nil, position: 0, topic: nil, slowmode: 0}

    [
      {"DELETE", {:community, "/membership"}, nil, %{}},
      {"PUT", {:community, "/channels"}, %{revision: 1, channels: [general]}, %{revision: 2}},
      {"PUT", {:community, "/roles"},
       %{revision: 1, roles: [], assignments: [], channels: [%{id: "general", overwrites: []}]}, %{revision: 2}},
      {"POST", {:community, "/moderation/timeouts"},
       %{target: target, target_generation: 3, duration_seconds: 60, request_id: "t"},
       %{member: target, generation: 3, until: 1_800_000_000_000, revision: 1, retry: false}},
      {"POST", {:community, "/moderation/kicks"}, %{target: target, target_generation: 3, request_id: "k"},
       %{member: target, generation: 3, revision: 4, retry: false}},
      {"POST", {:community, "/ownership/transfer"}, %{target: target, target_generation: 3, revision: 1},
       %{member: target, revision: 2, retry: false}}
    ]
  end

  # Another member is in a call while the request runs. `reply` is a worker
  # answer, or `nil` when it never comes.
  defp outcome(method, route, body, reply) do
    scope = {"https://intercord.test", id()}
    :ok = VoiceLeases.revoke_scope(scope)
    {:ok, reservation} = VoiceLeases.reserve(scope, "another session")

    {:ok, _} =
      VoiceLeases.admit(reservation, %{
        member: "m_" <> random(),
        generation: 1,
        channel: "voice",
        seat: "listen",
        session_expires: System.system_time(:millisecond) + 60_000
      })

    task =
      Task.async(fn ->
        dispatch(auth(random()), @endpoint, method, url(route), body && Jason.encode!(body))
      end)

    if reply != :not_asked do
      {from, _} = command()
      if is_map(reply), do: respond(from, reply), else: GenServer.reply(from, reply)
    end

    status = Task.await(task).status
    :sys.get_state(LiveFeed)
    seats = map_size(:sys.get_state(VoiceLeases).leases)
    told = clients_told()
    refute_received {:"$gen_call", _, _}
    {status, seats, told}
  end

  defp clients_told do
    receive do
      {:live, %{kind: "update"}} -> :told
    after
      0 -> :not_told
    end
  end

  test "every route that ends voice seats does so when it changed something or may have" do
    ends = for {method, route, :ends_voice} <- listed(), do: {method, route}
    assert Enum.sort(ends) == Enum.sort(for {method, route, _, _} <- samples(), do: {method, route})
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for {method, route, body, reply} <- samples() do
      label = "#{method} #{inspect(route)}"

      # Saved: seats end and connected clients are told.
      status = if method == "DELETE", do: 204, else: 200
      assert outcome(method, route, body, reply) == {status, 0, :told}, label

      # Unclear: no answer, an unknown error, or a success that makes no sense.
      for unclear <- [nil, %{ok: false, error: "unknown"}, %{ok: true, odd: 1}] do
        assert outcome(method, route, body, unclear) == {503, 0, :not_told}, "#{label} #{inspect(unclear)}"
      end
    end
  end

  # Runs `request` while another member is in a call, and counts the seats left.
  defp seats_after(request, replies \\ []) do
    scope = {"https://intercord.test", id()}
    :ok = VoiceLeases.revoke_scope(scope)
    {:ok, reservation} = VoiceLeases.reserve(scope, "another session")
    expires = System.system_time(:millisecond) + 60_000
    seat = %{member: "m_" <> random(), generation: 1, channel: "voice", seat: "listen", session_expires: expires}
    {:ok, _} = VoiceLeases.admit(reservation, seat)
    task = Task.async(request)

    for reply <- replies do
      {from, _} = command()
      if reply, do: respond(from, reply), else: GenServer.reply(from, nil)
    end

    status = Task.await(task).status
    refute_received {:"$gen_call", _, _}
    {status, map_size(:sys.get_state(VoiceLeases).leases)}
  end

  test "clients are told to reload only after the voice seats have ended" do
    scope = {"https://intercord.test", id()}
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for {method, route, body, reply} <- samples() do
      :sys.suspend(VoiceLeases)

      task =
        Task.async(fn ->
          dispatch(auth(random()), @endpoint, method, url(route), body && Jason.encode!(body))
        end)

      {from, _} = command()
      respond(from, reply)
      # The seats may still be live, so a client that reloads now is too early.
      refute_receive {:live, _}, 100
      :sys.resume(VoiceLeases)
      assert Task.await(task).status in [200, 204]
      assert_receive {:live, %{kind: "update"}}
      assert {:ok, %{seats: []}, _} = VoiceLeases.subscribe(scope)
    end
  end

  test "a malformed request ends nobody's voice seat, whoever sends it" do
    for {method, route, body, _} <- samples(), body != nil do
      valid = Jason.encode!(body)
      plain = &put_req_header(&1, "content-type", "text/plain")

      for {conn, body, status} <- [
            {auth(random()), "", 400},
            {auth(random()), String.slice(valid, 0..-2//1), 400},
            {auth(random()), valid <> String.duplicate(" ", 262_144), 413},
            {plain.(auth(random())), valid, 415},
            {request(), valid, 401}
          ] do
        assert seats_after(fn -> dispatch(conn, @endpoint, method, url(route), body) end) == {status, 1},
               "#{method} #{inspect(route)} #{status}"
      end
    end
  end

  test "reading changes no rights, so it ends nobody's voice seat" do
    member = "m_" <> random()

    for path <- [
          "",
          "/channels",
          "/channels/live",
          "/roles",
          "/ownership",
          "/moderation/timeouts",
          "/attachments/att-" <> String.duplicate("a", 64),
          "/forums/help/threads",
          "/threads/thread-1"
        ] do
      # The worker's answer is lost, as it is when its queue is slow.
      assert seats_after(fn -> get(auth(random()), community() <> path) end, [nil]) == {503, 1}, path
    end

    for {path, reply} <- [
          {community() <> "/ownership", %{owner: member, revision: 1, targets: []}},
          {community() <> "/channels", %{revision: 1, channels: [], members: [member]}},
          {"/v1/channels/general/messages", %{members: [member], messages: []}}
        ] do
      assert seats_after(fn -> get(auth(random()), path) end, [reply]) == {200, 1}, path
    end
  end

  test "a refusal changed nothing, so it ends nobody's voice seat" do
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for {method, route, body, _} <- samples() do
      for {error, status} <- [
            {"unauthorized", 401},
            {"denied", 403},
            {"not_found", 404},
            {"conflict", 409},
            {"invalid", 422},
            {"rate_limited", 429}
          ] do
        assert outcome(method, route, body, %{ok: false, error: error}) == {status, 1, :not_told},
               "#{method} #{inspect(route)} #{error}"
      end

      # The worker never received the command.
      assert outcome(method, route, body, :not_sent) == {503, 1, :not_told}

      # The gateway refused the body and asked nobody.
      if body, do: assert(outcome(method, route, %{}, :not_asked) == {422, 1, :not_told})
    end
  end

  test "a lost answer to a route that takes no rights ends nobody's voice seat" do
    assert outcome("POST", {:community, "/ownership/consent"}, %{revision: 1}, nil) == {503, 1, :not_told}
    assert outcome("DELETE", {:community, "/membership/session"}, nil, nil) == {503, 1, :not_told}
  end
end
