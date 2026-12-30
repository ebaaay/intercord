# Run by audit_log.rs with a private MongoDB fixture: the route with the real worker.
import ExUnit.Assertions
alias Intercord.Gateway.{MemberGateway, MemberStore}

[worker, file] = System.argv()
%{"resume" => resume, "tokens" => [owner, plain], "target" => target} = file |> File.read!() |> Jason.decode!()
origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")

config = %{
  executable: worker,
  origin: origin,
  community: community,
  issuer: "https://id.intercord.test",
  key: :crypto.strong_rand_bytes(32)
}

Application.put_env(:gateway, :membership, config)
{:ok, store} = MemberStore.start_link(config)

ready = fn ready, retries ->
  case MemberStore.request(%{op: "ping"}) do
    {:ok, _} -> :ok
    _ when retries > 0 -> Process.sleep(100) && ready.(ready, retries - 1)
    other -> flunk("worker readiness returned #{inspect(other)}")
  end
end

ready.(ready, 100)
for command <- resume, do: assert({:ok, %{"active" => true}} = MemberStore.request(command))

get = fn token, path ->
  reply =
    Plug.Test.conn(:get, "#{origin}/v1/communities/#{community}#{path}")
    |> Plug.Conn.put_req_header("x-forwarded-proto", "https")
    |> Plug.Conn.put_req_header("authorization", "Bearer #{token}")
    |> MemberGateway.call([])

  {reply.status, Jason.decode!(reply.resp_body)}
end

assert {200, %{"auditLog" => %{"version" => 1}}} = get.(owner, "")

for {token, can} <- [{owner, true}, {plain, false}] do
  assert {200, %{"head" => %{"can" => %{"viewAuditLog" => ^can}}}} = get.(token, "/directory")
end

assert {403, %{"error" => "Forbidden"}} = get.(plain, "/audit-log")
assert {400, _} = get.(owner, "/audit-log?after=1")

walk = fn walk, query, seen ->
  {200, %{"entries" => entries, "next" => next}} = get.(owner, "/audit-log?limit=1" <> query)
  seen = seen ++ entries
  if next, do: walk.(walk, "&before=" <> next, seen), else: seen
end

assert [kick, timeout, roles] = walk.(walk, "", [])
assert %{"action_type" => 20, "target_id" => ^target, "reason" => "Spam"} = kick
refute Map.has_key?(kick, "changes")
assert %{"action_type" => 24, "changes" => [%{"key" => "communication_disabled_until"} = change]} = timeout
assert Map.keys(change) == ["key", "new_value"]
assert %{"action_type" => 31, "target_id" => nil, "changes" => changes} = roles
assert %{"key" => "hoist", "target_id" => "writer", "new_value" => false} in changes
assert %{"key" => "$add", "target_id" => target, "about_id" => "writer", "new_value" => "Writer"} in changes
assert {200, %{"entries" => [^timeout], "next" => nil}} = get.(owner, "/audit-log?action=24")
GenServer.stop(store)
