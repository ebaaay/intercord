defmodule Intercord.Gateway.Member.Forum do
  @moduledoc """
  Forum threads: listing, reading, posting, replying and moderator state.

  A write in a forum sends no live notice. Every connected client would get it, and
  its timing would show activity in forums and private threads they cannot see. In a
  private thread of a text channel only its members and its watchers hear of one. A
  thread that starts from a message changes that message for everybody who reads the
  channel, so they do hear of it.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberProof, MemberStore, ThreadFeed}
  alias Intercord.Gateway.Member.{ChannelMessages, Fields, ForumCursor, Mentions, ThreadMembers}
  import Intercord.Gateway.Member.Fields,
    only: [valid_id?: 1, valid_thread_id?: 1, valid_content?: 1, strictly_increasing?: 1]

  import MemberGateway, only: [bearer: 1, body: 1]

  @max_sequence Fields.max_sequence()

  @page 50

  # Discord's choices for how long a quiet thread stays open.
  @minutes [60, 1_440, 4_320, 10_080]

  # A thread of a text channel says after how many minutes without activity it
  # closes, and from which message it started. Older clients refuse a field that they
  # do not know, so only requests with `autoArchive=true` and `source=true` get them.
  # These are the only parameters of a write.
  @asked %{"autoArchive=true" => "autoArchive", "source=true" => "sourceId"}

  @impl true
  def dispatch(%{query_string: query} = conn, config, method, path) do
    {asked, rest} = query |> String.split("&") |> Enum.split_with(&is_map_key(@asked, &1))

    if Enum.uniq(asked) != asked or (query != "" and ("" in rest or (method != "GET" and rest != []))) do
      {:error, 400}
    else
      with {:ok, response} <- serve(%{conn | query_string: Enum.join(rest, "&")}, config, method, path),
           do: {:ok, without(response, Map.values(Map.drop(@asked, asked)))}
    end
  end

  defp serve(%{query_string: query} = conn, config, "GET", {:community, "/threads/" <> _ = path})
      when query != "" do
    case forum_thread_id(path) do
      thread when is_binary(thread) -> thread_page(conn, config, thread)
      nil -> {:error, 404}
    end
  end

  defp serve(conn, _, "GET", {:community, path}) do
    case forum_thread_id(path) do
      thread when is_binary(thread) ->
        with {:ok, session} <- bearer(conn),
             {:ok, response} <-
               MemberStore.request(%{op: "forum_thread", session: session, thread: thread}),
             true <- valid_forum_thread_response?(response, thread) do
          {:ok, Map.drop(response, ["ok"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end

      nil ->
        if forum_list_path?({:community, path}), do: list_threads(conn, path), else: {:error, 404}
    end
  end

  defp serve(conn, config, "POST", {:community, path}) do
    case forum_post_route(path) do
      {:post, channel} ->
        with {:ok, session} <- bearer(conn),
             {:ok, %{"active" => true, "member" => author} = auth} <-
               MemberStore.request(%{op: "auth", session: session}),
             {:ok, fields} <- body(conn),
             {:ok, command} <- forum_post_command(fields, session, channel),
             :ok <- invitable_known(command),
             :ok <- source_known(command),
             {:ok, response} <- request_post(command, config),
             true <- valid_forum_post_response?(response, command, author) do
          tell_members(config, auth, response["thread"], response["starter"])
          {:ok, Map.drop(response, ["ok", "replay"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end

      {:reply, thread} ->
        with {:ok, session} <- bearer(conn),
             {:ok, %{"active" => true, "member" => author} = auth} <-
               MemberStore.request(%{op: "auth", session: session}),
             {:ok, fields} <- body(conn),
             {:ok, command} <- forum_reply_command(fields, session, thread),
             {:ok, response} <- MemberStore.request(command),
             true <- valid_forum_reply_response?(response, command, author) do
          tell_members(config, auth, response["thread"], response["message"])
          {:ok, Map.drop(response, ["ok", "replay"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end
        |> tell_watchers(config, thread, :create)

      :none ->
        {:error, 404}
    end
  end

  defp serve(conn, config, "PATCH", {:community, path}) do
    case forum_thread_id(path) do
      thread when is_binary(thread) ->
        with {:ok, session} <- bearer(conn),
             {:ok, fields} <- body(conn),
             {:ok, command} <- forum_update_command(fields, session, thread),
             :ok <- invitable_known(command),
             {:ok, response} <- MemberStore.request(command),
             true <- valid_forum_update_response?(response, command) do
          {:ok, Map.drop(response, ["ok", "replay"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end
        |> tell_watchers(config, thread, :update)

      nil ->
        {:error, 404}
    end
  end

  defp serve(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, "/threads/" <> _ = path}), do: forum_thread_id(path) != nil
  def query?("GET", path), do: forum_list_path?(path)
  def query?("POST", {:community, path}), do: forum_post_route(path) != :none
  def query?("PATCH", {:community, path}), do: forum_thread_id(path) != nil
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"POST", {:community, "/forums/:id/threads"}, :keeps_voice},
      {"POST", {:community, "/threads/:id/messages"}, :keeps_voice},
      {"PATCH", {:community, "/threads/:id"}, :keeps_voice}
    ]
  end

  # Only a private thread of a text channel has members.
  defp tell_members(config, %{"sign_in" => sign_in}, %{"invitable" => _} = thread, message) do
    event = {:message, message["id"], message["authorId"]}
    ThreadFeed.publish({config.origin, config.community}, thread["id"], thread["channelId"], sign_in, event)
  end

  defp tell_members(_, _, _, _), do: :ok

  @doc "Whether this is a complete thread that started from the message."
  def started_from?(%{"sourceId" => message} = thread, message), do: valid_forum_thread?(thread)
  def started_from?(_, _), do: false

  @doc """
  Tell sockets that watch this thread that it changed, or may have. Only a private
  thread of a text channel can be watched, so nobody hears of another.
  """
  def tell_watchers(result, config, thread, kind) do
    case result do
      {:ok, _} -> LiveFeed.publish_thread(config.origin, config.community, thread, kind)
      {:error, code} -> unless MemberGateway.refusal?(code), do: LiveFeed.publish_thread(config.origin, config.community, thread, :update)
    end

    result
  end

  defp without(%{"threads" => threads} = response, fields) when is_list(threads),
    do: %{response | "threads" => Enum.map(threads, &without(&1, fields))}

  # The pages of a thread have atoms as keys.
  defp without(%{thread: thread} = page, fields), do: %{page | thread: Map.drop(thread, fields)}
  defp without(%{"thread" => thread} = value, fields), do: %{value | "thread" => Map.drop(thread, fields)}

  defp without(value, _), do: value

  # The cursor names its member, so the session is resolved before the cursor is
  # checked. A cursor for someone else never reaches the thread.
  defp thread_page(conn, config, thread) do
    with {:ok, token} <- ForumCursor.query(conn.query_string),
         {:ok, session} <- bearer(conn),
         {:ok, %{"active" => true, "member" => member}} <-
           MemberStore.request(%{op: "auth", session: session}),
         {:ok, before} <- ForumCursor.decode(token, config, thread, member),
         command = put_optional(%{op: "forum_thread_page", session: session, thread: thread}, :before, before),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_forum_thread_page?(response, thread, before) do
      next = response["nextBefore"]

      {:ok,
       %{
         thread: response["thread"],
         starter: response["starter"],
         messages: response["messages"],
         nextCursor: next && ForumCursor.encode(next, config, thread, member)
       }}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp list_threads(conn, path) do
    with [channel] <-
           Regex.run(~r/\A\/forums\/([A-Za-z0-9_-]{1,128})\/threads\z/, path,
             capture: :all_but_first),
         {:ok, session} <- bearer(conn),
         {:ok, fields} <- forum_list_query(conn.query_string, channel),
         {:ok, response} <- MemberStore.request(Map.merge(fields, %{op: "forum_list", session: session})),
         limit = Map.get(fields, :limit, 20),
         archived = Map.get(fields, :archived, false),
         visibility = Map.get(fields, :visibility, "public"),
         true <- valid_forum_list_response?(response, channel, limit, archived, visibility) do
      {:ok, Map.drop(response, ["ok", "replay"])}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp forum_list_path?({:community, path}),
    do: Regex.match?(~r/\A\/forums\/[A-Za-z0-9_-]{1,128}\/threads\z/, path)

  defp forum_list_path?(_), do: false

  defp forum_list_query(query, channel) do
    with {:ok, fields} <- strict_query(query),
         true <- Map.keys(fields) -- ["tag", "sort", "limit", "archived", "visibility", "cursor"] == [],
         {:ok, tag} <- query_optional_id(fields, "tag"),
         {:ok, sort} <- query_optional_sort(fields),
         {:ok, limit} <- query_limit(fields),
         {:ok, archived} <- query_optional_archived(fields),
         {:ok, visibility} <- optional_visibility(fields, 400),
         {:ok, cursor} <- query_optional_cursor(fields) do
      {:ok,
       %{channel: channel}
       |> put_optional(:tag, tag)
       |> put_optional(:sort, sort)
       |> put_optional(:limit, limit)
       |> put_optional(:archived, archived)
       |> put_optional(:visibility, visibility)
       |> put_optional(:cursor, cursor)}
    else
      _ -> {:error, 400}
    end
  end

  defp strict_query("") do
    {:ok, %{}}
  end

  defp strict_query(query) when is_binary(query) and byte_size(query) <= 2048 do
    pairs = String.split(query, "&", trim: false)

    with true <- Enum.all?(pairs, &(String.split(&1, "=", parts: 2) |> length() == 2)),
         decoded <- Enum.map(pairs, fn pair ->
           [key, value] = String.split(pair, "=", parts: 2)
           {URI.decode_www_form(key), URI.decode_www_form(value)}
         end),
         true <- Enum.all?(decoded, fn {key, _} -> key != "" end),
         keys = Enum.map(decoded, &elem(&1, 0)),
         true <- length(keys) == length(Enum.uniq(keys)) do
      {:ok, Map.new(decoded)}
    else
      _ -> {:error, 400}
    end
  rescue
    URI.Error -> {:error, 400}
  end

  defp strict_query(_), do: {:error, 400}

  defp query_optional_id(fields, key) do
    case Map.fetch(fields, key) do
      :error -> {:ok, nil}
      {:ok, value} when is_binary(value) and byte_size(value) in 1..128 ->
        if Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value), do: {:ok, value}, else: {:error, 400}

      _ -> {:error, 400}
    end
  end

  defp query_optional_sort(fields) do
    case Map.fetch(fields, "sort") do
      :error -> {:ok, nil}
      {:ok, value} when value in ["latest", "created"] -> {:ok, value}
      _ -> {:error, 400}
    end
  end

  defp query_limit(fields) do
    case Map.fetch(fields, "limit") do
      :error -> {:ok, nil}
      {:ok, value} when is_binary(value) ->
        case Integer.parse(value) do
          {limit, ""} when limit in 1..50 -> {:ok, limit}
          _ -> {:error, 400}
        end

      _ -> {:error, 400}
    end
  end

  defp query_optional_archived(fields) do
    case Map.fetch(fields, "archived") do
      :error -> {:ok, nil}
      {:ok, "true"} -> {:ok, true}
      {:ok, "false"} -> {:ok, false}
      _ -> {:error, 400}
    end
  end

  defp optional_visibility(fields, error) do
    case Map.fetch(fields, "visibility") do
      :error -> {:ok, nil}
      {:ok, value} when value in ["public", "private"] -> {:ok, value}
      _ -> {:error, error}
    end
  end

  defp query_optional_cursor(fields) do
    case Map.fetch(fields, "cursor") do
      :error -> {:ok, nil}
      {:ok, value} when is_binary(value) and byte_size(value) in 1..1024 ->
        if Regex.match?(~r/\Avfc1\.[0-9a-f]+\z/, value), do: {:ok, value}, else: {:error, 400}

      _ -> {:error, 400}
    end
  end

  defp put_optional(map, _key, nil), do: map
  defp put_optional(map, key, value), do: Map.put(map, key, value)

  defp forum_post_command(fields, session, channel)
       when is_map(fields) and map_size(fields) in 4..8 do
    with %{"nonce" => nonce, "title" => title, "tags" => tags, "content" => content} <- fields,
         true <-
           Enum.all?(Map.keys(fields), &(&1 in ["nonce", "title", "tags", "content", "visibility", "invitable", "autoArchive", "source"])),
         {:ok, visibility} <- optional_visibility(fields, 422),
         invitable = fields["invitable"],
         true <- not Map.has_key?(fields, "invitable") or (is_boolean(invitable) and visibility == "private"),
         true <- Map.get(fields, "autoArchive", 60) in @minutes,
         # Everybody who reads the channel sees such a thread at its message.
         true <- not Map.has_key?(fields, "source") or (ChannelMessages.message_id?(fields["source"]) and visibility != "private"),
         true <- valid_id?(nonce),
         true <- valid_forum_title?(title),
         true <- is_list(tags) and length(tags) <= 20,
         true <- Enum.all?(tags, &valid_id?/1) and length(tags) == length(Enum.uniq(tags)),
         true <- valid_content?(content) do
      {:ok,
       %{op: "forum_post", session: session, channel: channel, nonce: nonce, title: title,
         tags: tags, content: content}
       |> put_optional(:visibility, visibility)
       |> put_optional(:invitable, invitable)
       |> put_optional(:source, fields["source"])
       |> put_optional(:auto_archive, fields["autoArchive"])}
    else
      _ -> {:error, 422}
    end
  end

  defp forum_post_command(_, _, _), do: {:error, 422}

  # An older worker refuses the field, as this gateway did.
  defp invitable_known(%{invitable: _}) do
    with {:error, 404} <- ThreadMembers.available(), do: {:error, 422}
  end

  defp invitable_known(_), do: :ok

  # So does one that cannot tell readers of the channel about the thread.
  defp source_known(%{source: _}) do
    with {:error, 404} <- Mentions.available(MemberStore.message_threads?(), true), do: {:error, 422}
  end

  defp source_known(_), do: :ok

  defp request_post(%{source: _, channel: channel} = command, config),
    do: command |> MemberStore.request() |> ChannelMessages.announce(config, channel, :update)

  defp request_post(command, _), do: MemberStore.request(command)

  defp forum_reply_command(fields, session, thread)
       when is_map(fields) and map_size(fields) == 2 do
    with %{"nonce" => nonce, "content" => content} <- fields,
         true <- valid_id?(nonce),
         true <- valid_content?(content) do
      {:ok, %{op: "forum_reply", session: session, thread: thread, nonce: nonce, content: content}}
    else
      _ -> {:error, 422}
    end
  end

  defp forum_reply_command(_, _, _), do: {:error, 422}

  defp forum_update_command(fields, session, thread)
       when is_map(fields) and map_size(fields) in 2..6 do
    with %{"nonce" => nonce} <- fields,
         true <- valid_id?(nonce),
         true <- Enum.all?(Map.keys(fields), &(&1 in ["nonce", "pinned", "locked", "archived", "invitable", "autoArchive"])),
         changes = Map.delete(fields, "nonce"),
         true <- changes != %{},
         true <- Map.get(changes, "autoArchive", 60) in @minutes,
         {minutes, changes} = Map.pop(changes, "autoArchive"),
         true <- Enum.all?(changes, fn {_, value} -> is_boolean(value) end) do
      {:ok, %{op: "forum_update", session: session, thread: thread, nonce: nonce}
            |> Map.merge(Map.new(changes, fn {key, value} -> {String.to_atom(key), value} end))
            |> put_optional(:auto_archive, minutes)}
    else
      _ -> {:error, 422}
    end
  end

  defp forum_update_command(_, _, _), do: {:error, 422}

  defp valid_forum_title?(value),
    do: is_binary(value) and String.trim(value) != "" and String.length(value) <= 100 and
      not Enum.any?(String.to_charlist(value), &invalid_forum_character?/1)

  defp invalid_forum_character?(character) when character <= 0x1F or character == 0x7F, do: true
  defp invalid_forum_character?(character) when character in [0x61C, 0x200E, 0x200F], do: true
  defp invalid_forum_character?(character) when character in 0x202A..0x202E, do: true
  defp invalid_forum_character?(character) when character in 0x2066..0x2069, do: true
  defp invalid_forum_character?(character) when character in [0x2028, 0x2029], do: true
  defp invalid_forum_character?(_), do: false

  defp forum_post_route(path) do
    case Regex.run(
           ~r/\A\/forums\/([A-Za-z0-9_-]{1,128})\/threads\z/,
           path,
           capture: :all_but_first
         ) do
      [channel] ->
        {:post, channel}

      nil ->
        case forum_reply_thread_id(path) do
          thread when is_binary(thread) -> {:reply, thread}
          nil -> :none
        end
    end
  end

  defp forum_thread_id(path) do
    case Regex.run(
           ~r/\A\/threads\/(thread-[1-9][0-9]{0,18})\z/,
           path,
           capture: :all_but_first
         ) do
      [thread] -> if valid_thread_id?(thread), do: thread
      nil -> nil
    end
  end

  defp forum_reply_thread_id(path) do
    case Regex.run(
           ~r/\A\/threads\/(thread-[1-9][0-9]{0,18})\/messages\z/,
           path,
           capture: :all_but_first
         ) do
      [thread] -> if valid_thread_id?(thread), do: thread
      nil -> nil
    end
  end

  defp valid_forum_post_response?(
         %{"thread" => thread, "starter" => starter, "replay" => replay} = response,
         command,
         author
       ) do
    map_size(response) == 3 and is_boolean(replay) and
      valid_forum_thread?(thread) and valid_forum_message?(starter) and
      thread["channelId"] == command.channel and thread["authorId"] == author and
      thread["visibility"] == Map.get(command, :visibility, "public") and
      thread["sourceId"] == command[:source] and
      Map.get(command, :invitable, thread["invitable"]) == thread["invitable"] and
      Map.get(command, :auto_archive, thread["autoArchive"]) == thread["autoArchive"] and
      starter["authorId"] == author and starter["id"] == thread["starterId"] and
      starter["content"] == command.content and starter["createdAt"] == thread["createdAt"] and
      thread["title"] == command.title and Enum.sort(thread["tags"]) == Enum.sort(command.tags)
  end

  defp valid_forum_post_response?(_, _, _), do: false

  defp valid_forum_list_response?(
         %{"threads" => threads, "nextCursor" => cursor, "replay" => replay} = response,
         channel,
         limit,
         archived,
         visibility
       ) do
    map_size(response) == 3 and is_boolean(replay) and is_list(threads) and
      length(threads) <= limit and
      Enum.all?(threads, &valid_forum_thread_with_starter?(&1, channel, archived, visibility)) and
      unique_forum_threads?(threads) and valid_forum_cursor?(cursor) and
      (is_nil(cursor) or length(threads) == limit)
  end

  defp valid_forum_list_response?(_, _, _, _, _), do: false

  defp valid_forum_thread_response?(
         %{"thread" => thread, "messages" => messages} = response,
         thread_id
       ) do
    map_size(response) == 2 and valid_forum_thread?(thread) and thread["id"] == thread_id and
      is_list(messages) and length(messages) in 1..200 and
      Enum.all?(messages, &valid_forum_message?/1) and
      valid_forum_message_sequence?(messages) and valid_forum_detail_starter?(thread, hd(messages))
  end

  defp valid_forum_thread_response?(_, _), do: false

  defp valid_forum_thread_page?(
         %{
           "thread" => thread,
           "starter" => starter,
           "messages" => messages,
           "nextBefore" => next
         } = response,
         thread_id,
         before
       ) do
    map_size(response) == 4 and valid_forum_thread?(thread) and thread["id"] == thread_id and
      valid_forum_message?(starter) and valid_forum_detail_starter?(thread, starter) and
      is_list(messages) and length(messages) <= @page and
      Enum.all?(messages, &valid_forum_message?/1) and
      valid_forum_message_sequence?([starter | messages]) and
      (is_nil(before) or Enum.all?(messages, &(forum_message_number(&1["id"]) < before))) and
      (is_nil(next) or
         (length(messages) == @page and next === forum_message_number(hd(messages)["id"])))
  end

  defp valid_forum_thread_page?(_, _, _), do: false

  defp valid_forum_reply_response?(
         %{"thread" => thread, "message" => message, "replay" => replay} = response,
         command,
         author
       ) do
    map_size(response) == 3 and is_boolean(replay) and
      valid_forum_thread?(thread) and valid_forum_message?(message) and
      thread["id"] == command.thread and message["authorId"] == author and
      message["content"] == command.content and message["id"] != thread["starterId"] and
      forum_message_number(message["id"]) > forum_message_number(thread["starterId"])
  end

  defp valid_forum_reply_response?(_, _, _), do: false

  defp valid_forum_update_response?(
         %{"thread" => thread, "replay" => replay} = response,
         command
       ) do
    map_size(response) == 2 and is_boolean(replay) and valid_forum_thread?(thread) and
      thread["id"] == command.thread and
      Enum.all?(
        [pinned: "pinned", locked: "locked", archived: "archived", invitable: "invitable", auto_archive: "autoArchive"],
        fn {key, field} ->
          not Map.has_key?(command, key) or Map.get(thread, field) == Map.get(command, key)
        end
      )
  end

  defp valid_forum_update_response?(_, _), do: false

  defp valid_forum_thread_with_starter?(
         %{"thread" => thread, "starter" => starter} = value,
         channel,
         archived,
         visibility
       ) do
    map_size(value) == 2 and valid_forum_thread?(thread) and valid_forum_message?(starter) and
      thread["channelId"] == channel and thread["archived"] == archived and
      thread["visibility"] == visibility and starter["id"] == thread["starterId"] and
      starter["authorId"] == thread["authorId"] and starter["createdAt"] == thread["createdAt"]
  end

  defp valid_forum_thread_with_starter?(_, _, _, _), do: false

  defp unique_forum_threads?(threads) do
    ids = Enum.map(threads, & &1["thread"]["id"])
    length(ids) == length(Enum.uniq(ids))
  end

  defp valid_forum_detail_starter?(thread, starter) do
    starter["id"] == thread["starterId"] and starter["authorId"] == thread["authorId"] and
      starter["createdAt"] == thread["createdAt"]
  end

  defp valid_forum_message_sequence?(messages) do
    messages
    |> Enum.map(&forum_message_number(&1["id"]))
    |> strictly_increasing?()
  end

  defp forum_message_number(id),
    do: id |> String.replace_prefix("fmsg-", "") |> String.to_integer()

  defp valid_forum_cursor?(nil), do: true

  # The current worker encodes vfc1.<hex> over a 14-byte header; legacy
  # cursors omit the flags byte and use a 13-byte header. Both carry a channel
  # (1..128 bytes), optional tag (0..128 bytes) and thread ID (8..26 bytes),
  # so the payload is 22..296 bytes (44..592 hex characters).
  defp valid_forum_cursor?("vfc1." <> payload) when byte_size(payload) in 44..592 do
    rem(byte_size(payload), 2) == 0 and Regex.match?(~r/\A[0-9a-f]+\z/, payload)
  end

  defp valid_forum_cursor?(_), do: false

  # Threads of text channels have this, except those from before the host's upgrade.
  defp valid_forum_thread?(%{"autoArchive" => minutes} = value) when minutes in @minutes,
    do: valid_forum_thread?(Map.delete(value, "autoArchive"))

  # Only a public thread of a text or announcement channel has this.
  defp valid_forum_thread?(%{"sourceId" => source, "visibility" => "public"} = value),
    do: ChannelMessages.message_id?(source) and valid_forum_thread?(Map.delete(value, "sourceId"))

  # Only a private thread of a text channel has this.
  defp valid_forum_thread?(%{"invitable" => invitable, "visibility" => "private"} = value) when is_boolean(invitable),
    do: valid_forum_thread?(Map.delete(value, "invitable"))

  defp valid_forum_thread?(
         %{
           "id" => id,
           "channelId" => channel,
           "title" => title,
           "authorId" => author,
           "tags" => tags,
           "starterId" => starter,
           "pinned" => pinned,
           "locked" => locked,
           "archived" => archived,
           "visibility" => visibility,
           "createdAt" => created,
           "activityAt" => activity
         } = value
       ) do
    map_size(value) == 12 and valid_thread_id?(id) and valid_id?(channel) and
      valid_forum_title?(title) and MemberProof.member?(author) and is_list(tags) and
      length(tags) <= 20 and Enum.all?(tags, &valid_id?/1) and length(Enum.uniq(tags)) == length(tags) and
      valid_message_id?(starter) and is_boolean(pinned) and is_boolean(locked) and
      is_boolean(archived) and visibility in ["public", "private"] and
      valid_forum_timestamp?(created) and
      valid_forum_timestamp?(activity) and forum_timestamp_before_or_equal?(created, activity)
  end

  defp valid_forum_thread?(_), do: false

  defp valid_forum_message?(
         %{"id" => id, "authorId" => author, "content" => content, "createdAt" => created} =
           value
       ) do
    map_size(value) == 4 and valid_message_id?(id) and MemberProof.member?(author) and
      valid_content?(content) and valid_forum_timestamp?(created)
  end

  defp valid_forum_message?(_), do: false

  defp valid_forum_timestamp?(value) when is_binary(value) do
    Regex.match?(~r/\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\z/, value) and
      match?({:ok, _, 0}, DateTime.from_iso8601(value))
  end

  defp valid_forum_timestamp?(_), do: false

  defp forum_timestamp_before_or_equal?(left, right) do
    with {:ok, left, 0} <- DateTime.from_iso8601(left),
         {:ok, right, 0} <- DateTime.from_iso8601(right) do
      DateTime.compare(left, right) in [:eq, :lt]
    else
      _ -> false
    end
  end

  defp valid_message_id?(value) when is_binary(value) do
    Regex.match?(~r/\Afmsg-[1-9][0-9]{0,18}\z/, value) and
      String.to_integer(String.replace_prefix(value, "fmsg-", "")) <= @max_sequence
  end

  defp valid_message_id?(_), do: false
end
