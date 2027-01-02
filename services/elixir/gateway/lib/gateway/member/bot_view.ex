defmodule Intercord.Gateway.Member.BotView do
  @moduledoc """
  What a bot reads, from the worker and in Discord's form.

  The worker decides what a bot sees, with its own token and in the transaction of each
  read. This checks the answers as strictly as those for members and takes out the
  fields that only Intercord has.
  """

  alias Intercord.Gateway.{BotAccess, MemberStore, UploadSlots}
  alias Intercord.Gateway.Member.{DiscordApi, DiscordGuild}

  @page 50
  # What Discord always sends. A library may rely on them, and here they are always the same.
  @guild %{
    "splash" => nil, "discovery_splash" => nil, "banner" => nil, "description" => nil,
    "emojis" => [], "stickers" => [], "features" => [], "application_id" => nil,
    "afk_channel_id" => nil, "afk_timeout" => 300, "system_channel_id" => nil, "system_channel_flags" => 0,
    "rules_channel_id" => nil, "public_updates_channel_id" => nil, "safety_alerts_channel_id" => nil,
    "verification_level" => 0, "default_message_notifications" => 1, "explicit_content_filter" => 0,
    "mfa_level" => 0, "nsfw_level" => 0, "premium_tier" => 0, "premium_progress_bar_enabled" => false,
    "preferred_locale" => "en-US", "vanity_url_code" => nil
  }

  @doc "The community as the worker shows it to this bot, with Intercord's fields."
  def snapshot(bot, member, config) do
    with guild when is_binary(guild) <- MemberStore.bots(),
         :ok <- UploadSlots.snapshot(member),
         {:ok, %{"guild" => snapshot} = reply} when map_size(reply) == 1 <- fetch(bot, guild),
         true <- DiscordGuild.for_bot?(snapshot, config.community, guild, member),
         [%{"user" => %{"id" => id} = user}] when id == bot.id <- snapshot["members"] do
      channels = for %{"id" => id, "intercord_id" => local} <- snapshot["channels"], into: %{}, do: {id, local}
      BotAccess.learn(bot, discord(user), channels)
      {:ok, snapshot}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp fetch(bot, guild) do
    BotAccess.request(bot, %{op: "discord_guild", guild: guild, bots: true})
  after
    UploadSlots.snapshot_done()
  end

  @doc "The guild object of Discord's routes and events."
  def guild(snapshot) do
    members = for row <- snapshot["members"], do: Map.merge(row, %{"deaf" => false, "mute" => false, "pending" => false, "flags" => 0})
    @guild |> Map.merge(snapshot) |> Map.put("members", members) |> discord()
  end

  @doc """
  Up to `limit` messages of a channel, newest first, each as the worker shows it with
  Intercord's fields. `from` is `{:before, id}`, `{:after, id}` or nil. Discord's pages
  have up to 100 and the worker's 50, so a larger one is made of two.
  """
  def messages(bot, config, channel, limit, from) do
    with {:ok, first} <- page(bot, config, channel, min(limit, @page), from) do
      if limit > @page and length(first) == @page do
        {next, place} =
          case from do
            {:after, _} -> {{:after, hd(first)["id"]}, :newer}
            _ -> {{:before, List.last(first)["id"]}, :older}
          end

        with {:ok, second} <- page(bot, config, channel, limit - @page, next),
          do: {:ok, if(place == :newer, do: second ++ first, else: first ++ second)}
      else
        {:ok, first}
      end
    end
  end

  defp page(bot, config, channel, limit, from) do
    command = %{op: "discord_messages", channel: channel, limit: limit, mentions: true, stickers: true, bots: true}
    command = if from, do: Map.put(command, elem(from, 0), elem(from, 1)), else: command

    with {:ok, %{"messages" => messages} = reply} when map_size(reply) == 1 <- BotAccess.request(bot, command),
         true <- messages?(messages, limit, channel, config) do
      {:ok, messages}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  @doc "`DiscordApi.page?/4`, for people who can have the mark of a bot."
  def messages?(messages, limit, channel, config),
    do: is_list(messages) and DiscordApi.page?(Enum.map(messages, &unmarked/1), limit, channel, config)

  defp unmarked(%{"author" => author, "mentions" => mentions} = row) when is_list(mentions),
    do: %{row | "author" => person(author), "mentions" => Enum.map(mentions, &person/1)}

  defp unmarked(row), do: row
  defp person(%{"bot" => true} = person), do: Map.delete(person, "bot")
  defp person(person), do: person

  @doc "Without the fields that only Intercord has."
  def discord(%{} = value) do
    for {key, value} <- value, not String.starts_with?(key, "intercord_"), into: %{}, do: {key, discord(value)}
  end

  def discord(values) when is_list(values), do: Enum.map(values, &discord/1)
  def discord(value), do: value
end
