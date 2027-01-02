defmodule Intercord.Gateway.VoiceRoomsTest do
  # Who sees whom in a call, and in which slot they hear them.
  use Intercord.Gateway.VoiceCallsCase, async: false

  defp view(seat), do: run(seat.pid, fn -> VoiceCalls.view(seat.id) end)
  defp entry(slot, muted \\ false, deafened \\ false), do: %{muted: muted, deafened: deafened, slot: slot, camera: false, screen: false}

  # The next view after the one message that says so.
  defp changed(%{name: name} = seat) do
    assert_receive {^name, :changed}
    {:ok, view} = view(seat)
    view
  end

  test "everyone in the room learns of a new seat, and nobody elsewhere", %{calls: calls} do
    ann = join(:ann, %{muted: true})
    assert ann.view == %{people: %{ann.member => entry(nil, true)}, speaking: []}
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 3}])
    assert bob.view.people == %{ann.member => entry(0, true), bob.member => entry(nil)}
    assert changed(ann).people == %{ann.member => entry(nil, true), bob.member => entry(3)}

    # Someone who only listens has no slot. Another room hears nothing of all this.
    eve = join(:eve, %{channel: "lounge"})
    assert eve.view.people == %{eve.member => entry(nil)}
    cat = join(:cat, %{seat: "listen", deafened: true}, [{ann, 0}, {bob, 1}])
    for seat <- [ann, bob], do: assert(changed(seat).people[cat.member] == entry(nil, false, true))
    event(calls, {:speaking, ann.id, true})
    assert changed(cat).speaking == [ann.member]
    settle(calls)
    refute_received {:eve, _}
    assert {:ok, %{people: people, speaking: []}} = view(eve)
    assert Map.keys(people) == [eve.member]
  end

  test "nobody is in the room before the SFU has opened the seat", %{calls: calls} do
    ann = join(:ann)
    bob = enter(:bob)
    assert view(bob) == {:error, :unavailable}
    offer(bob)
    {from, _} = opened(bob)
    flag(bob, :muted, true)
    enter(:cat, %{seat: "listen"})
    settle(calls)
    refute_received {_, :changed}
    assert {:ok, %{people: people}} = view(ann)
    assert Map.keys(people) == [ann.member]

    # A change meanwhile reaches the SFU and the first list.
    id = bob.id
    answer(from, bob, [{ann, 0}], [{ann, 0}])
    assert_receive {:bob, {:answer, _, view}}
    assert view.people[bob.member] == entry(nil, true)
    assert_receive {:sfu, _, {:set, ^id, true, false}}
  end

  test "one message for any number of changes, until the client asks", %{calls: calls} do
    ann = join(:ann)
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    for value <- [true, false, true], do: flag(bob, :deafened, value)
    event(calls, {:speaking, bob.id, true})
    settle(calls)
    assert changed(ann) == %{people: %{ann.member => entry(nil), bob.member => entry(0, false, true)}, speaking: [bob.member]}
    refute_received {:ann, :changed}
    for value <- [true, false, true], id = bob.id, do: assert_received({:sfu, _, {:set, ^id, false, ^value}})

    # Nothing has changed, and nobody can speak for somebody else.
    flag(bob, :deafened, true)
    event(calls, {:speaking, bob.id, true})
    run(ann.pid, fn -> VoiceCalls.flag(bob.id, :deafened, false) end)
    run(ann.pid, fn -> VoiceCalls.offer(bob.id, "offer") end)
    assert run(ann.pid, fn -> VoiceCalls.view(bob.id) end) == {:error, :unavailable}
    assert run(ann.pid, fn -> VoiceCalls.finish(bob.id) end) == :ok
    nothing_asked(calls)
    refute_received {:ann, _}
    assert live?(bob)
  end

  test "a speaker without a slot is left out until the slot is free", %{calls: calls} do
    ann = join(:ann, %{seat: "listen"})
    bob = join(:bob, %{}, [], [{ann, nil}])
    event(calls, {:speaking, bob.id, true})
    assert changed(ann) == %{people: %{ann.member => entry(nil)}, speaking: []}
    event(calls, {:slot, ann.id, bob.id, 4})
    assert changed(ann) == %{people: %{ann.member => entry(nil), bob.member => entry(4)}, speaking: [bob.member]}

    # A late word about a seat that is gone leaves nothing behind.
    run(bob.pid, fn -> VoiceCalls.finish(bob.id) end)
    event(calls, {:slot, ann.id, bob.id, 5})
    assert settle(calls).slots == %{}
  end

  test "a click takes the seat over, and the room sees one change instead of a goodbye", %{calls: calls} do
    ann = join(:ann)
    old = join(:old, %{}, [{ann, 0}], [{ann, 2}])
    changed(ann)
    bob = Map.take(old, [:member, :session])
    other = %{bob | session: person().session}

    # An automatic retry on another device gets nothing, and changes nothing.
    pid = VoiceClient.start(:retry)
    assert VoiceClient.enter(pid, @scope, other) == {:error, :replaced}
    settle(calls)
    refute_received {:old, _}
    assert live?(old)

    new = enter(:new, %{person: other, takeover: true, muted: true})
    assert_receive {:old, {:closed, :replaced}}
    refute live?(old)
    assert view(old) == {:error, :unavailable}
    # The seat that is gone must not end the new one.
    run(old.pid, fn -> VoiceCalls.finish(old.id) end)
    VoiceClient.stop(old.pid)
    {:ok, view} = view(ann)
    assert view.people[bob.member] == entry(2)
    # Somebody else already has the slot. Ann must not hear them as Bob.
    cat = join(:cat, %{}, [{ann, 0}], [{ann, 2}])
    {:ok, view} = view(ann)
    assert view.people[bob.member] == entry(nil) and view.people[cat.member] == entry(2)
    # Cat has no slot for Bob, so she does not see him yet.
    refute is_map_key(cat.view.people, bob.member)

    offer(new)
    {from, _} = opened(new)
    answer(from, new, [{ann, 0}, {cat, 1}], [{ann, 3}, {cat, 1}])
    assert_receive {:new, {:answer, _, _}}
    assert changed(ann).people[bob.member] == entry(3, true)
    assert live?(new)
  end

  test "joining again before the first audio keeps the member in the room, and no slot stays behind", %{calls: calls} do
    ann = join(:ann)
    old = join(:old, %{}, [{ann, 0}], [{ann, 2}])
    changed(ann)
    bob = Map.take(old, [:member, :session])
    enter(:second, %{person: bob})
    third = enter(:third, %{person: bob})
    assert {:ok, %{people: people}} = view(ann)
    assert people[bob.member] == entry(2)

    offer(third)
    {from, _} = opened(third)
    answer(from, third, [{ann, 0}], [{ann, 3}])
    assert_receive {:third, {:answer, _, _}}
    assert settle(calls).slots == %{{third.id, ann.id} => 0, {ann.id, third.id} => 3}

    last = enter(:last, %{person: bob})
    VoiceClient.stop(last.pid)
    assert settle(calls).slots == %{}
    assert {:ok, %{people: people}} = view(ann)
    assert Map.keys(people) == [ann.member]
  end

  test "a replaced seat leaves the room if the new one is elsewhere or never opens", %{calls: calls} do
    ann = join(:ann)
    eve = join(:eve, %{channel: "lounge"})
    bob = person()

    for {changes, stays?} <- [{%{channel: "lounge"}, false}, {%{}, true}] do
      # Nobody needs a slot to see someone who only listens.
      old = join(:bob, %{person: bob, seat: "listen"}, [{ann, 0}])
      assert is_map_key(changed(ann).people, bob.member)
      new = enter(:bob, Map.put(changes, :person, bob))
      assert_receive {:bob, {:closed, :replaced}}
      settle(calls)
      assert {:ok, %{people: people}} = view(ann)
      assert is_map_key(people, bob.member) == stays?
      # Nor is he there yet, where he is going.
      assert {:ok, %{people: people}} = view(eve)
      assert Map.keys(people) == [eve.member]
      VoiceClient.stop(new.pid)
      settle(calls)
      assert {:ok, %{people: people}} = view(ann)
      assert Map.keys(people) == [ann.member]
      refute live?(new)
      refute live?(old)
      assert_received {:ann, :changed}
    end
  end

  test "a seat that ends leaves the room, and what the SFU still says about it is ignored", %{calls: calls} do
    ann = join(:ann)
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    assert is_map_key(changed(ann).people, bob.member)
    :ok = VoiceLeases.finish_review(@scope, [bob.lease.token], [])
    assert Map.keys(changed(ann).people) == [ann.member]
    event(calls, {:speaking, bob.id, true})
    event(calls, {:slot, ann.id, bob.id, 3})
    assert settle(calls).slots == %{}
    refute_received {:ann, _}

    # The SFU can name somebody who has left since then.
    cat = join(:cat, %{}, [{ann, 0}, {bob, 1}], [{ann, 0}, {bob, 1}])
    assert Map.keys(cat.view.people) |> Enum.sort() == Enum.sort([ann.member, cat.member])
    assert map_size(settle(calls).slots) == 2
  end
end
