defmodule Intercord.Gateway.Member.Stickers do
  @moduledoc """
  The community's stickers on Discord's v10 routes, with the rights of custom emoji.

  The rules are in docs/expressions.md. Every sticker is a still picture, so `format_type` is always 1.
  """

  alias Intercord.Gateway.MemberStore
  alias Intercord.Gateway.Member.{CommunityText, DiscordApi, Expressions}
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  def dispatch(conn, _, "GET", guild, ids) when length(ids) <= 1 do
    with {:ok, session} <- Expressions.access(conn, guild, MemberStore.stickers?()),
         {:ok, %{stickers: stickers}} <- list(session, guild) do
      case ids do
        [] -> {:ok, Enum.map(stickers, &shown(&1, guild))}
        [id] -> with {:ok, sticker} <- find(stickers, id), do: {:ok, shown(sticker, guild)}
      end
    end
  end

  def dispatch(_, _, _, _, _), do: {:error, 404}

  defp words?(%{"name" => name, "tags" => tags, "description" => text}),
    do: line?(name, 2, 30) and line?(tags, 1, 200) and (is_nil(text) or line?(text, 2, 100))

  defp line?(text, least, most) do
    CommunityText.showable?(text, most) and text == String.trim(text) and length(String.codepoints(text)) >= least
  end

  defp list(session, guild) do
    case MemberStore.request(%{op: "stickers", session: session, guild: guild}) do
      {:ok, %{"stickers" => stickers, "canAdd" => adds, "me" => me} = reply}
      when map_size(reply) == 3 and is_list(stickers) and is_boolean(adds) ->
        sound =
          (is_nil(me) or DiscordApi.person?(me)) and not (adds and is_nil(me)) and
            Enum.all?(stickers, &sticker?/1) and
            length(Enum.uniq_by(stickers, & &1["id"])) == length(stickers)

        if sound, do: {:ok, %{stickers: stickers}}, else: {:error, 503}

      {:error, 404} ->
        {:error, :unknown_guild}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  defp sticker?(%{"user" => user} = sticker),
    do: DiscordApi.person?(user) and sticker?(Map.delete(sticker, "user"))

  defp sticker?(%{"id" => id, "name" => _, "tags" => _, "description" => _} = sticker),
    do: map_size(sticker) == 4 and snowflake?(id) and words?(sticker)

  defp sticker?(_), do: false

  defp find(stickers, id) do
    case Enum.find(stickers, &(&1["id"] == id)) do
      nil -> {:error, :unknown_sticker}
      sticker -> {:ok, sticker}
    end
  end

  # `type` 2 is one of a community.
  defp shown(sticker, guild),
    do: Map.merge(sticker, %{"type" => 2, "format_type" => 1, "available" => true, "guild_id" => guild})
end
