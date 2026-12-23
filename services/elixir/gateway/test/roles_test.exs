defmodule Intercord.Gateway.RolesTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{Retro, RoleConfig, Roles}

  @tag_role %{
    "id" => "collector",
    "name" => "Collector",
    "position" => 5,
    "color" => "#123ABC",
    "hoist" => false,
    "permissions" => "0"
  }
  @deny %{"type" => "member", "id" => "guest", "allow" => "0", "deny" => "2048"}

  @moduletag :tmp_dir
  setup %{tmp_dir: tmp}, do: %{path: Path.join(tmp, "roles.json")}

  defp load!(path, config) do
    File.write!(path, Jason.encode!(config))
    Retro.load!(path)
  end

  test "role position controls hoist and color independently", %{path: path} do
    directory =
      load!(path, %{
        roles: [@tag_role],
        assignments: %{kit: ["member", "collector", "moderator"], pax: []}
      })

    assert directory.ownerId == "mina"
    assert Enum.map(directory.roles, & &1.position) == [5, 4, 3, 2, 1, 0]
    kit = Enum.find(directory.members, &(&1.id == "kit"))
    assert kit.roleIds == ["collector", "moderator", "member"]
    assert kit.role == "Moderator"
    assert kit.color == "#123ABC"
    assert %{role: "Members", color: "#C0C5CE"} = Enum.find(directory.members, &(&1.id == "pax"))
  end

  test "operator role labels and assignments do not select the community owner" do
    roster = [{"kit", "Kit", []}, {"mina", "Mina", ["owner"]}, {"guest", "Guest", ["guest"]}]

    config = %{
      "roles" => [%{@tag_role | "name" => "Owner", "hoist" => true}],
      "assignments" => %{"mina" => [], "kit" => ["collector"]}
    }

    directory = RoleConfig.build!(config, roster, [])
    roles = Map.new(directory.roles, &{&1.id, &1})
    members = Map.new(directory.members, &{&1.id, &1})
    assert directory.ownerId == "mina"
    assert members["mina"].roleIds == []
    assert %{role: "Owner", roleIds: ["collector"]} = members["kit"]

    bits = Roles.permissions(roles, members["kit"], directory.ownerId, [])
    assert Roles.allowed?(bits, :history)
    refute Roles.allowed?(bits, :admin)

    assert_raise ArgumentError, fn ->
      RoleConfig.build!(Map.put(config, "ownerId", "kit"), roster, [])
    end
  end

  test "owner and administrator bypass channel restrictions, independently of hierarchy" do
    roles = Map.new(Retro.load!(nil).roles, &{&1.id, &1})
    deny = [%{type: "role", id: "everyone", allow: "0", deny: "68608"}]

    for member <- [%{id: "mina", roleIds: []}, %{id: "test", roleIds: ["owner"]}] do
      assert Roles.permissions(roles, member, "mina", deny) == "18446744073709551615"
    end

    assert Roles.permissions(roles, nil, "mina", deny) == "0"
  end

  test "a custom administrator role bypasses a send denial without changing the owner" do
    roster = [{"mina", "Mina", []}, {"kit", "Kit", []}, {"guest", "Guest", ["guest"]}]
    deny = %{@deny | "type" => "role", "id" => "everyone"}

    for {mask, admin?} <- [{"0", false}, {"8", true}] do
      config = %{
        "roles" => [%{@tag_role | "permissions" => mask}],
        "assignments" => %{"kit" => ["member", "collector"]},
        "permissionOverwrites" => %{"general" => [deny]}
      }

      directory = RoleConfig.build!(config, roster, [{"general", "Games", ""}])
      roles = Map.new(directory.roles, &{&1.id, &1})
      members = Map.new(directory.members, &{&1.id, &1})
      [channel] = directory.channels
      assert directory.ownerId == "mina"
      assert members["mina"].roleIds == []
      assert members["kit"].roleIds == ["collector", "member"]

      for {id, can_send?} <- [{"mina", true}, {"kit", admin?}, {"guest", false}] do
        member = Map.fetch!(members, id)
        base = Roles.permissions(roles, member, directory.ownerId, [])
        assert Roles.allowed?(base, :send)

        bits = Roles.permissions(roles, member, directory.ownerId, channel.permissionOverwrites)
        assert Roles.allowed?(bits, :history)
        assert Roles.allowed?(bits, :send) == can_send?
      end
    end
  end

  test "everyone, aggregate role, then member overwrites apply in order", %{path: path} do
    entries = [
      %{@deny | "type" => "role", "id" => "everyone"},
      %{@deny | "type" => "role", "id" => "guest", "allow" => "2048", "deny" => "0"},
      %{@deny | "type" => "role", "id" => "member"}
    ]

    for {overwrites, result} <- [
          {entries, "68608"},
          {Enum.reverse(entries), "68608"},
          {[@deny | entries], "66560"}
        ] do
      directory =
        load!(path, %{
          assignments: %{guest: ["guest", "member"]},
          permissionOverwrites: %{general: overwrites}
        })

      channel = Enum.find(directory.channels, &(&1.id == "general"))
      assert channel.publicPermissions == "66560"
      assert channel.guestPermissions == result
    end
  end

  test "privileged guest grants and owner impersonation fail closed", %{path: path} do
    for config <- [
          %{assignments: %{kit: ["owner"]}},
          %{assignments: %{guest: ["moderator"]}},
          %{roles: [%{@tag_role | "permissions" => "8"}], assignments: %{guest: ["collector"]}},
          %{roles: [%{@tag_role | "id" => "everyone", "position" => 0, "permissions" => "8"}]}
        ] do
      assert_raise ArgumentError, fn -> load!(path, config) end
    end

    for bit <- ["8", "8192", "268435456"] do
      grant = %{@deny | "allow" => bit, "deny" => "0"}

      assert_raise ArgumentError, fn ->
        load!(path, %{permissionOverwrites: %{general: [grant]}})
      end
    end

    for bit <- ["16", "32", "64", "128", "256", "512", "4096", "16384", "32768", "131072", "262144", "524288", "1048576", "2097152", "4194304", "8388608", "16777216", "33554432", "67108864", "134217728", "268435456", "536870912", "1073741824"] do
      refute Roles.guest_safe?(bit)
    end
    assert Roles.guest_safe?("3072")
  end

  test "rejects unknown or ambiguous configuration and unbounded input", %{path: path} do
    for config <- [
          %{unknown: []},
          %{roles: [@tag_role, @tag_role]},
          %{roles: [%{@tag_role | "position" => 3}]},
          %{roles: [%{@tag_role | "position" => 250}]},
          %{roles: [%{@tag_role | "name" => "Test\u202E"}]},
          %{roles: [%{@tag_role | "color" => "#bad"}]},
          %{roles: [%{@tag_role | "permissions" => "18446744073709551616"}]},
          %{roles: [%{@tag_role | "permissions" => "01"}]},
          %{assignments: %{kit: ["missing"]}},
          %{assignments: %{missing: []}},
          %{assignments: %{kit: ["everyone"]}},
          %{assignments: %{kit: ["guest", "guest"]}},
          %{permissionOverwrites: %{missing: []}},
          %{permissionOverwrites: %{general: [@deny, @deny]}},
          %{permissionOverwrites: %{general: [%{@deny | "id" => "missing"}]}},
          %{permissionOverwrites: %{general: [%{@deny | "allow" => "2048"}]}}
        ] do
      assert_raise ArgumentError, fn -> load!(path, config) end
    end

    File.write!(path, ~s({"assignments":{"guest":[],"guest":["guest"]}}))
    assert_raise ArgumentError, fn -> Retro.load!(path) end
    File.write!(path, String.duplicate(" ", 256 * 1024) <> "{}")
    assert_raise ArgumentError, fn -> Retro.load!(path) end
  end
end
