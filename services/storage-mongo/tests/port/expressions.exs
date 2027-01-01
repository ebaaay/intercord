# Run by expressions.rs with a private MongoDB fixture and the real thumbnail maker.
import ExUnit.Assertions
alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore, Thumbnails, ThumbnailSides, UploadSlots}

[worker, file, folder] = System.argv()
%{"people" => people} = file |> File.read!() |> Jason.decode!()
origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")
socket = Path.join(folder, "media.sock")

config = %{
  executable: worker,
  origin: origin,
  community: community,
  issuer: "https://id.intercord.test",
  media_socket: socket
}

Application.put_env(:gateway, :membership, config)
{:ok, _} = Application.ensure_all_started(:bandit)
{:ok, _} = MemberStore.start_link(config)
{:ok, _} = LiveFeed.start_link([])
{:ok, _} = UploadSlots.start_link([])
{:ok, _} = Thumbnails.start_link(address: {:local, socket}, port: 0)
{:ok, probe} = ThumbnailSides.start_link(socket)
:sys.get_state(probe, 30_000)
{:ok, server} = Bandit.start_link(plug: MemberGateway, ip: {127, 0, 0, 1}, port: 0, startup_log: false)
{:ok, {_, port}} = ThousandIsland.listener_info(server)

enter = fn name -> assert {:ok, %{"active" => true}} = MemberStore.request(people[name]["enter"]) end
for name <- ~w(ann bob cara dan erin), do: enter.(name)
{:ok, _, _} = LiveFeed.subscribe_catalog(origin, community, nil)

receive_all = fn again, socket, chunks ->
  case :gen_tcp.recv(socket, 0, 20_000) do
    {:ok, chunk} -> again.(again, socket, [chunk | chunks])
    {:error, :closed} -> chunks |> Enum.reverse() |> IO.iodata_to_binary()
  end
end

raw = fn name, method, path, body ->
  {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], 10_000)
  body = if body, do: Jason.encode!(body), else: ""

  :ok =
    :gen_tcp.send(socket, [
      "#{method} #{path} HTTP/1.1\r\nhost: #{URI.parse(origin).host}\r\nx-forwarded-proto: https\r\n",
      if(name, do: "authorization: Bearer #{people[name]["token"]}\r\n", else: ""),
      "content-type: application/json\r\ncontent-length: #{byte_size(body)}\r\nconnection: close\r\n\r\n",
      body
    ])

  [headers, response] = receive_all.(receive_all, socket, []) |> String.split("\r\n\r\n", parts: 2)
  <<"HTTP/1.1 ", status::binary-size(3), _::binary>> = headers
  {String.to_integer(status), String.downcase(headers), response}
end

ask = fn name, method, path, body, expected ->
  {status, _, response} = raw.(name, method, path, body)
  assert status == expected, "#{name} #{method} #{path}: #{status} #{response}"
  if response != "", do: Jason.decode!(response)
end

base = "/v1/communities/" <> community

assert %{
         "memberEmoji" => %{"version" => 1, "change" => true},
         "memberRoleIcons" => %{"version" => 1, "change" => true},
         "memberDiscordApi" => %{"guildId" => guild}
       } = ask.("ann", "GET", base, nil, 200)

emojis = "/api/v10/guilds/#{guild}/emojis"

# Roles, the first one on top.
role = fn name, bits ->
  fields = %{name: name, permissions: Integer.to_string(bits), hoist: false, color: nil, requestId: name}
  ask.("ann", "POST", base <> "/role-settings", fields, 200)["role"]["id"]
end

give = fn role, name, give ->
  fields = %{role: role, generation: 1, give: give, requestId: "#{role}-#{name}-#{give}"}
  ask.("ann", "PUT", base <> "/role-settings/members/" <> people[name]["member"], fields, 200)
end

import Bitwise
[stylists, adders, managers, low] = for {n, bits} <- [{"Stylists", 1 <<< 28}, {"Adders", 1 <<< 43}, {"Managers", 1 <<< 30}, {"Low", 0}], do: role.(n, bits)
give.(stylists, "erin", true)
give.(adders, "bob", true)
give.(managers, "dan", true)

# Pictures

chunk = fn name, data -> [<<byte_size(data)::32>>, name, data, <<:erlang.crc32([name, data])::32>>] end

png = fn width, height, parts, alpha ->
  pixels = for y <- 1..height, do: [0, for(x <- 1..width, do: <<rem(x * y, 256), rem(x, 256), rem(y, 256), alpha>>)]

  IO.iodata_to_binary([
    <<0x89, "PNG\r\n", 0x1A, "\n">>,
    chunk.("IHDR", <<width::32, height::32, 8, 6, 0, 0, 0>>),
    for({name, data} <- parts, do: chunk.(name, data)),
    chunk.("IDAT", IO.iodata_to_binary(:zlib.compress(pixels))),
    chunk.("IEND", "")
  ])
end

data = fn bytes -> "data:image/png;base64," <> Base.encode64(bytes) end
photo = png.(300, 200, [{"tEXt", "Comment\0my home address"}], 128) <> "<script>"
small = png.(20, 20, [], 255)
animated = png.(20, 20, [{"acTL", <<2::32, 0::32>>}], 255)
huge = IO.iodata_to_binary([<<0x89, "PNG\r\n", 0x1A, "\n">>, chunk.("IHDR", <<30_000::32, 30_000::32, 8, 6, 0, 0, 0>>), chunk.("IDAT", "")])

started = fn -> folder |> Path.join("started") |> File.read!() |> String.length() |> div(2) end
told = fn -> assert_receive {:live, %{kind: "update"}}, 5_000 end
silent = fn -> refute_received {:live, _} end
# The notices of the setup.
flush = fn flush -> receive(do: ({:live, _} -> flush.(flush)), after: (300 -> :ok)) end
flush.(flush)

# Without the right nothing starts, whatever is in the request.
before = started.()

for name <- ["cara", "dan", "erin"],
    do: assert(%{"code" => 50013} = ask.(name, "POST", emojis, %{name: "retro", image: data.(photo)}, 403))

assert %{"code" => 50013} = ask.("bob", "PATCH", "/api/v10/guilds/#{guild}/roles/#{guild}", %{icon: data.(photo)}, 403)
ask.(nil, "POST", emojis, %{name: "retro", image: data.(photo)}, 401)
ask.("ann", "POST", "/api/v10/guilds/1/emojis", %{name: "retro", image: data.(photo)}, 404)
assert ask.("cara", "GET", emojis, nil, 200) == []
assert started.() == before
silent.()

# Bob adds one. Only its pixels are kept, made smaller.
bob = people["bob"]["member"]
assert %{"id" => id, "name" => "retro", "user" => %{"intercord_id" => ^bob}} = added = ask.("bob", "POST", emojis, %{name: "retro", image: data.(photo)}, 201)
told.()
assert ask.("bob", "GET", emojis <> "/" <> id, nil, 200) == added
assert ask.("dan", "GET", emojis, nil, 200) == [added]
assert ask.("cara", "GET", emojis, nil, 200) == [Map.delete(added, "user")]

picture = base <> "/emojis/" <> id
{200, headers, bytes} = raw.("cara", "GET", picture, nil)
assert {"image/png", 128, 85} = Thumbnails.measure(bytes)
for line <- ["content-type: image/png", "nosniff", "cache-control: no-store"], do: assert(headers =~ line)
refute bytes =~ "address" or bytes =~ "script"

# What is not accepted leaves nothing behind.
before = started.()

for bad <- [animated, huge, binary_part(small, 0, 60), "GIF89a", :binary.copy("x", 262_145)],
    do: assert(%{"code" => 50035} = ask.("bob", "POST", emojis, %{name: "bad", image: data.(bad)}, 400))

# The largest one was refused before it got there.
assert started.() == before + 4
assert [_] = ask.("ann", "GET", emojis, nil, 200)
silent.()

# Own ones and those of others.
%{"id" => anns} = ask.("ann", "POST", emojis, %{name: "anns", image: data.(small)}, 201)
told.()
for {name, body} <- [{"PATCH", %{name: "mine"}}, {"DELETE", nil}], who <- ["bob", "cara"], do: ask.(who, name, emojis <> "/" <> anns, body, 403)
silent.()
assert %{"name" => "games"} = ask.("dan", "PATCH", emojis <> "/" <> anns, %{name: "games"}, 200)
told.()
assert %{"name" => "arcade"} = ask.("bob", "PATCH", emojis <> "/" <> id, %{name: "arcade"}, 200)
told.()

# Bob loses the right while his picture is being cleaned.
hold = Path.join(folder, "hold")
File.write!(hold, "")
before = started.()
late = Task.async(fn -> raw.("bob", "POST", emojis, %{name: "late", image: data.(small)}) end)
wait = fn wait -> if started.() == before, do: (Process.sleep(20); wait.(wait)) end
wait.(wait)
give.(adders, "bob", false)
File.rm!(hold)
assert {403, _, body} = Task.await(late, 20_000)
assert Jason.decode!(body)["code"] == 50013
assert length(ask.("ann", "GET", emojis, nil, 200)) == 2
ask.("bob", "DELETE", emojis <> "/" <> id, nil, 403)
flush.(flush)

# The icon of a role. Everybody sees the same one, also who joins now.
snapshot = fn snapshot, name ->
  case raw.(name, "GET", "/api/v10/guilds/#{guild}", nil) do
    {200, _, body} ->
      Map.new(Jason.decode!(body)["roles"], &{&1["intercord_id"], &1})

    {429, _, body} ->
      Process.sleep(ceil(Jason.decode!(body)["retry_after"] * 1000))
      snapshot.(snapshot, name)
  end
end

roles = snapshot.(snapshot, "erin")
change = fn who, role, body, status -> ask.(who, "PATCH", "/api/v10/guilds/#{guild}/roles/#{roles[role]["id"]}", body, status) end
before = started.()

for {who, role} <- [{"erin", stylists}, {"erin", "everyone"}, {"cara", low}, {"dan", low}],
    do: assert(%{"code" => 50013} = change.(who, role, %{icon: data.(photo)}, 403))

assert started.() == before
silent.()
assert %{"icon" => hash, "unicode_emoji" => nil} = shown = change.("erin", low, %{icon: data.(photo)}, 200)
told.()
assert Map.delete(shown, "icon") == Map.delete(roles[low], "icon")
enter.("late")

for who <- ["cara", "late"] do
  assert snapshot.(snapshot, who)[low] == shown
  listed = Enum.find(ask.(who, "GET", base <> "/directory", nil, 200)["head"]["roles"], &(&1["id"] == low))
  assert {listed["icon"], listed["emoji"]} == {hash, nil}
  assert {200, _, ^bytes} = raw.(who, "GET", base <> "/role-icons/#{low}/#{hash}", nil)
  assert {200, _, ^bytes} = raw.(who, "GET", picture, nil)
end

assert %{"icon" => nil, "unicode_emoji" => "🛡️"} = change.("erin", low, %{unicode_emoji: "🛡️"}, 200)
ask.("cara", "GET", base <> "/role-icons/#{low}/#{hash}", nil, 404)
change.("erin", low, %{unicode_emoji: "no emoji"}, 400)
assert %{"icon" => nil, "unicode_emoji" => nil} = change.("erin", low, %{unicode_emoji: nil}, 200)
assert snapshot.(snapshot, "late")[low] == roles[low]

# An ID opens nothing for who is out, and his emoji stays.
ask.("ann", "POST", base <> "/moderation/kicks", %{target: bob, target_generation: 1, request_id: "kick"}, 200)
for path <- [picture, emojis], do: ask.("bob", "GET", path, nil, 401)
ask.(nil, "GET", picture, nil, 401)
assert {200, _, ^bytes} = raw.("cara", "GET", picture, nil)
ask.("dan", "DELETE", emojis <> "/" <> id, nil, 204)
{404, _, gone} = raw.("cara", "GET", picture, nil)
assert {404, _, ^gone} = raw.("cara", "GET", base <> "/emojis/1", nil)
assert [%{"id" => ^anns}] = ask.("cara", "GET", emojis, nil, 200)

# The worker has logged every change, with Discord's numbers and keys.
%{"entries" => entries} = ask.("ann", "GET", base <> "/audit-log", nil, 200)
logged = for entry <- entries, change <- entry["changes"] || [], do: {entry["action_type"], change["key"]}
for change <- [{60, "name"}, {61, "name"}, {62, "name"}, {31, "icon_hash"}, {31, "unicode_emoji"}], do: assert(change in logged)
