defmodule Intercord.Gateway.Member.AutoMod do
  @moduledoc "Reads and replaces a community's automatic moderation rules."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.{CommunityText, Fields}
  import MemberGateway, only: [bearer: 1, body: 2]

  @max_revision Fields.max_revision()
  @required ~w(id name enabled trigger_type keyword_filter allow_list exempt_roles exempt_channels)
  @keys @required ++ ~w(mention_total_limit custom_message)
  @blank_word ~r/[\p{Z}\x{ad}\x{34f}\x{61c}\x{115f}-\x{1160}\x{17b4}-\x{17b5}\x{180b}-\x{180f}\x{200b}-\x{200f}\x{202a}-\x{202e}\x{2060}-\x{206f}\x{2800}\x{3164}\x{fe00}-\x{fe0f}\x{feff}\x{ffa0}\x{fff0}-\x{fff8}\x{1bca0}-\x{1bca3}\x{1d173}-\x{1d17a}\x{e0000}-\x{e0fff}]/u
  @annotation ~r/[\x{488}\x{489}\x{1abe}\x{20dd}-\x{20e0}\x{20e2}-\x{20e4}\x{a670}-\x{a672}\x{fff9}-\x{fffb}]/u

  @impl true
  def dispatch(conn, _, "GET", {:community, "/automod"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"revision" => revision, "rules" => rules} = reply} <-
           MemberStore.request(%{op: "automod_rules", session: session}),
         true <- map_size(reply) == 2 and is_integer(revision) and revision in 0..@max_revision,
         true <- (revision != 0 or rules == []) and valid_rules?(rules) do
      {:ok, reply}
    else
      {:error, 422} -> {:error, 404}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "PUT", {:community, "/automod"}) do
    # A stranger's body stays unread, because it can be large.
    with {:ok, session} <- bearer(conn),
         {:ok, %{"active" => true}} <- MemberStore.request(%{op: "auth", session: session}),
         {:ok, fields} <- body(conn, 512 * 1024),
         {:ok, command} <- save(fields, session),
         {:ok, %{"revision" => revision, "retry" => retry} = reply} <-
           MemberStore.request(command),
         true <- map_size(reply) == 2 and is_boolean(retry),
         true <-
           revision === command.revision + 1 or (revision === command.revision and not retry) do
      {:ok, reply}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"PUT", {:community, "/automod"}, :keeps_voice}]

  defp save(%{"revision" => revision, "rules" => rules, "request_id" => id} = fields, session)
       when map_size(fields) == 3 and is_integer(revision) and
              revision in 0..(@max_revision - 1)//1 do
    if Fields.valid_id?(id) and valid_rules?(rules),
      do:
        {:ok,
         %{op: "automod_save", session: session, revision: revision, rules: rules, request_id: id}},
      else: {:error, 422}
  end

  defp save(_, _), do: {:error, 422}

  defp valid_rules?(rules) when is_list(rules) and length(rules) <= 7 do
    Enum.all?(rules, &valid_rule?/1) and
      Enum.count(rules, &(&1["trigger_type"] == 1)) <= 6 and
      Enum.count(rules, &(&1["trigger_type"] == 5)) <= 1 and
      length(Enum.uniq_by(rules, & &1["id"])) == length(rules)
  end

  defp valid_rules?(_), do: false

  defp valid_rule?(rule) when is_map(rule) do
    Enum.all?(@required, &is_map_key(rule, &1)) and
      Enum.all?(Map.keys(rule), &(&1 in @keys)) and
      Fields.valid_id?(rule["id"]) and
      CommunityText.displayable?(rule["name"], CommunityText.max_name()) and
      is_boolean(rule["enabled"]) and trigger?(rule) and
      list?(rule["exempt_roles"], 20, &(&1 != "everyone" and Fields.valid_id?(&1))) and
      list?(rule["exempt_channels"], 50, &Fields.valid_id?/1) and
      (not is_map_key(rule, "custom_message") or valid_message?(rule["custom_message"]))
  end

  defp valid_rule?(_), do: false

  defp trigger?(%{"trigger_type" => 1, "keyword_filter" => words, "allow_list" => allowed} = rule) do
    not is_map_key(rule, "mention_total_limit") and words != [] and
      list?(words, 100, &word?/1) and list?(allowed, 100, &word?/1)
  end

  defp trigger?(%{
         "trigger_type" => 5,
         "keyword_filter" => [],
         "allow_list" => [],
         "mention_total_limit" => n
       }),
       do: is_integer(n) and n in 1..50

  defp trigger?(_), do: false

  defp list?(values, max, check),
    do: is_list(values) and length(values) <= max and Enum.all?(values, check)

  defp word?(word) when is_binary(word) and byte_size(word) in 1..240 do
    length(String.to_charlist(word)) <= 60 and not Regex.match?(~r/\p{Cc}/u, word) and
      word
      |> String.replace_prefix("*", "")
      |> String.replace_suffix("*", "")
      |> String.codepoints()
      |> Enum.any?(&pattern_character?/1)
  end

  defp word?(_), do: false

  # The worker's fold skips blank characters, long compatibility expansions,
  # accents and unattached voicing marks. A pattern needs a character left.
  defp pattern_character?(char) do
    not Regex.match?(@blank_word, char) and
      case :unicode.characters_to_nfkd_list(char) do
        chars when length(chars) <= 4 ->
          Enum.any?(chars, fn cp ->
            :unicode_util.lookup(cp).ccc == 0 and
              not Regex.match?(@annotation, <<cp::utf8>>) and
              not Regex.match?(~r/\p{Z}/u, <<cp::utf8>>)
          end)

        _ ->
          false
      end
  end

  def valid_message?(message), do: CommunityText.displayable?(message, 150)
end
