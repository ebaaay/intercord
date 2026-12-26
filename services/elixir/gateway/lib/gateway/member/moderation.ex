defmodule Intercord.Gateway.Member.Moderation do
  @moduledoc "Member timeouts, their removal, and kicks."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{LiveFeed, MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_revision Fields.max_revision()
  @max_reason 512

  # The same rule as `moderation.rs` in services/storage. Both are tested with
  # services/storage/fixtures/moderation-reasons.json.
  @breaks_text ~r/[\p{Cc}\x{061C}\x{200E}\x{200F}\x{2028}-\x{202E}\x{2066}-\x{2069}]/u
  @visible Regex.compile!(
             "[^\\x{20}\\x{A0}\\x{AD}\\x{34F}\\x{115F}\\x{1160}\\x{1680}\\x{17B4}\\x{17B5}" <>
               "\\x{180B}-\\x{180F}\\x{2000}-\\x{200D}\\x{202F}\\x{205F}-\\x{206F}\\x{2800}" <>
               "\\x{3000}\\x{3164}\\x{FE00}-\\x{FE0F}\\x{FEFF}\\x{FFA0}\\x{E0000}-\\x{E0FFF}]",
             "u"
           )

  @impl true
  def dispatch(conn, _, "POST", {:community, "/moderation/timeouts"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- timeout_command(fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_timeout_result?(response, command) do
      {:ok,
       %{
         member_id: response["member"],
         target_generation: response["generation"],
         until: response["until"],
         revision: response["revision"],
         retry: response["retry"]
       }}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "POST", {:community, "/moderation/timeout-removals"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- member_command("remove_timeout", fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_action_result?(response, command) do
      # It gives rights back, so it ends no voice seat.
      LiveFeed.publish_catalog(config.origin, config.community)

      {:ok,
       %{
         member_id: response["member"],
         target_generation: response["generation"],
         revision: response["revision"],
         retry: response["retry"]
       }}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "POST", {:community, "/moderation/kicks"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- member_command("kick", fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_action_result?(response, command) do
      {:ok,
       %{
         member_id: response["member"],
         target_generation: response["generation"],
         revision: response["revision"],
         retry: response["retry"]
       }}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "GET", {:community, "/moderation/timeouts"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, response} <- MemberStore.request(%{op: "timeouts", session: session}),
         true <- valid_timeout_state?(response) do
      {:ok, %{members: response["members"], timeouts: response["timeouts"]}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes do
    [
      {"POST", {:community, "/moderation/timeouts"}, :ends_voice},
      {"POST", {:community, "/moderation/timeout-removals"}, :keeps_voice},
      {"POST", {:community, "/moderation/kicks"}, :ends_voice}
    ]
  end

  defp timeout_command(%{"duration_seconds" => duration} = fields, session)
       when is_integer(duration) and duration in 1..2_419_200 do
    with {:ok, command} <-
           member_command("apply_timeout", Map.delete(fields, "duration_seconds"), session),
         do: {:ok, Map.put(command, :duration_seconds, duration)}
  end

  defp timeout_command(_, _), do: {:error, 422}

  # What every action on a member names. The reason may be left out.
  defp member_command(op, %{"reason" => reason} = fields, session) do
    with true <- valid_reason?(reason),
         {:ok, command} <- member_command(op, Map.delete(fields, "reason"), session) do
      {:ok, Map.put(command, :reason, reason)}
    else
      _ -> {:error, 422}
    end
  end

  defp member_command(
         op,
         %{"target" => target, "target_generation" => generation, "request_id" => request_id} =
           fields,
         session
       )
       when map_size(fields) == 3 and is_integer(generation) and generation in 1..@max_revision and
              is_binary(request_id) do
    if timeout_member?(target) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, request_id),
      do:
        {:ok,
         %{
           op: op,
           session: session,
           target: target,
           target_generation: generation,
           request_id: request_id
         }},
      else: {:error, 422}
  end

  defp member_command(_, _, _), do: {:error, 422}

  # One line of 1 to 512 characters, with something to see in it.
  defp valid_reason?(reason) do
    is_binary(reason) and String.valid?(reason) and byte_size(reason) <= 4 * @max_reason and
      length(String.to_charlist(reason)) <= @max_reason and
      not Regex.match?(@breaks_text, reason) and Regex.match?(@visible, reason)
  end

  defp valid_timeout_result?(
         %{
           "member" => member,
           "generation" => generation,
           "until" => until,
           "revision" => revision,
           "retry" => retry
         } = response,
         %{target: target, target_generation: expected}
       )
       when map_size(response) == 5 and member == target and generation == expected and
              is_integer(generation) and generation in 1..@max_revision and is_integer(until) and
              until in 1..@max_revision and is_integer(revision) and revision in 0..@max_revision and
              is_boolean(retry),
       do: true

  defp valid_timeout_result?(_, _), do: false

  defp valid_action_result?(
         %{
           "member" => member,
           "generation" => generation,
           "revision" => revision,
           "retry" => retry
         } = response,
         %{op: op, target: target, target_generation: expected}
       )
       when map_size(response) == 4 and member == target and is_integer(generation) and
              generation == expected and is_integer(revision) and revision in 1..@max_revision and
              is_boolean(retry),
       # A kick starts the next generation. Removing a timeout counts its changes.
       do: op != "kick" or revision == expected + 1

  defp valid_action_result?(_, _), do: false

  defp valid_timeout_state?(%{"members" => members, "timeouts" => timeouts} = state)
       when map_size(state) == 2 and is_list(members) and is_list(timeouts) and
              length(members) <= 256 and length(timeouts) <= 256 do
    pairs = Enum.map(members, &timeout_member_pair/1)
    entries = Enum.map(timeouts, &timeout_entry/1)

    with true <- Enum.all?(pairs, &is_tuple/1),
         true <-
           length(Enum.uniq(Enum.map(pairs, fn {member, _generation} -> member end))) ==
             length(members),
         true <- Enum.all?(entries, &is_tuple/1),
         true <-
           length(Enum.uniq(Enum.map(entries, fn {member, _, _, _} -> member end))) ==
             length(entries) do
      active = Map.new(pairs)

      Enum.all?(entries, fn {member, generation, _, _} ->
        Map.get(active, member) == generation
      end)
    else
      _ -> false
    end
  end

  defp valid_timeout_state?(_), do: false

  defp timeout_member_pair(%{"member" => member, "generation" => generation} = entry)
       when map_size(entry) == 2 and is_integer(generation) and generation in 1..@max_revision do
    if timeout_member?(member), do: {member, generation}
  end

  defp timeout_member_pair(_), do: nil

  defp timeout_entry(
         %{
           "member" => member,
           "generation" => generation,
           "until" => until,
           "revision" => revision
         } = entry
       )
       when map_size(entry) == 4 and is_integer(generation) and generation in 1..@max_revision and
              is_integer(until) and until in 1..@max_revision and is_integer(revision) and
              revision in 0..@max_revision do
    if timeout_member?(member), do: {member, generation, until, revision}
  end

  defp timeout_entry(_), do: nil

  defp timeout_member?(member) when is_binary(member),
    do: Regex.match?(~r/\Am_[A-Za-z0-9_-]{43}\z/, member)

  defp timeout_member?(_), do: false
end
