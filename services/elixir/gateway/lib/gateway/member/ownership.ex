defmodule Intercord.Gateway.Member.Ownership do
  @moduledoc "Reading the owner, recipient consent and ownership transfer."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberProof, MemberStore}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_revision Fields.max_revision()

  @impl true
  def dispatch(conn, _, "POST", {:community, "/ownership/transfer"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- transfer_command(fields, session),
         {:ok, %{"member" => member, "revision" => revision, "retry" => retry}}
         when is_binary(member) and is_integer(revision) and is_boolean(retry) <-
           MemberStore.request(command) do
      {:ok, %{member_id: member, revision: revision, retry: retry}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "POST", {:community, "/ownership/consent"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- consent_command(fields, session),
         {:ok, %{"member" => member, "generation" => generation, "revision" => revision}}
         when is_binary(member) and is_integer(generation) and is_integer(revision) <-
           MemberStore.request(command),
         true <-
           MemberProof.member?(member) and generation in 1..@max_revision and
             revision == command.revision do
      {:ok, %{member_id: member, target_generation: generation, revision: revision}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "GET", {:community, "/ownership"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"owner" => owner, "revision" => revision, "targets" => targets}}
         when is_binary(owner) and is_integer(revision) and is_list(targets) <-
           MemberStore.request(%{op: "ownership", session: session}),
         true <-
           MemberProof.member?(owner) and revision in 0..@max_revision and
             valid_ownership_targets?(targets, owner) do
      {:ok, %{owner: owner, revision: revision, targets: targets}}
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
      {"POST", {:community, "/ownership/transfer"}, :ends_voice},
      {"POST", {:community, "/ownership/consent"}, :keeps_voice}
    ]
  end

  defp consent_command(%{"revision" => revision} = fields, session)
       when map_size(fields) == 1 and is_integer(revision) and revision in 0..@max_revision,
       do: {:ok, %{op: "consent_ownership", session: session, revision: revision}}

  defp consent_command(_, _), do: {:error, 422}

  # The request ID finds a completed transfer again after a lost reply. Clients
  # that do not send one can repeat a transfer only within the same session.
  defp transfer_command(%{"request_id" => request_id} = fields, session)
       when is_binary(request_id) do
    with true <- Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, request_id),
         {:ok, command} <- transfer_command(Map.delete(fields, "request_id"), session) do
      {:ok, Map.put(command, :request_id, request_id)}
    else
      _ -> {:error, 422}
    end
  end

  defp transfer_command(
         %{"target" => target, "target_generation" => generation, "revision" => revision} =
           fields,
         session
       )
       when map_size(fields) == 3 and is_binary(target) and is_integer(generation) and
              is_integer(revision) and generation in 1..@max_revision and
              revision in 0..@max_revision do
    if Regex.match?(~r/\Am_[A-Za-z0-9_-]{43}\z/, target),
      do:
        {:ok,
         %{
           op: "transfer_ownership",
           session: session,
           target: target,
           target_generation: generation,
           revision: revision
         }},
      else: {:error, 422}
  end

  defp transfer_command(_, _), do: {:error, 422}

  defp valid_ownership_targets?(targets, owner) when length(targets) <= 256 do
    Enum.all?(targets, fn
      %{"member" => member, "generation" => generation} = target
      when map_size(target) == 2 and is_binary(member) and is_integer(generation) and
             generation in 1..@max_revision ->
        member != owner and MemberProof.member?(member)

      _ ->
        false
    end)
  end

  defp valid_ownership_targets?(_, _), do: false
end
