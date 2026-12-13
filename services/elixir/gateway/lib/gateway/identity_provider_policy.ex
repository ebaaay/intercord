defmodule Intercord.Gateway.IdentityProviderPolicy do
  @moduledoc """
  Offline, disabled-by-default provider selection for one membership owner.

  A trusted operator binds complete profiles once. Each exact {origin, community}
  has one issuer identifier (1..512 printable, non-space ASCII bytes), one
  consumer and one eligibility resolver. Issuer pins are opaque: no discovery,
  URL normalization or trust derived from proof contents.

  consume.(scope, pinned_issuer, proof) must verify authenticity, the expected
  issuer and audience, and expiry, then atomically consume the proof once. It
  returns {:ok, scope, {issuer, subject}, deadline_ms} on the owner's default
  monotonic clock. resolve.(scope, identity) receives only the verified identity.
  This policy is not a verifier or replay ledger.

  Only the already approved scope and proof are request inputs. Bindings are
  immutable: rebinding does not revoke old callables or sessions. Checking that
  the owner is alive is only a precheck; a later failure cannot unspend a proof.
  This module is not routed and does not establish consent or join members.
  """

  alias Intercord.Gateway.{IdentityResume, MembershipAdmission}

  @denied {:error, :denied}
  @invalid {:error, :invalid_policy}

  @doc "Bind an owner and operator configuration to a private resume.(scope, proof) function."
  def bind(owner, config \\ %{enabled: false})

  def bind(_, %{enabled: false}), do: {:ok, fn _, _ -> @denied end}

  def bind(owner, %{enabled: true, providers: [_ | _] = profiles} = config)
      when is_pid(owner) and node(owner) == node() and map_size(config) == 2 do
    with {:ok, providers} <- index(profiles, %{}) do
      resume = fn scope, proof ->
        with {:ok, deps} <- Map.fetch(providers, scope),
             true <- Process.alive?(owner) do
          IdentityResume.resume(owner, scope, proof, deps)
        else
          _ -> @denied
        end
      end

      {:ok, resume}
    end
  end

  def bind(_, _), do: @invalid

  # Validate the entire list before exposing a callable. Never silently overwrite a pin.
  defp index([], providers), do: {:ok, providers}

  defp index([profile | rest], providers) do
    with %{scope: scope, issuer: issuer, consume: consume, resolve: resolve} <- profile,
         true <- map_size(profile) == 4 and is_function(consume, 3) and is_function(resolve, 2),
         true <- MembershipAdmission.valid_scope?(scope) and valid_issuer?(issuer),
         false <- Map.has_key?(providers, scope) do
      deps = %{consume: pinned(scope, issuer, consume), resolve: resolve}
      index(rest, Map.put(providers, scope, deps))
    else
      _ -> @invalid
    end
  end

  defp index(_, _), do: @invalid

  defp valid_issuer?(issuer) do
    is_binary(issuer) and byte_size(issuer) in 1..512 and Regex.match?(~r/\A[!-~]+\z/, issuer)
  end

  defp pinned(scope, issuer, consume) do
    fn ^scope, proof ->
      case consume.(scope, issuer, proof) do
        {:ok, ^scope, {^issuer, _}, _} = result -> result
        _ -> :error
      end
    end
  end
end
