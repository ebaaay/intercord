defmodule Intercord.Gateway.Member.Emoji do
  @moduledoc """
  Custom emoji on Discord's v10 routes.

  The rules are in docs/expressions.md. The worker decides who may see and change
  what. `user`, who added an emoji, is there only for members who may add or
  change emoji, as in Discord.
  """

  alias Intercord.Gateway.MemberStore
  alias Intercord.Gateway.Member.{DiscordApi, Mentions}
  import Intercord.Gateway.MemberGateway, only: [bearer: 1]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  def dispatch(conn, _, "GET", guild, ids) when length(ids) <= 1 do
    with true <- snowflake?(guild) || {:error, 404},
         {:ok, session} <- bearer(conn),
         true <- conn.query_string == "" || {:error, 400},
         :ok <- Mentions.available(MemberStore.expressions?(), true),
         {:ok, %{emojis: emojis}} <- list(session, guild) do
      case ids do
        [] -> {:ok, Enum.map(emojis, &shown/1)}
        [id] -> with {:ok, emoji} <- find(emojis, id), do: {:ok, shown(emoji)}
      end
    end
  end

  def dispatch(_, _, _, _, _), do: {:error, 404}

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
