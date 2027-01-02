defmodule Intercord.Gateway.VoiceHoldTest do
  # A seat whose client is gone for a moment.
  use Intercord.Gateway.VoiceCallsCase, async: false

  defp view(seat), do: run(seat.pid, fn -> VoiceCalls.view(seat.id) end)
  defp token(seat), do: seat.ready.resume_token

  # A new client of the same person with the token of the earlier one.
  defp return(name, seat, changes \\ %{}) do
    pid = VoiceClient.start(name)
    answer = VoiceClient.enter(pid, @scope, Map.take(seat, [:member, :session]), Map.merge(%{resume: token(seat)}, changes))

    case answer do
      {:resumed, lease, ready, view} -> Map.merge(seat, %{name: name, pid: pid, id: lease.seat_id, lease: lease, ready: ready, view: view})
      other -> other
    end
  end

  defp refill(calls, member), do: :sys.replace_state(calls, &%{&1 | budgets: Map.reject(&1.budgets, fn {{_, of}, _} -> of == member end)})

  # As if this time had passed for the client that is gone.
  defp hold_over(calls, %{id: id}) do
    :sys.replace_state(calls, &put_in(&1.seats[id].hold_until, System.system_time(:millisecond)))
  end

  test "the audio of a lost client goes on, and its next one takes the same seat", %{calls: calls} do
    ann = join(:ann)
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 3}])
    assert_receive {:ann, :changed}
    {:ok, before} = view(ann)
    VoiceClient.stop(bob.pid)
    nothing_asked(calls)
    refute_received {:ann, _}
    assert view(ann) == {:ok, before}
    assert live?(bob)

    # What happened meanwhile is in the first view.
    id = ann.id
    flag(ann, :muted, true)
    assert_receive {:sfu, _, {:set, ^id, true, false}}
    assert_receive {:ann, :changed}
    view(ann)
    {nil, ref} = settle(calls).seats[bob.id].socket
    again = return(:again, bob)
    assert again.id == bob.id and again.lease.token == bob.lease.token
    assert %{resumed: true, expires_in_ms: left, resume_token: token} = again.ready
    assert token == token(bob) and left in 50_000..60_000
    assert again.view.people == %{
             ann.member => %{muted: true, deafened: false, slot: 0, camera: false, screen: false},
             bob.member => %{muted: false, deafened: false, slot: nil, camera: false, screen: false}
           }

    nothing_asked(calls)
    refute_received {:ann, _}
    # It has all rights of the one before, and the end of the wait finds nothing.
    send(calls, {:held, bob.id, ref})
    flag(again, :deafened, true)
    id = bob.id
    assert_receive {:sfu, _, {:set, ^id, false, true}}
    assert_receive {:ann, :changed}
    assert run(again.pid, fn -> VoiceCalls.finish(id) end) == :ok
    refute live?(bob)
  end

  test "a client comes back with other flags, and only then the others hear of it", %{calls: calls} do
    ann = join(:ann)
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    assert_receive {:ann, :changed}
    view(ann)
    VoiceClient.stop(bob.pid)
    again = return(:again, bob, %{muted: true})
    id = bob.id
    assert_receive {:sfu, _, {:set, ^id, true, false}}
    assert again.view.people[bob.member].muted
    assert_receive {:ann, :changed}
    settle(calls)
    refute_received {:again, _}
  end

  test "it may come back before the loss is noticed, and then the earlier client has no say", %{calls: calls} do
    bob = join(:bob)
    wait(calls, bob)
    offer(bob, "lost")
    id = bob.id
    assert_receive {:sfu, from, {:restart, ^id, "lost"}}
    again = return(:again, bob)
    assert_receive {:bob, {:closed, :replaced}}

    run(bob.pid, fn ->
      VoiceCalls.offer(id, "stale")
      VoiceCalls.flag(id, :muted, true)
      VoiceCalls.finish(id)
    end)

    assert view(bob) == {:error, :unavailable}
    VoiceClient.stop(bob.pid)
    nothing_asked(calls)

    # The next offer is free, and the answer to the earlier one reaches nobody.
    offer(again, "next")
    assert_receive {:sfu, next, {:restart, ^id, "next"}}
    GenServer.reply(from, {:ok, "stale answer"})
    settle(calls)
    refute_received {_, {:answer, _, _}}
    GenServer.reply(next, {:ok, "next answer"})
    assert_receive {:again, {:answer, "next answer", nil}}
    refute_received {:bob, _}
    assert live?(bob)
    # Only the first one is free.
    offer(again, "soon")
    assert_receive {:again, {:closed, :protocol}}
  end

  test "an earlier offer that the SFU refuses does not end the seat of the next client", %{calls: calls} do
    bob = join(:bob)
    wait(calls, bob)
    offer(bob, "bad")
    assert_receive {:sfu, from, {:restart, _, "bad"}}
    return(:again, bob)
    GenServer.reply(from, {:error, {:refused, :offer}})
    settle(calls)
    refute_received {:again, _}
    assert live?(bob)
  end

  test "nobody else takes a held seat, or one in use, and the seat goes on", %{calls: calls} do
    bob = join(:bob)
    other = %{bob | session: person().session}

    for lost? <- [false, true] do
      if lost?, do: VoiceClient.stop(bob.pid)
      settle(calls)

      for {from, changes} <- [
            # Another call of the same sign-in does not have the token.
            {bob, %{resume: token(join(:eve, %{channel: "elsewhere"}))}},
            {bob, %{resume: bob.id <> String.slice(bob.id, 0, 21)}},
            {other, %{}},
            {bob, %{channel: "lounge"}},
            {bob, %{seat: "listen"}},
            {bob, %{generation: 4}}
          ] do
        assert return(:thief, from, changes) == {:error, :replaced}
        refill(calls, bob.member)
      end

      # The token is worth nothing to another member: this is a join of their own.
      assert {:ok, lease, %{resumed: false}} = VoiceClient.enter(VoiceClient.start(:mal), @scope, person(), %{resume: token(bob)})
      assert lease.seat_id != bob.id
      # Nor does a bearer count that has just ended.
      assert return(:late, bob, %{session_expires: System.system_time(:millisecond)}) == {:error, :refused}
      assert live?(bob)
      refute_received {:bob, _}
      assert :sys.get_state(VoiceLeases).reservations == %{}
    end

    assert %{id: id} = return(:again, bob)
    assert id == bob.id
  end

  test "a seat without its first answer is not held and cannot be resumed", %{calls: calls} do
    for opening? <- [false, true] do
      ann = enter(:ann)
      if opening?, do: offer(ann) && opened(ann)
      assert return(:again, ann) == {:error, :refused}
      assert live?(ann)
      VoiceClient.stop(ann.pid)
      settle(calls)
      refute live?(ann)
    end
  end

  test "the next bearer of the same sign-in resumes, and one that was forgotten does not", %{calls: calls} do
    bob = join(:bob)
    now = System.system_time(:millisecond)
    :ok = VoiceLeases.follow(@scope, bob.session, "next", now)
    :ok = VoiceLeases.follow(@scope, "next", "last", now)
    VoiceClient.stop(bob.pid)
    again = return(:again, %{bob | session: "last"})
    assert again.id == bob.id

    :sys.replace_state(VoiceLeases, fn state ->
      %{state | first: Map.new(state.first, fn {key, {first, until, age}} -> {key, {first, if(age == :replaced, do: now, else: until), age}} end)}
    end)

    assert return(:old, bob) == {:error, :replaced}
    assert return(:newest, %{bob | session: "last"}).id == bob.id
    settle(calls)
    assert live?(bob)
  end

  test "whatever takes the right away ends a held seat at once, also during a resume", %{calls: calls} do
    for {cause, reason} <- [
          {&VoiceLeases.finish_review(@scope, [&1.lease.token], []), nil},
          {&VoiceLeases.revoke_session(@scope, &1.session), nil},
          {fn _ -> VoiceLeases.cancel_authority(@scope) end, :authority}
        ] do
      bob = join(:bob)
      VoiceClient.stop(bob.pid)
      settle(calls)
      # The worker allowed this one before the change.
      {:ok, reservation} = VoiceLeases.reserve(@scope, bob.session)
      assert cause.(bob) == :ok
      refute live?(bob)
      assert settle(calls).seats == %{}

      if reason do
        seat = %{member: bob.member, generation: 3, channel: "voice", seat: "publish", session_expires: System.system_time(:millisecond) + 60_000}
        options = %{muted: false, deafened: false, takeover: false, resume: token(bob), session: bob.session}
        assert VoiceCalls.enter(reservation, seat, options) == {:error, reason}
      end

      # Afterwards it needs a new admission, and the old token opens nothing.
      assert {:ok, lease, %{resumed: false, resume_token: token}} =
               VoiceClient.enter(VoiceClient.start(:again), @scope, bob, %{resume: token(bob)})

      assert lease.seat_id != bob.id and token != token(bob)
      :ok = VoiceLeases.cancel_authority(@scope)
      settle(calls)
    end
  end

  test "a resume that comes too late is a join, and the room sees the member leave", %{calls: calls} do
    ann = join(:ann)
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    assert_receive {:ann, :changed}
    view(ann)
    VoiceClient.stop(bob.pid)
    settle(calls)
    assert VoiceCalls.seat?(bob.member)
    hold_over(calls, bob)
    refute VoiceCalls.seat?(bob.member)
    assert {:ok, lease, %{resumed: false}} = VoiceClient.enter(VoiceClient.start(:again), @scope, bob, %{resume: token(bob)})
    assert lease.seat_id != bob.id
    refute live?(bob)
    assert_receive {:ann, :changed}
    {:ok, %{people: people}} = view(ann)
    assert Map.keys(people) == [ann.member]
  end

  test "resumes have a budget of their own, and using it up ends no seat", %{calls: calls} do
    bob = join(:bob)
    last = Enum.reduce(1..10, bob, fn _, seat -> return(:bob, seat) end)
    assert last.id == bob.id
    assert return(:bob, last) == {:error, :refused}
    assert live?(bob)
    # Joining is another matter.
    assert {:ok, _, _} = VoiceClient.enter(VoiceClient.start(:click), @scope, bob, %{takeover: true})
    VoiceCalls.finish(bob.id)
    :ok = VoiceLeases.cancel_authority(@scope)
    settle(calls)
    assert return(:bob, last) == {:error, :unavailable}

    # A resume that has become a join counts as one.
    refill(calls, bob.member)
    for _ <- 1..10, do: assert(VoiceCalls.spend(:join, bob.member) == :ok)
    assert return(:bob, last) == {:error, :unavailable}
    assert :sys.get_state(VoiceLeases).reservations == %{}
  end

  # The contract's own time, without moving a clock.
  test "a held seat ends ten seconds after the loss" do
    ann = join(:ann)
    lost = System.monotonic_time(:millisecond)
    VoiceClient.stop(ann.pid)
    until(fn -> not live?(ann) end)
    assert System.monotonic_time(:millisecond) - lost in 9_900..11_500
  end

  @tag :real_pace
  test "a client that was cut off as too slow finds its seat again", %{calls: calls} do
    ann = join(:ann)
    join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    monitor = Process.monitor(ann.pid)
    assert_receive {:DOWN, ^monitor, _, _, :killed}, 4_000
    settle(calls)
    assert live?(ann)
    assert %{view: %{people: people}, pid: next} = return(:again, ann)
    assert map_size(people) == 2
    # What the earlier client did not ask for is not held against this one.
    monitor = Process.monitor(next)
    refute_receive {:DOWN, ^monitor, _, _, _}, 1_200
  end

  defp wait(calls, %{id: id}), do: :sys.replace_state(calls, &update_in(&1.seats[id].offered_at, fn at -> at - 5_000 end))

  defp until(done?) do
    unless done?.() do
      Process.sleep(20)
      until(done?)
    end
  end
end
