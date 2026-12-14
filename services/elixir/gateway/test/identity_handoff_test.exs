defmodule Intercord.Gateway.IdentityHandoffTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{HostSessions, IdentityResume, MembershipAdmission}

  @retro {"https://chat.example", "retro"}
  @arcade {"https://chat.example", "arcade"}
  @other {"https://other.example", "retro"}

  # The same subject string at two synthetic issuers identifies different people.
  @alice {"https://one.example", "42"}
  @bob {"https://two.example", "42"}
  @directory %{
    {@retro, @alice} => "alice",
    {@retro, @bob} => "bob",
    {@arcade, @alice} => "alice",
    {@other, @alice} => "local-7"
  }

  setup do
    time = :atomics.new(2, [])
    clock = fn -> :atomics.get(time, 1) end

    # Slot two models a one-off delay after the owner's next time sample.
    owner_clock = fn ->
      now = clock.()
      :atomics.add(time, 1, :atomics.exchange(time, 2, 0))
      now
    end

    policies = %{@retro => :direct, @arcade => :direct, @other => :direct}
    owner = start_supervised!({MembershipAdmission, policies: policies, clock: owner_clock})
    %{owner: owner, time: time, provider: provider(clock)}
  end

  # Opaque, single-use test labels only. No real issuer, account or wire format.
  defp provider(clock) do
    proofs = %{
      "p1" => {@retro, @alice, 1000, :atomics.new(1, [])},
      "p2" => {@retro, @bob, 1000, :atomics.new(1, [])},
      "p3" => {@arcade, @alice, 1000, :atomics.new(1, [])},
      "p4" => {@other, @alice, 1000, :atomics.new(1, [])},
      "p5" => {@retro, @alice, 100, :atomics.new(1, [])}
    }

    consume = fn scope, proof ->
      with {^scope, identity, deadline, spent} <- proofs[proof],
           true <- clock.() < deadline,
           :ok <- :atomics.compare_exchange(spent, 1, 0, 1) do
        {:ok, scope, identity, deadline}
      else
        _ -> :error
      end
    end

    resolve = fn scope, identity -> Map.fetch(@directory, {scope, identity}) end
    %{clock: clock, consume: consume, resolve: resolve}
  end

  defp join(owner, scope, id, method \\ :direct) do
    {:inactive, start} = MembershipAdmission.recover(owner, scope, id)
    {:ok, ^id, revision} = MembershipAdmission.admit(owner, scope, id, start, method)
    revision
  end

  test "two resumed identities keep separate grants through delivery and sign-out",
       %{owner: owner, provider: provider, time: time} do
    alice_revision = join(owner, @retro, "alice")
    {:ok, invite} = MembershipAdmission.create_invite(owner, @retro, 1, 60)
    join(owner, @retro, "bob", {:invite, invite})

    :atomics.put(time, 2, 40)
    assert {:ok, alice} = IdentityResume.resume(owner, @retro, "p1", provider)

    assert alice.metadata == %{
             origin: "https://chat.example",
             community_id: "retro",
             member_id: "alice",
             remaining_ms: 899_959
           }

    # Same handoff vector as desktop: 120 ms elapsed includes the 40 ms above.
    elapsed = 1120 - 1000
    :atomics.put(time, 1, elapsed)
    usable = alice.metadata.remaining_ms - elapsed
    assert 1120 + usable == 900_959
    assert {:ok, bob} = IdentityResume.resume(owner, @retro, "p2", provider)
    assert bob.metadata.member_id == "bob"

    # At the conservative desktop cutoff the host still recognizes both sessions.
    :atomics.add(time, 1, usable)
    assert {:ok, "alice"} = HostSessions.authenticate(owner, @retro, alice.credential)
    assert {:ok, "bob"} = HostSessions.authenticate(owner, @retro, bob.credential)
    assert :ok = HostSessions.revoke(owner, @retro, alice.credential)
    assert {:error, :unauthorized} = HostSessions.authenticate(owner, @retro, alice.credential)
    assert {:ok, "alice", ^alice_revision} = MembershipAdmission.recover(owner, @retro, "alice")
    assert {:ok, "bob"} = HostSessions.authenticate(owner, @retro, bob.credential)
  end

  test "a failed delivery spends the proof but revokes only the undelivered session",
       %{owner: owner, provider: provider} do
    join(owner, @retro, "alice")
    join(owner, @retro, "bob")
    assert {:ok, alice} = IdentityResume.resume(owner, @retro, "p1", provider)
    assert {:ok, bob} = IdentityResume.resume(owner, @retro, "p2", provider)
    original = :sys.get_state(owner).sessions
    assert map_size(original) == 2

    # Fail the delivery clock only after Alice's second session is recorded.
    # The provider's own clock stays fixed inside the lifetime of p5.
    parent = self()

    clock = fn ->
      if map_size(:sys.get_state(owner).sessions) == 3 do
        send(parent, :third_session_recorded)
        :unavailable
      else
        provider.clock.()
      end
    end

    broken = %{provider | clock: clock}
    assert {:error, :denied} = IdentityResume.resume(owner, @retro, "p5", broken)
    assert_received :third_session_recorded
    assert :sys.get_state(owner).sessions === original

    assert {:error, :denied} = IdentityResume.resume(owner, @retro, "p5", provider)
    assert :sys.get_state(owner).sessions === original
    assert {:ok, "alice"} = HostSessions.authenticate(owner, @retro, alice.credential)
    assert {:ok, "bob"} = HostSessions.authenticate(owner, @retro, bob.credential)
  end

  test "an eligible identity active elsewhere cannot resume a departed membership",
       %{owner: owner, provider: provider, time: time} do
    revision = join(owner, @retro, "alice")

    elsewhere =
      for {scope, id, proof} <- [{@arcade, "alice", "p3"}, {@other, "local-7", "p4"}] do
        join(owner, scope, id)
        assert {:ok, grant} = IdentityResume.resume(owner, scope, proof, provider)
        assert {grant.metadata.origin, grant.metadata.community_id} == scope
        assert grant.metadata.member_id == id
        assert {:error, :unauthorized} = HostSessions.revoke(owner, @retro, grant.credential)
        {scope, id, grant}
      end

    assert :ok = MembershipAdmission.leave(owner, @retro, "alice", revision)
    {:inactive, left} = MembershipAdmission.recover(owner, @retro, "alice")
    :atomics.put(time, 1, 100)

    # Rejected, expired at equality, then valid: none implies a fresh join.
    for proof <- ["unknown", "p5", "p1"] do
      assert {:error, :denied} = IdentityResume.resume(owner, @retro, proof, provider)
      assert {:inactive, ^left} = MembershipAdmission.recover(owner, @retro, "alice")
    end

    for {scope, id, grant} <- elsewhere do
      assert {:ok, ^id} = HostSessions.authenticate(owner, scope, grant.credential)
    end
  end
end
