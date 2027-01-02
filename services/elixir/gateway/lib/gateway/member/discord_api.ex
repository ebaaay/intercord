defmodule Intercord.Gateway.Member.DiscordApi do
  @moduledoc "Discord's v10 routes for members, from the configured community's worker."
  @behaviour Intercord.Gateway.MemberGateway

  import Phoenix.Controller, only: [json: 2]
  import Plug.Conn, only: [put_status: 2, put_resp_header: 3]
  import Intercord.Gateway.MemberGateway, only: [bearer: 1]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]
  import Intercord.Gateway.Member.Messages, only: [valid_time?: 1]

  alias Intercord.Gateway.MemberStore
  alias Intercord.Gateway.Member.{DiscordGuild, Emoji, Fields, Messages, RoleIcons, Stickers}

  @max_sequence Fields.max_sequence()
  @max_attachment_bytes Fields.max_attachment_bytes()
  @max_files Fields.max_message_attachments()
  # A text of 2,000 characters names at most 500, and a reply mentions one more.
  @max_mentions 501

  @impl true
  def dispatch(conn, config, "GET", {:discord, "channels/" <> path}) do
    with [channel, "messages"] <- String.split(path, "/", parts: 3),
         true <- snowflake?(channel) do
      page(conn, config, channel)
    else
      _ -> {:error, 404}
    end
  end

  def dispatch(conn, config, method, {:discord, "guilds/" <> path}) do
    case {method, String.split(path, "/")} do
      {"GET", [guild]} -> DiscordGuild.read(conn, config, guild)
      {"PATCH", [guild]} -> DiscordGuild.change(conn, config, guild)
      {_, [guild, "emojis" | ids]} -> Emoji.dispatch(conn, config, method, guild, ids)
      {_, [guild, "stickers" | ids]} -> Stickers.dispatch(conn, config, method, guild, ids)
      {"PATCH", [guild, "roles", role]} -> RoleIcons.change(conn, config, guild, role)
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  # This namespace handles its own query checks so undefined routes return 404.
  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: Emoji.changes() ++ RoleIcons.changes() ++ Stickers.changes() ++ [{"PATCH", {:discord, "guilds/:id"}, :keeps_voice}]

  defp page(conn, config, channel) do
    with {:ok, session} <- bearer(conn),
         {:ok, limit, before} <- query(conn.query_string),
         command = %{op: "discord_messages", session: session, channel: channel, limit: limit},
         command = if(before, do: Map.put(command, :before, before), else: command),
         {:ok, command} <- asking(command, :mentions, MemberStore.discord_mentions?()),
         {:ok, command} <- asking(command, :stickers, MemberStore.message_stickers?()),
         {:ok, %{"messages" => messages} = reply} <- MemberStore.request(command),
         true <- map_size(reply) == 1 and page?(messages, limit, channel, config) do
      {:ok, messages}
    else
      # The old worker has no such command. The gateway already checked the input.
      {:error, 422} -> {:error, 404}
      {:error, 404} -> {:error, 400}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  @doc "Whether these are at most `limit` messages of the channel, newest first and as the worker shows them to members."
  def page?(messages, limit, channel, config),
    do: is_list(messages) and length(messages) <= limit and rows?(messages, @max_sequence + 1, channel, config)

  # An older worker refuses the field. Its pages mention nobody and have no stickers.
  defp asking(command, field, true), do: {:ok, Map.put(command, field, true)}
  defp asking(command, _, false), do: {:ok, command}
  defp asking(_, _, :unknown), do: {:error, :not_sent}

  defp query(""), do: {:ok, 50, nil}

  defp query(query) when byte_size(query) <= 36 do
    case String.split(query, "&", parts: 3) do
      ["limit=" <> limit] -> options(limit, nil)
      ["before=" <> before] -> options("50", before)
      ["limit=" <> limit, "before=" <> before] -> options(limit, before)
      ["before=" <> before, "limit=" <> limit] -> options(limit, before)
      _ -> {:error, 400}
    end
  end

  defp query(_), do: {:error, 400}

  defp options(limit, before) do
    if limit =~ ~r/\A(?:[1-9]|[1-4][0-9]|50)\z/ and (is_nil(before) or snowflake?(before)),
      do: {:ok, String.to_integer(limit), before},
      else: {:error, 400}
  end

  defp rows?([], _, _, _), do: true

  defp rows?([%{"intercord_id" => id} = row | rest], before, channel, config) do
    seq = sequence(id)

    is_integer(seq) and seq < before and row?(row, seq, channel, config) and
      rows?(rest, seq, channel, config)
  end

  defp rows?(_, _, _, _), do: false

  # Only stickers leave a message without a text or a file.
  defp row?(%{"sticker_items" => items} = row, seq, channel, config) do
    row = Map.delete(row, "sticker_items")
    row = if row["content"] == "", do: %{row | "content" => "-"}, else: row

    is_list(items) and Enum.all?(items, &match?(%{"format_type" => 1}, &1)) and
      Stickers.sent?(Enum.map(items, &Map.delete(&1, "format_type"))) and row?(row, seq, channel, config)
  end

  defp row?(
         %{
           "id" => id,
           "channel_id" => channel,
           "author" => author,
           "content" => content,
           "timestamp" => time,
           "edited_timestamp" => edited,
           "tts" => false,
           "type" => type,
           "flags" => 0,
           "pinned" => pinned,
           "mentions" => mentions,
           "mention_roles" => roles,
           "mention_everyone" => everyone,
           "embeds" => [],
           "attachments" => files,
           "intercord_id" => _
         } = row,
         seq,
         channel,
         config
       ) do
    snowflake?(id) and is_boolean(pinned) and person?(author) and valid_time?(time) and
      is_boolean(everyone) and different?(mentions, &person?/1, & &1["id"]) and
      different?(roles, &snowflake?/1, & &1) and
      (is_nil(edited) or (valid_time?(edited) and edited >= time)) and
      attachments?(files, config) and
      (Fields.valid_content?(content) or (content == "" and files != [])) and
      reference?(type, row, seq, channel)
  end

  defp row?(_, _, _, _), do: false

  defp different?(named, valid?, id) when is_list(named) and length(named) <= @max_mentions,
    do: Enum.all?(named, valid?) and length(Enum.uniq_by(named, id)) == length(named)

  defp different?(_, _, _), do: false

  defp sequence("msg-" <> digits) when byte_size(digits) in 1..19 do
    case Integer.parse(digits) do
      {seq, ""} when seq in 1..@max_sequence -> if Integer.to_string(seq) == digits, do: seq
      _ -> nil
    end
  end

  defp sequence(_), do: nil

  @doc "The shared worker shape for a member or message author."
  def person?(
         %{
           "id" => id,
           "username" => username,
           "intercord_id" => member,
           "global_name" => name,
           "avatar" => avatar,
           "discriminator" => "0"
         } = person
       ) do
    map_size(person) == 6 and snowflake?(id) and matches?(member, ~r/\Am_[A-Za-z0-9_-]{43}\z/) and
      (username == member or matches?(username, ~r/\A[a-z0-9_.]{2,32}\z/)) and
      (is_nil(name) or (Fields.valid_reason?(name) and length(String.to_charlist(name)) <= 32)) and
      (is_nil(avatar) or matches?(avatar, ~r/\A(?:a_)?[0-9a-f]{32}\z/))
  end

  def person?(_), do: false

  defp matches?(text, pattern), do: is_binary(text) and Regex.match?(pattern, text)

  defp attachments?(files, config) when is_list(files) and length(files) <= @max_files do
    Enum.all?(files, &attachment?(&1, config)) and
      length(Enum.uniq_by(files, & &1["intercord_id"])) == length(files)
  end

  defp attachments?(_, _), do: false

  defp attachment?(
         %{
           "id" => id,
           "filename" => name,
           "size" => size,
           "content_type" => mime,
           "url" => url,
           "intercord_id" => local
         } = file,
         config
       )
       when map_size(file) == 6 and is_integer(size) and size in 1..@max_attachment_bytes do
    snowflake?(id) and Messages.valid_attachment_text?(name, 255) and
      Messages.valid_attachment_text?(mime, 128) and
      matches?(local, ~r/\Aatt-[a-f0-9]{64}\z/) and
      url == "#{config.origin}/v1/communities/#{config.community}/attachments/#{local}"
  end

  defp attachment?(_, _), do: false

  defp reference?(0, row, _, _), do: map_size(row) == 16

  defp reference?(
         19,
         %{
           "message_reference" =>
             %{
               "type" => 0,
               "guild_id" => guild,
               "channel_id" => channel,
               "message_id" => parent,
               "intercord_id" => local
             } = reference
         } = row,
         seq,
         channel
       ) do
    map_size(reference) == 5 and snowflake?(guild) and snowflake?(parent) and
      (map_size(row) == 17 or
         (map_size(row) == 18 and Map.fetch(row, "referenced_message") == {:ok, nil})) and
      match?(n when is_integer(n) and n < seq, sequence(local))
  end

  defp reference?(_, _, _, _), do: false

  def error(conn, {:rate_limited, wait, _}) do
    conn
    |> put_resp_header("retry-after", Integer.to_string(div(wait + 999, 1000)))
    |> put_status(429)
    |> json(%{message: "You are being rate limited.", retry_after: wait / 1000, global: false})
  end

  @doc "An error as the clients of Discord's API know it."
  def error(conn, {:discord, status, message, code}), do: error(conn, status, message, code)
  def error(conn, 429), do: error(conn, {:rate_limited, 1000, false})
  def error(conn, 401), do: error(conn, 401, "401: Unauthorized", 0, MemberStore.removal())
  def error(conn, :banned), do: error(conn, 403, "Missing Access", 50001, "banned")
  def error(conn, 403), do: error(conn, 403, "Missing Access", 50001)
  def error(conn, :unknown_guild), do: error(conn, 404, "Unknown Guild", 10004)
  def error(conn, :unknown_emoji), do: error(conn, 404, "Unknown Emoji", 10014)
  def error(conn, :unknown_sticker), do: error(conn, 404, "Unknown sticker", 10060)
  def error(conn, :too_many_stickers), do: error(conn, 400, "Maximum number of stickers reached (5)", 30039)
  def error(conn, :unknown_role), do: error(conn, 404, "Unknown Role", 10011)
  def error(conn, :missing_permissions), do: error(conn, 403, "Missing Permissions", 50013)
  def error(conn, :too_many_emoji), do: error(conn, 400, "Maximum number of emojis reached (50)", 30008)
  def error(conn, 413), do: error(conn, 413, "Request entity too large", 40005)
  def error(conn, 404), do: error(conn, 404, "404: Not Found", 0)
  def error(conn, 400), do: error(conn, 400, "Invalid Form Body", 50035)
  def error(conn, _), do: error(conn, 503, "Service Unavailable", 0)

  defp error(conn, status, message, code, reason \\ nil) do
    body = %{message: message, code: code}

    conn
    |> put_status(status)
    |> json(if(reason, do: Map.put(body, :intercord_code, reason), else: body))
  end
end
