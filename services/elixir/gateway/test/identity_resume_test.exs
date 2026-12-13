defmodule Intercord.Gateway.IdentityResumeTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{HostSessions, IdentityResume, MembershipAdmission}
  alias Intercord.Gateway.IdentityResume.Grant

  @scope {"https://chat.example", "retro"}
  @other {"https://other.example", "retro"}
  @arcade {"https://chat.example", "arcade"}
  @policies %{@scope => :direct, @other => :direct, @arcade => :direct}
  @identity {"https://identity.example", "synthetic-subject"}
  @proof "synthetic-single-use-assertion"
  @now -50_000
  @deadline @now + 1000

  setup do
    time = :atomics.new(1, [])
    :atomics.put(time, 1, @now)
    clock = fn -> :atomics.get(time, 1) end
    owner = start_supervised!({MembershipAdmission, policies: @policies, clock: clock})
    %{owner: owner, time: time, deps: fixture(clock)}
  end

  # Synthetic one-use consumer, not a signature verifier or real account mapping.
  defp fixture(clock) do
    used = :atomics.new(1, [])

    consume = fn scope, proof ->
      if scope == @scope and proof == @proof and clock.() < @deadline and
           :atomics.compare_exchange(used, 1, 0, 1) == :ok do
        {:ok, @scope, @identity, @deadline}
      else
        :error
      end
    end

    resolve = fn
      @scope, @identity -> {:ok, "alice"}
      _, _ -> :error
    end

    %{consume: consume, resolve: resolve, clock: clock}
  end

  defp join(owner) do
    {:inactive, previous} = MembershipAdmission.recover(owner, @scope, "alice")

    {:ok, "alice", revision} =
      MembershipAdmission.admit(owner, @scope, "alice", previous, :direct)

    revision
  end

  # Advance the shared test clock only after the owner has recorded a session.
  defp delay_reply(%{owner: owner, time: time, deps: deps}, delay) do
    clock = fn ->
      if map_size(:sys.get_state(owner).sessions) > 0, do: :atomics.put(time, 1, @now + delay)
      deps.clock.()
    end

    %{deps | clock: clock}
  end

  test "resume maps a verified identity to an existing member and reports only remaining time",
       %{owner: s, time: time} = context do
    revision = join(s)
    deps = delay_reply(context, 37)
    :ok = :sys.log(s, true)
    assert {:ok, %Grant{} = grant} = IdentityResume.resume(s, @scope, @proof, deps)

    assert grant.metadata == %{
             origin: "https://chat.example",
             community_id: "retro",
             member_id: "alice",
             remaining_ms: 899_962
           }

    assert {:ok, "alice", ^revision} = MembershipAdmission.recover(s, @scope, "alice")
    :atomics.put(time, 1, @deadline)
    assert {:ok, "alice"} = HostSessions.authenticate(s, @scope, grant.credential)
    assert {:error, :unauthorized} = HostSessions.authenticate(s, @other, grant.credential)
    assert {:ok, [_ | _] = events} = :sys.log(s, :get)
    trace = :erlang.term_to_binary({:sys.get_state(s), events})

    for private <- [@proof, elem(@identity, 0), elem(@identity, 1), grant.credential] do
      assert :nomatch = :binary.match(trace, private)
      refute inspect(grant) =~ private
    end
  end

  test "malformed input skips consumption; the fixture spends proofs only for their audience",
       %{owner: s, deps: deps} do
    join(s)
    observer = %{deps | consume: fn _, _ -> send(self(), :consumed) end}

    for scope <- [nil, "retro", {"http://chat.example", "retro"}, {"https://chat.example/", ""}] do
      assert {:error, :denied} = IdentityResume.resume(s, scope, @proof, observer)
    end

    for proof <- [nil, "", String.duplicate("x", 8193)] do
      assert {:error, :denied} = IdentityResume.resume(s, @scope, proof, observer)
    end

    refute_received :consumed

    for scope <- [@other, @arcade] do
      assert {:error, :denied} = IdentityResume.resume(s, scope, @proof, deps)
    end

    assert {:ok, _} = IdentityResume.resume(s, @scope, @proof, deps)
  end

  test "mismatched, invalid or expired consumer results cannot issue a session",
       %{owner: s, deps: deps} do
    join(s)

    for result <- [
          {:ok, @other, @identity, @deadline},
          {:ok, @arcade, @identity, @deadline},
          {:ok, @scope, "alice", @deadline},
          {:ok, @scope, @identity, @now},
          {:ok, @scope, @identity, @now + 300_001},
          {:ok, @scope, @identity, nil},
          {:error, @proof}
        ] do
      bad = %{deps | consume: fn _, _ -> result end}
      assert {:error, :denied} = IdentityResume.resume(s, @scope, @proof, bad)
    end

    broken = %{deps | consume: fn _, proof -> raise proof end}
    assert {:error, :denied} = IdentityResume.resume(s, @scope, @proof, broken)
    assert :sys.get_state(s).sessions == %{}
  end

  test "inactive and ineligible members stay out and a consumed proof stays spent",
       %{owner: s, deps: deps} do
    {:inactive, initial} = MembershipAdmission.recover(s, @scope, "alice")
    assert {:error, :denied} = IdentityResume.resume(s, @scope, @proof, deps)
    assert {:inactive, ^initial} = MembershipAdmission.recover(s, @scope, "alice")
    revision = join(s)
    assert {:error, :denied} = IdentityResume.resume(s, @scope, @proof, deps)

    fresh = fixture(deps.clock)
    ineligible = %{fresh | resolve: fn _, _ -> :ineligible end}
    assert {:error, :denied} = IdentityResume.resume(s, @scope, @proof, ineligible)
    assert {:error, :denied} = IdentityResume.resume(s, @scope, @proof, fresh)
    assert :ok = MembershipAdmission.leave(s, @scope, "alice", revision)
    assert {:error, :denied} = IdentityResume.resume(s, @scope, @proof, fixture(deps.clock))
    assert {:inactive, _} = MembershipAdmission.recover(s, @scope, "alice")
    assert :sys.get_state(s).sessions == %{}
  end

  test "concurrent resumes sharing a single-use consumer issue once", %{owner: s, deps: deps} do
    join(s)

    tasks =
      for _ <- 1..8, do: Task.async(fn -> IdentityResume.resume(s, @scope, @proof, deps) end)

    results = Task.await_many(tasks)
    assert Enum.count(results, &match?({:ok, %Grant{}}, &1)) == 1
    assert Enum.count(results, &(&1 == {:error, :denied})) == 7
    assert map_size(:sys.get_state(s).sessions) == 1
  end

  test "leave and rejoin after recovery cannot refresh a stale resume", %{owner: s, deps: deps} do
    revision = join(s)
    parent = self()
    calls = :atomics.new(1, [])

    clock = fn ->
      # The second adapter sample is after recovery, before conditional issue.
      if :atomics.add_get(calls, 1, 1) == 2 do
        send(parent, {:recovered, self()})

        receive do
          :continue -> :ok
        end
      end

      deps.clock.()
    end

    task = Task.async(fn -> IdentityResume.resume(s, @scope, @proof, %{deps | clock: clock}) end)
    assert_receive {:recovered, pid}, 1000
    assert :ok = MembershipAdmission.leave(s, @scope, "alice", revision)
    rejoined = join(s)
    send(pid, :continue)
    assert {:error, :denied} = Task.await(task)
    assert {:ok, "alice", ^rejoined} = MembershipAdmission.recover(s, @scope, "alice")
    assert :sys.get_state(s).sessions == %{}
  end

  test "expiry at the serialized issue instant creates no grant", %{time: time, deps: deps} do
    parent = self()

    clock = fn ->
      send(parent, {:issuing, self()})

      receive do
        :continue -> deps.clock.()
      end
    end

    opts = [policies: @policies, clock: clock]
    s = start_supervised!({MembershipAdmission, opts}, id: :delayed_owner)
    join(s)
    task = Task.async(fn -> IdentityResume.resume(s, @scope, @proof, deps) end)
    assert_receive {:issuing, ^s}, 1000
    :atomics.put(time, 1, @deadline)
    send(s, :continue)
    assert {:error, :denied} = Task.await(task)
    assert :sys.get_state(s).sessions == %{}
  end

  test "the rounding reserve prevents delivery in the last millisecond", context do
    assert_withheld(context, 899_999)
  end

  test "a reply at exact expiry cannot return a session", context do
    assert_withheld(context, 900_000)
  end

  test "a regressed response clock cannot extend a session", context do
    assert_withheld(context, -1)
  end

  defp assert_withheld(%{owner: owner} = context, delay) do
    join(owner)
    deps = delay_reply(context, delay)
    assert {:error, :denied} = IdentityResume.resume(owner, @scope, @proof, deps)

    # Already-expired rows are unusable before cleanup; live ones must be revoked.
    send(owner, :cleanup)
    assert :sys.get_state(owner).sessions == %{}
  end
end
