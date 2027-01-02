defmodule Intercord.Gateway.VoicePicturesTest do
  # Cameras and screens beside a call: one seat for each, and none without the call.
  use Intercord.Gateway.VoiceCallsCase, async: false

  alias Intercord.Gateway.VoiceLeases

  defp view(seat), do: run(seat.pid, fn -> VoiceCalls.view(seat.id) end)
  defp finish(seat), do: run(seat.pid, fn -> VoiceCalls.finish(seat.id) end)
  defp attempt(person, source, seat, changes \\ %{}),
    do: VoiceClient.enter(VoiceClient.start(:other), @scope, Map.take(person, [:member, :session]), Map.merge(%{source: source, seat: seat}, changes))

  # Who shows what, as somebody in the room sees it.
  defp shown(seat) do
    {:ok, %{people: people}} = view(seat)
    for {member, entry} <- people, source <- [:camera, :screen], entry[source], into: %{}, do: {source, member}
  end

  defp ended(name, reason), do: assert_receive({^name, {:closed, ^reason}})

  defp room do
    ann = join(:ann)
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    assert_receive {:ann, :changed}
    view(ann)
    {ann, bob}
  end

  test "a picture has its own grant and seat, and the room learns who shows it", %{calls: calls} do
    {ann, bob} = room()
    camera = enter(:camera, %{person: Map.take(ann, [:member, :session]), source: "camera", seat: "send"})
    settle(calls)
    refute_received {:bob, :changed}
    assert shown(bob) == %{}
    offer(camera)
    {from, request} = opened(camera)
    assert %{"version" => 3, "source" => "camera", "seat" => "send", "member" => member} = claims(request.grant)
    assert member == ann.member
    assert %{muted: false, deafened: false} = request
    answer(from, camera)
    assert_receive {:camera, {:answer, "answer", nil}}
    for name <- [:ann, :bob], do: assert_receive({^name, :changed})
    assert shown(bob) == %{camera: ann.member} and shown(ann) == %{camera: ann.member}

    screen = show(:screen, bob, "screen")
    assert_receive {:bob, :changed}
    assert shown(bob) == %{camera: ann.member, screen: bob.member}
    watch = show(:watch, bob, "camera", "watch")
    assert claims(watch.request.grant)["seat"] == "watch"

    # A picture's client has no say about the room or anybody's sound.
    settle(calls)
    refute_received {:camera, _}
    refute_received {:watch, _}
    assert view(camera) == {:error, :unavailable}

    # One is stopped, and everything else goes on.
    assert finish(camera) == :ok
    ended(:watch, :leave)
    refute live?(camera) or live?(watch)
    assert_receive {:bob, :changed}
    assert shown(bob) == %{screen: bob.member}
    for seat <- [ann, bob, screen], do: assert(live?(seat))
    assert finish(screen) == :ok
    for seat <- [ann, bob], do: assert(live?(seat))
    assert map_size(settle(calls).members) == 2
  end

  test "no picture without an open call, and nothing to watch before somebody sends", %{calls: calls} do
    ann = enter(:ann)
    assert attempt(ann, "camera", "send") == {:error, :leave}
    assert attempt(person(), "camera", "send") == {:error, :leave}
    offer(ann)
    {from, _} = opened(ann)
    assert attempt(ann, "camera", "send") == {:error, :leave}
    answer(from, ann)
    assert_receive {:ann, {:answer, _, _}}
    assert attempt(ann, "camera", "watch") == {:error, :leave}
    assert attempt(ann, "camera", "send", %{channel: "lounge"}) == {:error, :leave}
    assert attempt(%{ann | session: person().session}, "camera", "send") == {:error, :leave}
    camera = enter(:camera, %{person: Map.take(ann, [:member, :session]), source: "camera", seat: "send"})
    # The SFU does not have the picture yet.
    assert attempt(ann, "camera", "watch") == {:error, :lost}
    offer(camera)
    {from, _} = opened(camera)
    answer(from, camera)
    assert_receive {:camera, {:answer, _, nil}}
    assert {:ok, _, _} = attempt(ann, "camera", "watch")
    assert attempt(ann, "screen", "watch") == {:error, :leave}
    assert :sys.get_state(VoiceLeases).reservations == %{}
    assert map_size(settle(calls).seats) == 3
  end

  test "a viewer hears whether the picture was stopped or lost, also one who asks too late", %{calls: calls} do
    watching = fn seat, name -> show(name, seat, "camera", "watch") end

    for {cause, told} <- [
          {&finish/1, :leave},
          {&VoiceLeases.finish_review(@scope, [&1.lease.token], []), :leave},
          {&VoiceLeases.revoke(@scope, &1.lease.token, &1.session, :denied), :leave},
          {fn seat -> offer(seat) end, :leave},
          {&event(calls, {:closed, &1.id, :media}), :lost},
          {&event(calls, {:closed, &1.id, :lost}), :lost},
          {&event(calls, {:closed, &1.id, :expired}), :lost},
          {&enter(:again, %{person: Map.take(&1, [:member, :session]), source: "camera", seat: "send"}), :lost},
          {fn seat ->
             VoiceClient.stop(seat.pid)
             send(calls, {:held, seat.id, elem(settle(calls).seats[seat.id].socket, 1)})
           end, :lost}
        ] do
      {ann, bob} = room()
      camera = show(:camera, ann, "camera")
      viewer = watching.(bob, :viewer)
      cause.(camera)
      ended(:viewer, told)
      refute live?(viewer)
      assert attempt(bob, "camera", "watch") == {:error, told}
      # Another picture and another room know nothing of it.
      assert attempt(bob, "screen", "watch") == {:error, :leave}

      # After a new one that is stopped, nobody waits any more.
      if told == :lost do
        again = show(:camera, ann, "camera", "send", %{takeover: true})
        finish(again)
        assert attempt(bob, "camera", "watch") == {:error, :leave}
      end

      :ok = VoiceLeases.cancel_authority(@scope)
      settle(calls)
      flush()
      :sys.replace_state(calls, &%{&1 | budgets: %{}})
    end

    # And not for ever.
    {ann, bob} = room()
    event(calls, {:closed, show(:camera, ann, "camera").id, :media})
    settle(calls)
    :sys.replace_state(VoiceLeases, fn state -> %{state | lost: Map.new(state.lost, fn {place, at} -> {place, at - 45_000} end)} end)
    assert attempt(bob, "camera", "watch") == {:error, :leave}
  end

  test "a second camera is refused, whoever wants to send it" do
    {ann, bob} = room()
    show(:camera, ann, "camera")
    assert attempt(bob, "camera", "send") == {:error, :full}
    show(:screen, bob, "screen")
    assert attempt(ann, "screen", "send") == {:error, :full}
    # Asking again replaces the own one.
    assert {:ok, _, _} = attempt(ann, "camera", "send")
    ended(:camera, :replaced)
  end

  test "pictures end with the voice seat, in every way and with its reason", %{calls: calls} do
    for {reason, cause} <- [
          {:authority, &VoiceLeases.finish_review(@scope, [&1.lease.token], [])},
          {:session, &VoiceLeases.revoke_session(@scope, &1.session)},
          {:denied, &VoiceLeases.revoke(@scope, &1.lease.token, &1.session, :denied)},
          {:leave, &finish/1},
          {:unavailable, &event(calls, {:closed, &1.id, :media})},
          {:expired, &event(calls, {:closed, &1.id, :expired})},
          # Two offers in a row break a rule.
          {:protocol, fn seat -> offer(seat) end},
          {:replaced, &enter(:again, %{person: Map.take(&1, [:member, :session])})}
        ] do
      {ann, bob} = room()
      show(:camera, ann, "camera")
      screen = show(:screen, bob, "screen")
      show(:own, ann, "screen", "watch")
      show(:viewer, bob, "camera", "watch")
      cause.(ann)
      for name <- [:camera, :own], do: ended(name, reason)
      ended(:viewer, :leave)
      assert live?(bob) and live?(screen)
      left = settle(calls).seats |> Map.values() |> Enum.map(& &1.lease.member) |> Enum.uniq()
      assert Enum.sort(left) == Enum.sort(if(reason == :replaced, do: [ann.member, bob.member], else: [bob.member]))
      :ok = VoiceLeases.cancel_authority(@scope)
      for name <- [:bob, :screen], do: ended(name, :authority)
      assert settle(calls).seats == %{}
      flush()
    end
  end

  defp flush, do: receive(do: (_ -> flush()), after: (0 -> :ok))

  test "why the SFU refuses a picture", %{calls: calls} do
    {ann, bob} = room()

    for {error, reason} <- [{{:refused, :unknown}, :leave}, {{:refused, :limit}, :full}, {{:refused, :grant}, :unavailable}, {:offer, :protocol}] do
      camera = enter(:camera, %{person: Map.take(ann, [:member, :session]), source: "camera", seat: "send"})
      offer(camera)
      {from, _} = opened(camera)
      GenServer.reply(from, {:error, error})
      ended(:camera, reason)
      refute live?(camera)
    end

    settle(calls)
    assert shown(bob) == %{} and live?(ann)
  end

  test "a lost client of a picture comes back to the same seat, and only to it", %{calls: calls} do
    {ann, bob} = room()
    camera = show(:camera, ann, "camera")
    viewer = show(:viewer, bob, "camera", "watch")
    token = camera.ready.resume_token
    VoiceClient.stop(camera.pid)
    settle(calls)
    assert shown(bob) == %{camera: ann.member} and live?(viewer)

    # The token of the camera is for no other seat.
    show(:screen, ann, "screen")
    assert attempt(ann, "screen", "send", %{resume: token}) == {:error, :replaced}
    # Nobody has that one, so it is a fresh join.
    assert {:ok, %{seat: "watch"}, %{resumed: false}} = attempt(ann, "camera", "watch", %{resume: token})
    voice = %{person: Map.take(ann, [:member, :session]), resume: token}
    assert VoiceClient.enter(VoiceClient.start(:other), @scope, voice.person, voice) == {:error, :replaced}

    assert {:resumed, lease, %{resumed: true, resume_token: ^token}, nil} = attempt(ann, "camera", "send", %{resume: token})
    assert lease.seat_id == camera.id
    nothing_asked(calls)
    assert live?(viewer)
  end

  test "joins of pictures take none of the member's joins of calls" do
    {ann, _} = room()
    for _ <- 1..10, do: attempt(ann, "screen", "watch")
    assert attempt(ann, "camera", "send") == {:error, :unavailable}
    assert VoiceCalls.spend(:join, ann.member) == :ok
  end
end
