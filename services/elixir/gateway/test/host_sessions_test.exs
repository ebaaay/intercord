defmodule Intercord.Gateway.HostSessionsTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.HostSessions, as: Sessions
  alias Intercord.Gateway.MembershipAdmission, as: Admission

  @scope {"https://chat.example", "retro"}
  @arcade {"https://chat.example", "arcade"}
  @other {"https://other.example", "retro"}
  @policies %{@scope => :direct, @arcade => :direct, @other => :direct}

  setup do
    clock = :atomics.new(1, [])
    opts = [policies: @policies, clock: fn -> :atomics.get(clock, 1) end]
    %{owner: start_supervised!({Admission, opts}), clock: clock}
  end

  defp join(owner, scope, id) do
    assert {:inactive, before_join} = Admission.recover(owner, scope, id)
    assert {:ok, ^id, revision} = Admission.admit(owner, scope, id, before_join, :direct)
    revision
  end

  defp assert_invalid(owner, scope, token) do
    assert {:error, :unauthorized} = Sessions.authenticate(owner, scope, token)
    assert {:error, :unauthorized} = Sessions.revoke(owner, scope, token)
    assert {:error, :unauthorized} = Sessions.leave(owner, scope, token)
  end

  test "two members can join, sign out one device, leave and rejoin independently", %{owner: s} do
    alice = join(s, @scope, "alice")
    {:ok, invite} = Admission.create_invite(s, @scope, 1, 60)
    {:inactive, before_join} = Admission.recover(s, @scope, "bob")
    method = {:invite, invite}
    assert {:ok, "bob", bob} = Admission.admit(s, @scope, "bob", before_join, method)
    assert {:ok, "bob", ^bob} = Admission.admit(s, @scope, "bob", before_join, method)
    assert :sys.get_state(s).sessions == %{}

    {:ok, laptop} = Sessions.issue(s, @scope, "alice", alice)
    {:ok, phone} = Sessions.issue(s, @scope, "alice", alice)
    {:ok, bob_token} = Sessions.issue(s, @scope, "bob", bob)
    refute laptop == phone
    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, laptop)
    assert {:ok, "bob"} = Sessions.authenticate(s, @scope, bob_token)

    assert :ok = Sessions.revoke(s, @scope, laptop)
    assert_invalid(s, @scope, laptop)
    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, phone)
    assert {:ok, "alice", ^alice} = Admission.recover(s, @scope, "alice")
    {:ok, replacement} = Sessions.issue(s, @scope, "alice", alice)

    assert :ok = Sessions.leave(s, @scope, phone)
    assert {:inactive, _} = Admission.recover(s, @scope, "alice")
    assert {:error, :denied} = Sessions.issue(s, @scope, "alice", alice)
    assert_invalid(s, @scope, phone)
    assert_invalid(s, @scope, replacement)
    assert {:ok, "bob"} = Sessions.authenticate(s, @scope, bob_token)

    rejoined = join(s, @scope, "alice")
    refute rejoined == alice
    {:ok, fresh} = Sessions.issue(s, @scope, "alice", rejoined)
    assert {:error, :denied} = Sessions.issue(s, @scope, "alice", alice)
    assert {:error, :denied} = Admission.leave(s, @scope, "alice", alice)
    for old <- [laptop, phone, replacement], do: assert_invalid(s, @scope, old)
    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, fresh)
    assert {:ok, "bob"} = Sessions.authenticate(s, @scope, bob_token)
  end

  test "trusted leave ends all devices in exactly one host and community", %{owner: s} do
    alice = join(s, @scope, "alice")
    {:ok, first} = Sessions.issue(s, @scope, "alice", alice)
    {:ok, second} = Sessions.issue(s, @scope, "alice", alice)

    elsewhere =
      for scope <- [@other, @arcade] do
        revision = join(s, scope, "alice")
        assert {:error, :denied} = Sessions.issue(s, scope, "alice", alice)
        assert_invalid(s, scope, first)
        {:ok, token} = Sessions.issue(s, scope, "alice", revision)
        {scope, token}
      end

    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, first)
    assert :ok = Admission.leave(s, @scope, "alice", alice)
    assert_invalid(s, @scope, first)
    assert_invalid(s, @scope, second)

    for {scope, token} <- elsewhere do
      assert {:ok, "alice"} = Sessions.authenticate(s, scope, token)
    end
  end

  test "issuing a session concurrently with leave never leaves a usable grant", %{owner: s} do
    alice = join(s, @scope, "alice")
    {:ok, device} = Sessions.issue(s, @scope, "alice", alice)
    parent = self()

    tasks =
      for operation <- [
            fn -> Sessions.issue(s, @scope, "alice", alice) end,
            fn -> Sessions.leave(s, @scope, device) end
          ] do
        Task.async(fn ->
          send(parent, {:ready, self()})

          receive do
            :go -> operation.()
          end
        end)
      end

    for %{pid: pid} <- tasks, do: assert_receive({:ready, ^pid}, 1000)
    for %{pid: pid} <- tasks, do: send(pid, :go)
    assert [issuance, :ok] = Task.await_many(tasks)

    # Either issuance lost the race, or leave invalidated its grant.
    case issuance do
      {:error, :denied} -> :ok
      {:ok, token} -> assert_invalid(s, @scope, token)
    end

    assert {:inactive, _} = Admission.recover(s, @scope, "alice")
    assert :sys.get_state(s).sessions == %{}
  end

  test "only session digests reach the owner and its system log", %{owner: s} do
    alice = join(s, @scope, "alice")
    :ok = :sys.log(s, true)
    {:ok, token} = Sessions.issue(s, @scope, "alice", alice)
    assert {:ok, <<_::256>>} = Base.url_decode64(token, padding: false)
    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, token)
    digest = :crypto.hash(:sha256, token)
    state = :sys.get_state(s)
    assert %{sessions: %{^digest => %{key: {@scope, "alice"}, revision: ^alice}}} = state
    assert :ok = Sessions.revoke(s, @scope, token)
    assert {:ok, [_ | _] = events} = :sys.log(s, :get)
    assert :nomatch = :binary.match(:erlang.term_to_binary({state, events}), token)
  end

  test "restart forgets sessions and rejects old revisions even after readmission", %{owner: s} do
    alice = join(s, @scope, "alice")
    {:ok, token} = Sessions.issue(s, @scope, "alice", alice)
    stop_supervised!(Admission)
    restarted = start_supervised!({Admission, policies: @policies})
    refute join(restarted, @scope, "alice") == alice
    assert {:error, :denied} = Sessions.issue(restarted, @scope, "alice", alice)
    assert_invalid(restarted, @scope, token)
  end

  test "the default 15-minute lifetime does not slide on use", %{owner: s, clock: clock} do
    alice = join(s, @scope, "alice")
    {:ok, token} = Sessions.issue(s, @scope, "alice", alice)
    :atomics.put(clock, 1, 899_999)
    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, token)
    :atomics.put(clock, 1, 900_000)
    assert_invalid(s, @scope, token)
    assert {:ok, "alice", ^alice} = Admission.recover(s, @scope, "alice")
  end

  test "expiry is exclusive and independent of housekeeping", %{owner: s, clock: clock} do
    alice = join(s, @scope, "alice")
    {:ok, short} = Sessions.issue(s, @scope, "alice", alice, 1)
    {:ok, long} = Sessions.issue(s, @scope, "alice", alice, 3600)
    {:ok, expired} = Admission.create_invite(s, @scope, 1, 1)
    {:ok, valid} = Admission.create_invite(s, @scope, 1, 60)
    {:inactive, bob} = Admission.recover(s, @scope, "bob")
    :atomics.put(clock, 1, 999)
    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, short)
    :atomics.put(clock, 1, 1000)
    assert_invalid(s, @scope, short)
    assert {:error, :denied} = Admission.admit(s, @scope, "bob", bob, {:invite, expired})

    send(s, :cleanup)
    state = :sys.get_state(s)
    assert map_size(state.sessions) == 1
    assert map_size(state.invites) == 1
    assert {:ok, "alice"} = Sessions.authenticate(s, @scope, long)
    assert {:ok, "bob", _} = Admission.admit(s, @scope, "bob", bob, {:invite, valid})
  end

  test "issuance needs the exact active member revision and a bounded TTL", %{owner: s} do
    {:inactive, initial} = Admission.recover(s, @scope, "alice")
    assert {:error, :denied} = Sessions.issue(s, @scope, "alice", initial)
    alice = join(s, @scope, "alice")
    bob = join(s, @scope, "bob")
    assert {:error, :denied} = Sessions.issue(s, @scope, "alice", bob)
    assert {:error, :denied} = Sessions.issue(s, @scope, "bob", alice)
    assert {:error, :denied} = Sessions.issue(s, @scope, "alice", initial)

    for origin <- [
          "http://chat.example",
          "https://CHAT.example",
          "https://chat.example:443",
          "https://chat.example/",
          "https://chat.example/retro",
          "https://127.0.0.1",
          "https://bad-.example",
          nil
        ] do
      assert {:error, :denied} = Sessions.issue(s, {origin, "retro"}, "alice", alice)
    end

    for ttl <- [0, -1, 1.5, 3601, nil] do
      assert {:error, :denied} = Sessions.issue(s, @scope, "alice", alice, ttl)
    end

    for id <- ["guest", "", "a b", String.duplicate("a", 129), nil] do
      assert {:error, :denied} = Sessions.issue(s, @scope, id, alice)
    end

    assert_invalid(s, @scope, nil)
    assert :sys.get_state(s).sessions == %{}
  end
end
