# Run by message_reactions.rs with a private MongoDB fixture.
import ExUnit.Assertions
alias Intercord.Gateway.{MemberGateway, MemberStore}

[worker, file] = System.argv()
%{"resume" => resume, "tokens" => [reader, observer], "since" => since, "emoji" => emoji} =
  file |> File.read!() |> Jason.decode!()

origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")
config = %{executable: worker, origin: origin, community: community, key: :crypto.strong_rand_bytes(32)}
Application.put_env(:gateway, :membership, config)
{:ok, _} = Application.ensure_all_started(:bandit)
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
for command <- resume, do: assert({:ok, %{"active" => true}} = MemberStore.request(command))

{:ok, server} = Bandit.start_link(plug: MemberGateway, ip: {127, 0, 0, 1}, port: 0, startup_log: false)
{:ok, {_, port}} = ThousandIsland.listener_info(server)
read = fn read, socket, chunks ->
  case :gen_tcp.recv(socket, 0, 10_000) do
    {:ok, chunk} -> read.(read, socket, [chunk | chunks])
    {:error, :closed} -> chunks |> Enum.reverse() |> IO.iodata_to_binary()
    other -> flunk("could not read the response: #{inspect(other)}")
  end
end

get = fn token, path ->
  {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], 10_000)
  :ok = :gen_tcp.send(socket, [
    "GET /v1/communities/#{community}/channels/#{path} HTTP/1.1\r\n",
    "host: #{URI.parse(origin).host}\r\nx-forwarded-proto: https\r\n",
    "authorization: Bearer #{token}\r\nconnection: close\r\n\r\n"
  ])
  [headers, body] = socket |> then(&read.(read, &1, [])) |> String.split("\r\n\r\n", parts: 2)
  assert String.starts_with?(headers, "HTTP/1.1 200 "), "GET #{path}: #{headers}"
  assert byte_size(body) < 1_048_576
  Jason.decode!(body)
end

for token <- [reader, observer], do: assert(get.(token, "other/messages")["messages"] == [])
first = get.(reader, "general/messages?with=reactions&since=#{since}")
assert first["reset"] == false
assert Enum.map(first["updated"], & &1["id"]) == Enum.map(3..17, &"msg-#{&1}")
assert is_binary(first["nextCursor"])

read_older = fn read_older, reply, pages ->
  case reply["nextCursor"] do
    nil -> reply["messages"] ++ pages
    cursor ->
      older = get.(reader, "general/messages?with=reactions&cursor=#{cursor}")
      assert older["messages"] != []
      read_older.(read_older, older, reply["messages"] ++ pages)
  end
end

messages = read_older.(read_older, first, [])
assert Enum.map(messages, & &1["id"]) == Enum.map(1..50, &"msg-#{&1}")
expected = Enum.map(emoji, &%{"emoji" => &1, "count" => 1, "me" => true})

for message <- messages ++ first["updated"] do
  assert message["reactions"] == expected
  assert length(message["attachments"]) == 4
end

for token <- [reader, observer], do: assert(get.(token, "other/messages")["messages"] == [])
GenServer.stop(store)
