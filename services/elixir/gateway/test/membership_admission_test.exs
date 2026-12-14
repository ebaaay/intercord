defmodule Intercord.Gateway.MembershipAdmissionTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.MembershipAdmission, as: Admission

  @club {"https://chat.example", "retro"}
  @open {"https://chat.example", "arcade"}
  @other {"https://other.example", "retro"}
  @policies %{@club => :invite_only, @open => :direct, @other => :invite_only}

  setup do
    clock = :atomics.new(1, [])
    opts = [policies: @policies, clock: fn -> :atomics.get(clock, 1) end]
    %{store: start_supervised!({Admission, opts}), clock: clock}
  end

  defp inactive(store, scope, subject) do
    assert {:inactive, revision} = Admission.recover(store, scope, subject)
    revision
  end

  test "direct admission, recovery and leave preserve identity but not old decisions", %{store: s} do
    first = inactive(s, @open, "alice")
    assert {:ok, "alice", active} = Admission.admit(s, @open, "alice", first, :direct)
    assert {:ok, "alice", ^active} = Admission.recover(s, @open, "alice")
    assert {:ok, "alice", ^active} = Admission.admit(s, @open, "alice", first, :direct)

    assert :ok = Admission.leave(s, @open, "alice", active)
    assert {:error, :denied} = Admission.admit(s, @open, "alice", first, :direct)
    next = inactive(s, @open, "alice")
    assert {:ok, "alice", rejoined} = Admission.admit(s, @open, "alice", next, :direct)
    refute rejoined == active
    assert {:error, :denied} = Admission.leave(s, @open, "alice", active)
    assert {:error, :denied} = Admission.admit(s, @open, "alice", first, :direct)
    assert {:ok, "alice", ^rejoined} = Admission.recover(s, @open, "alice")
  end

  defp race(s, token, ids) do
    parent = self()

    tasks =
      for id <- ids do
        before_join = inactive(s, @club, id)

        Task.async(fn ->
          send(parent, {:ready, self()})

          receive do
            :go -> {id, before_join, Admission.admit(s, @club, id, before_join, {:invite, token})}
          end
        end)
      end

    for %{pid: pid} <- tasks, do: assert_receive({:ready, ^pid}, 1000)
    for %{pid: pid} <- tasks, do: send(pid, :go)
    Task.await_many(tasks)
  end

  test "only one of two concurrent members can redeem the last use", %{store: s} do
    {:ok, token} = Admission.create_invite(s, @club, 1, 60)
    results = race(s, token, ["alice", "bob"])

    assert [{winner, request, active}] =
             for({id, rev, {:ok, id, current}} <- results, do: {id, rev, current})

    assert [{loser, pending}] = for({id, rev, {:error, :denied}} <- results, do: {id, rev})

    assert {:ok, ^winner, ^active} = Admission.admit(s, @club, winner, request, {:invite, token})
    assert {:error, :denied} = Admission.admit(s, @club, loser, pending, {:invite, token})
    assert {:inactive, ^pending} = Admission.recover(s, @club, loser)
  end

  test "concurrent identical joins share one receipt and spend one use", %{store: s} do
    {:ok, token} = Admission.create_invite(s, @club, 2, 60)
    method = {:invite, token}

    assert [
             {"alice", request, {:ok, "alice", active}},
             {"alice", request, {:ok, "alice", active}}
           ] = race(s, token, ["alice", "alice"])

    assert {:ok, "alice", ^active} = Admission.recover(s, @club, "alice")
    assert :ok = Admission.leave(s, @club, "alice", active)
    assert {:error, :denied} = Admission.admit(s, @club, "alice", request, method)

    bob = inactive(s, @club, "bob")
    carol = inactive(s, @club, "carol")
    assert {:ok, "bob", _} = Admission.admit(s, @club, "bob", bob, method)
    assert {:error, :denied} = Admission.admit(s, @club, "carol", carol, method)
  end

  test "a retry and recovery never spend a second use or consume another invite", %{store: s} do
    {:ok, first} = Admission.create_invite(s, @club, 2, 60)
    {:ok, spare} = Admission.create_invite(s, @club, 1, 60)
    request = inactive(s, @club, "alice")
    assert {:ok, "alice", active} = Admission.admit(s, @club, "alice", request, {:invite, first})
    assert {:ok, "alice", ^active} = Admission.admit(s, @club, "alice", request, {:invite, first})
    assert {:ok, "alice", ^active} = Admission.recover(s, @club, "alice")
    assert {:error, :denied} = Admission.admit(s, @club, "alice", request, {:invite, spare})

    bob = inactive(s, @club, "bob")
    carol = inactive(s, @club, "carol")
    assert {:ok, "bob", bob_active} = Admission.admit(s, @club, "bob", bob, {:invite, first})
    assert {:error, :denied} = Admission.admit(s, @club, "carol", carol, {:invite, first})
    assert {:ok, "carol", _} = Admission.admit(s, @club, "carol", carol, {:invite, spare})
    assert :ok = Admission.leave(s, @club, "alice", active)
    assert {:ok, "bob", ^bob_active} = Admission.recover(s, @club, "bob")
  end

  test "a delayed retry after leave cannot spend an otherwise valid final use", %{store: s} do
    {:ok, token} = Admission.create_invite(s, @club, 2, 60)
    method = {:invite, token}
    request = inactive(s, @club, "alice")
    assert {:ok, "alice", active} = Admission.admit(s, @club, "alice", request, method)
    assert :ok = Admission.leave(s, @club, "alice", active)
    assert {:error, :denied} = Admission.admit(s, @club, "alice", request, method)
    refute inactive(s, @club, "alice") == request

    bob = inactive(s, @club, "bob")
    assert {:ok, "bob", _} = Admission.admit(s, @club, "bob", bob, method)
  end

  test "an explicit invite never falls back to direct or crosses scopes", %{store: s} do
    {:ok, token} = Admission.create_invite(s, @club, 1, 60)
    request = inactive(s, @club, "alice")
    assert {:error, :denied} = Admission.admit(s, @club, "alice", request, :direct)

    for scope <- [@open, @other] do
      rev = inactive(s, scope, "alice")

      for invalid <- [token, nil, "", "malformed"] do
        assert {:error, :denied} = Admission.admit(s, scope, "alice", rev, {:invite, invalid})
      end

      assert {:inactive, ^rev} = Admission.recover(s, scope, "alice")
    end

    assert {:ok, "alice", club} = Admission.admit(s, @club, "alice", request, {:invite, token})
    open = inactive(s, @open, "alice")
    assert {:ok, "alice", arcade} = Admission.admit(s, @open, "alice", open, :direct)
    assert {:error, :denied} = Admission.leave(s, @open, "alice", club)
    assert :ok = Admission.leave(s, @club, "alice", club)
    assert {:ok, "alice", ^arcade} = Admission.recover(s, @open, "alice")
  end

  test "expiry is exclusive; a prior receipt cannot rejoin after leave", %{store: s, clock: clock} do
    {:ok, token} = Admission.create_invite(s, @club, 2, 1)
    request = inactive(s, @club, "alice")
    :atomics.put(clock, 1, 999)
    assert {:ok, "alice", active} = Admission.admit(s, @club, "alice", request, {:invite, token})
    :atomics.put(clock, 1, 1000)
    bob = inactive(s, @club, "bob")
    assert {:error, :denied} = Admission.admit(s, @club, "bob", bob, {:invite, token})
    send(s, :cleanup)
    assert :sys.get_state(s).invites == %{}
    assert {:ok, "alice", ^active} = Admission.admit(s, @club, "alice", request, {:invite, token})

    assert :ok = Admission.leave(s, @club, "alice", active)
    assert {:error, :denied} = Admission.admit(s, @club, "alice", request, {:invite, token})
    next = inactive(s, @club, "alice")
    assert {:error, :denied} = Admission.admit(s, @club, "alice", next, {:invite, token})
    {:ok, fresh} = Admission.create_invite(s, @club, 1, 60)
    assert {:ok, "alice", _} = Admission.admit(s, @club, "alice", next, {:invite, fresh})
  end

  test "only the invite digest reaches the process and its system log", %{store: s} do
    :ok = :sys.log(s, true)
    {:ok, token} = Admission.create_invite(s, @club, 2, 60)
    assert {:ok, <<_::256>>} = Base.url_decode64(token, padding: false)
    request = inactive(s, @club, "alice")
    assert {:ok, "alice", _} = Admission.admit(s, @club, "alice", request, {:invite, token})
    digest = :crypto.hash(:sha256, token)
    assert %{invites: %{^digest => %{remaining: 1}}} = state = :sys.get_state(s)
    assert {:ok, [_ | _] = events} = :sys.log(s, :get)
    assert :nomatch = :binary.match(:erlang.term_to_binary({state, events}), token)
  end

  test "invalid operator policies, subjects and invite limits fail closed", %{store: s} do
    for policies <- [
          %{},
          %{@club => :unknown},
          %{{"http://chat.example", "retro"} => :direct},
          %{{"https://CHAT.example", "retro"} => :direct},
          %{{"https://chat.example/", "retro"} => :direct},
          %{{"https://chat.example", ""} => :direct}
        ] do
      assert {:error, :invalid_config} = GenServer.start(Admission, policies: policies)
    end

    invalid = [{0, 60}, {1.5, 60}, {1001, 60}, {1, 0}, {1, 1.5}, {1, 86_401}, {1, nil}]

    for {uses, ttl} <- invalid do
      assert {:error, :denied} = Admission.create_invite(s, @club, uses, ttl)
    end

    unknown = {"https://chat.example", "unlisted"}
    assert {:error, :denied} = Admission.create_invite(s, unknown, 1, 60)
    assert {:error, :denied} = Admission.recover(s, unknown, "alice")
    initial = inactive(s, @open, "alice")

    for id <- ["guest", "alice bob", "", String.duplicate("x", 129), nil] do
      assert {:error, :denied} = Admission.admit(s, @open, id, initial, :direct)
    end

    assert %{members: %{}, invites: %{}} == Map.take(:sys.get_state(s), [:members, :invites])
    assert {:ok, _} = Admission.create_invite(s, @club, 1000, 86_400)
  end

  test "restart forgets memberships, invitations and revision markers", %{store: s} do
    {:ok, token} = Admission.create_invite(s, @club, 1, 60)
    request = inactive(s, @open, "alice")
    assert {:ok, "alice", _} = Admission.admit(s, @open, "alice", request, :direct)
    stop_supervised!(Admission)
    restarted = start_supervised!({Admission, policies: @policies})
    refute inactive(restarted, @open, "alice") == request
    assert {:error, :denied} = Admission.admit(restarted, @open, "alice", request, :direct)
    fresh = inactive(restarted, @club, "alice")
    assert {:error, :denied} = Admission.admit(restarted, @club, "alice", fresh, {:invite, token})
  end
end
