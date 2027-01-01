defmodule Intercord.Gateway.Member.Emoji do
  @moduledoc """
  Custom emoji on Discord's v10 routes.

  The rules are in docs/expressions.md. The worker decides who may see and change
  what. `user`, who added an emoji, is there only for members who may add or
  change emoji, as in Discord.
  """

  alias Intercord.Gateway.{MemberStore, RequestBody}
  alias Intercord.Gateway.Member.{DiscordApi, Expressions}
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]
  import Phoenix.Controller, only: [json: 2]
  import Plug.Conn, only: [put_status: 2]

  # Of each kind. The gateway adds only still ones.
  @most 50

  def dispatch(conn, _, "GET", guild, ids) when length(ids) <= 1 do
    with {:ok, session} <- Expressions.access(conn, guild),
         {:ok, %{emojis: emojis}} <- list(session, guild) do
      case ids do
        [] -> {:ok, Enum.map(emojis, &shown/1)}
        [id] -> with {:ok, emoji} <- find(emojis, id), do: {:ok, shown(emoji)}
      end
    end
  end

  def dispatch(conn, config, "POST", guild, []) do
    with {:ok, change} <- Expressions.uploader(conn, guild),
         {:ok, %{emojis: emojis, adds: adds, me: me}} <- list(change.session, guild, change.deadline),
         true <- adds || {:error, :missing_permissions},
         true <- Enum.count(emojis, &(not &1["animated"])) < @most || {:error, :too_many_emoji},
         {:ok, fields} <- Expressions.body(conn),
         {:ok, name, image} <- new(fields),
         {:ok, picture} <- Expressions.picture(image, change, config),
         command = %{op: "emoji_add", name: name, data: picture.data},
         {:ok, %{"emoji" => id, "changed" => true}} <- Expressions.change(command, change, config),
         true <- snowflake?(id) do
      emoji = %{"id" => id, "name" => name, "animated" => false, "user" => me}
      # The body was read, so the answer belongs on the connection that knows it.
      {:reply, conn |> RequestBody.finish() |> put_status(201) |> json(shown(emoji))}
    else
      # Somebody else took the last place.
      {:error, 409} -> {:error, :too_many_emoji}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "PATCH", guild, [id]) do
    with {:ok, change} <- Expressions.member(conn, guild),
         {:ok, %{emojis: emojis, me: me}} <- list(change.session, guild, change.deadline),
         {:ok, emoji} <- find(emojis, id),
         # Nobody for whoever may change none. The worker decides about this one.
         true <- me != nil || {:error, :missing_permissions},
         {:ok, fields} <- Expressions.small_body(conn),
         {:ok, name} <- renamed(fields) do
      case rename(emoji, name, change, config) do
        # Somebody else renamed it. As in Discord, the last one wins.
        {:error, 409} ->
          with {:ok, emoji} <- one(change, guild, id), do: rename(emoji, name, change, config)

        result ->
          result
      end
    end
  end

  def dispatch(conn, config, "DELETE", guild, [id]) do
    with {:ok, change} <- Expressions.member(conn, guild),
         {:ok, %{"id" => id}} <- one(change, guild, id) do
      case Expressions.change(%{op: "emoji_remove", emoji: id}, change, config) do
        {:ok, %{"emoji" => ^id}} -> {:ok, :empty}
        {:ok, _} -> {:error, 503}
        error -> gone(error)
      end
    end
  end

  def dispatch(_, _, _, _, _), do: {:error, 404}

  @doc "As in `c:Intercord.Gateway.MemberGateway.changes/0`."
  def changes do
    [
      {"POST", {:discord, "guilds/:id/emojis"}, :keeps_voice},
      {"PATCH", {:discord, "guilds/:id/emojis/:id"}, :keeps_voice},
      {"DELETE", {:discord, "guilds/:id/emojis/:id"}, :keeps_voice}
    ]
  end

  # `roles` would limit the emoji to these roles. Only none of them is possible.
  defp new(%{"name" => name, "image" => image} = fields) do
    if Map.drop(fields, ["name", "image"]) in [%{}, %{"roles" => []}] and name?(name) and is_binary(image),
      do: {:ok, name, image},
      else: {:error, 400}
  end

  defp new(_), do: {:error, 400}

  defp renamed(%{"name" => name} = fields) do
    if Map.delete(fields, "name") in [%{}, %{"roles" => []}, %{"roles" => nil}] and name?(name),
      do: {:ok, name},
      else: {:error, 400}
  end

  defp renamed(_), do: {:error, 400}

  defp one(change, guild, id) do
    with {:ok, %{emojis: emojis}} <- list(change.session, guild, change.deadline), do: find(emojis, id)
  end

  defp rename(%{"id" => id, "name" => from} = emoji, name, change, config) do
    command = %{op: "emoji_rename", emoji: id, from: from, name: name}

    case Expressions.change(command, change, config) do
      {:ok, %{"emoji" => ^id}} -> {:ok, shown(%{emoji | "name" => name})}
      {:ok, _} -> {:error, 503}
      error -> gone(error)
    end
  end

  defp gone({:error, 404}), do: {:error, :unknown_emoji}
  defp gone(error), do: error

  defp list(session, guild, deadline \\ nil) do
    case MemberStore.request(%{op: "emojis", session: session, guild: guild}, deadline) do
      {:ok, %{"emojis" => emojis, "canAdd" => adds, "me" => me} = reply}
      when map_size(reply) == 3 and is_list(emojis) and is_boolean(adds) ->
        sound =
          (is_nil(me) or DiscordApi.person?(me)) and not (adds and is_nil(me)) and
            Enum.all?(emojis, &emoji?/1) and
            length(Enum.uniq_by(emojis, & &1["id"])) == length(emojis)

        if sound, do: {:ok, %{emojis: emojis, adds: adds, me: me}}, else: {:error, 503}

      {:error, 404} ->
        {:error, :unknown_guild}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  defp emoji?(%{"user" => user} = emoji),
    do: DiscordApi.person?(user) and emoji?(Map.delete(emoji, "user"))

  defp emoji?(%{"id" => id, "name" => name, "animated" => animated} = emoji),
    do: map_size(emoji) == 3 and snowflake?(id) and name?(name) and is_boolean(animated)

  defp emoji?(_), do: false

  defp name?(name), do: is_binary(name) and Regex.match?(~r/\A[A-Za-z0-9_]{2,32}\z/, name)

  defp find(emojis, id) do
    case Enum.find(emojis, &(&1["id"] == id)) do
      nil -> {:error, :unknown_emoji}
      emoji -> {:ok, emoji}
    end
  end

  # Nobody can limit an emoji to roles here, and none comes from an integration.
  defp shown(emoji),
    do: Map.merge(emoji, %{"roles" => [], "require_colons" => true, "managed" => false, "available" => true})
end
