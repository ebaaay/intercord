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

%{
  "resume" => resume,
  "tokens" => [owner, ann, bob],
  "bob" => bob_id,
  "bob_member" => bob_member,
  "revoke" => revoke
} =
  file |> File.read!() |> Jason.decode!()

origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")

config = %{
  executable: worker,
  origin: origin,
  community: community,
  key: :crypto.strong_rand_bytes(32)
}

Application.put_env(:gateway, :membership, config)
{:ok, _} = Application.ensure_all_started(:bandit)
{:ok, _} = MemberStore.start_link(config)
offset = :atomics.new(1, signed: false)
clock = fn -> System.system_time(:millisecond) + :atomics.get(offset, 1) end

{:ok, supervisor} =
  Supervisor.start_link(
    [{VoiceLeases, []}, ReadFeed, NoticeTurns, {UnreadFeed, clock: clock}, LiveFrames, LiveFeed],
    strategy: :one_for_one
  )

ready = fn ready, n ->
  if MemberStore.mention_counts?() == true,
    do: :ok,
    else:
      (
        assert(n > 0)
        Process.sleep(100)
        ready.(ready, n - 1)
      )
end

ready.(ready, 100)
for c <- resume, do: assert({:ok, %{"active" => true}} = MemberStore.request(c))

{:ok, server} =
  Bandit.start_link(plug: MemberGateway, ip: {127, 0, 0, 1}, port: 0, startup_log: false)

{:ok, {_, port}} = ThousandIsland.listener_info(server)
host = URI.parse(origin).host

read = fn read, s, acc ->
  case :gen_tcp.recv(s, 0, 10_000) do
    {:ok, c} -> read.(read, s, acc <> c)
    {:error, :closed} -> acc
  end
end

http = fn token, method, path, body, status ->
  {:ok, s} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])
  body = if body, do: Jason.encode!(body), else: ""

  :ok =
    :gen_tcp.send(
      s,
      "#{method} /v1/communities/#{community}#{path} HTTP/1.1\r\nhost: #{host}\r\nx-forwarded-proto: https\r\nauthorization: Bearer #{token}\r\ncontent-type: application/json\r\ncontent-length: #{byte_size(body)}\r\nconnection: close\r\n\r\n" <>
        body
    )

  [h, b] = String.split(read.(read, s, ""), "\r\n\r\n", parts: 2)
  assert String.starts_with?(h, "HTTP/1.1 #{status} "), "#{method} #{path}: #{h} #{b}"
  Jason.decode!(b)
end

frame = fn s, wait ->
  case :gen_tcp.recv(s, 2, wait) do
    {:ok, <<_::4, 1::4, 0::1, n::7>>} ->
      n = if n == 126, do: (fn {:ok, <<n::16>>} -> n end).(:gen_tcp.recv(s, 2, 5000)), else: n
      {:ok, d} = :gen_tcp.recv(s, n, 5000)
      Jason.decode!(d)

    {:error, :timeout} ->
      :none

    other ->
      {:other, other}
  end
end

open = fn token, ask ->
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
  assert %{"op" => "ready"} = frame.(s, 5000)
  data = Jason.encode!(ask)
  :ok = :gen_tcp.send(s, <<0x81, 1::1, byte_size(data)::7, 0::32, data::binary>>)
  s
end

# Every unread frame until the socket has been silent for `ms`.
drain = fn drain, s, ms, acc ->
  case frame.(s, ms) do
    :none -> Enum.reverse(acc)
    %{} = f -> drain.(drain, s, ms, [f | acc])
  end
end

# Wait until this is true of the feed.
feed = fn feed, n, ready? ->
  unless ready?.(:sys.get_state(UnreadFeed)) do
    assert n > 0, "the feed did not get there: #{inspect(:sys.get_state(UnreadFeed))}"
    Process.sleep(20)
    feed.(feed, n - 1, ready?)
  end
end

followed = fn sockets -> feed.(feed, 500, &(map_size(&1.sockets) == sockets)) end

idle = &(&1.check == nil and &1.waiting == %{} and MapSet.size(&1.resting) == 0)

# Exactly these frames, however long the worker takes. Once the feed has nothing
# left to announce, silence means that there is no more. Returns when the last
# expected frame was there.
heard = fn s, expected ->
  frames = for _ <- expected, do: frame.(s, 5000)
  at = System.monotonic_time(:millisecond)
  feed.(feed, 1_000, idle)
  assert frames ++ drain.(drain, s, 200, []) == expected
  at
end

# The feed hears of all these posts at once, as in a burst on a fast machine.
# Returns when that was.
burst = fn posts ->
  :ok = :sys.suspend(UnreadFeed)
  posts.()
  at = System.monotonic_time(:millisecond)
  :ok = :sys.resume(UnreadFeed)
  at
end

post = fn token, channel, nonce, text, extra ->
  http.(
    token,
    "POST",
    "/channels/#{channel}/messages",
    Map.merge(%{content: text, nonce: nonce}, extra),
    200
  )["id"]
end

state = fn -> http.(bob, "GET", "/read-state?mentions=true", nil, 200) end

unread = fn message, n ->
  Map.merge(
    %{"op" => "unread", "channel" => "general", "message" => message},
    if(n, do: %{"mentions" => n}, else: %{})
  )
end

at = "<@#{bob_id}>"

b = open.(bob, %{op: "unread", mentions: true})
a = open.(ann, %{op: "unread"})
followed.(2)

assert post.(owner, "general", "g-1", "hi #{at}", %{}) == "msg-1"
heard.(b, [unread.("msg-1", 1)])
heard.(a, [unread.("msg-1", nil)])
IO.puts("Gateway one mention: ok")

marked =
  http.(
    bob,
    "POST",
    "/read-state",
    %{
      revision: 0,
      marks: [%{channel: "general", message: "msg-1", unread: false}],
      mentions: true
    },
    200
  )

assert marked["positions"] == [%{"channel" => "general", "message" => "msg-1", "mentions" => 0}]

began =
  burst.(fn ->
    post.(owner, "general", "g-2", "plain", %{})
    post.(owner, "general", "g-3", at, %{})
    post.(owner, "general", "g-4", at, %{})
    assert post.(bob, "general", "g-5", "my own", %{}) == "msg-5"
  end)

# The first is announced at once, the others after the channel's pause.
assert heard.(b, [unread.("msg-2", nil), unread.("msg-5", 2)]) - began >= 1_000
heard.(a, [unread.("msg-2", nil), unread.("msg-5", nil)])
assert [%{"mentions" => 2}] = state.()["positions"]
IO.puts("Gateway burst with own post: ok")

post.(ann, "general", "g-6", "reply", %{replyTo: "msg-5", mentionAuthor: true})
heard.(b, [unread.("msg-6", 1)])
heard.(a, [])
rows = http.(ann, "GET", "/channels/general/messages?with=mentions", nil, 200)["messages"]
only = %{"everyone" => false, "members" => [bob_member], "roles" => []}
assert Enum.map(rows, & &1["mentions"]) == [only, nil, only, only, nil, only]

assert Enum.all?(
         http.(ann, "GET", "/channels/general/messages", nil, 200)["messages"],
         &(not is_map_key(&1, "mentions"))
       )

assert Enum.all?(
         http.(ann, "GET", "/directory?roleIds=true", nil, 200)["head"]["roles"],
         &is_binary(&1["discordId"])
       )

IO.puts("Gateway reply, page, directory: ok")

post.(owner, "other", "o-1", "secret #{at}", %{})
heard.(b, [])
refute Enum.any?(state.()["positions"], &(&1["channel"] == "other"))
IO.puts("Gateway hidden channel silent: ok")

read_all = fn message ->
  http.(
    bob,
    "POST",
    "/read-state",
    %{
      revision: state.()["revision"],
      marks: [%{channel: "general", message: message, unread: false}],
      mentions: true
    },
    200
  )
end

read_all.("msg-6")
assert post.(owner, "general", "g-1", "hi #{at}", %{}) == "msg-1"
heard.(b, [unread.("msg-1", nil)])

burst.(fn ->
  assert post.(owner, "general", "g-7", "plain", %{}) == "msg-7"
  assert post.(owner, "general", "g-8", "plain", %{}) == "msg-8"
  assert post.(owner, "general", "g-1", "hi #{at}", %{}) == "msg-1"
end)

heard.(b, [unread.("msg-7", nil), unread.("msg-8", nil)])

burst.(fn ->
  assert post.(owner, "general", "g-9", "plain", %{}) == "msg-9"
  assert post.(owner, "general", "g-10", "plain", %{}) == "msg-10"
  assert post.(bob, "general", "g-11", "own", %{}) == "msg-11"
end)

heard.(b, [unread.("msg-9", nil)])
assert [%{"mentions" => 0}] = read_all.("msg-11")["positions"]

:ok = :gen_tcp.close(b)
:ok = Supervisor.terminate_child(supervisor, UnreadFeed)
:atomics.put(offset, 1, 62_000)
{:ok, _} = Supervisor.restart_child(supervisor, UnreadFeed)
b = open.(bob, %{op: "unread", mentions: true})
followed.(1)

for {nonce, text, message} <- [
      {"g-1", "hi #{at}", "msg-1"},
      {"g-3", at, "msg-3"},
      {"g-4", at, "msg-4"}
    ] do
  assert post.(owner, "general", nonce, text, %{}) == message
  heard.(b, [unread.(message, nil)])
end

:atomics.put(offset, 1, 0)
assert {:ok, _} = MemberStore.request(revoke)
post.(owner, "general", "g-12", at, %{})
feed.(feed, 1_000, idle)
refute Enum.any?(drain.(drain, b, 200, []), &(&1["op"] == "unread"))
assert state.()["positions"] == []
IO.puts("Gateway right taken away: ok")
