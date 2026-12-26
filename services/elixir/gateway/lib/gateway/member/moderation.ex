defmodule Intercord.Gateway.Member.Moderation do
  @moduledoc "Member timeouts and kicks."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberStore}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [authority_changed: 2, bearer: 1, body: 1]

  @max_revision Fields.max_revision()

  @impl true
  def dispatch(conn, config, "POST", {:community, "/moderation/timeouts"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- timeout_command(fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_timeout_result?(response, command) do
      authority_changed(config, %{
        member_id: response["member"],
        target_generation: response["generation"],
        until: response["until"],
        revision: response["revision"],
        retry: response["retry"]
      })
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, config, "POST", {:community, "/moderation/kicks"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- kick_command(fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_kick_result?(response, command) do
      authority_changed(config, %{
        member_id: response["member"],
        target_generation: response["generation"],
        revision: response["revision"],
        retry: response["retry"]
      })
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
  def authority_change?("POST", {:community, "/moderation/timeouts"}), do: true
  def authority_change?("POST", {:community, "/moderation/kicks"}), do: true
  def authority_change?(_, _), do: false

  defp timeout_command(
         %{
           "target" => target,
           "target_generation" => generation,
           "duration_seconds" => duration,
           "request_id" => request_id
         } = fields,
         session
       )
       when map_size(fields) == 4 and is_integer(generation) and generation in 1..@max_revision and
              is_integer(duration) and duration in 1..2_419_200 and is_binary(request_id) do
    if timeout_member?(target) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, request_id),
      do:
        {:ok,
         %{
           op: "apply_timeout",
           session: session,
           target: target,
           target_generation: generation,
           duration_seconds: duration,
           request_id: request_id
         }},
      else: {:error, 422}
  end

  defp timeout_command(_, _), do: {:error, 422}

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

  defp kick_command(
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
           op: "kick",
           session: session,
           target: target,
           target_generation: generation,
           request_id: request_id
         }},
      else: {:error, 422}
  end

  defp kick_command(_, _), do: {:error, 422}

  defp valid_kick_result?(
         %{
           "member" => member,
           "generation" => generation,
           "revision" => revision,
           "retry" => retry
         } = response,
         %{target: target, target_generation: expected}
       )
       when map_size(response) == 4 and member == target and is_integer(generation) and
              generation == expected and is_integer(revision) and revision == expected + 1 and
              revision in 1..@max_revision and is_boolean(retry),
       do: true

  defp valid_kick_result?(_, _), do: false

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
