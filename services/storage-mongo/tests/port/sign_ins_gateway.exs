# The real gateway goes on while its worker is killed, again and again.
import ExUnit.Assertions

alias Intercord.Gateway.{
  LiveFeed,
  LiveFrames,
  MemberGateway,
  MemberStore,
  NoticeTurns,
  ReadFeed,
  UnreadFeed,
  VoiceLeases
}

[worker, file] = System.argv()

%{"resume" => resume, "tokens" => [owner, ann, bob], "bob_member" => bob_member} =
  file |> File.read!() |> Jason.decode!()

origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")
config = %{executable: worker, origin: origin, community: community, key: :crypto.strong_rand_bytes(32)}
Application.put_env(:gateway, :membership, config)
{:ok, _} = Application.ensure_all_started(:bandit)
{:ok, _} = MemberStore.start_link(config)

{:ok, _} =
  Supervisor.start_link(
    [{VoiceLeases, []}, ReadFeed, NoticeTurns, UnreadFeed, LiveFrames, LiveFeed],
    strategy: :one_for_one
  )

wait = fn wait, what, n, done? ->
  unless done?.() do
    assert n > 0, what
    Process.sleep(50)
    wait.(wait, what, n - 1, done?)
  end
end

ready = fn -> wait.(wait, "no worker", 200, fn -> match?({:ok, _}, MemberStore.request(%{op: "ping"})) end) end
ready.()
for c <- resume, do: assert({:ok, %{"active" => true}} = MemberStore.request(c))

{:ok, server} =
  Bandit.start_link(plug: MemberGateway, ip: {127, 0, 0, 1}, port: 0, startup_log: false)

{:ok, {_, port}} = ThousandIsland.listener_info(server)
host = URI.parse(origin).host

read = fn read, s, acc ->
  case :gen_tcp.recv(s, 0, 15_000) do
    {:ok, c} -> read.(read, s, acc <> c)
    {:error, :closed} -> acc
  end
end

request = fn token, method, path, body ->
  {:ok, s} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])
  body = if body, do: Jason.encode!(body), else: ""

  :ok =
    :gen_tcp.send(
      s,
      "#{method} /v1/communities/#{community}#{path} HTTP/1.1\r\nhost: #{host}\r\nx-forwarded-proto: https\r\nauthorization: Bearer #{token}\r\ncontent-type: application/json\r\ncontent-length: #{byte_size(body)}\r\nconnection: close\r\n\r\n" <>
        body
    )

  [h, b] = String.split(read.(read, s, ""), "\r\n\r\n", parts: 2)
  <<"HTTP/1.1 ", status::binary-size(3), _::binary>> = h
  {String.to_integer(status), if(b == "", do: nil, else: Jason.decode!(b))}
end

frame = fn s ->
  case :gen_tcp.recv(s, 2, 10_000) do
    {:ok, <<_::4, 1::4, 0::1, n::7>>} ->
      n = if n == 126, do: (fn {:ok, <<n::16>>} -> n end).(:gen_tcp.recv(s, 2, 5000)), else: n
      {:ok, d} = :gen_tcp.recv(s, n, 5000)
      Jason.decode!(d)

    {:ok, <<_::4, 8::4, 0::1, n::7>>} ->
      {:ok, <<code::16, _::binary>>} = :gen_tcp.recv(s, n, 5000)
      {:closed, code}

    other ->
      {:other, other}
  end
end

open = fn token ->
  {:ok, s} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])

  :ok =
    :gen_tcp.send(
      s,
      "GET /v1/communities/#{community}/channels/live HTTP/1.1\r\nhost: #{host}\r\nx-forwarded-proto: https\r\nauthorization: Bearer #{token}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-version: 13\r\nsec-websocket-key: #{Base.encode64(:crypto.strong_rand_bytes(16))}\r\n\r\n"
    )

  head = fn head, acc ->
    if String.ends_with?(acc, "\r\n\r\n"),
      do: acc,
      else: (fn {:ok, c} -> head.(head, acc <> c) end).(:gen_tcp.recv(s, 1, 5000))
  end

  assert head.(head, "") =~ "101"
  assert %{"op" => "ready"} = frame.(s)
  data = Jason.encode!(%{op: "unread"})
  :ok = :gen_tcp.send(s, <<0x81, 1::1, byte_size(data)::7, 0::32, data::binary>>)
  s
end

kill = fn ->
  {:os_pid, pid} = Port.info(:sys.get_state(MemberStore).port, :os_pid)
  {_, 0} = System.cmd("kill", ["-9", "#{pid}"])
  wait.(wait, "the worker lives on", 200, fn -> match?(%{port: p} when p == nil, :sys.get_state(MemberStore)) end)
end

say = fn token, nonce ->
  {200, %{"id" => id}} = request.(token, "POST", "/channels/general/messages", %{content: nonce, nonce: nonce})
  id
end

digest = &Base.encode16(:crypto.hash(:sha256, &1), case: :lower)
directory = fn token -> elem(request.(token, "GET", "/directory", nil), 0) end

a = open.(ann)
wait.(wait, "nobody listens", 200, fn -> map_size(:sys.get_state(UnreadFeed).sockets) == 1 end)
first = say.(owner, "before")
assert %{"op" => "unread", "message" => ^first} = frame.(a)

# While there is no worker, an answer never says that a sign-in is over.
kill.()
assert {503, _} = request.(ann, "GET", "/directory", nil)
ready.()
assert directory.(ann) == 200
# The same live connection goes on, with a notice that needs the sign-in.
second = say.(owner, "after")
assert %{"op" => "unread", "message" => ^second} = frame.(a)
IO.puts("Gateway a killed worker: ok")

# A renewal whose answer got lost is repeated with the same bearer.
next = Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
renew = fn -> request.(ann, "POST", "/membership/session/renew", %{next: digest.(next)}) end
assert {200, %{"metadata" => %{"remaining_ms" => left}}} = renew.()
assert left in 890_000..900_000
kill.()
ready.()
assert {200, %{"metadata" => %{"remaining_ms" => again}}} = renew.()
assert again in 1..left
assert directory.(next) == 200
third = say.(owner, "renewed")
assert %{"op" => "unread", "message" => ^third} = frame.(a)
IO.puts("Gateway a renewal and a killed worker: ok")

# Ends hold for both, and close the live connection.
b = open.(bob)
kick = %{target: bob_member, target_generation: 1, request_id: "kick"}
assert {200, _} = request.(owner, "POST", "/moderation/kicks", kick)
assert {204, nil} = request.(next, "DELETE", "/membership/session", nil)
# Whoever is left hears of the kick first.
closed = fn closed, s -> if match?(%{}, last = frame.(s)), do: closed.(closed, s), else: last end
assert {:closed, 1008} = closed.(closed, b)
assert {:closed, 1008} = closed.(closed, a)

for _ <- 1..2 do
  assert {401, %{"code" => "kicked"}} = request.(bob, "GET", "/directory", nil)
  assert directory.(ann) == 401 and directory.(next) == 401
  assert directory.(owner) == 200
  kill.()
  ready.()
end

IO.puts("Gateway ends outlive the worker: ok")
