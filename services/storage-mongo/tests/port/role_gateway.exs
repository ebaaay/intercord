# Run by role_commands.rs with a real worker and MongoDB, using the gateway plug.
import ExUnit.Assertions
import Plug.Conn
alias Intercord.Gateway.{MemberGateway, MemberProof, MemberStore, UploadSlots, VoiceAdmission, VoiceLeases}

[worker, file] = System.argv()

%{"joins" => joins, "tokens" => [owner, speaker, listener]} =
  file |> File.read!() |> Jason.decode!()

origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")
scope = {origin, community}
prefix = "/v1/communities/" <> community

config = %{
  executable: worker,
  origin: origin,
  community: community,
  voice_enabled: true,
  issuer: "https://id.intercord.test"
}

Application.put_env(:gateway, :membership, config)
{:ok, _} = UploadSlots.start_link([])
{:ok, _} = VoiceLeases.start_link([])
{:ok, store} = MemberStore.start_link(config)

ready = fn ready, retries ->
  case MemberStore.request(%{op: "ping"}) do
    {:ok, _} ->
      :ok

    _ when retries > 0 ->
      Process.sleep(100)
      ready.(ready, retries - 1)

    other ->
      flunk("worker readiness returned #{inspect(other)}")
  end
end

ready.(ready, 100)
# This fresh fixture has no previous worker or in-flight authority writes.
:sys.replace_state(store, &%{&1 | voice_ready_at: System.monotonic_time(:millisecond)})
for join <- joins, do: assert({:ok, %{"active" => true}} = MemberStore.request(join))

channels =
  for {id, type, position} <- [
        {"general", "text", 0},
        {"talk", "voice", 1},
        {"other", "voice", 2}
      ],
      do: %{id: id, name: id, type: type, position: position}

assert {:ok, _} =
         MemberStore.request(%{
           op: "replace_channels",
           session: MemberProof.digest(owner),
           revision: 0,
           channels: channels
         })

# The answer does not wait for the review of the seats.
reviewed = fn reviewed, retries ->
  if Enum.any?(:sys.get_state(VoiceLeases).leases, fn {_, lease} -> lease.check != nil end) do
    assert retries > 0
    Process.sleep(20)
    reviewed.(reviewed, retries - 1)
  end
end

call = fn method, path, fields, token ->
  conn =
    Plug.Test.conn(method, prefix <> path, fields && Jason.encode!(fields))
    |> Map.put(:host, URI.parse(origin).host)
    |> put_req_header("x-forwarded-proto", "https")
    |> put_req_header("content-type", "application/json")
    |> put_req_header("authorization", "Bearer " <> token)
    |> MemberGateway.call([])

  assert conn.status == 200, "#{method} #{path}: #{conn.status} #{conn.resp_body}"
  reply = Jason.decode!(conn.resp_body)
  refute Map.has_key?(reply, "voice")
  reviewed.(reviewed, 500)
  reply
end

editor = "/role-settings"
assert call.("GET", "", nil, owner)["memberRoles"] == %{"version" => 1}

new = fn name, permissions ->
  call.(
    "POST",
    editor,
    %{name: name, permissions: permissions, hoist: false, color: nil, requestId: name},
    owner
  )["role"]["id"]
end

role = new.("talkers", "3145728")
spare = new.("spare", "0")

assign = fn join, give, request ->
  call.(
    "PUT",
    editor <> "/members/" <> join["member"],
    %{role: role, generation: 1, give: give, requestId: request},
    owner
  )
end

assert assign.(Enum.at(joins, 1), true, "speaker")["changed"]
assert assign.(Enum.at(joins, 2), true, "listener")["changed"]

admit = fn token, channel, seat ->
  {:ok, reservation} = VoiceLeases.reserve(scope, MemberProof.digest(token))
  {:ok, admitted} = VoiceAdmission.authorize(MemberProof.digest(token), channel, seat)
  {:ok, lease} = VoiceLeases.admit(reservation, admitted)
  lease.token
end

spoken = admit.(speaker, "talk", "publish")
heard = admit.(listener, "talk", "listen")
untouched = admit.(owner, "other", "publish")
lookup = fn lease, token -> VoiceLeases.lookup(scope, lease, MemberProof.digest(token)) end

assert call.(
         "PUT",
         editor <> "/order",
         %{from: [role, spare], to: [spare, role], requestId: "move"},
         owner
       )["changed"]

assert {:ok, _} = lookup.(spoken, speaker)
assert {:ok, _} = lookup.(heard, listener)
assert {:ok, _} = lookup.(untouched, owner)

patch = %{from: %{permissions: "3145728"}, to: %{permissions: "1048576"}, requestId: "no-speak"}
assert call.("PATCH", editor <> "/" <> role, patch, owner)["changed"]
assert {:error, :expired} = lookup.(spoken, speaker)
assert {:ok, _} = lookup.(heard, listener)
assert {:ok, _} = lookup.(untouched, owner)

assert assign.(Enum.at(joins, 2), false, "no-connect")["changed"]
assert {:error, :expired} = lookup.(heard, listener)
assert {:ok, _} = lookup.(untouched, owner)
assert call.("DELETE", editor <> "/" <> spare, %{requestId: "delete"}, owner)["changed"]
assert {:ok, _} = lookup.(untouched, owner)

legacy =
  for {code, position} <- Enum.with_index([0x3164, 0x2800, 0x200B, 0xFE0F], 246),
      do: %{
        id: "old-#{position}",
        name: <<code::utf8>>,
        position: position,
        color: "#AbCdEF",
        hoist: false,
        permissions: "18446744073709551615"
      }

stored = call.("GET", "/roles", nil, owner)

put = %{
  revision: stored["revision"],
  roles: stored["roles"] ++ legacy,
  assignments: [],
  channels: Enum.map(stored["channels"], &Map.take(&1, ["id", "overwrites"]))
}

call.("PUT", "/roles", put, owner)
legacy_entries = call.("GET", editor, nil, owner)["roles"]

for role <- legacy do
  assert Enum.find(legacy_entries, &(&1["id"] == role.id))["name"] == role.name
end

old = hd(legacy)
patch = %{from: %{hoist: false}, to: %{hoist: true}, requestId: "old-hoist"}
assert call.("PATCH", editor <> "/" <> old.id, patch, owner)["role"]["name"] == old.name
assert {:ok, _} = lookup.(untouched, owner)

for role <- legacy do
  patch = %{from: %{name: role.name}, to: %{name: "Repaired"}, requestId: role.id}

  assert %{"name" => "Repaired", "color" => "#AbCdEF", "position" => position} =
           call.("PATCH", editor <> "/" <> role.id, patch, owner)["role"]

  assert position == role.position
end

GenServer.stop(store)
