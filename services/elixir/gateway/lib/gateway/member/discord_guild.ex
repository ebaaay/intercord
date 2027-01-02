defmodule Intercord.Gateway.Member.DiscordGuild do
  @moduledoc "The signed-in Discord guild snapshot and its discovery capability."

  alias Intercord.Gateway.{CommunityIcon, MemberStore, UploadSlots}
  alias Intercord.Gateway.Member.{CommunityText, DiscordApi, Expressions, Fields, RoleIcons}
  import Intercord.Gateway.MemberGateway, only: [bearer: 1]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  @max_uint64 18_446_744_073_709_551_615
  @controls ~r/[\p{Cc}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u

  def capability(%{"discordApi" => %{"version" => 1, "guildId" => id} = value})
      when map_size(value) == 2,
      do: if(snowflake?(id), do: {:ok, value}, else: :error)

  def capability(%{"discordApi" => _}), do: :error
  def capability(_), do: {:ok, nil}

  # The upload may have 512 KiB, and what is kept is at most this wide.
  @banner {524_288, 512}

  @doc """
  Set or remove the banner with Discord's request. The name and description have
  their own route, so a request with any other field is refused and changes nothing.
  """
  def change(conn, config, guild) do
    with {:ok, change} <- Expressions.uploader(conn, guild, MemberStore.banner?()),
         {:ok, now} <- settings(change, guild),
         {:ok, fields} <- Expressions.large_body(conn),
         {:ok, wanted} <- wanted(fields),
         {:ok, command} <- picture(wanted, change, config) do
      case save(now, command, guild, change, config) do
        # Somebody else changed it. As in Discord, the last one wins.
        {:error, 409} -> with {:ok, now} <- settings(change, guild), do: save(now, command, guild, change, config)
        result -> result
      end
    end
  end

  # Only for whoever may change the settings.
  defp settings(change, guild) do
    command = %{op: "editable_settings", session: change.session, guild: guild}

    case MemberStore.request(command, change.deadline) do
      {:ok, %{"name" => name, "description" => description, "banner" => banner}}
      when is_nil(banner) or is_binary(banner) ->
        if CommunityText.showable?(name, CommunityText.max_name()) and
             (is_nil(description) or CommunityText.showable?(description, CommunityText.max_description())) and
             banner?(banner),
           do: {:ok, %{"name" => name, "description" => description, "banner" => banner}},
           else: {:error, 503}

      {:error, 403} -> {:error, :missing_permissions}
      {:error, 404} -> {:error, :unknown_guild}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp wanted(%{"banner" => banner} = fields) when map_size(fields) == 1 and (is_nil(banner) or is_binary(banner)),
    do: {:ok, banner}

  defp wanted(_), do: {:error, 400}

  defp picture(nil, _, _), do: {:ok, %{source: nil, image: nil}}

  defp picture(data, change, config) do
    with {:ok, picture} <- Expressions.picture(data, change, config, @banner) do
      {source, image} = Map.pop!(picture, :source)
      {:ok, %{source: source, image: image}}
    end
  end

  defp save(now, command, guild, change, config) do
    command = Map.merge(command, %{op: "banner_set", from: now["banner"]})

    case Expressions.change(command, change, config) do
      {:ok, %{"banner" => banner}} ->
        if banner?(banner) and is_nil(banner) == is_nil(command.image),
          do: {:ok, Map.merge(now, %{"id" => guild, "icon" => nil, "banner" => banner, "intercord_id" => config.community})},
          else: {:error, 503}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  @doc "Whether this can be the hash of a banner, or none."
  def banner?(hash), do: is_nil(hash) or CommunityIcon.hash?(hash)

  @doc "A command with the question for the banner, if the worker knows it."
  def asking(command, true), do: Map.put(command, :banner, true)
  def asking(command, _), do: command

  @doc "What has a banner without it, or nil if it is not in order. Without the question there is none."
  def without_banner(shown, true) do
    with {banner, %{} = rest} when banner != :none <- is_map(shown) && Map.pop(shown, "banner", :none),
         true <- banner?(banner),
         do: rest,
         else: (_ -> nil)
  end

  def without_banner(shown, _), do: shown

  def read(conn, config, guild) do
    with true <- snowflake?(guild) || {:error, 404},
         {:ok, session} <- bearer(conn),
         true <- conn.query_string == "" || {:error, 400},
         {:ok, %{"active" => true, "member" => member}} <-
           MemberStore.request(%{op: "auth", session: session}),
         true <- Intercord.Gateway.MemberProof.member?(member),
         :ok <- UploadSlots.snapshot(member),
         icons = RoleIcons.ask?(),
         banner = MemberStore.banner?(),
         {:ok, %{"guild" => %{"roles" => roles} = snapshot} = reply} <- fetch(session, guild, icons, banner),
         plain = %{snapshot | "roles" => RoleIcons.without(roles, "unicode_emoji", icons)},
         true <- map_size(reply) == 1 and valid?(without_banner(plain, banner), config.community, guild, member) do
      {:ok, snapshot}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp fetch(session, guild, icons, banner) do
    command = RoleIcons.asking(%{op: "discord_guild", session: session, guild: guild}, icons) |> asking(banner)

    case MemberStore.request(command) do
      {:error, 422} -> {:error, 404}
      {:error, 404} -> {:error, :unknown_guild}
      result -> result
    end
  after
    UploadSlots.snapshot_done()
  end

  @doc """
  As the check of a member's snapshot, for one that a bot gets. It lists only the bot,
  so nobody in it can be the owner.
  """
  def for_bot?(%{"members" => [%{"user" => %{"bot" => true} = user} = row], "owner_id" => owner} = snapshot, community, guild, bot) do
    members = [%{row | "user" => Map.delete(user, "bot")}]
    snowflake?(owner) and valid?(%{snapshot | "members" => members}, community, guild, bot, false)
  end

  def for_bot?(_, _, _, _), do: false

  defp valid?(snapshot, community, guild, caller, everybody \\ true)

  defp valid?(
         %{
           "id" => guild,
           "intercord_id" => community,
           "name" => name,
           "icon" => nil,
           "owner_id" => owner,
           "intercord_version" => 1,
           "intercord_snapshot" => digest,
           "intercord_overwrites" => mode,
           "roles" => roles,
           "members" => members,
           "channels" => channels
         } = snapshot,
         community,
         guild,
         caller,
         everybody
       )
       when map_size(snapshot) == 11 and mode in ["all", "own"] do
    with true <-
           CommunityText.showable?(name, CommunityText.max_name()) and
             is_binary(digest) and digest =~ ~r/\A[A-Za-z0-9_-]{16}\z/ and
             digest != "AAAAAAAAAAAAAAAA",
         true <- is_list(roles) and length(roles) in 1..250 and Enum.all?(roles, &role?/1),
         %{"id" => ^guild, "intercord_id" => "everyone", "position" => 0} <- List.last(roles),
         role_ids = MapSet.new(roles, & &1["id"]),
         true <-
           unique?(roles, "intercord_id") and MapSet.size(role_ids) == length(roles) and
             Fields.strictly_increasing?(Enum.reverse(Enum.map(roles, & &1["position"]))),
         true <-
           is_list(members) and length(members) in 1..5000 and
             Enum.all?(members, &member?(&1, role_ids, guild)),
         users = Enum.map(members, & &1["user"]),
         user_ids = MapSet.new(users, & &1["id"]),
         true <-
           unique?(users, "intercord_id") and (not everybody or MapSet.member?(user_ids, owner)) and
             Fields.strictly_increasing?(Enum.map(users, &String.to_integer(&1["id"]))),
         %{"user" => %{"id" => caller_id}, "roles" => held} <-
           Enum.find(members, &(&1["user"]["intercord_id"] == caller)) do
      targets = %{0 => role_ids, 1 => user_ids}

      own =
        if mode == "own",
          do: %{0 => MapSet.new([guild | held]), 1 => MapSet.new([caller_id])},
          else: targets

      channels?(channels, guild, own)
    else
      _ -> false
    end
  end

  defp valid?(_, _, _, _, _), do: false

  defp role?(
         %{
           "id" => id,
           "intercord_id" => local,
           "name" => name,
           "position" => position,
           "color" => color,
           "intercord_color" => raw,
           "hoist" => hoist,
           "permissions" => bits,
           "managed" => false,
           "mentionable" => false
         } = role
       )
       when map_size(role) == 10 do
    snowflake?(id) and Fields.valid_id?(local) and text?(name, 100) and is_integer(position) and
      position in 0..249 and is_boolean(hoist) and uint64?(bits) and color?(color, raw)
  end

  defp role?(_), do: false
  defp color?(0, nil), do: true

  defp color?(color, "#" <> rgb) when is_integer(color) and byte_size(rgb) == 6,
    do: rgb =~ ~r/\A[0-9a-fA-F]{6}\z/ and String.to_integer(rgb, 16) == color

  defp color?(_, _), do: false

  defp member?(%{"user" => user, "roles" => roles, "nick" => nil} = member, ids, guild)
       when map_size(member) == 3 and is_list(roles) do
    DiscordApi.person?(user) and Enum.uniq(roles) == roles and
      Enum.all?(roles, &(&1 != guild and MapSet.member?(ids, &1)))
  end

  defp member?(_, _, _), do: false

  defp channels?(channels, guild, targets)
       when is_list(channels) and length(channels) <= 200 do
    parents = MapSet.new(for %{"type" => 4, "id" => id} <- channels, do: id)

    valid =
      channels
      |> Enum.with_index()
      |> Enum.all?(fn {row, n} -> channel?(row, guild, n, parents, targets) end)

    valid and unique?(channels, "id") and unique?(channels, "intercord_id")
  end

  defp channels?(_, _, _), do: false

  defp channel?(
         %{
           "id" => id,
           "guild_id" => guild,
           "type" => type,
           "name" => name,
           "position" => n,
           "parent_id" => parent,
           "topic" => topic,
           "rate_limit_per_user" => slowmode,
           "last_message_id" => last,
           "permission_overwrites" => overwrites,
           "intercord_id" => local
         } = channel,
         guild,
         n,
         parents,
         targets
       )
       when map_size(channel) == 11 and type in [0, 2, 4, 5, 15] do
    snowflake?(id) and Fields.valid_id?(local) and text?(name, 100) and
      (is_nil(parent) or (type != 4 and MapSet.member?(parents, parent))) and
      (is_nil(topic) or (type != 4 and text?(topic, 1024))) and
      is_integer(slowmode) and slowmode in 0..21600 and (type not in [2, 4] or slowmode == 0) and
      (is_nil(last) or (type in [0, 5] and snowflake?(last))) and
      overwrites?(overwrites, targets)
  end

  defp channel?(_, _, _, _, _), do: false

  defp overwrites?(rows, targets) when is_list(rows) and length(rows) <= 1000 do
    Enum.all?(rows, fn
      %{"id" => id, "type" => type, "allow" => yes, "deny" => no} = row
      when map_size(row) == 4 and type in [0, 1] ->
        MapSet.member?(targets[type], id) and uint64?(yes) and
          uint64?(no)

      _ ->
        false
    end) and length(Enum.uniq_by(rows, &{&1["type"], &1["id"]})) == length(rows)
  end

  defp overwrites?(_, _), do: false
  defp unique?(rows, key), do: MapSet.size(MapSet.new(rows, & &1[key])) == length(rows)

  defp uint64?("0"), do: true

  defp uint64?(value) when is_binary(value) and byte_size(value) <= 20,
    do: value =~ ~r/\A[1-9][0-9]*\z/ and String.to_integer(value) <= @max_uint64

  defp uint64?(_), do: false

  defp text?(value, max),
    do:
      is_binary(value) and
        length(String.codepoints(String.trim(value))) in 1..max and
        not Regex.match?(@controls, value)
end
