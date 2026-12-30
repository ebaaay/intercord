defmodule Intercord.Gateway.Member.DiscordGuildTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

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

  defp ask(member, token \\ random()) do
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
end
