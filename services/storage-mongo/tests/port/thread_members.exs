# Run by thread_members.rs with a private MongoDB fixture.
import ExUnit.Assertions
alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore, NoticeTurns, ThreadFeed}

[worker, file] = System.argv()
%{"people" => people} = file |> File.read!() |> Jason.decode!()
origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")
config = %{executable: worker, origin: origin, community: community, issuer: "https://id.intercord.test", key: :crypto.strong_rand_bytes(32)}

Application.put_env(:gateway, :membership, config)
{:ok, _} = Application.ensure_all_started(:bandit)
{:ok, _} = MemberStore.start_link(config)
for process <- [LiveFeed, NoticeTurns, ThreadFeed], do: {:ok, _} = process.start_link([])
{:ok, server} = Bandit.start_link(plug: MemberGateway, ip: {127, 0, 0, 1}, port: 0, startup_log: false)
{:ok, {_, port}} = ThousandIsland.listener_info(server)

# Each person has a socket that passes on what it hears.
test = self()

people =
  Map.new(people, fn {name, %{"resume" => resume, "token" => token, "member" => member}} ->
    {:ok, %{"active" => true}} = MemberStore.request(resume)
    {:ok, %{"sign_in" => sign_in}} = MemberStore.request(%{op: "auth", session: resume["session"]})

    pid =
      spawn_link(fn ->
        ThreadFeed.follow({origin, community}, sign_in, member)

        for message <- Stream.repeatedly(fn -> receive do: (message -> message) end) do
          case message do
            {:watch, thread} -> NoticeTurns.ask(:notice, {sign_in, member}, {:thread, thread})
            heard -> send(test, {:heard, name, heard})
          end
        end
      end)

    {name, %{token: token, id: member, pid: pid}}
  end)

read = fn read, socket, chunks ->
  case :gen_tcp.recv(socket, 0, 10_000) do
    {:ok, chunk} -> read.(read, socket, [chunk | chunks])
    {:error, :closed} -> chunks |> Enum.reverse() |> IO.iodata_to_binary()
  end
end

request = fn name, method, path, body, expected ->
  {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], 10_000)
  body = if body, do: Jason.encode!(body), else: ""

  :ok =
    :gen_tcp.send(socket, [
      "#{method} /v1/communities/#{community}#{path} HTTP/1.1\r\n",
      "host: #{URI.parse(origin).host}\r\nx-forwarded-proto: https\r\n",
      "authorization: Bearer #{people[name].token}\r\ncontent-type: application/json\r\n",
      "content-length: #{byte_size(body)}\r\nconnection: close\r\n\r\n",
      body
    ])

  [headers, response] = socket |> then(&read.(read, &1, [])) |> String.split("\r\n\r\n", parts: 2)
  "HTTP/1.1 " <> <<status::binary-size(3), _::binary>> = headers
  assert String.to_integer(status) == expected, "#{name} #{method} #{path}: #{status} #{response}"
  Jason.decode!(response)
end

# Everything an outsider can ask, with their answers. The ID is taken out.
[ann, bob, cara] = for name <- ["ann", "bob", "cara"], do: people[name].id

view = fn name, thread ->
  # Not a membership, so both are refused before the worker sees them.
  body = %{membership: "x", requestId: "outside"}

  for {method, path, body} <- [
        {"GET", "", nil}, {"GET", "?limit=50", nil}, {"PATCH", "", %{nonce: "outside", locked: true}},
        {"POST", "/messages", %{nonce: "outside", content: "Let me in"}}, {"GET", "/members", nil},
        {"GET", "/members/" <> bob, nil}, {"PUT", "/members/" <> cara, body}, {"DELETE", "/members/" <> bob, body},
        {"DELETE", "/members/@me", %{requestId: "outside"}}
      ],
      do: request.(name, method, "/threads/#{thread}" <> path, body, if(method in ["PUT", "DELETE"] and body[:membership], do: 422, else: 404))
end

watch = fn name, thread ->
  send(people[name].pid, {:watch, thread})
  assert_receive {:heard, ^name, {:notice_checked, {:thread, ^thread}, result, _}}, 5_000
  result
end

list = "/forums/general/threads"
start = %{nonce: "start", title: "Secret", tags: [], content: "Psst", visibility: "private"}
empty = request.("cara", "GET", list <> "?visibility=private", nil, 200)
request.("bob", "POST", list, start, 403)

# The directory tells each of them that beforehand, if they ask.
assert %{"threadRights" => %{"version" => 1}} = request.("ann", "GET", "", nil, 200)

for {name, private, manage} <- [{"owner", true, true}, {"ann", true, false}, {"bob", false, false}] do
  assert %{"head" => %{"channels" => [general, %{"id" => "help"} = help]}} =
           request.(name, "GET", "/directory?threadRights=true", nil, 200)

  rights = %{"canCreatePublicThreads" => true, "canCreatePrivateThreads" => private, "canSendInThreads" => true, "canManageThreads" => manage}
  assert Map.take(general, Map.keys(rights)) == rights
  assert %{"head" => %{"channels" => plain}} = request.(name, "GET", "/directory", nil, 200)
  assert plain == [Map.drop(general, Map.keys(rights)), help]
end

assert %{"thread" => %{"id" => thread, "invitable" => true, "visibility" => "private"}} =
         made = request.("ann", "POST", list, start, 200)

assert request.("ann", "POST", list, start, 200) == made
assert %{"threads" => [%{"thread" => %{"id" => ^thread}}]} = request.("ann", "GET", list <> "?visibility=private", nil, 200)
members = "/threads/#{thread}/members"
assert %{"members" => [%{"id" => ^ann}], "canAdd" => true} = request.("ann", "GET", members, nil, 200)
refute_receive {:heard, _, _}, 1_500

# Ann invites Bob, and he hears of it.
%{"membership" => sealed} = request.("ann", "GET", members <> "/" <> bob, nil, 200)
invite = %{membership: sealed, requestId: "invite"}
# The same request again gives the same answer, and tells him once more.
for _ <- 1..2 do
  assert request.("ann", "PUT", members <> "/" <> bob, invite, 200) == %{"changed" => true}
  assert_receive {:heard, "bob", {:thread, ^thread, "general", nil}}, 5_000
end

# So he does of a message, and she of his. Cara never hears anything.
for {writer, reader} <- [{"ann", "bob"}, {"bob", "ann"}] do
  %{"message" => %{"id" => id}} = request.(writer, "POST", "/threads/#{thread}/messages", %{nonce: writer, content: "Hi"}, 200)
  assert_receive {:heard, ^reader, {:thread, ^thread, "general", ^id}}, 5_000
end

for name <- ["ann", "bob"], do: assert(watch.(name, thread) == {:ok, %{}})
assert view.("cara", thread) == view.("cara", "thread-999")
assert watch.("cara", thread) == watch.("cara", "thread-999")
assert watch.("cara", thread) == {:error, 404}
assert request.("cara", "GET", list <> "?visibility=private", nil, 200) == empty

# Only the owner has the right to lock, here and to change who invites.
request.("ann", "PATCH", "/threads/#{thread}", %{nonce: "lock", locked: true}, 403)
closed = %{nonce: "lock", locked: true, invitable: false}
assert %{"thread" => %{"locked" => true, "invitable" => false}} = request.("owner", "PATCH", "/threads/#{thread}", closed, 200)
request.("bob", "POST", "/threads/#{thread}/messages", %{nonce: "late", content: "Hi"}, 403)
request.("bob", "GET", members <> "/" <> cara, nil, 403)
open = %{nonce: "open", locked: false}
request.("owner", "PATCH", "/threads/#{thread}", open, 200)
assert %{"thread" => %{"archived" => true}} = request.("ann", "PATCH", "/threads/#{thread}", %{nonce: "close", archived: true}, 200)

# Whoever is out loses everything at once.
%{"membership" => again} = request.("ann", "GET", members <> "/" <> bob, nil, 200)
assert request.("ann", "DELETE", members <> "/" <> bob, %{membership: again, requestId: "out"}, 200) == %{"changed" => true}
assert view.("bob", thread) == view.("bob", "thread-999")
assert watch.("bob", thread) == {:error, 404}
request.("bob", "PUT", members <> "/" <> bob, %{invite | requestId: "back"}, 404)
request.("owner", "POST", "/threads/#{thread}/messages", %{nonce: "after", content: "He is gone"}, 200)
assert_receive {:heard, "ann", {:thread, ^thread, "general", _}}, 5_000
assert request.("ann", "DELETE", members <> "/@me", %{requestId: "leave"}, 200) == %{"changed" => true}
assert view.("ann", thread) == view.("ann", "thread-999")
refute_receive {:heard, _, _}, 1_500

# Whoever starts a thread says when it closes, and only clients that ask hear it.
assert %{"threadAutoArchive" => %{"version" => 1}} = request.("ann", "GET", "", nil, 200)
asked = "?autoArchive=true"
short = %{nonce: "short", title: "Short", tags: [], content: "Hi", autoArchive: 60}
assert %{"thread" => %{"id" => short_id, "autoArchive" => 60} = told} = request.("ann", "POST", list <> asked, short, 200)
assert %{"thread" => plain} = request.("ann", "POST", list, short, 200)
assert plain == Map.delete(told, "autoArchive")
request.("ann", "POST", list, %{short | autoArchive: 1_440}, 409)
path = "/threads/#{short_id}"
longer = %{nonce: "longer", autoArchive: 10_080}
request.("bob", "PATCH", path <> asked, longer, 403)
assert %{"thread" => %{"autoArchive" => 10_080}} = request.("ann", "PATCH", path <> asked, longer, 200)
# A repeat gets its first answer, also after the duration has changed.
assert %{"thread" => ^told} = request.("ann", "POST", list <> asked, short, 200)
assert %{"thread" => %{"autoArchive" => 10_080}} = request.("ann", "PATCH", path <> asked, longer, 200)
request.("ann", "PATCH", path, %{longer | autoArchive: 60}, 409)
reply = %{nonce: "reply", content: "Hi"}
assert %{"thread" => %{"autoArchive" => 10_080}} = request.("bob", "POST", path <> "/messages" <> asked, reply, 200)

for {path, found} <- [{path <> asked, &[&1]}, {path <> asked <> "&limit=50", &[&1]}, {list <> asked, & &1["threads"]}] do
  assert [%{"thread" => %{"autoArchive" => 10_080}}] = found.(request.("bob", "GET", path, nil, 200))
  assert [%{"thread" => bare}] = found.(request.("bob", "GET", path |> String.replace("autoArchive=true&", "") |> String.replace(asked, ""), nil, 200))
  refute is_map_key(bare, "autoArchive")
end

# One day if nobody says it. Forums have their own rules.
assert %{"thread" => %{"autoArchive" => 1_440}} =
         request.("ann", "POST", list <> asked, short |> Map.delete(:autoArchive) |> Map.put(:nonce, "day"), 200)

request.("ann", "POST", "/forums/help/threads", %{short | nonce: "forum"}, 422)

# A public thread from a message: everybody who reads the channel sees it there.
assert %{"messageThreads" => %{"version" => 1}} = request.("ann", "GET", "", nil, 200)
messages = "/channels/general/messages"
%{"id" => said} = request.("owner", "POST", messages, %{nonce: "said", content: "A question"}, 200)
from = %{nonce: "from", title: "Answers", tags: [], content: "Here", source: said}
assert %{"thread" => %{"sourceId" => ^said, "id" => from_id}} = request.("ann", "POST", list <> "?source=true", from, 200)
refute is_map_key(request.("ann", "POST", list, from, 200)["thread"], "sourceId")
request.("bob", "POST", list, %{from | nonce: "second"}, 409)
request.("bob", "POST", list, %{from | nonce: "nowhere", source: "msg-999"}, 404)
request.("bob", "POST", "/forums/nowhere/threads", %{from | nonce: "hidden"}, 403)
shown = request.("cara", "GET", messages <> "?with=threads", nil, 200)
assert [^from_id] = for(%{"thread" => %{"id" => id}} <- shown["messages"], do: id)
refute Enum.any?(request.("cara", "GET", messages, nil, 200)["messages"], &is_map_key(&1, "thread"))
