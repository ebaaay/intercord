defmodule Intercord.Gateway.Member.ChannelMessages do
  @moduledoc """
  Channel messages with replies, edits and deletions, below the community.

  `Intercord.Gateway.Member.Messages` keeps the older `/v1/channels` routes and
  their exact answers. Clients choose these when the community metadata has
  `memberMessageActions`.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{CommunityIcon, LinkCards, LiveFeed, MemberGateway, MemberHistory, MemberStore, UnreadFeed}
  alias Intercord.Gateway.Member.{CommunityText, Directory, Fields, Forum, Mentions, Messages, Polls, Reactions, Stickers}
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1, valid_content?: 1, strictly_increasing?: 1]
  import MemberGateway, only: [bearer: 1, body: 1]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  @max_sequence Fields.max_sequence()
  @page 50
  @limit ~r/\A(?:[1-9]|[1-4][0-9]|50)\z/
  @max_changes 100
  # What the worker stores, as in services/media.
  @max_side 16_384
  @max_pixels 40_000_000
  @max_url 2048
  @card_url ~r{\Ahttps://[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:[/?#\\][^\s<>]*)?\z}u
  # The worker's marker of the last change. Only the worker reads it.
  @marker ~r/\A[0-9a-f.]{1,64}\z/

  @impl true
  def dispatch(conn, config, method, {:community, "/channels/" <> path}) do
    case {method, String.split(path, "/")} do
      {"GET", [channel, "messages"]} -> checked(channel, fn -> page(conn, config, channel) end)
      {"POST", [channel, "messages"]} -> write(conn, config, channel, nil, :create)
      {"PATCH", [channel, "messages", id]} -> write(conn, config, channel, id, :update)
      {"DELETE", [channel, "messages", id]} -> write(conn, config, channel, id, :delete)
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, path}), do: Regex.match?(~r/\A\/channels\/[^\/]+\/messages\z/, path)
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"POST", {:community, "/channels/:id/messages"}, :keeps_voice},
      {"PATCH", {:community, "/channels/:id/messages/:id"}, :keeps_voice},
      {"DELETE", {:community, "/channels/:id/messages/:id"}, :keeps_voice}
    ]
  end

  @doc """
  Tell clients that watch the channel that its messages changed. After an
  unclear answer the change may have been saved, so they are told as well.
  """
  def announce(result, config, channel, kind) do
    changed =
      case result do
        {:ok, _} -> true
        {:error, code} -> not MemberGateway.refusal?(code)
      end

    if changed, do: LiveFeed.publish_message(config.origin, config.community, channel, kind)

    with :create <- kind, {:ok, %{"id" => id, "authorId" => author, "createdAt" => created_at}} <- result,
         do: UnreadFeed.publish({config.origin, config.community}, channel, id, author, created_at)

    result
  end

  defp checked(channel, next), do: if(valid_id?(channel), do: next.(), else: {:error, 404})

  defp page(conn, config, channel) do
    with {:ok, session} <- bearer(conn),
         {:ok, asked} <- query(conn.query_string, config, channel),
         :ok <- pins_available(asked[:with] || []),
         :ok <- Polls.available("polls" in (asked[:with] || [])),
         :ok <- Mentions.available(MemberStore.message_mentions?(), "mentions" in (asked[:with] || [])),
         :ok <- Mentions.available(MemberStore.message_threads?(), "threads" in (asked[:with] || [])),
         :ok <- Mentions.available(MemberStore.link_previews?(), "embeds" in (asked[:with] || [])),
         :ok <- Mentions.available(MemberStore.message_window?(), window?(asked)),
         :ok <- Mentions.available(MemberStore.attachment_dimensions?(), "dimensions" in (asked[:with] || [])),
         :ok <- Mentions.available(MemberStore.message_stickers?(), "stickers" in (asked[:with] || [])),
         command = Map.merge(command(asked), %{session: session, channel: channel}),
         {:ok, reply} <- MemberStore.request(command),
         reply = without_bad_cards(reply, asked[:with] || []),
         true <- valid_page?(reply, asked) do
      {cursors, page} = Map.split(reply, ["nextBefore", "nextAfter"])

      {:ok,
       Enum.reduce(cursors, page, fn {name, sequence}, page ->
         cursor = sequence && MemberHistory.encode(sequence, config, channel)
         Map.put(page, if(name == "nextBefore", do: "nextCursor", else: "newerCursor"), cursor)
       end)}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  # A page around one message, or of the messages after a cursor.
  defp window?(asked), do: is_map_key(asked, :around) or is_map_key(asked, :after)

  defp command(asked) do
    if window?(asked) do
      {from, asked} = Map.split(asked, [:around, :after])
      Map.merge(%{limit: @page}, asked) |> Map.merge(%{op: "message_window", from: from})
    else
      Map.put(asked, :op, "message_page")
    end
  end

  # At most one each of `since`, `with` and either `cursor`, `after` or
  # `around`, in any order. A page has up to 50, or up to `limit` with `after`
  # or `around`. `with` names what a page adds to its messages, so that older
  # clients never see a field they do not know.
  defp query("", _, _), do: {:ok, %{}}

  defp query(query, config, channel) when byte_size(query) <= 512 do
    with {:ok, asked} <- fields(query, config, channel) do
      if Enum.count([:before, :after, :around], &is_map_key(asked, &1)) <= 1 and
           (window?(asked) or not is_map_key(asked, :limit)),
         do: {:ok, asked},
         else: {:error, :bad_request}
    end
  end

  defp query(_, _, _), do: {:error, :bad_request}

  defp fields(query, config, channel) do
    Enum.reduce_while(String.split(query, "&"), {:ok, %{}}, fn
      "cursor=" <> token, {:ok, asked} when not is_map_key(asked, :before) ->
        case MemberHistory.decode(token, config, channel) do
          {:ok, before} -> {:cont, {:ok, Map.put(asked, :before, before)}}
          error -> {:halt, error}
        end

      "after=" <> token, {:ok, asked} when not is_map_key(asked, :after) ->
        case MemberHistory.decode(token, config, channel) do
          {:ok, sequence} -> {:cont, {:ok, Map.put(asked, :after, sequence)}}
          error -> {:halt, error}
        end

      "around=" <> id, {:ok, asked} when not is_map_key(asked, :around) ->
        if sequence(id),
          do: {:cont, {:ok, Map.put(asked, :around, id)}},
          else: {:halt, {:error, :bad_request}}

      "limit=" <> limit, {:ok, asked} when not is_map_key(asked, :limit) ->
        if limit =~ @limit,
          do: {:cont, {:ok, Map.put(asked, :limit, String.to_integer(limit))}},
          else: {:halt, {:error, :bad_request}}

      "since=" <> marker, {:ok, asked} when not is_map_key(asked, :since) ->
        if marker =~ @marker,
          do: {:cont, {:ok, Map.put(asked, :since, marker)}},
          else: {:halt, {:error, :bad_request}}

      "with=" <> value, {:ok, asked} when not is_map_key(asked, :with) ->
        extras = value |> URI.decode() |> String.split(",")
        if Enum.all?(extras, &(&1 in ~w(reactions pins mentions dimensions polls stickers threads embeds))) and Enum.uniq(extras) == extras,
          do: {:cont, {:ok, Map.put(asked, :with, extras)}},
          else: {:halt, {:error, :bad_request}}

      _, _ ->
        {:halt, {:error, :bad_request}}
    end)
  end

  defp pins_available(extras) do
    if "pins" in extras, do: Directory.pins_available(), else: :ok
  end

  # The worker checks session, permission and author again in its transaction.
  # Asking who is signed in first keeps the content of a stranger unread.
  defp write(conn, config, channel, id, kind) do
    checked(channel, fn ->
      with {:ok, session} <- bearer(conn),
           true <- is_nil(id) or sequence(id) != nil || {:error, 404},
           {:ok, %{"active" => true, "member" => member}} <-
             MemberStore.request(%{op: "auth", session: session}),
           {:ok, fields} <- body(conn),
           {:ok, command} <- command(kind, fields, id) do
        command
        |> Map.merge(%{session: session, channel: channel})
        |> MemberStore.request()
        |> accepted(kind, command, member)
        |> announce(config, channel, kind)
        |> card(config, channel, session)
      else
        {:error, _} = error -> error
        _ -> {:error, 503}
      end
    end)
  end

  defp card({:ok, %{"id" => _} = message} = result, config, channel, session) do
    LinkCards.want(config, channel, message, session)
    result
  end

  defp card(result, _, _, _), do: result

  defp command(:create, fields, nil) do
    {reply_to, fields} = Map.pop(fields, "replyTo", :none)
    {mention_author, fields} = Map.pop(fields, "mentionAuthor", :none)
    {stickers, fields} = Map.pop(fields, "stickers", :none)

    # A repeated post answers with the message as it is now.
    with :ok <- named(stickers),
         {:ok, command} <- Messages.post_command(fields, stickers != :none),
         command = Map.put(command, :current, true),
         command = if(stickers == :none, do: command, else: Map.put(command, :stickers, stickers)) do
      cond do
        reply_to == :none and mention_author == :none -> {:ok, command}
        sequence(reply_to) != nil and mention_author == :none -> {:ok, Map.put(command, :replyTo, reply_to)}
        sequence(reply_to) != nil and is_boolean(mention_author) ->
          with :ok <- Mentions.available(MemberStore.message_mentions?(), true),
            do: {:ok, Map.merge(command, %{replyTo: reply_to, mentionAuthor: mention_author})}
        true -> {:error, 422}
      end
    end
  end

  # A client that knows stickers asks for them, as a page does.
  defp command(:update, %{"with" => ["stickers"]} = fields, id) do
    with {:ok, command} <- command(:update, Map.delete(fields, "with"), id),
         :ok <- Mentions.available(MemberStore.message_stickers?(), true),
         do: {:ok, Map.put(command, :stickers, true)}
  end

  # Only the worker knows whether the message has files, which allow no text.
  defp command(:update, %{"content" => content, "nonce" => nonce} = fields, id) when map_size(fields) == 2 do
    if valid_id?(nonce) and (content == "" or valid_content?(content)),
      do: {:ok, %{op: "message_edit", message: id, nonce: nonce, content: content}},
      else: {:error, 422}
  end

  defp command(:delete, %{"nonce" => nonce} = fields, id) when map_size(fields) == 1 do
    if valid_id?(nonce),
      do: {:ok, %{op: "message_delete", message: id, nonce: nonce}},
      else: {:error, 422}
  end

  defp command(_, _, _), do: {:error, 422}

  # One to three different stickers. The worker knows which ones there are.
  defp named(:none), do: :ok

  defp named(ids) when is_list(ids) and length(ids) in 1..3 do
    if Enum.all?(ids, &snowflake?/1) and Enum.uniq(ids) == ids,
      do: Mentions.available(MemberStore.message_stickers?(), true),
      else: {:error, 422}
  end

  defp named(_), do: {:error, 422}

  defp accepted({:ok, %{"id" => id, "replay" => replay} = reply}, :delete, %{message: id}, _)
       when map_size(reply) == 2 and is_boolean(replay),
       do: {:ok, :empty}

  defp accepted({:ok, %{"message" => %{"authorId" => member} = message, "replay" => replay} = reply}, kind, command, member)
       when kind != :delete and map_size(reply) == 2 and is_boolean(replay) do
    # A repeated request returns the message as it is now.
    same =
      message["content"] == command.content or (replay and Map.has_key?(message, "editedAt")) or
        # The worker takes a text that is only the names of the stickers for none.
        (message["content"] == "" and is_map_key(command, :stickers) and
           Stickers.names(message["stickers"]) == command.content)

    expected =
      valid_with_stickers?(message, is_map_key(command, :stickers)) and
        case kind do
          :create ->
            Enum.map(Map.get(message, "stickers", []), & &1["id"]) == Map.get(command, :stickers, []) and
              Enum.map(Map.get(message, "attachments", []), & &1["id"]) == Map.get(command, :attachments, []) and
              message["replyTo"] == command[:replyTo]

          :update ->
            message["id"] == command.message and Map.has_key?(message, "editedAt")
        end

    if same and expected, do: {:ok, message}, else: {:error, 503}
  end

  defp accepted({:error, _} = error, _, _, _), do: error
  defp accepted(_, _, _, _), do: {:error, 503}

  defp valid_page?(reply, asked) do
    {cursors, fields} = Map.split(reply, ["nextBefore", "nextAfter"])
    {capabilities, fields} = Map.split(fields, ["canPin", "canPoll"])
    extras = asked[:with] || []

    cursors? =
      case asked do
        %{around: _} -> map_size(cursors) == 2
        %{after: _} -> is_map_key(cursors, "nextAfter") and map_size(cursors) == 1
        _ -> is_map_key(cursors, "nextBefore") and map_size(cursors) == 1
      end

    capabilities? =
      Enum.all?([{"canPin", "pins"}, {"canPoll", "polls"}], fn {key, name} ->
        case Map.fetch(capabilities, key) do
          {:ok, value} -> name in extras and is_boolean(value)
          :error -> name not in extras
        end
      end)

    cursors? and capabilities? and valid_page_fields?(fields, cursors, asked)
  end

  defp valid_page_fields?(
         %{
           "authors" => authors,
           "messages" => messages,
           "canManage" => manages,
           "change" => change,
           "updated" => updated,
           "deleted" => deleted,
           "reset" => reset
         } = fields,
         cursors,
         asked
       )
       when map_size(fields) == 7 and is_boolean(manages) and is_list(authors) and is_list(messages) and length(messages) <= @page and
              is_list(updated) and length(updated) <= @max_changes and is_list(deleted) and
              length(deleted) <= @max_changes and is_binary(change) and
              is_boolean(reset) do
    shown = messages ++ updated
    since = asked[:since]
    extras = asked[:with] || []
    next_before = cursors["nextBefore"]
    next_after = cursors["nextAfter"]

    with true <- Enum.all?(shown, &valid_row?(&1, extras)),
         numbers = Enum.map(messages, &sequence(&1["id"])),
         changed = Enum.map(updated, &sequence(&1["id"])),
         gone = Enum.map(deleted, &sequence/1),
         true <- change =~ @marker and Enum.all?(gone) and Enum.all?([numbers, changed, gone], &strictly_increasing?/1) do
      existing = MapSet.new(numbers ++ changed)

      Enum.uniq(authors) == authors and MapSet.new(authors) == MapSet.new(shown, & &1["authorId"]) and
        MapSet.disjoint?(existing, MapSet.new(gone)) and
        length(numbers) <= Map.get(asked, :limit, @page) and
        Enum.all?(numbers, &(&1 < Map.get(asked, :before, @max_sequence + 1) and &1 > Map.get(asked, :after, 0))) and
        (not is_map_key(asked, :around) or sequence(asked.around) in numbers) and
        (is_nil(next_before) or (numbers != [] and next_before === hd(numbers))) and
        (is_nil(next_after) or (numbers != [] and next_after === List.last(numbers))) and
        ((not is_nil(since) and not reset) or (updated == [] and deleted == [])) and
        (not is_nil(since) or not reset)
    else
      _ -> false
    end
  end

  defp valid_page_fields?(_, _, _), do: false

  # Only stickers leave a message without a text or a file.
  @doc "As `valid_message?/1`, for a message that may have stickers if they were `asked` for."
  def valid_with_stickers?(%{"stickers" => stickers} = message, asked) do
    message = Map.delete(message, "stickers")
    message = if message["content"] == "", do: %{message | "content" => "-"}, else: message
    asked and Stickers.sent?(stickers) and valid_message?(message)
  end

  def valid_with_stickers?(message, _), do: valid_message?(message)

  # A message carries extensions only when requested and present.
  defp valid_row?(%{} = message, extras) do
    {extensions, message} = Map.split(message, ["reactions", "pinned", "mentions", "poll", "thread", "embeds"])

    Enum.all?(extensions, fn
      {"reactions", reactions} -> "reactions" in extras and reactions != [] and Reactions.valid_list?(reactions)
      {"pinned", pinned} -> "pins" in extras and pinned === true
      {"mentions", mentions} -> "mentions" in extras and Mentions.valid?(mentions)
      {"poll", poll} -> "polls" in extras and Polls.valid?(poll)
      {"embeds", embeds} -> valid_embeds?(embeds, extras)
      {"thread", thread} -> "threads" in extras and Forum.started_from?(thread, message["id"])
    end) and
      valid_with_stickers?(
        if("dimensions" in extras, do: without_dimensions(message), else: message),
        "stickers" in extras
      )
  end

  defp valid_row?(_, _), do: false

  # A card is a nicety. One that is wrong here leaves its message with the plain
  # link, because nobody may close a page for everybody with a link.
  defp without_bad_cards(%{} = reply, extras) do
    plain = fn
      %{"embeds" => embeds} = message -> if valid_embeds?(embeds, extras), do: message, else: Map.delete(message, "embeds")
      message -> message
    end

    Map.new(reply, fn
      {list, messages} when list in ["messages", "updated"] and is_list(messages) -> {list, Enum.map(messages, plain)}
      field -> field
    end)
  end

  defp without_bad_cards(reply, _), do: reply

  defp valid_embeds?([embed], extras), do: "embeds" in extras and valid_embed?(embed)
  defp valid_embeds?(_, _), do: false

  # The worker takes a card only from this host. A mistake there must not become a
  # link of another kind in a client.
  defp valid_embed?(%{"type" => "link", "url" => url} = embed) do
    {thumbnail, texts} = embed |> Map.drop(["type", "url"]) |> Map.pop("thumbnail", :none)

    is_binary(url) and byte_size(url) <= @max_url and url =~ @card_url and texts != %{} and valid_thumbnail?(thumbnail) and
      Enum.all?(texts, fn
        {"title", title} -> CommunityText.showable?(title, 256)
        {"description", description} -> CommunityText.showable?(description, 512)
        {"provider", %{"name" => name} = provider} -> map_size(provider) == 1 and CommunityText.showable?(name, 100)
        _ -> false
      end)
  end

  defp valid_embed?(_), do: false

  # It names a picture of this host, and never an address.
  defp valid_thumbnail?(:none), do: true

  defp valid_thumbnail?(%{"hash" => hash, "width" => width, "height" => height} = thumbnail),
    do: map_size(thumbnail) == 3 and CommunityIcon.hash?(hash) and width in 1..128 and height in 1..128

  defp valid_thumbnail?(_), do: false

  # Wrong ones stay, and then the message has a field too many.
  defp without_dimensions(%{"attachments" => files} = message) when is_list(files) do
    plain = fn
      %{"width" => width, "height" => height} = file
      when is_integer(width) and width in 1..@max_side and is_integer(height) and height in 1..@max_side and
             width * height <= @max_pixels ->
        Map.drop(file, ["width", "height"])

      file ->
        file
    end

    %{message | "attachments" => Enum.map(files, plain)}
  end

  defp without_dimensions(message), do: message

  @doc "A message with the optional fields for replies and edits."
  def valid_message?(%{} = message) do
    {extra, message} = Map.split(message, ["editedAt", "replyTo", "parentDeleted"])

    id = sequence(message["id"])

    not is_nil(id) and Messages.valid_message?(message) and
      Enum.all?(extra, fn
        {"editedAt", time} -> Messages.valid_time?(time) and time >= message["createdAt"]
        {"replyTo", parent} -> (number = sequence(parent)) != nil and number < id
        {"parentDeleted", deleted} -> deleted == true and Map.has_key?(extra, "replyTo")
      end)
  end

  def valid_message?(_), do: false

  @doc "Whether text is the ID of a channel message."
  def message_id?(id), do: sequence(id) != nil

  defp sequence("msg-" <> digits) do
    with true <- Regex.match?(~r/\A[1-9][0-9]{0,18}\z/, digits),
         number when number <= @max_sequence <- String.to_integer(digits) do
      number
    else
      _ -> nil
    end
  end

  defp sequence(_), do: nil
end
