defmodule Intercord.Gateway.Member.Reactions do
  @moduledoc """
  Reactions to channel messages.

  Clients choose these routes when the community metadata has
  `memberMessageReactions`. An emoji in a path is percent-encoded UTF-8, as in
  Discord's API. The worker decides which emoji exist. This file checks only the
  form, so that an emoji which is newer than the gateway still works.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberProof, MemberStore}
  alias Intercord.Gateway.Member.ChannelMessages
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1, strictly_increasing?: 1]
  import Intercord.Gateway.MemberGateway, only: [bearer: 1, body: 1]

  @max_emoji 20
  @max_emoji_bytes 64
  @page 100
  @max_count 9_007_199_254_740_991

  @doc "Whether this module serves a path below `/channels/`."
  def path?(path), do: Regex.match?(~r/\A[^\/]+\/messages\/[^\/]+\/reactions(\/|\z)/, path)

  @impl true
  def dispatch(conn, _config, "GET", {:community, "/channels/" <> path}) do
    with [channel, "messages", id, "reactions", emoji] <- String.split(path, "/"),
         {:ok, target} <- target(conn, channel, id),
         {:ok, emoji} <- emoji(emoji),
         {:ok, page} <- page(conn.query_string),
         command = Map.merge(target, %{op: "reactors", emoji: emoji}),
         {:ok, reply} <- MemberStore.request(Map.merge(command, page)),
         true <- valid_members?(reply, page) do
      {:ok, reply}
    else
      {:error, _} = error -> error
      path when is_list(path) -> {:error, 404}
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, method, {:community, "/channels/" <> path}) when method in ~w(PUT DELETE) do
    with [channel, "messages", id, "reactions" | rest] <- String.split(path, "/"),
         {:ok, target} <- target(conn, channel, id),
         {:ok, command} <- command(conn, method, rest) do
      target
      |> Map.merge(command)
      |> MemberStore.request()
      |> accepted()
      |> announce(config, channel)
    else
      {:error, _} = error -> error
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, "/channels/" <> path}), do: length(String.split(path, "/")) == 5
  def query?(_, _), do: false

  @impl true
  def changes do
    reactions = "/channels/:id/messages/:id/reactions"

    [
      {"PUT", {:community, reactions <> "/:id/@me"}, :keeps_voice},
      {"DELETE", {:community, reactions <> "/:id/@me"}, :keeps_voice},
      {"DELETE", {:community, reactions <> "/:id/:id"}, :keeps_voice},
      {"DELETE", {:community, reactions <> "/:id"}, :keeps_voice},
      {"DELETE", {:community, reactions}, :keeps_voice}
    ]
  end

  @doc "At most 20 emoji below a message, each once and with a count."
  def valid_list?(reactions) when is_list(reactions) and length(reactions) <= @max_emoji do
    Enum.all?(reactions, fn
      %{"emoji" => emoji, "count" => count, "me" => me} = entry ->
        map_size(entry) == 3 and valid_emoji?(emoji) and is_integer(count) and count in 1..@max_count and
          is_boolean(me)

      _ ->
        false
    end) and Enum.uniq_by(reactions, & &1["emoji"]) == reactions
  end

  def valid_list?(_), do: false

  @doc """
  Whether text has the form of one emoji. Apart from the digits, `#` and `*` of
  keycaps it has no ASCII characters.
  """
  def valid_emoji?(emoji) do
    is_binary(emoji) and byte_size(emoji) in 1..@max_emoji_bytes and String.valid?(emoji) and
      not Regex.match?(~r/[^0-9#*\x{80}-\x{10FFFF}]|[\p{Cc}\p{Z}]/u, emoji) and
      Regex.match?(~r/[^\x00-\x7F]/, emoji) and String.length(emoji) == 1
  end

  defp target(conn, channel, id) do
    with {:ok, session} <- bearer(conn),
         true <- valid_id?(channel) and ChannelMessages.message_id?(id) do
      {:ok, %{session: session, channel: channel, message: id}}
    else
      false -> {:error, 404}
      error -> error
    end
  end

  defp emoji(encoded) do
    emoji = URI.decode(encoded)
    if valid_emoji?(emoji), do: {:ok, emoji}, else: {:error, 422}
  rescue
    ArgumentError -> {:error, 422}
  end

  # One's own reaction is there afterwards, or it is not. Asking again changes
  # nothing, so it needs no nonce.
  defp command(_, method, [emoji, "@me"]) do
    with {:ok, emoji} <- emoji(emoji), do: {:ok, %{op: "react", emoji: emoji, reacted: method == "PUT"}}
  end

  defp command(conn, "DELETE", rest) when length(rest) <= 2 do
    with {:ok, of_whom} <- of_whom(rest),
         {:ok, %{"nonce" => nonce} = fields} when map_size(fields) == 1 <- body(conn),
         true <- valid_id?(nonce) do
      {:ok, Map.merge(of_whom, %{op: "reactions_remove", nonce: nonce})}
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  defp command(_, _, _), do: {:error, 404}

  defp of_whom([]), do: {:ok, %{}}
  defp of_whom([emoji]), do: with({:ok, emoji} <- emoji(emoji), do: {:ok, %{emoji: emoji}})

  defp of_whom([emoji, member]) do
    with {:ok, emoji} <- emoji(emoji) do
      if MemberProof.member?(member), do: {:ok, %{emoji: emoji, member: member}}, else: {:error, 422}
    end
  end

  # At most one `after`: the last member of the page before.
  defp page(""), do: {:ok, %{}}

  defp page("after=" <> member),
    do: if(MemberProof.member?(member), do: {:ok, %{after: member}}, else: {:error, :bad_request})

  defp page(_), do: {:error, :bad_request}

  defp valid_members?(%{"members" => members, "more" => more} = reply, page) when map_size(reply) == 2 and is_list(members) do
    is_boolean(more) and length(members) <= @page and (not more or length(members) == @page) and
      Enum.all?(members, &MemberProof.member?/1) and strictly_increasing?([page[:after] || "" | members])
  end

  defp valid_members?(_, _), do: false

  defp accepted({:ok, %{"changed" => changed, "reactions" => reactions} = reply}) when map_size(reply) == 2 and is_boolean(changed),
    do: if(valid_list?(reactions), do: {:ok, changed, %{reactions: reactions}}, else: {:error, 503})

  defp accepted({:error, _} = error), do: error
  defp accepted(_), do: {:error, 503}

  # A worker retry may have found an earlier commit of this request. The worker
  # signals a possible change then, so only a known no-op stays quiet.
  defp announce({:ok, false, data}, _, _), do: {:ok, data}
  defp announce({:ok, true, data}, config, channel), do: ChannelMessages.announce({:ok, data}, config, channel, :update)
  defp announce(error, config, channel), do: ChannelMessages.announce(error, config, channel, :update)
end
