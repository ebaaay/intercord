defmodule Intercord.Gateway.HostSessions do
  @moduledoc """
  Experimental session API for the offline MembershipAdmission owner.

  A trusted caller supplies a freshly verified host-local member ID and its
  expected active revision for the exact {HTTPS origin, community ID}. The
  revision alone is not proof of identity. The owner checks membership and
  records the session in one operation; this module holds no independent state.

  A bearer token is returned only to the caller. Only its SHA-256 digest enters
  the owner's requests, replies, debug traces or state. Restart loses all grants.
  """

  @default_ttl_seconds 900

  @doc "Issue a new session for 1 to 3600 seconds, never as a side effect of admission."
  def issue(owner, scope, verified_subject, revision, ttl_seconds \\ @default_ttl_seconds) do
    token = Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
    command = {:issue, revision, :crypto.hash(:sha256, token), ttl_seconds}

    with :ok <- GenServer.call(owner, {{scope, verified_subject}, command}) do
      {:ok, token}
    end
  end

  @doc "Return the member ID only for a live session of the current membership."
  def authenticate(owner, scope, token), do: request(owner, :authenticate, scope, token)

  @doc "Sign out only the presented session, preserving membership and other devices."
  def revoke(owner, scope, token), do: request(owner, :revoke, scope, token)

  @doc "End the session holder's membership and every session in this scope."
  def leave(owner, scope, token), do: request(owner, :leave, scope, token)

  defp request(owner, action, scope, token) when is_binary(token) and byte_size(token) == 43 do
    GenServer.call(owner, {:session, action, scope, :crypto.hash(:sha256, token)})
  end

  defp request(_, _, _, _), do: {:error, :unauthorized}
end
