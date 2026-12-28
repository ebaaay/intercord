defmodule Intercord.Gateway.Member.ChannelMessages do
  @moduledoc """
  Channel messages with replies, edits and deletions, below the community.

  `Intercord.Gateway.Member.Messages` keeps the older `/v1/channels` routes and
  their exact answers. Clients choose these when the community metadata has
  `memberMessageActions`.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberHistory, MemberStore, Typing}
  alias Intercord.Gateway.Member.{Fields, Messages}
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1, valid_content?: 1, strictly_increasing?: 1]
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_sequence Fields.max_sequence()
  @page 50
  @max_changes 100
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
  def announce(result, raw, config, channel, kind) do
    with :create <- kind, {:ok, %{"replay" => false}} <- raw, {:ok, %{"authorId" => member}} <- result do
      Typing.clear({config.origin, config.community, channel}, member)
    end

    changed =
      case result do
        {:ok, _} -> true
        {:error, code} -> not MemberGateway.refusal?(code)
      end

    if changed, do: LiveFeed.publish_message(config.origin, config.community, channel, kind)
    result
  end

  defp checked(channel, next), do: if(valid_id?(channel), do: next.(), else: {:error, 404})

  defp page(conn, config, channel) do
    with {:ok, session} <- bearer(conn),
         {:ok, before, since} <- query(conn.query_string, config, channel),
         command = %{op: "message_page", session: session, channel: channel},
         command = if(before, do: Map.put(command, :before, before), else: command),
         command = if(since, do: Map.put(command, :since, since), else: command),
         {:ok, reply} <- MemberStore.request(command),
         true <- valid_page?(reply, before, since) do
      cursor = reply["nextBefore"] && MemberHistory.encode(reply["nextBefore"], config, channel)
      {:ok, reply |> Map.delete("nextBefore") |> Map.put("nextCursor", cursor)}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  # At most one `cursor` and one `since`, in any order. A page always has 50.
  defp query("", _, _), do: {:ok, nil, nil}

  defp query(query, config, channel) when byte_size(query) <= 512 do
    Enum.reduce_while(String.split(query, "&"), {:ok, nil, nil}, fn
      "cursor=" <> token, {:ok, nil, since} ->
        case MemberHistory.decode(token, config, channel) do
          {:ok, before} -> {:cont, {:ok, before, since}}
          error -> {:halt, error}
        end

      "since=" <> marker, {:ok, before, nil} ->
        if marker =~ @marker,
          do: {:cont, {:ok, before, marker}},
          else: {:halt, {:error, :bad_request}}

      _, _ ->
        {:halt, {:error, :bad_request}}
    end)
  end

  defp query(_, _, _), do: {:error, :bad_request}

  # The worker checks session, permission and author again in its transaction.
  # Asking who is signed in first keeps the content of a stranger unread.
  defp write(conn, config, channel, id, kind) do
    checked(channel, fn ->
      with {:ok, session} <- bearer(conn),
           true <- (is_nil(id) or sequence(id) != nil) || {:error, 404},
           {:ok, %{"active" => true, "member" => member}} <-
             MemberStore.request(%{op: "auth", session: session}),
           {:ok, fields} <- body(conn),
           {:ok, command} <- command(kind, fields, id) do
        raw = MemberStore.request(Map.merge(command, %{session: session, channel: channel}))

        raw
        |> accepted(kind, command, member)
        |> announce(raw, config, channel, kind)
      else
        {:error, _} = error -> error
        _ -> {:error, 503}
      end
    end)
  end

  defp command(:create, fields, nil) do
    {reply_to, fields} = Map.pop(fields, "replyTo", :none)

    # A repeated post answers with the message as it is now.
    with {:ok, command} <- Messages.post_command(fields), command = Map.put(command, :current, true) do
      cond do
        reply_to == :none -> {:ok, command}
        sequence(reply_to) -> {:ok, Map.put(command, :replyTo, reply_to)}
        true -> {:error, 422}
      end
    end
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

  defp accepted({:ok, %{"id" => id, "replay" => replay} = reply}, :delete, %{message: id}, _)
       when map_size(reply) == 2 and is_boolean(replay),
       do: {:ok, :empty}

  defp accepted({:ok, %{"message" => %{"authorId" => member} = message, "replay" => replay} = reply}, kind, command, member)
       when kind != :delete and map_size(reply) == 2 and is_boolean(replay) do
    # A repeated request returns the message as it is now.
    same = message["content"] == command.content or (replay and Map.has_key?(message, "editedAt"))

    expected =
      case kind do
        :create ->
          Enum.map(Map.get(message, "attachments", []), & &1["id"]) == Map.get(command, :attachments, []) and
            message["replyTo"] == command[:replyTo]

        :update ->
          message["id"] == command.message and Map.has_key?(message, "editedAt")
      end

    if valid_message?(message) and same and expected, do: {:ok, message}, else: {:error, 503}
  end

  defp accepted({:error, _} = error, _, _, _), do: error
  defp accepted(_, _, _, _), do: {:error, 503}

  defp valid_page?(
         %{
           "authors" => authors,
           "messages" => messages,
           "nextBefore" => next_before,
           "canManage" => manages,
           "change" => change,
           "updated" => updated,
           "deleted" => deleted,
           "reset" => reset
         } = reply,
         before,
         since
       )
       when map_size(reply) == 8 and is_boolean(manages) and is_list(authors) and is_list(messages) and length(messages) <= @page and
              is_list(updated) and length(updated) <= @max_changes and is_list(deleted) and
              length(deleted) <= @max_changes and is_binary(change) and
              is_boolean(reset) do
    shown = messages ++ updated

    with true <- Enum.all?(shown, &valid_message?/1),
         numbers = Enum.map(messages, &sequence(&1["id"])),
         changed = Enum.map(updated, &sequence(&1["id"])),
         gone = Enum.map(deleted, &sequence/1),
         true <- change =~ @marker and Enum.all?(gone) and Enum.all?([numbers, changed, gone], &strictly_increasing?/1) do
      existing = MapSet.new(numbers ++ changed)

      Enum.uniq(authors) == authors and MapSet.new(authors) == MapSet.new(shown, & &1["authorId"]) and
        MapSet.disjoint?(existing, MapSet.new(gone)) and
        (is_nil(before) or Enum.all?(numbers, &(&1 < before))) and
        (is_nil(next_before) or (length(numbers) == @page and next_before == hd(numbers))) and
        ((not is_nil(since) and not reset) or (updated == [] and deleted == [])) and
        (not is_nil(since) or not reset)
    else
      _ -> false
    end
  end

  defp valid_page?(_, _, _), do: false

  @doc "A message with the optional fields for replies and edits."
  def valid_message?(%{} = message) do
    {extra, message} = Map.split(message, ["editedAt", "replyTo", "parentDeleted"])

    Messages.valid_message?(message) and
      Enum.all?(extra, fn
        {"editedAt", time} -> Messages.valid_time?(time) and time >= message["createdAt"]
        {"replyTo", parent} -> (number = sequence(parent)) != nil and number < sequence(message["id"])
        {"parentDeleted", deleted} -> deleted == true and Map.has_key?(extra, "replyTo")
      end)
  end

  def valid_message?(_), do: false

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
