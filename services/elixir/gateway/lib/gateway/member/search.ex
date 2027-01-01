defmodule Intercord.Gateway.Member.Search do
  @moduledoc "Member search over text and announcement history."
  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberProof, MemberStore, SearchLimit}
  alias Intercord.Gateway.Member.{ChannelMessages, Fields, Mentions}
  import Intercord.Gateway.MemberGateway, only: [bearer: 1, body: 1]

  @route {:community, "/search"}
  @max_time Fields.max_sequence()

  @impl true
  def dispatch(conn, config, "POST", @route) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, fields} <- stickers(fields),
         true <- query?(fields),
         {:ok, member} <- active_member(session),
         :ok <- SearchLimit.take({config.origin, config.community, member}),
         :ok <- available(config),
         {:ok, reply} <-
           MemberStore.request(Map.merge(fields, %{"op" => "search", "session" => session})),
         :ok <- page(reply, fields) do
      {:ok, reply}
    else
      # A refused query and an untrusted reply have different status codes.
      false -> {:error, 422}
      {:error, _} = error -> error
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"POST", @route, :keeps_voice}]

  defp active_member(session) do
    case MemberStore.request(%{op: "auth", session: session}) do
      {:ok, %{"active" => true, "member" => member}} ->
        if MemberProof.member?(member), do: {:ok, member}, else: {:error, 503}

      {:ok, %{"active" => false}} ->
        {:error, 401}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  defp available(config) do
    case MemberStore.request(%{op: "ping"}) do
      {:ok, %{"origin" => origin, "communityId" => id} = ping}
      when origin == config.origin and id == config.community ->
        case Map.fetch(ping, "messageSearch") do
          {:ok, 1} -> :ok
          :error -> {:error, 404}
          _ -> {:error, 503}
        end

      _ ->
        {:error, 503}
    end
  end

  # A client asks as it does for a page of messages.
  defp stickers(%{"with" => ["stickers"]} = fields) do
    with :ok <- Mentions.available(MemberStore.message_stickers?(), true),
         do: {:ok, fields |> Map.delete("with") |> Map.put("stickers", true)}
  end

  defp stickers(%{"stickers" => _}), do: false
  defp stickers(fields), do: {:ok, fields}

  defp query?(fields) do
    (Map.has_key?(fields, "content") or Map.has_key?(fields, "author")) and
      Enum.all?(fields, fn
        {"content", content} ->
          Fields.valid_content?(content) and length(String.to_charlist(content)) <= 1024

        {"author", author} ->
          MemberProof.member?(author)

        {"channel", channel} ->
          Fields.valid_id?(channel)

        {"before", before} ->
          cursor(before) != nil

        {"stickers", asked} ->
          asked

        _ ->
          false
      end)
  end

  defp page(
         %{"messages" => messages, "total" => total, "atLeast" => cut, "next" => next} = page,
         fields
       )
       when map_size(page) == 4 and is_integer(total) and total in 0..2000 and is_boolean(cut) and
              is_list(messages) and length(messages) == min(25, total) do
    before = if Map.has_key?(fields, "before"), do: cursor(fields["before"])
    channel = fields["channel"]
    author = fields["author"]

    with {:ok, last} <- hits(messages, before, {channel, author, is_map_key(fields, "stickers")}, MapSet.new()),
         true <- next?(next, before, last, channel, total, cut) do
      :ok
    else
      _ -> {:error, 503}
    end
  end

  defp page(_, _), do: {:error, 503}

  defp hits([], last, _, _), do: {:ok, last}

  defp hits([%{"channel" => channel, "id" => id} = hit | rest], previous, {wanted, author, stickers} = asked, seen) do
    key = {channel, id}

    with true <- Fields.valid_id?(channel) and (is_nil(wanted) or channel == wanted),
         true <- ChannelMessages.message_id?(id),
         true <- is_nil(author) or hit["authorId"] == author,
         true <- ChannelMessages.valid_with_stickers?(Map.delete(hit, "channel"), stickers),
         {:ok, date, 0} <- DateTime.from_iso8601(hit["createdAt"]),
         at = DateTime.to_unix(date, :millisecond),
         true <- at >= 0,
         order = order(at, channel, id),
         true <- is_nil(previous) or order > previous,
         false <- MapSet.member?(seen, key) do
      hits(rest, order, asked, MapSet.put(seen, key))
    end
  end

  defp hits(_, _, _, _), do: :invalid

  defp next?(nil, _, _, _, total, false), do: total <= 25

  defp next?(next, before, last, wanted, total, cut) when cut or total > 25 do
    with {_, _, channel} = order <- cursor(next),
         true <- is_nil(wanted) or channel == wanted,
         true <- is_nil(before) or order > before do
      if total > 25, do: order == last, else: is_nil(last) or order >= last
    else
      _ -> false
    end
  end

  defp next?(_, _, _, _, _, _), do: false

  defp cursor(%{"at" => at, "channel" => channel, "message" => id} = place)
       when map_size(place) == 3 and is_integer(at) and at in 0..@max_time do
    if Fields.valid_id?(channel) and ChannelMessages.message_id?(id), do: order(at, channel, id)
  end

  defp cursor(_), do: nil

  # The worker sorts time and message number descending, then channel ascending.
  defp order(at, channel, "msg-" <> digits), do: {-at, -String.to_integer(digits), channel}
end
