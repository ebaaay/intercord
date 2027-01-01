# Run by polls.rs with a private MongoDB fixture.
import ExUnit.Assertions
alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore}

[worker, file] = System.argv()
%{"resume" => resume, "tokens" => [owner, reader]} = file |> File.read!() |> Jason.decode!()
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
{:ok, store} = MemberStore.start_link(config)
for command <- resume, do: assert({:ok, %{"active" => true}} = MemberStore.request(command))

# The notice of a vote waits until this file sends it.
Application.put_env(:gateway, :poll_update_ms, 3_600_000)
{:ok, _} = LiveFeed.start_link([])
{:ok, _, _} = LiveFeed.subscribe_catalog(origin, community, nil)

{:ok, server} =
  Bandit.start_link(plug: MemberGateway, ip: {127, 0, 0, 1}, port: 0, startup_log: false)

{:ok, {_, port}} = ThousandIsland.listener_info(server)

read = fn read, socket, chunks ->
  case :gen_tcp.recv(socket, 0, 10_000) do
    {:ok, chunk} -> read.(read, socket, [chunk | chunks])
    {:error, :closed} -> chunks |> Enum.reverse() |> IO.iodata_to_binary()
    other -> flunk("could not read the HTTP response: #{inspect(other)}")
  end
end

ask = fn token, method, path, body ->
  {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], 10_000)
  method = method |> Atom.to_string() |> String.upcase()
  body = if body, do: Jason.encode!(body), else: ""

  :ok =
    :gen_tcp.send(socket, [
      "#{method} /v1/communities/#{community}/channels/#{path} HTTP/1.1\r\n",
      "host: #{URI.parse(origin).host}\r\nx-forwarded-proto: https\r\n",
      "authorization: Bearer #{token}\r\ncontent-type: application/json\r\n",
      "content-length: #{byte_size(body)}\r\nconnection: close\r\n\r\n",
      body
    ])

  [headers, response] = socket |> then(&read.(read, &1, [])) |> String.split("\r\n\r\n", parts: 2)

  "HTTP/1.1 " <> <<status::binary-size(3), _::binary>> = headers
  {String.to_integer(status), Jason.decode!(response)}
end

request = fn token, method, path, body, expected ->
  {status, response} = ask.(token, method, path, body)
  assert status == expected, "#{method} #{path}: #{status} #{inspect(response)}"
  response
end

fields = %{
  nonce: "opening-poll",
  question: "Which?",
  answers: [%{text: "Tea"}, %{text: "Coffee"}]
}

request.(reader, :post, "general/polls", fields, 403)

assert %{"id" => id, "poll" => %{"voters" => 0, "multiple" => false}} =
         request.(owner, :post, "general/polls", fields, 200)

request.(owner, :post, "general/polls", %{fields | question: "Again?"}, 409)
vote = "general/polls/#{id}/vote"
close = "general/polls/#{id}/end"

assert %{"changed" => true, "poll" => %{"voters" => 1}} =
         request.(owner, :put, vote, %{answers: [1]}, 200)

assert %{"changed" => true, "poll" => %{"voters" => 2}} =
         request.(reader, :put, vote, %{answers: [2]}, 200)

# Both votes are one notice.
:sys.get_state(LiveFeed)
assert_received {:message, "general", "create"}
refute_received {:message, "general", "update"}
send(LiveFeed, {:poll_update, {origin, community}, "general"})
:sys.get_state(LiveFeed)
assert_received {:message, "general", "update"}
refute_received {:message, "general", "update"}

request.(reader, :post, close, nil, 403)

assert %{"changed" => true, "poll" => %{"ended" => true}} =
         request.(owner, :post, close, nil, 200)

request.(reader, :put, vote, %{answers: [1]}, 409)
request.(owner, :patch, "general/messages/#{id}", %{content: "Edit", nonce: "change"}, 422)

assert %{"canPoll" => false, "messages" => [%{"poll" => poll}]} =
         request.(reader, :get, "general/messages?with=polls", nil, 200)

assert %{
         "ended" => true,
         "voters" => 2,
         "answers" => [%{"count" => 1, "me" => false}, %{"count" => 1, "me" => true}]
       } = poll

assert %{"messages" => [%{"content" => "Which?"} = plain]} =
         page =
         request.(reader, :get, "general/messages", nil, 200)

# The worker has its own spelling for some emoji, and a repeated request gets
# the same poll with it.
heart = <<0x2764::utf8>>
emoji = %{fields | nonce: "heart", answers: [%{text: "Love", emoji: heart}]}
made = request.(owner, :post, "general/polls", emoji, 200)
assert [%{"emoji" => stored}] = made["poll"]["answers"]
assert stored == heart <> <<0xFE0F::utf8>>
assert request.(owner, :post, "general/polls", emoji, 200) == made

# Nobody learns that a hidden channel or its poll exists.
hidden = request.(owner, :post, "staff/polls", fields, 200)["id"]

for {method, path, body} <- [
      {:post, "polls", fields},
      {:put, "polls/#{hidden}/vote", %{answers: [1]}},
      {:post, "polls/#{hidden}/end", nil},
      {:get, "messages?with=polls", nil}
    ] do
  {status, _} = refused = ask.(reader, method, "staff/" <> path, body)
  assert status in [403, 404]
  assert ask.(reader, method, "missing/" <> path, body) == refused
end

# Automatic moderation reads every answer, and its author learns why.
blocked = %{fields | nonce: "blocked", answers: [%{text: "Tea"}, %{text: "forbidden"}]}

assert %{"code" => "automod", "message" => "Not here."} =
         request.(reader, :post, "open/polls", blocked, 422)

request.(reader, :post, "open/polls", %{fields | nonce: "allowed"}, 200)
request.(reader, :post, "open/polls", %{fields | nonce: "blank", question: "\u200B"}, 422)

refute Map.has_key?(page, "canPoll")
refute Map.has_key?(plain, "poll")
GenServer.stop(store)
