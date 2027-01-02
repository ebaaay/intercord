defmodule Intercord.Gateway.Member.BotPost do
  @moduledoc """
  A bot posts a text, with the body of Discord's Create Message.

  What Intercord cannot do for a bot is refused by the name of its field and never left
  out in silence. With `enforce_nonce` a repeat gets the first message again. Libraries
  repeat a request by themselves when its answer is lost, so this is what keeps them
  from posting twice.
  """

  alias Intercord.Gateway.{BotAccess, LiveFeed, MemberGateway, MemberStore, UnreadFeed}
  alias Intercord.Gateway.Member.{BotView, Fields}
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  # 2,000 characters of four bytes, each written as two escapes of six, and the rest.
  @max_body 64 * 1024
  @max_nonce 25
  @max_allowed 100
  @max_id 18_446_744_073_709_551_615
  # A library sends these as well. Without a value they say nothing.
  @unsupported ~w(embeds components attachments sticker_ids poll shared_client_theme)
  @known ~w(content tts nonce enforce_nonce flags allowed_mentions message_reference) ++ @unsupported
  @ids ~w(users roles message_id channel_id guild_id)
  # Embeds of links, which a bot's text here has none of.
  @suppress_embeds 4
  @tries 5

  def create(conn, config, {bot, member}, channel, guild) do
    with {:ok, fields} <- body(conn),
         {:ok, post, given} <- post(fields, channel, guild),
         command = Map.merge(post, %{op: "discord_post", channel: channel}) do
      answer = send_it(bot, command, given)
      # First whether it is this bot's at all: the notice may have to read its channels.
      shown = shown(answer, config, bot, channel, given)
      announce(answer, config, {bot, member}, channel)
      shown
    end
  end

  defp body(conn) do
    case MemberGateway.body(conn, @max_body) do
      {:error, 415} -> {:error, 400}
      result -> result
    end
  end

  # As Discord does for a library that would rather have a message without its question.
  defp send_it(bot, command, given) do
    case BotAccess.request(bot, command) do
      {:error, 422} when is_map_key(command, :replyTo) and given.alone ->
        BotAccess.request(bot, Map.drop(command, [:replyTo, :mentionAuthor]))

      result ->
        result
    end
  end

  defp shown({:ok, %{"message" => message, "replay" => replay} = reply}, config, bot, channel, given)
       when map_size(reply) == 2 and is_boolean(replay) do
    cond do
      not BotView.messages?([message], 1, channel, config) ->
        {:error, 503}

      # Somebody took the token for a sign-in of their own in this very moment.
      message["author"]["id"] != bot.id ->
        BotAccess.dead(bot)

      true ->
        message = BotView.discord(message)
        {:ok, if(given.nonce == nil, do: message, else: Map.put(message, "nonce", given.nonce))}
    end
  end

  # Only what the bot has seen of its own channels decides which refusal it gets, so a
  # channel that it was not given answers like one that does not exist.
  defp shown({:error, 403}, _, bot, channel, _) do
    if is_map_key(BotAccess.channels(bot) || %{}, channel),
      do: {:error, :missing_permissions},
      else: {:error, :unknown_channel}
  end

  defp shown({:error, 404}, _, _, _, _), do: {:error, {:discord, 404, "Unknown Message", 10_008}}

  defp shown({:error, 422}, _, _, _, %{reply: true}),
    do: invalid("message_reference", "REPLIES_UNKNOWN_MESSAGE", "Unknown message")

  defp shown({:error, 422}, _, _, _, _), do: {:error, 400}

  defp shown({:error, {:automod, fields}}, _, _, _, _),
    do: {:error, {:discord, 400, Map.get(fields, :message, "Message was blocked by automatic moderation"), 200_000}}

  defp shown({:error, _} = error, _, _, _, _), do: error
  defp shown(_, _, _, _, _), do: {:error, 503}

  ## The body

  defp post(fields, channel, guild) do
    with :ok <- supported(fields),
         {:ok, content} <- content(fields["content"]),
         {:ok, nonce, given} <- nonce(fields["nonce"], fields["enforce_nonce"]),
         {:ok, reply, alone} <- reference(texts(fields["message_reference"]), channel, guild),
         {:ok, mentions} <- allowed(texts(fields["allowed_mentions"]), content, MemberStore.allowed_mentions?()) do
      post = %{content: content, nonce: nonce}
      post = if reply, do: Map.merge(post, Map.put(mentions, :replyTo, reply)), else: Map.delete(Map.merge(post, mentions), :mentionAuthor)
      {:ok, post, %{nonce: given, reply: reply != nil, alone: alone}}
    end
  end

  # Libraries such as discord.py send IDs as numbers, and Discord takes both. Here a whole
  # number of any size is exact, so its digits are those that the library wrote.
  defp texts(%{} = object), do: Map.new(object, fn {name, value} -> {name, if(name in @ids, do: text(value), else: value)} end)
  defp texts(other), do: other

  defp text(ids) when is_list(ids), do: Enum.map(ids, &text/1)
  defp text(id) when is_integer(id) and id in 1..@max_id, do: Integer.to_string(id)
  defp text(other), do: other

  defp supported(fields) do
    unsupported = Enum.find(@unsupported, &(fields[&1] not in [nil, []]))
    unknown = Enum.find(Map.keys(fields), &(&1 not in @known and fields[&1] != nil))

    cond do
      name = unsupported || unknown -> unsupported(name)
      fields["tts"] not in [nil, false] -> unsupported("tts")
      fields["flags"] not in [nil, 0, @suppress_embeds] -> unsupported("flags")
      true -> :ok
    end
  end

  # The name can be anything that somebody wrote.
  defp unsupported(name) when byte_size(name) <= 64,
    do: invalid(name, "INTERCORD_UNSUPPORTED", "Bots can only send text on this host")

  defp unsupported(_), do: {:error, 400}

  defp content(content) when content in [nil, ""], do: {:error, {:discord, 400, "Cannot send an empty message", 50_006}}

  defp content(content) do
    cond do
      Fields.valid_content?(content) -> {:ok, content}
      is_binary(content) and String.trim(content) == "" -> content("")
      true -> invalid("content", "BASE_TYPE_BAD_LENGTH", "Must be a text of 2000 or fewer characters")
    end
  end

  # Without `enforce_nonce` a second message with the same one is a new message.
  defp nonce(nonce, enforce) when enforce in [nil, false, true] do
    text = if is_integer(nonce), do: Integer.to_string(nonce), else: nonce

    cond do
      nonce == nil -> {:ok, random(), nil}
      not is_binary(text) or String.length(text) not in 1..@max_nonce or text =~ ~r/\p{Cc}/u ->
        invalid("nonce", "NONCE_TYPE_TOO_LONG", "Must be 1 to 25 characters")
      enforce == true -> {:ok, text, nonce}
      true -> {:ok, random(), nonce}
    end
  end

  defp nonce(_, _), do: invalid("enforce_nonce", "BOOLEAN_TYPE_CONVERT", "Must be either true or false")
  defp random, do: Base.url_encode64(:crypto.strong_rand_bytes(18), padding: false)

  defp reference(nil, _, _), do: {:ok, nil, false}

  defp reference(%{"message_id" => id} = reference, channel, guild) do
    other = Map.drop(reference, ~w(message_id channel_id guild_id type fail_if_not_exists))

    if snowflake?(id) and other == %{} and reference["channel_id"] in [nil, channel] and
         reference["guild_id"] in [nil, guild] and reference["type"] in [nil, 0] and
         reference["fail_if_not_exists"] in [nil, true, false],
       do: {:ok, id, reference["fail_if_not_exists"] == false},
       else: reference(:invalid, channel, guild)
  end

  defp reference(_, _, _),
    do: invalid("message_reference", "INTERCORD_UNSUPPORTED", "Must be a message of the same channel")

  # Whom a message notifies. Without the field it is as in Discord: everyone whom the text
  # names, and the author of the question.
  defp allowed(nil, _, _), do: {:ok, %{mentionAuthor: true}}

  defp allowed(%{} = allowed, content, known) do
    parse = allowed["parse"] || []
    users = allowed["users"] || []
    roles = allowed["roles"] || []

    valid =
      Map.drop(allowed, ~w(parse users roles replied_user)) == %{} and is_list(parse) and
        Enum.all?(parse, &(&1 in ~w(users roles everyone))) and ids?(users) and ids?(roles) and
        not ("users" in parse and users != []) and not ("roles" in parse and roles != []) and
        allowed["replied_user"] in [nil, true, false]

    cond do
      not valid -> invalid("allowed_mentions", "INTERCORD_INVALID", "Must be an allowed mentions object")
      # The worker keeps to it, also for the author of the question.
      known == true -> {:ok, %{allowed_mentions: allowed}}
      "users" in parse or Enum.all?(mentioned(content), &(&1 in users)) -> {:ok, %{mentionAuthor: allowed["replied_user"] == true}}
      # This worker notifies everybody whom a text names. Sending it anyway would notify
      # people whom the bot wanted to leave alone.
      true -> invalid("allowed_mentions", "INTERCORD_UNSUPPORTED", "This host notifies every member whom the text mentions")
    end
  end

  defp allowed(_, _, _), do: invalid("allowed_mentions", "INTERCORD_INVALID", "Must be an allowed mentions object")

  defp ids?(ids), do: is_list(ids) and length(ids) <= @max_allowed and Enum.all?(ids, &snowflake?/1)
  defp mentioned(content), do: for([_, id] <- Regex.scan(~r/<@!?([0-9]{1,20})>/, content), do: id)

  defp invalid(field, code, message),
    do: {:error, {:invalid, %{field => %{_errors: [%{code: code, message: message}]}}}}

  ## Telling the others

  # A repeat is no new message. After an unclear answer it may be there, as for members.
  defp announce({:ok, %{"replay" => true}}, _, _, _), do: :ok
  defp announce({:ok, %{"message" => message}}, config, who, channel), do: tell(config, who, channel, message)

  defp announce({:error, code}, config, who, channel),
    do: unless(MemberGateway.refusal?(code), do: tell(config, who, channel, nil))

  defp announce(_, _, _, _), do: :ok

  # Live notices go by the local name of a channel, which only the worker knows. If this
  # bot has not read its channels yet, it does so now. Nobody waits for that.
  defp tell(config, {bot, _} = who, channel, message) do
    case BotAccess.channels(bot) do
      %{^channel => local} -> publish(config, local, message)
      _ -> Task.start(fn -> look(config, who, channel, message, @tries) end)
    end
  end

  # Clients also read by themselves now and then, so this may give up.
  defp look(config, {bot, member}, channel, message, tries) do
    case BotView.snapshot(bot, member, config) do
      {:error, {:rate_limited, wait, _}} when tries > 1 ->
        Process.sleep(wait)
        look(config, {bot, member}, channel, message, tries - 1)

      _ ->
        with %{^channel => local} <- BotAccess.channels(bot), do: publish(config, local, message)
    end
  end

  defp publish(config, local, message) do
    LiveFeed.publish_message(config.origin, config.community, local, :create)

    with %{"intercord_id" => id, "author" => %{"intercord_id" => author}, "timestamp" => time} <- message,
         do: UnreadFeed.publish({config.origin, config.community}, local, id, author, time)
  end
end
