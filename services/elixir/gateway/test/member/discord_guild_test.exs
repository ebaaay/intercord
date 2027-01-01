defmodule Intercord.Gateway.Member.DiscordGuildTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  alias Intercord.Gateway.UploadSlots

  @guild "/api/v10/guilds/123"
  @unavailable %{"message" => "Service Unavailable", "code" => 0}
  @reply_limit 5 * 1024 * 1024

  defp fixture(member) do
    user = %{
      "id" => "8",
      "username" => "arcade.user",
      "global_name" => "Arcade",
      "avatar" => nil,
      "discriminator" => "0",
      "intercord_id" => member
    }

    everyone = %{
      "id" => "123",
      "name" => "@everyone",
      "position" => 0,
      "hoist" => false,
      "color" => 0,
      "permissions" => "66560",
      "managed" => false,
      "mentionable" => false,
      "intercord_id" => "everyone",
      "intercord_color" => nil
    }

    general = %{
      "id" => "9",
      "guild_id" => "123",
      "type" => 0,
      "name" => "general",
      "position" => 1,
      "parent_id" => "7",
      "topic" => nil,
      "rate_limit_per_user" => 0,
      "last_message_id" => "6",
      "permission_overwrites" => [%{"id" => "8", "type" => 1, "allow" => "1024", "deny" => "0"}],
      "intercord_id" => "general"
    }

    category = %{
      general
      | "type" => 4,
        "id" => "7",
        "intercord_id" => "category",
        "position" => 0,
        "parent_id" => nil,
        "last_message_id" => nil,
        "permission_overwrites" => []
    }

    %{
      "id" => "123",
      "name" => "Arcade",
      "icon" => nil,
      "owner_id" => "8",
      "intercord_id" => id(),
      "intercord_version" => 1,
      "intercord_snapshot" => "afgC82MdEfGh1234",
      "intercord_overwrites" => "own",
      "members" => [%{"user" => user, "roles" => [], "nick" => nil}],
      "roles" => [everyone],
      "channels" => [category, general]
    }
  end

  # Two members who hold a role, and a voice channel. Both kinds of overwrites are
  # there for others than the first member.
  defp wide(member) do
    snap = fixture(member)
    [%{"user" => user} = first] = snap["members"]
    [everyone] = snap["roles"]
    [category, general] = snap["channels"]
    role = %{everyone | "id" => "20", "name" => "Helper", "intercord_id" => "helper", "position" => 1}
    top = %{role | "id" => "21", "intercord_id" => "top", "position" => 2}
    other = %{user | "id" => "10", "intercord_id" => "m_" <> random()}
    voice = %{general | "id" => "11", "intercord_id" => "voice", "type" => 2, "position" => 2}
    voice = %{voice | "last_message_id" => nil, "permission_overwrites" => []}
    rows = for {id, type} <- [{"123", 0}, {"20", 0}, {"8", 1}], do: overwrite(id, type)

    %{
      snap
      | "roles" => [top, role, everyone],
        "members" => [%{first | "roles" => ["20"]}, %{first | "user" => other, "roles" => ["21"]}],
        "channels" => [category, %{general | "permission_overwrites" => rows}, voice]
    }
  end

  defp overwrite(id, type), do: %{"id" => id, "type" => type, "allow" => "1024", "deny" => "0"}

  # As if the pause after the last snapshot were over.
  defp rested do
    now = System.monotonic_time(:millisecond)
    :sys.replace_state(UploadSlots, &%{&1 | rested_at: now, line: now})
  end

  defp ask(member, token \\ random()) do
    rested()
    task = Task.async(fn -> get(auth(token), @guild) end)
    answer(%{"op" => "auth", "session" => sha(token)}, active(member))
    {task, sha(token)}
  end

  defp respond_guild({task, digest}, reply) do
    assert_receive {:"$gen_call", from, {_, bytes, @reply_limit}}, 5000

    assert Jason.decode!(bytes) == %{
             "op" => "discord_guild",
             "session" => digest,
             "guild" => "123"
           }

    respond(from, reply)
    Task.await(task)
  end

  test "a snapshot needs a bearer and takes no query" do
    assert get(request(), @guild) |> json_response(401) == %{
             "message" => "401: Unauthorized",
             "code" => 0
           }

    assert get(auth(random()), @guild <> "?limit=1") |> json_response(400) == %{
             "message" => "Invalid Form Body",
             "code" => 50035
           }

    refute_received {:"$gen_call", _, _}
  end

  test "returns the validated snapshot and throttles a member across bearers" do
    member = "m_" <> random()
    snap = fixture(member)
    assert member |> ask() |> respond_guild(%{guild: snap}) |> json_response(200) == snap
    {task, _} = ask(member)
    refute_receive {:"$gen_call", _, {_, _, @reply_limit}}, 100
    limited = Task.await(task)

    assert %{"retry_after" => wait, "global" => false, "message" => "You are being rate limited."} =
             json_response(limited, 429)

    assert wait > 0 and wait <= 2
    assert get_resp_header(limited, "retry-after") != []
    refute_received {:"$gen_call", _, _}
    another = "m_" <> random()
    full = %{fixture(another) | "intercord_overwrites" => "all"}
    assert another |> ask() |> respond_guild(%{guild: full}) |> json_response(200) == full
  end

  test "the guild has a banner if the worker has one" do
    key = {Intercord.Gateway.MemberStore, :banner}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    member = "m_" <> random()

    for {banner, status} <- [{%{"banner" => nil}, 200}, {%{"banner" => String.duplicate("a", 32)}, 200}, {%{}, 503}, {%{"banner" => "x"}, 503}] do
      snap = Map.merge(fixture(member), banner)
      :sys.replace_state(UploadSlots, &%{&1 | snapshots: %{}})
      {task, digest} = ask(member)
      answer(%{"op" => "discord_guild", "session" => digest, "guild" => "123", "banner" => true}, %{guild: snap})
      body = json_response(Task.await(task), status)
      if status == 200, do: assert(body == snap)
      :sys.get_state(UploadSlots)
    end
  end

  test "roles have Discord's icon fields if the worker has them" do
    key = {Intercord.Gateway.MemberStore, :expressions}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    member = "m_" <> random()
    [role] = fixture(member)["roles"]

    for {icons, status} <- [
          {%{"icon" => String.duplicate("a", 32), "unicode_emoji" => nil}, 200},
          {%{"icon" => nil, "unicode_emoji" => "🛡️"}, 200},
          {%{}, 503},
          {%{"icon" => "x", "unicode_emoji" => nil}, 503},
          {%{"icon" => nil, "emoji" => nil}, 503}
        ] do
      snap = %{fixture(member) | "roles" => [Map.merge(role, icons)]}
      rested()
      :sys.replace_state(UploadSlots, &%{&1 | snapshots: %{}})
      token = random()
      task = Task.async(fn -> get(auth(token), @guild) end)
      answer(%{"op" => "auth", "session" => sha(token)}, active(member))
      answer(%{"op" => "discord_guild", "session" => sha(token), "guild" => "123", "roleIcons" => true}, %{guild: snap})
      body = json_response(Task.await(task), status)
      if status == 200, do: assert(body == snap)
      :sys.get_state(UploadSlots)
    end
  end

  test "maps a foreign guild, old worker and unavailable worker to Discord errors" do
    for {error, status, message, code} <- [
          {"not_found", 404, "Unknown Guild", 10004},
          {"invalid", 404, "404: Not Found", 0},
          {"unavailable", 503, "Service Unavailable", 0}
        ] do
      response = ("m_" <> random()) |> ask() |> respond_guild(%{ok: false, error: error})
      assert json_response(response, status) == %{"message" => message, "code" => code}
    end
  end

  test "rejects malformed snapshots, including disconnected or wrongly typed references" do
    for {path, wrong} <- [
          {["intercord_overwrites"], "some"},
          {["owner_id"], "99"},
          {["intercord_snapshot"], "wrong"},
          {["members", Access.at(0), "roles"], ["99"]},
          {["members", Access.at(0), "nick"], "new field"},
          {["channels", Access.at(1), "parent_id"], "99"},
          {["channels", Access.at(1), "guild_id"], "99"},
          {["channels", Access.at(1), "position"], 5},
          {["channels", Access.at(1), "permission_overwrites", Access.at(0), "type"], 0},
          {["roles", Access.at(0), "permissions"], "18446744073709551616"}
        ] do
      member = "m_" <> random()
      bad = put_in(fixture(member), path, wrong)
      assert member |> ask() |> respond_guild(%{guild: bad}) |> json_response(503) == @unavailable
    end
  end

  test "all references in a full and in a reduced snapshot resolve" do
    for mode <- ["own", "all"] do
      member = "m_" <> random()
      snap = %{wide(member) | "intercord_overwrites" => mode}
      assert member |> ask() |> respond_guild(%{guild: snap}) |> json_response(200) == snap
    end
  end

  test "refuses a snapshot that breaks one rule" do
    channel = &["channels", Access.at(&1)]
    rows = channel.(1) ++ ["permission_overwrites"]
    one = fn row -> &put_in(&1, rows, [row]) end
    all = fn row -> &(&1 |> Map.put("intercord_overwrites", "all") |> put_in(rows, [row])) end

    # Nothing else is wrong when the caller's row is gone.
    stranger = fn snap ->
      snap |> put_in(rows, []) |> Map.put("owner_id", "10") |> update_in(["members"], &tl/1)
    end

    for {rule, break} <- [
          {"a reduced one has overwrites of the caller only: role", one.(overwrite("21", 0))},
          {"a reduced one has overwrites of the caller only: member", one.(overwrite("10", 1))},
          {"an overwrite names a role that is there", all.(overwrite("99", 0))},
          {"an overwrite names a member who is there", all.(overwrite("99", 1))},
          {"it is of this community", &Map.put(&1, "intercord_id", "another")},
          {"the caller is in it", stranger},
          {"no unknown field", &Map.put(&1, "extra", true)},
          {"no unknown channel field", &put_in(&1, channel.(1) ++ ["extra"], true)},
          {"voice has no last message", &put_in(&1, channel.(2) ++ ["last_message_id"], "6")},
          {"members are in the order of their IDs", &update_in(&1["members"], fn rows -> Enum.reverse(rows) end)},
          {"roles are in the order of their positions",
           &update_in(&1["roles"], fn [top, role, everyone] -> [role, top, everyone] end)}
        ] do
      member = "m_" <> random()
      bad = member |> wide() |> break.()
      assert member |> ask() |> respond_guild(%{guild: bad}) |> json_response(503) == @unavailable, rule
    end
  end

  test "without the process that counts no snapshot is read" do
    stop_supervised!(UploadSlots)
    task = Task.async(fn -> get(auth(random()), @guild) end)
    {from, %{"op" => "auth"}} = command()
    respond(from, active("m_" <> random()))
    assert task |> Task.await() |> json_response(503) == @unavailable
    refute_received {:"$gen_call", _, _}
  end

  test "all members together get one snapshot at a time, with a pause after it" do
    {first, token, test} = {"m_" <> random(), random(), self()}
    # This connection stays open, so only the worker's answer ends its turn.
    start_supervised!({Task, fn -> send(test, {:read, get(auth(token), @guild)}) && Process.sleep(:infinity) end})
    answer(%{"op" => "auth", "session" => sha(token)}, active(first))
    assert_receive {:"$gen_call", from, {_, _, @reply_limit}}, 5000

    # The worker is still reading. The others get different times, not its attention.
    waits =
      for _ <- 1..3 do
        task = Task.async(fn -> get(auth(random()), @guild) end)
        {auth, %{"op" => "auth"}} = command()
        respond(auth, active("m_" <> random()))
        limited = Task.await(task)

        assert %{"retry_after" => wait, "global" => false, "message" => "You are being rate limited."} =
                 body = json_response(limited, 429)

        assert map_size(body) == 3
        assert get_resp_header(limited, "retry-after") == [wait |> ceil() |> to_string()]
        wait
      end

    # The waits themselves shrink with the time that the requests took.
    assert Enum.all?(waits, &(&1 > 0))
    turns = for {_, {:turn, at, place}} <- :sys.get_state(UploadSlots).snapshots, do: {place, at}
    assert [{_, one}, {_, two}, {_, three}] = Enum.sort(turns)
    assert one < two and two < three
    refute_received {:"$gen_call", _, _}

    %{reading: {_, _, began}} = :sys.get_state(UploadSlots)
    least = System.monotonic_time(:millisecond) - began
    respond(from, %{guild: fixture(first)})
    assert_receive {:read, conn}, 5000
    assert json_response(conn, 200)
    %{reading: nil, rested_at: rested} = :sys.get_state(UploadSlots)
    assert rested - began >= 4 * least
  end

  test "an error of the worker ends the turn too, and only the reader can end it" do
    {token, test} = {random(), self()}
    start_supervised!({Task, fn -> send(test, {:read, get(auth(token), @guild)}) && Process.sleep(:infinity) end})
    answer(%{"op" => "auth", "session" => sha(token)}, active("m_" <> random()))
    assert_receive {:"$gen_call", from, _}, 5000
    UploadSlots.snapshot_done()
    assert %{reading: {_, _, _}} = :sys.get_state(UploadSlots)
    respond(from, %{ok: false, error: "denied"})
    assert_receive {:read, _}, 5000
    assert %{reading: nil} = :sys.get_state(UploadSlots)
    assert Process.info(Process.whereis(UploadSlots), :monitors) == {:monitors, []}
  end
end
