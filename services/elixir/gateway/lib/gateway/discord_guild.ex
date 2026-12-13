defmodule Intercord.Gateway.DiscordGuild do
  @moduledoc "Versioned guild projection and identities shared with Discord message history."

  @version 1

  def new(host, community, name) do
    scope = %{host: host, community: community, name: name}
    Map.put(scope, :id, wire_id(scope, :guild, community))
  end

  def metadata(guild), do: %{version: @version, id: guild.id}

  def identify(directory, guild) do
    %{
      directory
      | channels: identify(directory.channels, guild, :channel),
        members: identify(directory.members, guild, :member)
    }
  end

  defp identify(records, guild, kind) do
    Enum.map(records, &Map.put(&1, :discordId, wire_id(guild, kind, &1.id)))
  end

  defp wire_id(guild, :role, "everyone"), do: guild.id

  defp wire_id(guild, kind, local) do
    scope = {guild.host, guild.community, kind}
    <<id::60, _::bitstring>> = :crypto.hash(:sha256, :erlang.term_to_binary({scope, local}))
    Integer.to_string(id + 1)
  end

  def user(member) do
    %{
      id: member.discordId,
      username: member.id,
      global_name: member.name,
      discriminator: "0",
      avatar: nil
    }
  end

  def snapshot(guild, directory) do
    roles = Map.new(directory.roles, &{&1.id, wire_id(guild, :role, &1.id)})
    users = Map.new(directory.members, &{&1.id, &1.discordId})

    %{
      id: guild.id,
      name: guild.name,
      owner_id: Map.fetch!(users, directory.ownerId),
      intercord_id: guild.community,
      intercord_version: @version,
      roles: Enum.map(directory.roles, &role(&1, roles)),
      members: Enum.map(directory.members, &member(&1, roles)),
      channels: channels(directory.channels, guild, roles, users)
    }
  end

  defp role(role, roles) do
    %{
      id: Map.fetch!(roles, role.id),
      intercord_id: role.id,
      name: role.name,
      position: role.position,
      hoist: role.hoist,
      color:
        if(role.color, do: String.to_integer(String.trim_leading(role.color, "#"), 16), else: 0),
      intercord_color: role.color,
      permissions: role.permissions
    }
  end

  defp member(member, roles) do
    %{user: user(member), roles: Enum.map(member.roleIds, &Map.fetch!(roles, &1))}
  end

  defp channels(visible, guild, roles, users) do
    visible
    |> Enum.chunk_by(& &1.category)
    |> Enum.flat_map(fn [first | _] = group ->
      category = %{
        id: wire_id(guild, :category, first.category),
        guild_id: guild.id,
        type: 4,
        name: first.category,
        parent_id: nil,
        permission_overwrites: []
      }

      [category | Enum.map(group, &channel(&1, category, roles, users))]
    end)
    |> Enum.with_index(&Map.put(&1, :position, &2))
  end

  defp channel(channel, category, roles, users) do
    %{
      id: channel.discordId,
      guild_id: category.guild_id,
      type: if(channel.type == "announcement", do: 5, else: 0),
      name: channel.name,
      parent_id: category.id,
      permission_overwrites: Enum.map(channel.permissionOverwrites, &overwrite(&1, roles, users)),
      intercord_id: channel.id,
      topic: channel.topic,
      intercord_latest_message_id: channel.latestMessageId,
      intercord_public_permissions: channel.publicPermissions,
      intercord_guest_permissions: channel.guestPermissions
    }
  end

  defp overwrite(%{type: "role"} = entry, roles, _users),
    do: %{entry | type: 0, id: Map.fetch!(roles, entry.id)}

  defp overwrite(%{type: "member"} = entry, _roles, users),
    do: %{entry | type: 1, id: Map.fetch!(users, entry.id)}
end
