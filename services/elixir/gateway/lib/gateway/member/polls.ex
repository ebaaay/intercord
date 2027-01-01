defmodule Intercord.Gateway.Member.Polls do
  @moduledoc "Member poll creation, voting and closure."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberProof, MemberStore, RequestBody}
  alias Intercord.Gateway.Member.{ChannelMessages, Fields, Messages, Reactions}
  import MemberGateway, only: [bearer: 1, body: 2]

  @max_count Fields.max_sequence()

  def path?(path), do: Regex.match?(~r/\A[^\/]+\/polls(\/|\z)/, path)

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"POST", {:community, "/channels/:id/polls"}, :keeps_voice},
      {"PUT", {:community, "/channels/:id/polls/:id/vote"}, :keeps_voice},
      {"POST", {:community, "/channels/:id/polls/:id/end"}, :keeps_voice}
    ]
  end

  @impl true
  def dispatch(conn, config, method, {:community, "/channels/" <> path}) do
    case {method, String.split(path, "/")} do
      {"POST", [channel, "polls"]} -> create(conn, config, channel)
      {"PUT", [channel, "polls", id, "vote"]} -> update(conn, config, channel, id, "poll_vote")
      {"POST", [channel, "polls", id, "end"]} -> update(conn, config, channel, id, "poll_end")
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  def available(false), do: :ok

  def available(true) do
    case MemberStore.polls?() do
      true -> :ok
      false -> {:error, 404}
      :unknown -> {:error, :not_sent}
    end
  end

  defp create(conn, config, channel) do
    with {:ok, session} <- bearer(conn),
         true <- Fields.valid_id?(channel) || {:error, 404},
         :ok <- available(true),
         {:ok, member} <- active_member(session),
         {:ok, fields} <- body(conn, 16_384),
         {:ok, fields} <- creation(fields) do
      Map.merge(fields, %{op: "poll_create", session: session, channel: channel})
      |> MemberStore.request()
      |> created(fields, member)
      |> ChannelMessages.announce(config, channel, :create)
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp active_member(session) do
    case MemberStore.request(%{op: "auth", session: session}) do
      {:ok,
       %{
         "active" => true,
         "member" => member,
         "revision" => revision,
         "expires" => expires,
         "sign_in" => sign_in
       } = reply}
      when map_size(reply) == 5 ->
        if MemberProof.member?(member) and is_integer(revision) and revision > 0 and
             is_integer(expires) and expires > 0 and is_binary(sign_in) and
             Regex.match?(~r/\A[0-9a-f]{64}\z/, sign_in),
           do: {:ok, member},
           else: {:error, 503}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  defp creation(%{"nonce" => nonce, "question" => question, "answers" => answers} = fields) do
    {multiple, fields} = Map.pop(fields, "multiple", false)
    {hours, fields} = Map.pop(fields, "hours", 24)

    if map_size(fields) == 3 and Fields.valid_id?(nonce) and text?(question, 300) and
         is_list(answers) and length(answers) in 1..10 and Enum.all?(answers, &answer_text?/1) and
         is_boolean(multiple) and is_integer(hours) and hours in 1..768 do
      {:ok,
       %{nonce: nonce, question: question, answers: answers, multiple: multiple, hours: hours}}
    else
      {:error, 422}
    end
  end

  defp creation(_), do: {:error, 422}

  defp created(
         {:ok,
          %{"message" => %{"authorId" => member, "poll" => poll} = message, "replay" => replay} =
            reply},
         fields,
         member
       )
       when map_size(reply) == 2 and is_boolean(replay) do
    base = Map.delete(message, "poll")

    if ChannelMessages.valid_message?(base) and
         (map_size(base) == 4 or
            (replay and map_size(base) == 5 and Map.has_key?(base, "editedAt"))) and
         (base["content"] == fields.question or Map.has_key?(base, "editedAt")) and
         valid?(poll) and poll["question"] == fields.question and
         poll["multiple"] == fields.multiple and
         same_answers?(poll["answers"], fields.answers) and
         duration?(base["createdAt"], poll["endsAt"], fields.hours) and
         (replay or (poll["voters"] == 0 and not poll["ended"])) do
      {:ok, message}
    else
      {:error, 503}
    end
  end

  defp created({:error, _} = error, _, _), do: error
  defp created(_, _, _), do: {:error, 503}

  defp same_answers?(stored, asked) do
    form = &{&1["text"], plain_emoji(&1["emoji"])}
    Enum.map(stored, form) == Enum.map(asked, form)
  end

  @doc """
  An emoji without variation selectors, skin tones and the mark of keycaps. The
  worker stores one spelling of each, which can differ from the one asked for in
  only these.
  """
  def plain_emoji(nil), do: nil
  def plain_emoji(emoji), do: String.replace(emoji, ~r/[\x{20E3}\x{FE0F}\x{1F3FB}-\x{1F3FF}]/u, "")

  defp duration?(created, ends, hours) do
    {:ok, start, 0} = DateTime.from_iso8601(created)
    {:ok, finish, 0} = DateTime.from_iso8601(ends)
    DateTime.diff(finish, start, :millisecond) == hours * 3_600_000
  end

  defp update(conn, config, channel, id, op) do
    with {:ok, session} <- bearer(conn),
         true <- (Fields.valid_id?(channel) and ChannelMessages.message_id?(id)) || {:error, 404},
         :ok <- available(true),
         {:ok, fields} <- update_fields(conn, op) do
      result =
        fields
        |> Map.merge(%{op: op, session: session, channel: channel, message: id})
        |> MemberStore.request()
        |> updated(fields)

      case result do
        {:ok, %{"changed" => true}} ->
          LiveFeed.publish_poll_update(config.origin, config.community, channel)

        {:error, code} ->
          unless MemberGateway.refusal?(code),
            do: LiveFeed.publish_poll_update(config.origin, config.community, channel)

        _ ->
          :ok
      end

      result
    end
  end

  defp update_fields(conn, "poll_vote") do
    with {:ok, %{"answers" => answers} = fields} when map_size(fields) == 1 <- body(conn, 4_096),
         true <-
           is_list(answers) and length(answers) <= 10 and
             Enum.all?(answers, &(is_integer(&1) and &1 in 1..10)) and
             Enum.uniq(answers) == answers do
      {:ok, %{answers: answers}}
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  defp update_fields(conn, "poll_end") do
    case RequestBody.read(conn, 1) do
      {:ok, ""} -> {:ok, %{}}
      _ -> {:error, 400}
    end
  end

  defp updated({:ok, %{"changed" => changed, "poll" => poll} = reply}, fields)
       when map_size(reply) == 2 and is_boolean(changed) do
    if valid?(poll) and expected_update?(poll, fields),
      do: {:ok, reply},
      else: {:error, 503}
  end

  defp updated({:error, _} = error, _), do: error
  defp updated(_, _), do: {:error, 503}

  defp expected_update?(poll, %{answers: ids}) do
    own = for %{"id" => id, "me" => true} <- poll["answers"], do: id
    own == Enum.sort(ids)
  end

  defp expected_update?(poll, %{}), do: poll["ended"]

  @doc "Validate the poll as seen by the requesting member."
  def valid?(
        %{
          "question" => question,
          "answers" => answers,
          "multiple" => multiple,
          "endsAt" => time,
          "ended" => ended,
          "voters" => voters
        } = poll
      )
      when map_size(poll) == 6 and is_boolean(multiple) and is_boolean(ended) and
             is_integer(voters) and voters in 0..@max_count and is_list(answers) and
             length(answers) in 1..10 do
    text?(question, 300) and Messages.valid_time?(time) and time >= "1970-01-01T00:00:00.000Z" and
      Enum.all?(Enum.with_index(answers, 1), &valid_answer?(&1, voters)) and
      valid_counts?(answers, voters, multiple)
  end

  def valid?(_), do: false

  defp valid_answer?({%{"id" => id, "count" => count, "me" => me} = answer, expected}, voters) do
    id === expected and is_integer(count) and count in 0..voters and is_boolean(me) and
      (not me or count > 0) and answer_text?(Map.drop(answer, ["id", "count", "me"]))
  end

  defp valid_answer?(_, _), do: false

  defp valid_counts?(answers, voters, multiple) do
    total = Enum.sum(Enum.map(answers, & &1["count"]))
    own = Enum.count(answers, & &1["me"])
    total in voters..@max_count and (multiple or (total == voters and own <= 1))
  end

  defp answer_text?(%{"text" => text} = answer) when map_size(answer) == 1, do: text?(text, 55)

  defp answer_text?(%{"text" => text, "emoji" => emoji} = answer) when map_size(answer) == 2,
    do: text?(text, 55) and Reactions.valid_emoji?(emoji)

  defp answer_text?(_), do: false

  defp text?(text, max) do
    is_binary(text) and text != "" and text == String.trim(text) and
      not Regex.match?(~r/\p{Cc}/u, text) and length(String.to_charlist(text)) <= max
  end
end
