defmodule Intercord.Gateway.VoiceCallsTest do
  use Intercord.Gateway.VoiceCallsCase, async: false

  alias Intercord.Gateway.VoiceSignal

  test "a seat opens with its own fresh grant" do
    ann = join(:ann, %{muted: true})
    assert %{channel_id: "voice", muted: true, deafened: false, sdp: "offer"} = ann.request
    claims = claims(ann.request.grant)
    assert claims["member"] == ann.member and claims["seat_id"] == ann.id and claims["seat"] == "publish"
    assert claims["expires_at"] == ann.lease.expires_at

    frame = Jason.encode!(Map.merge(ann.ready, %{version: 1, seq: 1, type: "ready"}))
    assert {:ok, %{"resumed" => false}} = VoiceSignal.decode(frame, :gateway, 1)
  end

  test "flags reach the SFU, also those from before the answer, and only the seat's own client sets them", %{calls: calls} do
    bob = enter(:bob)
    id = bob.id
    offer(bob)
    {from, _} = opened(bob)
    flag(bob, :muted, true)
    nothing_asked(calls)
    answer(from, bob)
    assert_receive {:sfu, _, {:set, ^id, true, false}}
    # Undeafening does not unmute.
    for value <- [true, false] do
      flag(bob, :deafened, value)
      assert_receive {:sfu, _, {:set, ^id, true, ^value}}
    end

    flag(bob, :deafened, false)
    ann = join(:ann)
    run(ann.pid, fn -> VoiceCalls.flag(bob.id, :muted, false) end)
    run(ann.pid, fn -> VoiceCalls.offer(bob.id, "offer") end)
    assert run(ann.pid, fn -> VoiceCalls.finish(bob.id) end) == :ok
    nothing_asked(calls)
    assert live?(bob)
  end

  test "a click takes the seat over, and an automatic retry elsewhere does not", %{calls: calls} do
    old = join(:old)
    other = %{member: old.member, session: person().session}
    assert VoiceClient.enter(VoiceClient.start(:retry), @scope, other) == {:error, :replaced}
    settle(calls)
    refute_received {:old, _}
    assert live?(old)

    new = join(:new, %{person: other, takeover: true})
    assert_receive {:old, {:closed, :replaced}}
    refute live?(old)
    # Whatever still comes from the one that is gone must not end the new one.
    run(old.pid, fn -> VoiceCalls.finish(old.id) end)
    VoiceClient.stop(old.pid)
    settle(calls)
    assert live?(new)
  end

  test "whatever ends a lease ends the seat, with its reason, and no other", %{calls: calls} do
    ann = join(:ann)
    soon = fn time -> System.system_time(:millisecond) + time end

    for {reason, changes, cause} <- [
          {:authority, %{}, &VoiceLeases.finish_review(@scope, [&1.lease.token], nil)},
          {:session, %{}, &VoiceLeases.revoke_session(@scope, &1.session)},
          {:denied, %{}, &VoiceLeases.revoke(@scope, &1.lease.token, &1.session, :denied)},
          {:leave, %{}, &VoiceLeases.revoke(@scope, &1.lease.token, &1.session)},
          # The lease ends with the sign-in, and not before it.
          {:session, %{session_expires: soon.(2_400)}, fn _ -> :ok end}
        ] do
      bob = join(:bob, changes)
      assert cause.(bob) == :ok
      assert_receive {:bob, {:closed, ^reason}}, 5_000
      refute live?(bob)
      # What the SFU says afterwards changes nothing.
      event(calls, {:closed, bob.id, :media})
      settle(calls)
      refute_received {:bob, _}
      assert live?(ann)
    end

    other = join(:other, %{channel: "lounge"})
    :ok = VoiceLeases.cancel_authority(@scope)
    for name <- [:ann, :other], do: assert_receive({^name, {:closed, :authority}})
    assert %{seats: seats, members: members} = settle(calls)
    assert {seats, members} == {%{}, %{}}
    refute live?(other)
  end

  test "an end at the SFU ends the lease too", %{calls: calls} do
    for {why, reason} <- [media: :unavailable, unconfirmed: :unavailable, lost: :unavailable, expired: :expired] do
      ann = join(:ann)
      event(calls, {:closed, ann.id, why})
      assert_receive {:ann, {:closed, ^reason}}
      refute live?(ann)
    end
  end

  test "why the SFU refuses decides what the client hears", %{calls: calls} do
    for {error, reason} <- [
          # The client's own fault. The same offer would fail again.
          {:offer, :protocol},
          {{:refused, :offer}, :protocol},
          {{:refused, :limit}, :full},
          {{:refused, :grant}, :unavailable},
          {{:refused, :unsynced}, :unavailable},
          {:invalid, :unavailable},
          {:unavailable, :unavailable}
        ] do
      ann = enter(:ann)
      offer(ann)
      {from, _} = opened(ann)
      GenServer.reply(from, {:error, error})
      assert_receive {:ann, {:closed, ^reason}}
      refute live?(ann)
      nothing_asked(calls)
    end
  end

  test "a grant that is as old as a cancellation is signed again, once", %{calls: calls} do
    ann = enter(:ann)
    offer(ann)
    {from, first} = opened(ann)
    Process.sleep(2)
    GenServer.reply(from, {:error, {:refused, :ended}})
    {from, second} = opened(ann)
    assert claims(second.grant)["issued_at"] > claims(first.grant)["issued_at"]
    assert Map.delete(first, :grant) == Map.delete(second, :grant)
    GenServer.reply(from, {:error, {:refused, :ended}})
    assert_receive {:ann, {:closed, :unavailable}}
    nothing_asked(calls)
  end

  test "a lease that has ended signs no grant, even before its event is read", %{calls: calls} do
    ann = enter(:ann)
    :sys.suspend(calls)
    offer(ann)
    :ok = VoiceLeases.cancel_authority(@scope)
    :sys.resume(calls)
    assert_receive {:ann, {:closed, :authority}}
    nothing_asked(calls)
  end

  test "a seat without a grant ends, and its offer does not wait for ever", %{calls: calls} do
    ann = enter(:ann)
    # No grant lasts this long.
    :sys.replace_state(VoiceLeases, &update_in(&1.leases[ann.lease.token].expires_at, fn at -> at + 60_000 end))
    offer(ann)
    assert_receive {:ann, {:closed, :unavailable}}
    refute live?(ann)
    nothing_asked(calls)
  end

  test "a client has one offer on its way, and not one after another", %{calls: calls} do
    ann = enter(:ann)
    offer(ann)
    {from, _} = opened(ann)
    offer(ann)
    assert_receive {:ann, {:closed, :protocol}}
    nothing_asked(calls)
    # The answer to the first one comes too late.
    answer(from, ann)
    assert settle(calls).seats == %{}
    refute_received {:ann, _}

    # However long the SFU takes.
    cat = enter(:cat)
    offer(cat)
    opened(cat)
    wait(calls, cat)
    offer(cat)
    assert_receive {:cat, {:closed, :protocol}}
    nothing_asked(calls)

    bob = join(:bob)
    offer(bob)
    assert_receive {:bob, {:closed, :protocol}}
    nothing_asked(calls)
    refute live?(bob)
  end

  # As if the client had waited since its last offer.
  defp wait(calls, %{id: id}), do: :sys.replace_state(calls, &update_in(&1.seats[id].offered_at, fn at -> at - 5_000 end))

  test "a later offer restarts the connection, and its failure is not the end without an SFU", %{calls: calls} do
    ann = join(:ann)
    id = ann.id
    wait(calls, ann)
    offer(ann, "again")
    assert_receive {:sfu, from, {:restart, ^id, "again"}}
    GenServer.reply(from, {:ok, "second"})
    assert_receive {:ann, {:answer, "second", nil}}

    wait(calls, ann)
    offer(ann, "third")
    assert_receive {:sfu, from, {:restart, ^id, "third"}}
    GenServer.reply(from, {:error, :unavailable})
    settle(calls)
    refute_received {:ann, _}
    assert live?(ann)

    bob = join(:bob, %{channel: "lounge"})
    wait(calls, bob)
    offer(bob, "bad")
    assert_receive {:sfu, from, {:restart, _, "bad"}}
    GenServer.reply(from, {:error, :offer})
    assert_receive {:bob, {:closed, :protocol}}
  end

  # Renewed a little later, as the socket will do it.
  defp renew(seat) do
    Process.sleep(2)
    expires = System.system_time(:millisecond) + 900_000
    {:ok, lease} = VoiceLeases.renew(@scope, seat.lease.token, seat.session, expires)
    {lease, run(seat.pid, fn -> VoiceCalls.renewed(lease) end)}
  end

  test "a renewal reaches the SFU with a later grant, also when it was busy or away", %{calls: calls} do
    ann = enter(:ann)
    id = ann.id
    offer(ann)
    {from, _} = opened(ann)
    assert {_, {:ok, %{resumed: true, expires_in_ms: left}}} = renew(ann)
    assert left in 50_000..60_000
    nothing_asked(calls)
    answer(from, ann)
    assert_receive {:sfu, from, {:renew, ^id, grant}}
    assert claims(grant)["expires_at"] > ann.lease.expires_at

    GenServer.reply(from, {:error, :unavailable})
    assert_receive {:sfu, from, {:renew, ^id, grant}}, 3_000
    GenServer.reply(from, {:ok, claims(grant)["expires_at"]})
    {lease, {:ok, _}} = renew(ann)
    assert_receive {:sfu, from, {:renew, ^id, grant}}
    assert claims(grant)["expires_at"] == lease.expires_at

    # Another client's renewal gets no credentials.
    bob = join(:bob)
    assert run(bob.pid, fn -> VoiceCalls.renewed(lease) end) == {:error, :unavailable}
    GenServer.reply(from, {:error, {:refused, :unknown}})
    assert_receive {:ann, {:closed, :unavailable}}
    assert run(ann.pid, fn -> VoiceCalls.renewed(lease) end) == {:error, :unavailable}
  end

  test "a member keeps one relay ID that says nothing about them", %{calls: calls} do
    relay = fn seat -> seat.ready.turn.username |> String.split(":") |> List.last() end
    person = person()
    first = enter(:ann, %{person: person})
    second = enter(:ann, %{person: person, channel: "lounge"})
    other = enter(:bob)
    assert relay.(first) == relay.(second)
    assert relay.(first) != relay.(other)
    refute person.member =~ relay.(first) or first.id == relay.(first)

    # It stays for longer than a relay, and then goes.
    VoiceClient.stop(second.pid)
    send(calls, :sweep)
    assert map_size(settle(calls).relays) == 2
    :sys.replace_state(calls, fn state -> %{state | relays: Map.new(state.relays, fn {member, {id, at}} -> {member, {id, at - 900_001}} end)} end)
    send(calls, :sweep)
    assert Map.keys(settle(calls).relays) == [other.member]
  end

  test "a lost client or a refused admission leaves nothing behind", %{calls: calls} do
    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    ann = enter(:ann)
    id = ann.id
    VoiceClient.stop(ann.pid)
    assert_receive {:voice_cancel, %{reason: :leave, seats: [%{seat_id: ^id}]}}
    refute live?(ann)

    for {changes, reason} <- [
          {%{session_expires: System.system_time(:millisecond) + 1_500}, :unavailable},
          {%{session_expires: 0}, :unavailable}
        ],
        do: assert(VoiceClient.enter(VoiceClient.start(:bob), @scope, person(), changes) == {:error, reason})

    assert :sys.get_state(VoiceLeases).reservations == %{}
    {:ok, reservation} = VoiceLeases.reserve(@scope, person().session)
    :ok = VoiceLeases.cancel_authority(@scope)
    seat = %{member: person().member, generation: 3, channel: "voice", seat: "listen", session_expires: System.system_time(:millisecond) + 60_000}
    options = %{muted: false, deafened: false, takeover: true, resume: false, session: person().session}
    assert VoiceCalls.enter(reservation, seat, options) == {:error, :authority}
    for i <- 1..16, do: enter(:many, %{person: person(), channel: "full#{div(i, 99)}"})
    assert VoiceClient.enter(VoiceClient.start(:bob), @scope, person(), %{channel: "full0"}) == {:error, :full}
    assert :sys.get_state(VoiceLeases).reservations == %{}
    assert map_size(settle(calls).seats) == 16
  end

  test "without the SFU's or the lease process every call ends", %{calls: calls, sfu: sfu} do
    ann = join(:ann)
    monitor = Process.monitor(calls)
    # It may hear of the end below before it hears of the monitor.
    settle(calls)
    Process.exit(sfu, :kill)
    assert_receive {:DOWN, ^monitor, _, _, {:shutdown, :voice_stopped}}
    assert VoiceCalls.finish(ann.id) == {:error, :unavailable}
    # The next one knows none of the seats, so their leases end.
    assert live?(ann)
    start_sfu(self(), :second)
    calls = start_supervised!({VoiceCalls, options()}, id: :next, restart: :temporary)
    refute live?(ann)
    monitor = Process.monitor(calls)
    settle(calls)
    :ok = stop_supervised(VoiceLeases)
    assert_receive {:DOWN, ^monitor, _, _, {:shutdown, :voice_stopped}}
  end
end
