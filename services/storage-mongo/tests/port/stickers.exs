# Run by expressions.rs with a private MongoDB fixture and the real thumbnail maker.
import Bitwise
import ExUnit.Assertions
alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore, SearchLimit, Thumbnails, ThumbnailSides, UnreadFeed, UploadSlots}

[worker, file, folder] = System.argv()
%{"people" => people} = file |> File.read!() |> Jason.decode!()
origin = System.fetch_env!("INTERCORD_ORIGIN")
community = System.fetch_env!("INTERCORD_COMMUNITY_ID")
socket = Path.join(folder, "media.sock")
config = %{executable: worker, origin: origin, community: community, issuer: "https://id.intercord.test", media_socket: socket}

Application.put_env(:gateway, :membership, config)
{:ok, _} = Application.ensure_all_started(:bandit)
{:ok, _} = MemberStore.start_link(config)
{:ok, _} = LiveFeed.start_link([])
if function_exported?(UnreadFeed, :start_link, 1), do: UnreadFeed.start_link([])
{:ok, _} = SearchLimit.start_link([])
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

# A body is JSON, or the form of an upload as curl sends it.
raw = fn name, method, path, body ->
  {type, body} =
    case body do
      nil ->
        {"application/json", ""}

      {:form, parts} ->
        part = fn
          {"file", bytes} -> ["--edge\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n", bytes, "\r\n"]
          {name, text} -> ["--edge\r\nContent-Disposition: form-data; name=\"#{name}\"\r\n\r\n", text, "\r\n"]
        end

        {"multipart/form-data; boundary=edge", IO.iodata_to_binary([Enum.map(parts, part), "--edge--\r\n"])}

      json ->
        {"application/json", Jason.encode!(json)}
    end

  {:ok, socket} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false], 10_000)

  :ok =
    :gen_tcp.send(socket, [
      "#{method} #{path} HTTP/1.1\r\nhost: #{URI.parse(origin).host}\r\nx-forwarded-proto: https\r\n",
      if(name, do: "authorization: Bearer #{people[name]["token"]}\r\n", else: ""),
      "content-type: #{type}\r\ncontent-length: #{byte_size(body)}\r\nconnection: close\r\n\r\n",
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
         "memberStickers" => %{"version" => 1, "change" => true},
         "memberMessageStickers" => %{"version" => 1},
         "memberBanner" => %{"version" => 1, "change" => true},
         "memberDiscordApi" => %{"guildId" => guild}
       } = ask.("ann", "GET", base, nil, 200)

api = "/api/v10/guilds/" <> guild
stickers = api <> "/stickers"

role = fn name, bits ->
  fields = %{name: name, permissions: Integer.to_string(bits), hoist: false, color: nil, requestId: name}
  ask.("ann", "POST", base <> "/role-settings", fields, 200)["role"]["id"]
end

give = fn role, name, give ->
  fields = %{role: role, generation: 1, give: give, requestId: "#{role}-#{name}-#{give}"}
  ask.("ann", "PUT", base <> "/role-settings/members/" <> people[name]["member"], fields, 200)
end

[adders, managers, hosts] = for {n, bits} <- [{"Adders", 1 <<< 43}, {"Managers", 1 <<< 30}, {"Hosts", 1 <<< 5}], do: role.(n, bits)
give.(adders, "bob", true)
give.(managers, "dan", true)
give.(hosts, "erin", true)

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

photo = png.(640, 400, [{"tEXt", "Comment\0my home address"}], 128) <> "<script>"
small = png.(20, 20, [], 255)
animated = png.(20, 20, [{"acTL", <<2::32, 0::32>>}], 255)
data = fn bytes -> "data:image/png;base64," <> Base.encode64(bytes) end
new = fn name, picture -> {:form, [{"name", name}, {"tags", "cat"}, {"description", ""}, {"file", picture}]} end

started = fn -> folder |> Path.join("started") |> File.read!() |> String.length() |> div(2) end
told = fn -> assert_receive {:live, %{kind: "update"}}, 5_000 end
silent = fn -> refute_received {:live, _} end
flush = fn flush -> receive(do: ({:live, _} -> flush.(flush)), after: (300 -> :ok)) end
flush.(flush)

# Without the right nothing starts, whatever is in the request.
before = started.()
for name <- ["cara", "dan", "erin"], do: assert(%{"code" => 50013} = ask.(name, "POST", stickers, new.("Cat", photo), 403))
for name <- ["cara", "dan", "bob"], do: assert(%{"code" => 50013} = ask.(name, "PATCH", api, %{banner: data.(photo)}, 403))
ask.(nil, "POST", stickers, new.("Cat", photo), 401)
ask.("ann", "POST", "/api/v10/guilds/1/stickers", new.("Cat", photo), 404)
ask.("erin", "PATCH", "/api/v10/guilds/1", %{banner: data.(photo)}, 404)
assert started.() == before
silent.()

# Bob adds one. Only its pixels are kept, made smaller.
bob = people["bob"]["member"]
added = ask.("bob", "POST", stickers, new.("Retro cat", photo), 201)
assert %{"id" => id, "name" => "Retro cat", "description" => nil, "format_type" => 1, "user" => %{"intercord_id" => ^bob}} = added
told.()
assert ask.("dan", "GET", stickers, nil, 200) == [added]
assert ask.("cara", "GET", stickers <> "/" <> id, nil, 200) == Map.delete(added, "user")
picture = base <> "/stickers/" <> id
{200, headers, bytes} = raw.("cara", "GET", picture, nil)
assert {"image/png", 320, 200} = Thumbnails.measure(bytes)
for line <- ["content-type: image/png", "nosniff", "cache-control: no-store"], do: assert(headers =~ line)
refute bytes =~ "address" or bytes =~ "script"

# What is not accepted leaves nothing behind. The largest file never gets there.
before = started.()

for bad <- [animated, binary_part(small, 0, 60), "GIF89a", :binary.copy("x", 524_289)],
    do: assert(%{"code" => 50035} = ask.("bob", "POST", stickers, new.("Bad", bad), 400))

assert started.() == before + 3
silent.()

# Own ones and those of others, and the sixth one.
%{"id" => anns} = ask.("ann", "POST", stickers, new.("Dog", small), 201)
told.()
for {method, body} <- [{"PATCH", %{name: "Mine"}}, {"DELETE", nil}], who <- ["bob", "cara"], do: ask.(who, method, stickers <> "/" <> anns, body, 403)
silent.()
assert %{"name" => "Dog", "tags" => "dog, pet"} = ask.("dan", "PATCH", stickers <> "/" <> anns, %{tags: "dog, pet"}, 200)
told.()
more = for n <- 3..5, do: ask.("ann", "POST", stickers, new.("Dog #{n}", small), 201)["id"]
assert %{"code" => 30039} = ask.("ann", "POST", stickers, new.("Sixth", small), 400)
for one <- more, do: ask.("ann", "DELETE", stickers <> "/" <> one, nil, 204)
flush.(flush)

# Bob sends stickers, which needs no right, and everybody gets them.
messages = base <> "/channels/general/messages"
post = fn who, nonce, text, ids -> ask.(who, "POST", messages, %{content: text, nonce: nonce, stickers: ids}, 200) end
cat = %{"id" => id, "name" => "Retro cat"}
assert %{"id" => "msg-1", "content" => "", "stickers" => [^cat]} = sent = post.("cara", "n1", "", [id])
assert_receive {:message, "general", "create"}, 5_000
assert post.("cara", "n1", "", [id]) == sent
ask.("cara", "POST", messages, %{content: "", nonce: "n1", stickers: [anns]}, 409)
ask.("cara", "POST", messages, %{content: "", nonce: "n2", stickers: ["1"]}, 422)
both = [cat, %{"id" => anns, "name" => "Dog"}]
assert %{"content" => "Look", "stickers" => ^both} = post.("bob", "n3", "Look", [id, anns])
ask.("ann", "PUT", base <> "/channels/general/pins/msg-1", nil, 204)
enter.("late")

channel = Enum.find(ask.("late", "GET", base <> "/channels", nil, 200)["channels"] || [], &(&1["id"] == "general"))
channel = channel["discordId"] || Enum.find(ask.("late", "GET", api, nil, 200)["channels"], &(&1["intercord_id"] == "general"))["id"]

for who <- ["bob", "late"] do
  assert %{"messages" => [first, second]} = ask.(who, "GET", messages <> "?with=stickers", nil, 200)
  assert {first, second["stickers"]} == {sent, both}
  assert %{"messages" => [%{"content" => ":Retro cat:"} = plain, _]} = ask.(who, "GET", messages, nil, 200)
  refute Map.has_key?(plain, "stickers")
  assert %{"pins" => [%{"message" => ^sent}]} = ask.(who, "GET", base <> "/channels/general/pins?with=stickers", nil, 200)
  assert %{"messages" => [found]} = ask.(who, "POST", base <> "/search", %{content: "retro", with: ["stickers"]}, 200)
  assert Map.delete(found, "channel") == sent
  items = fn stickers -> Enum.map(stickers, &Map.put(&1, "format_type", 1)) end
  assert [second, first] = ask.(who, "GET", "/api/v10/channels/#{channel}/messages", nil, 200)
  assert {first["content"], first["sticker_items"]} == {"", items.([cat])}
  assert {second["content"], second["sticker_items"]} == {"Look", items.(both)}
  assert {200, _, ^bytes} = raw.(who, "GET", picture, nil)
end

edit = %{content: "", nonce: "e1", with: ["stickers"]}
assert %{"content" => "", "stickers" => ^both} = ask.("bob", "PATCH", messages <> "/msg-2", edit, 200)

# Bob loses the right while his picture is being cleaned.
hold = Path.join(folder, "hold")
wait = fn wait, before -> if started.() == before, do: (Process.sleep(20); wait.(wait, before)) end

meanwhile = fn who, method, path, body, lose ->
  File.write!(hold, "")
  before = started.()
  late = Task.async(fn -> raw.(who, method, path, body) end)
  wait.(wait, before)
  lose.()
  File.rm!(hold)
  assert {403, _, answer} = Task.await(late, 20_000)
  assert Jason.decode!(answer)["code"] == 50013
end

meanwhile.("bob", "POST", stickers, new.("Late", small), fn -> give.(adders, "bob", false) end)
assert length(ask.("ann", "GET", stickers, nil, 200)) == 2
flush.(flush)

# The banner. Everybody sees the same one, also who joined later.
shown = ask.("erin", "PATCH", api, %{banner: data.(photo)}, 200)
assert %{"id" => ^guild, "banner" => <<_::binary-size(32)>> = hash} = shown
told.()
{200, _, wide} = raw.("late", "GET", base <> "/banner/" <> hash, nil)
assert {"image/png", 512, 320} = Thumbnails.measure(wide)
refute wide =~ "address"
assert %{"code" => 50035} = ask.("erin", "PATCH", api, %{banner: nil, name: "Other"}, 400)

snapshot = fn snapshot, name ->
  case raw.(name, "GET", api, nil) do
    {200, _, body} ->
      Jason.decode!(body)

    {429, _, body} ->
      Process.sleep(ceil(Jason.decode!(body)["retry_after"] * 1000))
      snapshot.(snapshot, name)
  end
end

for who <- ["cara", "late"] do
  assert %{"banner" => ^hash, "name" => name} = snapshot.(snapshot, who)
  assert name == shown["name"]
  assert ask.(who, "GET", base <> "/directory", nil, 200)["head"]["banner"] == hash
end

meanwhile.("erin", "PATCH", api, %{banner: data.(small)}, fn -> give.(hosts, "erin", false) end)
assert snapshot.(snapshot, "cara")["banner"] == hash
ask.("erin", "PATCH", api, %{banner: nil}, 403)

# An ID or a hash opens nothing for who is out, and Bob's messages and sticker stay.
ask.("ann", "POST", base <> "/moderation/kicks", %{target: bob, target_generation: 1, request_id: "kick"}, 200)
for path <- [picture, stickers, base <> "/banner/" <> hash], who <- ["bob", nil], do: ask.(who, "GET", path, nil, 401)
assert {200, _, ^bytes} = raw.("cara", "GET", picture, nil)

# A removed sticker is gone at once. The message keeps its name, and nobody can send it.
ask.("dan", "DELETE", stickers <> "/" <> id, nil, 204)
ask.("cara", "GET", picture, nil, 404)
assert %{"messages" => [^sent, _]} = ask.("cara", "GET", messages <> "?with=stickers", nil, 200)
ask.("cara", "POST", messages, %{content: "", nonce: "n9", stickers: [id]}, 422)
ask.("cara", "DELETE", messages <> "/msg-1", %{nonce: "d1"}, 204)
assert %{"messages" => [%{"id" => "msg-2"}]} = ask.("cara", "GET", messages <> "?with=stickers", nil, 200)
assert %{"banner" => nil} = ask.("ann", "PATCH", api, %{banner: nil}, 200)
ask.("cara", "GET", base <> "/banner/" <> hash, nil, 404)

# The worker has logged every change, with Discord's numbers and keys.
%{"entries" => entries} = ask.("ann", "GET", base <> "/audit-log", nil, 200)
logged = for entry <- entries, change <- entry["changes"] || [], do: {entry["action_type"], change["key"]}
for change <- [{90, "name"}, {90, "tags"}, {91, "tags"}, {92, "name"}, {1, "banner_hash"}], do: assert(change in logged)
