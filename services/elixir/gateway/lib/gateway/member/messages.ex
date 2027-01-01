defmodule Intercord.Gateway.Member.Messages do
  @moduledoc "Text channel messages: posting, the recent list and history pages."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberHistory, MemberProof, MemberStore}
  alias Intercord.Gateway.Member.{ChannelMessages, Fields}
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1, valid_content?: 1, strictly_increasing?: 1]
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_sequence Fields.max_sequence()
  @max_attachment_bytes Fields.max_attachment_bytes()
  @max_message_attachments Fields.max_message_attachments()
  @messages "/v1/channels/general/messages"

  @impl true
  def dispatch(%{query_string: query} = conn, config, "GET", @messages) when query != "",
    do: member_history(conn, config, "general")

  def dispatch(%{query_string: query} = conn, config, "GET", path) when query != "" do
    with [channel] <-
           Regex.run(~r/\A\/v1\/channels\/([A-Za-z0-9_-]{1,128})\/messages\z/, path,
             capture: :all_but_first
           ) do
      member_history(conn, config, channel)
    else
      _ -> {:error, 404}
    end
  end

  def dispatch(conn, _, "GET", @messages) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"members" => members, "messages" => messages}} <-
           MemberStore.request(%{op: "history", channel: "general", session: session}),
         true <- valid_history?(members, messages) do
      {:ok, Enum.map(messages, &legacy_message/1)}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "GET", path) do
    with [channel] <-
           Regex.run(~r/\A\/v1\/channels\/([A-Za-z0-9_-]{1,128})\/messages\z/, path,
             capture: :all_but_first),
         {:ok, session} <- bearer(conn),
         {:ok, %{"members" => members, "messages" => messages}} <-
           MemberStore.request(%{op: "history", channel: channel, session: session}),
         true <- valid_history?(members, messages) do
      {:ok, Enum.map(messages, &legacy_message/1)}
    else
      {:error, _} = error -> error
      _ -> if channel_path?(path), do: {:error, 503}, else: {:error, 404}
    end
  end

  def dispatch(conn, config, "POST", @messages), do: post_message(conn, config, "general")

  def dispatch(conn, config, "POST", path) do
    with [channel] <-
           Regex.run(~r/\A\/v1\/channels\/([A-Za-z0-9_-]{1,128})\/messages\z/, path,
             capture: :all_but_first) do
      post_message(conn, config, channel)
    else
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", path), do: channel_path?(path)
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"POST", "/v1/channels/:id/messages", :keeps_voice}]

  defp post_message(conn, config, channel) do
    # Resolve the author before reading content. The worker rechecks the
    # session, channel permissions and attachment ownership in the write transaction.
    with {:ok, session} <- bearer(conn),
         {:ok, %{"active" => true, "member" => author}} <-
           MemberStore.request(%{op: "auth", session: session}),
         {:ok, fields} <- body(conn),
         {:ok, command} <- post_command(fields) do
      command
      |> Map.merge(%{session: session, channel: channel})
      |> MemberStore.request()
      |> posted(command, author)
      |> ChannelMessages.announce(config, channel, :create)
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp posted({:ok, %{"message" => %{"authorId" => author} = message, "replay" => replay}}, command, author)
       when is_boolean(replay) do
    with true <- message["content"] == command.content and valid_message?(message),
         ids <- Enum.map(Map.get(message, "attachments", []), & &1["id"]),
         true <- ids == Map.get(command, :attachments, []) do
      {:ok, message}
    else
      _ -> {:error, 503}
    end
  end

  defp posted({:error, _} = error, _, _), do: error
  defp posted(_, _, _), do: {:error, 503}

  defp member_history(conn, config, channel) do
    with {:ok, session} <- bearer(conn),
         {:ok, before, attachments} <- MemberHistory.query(conn.query_string, config, channel),
         {:ok, response} <- MemberStore.request(history_page_command(session, channel, before)),
         true <- valid_history_page?(response, before),
         {:ok, next_cursor} <- next_cursor(response["nextBefore"], config, channel) do
      messages =
        if attachments, do: response["messages"], else: Enum.map(response["messages"], &legacy_message/1)

      {:ok, %{messages: messages, authors: response["authors"], nextCursor: next_cursor}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp history_page_command(session, channel, nil),
    do: %{op: "history_page", session: session, channel: channel}

  defp history_page_command(session, channel, before),
    do: %{op: "history_page", session: session, channel: channel, before: before}

  defp next_cursor(nil, _config, _channel), do: {:ok, nil}

  defp next_cursor(before, config, channel)
       when is_integer(before) and before in 1..@max_sequence,
       do: {:ok, MemberHistory.encode(before, config, channel)}

  defp next_cursor(_, _, _), do: {:error, 503}

  defp channel_path?(path) when is_binary(path),
    do: Regex.match?(~r/\A\/v1\/channels\/[A-Za-z0-9_-]{1,128}\/messages\z/, path)

  defp channel_path?(_), do: false

  @doc "The part of a post that comes from the request body. Stickers, which the caller checks, allow no text."
  def post_command(fields, stickers \\ false)

  def post_command(%{"content" => content, "nonce" => nonce} = fields, stickers) do
    command = %{op: "post", nonce: nonce, content: content}

    case fields do
      %{"attachments" => ids} when map_size(fields) == 3 ->
        if valid_id?(nonce) and valid_attachment_ids?(ids) and (content == "" or valid_content?(content)),
          do: {:ok, Map.put(command, :attachments, ids)},
          else: {:error, 422}

      _ ->
        if map_size(fields) == 2 and valid_id?(nonce) and (valid_content?(content) or (stickers and content == "")),
          do: {:ok, command},
          else: {:error, 422}
    end
  end

  def post_command(_, _), do: {:error, 422}

  defp valid_attachment_ids?(ids) when is_list(ids) and length(ids) in 1..@max_message_attachments do
    Enum.all?(ids, &valid_attachment_id?/1) and length(Enum.uniq(ids)) == length(ids)
  end

  defp valid_attachment_ids?(_), do: false

  defp valid_attachment_id?(id), do: is_binary(id) and Regex.match?(~r/\Aatt-[0-9a-f]{64}\z/, id)

  def valid_history?(members, messages) do
    is_list(members) and length(members) <= 256 and Enum.all?(members, &MemberProof.member?/1) and
      is_list(messages) and length(messages) <= 50 and
      Enum.all?(messages, &(valid_message?(&1) and &1["authorId"] in members))
  end

  defp valid_history_page?(
         %{
           "members" => members,
           "authors" => authors,
           "messages" => messages,
           "nextBefore" => next_before
         } = response,
         before
       )
       when map_size(response) == 4 and is_list(members) and is_list(authors) and
              is_list(messages) do
    sequences = Enum.map(messages, &message_sequence/1)

    valid_ids?(members, 256) and valid_ids?(authors, 50) and length(messages) <= 50 and
      Enum.all?(messages, &valid_message?/1) and
      page_authors_match?(authors, messages) and
      ordered_sequences?(sequences) and
      valid_next_before?(next_before, sequences, before)
  end

  defp valid_history_page?(_, _), do: false

  defp valid_ids?(ids, max) do
    is_list(ids) and length(ids) <= max and Enum.all?(ids, &is_binary/1) and
      Enum.all?(ids, &MemberProof.member?/1) and length(Enum.uniq(ids)) == length(ids)
  end

  defp page_authors_match?(authors, messages) do
    message_authors = MapSet.new(messages, & &1["authorId"])
    message_authors == MapSet.new(authors) and MapSet.size(message_authors) == length(authors)
  end

  defp message_sequence(%{"id" => "msg-" <> digits}) do
    case Integer.parse(digits) do
      {sequence, ""} when sequence in 1..@max_sequence -> {:ok, sequence}
      _ -> :error
    end
  end

  defp message_sequence(_), do: :error

  defp ordered_sequences?(sequences) do
    if Enum.all?(sequences, &match?({:ok, _}, &1)) do
      sequences
      |> Enum.map(fn {:ok, sequence} -> sequence end)
      |> strictly_increasing?()
    else
      false
    end
  end

  defp valid_next_before?(next_before, sequences, before) do
    values = for {:ok, sequence} <- sequences, do: sequence

    inside_before = is_nil(before) or Enum.all?(values, &(&1 < before))

    next_valid =
      cond do
        is_nil(next_before) ->
          true

        is_integer(next_before) and next_before in 1..@max_sequence and length(values) == 50 ->
          next_before == hd(values)

        true ->
          false
      end

    inside_before and next_valid
  end

  def valid_message?(
         %{"id" => id, "authorId" => author, "content" => body, "createdAt" => time} = message
       )
       when is_binary(id) do
    MemberProof.member?(author) and valid_message_body?(message, body) and
      Regex.match?(~r/\Amsg-[1-9][0-9]{0,19}\z/, id) and
      valid_time?(time)
  end

  def valid_message?(_), do: false

  def valid_time?(time) do
    is_binary(time) and Regex.match?(~r/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\z/, time) and
      match?({:ok, _, 0}, DateTime.from_iso8601(time))
  end

  defp valid_message_body?(%{"attachments" => attachments} = message, content)
       when map_size(message) == 5 and is_list(attachments) and length(attachments) in 1..@max_message_attachments do
    Enum.all?(attachments, &valid_attachment_reference?/1) and
      valid_attachment_ids?(Enum.map(attachments, & &1["id"])) and
      (content == "" or valid_content?(content))
  end

  defp valid_message_body?(message, content), do: map_size(message) == 4 and valid_content?(content)

  defp valid_attachment_reference?(
         %{"id" => id, "filename" => filename, "contentType" => type, "size" => size, "sha256" => digest} = reference
       ) when map_size(reference) == 5 and is_integer(size) and size in 1..@max_attachment_bytes do
    valid_attachment_id?(id) and valid_attachment_text?(filename, 255) and valid_attachment_text?(type, 128) and
      is_binary(digest) and Regex.match?(~r/\A[0-9a-f]{64}\z/, digest)
  end

  defp valid_attachment_reference?(_), do: false

  def valid_attachment_text?(value, limit) do
    is_binary(value) and length(String.to_charlist(value)) in 1..limit and
      not Regex.match?(~r/[\p{Cc}\x{202D}\x{202E}]/u, value)
  end

  defp legacy_message(%{"attachments" => _} = message) do
    message = Map.delete(message, "attachments")
    if message["content"] == "", do: %{message | "content" => "[Attachment]"}, else: message
  end

  defp legacy_message(message), do: message
end
