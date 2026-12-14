defmodule Intercord.Gateway.GuildOwnerTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{DiscordGuild, Roles}

  test "the snapshot and owner override follow each community's supplied owner" do
    retro = DiscordGuild.new("games.example", "retro", "Retro")
    arcade = DiscordGuild.new("games.example", "arcade", "Arcade")
    original = check_owner(retro, "mina")
    neighbor = check_owner(arcade, "mina")
    refute original.owner_id == neighbor.owner_id

    changed = check_owner(retro, "kit")
    refute changed.owner_id == original.owner_id
    assert changed == %{original | owner_id: changed.owner_id}
    assert check_owner(arcade, "mina") == neighbor
  end

  defp check_owner(guild, owner) do
    # No administrator role can mask the owner override.
    everyone = %{
      id: "everyone",
      name: "@everyone",
      position: 0,
      hoist: false,
      color: nil,
      permissions: "68608"
    }

    members = [%{id: "mina", name: "Mina", roleIds: []}, %{id: "kit", name: "Kit", roleIds: []}]
    directory = %{members: members, channels: [], roles: [everyone], ownerId: owner}
    identified = DiscordGuild.identify(directory, guild)
    snapshot = DiscordGuild.snapshot(guild, identified)
    users = Map.new(snapshot.members, &{&1.user.username, &1.user.id})
    assert snapshot.owner_id == Map.fetch!(users, owner)

    roles = %{"everyone" => everyone}
    deny = [%{type: "role", id: "everyone", allow: "0", deny: "2048"}]

    for member <- identified.members do
      bits = Roles.permissions(roles, member, identified.ownerId, deny)
      assert Roles.allowed?(bits, :history)
      assert Roles.allowed?(bits, :send) == (member.id == owner)
    end

    snapshot
  end
end
