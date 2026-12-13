defmodule Intercord.Gateway.IdentityProviderPolicyTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{HostSessions, IdentityProviderPolicy, MembershipAdmission}

  @retro {"https://chat.example", "retro"}
  @arcade {"https://chat.example", "arcade"}
  @mirror {"https://other.example", "retro"}
  @pin "https://identity.example/realms/games"
  @different_pin @pin <> "/"
  @proof "synthetic-once"

  setup do
    policies = %{@retro => :direct, @arcade => :direct, @mirror => :direct}
    owner = start_supervised!({MembershipAdmission, policies: policies})

    for {scope, id} <- [{@retro, "alice"}, {@arcade, "bob"}, {@mirror, "alice"}] do
      {:inactive, previous} = MembershipAdmission.recover(owner, scope, id)
      {:ok, ^id, _} = MembershipAdmission.admit(owner, scope, id, previous, :direct)
    end

    %{owner: owner}
  end

  # Test-only callbacks, with a separate one-use slot per synthetic provider.
  defp profile(scope, issuer, member) do
    test = self()
    used = :atomics.new(1, [])

    consume = fn destination, pin, proof ->
      send(test, {:consume, scope, destination, pin})

      if destination == scope and pin == issuer and proof == @proof and
           :atomics.compare_exchange(used, 1, 0, 1) == :ok do
        {:ok, scope, {issuer, "42"}, System.monotonic_time(:millisecond) + 60_000}
      else
        :error
      end
    end

    resolve = fn destination, identity ->
      send(test, {:resolve, scope, destination, identity})
      {:ok, member}
    end

    %{scope: scope, issuer: issuer, consume: consume, resolve: resolve}
  end

  defp bind(owner, profiles) do
    IdentityProviderPolicy.bind(owner, %{enabled: true, providers: profiles})
  end

  test "disabled, incomplete and ambiguous policies expose no provider", %{owner: owner} do
    first = profile(@retro, @pin, "alice")
    second = profile(@arcade, @different_pin, "bob")
    {:ok, default} = IdentityProviderPolicy.bind(owner)
    assert {:error, :denied} = default.(@retro, @proof)

    disabled = %{enabled: false, providers: [first]}
    {:ok, off} = IdentityProviderPolicy.bind(owner, disabled)
    assert {:error, :denied} = off.(@retro, @proof)
    assert {:error, :invalid_policy} = bind(owner, [])

    for invalid <- [
          %{second | scope: @retro},
          %{second | scope: {"https://chat.example/", "arcade"}},
          %{second | issuer: ""},
          %{second | issuer: @pin <> "\n"},
          %{second | issuer: String.duplicate("x", 513)},
          Map.delete(second, :resolve),
          %{second | consume: fn _, _ -> :error end},
          %{second | resolve: nil}
        ] do
      assert {:error, :invalid_policy} = bind(owner, [first, invalid])
    end

    refute_received {:consume, _, _, _}
    refute_received {:resolve, _, _, _}
  end

  test "an active membership alone cannot select a provider", %{owner: owner} do
    {:ok, resume} = bind(owner, [profile(@retro, @pin, "alice")])

    for scope <- [@arcade, @mirror] do
      assert {:error, :denied} = resume.(scope, @proof)
    end

    refute_received {:consume, _, _, _}
    refute_received {:resolve, _, _, _}
    assert {:ok, grant} = resume.(@retro, @proof)
    assert_received {:consume, @retro, @retro, @pin}
    assert_received {:resolve, @retro, @retro, {@pin, "42"}}
    assert {:ok, "alice"} = HostSessions.authenticate(owner, @retro, grant.credential)
    assert {:error, :denied} = resume.(@retro, @proof)
  end

  test "selection preserves the exact pin of the second configured provider", %{owner: owner} do
    first = profile(@retro, @pin, "alice")
    second = profile(@arcade, @different_pin, "bob")
    {:ok, resume} = bind(owner, [first, second])
    assert {:ok, grant} = resume.(@arcade, @proof)
    assert_received {:consume, @arcade, @arcade, @different_pin}
    assert_received {:resolve, @arcade, @arcade, {@different_pin, "42"}}
    refute_received {:consume, _, _, _}
    refute_received {:resolve, _, _, _}
    assert {:ok, "bob"} = HostSessions.authenticate(owner, @arcade, grant.credential)
  end

  test "a returned issuer or scope mismatch stops before any resolver or alternate provider",
       %{owner: owner} do
    for {reported_scope, reported_issuer} <- [{@retro, @different_pin}, {@arcade, @pin}] do
      first = profile(@retro, @pin, "alice")
      other = profile(@arcade, @different_pin, "bob")

      mismatch = fn scope, issuer, proof ->
        with {:ok, _, {_, subject}, deadline} <- first.consume.(scope, issuer, proof) do
          {:ok, reported_scope, {reported_issuer, subject}, deadline}
        end
      end

      {:ok, resume} = bind(owner, [%{first | consume: mismatch}, other])
      assert {:error, :denied} = resume.(@retro, @proof)
      assert_received {:consume, @retro, @retro, @pin}
      refute_received {:consume, _, _, _}
      refute_received {:resolve, _, _, _}

      # Correcting the configuration cannot unspend the proof at the provider.
      {:ok, rebound} = bind(owner, [first])
      assert {:error, :denied} = rebound.(@retro, @proof)
      assert_received {:consume, @retro, @retro, @pin}
      refute_received {:resolve, _, _, _}
    end

    assert :sys.get_state(owner).sessions == %{}
  end

  test "guest resolution cannot fall back or reuse a spent proof", %{owner: owner} do
    guest = profile(@retro, @pin, "guest")
    other = profile(@arcade, @different_pin, "bob")
    {:ok, resume} = bind(owner, [guest, other])
    assert {:error, :denied} = resume.(@retro, @proof)
    assert_received {:consume, @retro, @retro, @pin}
    assert_received {:resolve, @retro, @retro, {@pin, "42"}}
    refute_received {:consume, _, _, _}
    refute_received {:resolve, _, _, _}

    eligible = profile(@retro, @pin, "alice")
    {:ok, rebound} = bind(owner, [%{guest | resolve: eligible.resolve}])
    assert {:error, :denied} = rebound.(@retro, @proof)
    refute_received {:resolve, _, _, _}
    assert :sys.get_state(owner).sessions == %{}
  end

  test "a retired owner cannot spend a proof through its old binding", %{owner: owner} do
    {:ok, resume} = bind(owner, [profile(@retro, @pin, "alice")])
    stop_supervised!(MembershipAdmission)
    assert {:error, :denied} = resume.(@retro, @proof)
    refute_received {:consume, _, _, _}
    refute_received {:resolve, _, _, _}
  end
end
