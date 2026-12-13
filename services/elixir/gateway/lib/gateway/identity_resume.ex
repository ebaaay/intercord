defmodule Intercord.Gateway.IdentityResume do
  @moduledoc """
  Offline application boundary for resuming an existing membership. Not a
  verifier, consent prompt, network API or way to join.

  The trusted caller supplies a resolved, approved {operator_origin, community_id}
  and server-side dependencies, never callbacks or a destination from a client.
  The consumer must verify issuer, authenticity, exact audience and expiry, and
  atomically consume the proof once. Its success result is
  {:ok, scope, {issuer, immutable_subject}, deadline_ms}. A consumed proof stays
  spent even if eligibility, recovery or issuance subsequently fails.

  The resolver maps (scope, {issuer, immutable_subject}) to {:ok, member_id}
  only for an eligible host-local identity. Neither callback may log secrets.
  The consumer, owner and optional test clock must share one host monotonic
  millisecond time base. This fixture accepts up to 8 KiB of proof with at most
  five minutes left. The proof must be live at issuance; the new session
  then has its own lifetime. Remaining time is a local snapshot, not a wire
  guarantee. A future client must also account for transit time.
  """

  alias Intercord.Gateway.{HostSessions, MembershipAdmission}

  @denied {:error, :denied}
  @max_proof_ms 300_000
  @max_session_ms 3_600_000

  defmodule Grant do
    @moduledoc "Private local result. Only metadata is suitable for projection."
    @enforce_keys [:metadata, :credential]
    @derive {Inspect, only: [:metadata]}
    defstruct @enforce_keys
  end

  @doc "Resume once with consume.(scope, proof) and resolve.(scope, identity)."
  def resume(owner, scope, proof, %{consume: consume, resolve: resolve} = deps)
      when is_pid(owner) and is_binary(proof) and byte_size(proof) in 1..8192 and
             is_function(consume, 2) and is_function(resolve, 2) do
    clock = Map.get(deps, :clock, fn -> System.monotonic_time(:millisecond) end)

    with true <- MembershipAdmission.valid_scope?(scope) and is_function(clock, 0),
         {:ok, ^scope, {issuer, subject} = identity, deadline}
         when is_binary(issuer) and issuer != "" and is_binary(subject) and subject != "" <-
           invoke(consume, [scope, proof]),
         true <- live?(deadline, invoke(clock, [])),
         {:ok, id} when is_binary(id) and byte_size(id) in 1..128 and id != "guest" <-
           invoke(resolve, [scope, identity]),
         {:ok, ^id, revision} <- MembershipAdmission.recover(owner, scope, id),
         true <- live?(deadline, invoke(clock, [])),
         {:ok, token, window} <-
           HostSessions.issue_for_resume(owner, scope, id, revision, deadline) do
      deliver(owner, scope, id, token, window, invoke(clock, []))
    else
      _ -> @denied
    end
  catch
    :exit, _ -> @denied
  end

  def resume(_, _, _, _), do: @denied

  # Short-lived local proof deadlines only, not a provider's wall-clock timestamp.
  defp live?(deadline, now) do
    is_integer(deadline) and is_integer(now) and (deadline - now) in 1..@max_proof_ms
  end

  defp deliver(owner, {origin, community} = scope, id, token, {issued, expires}, now) do
    # Reserve one millisecond for rounding. Never extend a session on a clock error.
    remaining = if is_integer(now) and now >= issued, do: expires - now - 1

    if remaining in 1..@max_session_ms do
      metadata = %{
        origin: origin,
        community_id: community,
        member_id: id,
        remaining_ms: remaining
      }

      {:ok, %Grant{metadata: metadata, credential: token}}
    else
      HostSessions.revoke(owner, scope, token)
      @denied
    end
  end

  # Never propagate provider exceptions, payloads or diagnostics to callers.
  defp invoke(callback, args) do
    apply(callback, args)
  catch
    _, _ -> :error
  end
end
