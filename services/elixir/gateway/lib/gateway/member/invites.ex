defmodule Intercord.Gateway.Member.Invites do
  @moduledoc """
  Creating, listing and revoking invites. Joining with one is part of sign-in.

  The code is made here and returned once. The worker gets only its digest, so
  no list, log or database copy can show it again.
  """

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberProof, MemberStore}
  alias Intercord.Gateway.Member.Fields
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_time Fields.max_revision()
  @max_invites 1_000

  @impl true
  def dispatch(conn, _, "GET", {:community, "/invites"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"all" => all, "invites" => invites} = reply}
         when map_size(reply) == 2 and is_boolean(all) and is_list(invites) and
                length(invites) <= @max_invites <-
           MemberStore.request(%{op: "invites", session: session}),
         true <- Enum.all?(invites, &valid_invite?/1) do
      {:ok, %{all: all, invites: Enum.map(invites, &public/1)}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  # If the reply is lost, the same request returns the same invite. While nobody
  # has used it, it gets this new code, because its creator may never have seen
  # the first one. Otherwise the reply has no code.
  def dispatch(conn, _, "POST", {:community, "/invites"}) do
    code = Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)

    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- create_command(fields, session, code),
         {:ok, %{"retry" => retry, "code" => current, "invite" => invite} = reply}
         when map_size(reply) == 3 and is_boolean(retry) and is_boolean(current) <-
           MemberStore.request(command),
         true <- valid_created?(invite, current, retry) do
      {:ok, %{invite: invite && public(invite), code: if(current, do: code), retry: retry}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "POST", {:community, "/invites/revoke"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, %{invite: id} = command} <- revoke_command(fields, session),
         {:ok, %{"invite" => ^id, "retry" => retry} = reply}
         when map_size(reply) == 2 and is_boolean(retry) <- MemberStore.request(command) do
      {:ok, %{id: id, retry: retry}}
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
      {"POST", {:community, "/invites"}, :keeps_voice},
      {"POST", {:community, "/invites/revoke"}, :keeps_voice}
    ]
  end

  defp create_command(
         %{"max_age" => age, "max_uses" => uses, "request_id" => request_id} = fields,
         session,
         code
       )
       when map_size(fields) == 3 and is_integer(age) and age in 60..604_800 and
              is_integer(uses) and uses in 1..1_000 do
    if Fields.valid_id?(request_id),
      do:
        {:ok,
         %{
           op: "invite_create",
           session: session,
           digest: MemberProof.digest(code),
           max_age: age,
           max_uses: uses,
           request_id: request_id
         }},
      else: {:error, 422}
  end

  defp create_command(_, _, _), do: {:error, 422}

  defp revoke_command(%{"id" => id, "request_id" => request_id} = fields, session)
       when map_size(fields) == 2 do
    if invite_id?(id) and Fields.valid_id?(request_id),
      do: {:ok, %{op: "invite_revoke", session: session, invite: id, request_id: request_id}},
      else: {:error, 422}
  end

  defp revoke_command(_, _), do: {:error, 422}

  # Only a repeated request can find its invite gone.
  defp valid_created?(nil, current, retry), do: retry and not current
  defp valid_created?(invite, current, retry), do: valid_invite?(invite) and (current or retry)

  defp valid_invite?(
         %{
           "id" => id,
           "inviter" => inviter,
           "created" => created,
           "expires" => expires,
           "remaining" => remaining,
           "maxUses" => max_uses
         } = invite
       )
       when map_size(invite) == 6 and is_integer(expires) and expires in 0..@max_time and
              is_integer(remaining) and remaining in 1..1_000 do
    invite_id?(id) and valid_origin?(inviter, created, max_uses, remaining)
  end

  defp valid_invite?(_), do: false

  # An invite that the operator stored by hand has no creator.
  defp valid_origin?(nil, nil, nil, _), do: true

  defp valid_origin?(inviter, created, max_uses, remaining),
    do:
      MemberProof.member?(inviter) and is_integer(created) and created in 0..@max_time and
        is_integer(max_uses) and max_uses in remaining..1_000//1

  defp invite_id?(id), do: is_binary(id) and Regex.match?(~r/\Ainv-[0-9a-f]{32}\z/, id)

  defp public(invite) do
    %{
      id: invite["id"],
      inviter: invite["inviter"],
      created: invite["created"],
      expires: invite["expires"],
      remaining: invite["remaining"],
      max_uses: invite["maxUses"]
    }
  end
end
