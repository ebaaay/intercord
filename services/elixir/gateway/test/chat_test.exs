defmodule Intercord.Gateway.ChatTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest
  import Plug.Conn
  import ExUnit.CaptureLog

  alias Intercord.Gateway.{DiscordGuild, LabStore, LiveFeed, Retro}

  @endpoint Intercord.Gateway.Endpoint
  @token String.duplicate("a", 64)
  @path "/v1/channels/general/messages"
  @directory "/v1/communities/#{Retro.id()}/channels"
  @body %{nonce: "retry-1", content: "  New high score! 🎮\n"}

  defp lab(%{tmp_dir: tmp} = context) do
    opts = [
      origin: "https://intercord.test",
      token_hash: :crypto.hash(:sha256, @token),
      path: Path.join(tmp, "chat.dets"),
      limit: Map.get(context, :limit, 10)
    ]

    start_supervised!({LabStore, opts})
    Application.put_env(:gateway, :lab, opts)
    on_exit(fn -> Application.delete_env(:gateway, :lab) end)
    %{opts: opts}
  end

  defp client(token \\ @token) do
    build_conn()
    |> put_req_header("authorization", "Bearer " <> token)
    |> put_req_header("content-type", "application/json; charset=utf-8")
  end

  defp send_message(body, path \\ @path), do: post(client(), path, Jason.encode!(body))
  defp history(path \\ @path), do: get(build_conn(), path) |> json_response(200)

  defp discord_path(id \\ "general") do
    room = Enum.find(history(@directory)["channels"], &(&1["id"] == id))
    "/api/v10/channels/#{room["discordId"]}/messages"
  end

  defp guild_path do
    metadata = history("/v1/communities/#{Retro.id()}")
    "/api/v10/guilds/#{metadata["guildSnapshot"]["id"]}"
  end

  defp assert_snowflake(id) do
    assert id =~ ~r/\A[1-9][0-9]{0,19}\z/
    assert String.to_integer(id) <= 18_446_744_073_709_551_615
  end

  defp latest do
    doc = get(build_conn(), @directory) |> json_response(200)
    Enum.find(doc["channels"], &(&1["id"] == "general"))["latestMessageId"]
  end

  test "public directory and sample conversations agree on channels and authors" do
    directory = get(build_conn(), @directory)
    assert get_resp_header(directory, "access-control-allow-origin") == ["*"]
    assert %{"channels" => channels, "members" => members} = json_response(directory, 200)
    assert Enum.find(channels, &(&1["id"] == "announcements"))["type"] == "announcement"
    assert Enum.find(members, &(&1["id"] == "guest"))["name"] == "Lab guest"

    for member <- members do
      assert member["color"] =~ ~r/^#[a-fA-F0-9]{6}$/
    end

    for channel <- channels do
      assert channel["type"] in ["text", "announcement"]
      assert channel["category"] != "" and channel["topic"] != ""
      messages = history("/v1/channels/#{channel["id"]}/messages")
      assert length(messages) in 1..50
      assert channel["latestMessageId"] == List.last(messages)["id"]
      assert Enum.sort_by(messages, & &1["createdAt"]) == messages

      for message <- messages do
        assert Enum.any?(members, &(&1["id"] == message["authorId"]))
        assert {:ok, _, 0} = DateTime.from_iso8601(message["createdAt"])
      end
    end

    assert json_response(get(build_conn(), "/v1/communities/retro/channels"), 404)
    assert json_response(get(build_conn(), "/v1/channels/unknown/messages"), 404)
  end

  test "sends are disabled by default even with a well-formed bearer token" do
    assert json_response(send_message(@body), 401)
  end

  test "advertised guild preserves directory, role, category and history identities" do
    path = guild_path()
    conn = get(build_conn(), "http://untrusted.example" <> path)
    assert get_resp_header(conn, "access-control-allow-origin") == ["*"]
    assert get_resp_header(conn, "cache-control") == ["no-store"]
    guild = json_response(conn, 200)
    assert history(path) == guild
    assert path == "/api/v10/guilds/#{guild["id"]}"
    assert guild["intercord_id"] == Retro.id()
    assert guild["intercord_version"] == 1
    assert guild["name"] == "Retro Games"
    assert json_response(get(build_conn(), "/api/v10/guilds/#{Retro.id()}"), 404)

    directory = history(@directory)
    roles = Map.new(guild["roles"], &{&1["intercord_id"], &1})
    assert roles["everyone"]["id"] == guild["id"]
    assert roles["everyone"]["color"] == 0
    assert roles["moderator"]["color"] == 0x47C9A2

    for role <- directory["roles"] do
      wire = Map.fetch!(roles, role["id"])
      assert wire["intercord_color"] == role["color"]
      fields = ~w(name position hoist permissions)
      assert Map.take(wire, fields) == Map.take(role, fields)
    end

    members = Map.new(guild["members"], &{&1["user"]["username"], &1})
    assert guild["owner_id"] == members[directory["ownerId"]]["user"]["id"]

    for member <- directory["members"] do
      wire = Map.fetch!(members, member["id"])
      assert wire["user"]["id"] == member["discordId"]
      assert wire["roles"] == Enum.map(member["roleIds"], &roles[&1]["id"])
    end

    channels = guild["channels"]
    {categories, rooms} = Enum.split_with(channels, &(&1["type"] == 4))
    assert Enum.map(channels, & &1["position"]) == Enum.to_list(0..(length(channels) - 1))
    assert Enum.all?(channels, &(&1["guild_id"] == guild["id"]))

    assert Enum.map(categories, & &1["name"]) == [
             "Start here",
             "Community",
             "Platforms",
             "Workshop"
           ]

    assert Enum.all?(categories, &(&1["parent_id"] == nil and &1["permission_overwrites"] == []))
    assert length(rooms) == length(directory["channels"])

    for {room, local} <- Enum.zip(rooms, directory["channels"]) do
      category = Enum.find(categories, &(&1["id"] == room["parent_id"]))
      assert category["name"] == local["category"]
      assert room["id"] == local["discordId"]
      assert room["intercord_id"] == local["id"]
      assert room["type"] == if(local["type"] == "announcement", do: 5, else: 0)
      assert room["topic"] == local["topic"]
      assert room["intercord_public_permissions"] == local["publicPermissions"]
      assert room["intercord_guest_permissions"] == local["guestPermissions"]
      [last] = history("/api/v10/channels/#{room["id"]}/messages?limit=1")
      assert last["intercord_id"] == room["intercord_latest_message_id"]
      assert last["author"] == members[last["author"]["username"]]["user"]
    end

    assert hd(rooms)["permission_overwrites"] == [
             %{"type" => 0, "id" => guild["id"], "allow" => "0", "deny" => "2048"}
           ]
  end

  test "guild identities are stable and scoped by host, community and kind" do
    directory = Retro.directory()

    ids = fn host, community ->
      guild = DiscordGuild.new(host, community, Retro.name())
      snapshot = DiscordGuild.snapshot(guild, DiscordGuild.identify(directory, guild))

      all =
        Enum.map(snapshot.channels ++ snapshot.roles, & &1.id) ++
          Enum.map(snapshot.members, & &1.user.id)

      Enum.each(all, &assert_snowflake/1)
      assert Enum.uniq(all) == all
      MapSet.new(all)
    end

    base = ids.("one.test", "first")
    assert base == ids.("one.test", "first")
    assert MapSet.disjoint?(base, ids.("two.test", "first"))
    assert MapSet.disjoint?(base, ids.("one.test", "second"))
  end

  test "v10 projects the same public history, newest first, with directory identities" do
    %{"channels" => channels, "members" => members} = history(@directory)
    by_id = Map.new(members, &{&1["id"], &1})
    directory_ids = Enum.map(channels ++ members, & &1["discordId"])

    message_ids =
      Enum.flat_map(channels, fn channel ->
        path = "/api/v10/channels/#{channel["discordId"]}/messages"
        conn = get(build_conn(), path <> "?limit=50")
        assert get_resp_header(conn, "access-control-allow-origin") == ["*"]
        assert get_resp_header(conn, "cache-control") == ["no-store"]
        page = json_response(conn, 200)
        assert history(path) == page
        assert history(path <> "?limit=1") == Enum.take(page, 1)
        legacy = history("/v1/channels/#{channel["id"]}/messages")
        assert length(page) == length(legacy)

        for {message, original} <- Enum.zip(page, Enum.reverse(legacy)) do
          member = Map.fetch!(by_id, original["authorId"])
          assert message["channel_id"] == channel["discordId"]
          assert message["intercord_id"] == original["id"]
          assert message["content"] == original["content"]
          assert message["timestamp"] == original["createdAt"]
          assert %{"edited_timestamp" => nil, "type" => 0, "flags" => 0} = message
          refute Map.has_key?(message, "message_reference")
          assert message["mention_everyone"] == false

          for field <- ~w(mentions mention_roles attachments embeds),
              do: assert(message[field] == [])

          assert message["author"] == %{
                   "id" => member["discordId"],
                   "username" => member["id"],
                   "global_name" => member["name"],
                   "avatar" => nil,
                   "discriminator" => "0"
                 }

          {:ok, time, 0} = DateTime.from_iso8601(message["timestamp"])
          millis = div(String.to_integer(message["id"]), 4_194_304) + 1_420_070_400_000
          assert millis == DateTime.to_unix(time, :millisecond)
          message["id"]
        end
      end)

    ids = directory_ids ++ message_ids
    Enum.each(ids, &assert_snowflake/1)
    assert Enum.uniq(ids) == ids
  end

  test "v10 accepts only a directory channel ID and valid history parameters" do
    path = discord_path()
    assert history(path <> "?limit=12") == Enum.take(history(path), 12)

    for query <-
          ~w(limit= limit=0 limit=-1 limit=51 limit=1.5 limit=1&limit=2 before= before=0 before=01 before=-1 before=guest-1 before=18446744073709551616
             before=1&before=2 after=2 around=3 before=1&after=2 around=3&before=1
             limit=50&before=1&before=2 before=1&limit=51 channel_id=general) do
      assert json_response(get(build_conn(), path <> "?" <> query), 400)
    end

    for id <- ~w(general 0 18446744073709551616) do
      assert json_response(get(build_conn(), "/api/v10/channels/#{id}/messages"), 404)
    end
  end

  test "v10 before is exclusive, numeric and independent of query order" do
    path = discord_path()
    [newest, next | _] = page = history(path)
    cursor = newest["id"]
    assert history(path <> "?before=#{cursor}") == tl(page)
    assert history(path <> "?before=#{cursor}&limit=1") == [next]
    assert history(path <> "?limit=1&before=#{cursor}") == [next]
    assert history(path <> "?before=#{List.last(page)["id"]}") == []
    assert history(path <> "?before=1") == []
    assert history(path <> "?before=18446744073709551615") == page
    assert history(@path <> "?before=#{cursor}&limit=1") == history()
  end

  describe "configured private lab" do
    @describetag :tmp_dir
    setup :lab

    @tag limit: 60
    test "v10 pages past 50 guest rows into fixtures even after deleting the cursor" do
      path = discord_path()
      fixtures = history(path)

      guests =
        for i <- 1..52 do
          body = Map.merge(@body, %{nonce: "page-#{i}", enforce_nonce: true})
          json_response(send_message(body, path), 200)
        end

      {older, recent} = Enum.split(guests, 2)
      assert history(path) == Enum.reverse(recent)
      cursor = hd(recent)["id"]
      url = path <> "?before=#{cursor}"
      assert history(url) == Enum.reverse(older) ++ fixtures
      assert response(delete(client(), path <> "/" <> cursor), 204) == ""
      assert history(url <> "&limit=2") == Enum.reverse(older)
    end

    test "both APIs publish ordered channel events only for committed changes" do
      path = discord_path()

      assert {:ok, [%{op: "ready", epoch: epoch, seq: seq}], _} =
               LiveFeed.subscribe("general", nil)

      json_response(send_message(@body), 200)
      json_response(send_message(@body), 200)
      json_response(send_message(%{@body | content: "conflict"}), 409)
      json_response(send_message(@body, "/v1/channels/sega/messages"), 200)
      row = hd(history(path))
      url = path <> "/" <> row["id"]
      json_response(patch(client(), url, Jason.encode!(%{content: "changed"})), 200)
      assert response(delete(client(), url), 204) == ""

      events =
        Enum.with_index(["create", "update", "delete"], seq + 1)
        |> Enum.map(fn {kind, n} ->
          expected = %{op: "event", epoch: epoch, seq: n, kind: kind}
          assert_receive {:live, ^expected}
          expected
        end)

      ready = %{op: "ready", epoch: epoch, seq: seq + 3}
      expected = tl(events) ++ [ready]
      assert {:ok, ^expected, _} = LiveFeed.subscribe("general", {epoch, seq + 1})
      assert {:ok, [^ready], _} = LiveFeed.subscribe("general", {epoch, seq + 3})
      refute_received {:live, _}
    end

    test "v10 writes share v1 nonces, projections and tombstones across restarts", %{opts: opts} do
      path = discord_path()
      body = Map.put(@body, :enforce_nonce, true)
      sent = send_message(body, path)
      assert get_resp_header(sent, "access-control-allow-origin") == []
      parent = json_response(sent, 200)
      assert parent == hd(history(path))
      assert json_response(send_message(@body), 200)["id"] == parent["intercord_id"]
      assert json_response(send_message(%{body | content: "conflict"}, path), 409)

      reference = %{channel_id: parent["channel_id"], message_id: parent["id"]}
      reply = Map.merge(body, %{nonce: "second", message_reference: reference})
      child = json_response(send_message(reply, path), 200)
      assert child["message_reference"]["message_id"] == parent["id"]
      assert child["message_reference"]["intercord_id"] == parent["intercord_id"]
      assert child == hd(history(path))
      assert json_response(send_message(%{body | nonce: "second"}, path), 409)

      edit = Jason.encode!(%{content: "edited reply"})
      changed = json_response(patch(client(), path <> "/" <> child["id"], edit), 200)
      assert changed["content"] == "edited reply"
      assert changed["edited_timestamp"]
      assert changed["id"] == child["id"]
      assert changed == hd(history(path))
      assert response(delete(client(), path <> "/" <> parent["id"]), 204) == ""

      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert json_response(send_message(body, path), 410)
      assert json_response(send_message(%{reply | nonce: "third"}, path), 404)

      assert json_response(send_message(reply, path), 200) ==
               Map.put(changed, "referenced_message", nil)

      assert response(delete(client(), path <> "/" <> child["id"]), 204) == ""
      assert json_response(delete(client(), path <> "/" <> child["id"]), 404)
    end

    test "v10 writes enforce authorization, wire identity and strict reply fields" do
      path = discord_path()
      fixture = hd(history(path))
      target = path <> "/" <> fixture["id"]
      edit = Jason.encode!(%{content: "edit"})
      body = Map.put(@body, :enforce_nonce, true)
      ref = %{channel_id: fixture["channel_id"], message_id: fixture["id"]}
      assert json_response(post(build_conn(), path), 401)
      assert json_response(patch(client("wrong"), target, edit), 401)
      assert json_response(delete(build_conn(), target), 401)
      assert json_response(patch(client(), target, edit), 403)
      assert json_response(delete(client(), target), 403)
      assert json_response(send_message(body, discord_path("announcements")), 403)
      assert json_response(send_message(body, "/api/v10/channels/general/messages"), 404)
      assert json_response(post(client(), path, String.duplicate("x", 16_385)), 413)

      for bad <- [
            @body,
            %{body | enforce_nonce: false},
            Map.put(body, :author, "mina"),
            Map.put(body, :replyTo, fixture["intercord_id"]),
            Map.put(body, :message_reference, nil),
            Map.put(body, :message_reference, %{ref | message_id: "general-1"}),
            Map.put(body, :message_reference, Map.delete(ref, :channel_id)),
            Map.put(body, :message_reference, Map.put(ref, :extra, true))
          ] do
        assert json_response(send_message(bad, path), 422)
      end

      payload = Map.put(body, :message_reference, ref)
      sega = discord_path("sega")
      assert json_response(send_message(payload, sega), 404)
      sent = json_response(send_message(payload, path), 200)
      assert sent["message_reference"]["intercord_id"] == fixture["intercord_id"]
      assert json_response(patch(client(), sega <> "/" <> sent["id"], edit), 404)
      assert json_response(delete(client(), sega <> "/" <> sent["id"]), 404)
      assert json_response(delete(client(), path <> "/" <> sent["intercord_id"]), 404)
      foreign = %{channel_id: hd(history(sega))["channel_id"], message_id: sent["id"]}
      assert json_response(send_message(%{payload | message_reference: foreign}, sega), 404)
    end

    test "v10 preserves references across edits, missing page parents and deletion", %{opts: opts} do
      path = discord_path()
      fixture = List.last(history(path))
      body = Map.put(@body, :replyTo, fixture["intercord_id"])
      sent = json_response(send_message(body), 200)
      [parent] = history(path <> "?limit=1")
      assert parent["message_reference"]["message_id"] == fixture["id"]
      assert parent["intercord_id"] == sent["id"]
      assert parent["author"]["username"] == "guest"
      assert parent["author"]["global_name"] == "Lab guest"

      edit = Jason.encode!(%{content: "edited"})
      target = @path <> "/" <> sent["id"]
      edited = json_response(patch(client(), target, edit), 200)
      assert [changed] = history(path <> "?limit=1")

      assert changed == %{
               parent
               | "content" => "edited",
                 "edited_timestamp" => edited["editedAt"]
             }

      body = %{body | nonce: "reply", replyTo: sent["id"]}
      assert json_response(send_message(body), 200)
      [reply] = history(path <> "?limit=1")
      assert reply["type"] == 19
      refute Map.has_key?(reply, "referenced_message")
      assert String.to_integer(reply["id"]) > String.to_integer(parent["id"])

      assert reply["message_reference"] == %{
               "channel_id" => parent["channel_id"],
               "message_id" => parent["id"],
               "intercord_id" => sent["id"]
             }

      assert json_response(delete(client(), target), 200)
      deleted = Map.put(reply, "referenced_message", nil)
      assert history(path <> "?limit=1") == [deleted]
      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert history(path <> "?limit=1") == [deleted]
    end

    test "public directory advances only the posted channel and exposes only the message ID" do
      before = json_response(get(build_conn(), @directory), 200)
      sent = json_response(send_message(@body), 200)
      directory = get(build_conn(), @directory)

      assert get_resp_header(directory, "cache-control") == ["no-store"]
      refute directory.resp_body =~ @token
      refute directory.resp_body =~ @body.nonce
      refute directory.resp_body =~ "New high score!"
      assert sent["id"] == List.last(history())["id"]

      general = Enum.find(before["channels"], &(&1["id"] == "general"))
      refute general["latestMessageId"] == sent["id"]

      path = ["channels", Access.filter(&(&1 == general)), "latestMessageId"]
      expected = put_in(before, path, sent["id"])

      assert json_response(directory, 200) == expected
    end

    test "checks authentication and channel before accepting writes" do
      assert json_response(post(build_conn(), @path), 401)
      assert json_response(post(client("wrong"), @path, Jason.encode!(@body)), 401)
      assert json_response(send_message(@body, "/v1/channels/announcements/messages"), 403)
      assert json_response(send_message(@body, "/v1/channels/unknown/messages"), 404)
      refute Enum.any?(history(), &(&1["authorId"] == "guest"))
    end

    test "enforces public and guest permissions on every route", %{tmp_dir: tmp} do
      discord = discord_path()
      original = Application.fetch_env!(:gateway, :retro_directory)
      on_exit(fn -> Application.put_env(:gateway, :retro_directory, original) end)
      sent = json_response(send_message(@body), 200)
      target = @path <> "/" <> sent["id"]
      wire_target = discord <> "/" <> hd(history(discord))["id"]
      path = Path.join(tmp, "roles.json")
      grant = %{type: "member", id: "guest", allow: "68608", deny: "0"}

      for {type, id, bit} <- [
            {"role", "everyone", "1024"},
            {"role", "everyone", "65536"},
            {"member", "guest", "1024"},
            {"member", "guest", "65536"},
            {"member", "guest", "2048"}
          ] do
        deny = %{type: type, id: id, allow: "0", deny: bit}
        general = if type == "role", do: [deny, grant], else: [deny]
        config = %{permissionOverwrites: %{general: general, announcements: [grant]}}
        File.write!(path, Jason.encode!(config))
        Application.put_env(:gateway, :retro_directory, Retro.load!(path))
        guild = history(guild_path())
        room = Enum.find(guild["channels"], &(&1["intercord_id"] == "general"))

        if type == "role" do
          refute room
          assert json_response(get(build_conn(), @path), 403)
          cursor = "before=" <> Path.basename(wire_target)

          for query <- [
                "",
                "?limit=4",
                "?" <> cursor,
                "?limit=4&" <> cursor,
                "?#{cursor}&limit=4"
              ],
              do: assert(json_response(get(build_conn(), discord <> query), 403))

          refute latest()
          directory = json_response(get(build_conn(), @directory), 200)
          refute Enum.any?(directory["channels"], &(&1["id"] == "general"))
        else
          guest = Enum.find(guild["members"], &(&1["user"]["username"] == "guest"))
          assert room["intercord_latest_message_id"] == sent["id"]

          assert room["permission_overwrites"] == [
                   %{"type" => 1, "id" => guest["user"]["id"], "allow" => "0", "deny" => bit}
                 ]

          assert latest() == sent["id"]
          assert List.last(history()) == sent
          assert hd(history(discord))["intercord_id"] == sent["id"]
        end

        assert json_response(send_message(@body), 403)
        assert json_response(send_message(Map.put(@body, :enforce_nonce, true), discord), 403)
        assert json_response(patch(client(), wire_target, Jason.encode!(%{content: "edit"})), 403)
        assert json_response(delete(client(), wire_target), 403)
        assert json_response(patch(client(), target, Jason.encode!(%{content: "edit"})), 403)
        assert json_response(delete(client(), target), 403)
        assert json_response(send_message(@body, "/v1/channels/announcements/messages"), 403)
      end
    end

    test "a member send grant overrides a role denial with the same local ID on both APIs", %{
      tmp_dir: tmp
    } do
      original = Application.fetch_env!(:gateway, :retro_directory)
      on_exit(fn -> Application.put_env(:gateway, :retro_directory, original) end)
      path = Path.join(tmp, "roles.json")
      discord = discord_path()
      guild = history(guild_path())
      role = Enum.find(guild["roles"], &(&1["intercord_id"] == "guest"))
      member = Enum.find(guild["members"], &(&1["user"]["username"] == "guest"))
      assert role["id"] in member["roles"]
      refute role["id"] == member["user"]["id"]

      deny = %{"type" => "role", "id" => "guest", "allow" => "0", "deny" => "2048"}
      grant = %{"type" => "member", "id" => "guest", "allow" => "2048", "deny" => "0"}
      wire_deny = %{deny | "type" => 0, "id" => role["id"]}
      wire_grant = %{grant | "type" => 1, "id" => member["user"]["id"]}

      configure = fn entries, expected_wire, guest_bits ->
        File.write!(path, Jason.encode!(%{permissionOverwrites: %{general: entries}}))
        Application.put_env(:gateway, :retro_directory, Retro.load!(path))
        local = Enum.find(history(@directory)["channels"], &(&1["id"] == "general"))
        room = Enum.find(history(guild_path())["channels"], &(&1["intercord_id"] == "general"))

        assert local["publicPermissions"] == "66560"
        assert room["intercord_public_permissions"] == "66560"
        assert local["guestPermissions"] == guest_bits
        assert room["intercord_guest_permissions"] == guest_bits
        assert Enum.sort(local["permissionOverwrites"]) == Enum.sort(entries)
        assert Enum.sort(room["permission_overwrites"]) == Enum.sort(expected_wire)
      end

      for {entries, n} <- Enum.with_index([[deny, grant], [grant, deny]]) do
        configure.(entries, [wire_deny, wire_grant], "68608")
        sent = json_response(send_message(%{@body | nonce: "v1-#{n}"}), 200)
        assert List.last(history()) == sent
        assert hd(history(discord))["intercord_id"] == sent["id"]

        body = Map.merge(@body, %{nonce: "v10-#{n}", enforce_nonce: true})
        posted = json_response(send_message(body, discord), 200)
        assert hd(history(discord)) == posted
        assert posted["intercord_id"] != sent["id"]
        assert List.last(history())["id"] == posted["intercord_id"]
      end

      local_history = history()
      wire_history = history(discord)
      configure.([deny], [wire_deny], "66560")
      assert json_response(send_message(@body), 403)
      body = Map.merge(@body, %{nonce: "v10-denied", enforce_nonce: true})
      assert json_response(send_message(body, discord), 403)
      assert history() == local_history
      assert history(discord) == wire_history
    end

    test "requires bounded JSON, rejects author and route overrides and ignores query input" do
      assert json_response(post(client(), @path, "{"), 400)
      assert json_response(post(client(), @path, String.duplicate("x", 16_385)), 413)

      text = put_req_header(client(), "content-type", "text/plain")
      assert json_response(post(text, @path, Jason.encode!(@body)), 415)

      for body <- [
            %{},
            %{content: "hi"},
            %{nonce: "ok"},
            %{@body | nonce: nil},
            %{@body | nonce: "bad nonce"},
            %{@body | nonce: String.duplicate("x", 129)},
            %{@body | content: 123},
            %{@body | content: " \t\n"},
            %{@body | content: "abc\0"},
            %{@body | content: String.duplicate("😀", 2001)},
            Map.put(@body, :replyTo, nil),
            Map.put(@body, :replyTo, 1),
            Map.put(@body, :replyTo, "invalid/id"),
            Map.put(@body, :authorId, "mina"),
            Map.put(@body, :channel_id, "general")
          ] do
        assert json_response(send_message(body, @path <> "?content=test&nonce=test"), 422)
      end

      assert json_response(send_message(%{@body | content: String.duplicate("😀", 2000)}), 200)
    end

    test "only authenticated guests can change guest posts in that text channel" do
      sent = json_response(send_message(@body), 200)
      path = @path <> "/" <> sent["id"]
      edit = Jason.encode!(%{content: "replacement"})

      assert json_response(patch(client("bad"), path, edit), 401)
      assert json_response(delete(build_conn(), path), 401)
      assert json_response(patch(client(), @path <> "/general-1", edit), 403)
      assert json_response(delete(client(), @path <> "/general-1"), 403)
      assert json_response(delete(client(), "/v1/channels/announcements/messages/guest-1"), 403)
      assert json_response(patch(client(), "/v1/channels/sega/messages/guest-1", edit), 404)
      assert json_response(delete(client(), "/v1/channels/sega/messages/guest-1"), 404)
      assert json_response(patch(client(), path, Jason.encode!(%{content: "  "})), 422)
      assert json_response(patch(client(), path, Jason.encode!(@body)), 422)
      assert List.last(history()) == sent
    end

    test "existing three-field lab rows remain readable, editable and replayable", %{opts: opts} do
      original = %{
        id: "guest-12",
        content: @body.content,
        authorId: "guest",
        createdAt: "2026-01-01T12:00:00.000Z"
      }

      key = {opts[:origin], "general", @body.nonce}
      :ok = :dets.insert(LabStore, {key, 12, original})
      :ok = :dets.sync(LabStore)
      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert latest() == original.id
      assert json_response(send_message(@body), 200) == List.last(history())
      path = @path <> "/" <> original.id
      updated = patch(client(), path, Jason.encode!(%{content: "edited"})) |> json_response(200)
      assert json_response(send_message(@body), 200) == updated
    end

    test "legacy tombstones and timestamp ties keep monotonic IDs after restart", %{opts: opts} do
      path = discord_path()
      origin = opts[:origin]
      time = "2026-01-01T12:00:00.000Z"
      message = %{id: "guest-1", authorId: "guest", content: "a", createdAt: time}
      reply = Map.merge(message, %{id: "guest-3", replyTo: "guest-2"})

      :ok =
        :dets.insert(LabStore, [
          {{origin, "general", "one"}, 1, message},
          {{origin, "general", "two"}, 2, nil, "legacy hash"},
          {{origin, "general", "three"}, 3, reply, "legacy hash"}
        ])

      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      [latest, first] = history(path <> "?limit=2")
      assert %{"referenced_message" => nil, "message_reference" => reference} = latest
      assert reference["intercord_id"] == "guest-2"
      assert String.to_integer(first["id"]) < String.to_integer(reference["message_id"])
      assert String.to_integer(reference["message_id"]) < String.to_integer(latest["id"])
      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert history(path <> "?limit=2") == [latest, first]
    end

    test "replies require a live target in the same channel and bind the nonce to it" do
      assert json_response(send_message(Map.put(@body, :replyTo, "sega-1")), 404)
      assert json_response(send_message(Map.put(@body, :replyTo, "missing")), 404)

      payload = Map.put(@body, :replyTo, "general-1")
      sent = json_response(send_message(payload), 200)
      assert sent["replyTo"] == "general-1"
      assert json_response(send_message(%{payload | replyTo: "general-2"}), 409)
      assert json_response(send_message(@body), 409)
      reply = %{payload | replyTo: sent["id"], nonce: "second"}
      assert json_response(send_message(reply, "/v1/channels/sega/messages"), 404)
      response = json_response(send_message(reply), 200)
      assert response["replyTo"] == sent["id"]
      assert List.last(history()) == response

      assert json_response(delete(client(), @path <> "/" <> sent["id"]), 200)
      assert json_response(send_message(reply), 200) == response
      assert json_response(send_message(%{reply | nonce: "third"}), 404)
      assert latest() == response["id"]
    end

    test "edits and tombstones survive restarts without resetting the original nonce", %{
      opts: opts
    } do
      initial = latest()
      body = Map.put(@body, :replyTo, initial)
      sent = json_response(send_message(body), 200)
      path = @path <> "/" <> sent["id"]
      edit = Jason.encode!(%{content: "new version"})
      edited = json_response(patch(client(), path, edit), 200)
      assert {:ok, _, 0} = DateTime.from_iso8601(edited["editedAt"])
      assert Map.delete(edited, "editedAt") == %{sent | "content" => "new version"}

      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert List.last(history()) == edited
      assert latest() == sent["id"]
      assert json_response(send_message(body), 200) == edited
      assert json_response(send_message(%{body | content: "new version"}), 409)
      assert json_response(delete(client(), path), 200) == %{"id" => sent["id"]}
      assert latest() == initial

      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert latest() == initial
      assert json_response(send_message(body), 410)
      assert json_response(send_message(%{body | content: "another version"}), 409)
      assert json_response(patch(client(), path, edit), 404)
      assert json_response(delete(client(), path), 404)
      refute Enum.any?(history(), &(&1["authorId"] == "guest"))
      refute json_response(send_message(%{body | nonce: "fresh"}), 200)["id"] == sent["id"]
    end

    test "only one concurrent send commits and a changed retry conflicts" do
      replies =
        1..12
        |> Task.async_stream(fn _ -> send_message(@body) |> json_response(200) end)
        |> Enum.uniq()

      assert [{:ok, result}] = replies
      assert result["authorId"] == "guest"
      assert result["content"] == @body.content
      assert {:ok, _, 0} = DateTime.from_iso8601(result["createdAt"])
      assert Enum.filter(history(), &(&1["authorId"] == "guest")) == [result]
      assert json_response(send_message(%{@body | content: "changed"}), 409)

      other = "/v1/channels/nintendo/messages"
      assert json_response(send_message(@body, other), 200)["id"] != result["id"]
    end

    @tag limit: 60
    test "restores ordered recent history and older nonces after a restart", %{opts: opts} do
      messages =
        for i <- 1..52 do
          send_message(%{@body | nonce: "n#{i}"}) |> json_response(200)
        end

      assert history() == Enum.drop(messages, 2)
      discord = discord_path()
      page = history(discord)
      assert Enum.map(page, & &1["intercord_id"]) == Enum.map(Enum.reverse(history()), & &1["id"])
      assert length(Enum.uniq_by(page, & &1["id"])) == 50
      assert page == Enum.sort_by(page, &String.to_integer(&1["id"]), :desc)
      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert history(discord) == page
      assert history() == Enum.drop(messages, 2)
      assert json_response(send_message(%{@body | nonce: "n1"}), 200) == hd(messages)
      retry = Map.merge(@body, %{nonce: "n1", enforce_nonce: true})
      old = json_response(send_message(retry, discord), 200)
      assert old["intercord_id"] == hd(messages)["id"]

      assert json_response(
               patch(client(), discord <> "/" <> old["id"], Jason.encode!(%{content: "old"})),
               200
             )["content"] == "old"

      assert json_response(send_message(%{@body | nonce: "n1", content: "changed"}), 409)
      last = List.last(messages)
      assert json_response(delete(client(), @path <> "/" <> last["id"]), 200)
      assert history() == Enum.slice(messages, 1, 50)
      assert latest() == Enum.at(messages, -2)["id"]
      refute json_response(send_message(@body), 200)["id"] in Enum.map(messages, & &1["id"])

      stop_supervised!(LabStore)
      start_supervised!({LabStore, Keyword.put(opts, :origin, "https://other.test")})
      refute Enum.any?(history(), &(&1["authorId"] == "guest"))
    end

    @tag limit: 1
    test "the shared send limit applies across channels but allows retries" do
      message = json_response(send_message(@body), 200)
      assert json_response(send_message(@body, "/v1/channels/nintendo/messages"), 429)
      path = @path <> "/" <> message["id"]
      assert json_response(patch(client(), path, Jason.encode!(%{content: "changed"})), 429)
      assert json_response(delete(client(), path), 429)
      assert json_response(send_message(@body), 200) == message
    end

    test "does not log the token or message body or enable cross-origin posts" do
      log =
        capture_log(fn ->
          sent = send_message(@body)
          assert json_response(sent, 200)
          assert get_resp_header(sent, "access-control-allow-origin") == []
        end)

      refute log =~ @token
      refute log =~ "New high score!"
    end
  end
end
