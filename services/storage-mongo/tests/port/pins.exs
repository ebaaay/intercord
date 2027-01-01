# Run by pins.rs with a private MongoDB fixture.
import ExUnit.Assertions
alias Intercord.Gateway.{MemberGateway, MemberStore}

[worker, file] = System.argv()
%{"resume" => resume, "tokens" => [writer, reader]} = file |> File.read!() |> Jason.decode!()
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

ready = fn ready, retries ->
  case MemberStore.pins?() do
    true ->
      :ok

    :unknown when retries > 0 ->
      Process.sleep(100)
      ready.(ready, retries - 1)

    other ->
      flunk("worker pins readiness returned #{inspect(other)}")
  end
end

ready.(ready, 100)

for command <- resume, do: assert({:ok, %{"active" => true}} = MemberStore.request(command))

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

request = fn token, method, path, status ->
  {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], 10_000)

  :ok =
    :gen_tcp.send(socket, [
      "#{method} /v1/communities/#{community}/channels/general/#{path} HTTP/1.1\r\n",
      "host: #{URI.parse(origin).host}\r\nx-forwarded-proto: https\r\n",
      "authorization: Bearer #{token}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
    ])

  [headers, body] = socket |> then(&read.(read, &1, [])) |> String.split("\r\n\r\n", parts: 2)
  assert String.starts_with?(headers, "HTTP/1.1 #{status} "), "#{method} #{path}: #{headers}"
  assert byte_size(body) < 1_048_576

  if status == 204 do
    assert body == ""
  else
    Jason.decode!(body)
  end
end

assert %{"canPin" => false} = request.(reader, "GET", "messages?with=reactions,pins", 200)
request.(reader, "PUT", "pins/msg-51", 403)
request.(writer, "PUT", "pins/msg-51", 204)
request.(writer, "PUT", "pins/msg-51", 204)

assert %{"canPin" => true, "messages" => messages} =
         request.(writer, "GET", "messages?with=pins", 200)

assert %{"id" => "msg-51", "pinned" => true} = List.last(messages)
assert %{"pins" => pins, "more" => true} = request.(reader, "GET", "pins", 200)
assert Enum.map(pins, & &1["message"]["id"]) == Enum.map(51..2//-1, &"msg-#{&1}")
cursor = URI.encode_www_form(List.last(pins)["pinnedAt"])

assert %{"pins" => [%{"message" => %{"id" => "msg-1"}}], "more" => false} =
         request.(reader, "GET", "pins?before=" <> cursor, 200)

request.(reader, "DELETE", "pins/msg-51", 403)
request.(writer, "DELETE", "pins/msg-51", 204)
assert %{"pins" => pins, "more" => false} = request.(reader, "GET", "pins", 200)
assert Enum.map(pins, & &1["message"]["id"]) == Enum.map(50..1//-1, &"msg-#{&1}")

# A page around a message, and the way from it to both ends of the channel.
ids = fn page -> Enum.map(page["messages"], & &1["id"]) end
numbered = fn range -> Enum.map(range, &"msg-#{&1}") end
window = request.(reader, "GET", "messages?around=msg-26&limit=11&with=pins", 200)
assert ids.(window) == numbered.(21..31)
older = request.(reader, "GET", "messages?cursor=" <> window["nextCursor"], 200)
assert {ids.(older), older["nextCursor"]} == {numbered.(1..20), nil}
newer = request.(reader, "GET", "messages?limit=15&after=" <> window["newerCursor"], 200)
assert ids.(newer) == numbered.(32..46)
newest = request.(reader, "GET", "messages?after=" <> newer["newerCursor"], 200)
assert {ids.(newest), newest["newerCursor"]} == {numbered.(47..51), nil}
request.(reader, "GET", "messages?around=msg-52", 404)
GenServer.stop(store)
