defmodule Intercord.Gateway.Member.ReadState do
  @moduledoc """
  What the signed-in member has read. No route shows it to anyone else, and the
  only notice goes to the member's own other devices (`ReadFeed`).
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberProof, MemberStore, ReadFeed}
  alias Intercord.Gateway.Member.{Fields, Mentions}
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1]
  import Intercord.Gateway.MemberGateway, only: [bearer: 1, body: 1]

  @route {:community, "/read-state"}
  @max_revision Fields.max_revision()
  @max_sequence Fields.max_sequence()
  @max_channels 200

  @impl true
  def dispatch(conn, _, "GET", @route) do
    with {:ok, session} <- bearer(conn),
         {:ok, mentions} <- mentions_query(conn.query_string),
         :ok <- Mentions.available(MemberStore.mention_counts?(), mentions),
         command = include_mentions(%{op: "read_state", session: session}, mentions),
         {:ok, reply} <- MemberStore.request(command),
         true <- map_size(reply) == 2 and valid_state?(reply, mentions) do
      {:ok, reply}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "POST", @route) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- command(fields, session),
         mentions = command[:mentions] == true,
         :ok <- Mentions.available(MemberStore.mention_counts?(), mentions) do
      case MemberStore.request(command) do
        {:ok, reply} ->
          with {%{"member" => member, "sign_in" => sign_in, "changed" => changed}, state}
                 when is_binary(sign_in) and is_boolean(changed) <-
                 Map.split(reply, ["member", "sign_in", "changed"]),
               true <- not mentions or sign_in =~ ~r/\A[0-9a-f]{64}\z/,
               true <- MemberProof.member?(member) and map_size(state) == 2 and valid_state?(state, mentions) do
            if changed, do: ReadFeed.publish({config.origin, config.community}, member, sign_in)
            {:ok, state}
          else
            _ -> {:error, 503}
          end

        {:error, code} = error ->
          if not Intercord.Gateway.MemberGateway.refusal?(code), do: publish_unclear(config, session)
          error
      end
    else
      {:error, _} = error -> error
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", @route), do: true
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"POST", @route, :keeps_voice}]

  defp publish_unclear(config, session) do
    with {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}} <-
           MemberStore.request(%{op: "auth", session: session}) do
      ReadFeed.publish({config.origin, config.community}, member, sign_in)
    end
  end

  defp mentions_query(""), do: {:ok, false}
  defp mentions_query("mentions=true"), do: {:ok, true}
  defp mentions_query(_), do: {:error, 400}

  defp include_mentions(command, true), do: Map.put(command, :mentions, true)
  defp include_mentions(command, false), do: command

  defp command(%{"mentions" => true} = fields, session) do
    with {:ok, command} <- command(Map.delete(fields, "mentions"), session),
      do: {:ok, include_mentions(command, true)}
  end

  defp command(%{"revision" => revision, "marks" => marks} = fields, session)
       when map_size(fields) == 2 and is_integer(revision) and revision in 0..@max_revision and
              is_list(marks) and length(marks) in 1..@max_channels do
    if Enum.all?(marks, &valid_mark?/1) and unique_channels?(marks),
      do: {:ok, %{op: "mark_read", session: session, revision: revision, marks: marks}},
      else: {:error, 422}
  end

  defp command(_, _), do: {:error, 422}

  defp valid_mark?(%{"channel" => channel, "message" => message, "unread" => unread} = mark),
    do: map_size(mark) == 3 and valid_id?(channel) and message?(message) and is_boolean(unread)

  defp valid_mark?(_), do: false

  # `message` is the newest one that was read, or nil when none was.
  defp valid_state?(%{"revision" => revision, "positions" => positions}, mentions) do
    is_integer(revision) and revision in 0..@max_revision and
      is_list(positions) and length(positions) <= @max_channels and
      (not mentions or revision != 0 or positions == []) and
      valid_positions?(positions, mentions) and unique_channels?(positions)
  end

  defp valid_state?(_, _), do: false

  # Counting may run out of time. A whole bare reply is valid even on opt-in.
  defp valid_positions?(positions, mentions) do
    Enum.all?(positions, &valid_position?(&1, false)) or
      (mentions and Enum.all?(positions, &valid_position?(&1, true)))
  end

  defp valid_position?(%{"mentions" => count} = position, true),
    do: Mentions.count?(count) and valid_position?(Map.delete(position, "mentions"), false)

  defp valid_position?(%{"channel" => channel, "message" => message} = position, false),
    do: map_size(position) == 2 and valid_id?(channel) and (is_nil(message) or message?(message))

  defp valid_position?(_, _), do: false

  defp unique_channels?(entries) do
    channels = Enum.map(entries, & &1["channel"])
    Enum.uniq(channels) == channels
  end

  defp message?("msg-" <> digits),
    do:
      Regex.match?(~r/\A[1-9][0-9]{0,18}\z/, digits) and
        String.to_integer(digits) <= @max_sequence

  defp message?(_), do: false
end
