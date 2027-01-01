defmodule Intercord.Gateway.Member.RoleIcons do
  @moduledoc """
  The icons of roles: a picture, named by its hash, or one Unicode emoji.
  `PATCH /api/v10/guilds/{guild}/roles/{role}` changes them as in Discord.

  Everybody sees them with the roles. A worker from before them sends none, so the
  gateway asks for them only if the worker has said that it can.
  """

  alias Intercord.Gateway.{CommunityIcon, MemberStore}
  alias Intercord.Gateway.Member.{Expressions, RoleChanges}
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  @doc "Whether to ask the worker for icons."
  def ask?, do: MemberStore.expressions?() == true

  @doc "A command that lists roles, with the question for their icons."
  def asking(command, true), do: Map.put(command, :roleIcons, true)
  def asking(command, false), do: command

  @doc """
  The roles without their icons, for the checks that are older than icons, or nil
  if an icon is not in order. `emoji` is the name that the command has for it.
  """
  def without(roles, _, false), do: roles

  def without(roles, emoji, true) when is_list(roles) do
    if Enum.all?(roles, &sound?(&1, emoji)), do: Enum.map(roles, &Map.drop(&1, ["icon", emoji]))
  end

  def without(_, _, _), do: nil

  @doc "As in `c:Intercord.Gateway.MemberGateway.changes/0`."
  def changes, do: [{"PATCH", {:discord, "guilds/:id/roles/:id"}, :keeps_voice}]

  @doc "Change the icon of one role. The other fields of a role have their own routes."
  def change(conn, config, guild, id) do
    with {:ok, change} <- Expressions.uploader(conn, guild),
         {:ok, role} <- role(change, guild, id),
         true <- (role["editable"] and id != guild) || {:error, :missing_permissions},
         {:ok, fields} <- Expressions.body(conn),
         {:ok, wanted} <- wanted(fields),
         {:ok, icon} <- icon(wanted, change, config) do
      case save(role, icon, change, config) do
        # Somebody else changed it. As in Discord, the last one wins.
        {:error, 409} -> with {:ok, role} <- role(change, guild, id), do: save(role, icon, change, config)
        result -> result
      end
    end
  end

  # The worker lists the roles for whoever may manage some, and says which ones.
  defp role(change, guild, id) do
    case MemberStore.request(%{op: "role_settings", session: change.session, guild: guild}, change.deadline) do
      {:ok, %{"roles" => roles} = reply} ->
        with [_ | _] = plain <- without(roles, "emoji", true),
             true <- Enum.all?(plain, &snowflake?(&1["discordId"])),
             true <- RoleChanges.settings?(%{reply | "roles" => Enum.map(plain, &Map.delete(&1, "discordId"))}) do
          if role = Enum.find(roles, &(&1["discordId"] == id)), do: {:ok, role}, else: {:error, :unknown_role}
        else
          _ -> {:error, 503}
        end

      {:error, 403} ->
        {:error, :missing_permissions}

      {:error, 404} ->
        {:error, :unknown_guild}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  # A field that is not there keeps what it stands for. A picture replaces an
  # emoji and the other way round, so only one of them can be wanted.
  defp wanted(fields) when map_size(fields) > 0 do
    icon = Map.get(fields, "icon", :keep)
    emoji = Map.get(fields, "unicode_emoji", :keep)

    cond do
      Map.keys(fields) -- ["icon", "unicode_emoji"] != [] -> {:error, 400}
      is_binary(icon) and emoji in [nil, :keep] -> {:ok, {:picture, icon}}
      is_binary(emoji) and icon in [nil, :keep] and emoji?(emoji) -> {:ok, {:emoji, emoji}}
      icon in [nil, :keep] and emoji in [nil, :keep] -> {:ok, {:remove, for({key, nil} <- fields, do: key)}}
      true -> {:error, 400}
    end
  end

  defp wanted(_), do: {:error, 400}

  defp icon({:picture, data}, change, config) do
    with {:ok, picture} <- Expressions.picture(data, change, config) do
      {image, source} = {Map.take(picture, [:type, :data]), picture.source}
      {:ok, %{source: source, image: image, emoji: nil}}
    end
  end

  defp icon({:emoji, emoji}, _, _), do: {:ok, %{source: nil, image: nil, emoji: emoji}}
  defp icon({:remove, _} = remove, _, _), do: {:ok, remove}

  defp save(role, {:remove, kinds}, change, config) do
    there = Enum.any?(kinds, &role[if(&1 == "icon", do: "icon", else: "emoji")])
    if there, do: save(role, %{source: nil, image: nil, emoji: nil}, change, config), else: {:ok, shown(role)}
  end

  defp save(role, icon, change, config) do
    command = Map.merge(icon, %{op: "role_icon_set", role: role["id"], from: role["icon"] || role["emoji"]})

    case Expressions.change(command, change, config) do
      {:ok, reply} ->
        saved = Map.take(reply, ["icon", "emoji"])

        if sound?(saved, "emoji") and set?(saved, icon),
          do: {:ok, role |> Map.merge(saved) |> shown()},
          else: {:error, 503}

      error ->
        error
    end
  end

  defp set?(%{"icon" => hash, "emoji" => emoji}, icon),
    do: is_nil(hash) == is_nil(icon.image) and is_nil(emoji) == is_nil(icon.emoji)

  # A role as in the guild snapshot.
  defp shown(role) do
    color = if role["color"], do: role["color"] |> String.trim_leading("#") |> String.to_integer(16), else: 0

    role
    |> Map.take(["name", "position", "hoist", "permissions", "icon"])
    |> Map.merge(%{
      "id" => role["discordId"],
      "intercord_id" => role["id"],
      "unicode_emoji" => role["emoji"],
      "color" => color,
      "intercord_color" => role["color"],
      "managed" => false,
      "mentionable" => false
    })
  end

  defp sound?(%{"icon" => icon} = role, emoji) when is_map_key(role, emoji) do
    emoji = role[emoji]
    (is_nil(icon) or is_nil(emoji)) and (is_nil(icon) or CommunityIcon.hash?(icon)) and (is_nil(emoji) or emoji?(emoji))
  end

  defp sound?(_, _), do: false

  # The worker knows which emoji there are.
  defp emoji?(text),
    do: is_binary(text) and byte_size(text) in 2..64 and String.valid?(text) and not String.match?(text, ~r/[\x00-\x1f]/)
end
