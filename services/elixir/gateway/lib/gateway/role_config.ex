defmodule Intercord.Gateway.RoleConfig do
  @moduledoc "Validates the operator's role overrides once, before the endpoint starts."

  alias Intercord.Gateway.Roles

  @owner "mina"
  @file_limit 256 * 1024
  @defaults [
    {"everyone", "@everyone", 0, nil, "66560"},
    {"guest", "Guest", 1, "#C0C5CE", "2048"},
    {"member", "Member", 2, "#9DA9FF", "2048"},
    {"moderator", "Moderator", 3, "#47C9A2", "10240"},
    {"owner", "Owner", 4, "#F6B15E", "8"}
  ]

  def read!(path) do
    data = File.open!(path, [:read, :binary], &IO.binread(&1, @file_limit + 1))
    check!(is_binary(data) and byte_size(data) <= @file_limit, "empty or oversized file")
    data |> Jason.decode!(objects: :ordered_objects) |> unpack!()
  end

  # Reject duplicate assignment/channel keys instead of silently dropping an override.
  defp unpack!(%Jason.OrderedObject{values: pairs}) do
    unique!(pairs, &elem(&1, 0), "duplicate object key")
    Map.new(pairs, fn {key, value} -> {key, unpack!(value)} end)
  end

  defp unpack!(list) when is_list(list), do: Enum.map(list, &unpack!/1)
  defp unpack!(value), do: value

  def build!(config, roster, channels) do
    keys!(config, ~w(roles assignments permissionOverwrites))
    roles = roles!(Map.get(config, "roles", []))
    assignments = Map.get(config, "assignments", %{})
    overrides = Map.get(config, "permissionOverwrites", %{})
    keys!(assignments, Enum.map(roster, &elem(&1, 0)))
    keys!(overrides, Enum.map(channels, &elem(&1, 0)))

    members =
      for {id, name, defaults} <- roster do
        member!(id, name, Map.get(assignments, id, defaults), roles)
      end

    index = Map.new(members, &{&1.id, &1})
    guest = Map.fetch!(index, "guest")
    base = Roles.permissions(roles, guest, @owner, [])
    check!(Roles.guest_safe?(base), "privileged guest assignment")

    directory = %{
      ownerId: @owner,
      roles: Enum.sort_by(Map.values(roles), & &1.position, :desc),
      members: members,
      channels: Enum.map(channels, &channel!(&1, overrides, roles, index))
    }

    # Reserve space under the client's 256 KiB limit for latestMessageId.
    check!(byte_size(Jason.encode!(directory)) <= 252 * 1024, "directory too large")
    directory
  end

  defp roles!(entries) do
    check!(is_list(entries) and length(entries) <= 250, "invalid roles")
    custom = Enum.map(entries, &role!/1)
    unique!(custom, & &1.id, "duplicate role id")

    defaults =
      Map.new(@defaults, fn {id, name, position, color, permissions} ->
        {id,
         %{
           id: id,
           name: name,
           position: position,
           color: color,
           hoist: position > 0,
           permissions: permissions
         }}
      end)

    roles = Map.merge(defaults, Map.new(custom, &{&1.id, &1}))
    unique!(Map.values(roles), & &1.position, "duplicate role position")
    roles
  end

  defp role!(role) do
    keys!(role, ~w(id name position color hoist permissions))
    id = role["id"]
    name = role["name"]
    position = role["position"]
    color = role["color"]
    check!(is_binary(id) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, id), "invalid role id")
    check!(is_integer(position) and position in 0..249, "invalid role position")
    check!(id == "everyone" == (position == 0), "everyone must occupy position zero")
    check!(is_boolean(role["hoist"]), "invalid hoist")
    check!(Map.has_key?(role, "color"), "missing role color")

    check!(
      is_nil(color) or (is_binary(color) and color =~ ~r/\A#[0-9a-fA-F]{6}\z/),
      "invalid color"
    )

    check!(
      is_binary(name) and String.trim(name) != "" and length(String.to_charlist(name)) <= 100 and
        not Regex.match?(
          ~r/[\p{Cc}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u,
          name
        ),
      "invalid role name"
    )

    %{
      id: id,
      position: position,
      name: String.trim(name),
      color: color,
      hoist: role["hoist"],
      permissions: bits!(role["permissions"])
    }
  end

  defp member!(id, name, ids, roles) do
    check!(is_list(ids) and length(ids) < map_size(roles), "invalid assignments")
    unique!(ids, & &1, "duplicate assignment")
    check!(id == @owner or "owner" not in ids, "owner role is reserved for Mina")
    check!(Enum.all?(ids, &(&1 != "everyone" and Map.has_key?(roles, &1))), "invalid role")
    assigned = ids |> Enum.map(&Map.fetch!(roles, &1)) |> Enum.sort_by(& &1.position, :desc)
    group = Enum.find(assigned, & &1.hoist)

    %{
      id: id,
      name: name,
      roleIds: Enum.map(assigned, & &1.id),
      role: if(group, do: group.name, else: "Members"),
      color: Enum.find_value(assigned, "#C0C5CE", & &1.color)
    }
  end

  defp channel!({id, category, topic}, overrides, roles, members) do
    defaults =
      if id == "announcements" do
        [%{"type" => "role", "id" => "everyone", "allow" => "0", "deny" => "2048"}]
      else
        []
      end

    entries = Map.get(overrides, id, defaults)
    check!(is_list(entries) and length(entries) <= 1000, "invalid overwrites")
    overwrites = Enum.map(entries, &overwrite!(&1, roles, members))
    unique!(overwrites, &{&1.type, &1.id}, "duplicate overwrite")
    guest = Roles.permissions(roles, members["guest"], @owner, overwrites)
    check!(Roles.guest_safe?(guest), "privileged guest overwrite")

    %{
      id: id,
      name: id,
      category: category,
      topic: topic,
      type: if(id == "announcements", do: "announcement", else: "text"),
      permissionOverwrites: overwrites,
      publicPermissions: Roles.permissions(roles, nil, @owner, overwrites),
      guestPermissions: guest
    }
  end

  defp overwrite!(entry, roles, members) do
    keys!(entry, ~w(type id allow deny))
    type = entry["type"]
    id = entry["id"]
    check!(type in ["role", "member"], "invalid overwrite type")
    targets = if type == "role", do: roles, else: members
    check!(Map.has_key?(targets, id), "unknown overwrite target")
    allow = bits!(entry["allow"])
    deny = bits!(entry["deny"])
    check!(!Roles.allowed?(allow, :admin), "cannot grant administrator in a channel")

    check!(
      Bitwise.band(String.to_integer(allow), String.to_integer(deny)) == 0,
      "conflicting bits"
    )

    %{id: id, type: type, allow: allow, deny: deny}
  end

  defp bits!(bits) do
    check!(
      is_binary(bits) and bits =~ ~r/\A(0|[1-9][0-9]{0,19})\z/ and
        String.to_integer(bits) <= 18_446_744_073_709_551_615,
      "invalid permissions"
    )

    bits
  end

  defp keys!(map, valid) do
    check!(is_map(map) and Map.keys(map) -- valid == [], "invalid object or unknown key")
  end

  defp unique!(list, key, message) do
    check!(length(Enum.uniq_by(list, key)) == length(list), message)
  end

  defp check!(true, _), do: :ok
  defp check!(false, message), do: raise(ArgumentError, "Retro role config: " <> message)
end
