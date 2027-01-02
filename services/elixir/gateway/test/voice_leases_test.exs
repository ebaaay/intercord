defmodule Intercord.Gateway.VoiceLeasesTest do
  use ExUnit.Case, async: false

  alias Intercord.Gateway.{LiveFeed, VoiceLeases, VoiceReview}

  @scope {"https://intercord.test", "community"}
  @other {"https://intercord.test", "other"}

  setup do
    start_supervised!(VoiceLeases)
    :ok
  end

  defp seat(fields \\ %{}) do
    Map.merge(
      %{
        member: "m_member",
        generation: 3,
        channel: "voice",
        seat: "listen",
        session_expires: 900_000
      },
      fields
    )
  end

  defp admit(scope, session, now, fields \\ %{}) do
    {:ok, reservation} = VoiceLeases.reserve(scope, session, now)
    {:ok, lease} = VoiceLeases.admit(reservation, seat(Map.put_new(fields, :member, session)), now)
    lease
  end

  defp entry(lease), do: Map.take(lease, [:seat_id, :expires_at])

  test "leases are bound to scope, session and generation and expire on renewal" do
    lease = admit(@scope, "session-a", 1_000, %{seat: "publish"})
    assert %{channel: "voice", seat: "publish", generation: 3, expires_at: 61_000} = lease

    assert {:ok, %{generation: 3, seat_id: seat_id}} =
             VoiceLeases.lookup(@scope, lease.token, "session-a", 1_001)

    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "session-b", 1_001)
    assert {:error, :expired} = VoiceLeases.lookup(@other, lease.token, "session-a", 1_001)

    assert {:ok, %{seat_id: ^seat_id, expires_at: 62_000}} =
             VoiceLeases.renew(@scope, lease.token, "session-a", 900_000, 2_000)

    assert {:error, :expired} =
             VoiceLeases.renew(@scope, lease.token, "session-b", 900_000, 2_000)

    assert {:error, :unauthorized} = VoiceLeases.revoke(@scope, lease.token, "session-b")
    assert :ok = VoiceLeases.revoke(@scope, lease.token, "session-a")
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "session-a", 2_001)
  end

  test "every lease has its own seat ID, unrelated to the lease token" do
    leases = for i <- 1..3, do: admit(@scope, "session-a", 1_000, %{member: "m_#{i}"})
    assert leases |> Enum.uniq_by(& &1.seat_id) |> length() == 3

    for lease <- leases do
      assert {:ok, <<_::128>>} = Base.url_decode64(lease.seat_id, padding: false)
      assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.seat_id, "session-a", 1_001)
    end
  end

  test "a new seat replaces the member's earlier one, and another sign-in needs a takeover" do
    admit = fn session, fields ->
      {:ok, reservation} = VoiceLeases.reserve(@scope, session, 1_000)
      VoiceLeases.admit(reservation, seat(Map.merge(%{member: "m_same"}, fields)), 1_000)
    end

    foreign = admit(@other, "first", 1_000, %{member: "m_same"})
    other = admit(@scope, "first", 1_000, %{member: "m_other"})
    {:ok, first} = admit.("first", %{})
    {:ok, _, _} = VoiceLeases.subscribe(@scope)

    # Two devices that retry by themselves do not take the seat from each other.
    for fields <- [%{}, %{takeover: false}, %{channel: "lounge"}],
        do: assert({:error, :replaced} = admit.("second", fields))

    refute_received {:voice_cancel, _}
    assert {:ok, _} = VoiceLeases.lookup(@scope, first.token, "first", 1_001)

    # The same sign-in, also with its next bearer, and a click anywhere do.
    assert {:ok, second} = admit.("first", %{channel: "lounge"})
    assert_received {:voice_cancel, event}
    assert event == %{scope: @scope, target: :seats, reason: :replaced, seats: [entry(first)]}
    :ok = VoiceLeases.follow(@scope, "first", "next", 1_000)
    assert {:ok, third} = admit.("next", %{takeover: false})
    assert_received {:voice_cancel, %{seats: [ended]}}
    assert ended == entry(second)
    assert {:ok, fourth} = admit.("second", %{takeover: true})
    assert_received {:voice_cancel, %{seats: [ended]}}
    assert ended == entry(third)

    assert {:error, :expired} = VoiceLeases.lookup(@scope, third.token, "next", 1_001)
    assert {:ok, _} = VoiceLeases.lookup(@scope, fourth.token, "second", 1_001)
    assert {:ok, _} = VoiceLeases.lookup(@scope, other.token, "first", 1_001)
    assert {:ok, _} = VoiceLeases.lookup(@other, foreign.token, "first", 1_001)
    refute_received {:voice_cancel, _}
  end

  # A call of two members. The first one shows a camera and a screen.
  defp pictures(now \\ 1_000) do
    enter = fn member, fields ->
      {:ok, reservation} = VoiceLeases.reserve(@scope, member, now)
      VoiceLeases.admit(reservation, seat(Map.merge(%{member: member}, fields)), now)
    end

    for member <- ["ann", "ben"], do: {:ok, _} = enter.(member, %{seat: "publish"})
    enter
  end

  defp live do
    {:ok, %{seats: seats}, _} = VoiceLeases.subscribe(@scope)
    Enum.map(seats, & &1.seat_id) |> Enum.sort()
  end

  defp ended(events \\ []) do
    receive do
      {:voice_cancel, %{reason: reason, seats: seats}} -> ended(events ++ Enum.map(seats, &{&1.seat_id, reason}))
    after
      0 -> Enum.sort(events)
    end
  end

  test "a member has one seat for each source and direction beside the one for voice" do
    enter = pictures()
    camera = %{source: "camera", seat: "send"}
    {:ok, first} = enter.("ann", camera)
    assert %{source: "camera", seat: "send", channel: "voice"} = first
    {:ok, screen} = enter.("ann", %{camera | source: "screen"})
    {:ok, watch} = enter.("ben", %{camera | seat: "watch"})
    {:ok, _} = enter.("ben", %{source: "screen", seat: "watch"})
    assert length(live()) == 6

    # One sender of each source in a room, whoever it is.
    assert {:error, :full} = enter.("ben", camera)
    # Again in the same place replaces it. Whoever watched must ask again.
    {:ok, again} = enter.("ann", camera)
    assert ended() == Enum.sort([{first.seat_id, :replaced}, {watch.seat_id, :leave}])
    assert again.seat_id in live() and screen.seat_id in live()

    # A second voice seat still replaces the first, and takes the pictures with it.
    {:ok, _} = enter.("ann", %{seat: "listen"})
    gone = ended()
    assert length(gone) == 4
    assert {again.seat_id, :replaced} in gone and {screen.seat_id, :replaced} in gone
    assert length(live()) == 2
  end

  test "a picture needs the voice seat of the same sign-in, membership and room" do
    enter = pictures()
    camera = %{source: "camera", seat: "send"}
    assert {:error, :no_call} = enter.("eve", camera)
    assert {:error, :no_call} = enter.("ann", Map.put(camera, :channel, "lounge"))
    assert {:error, :no_call} = enter.("ann", Map.put(camera, :generation, 4))
    {:ok, other} = VoiceLeases.reserve(@scope, "other sign-in", 1_000)
    assert {:error, :no_call} = VoiceLeases.admit(other, seat(Map.put(camera, :member, "ann")), 1_000)
    {:ok, other} = VoiceLeases.reserve(@other, "ann", 1_000)
    assert {:error, :no_call} = VoiceLeases.admit(other, seat(Map.put(camera, :member, "ann")), 1_000)

    assert {:error, :no_picture} = enter.("ben", %{camera | seat: "watch"})
    {:ok, _} = enter.("ann", camera)
    assert {:error, :no_picture} = enter.("ben", %{source: "screen", seat: "watch"})
    assert {:ok, _} = enter.("ben", %{camera | seat: "watch"})
  end

  test "no picture is left when the voice seat ends, whatever ended it" do
    kick = fn ->
      # No channel, so that nobody asks the worker about the others.
      change = %{process: Process.whereis(VoiceLeases), at: System.monotonic_time(:millisecond), channels: [], transfer: nil, member: {"ann", 3}}
      {:ok, _} = GenServer.call(VoiceLeases, {:review, @scope, change})
    end

    ends = [
      {:leave, fn voice -> VoiceLeases.revoke(@scope, voice.token, "ann") end},
      {:leave, fn voice -> VoiceLeases.give_up(@scope, voice.token) end},
      {:denied, fn voice -> VoiceLeases.revoke(@scope, voice.token, "ann", :denied) end},
      {:session, fn _ -> VoiceLeases.revoke_session(@scope, "ann") end},
      {:expired, fn voice -> VoiceLeases.held(@scope, voice.token, voice.expires_at) end},
      {:authority, fn _ -> kick.() end},
      {:authority, fn voice -> VoiceLeases.finish_review(@scope, [voice.token], []) end}
    ]

    for {reason, stop} <- ends do
      now = System.system_time(:millisecond)
      {:ok, _, _} = VoiceLeases.subscribe(@scope)
      far = %{session_expires: now + 900_000}

      enter = fn member, fields ->
        {:ok, reservation} = VoiceLeases.reserve(@scope, member, now)
        {:ok, lease} = VoiceLeases.admit(reservation, seat(fields |> Map.merge(far) |> Map.put(:member, member)), now)
        lease
      end

      [voice, ben] = for member <- ["ann", "ben"], do: enter.(member, %{seat: "publish"})
      camera = enter.("ann", %{source: "camera", seat: "send"})
      screen = enter.("ben", %{source: "screen", seat: "send"})
      watches = enter.("ann", %{source: "screen", seat: "watch"})
      watched = enter.("ben", %{source: "camera", seat: "watch"})
      ended()
      stop.(voice)

      expected = [{voice.seat_id, reason}, {camera.seat_id, reason}, {watches.seat_id, reason}, {watched.seat_id, :leave}]
      assert {reason, ended()} == {reason, Enum.sort(expected)}
      assert live() == Enum.sort([ben.seat_id, screen.seat_id])
      :ok = VoiceLeases.cancel_authority(@scope)
      assert live() == []
      ended()
    end
  end

  test "losing only the right to send ends the picture and not the call" do
    enter = pictures()
    {:ok, camera} = enter.("ann", %{source: "camera", seat: "send"})
    {:ok, watch} = enter.("ben", %{source: "camera", seat: "watch"})
    before = live()
    :ok = VoiceLeases.finish_review(@scope, [camera.token], [])
    assert ended() == Enum.sort([{camera.seat_id, :authority}, {watch.seat_id, :leave}])
    assert live() == before -- [camera.seat_id, watch.seat_id]
  end

  test "pictures take no place from voice" do
    enter = pictures()
    {:ok, _} = enter.("ann", %{source: "camera", seat: "send"})
    {:ok, _} = enter.("ben", %{source: "camera", seat: "watch"})
    for i <- 3..64, do: {:ok, _} = enter.("m_#{i}", %{})
    assert {:error, :full} = enter.("m_65", %{})
    assert length(live()) == 66
  end

  test "a refused replacement leaves the earlier seat" do
    first = admit(@scope, "first", 1_000, %{member: "m_same", channel: "lounge"})
    for i <- 1..64, do: admit(@scope, "member#{i}", 1_000)
    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    {:ok, full} = VoiceLeases.reserve(@scope, "first", 1_000)
    assert {:error, :full} = VoiceLeases.admit(full, seat(%{member: "m_same"}), 1_000)

    {:ok, late} = VoiceLeases.reserve(@scope, "first", 1_000)
    fields = %{member: "m_same", session_expires: 1_000, channel: "lounge"}
    assert {:error, :revoked} = VoiceLeases.admit(late, seat(fields), 1_000)
    refute_received {:voice_cancel, _}
    assert {:ok, _} = VoiceLeases.lookup(@scope, first.token, "first", 1_001)
  end

  test "a room has 64 places and 16 for publishers, without the seat that is replaced" do
    enter = fn member, fields ->
      {:ok, reservation} = VoiceLeases.reserve(@scope, member, 1_000)
      VoiceLeases.admit(reservation, seat(Map.merge(%{member: member, takeover: true}, fields)), 1_000)
    end

    for i <- 1..16, do: {:ok, _} = enter.("m_#{i}", %{seat: "publish"})
    assert {:error, :full} = enter.("m_17", %{seat: "publish"})
    assert {:ok, _} = enter.("m_16", %{seat: "publish"})
    assert {:ok, _} = enter.("m_17", %{seat: "publish", channel: "lounge"})
    for i <- 18..65, do: {:ok, _} = enter.("m_#{i}", %{})
    assert {:error, :full} = enter.("m_66", %{})
    assert {:ok, _} = enter.("m_65", %{})
    assert {:ok, _} = enter.("m_66", %{channel: "lounge"})
    assert {:ok, %{seats: seats}, _} = VoiceLeases.subscribe(@scope)
    assert length(seats) == 66
  end

  test "the scope caps seats and reuses a vacated place" do
    room = &%{channel: "room#{div(&1, 64)}"}
    first = admit(@scope, "first", 1000, Map.put(room.(0), :member, "m_same"))
    for i <- 1..255, do: admit(@scope, "member#{i}", 1000, room.(i))
    {:ok, extra} = VoiceLeases.reserve(@scope, "extra", 1000)
    assert {:error, :busy} = VoiceLeases.admit(extra, seat(), 1000)
    # Somebody who has a seat needs no further place.
    {:ok, again} = VoiceLeases.reserve(@scope, "first", 1000)
    assert {:ok, first} = VoiceLeases.admit(again, seat(%{member: first.member}), 1000)
    :ok = VoiceLeases.revoke(@scope, first.token, "first")
    assert %{member: "m_same"} = admit(@scope, "second", 1000, %{member: first.member})
  end

  test "a lease never outlives the member session" do
    lease = admit(@scope, "session-a", 1_000, %{session_expires: 5_000})
    assert lease.expires_at == 5_000

    assert {:ok, %{expires_at: 5_000}} =
             VoiceLeases.renew(@scope, lease.token, "session-a", 5_000, 4_000)

    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "session-a", 5_000)

    {:ok, reservation} = VoiceLeases.reserve(@scope, "session-a", 6_000)

    assert {:error, :revoked} =
             VoiceLeases.admit(reservation, seat(%{session_expires: 6_000}), 6_000)
  end

  test "a revocation during an admission in flight refuses the lease" do
    for revoke <- [
          fn -> VoiceLeases.cancel_authority(@scope) end,
          fn -> VoiceLeases.revoke_session(@scope, "session-a") end
        ] do
      {:ok, reservation} = VoiceLeases.reserve(@scope, "session-a", 1_000)
      :ok = revoke.()
      assert {:error, :revoked} = VoiceLeases.admit(reservation, seat(), 1_001)
      assert {:ok, %{seats: []}, _} = VoiceLeases.subscribe(@scope)
    end
  end

  test "unrelated revocations do not refuse an admission in flight" do
    {:ok, reservation} = VoiceLeases.reserve(@scope, "session-a", 1_000)
    :ok = VoiceLeases.cancel_authority(@other)
    :ok = VoiceLeases.revoke_session(@scope, "session-b")
    :ok = VoiceLeases.revoke_session(@other, "session-a")
    assert {:ok, %{expires_at: 61_000}} = VoiceLeases.admit(reservation, seat(), 1_001)
  end

  test "a reservation is used once and expires" do
    {:ok, reservation} = VoiceLeases.reserve(@scope, "session-a", 1_000)
    assert {:ok, _} = VoiceLeases.admit(reservation, seat(), 1_001)
    assert {:error, :revoked} = VoiceLeases.admit(reservation, seat(), 1_002)
    assert {:error, :revoked} = VoiceLeases.admit(make_ref(), seat(), 1_002)

    {:ok, late} = VoiceLeases.reserve(@scope, "session-a", 1_000)
    assert {:error, :revoked} = VoiceLeases.admit(late, seat(), 11_000)
  end

  test "a subscriber learns the exact seats that a session or lease ends" do
    first = admit(@scope, "session-a", 1_000)
    second = admit(@scope, "session-a", 1_000, %{member: "m_second", seat: "publish"})
    kept = admit(@scope, "session-b", 1_000)
    foreign = admit(@other, "session-a", 1_000)

    assert {:ok, %{at: at, seats: seats}, pid} = VoiceLeases.subscribe(@scope)
    assert_in_delta at, System.system_time(:millisecond), 5_000
    assert pid == Process.whereis(VoiceLeases)
    assert Enum.sort(seats) == Enum.sort(Enum.map([first, second, kept], &entry/1))

    :ok = VoiceLeases.revoke(@scope, first.token, "session-a")
    assert_received {:voice_cancel, event}
    assert event == %{scope: @scope, target: :seats, reason: :leave, seats: [entry(first)]}

    # The event is already in the mailbox when the revoking call returns.
    :ok = VoiceLeases.revoke_session(@scope, "session-a")
    assert_received {:voice_cancel, event}
    assert event == %{scope: @scope, target: :seats, reason: :session, seats: [entry(second)]}

    :ok = VoiceLeases.revoke(@scope, kept.token, "session-b", :denied)
    assert_received {:voice_cancel, %{reason: :denied, seats: [denied]}}
    assert denied == entry(kept)

    # Nothing to cancel, and another community's seats, send nothing.
    :ok = VoiceLeases.revoke_session(@scope, "session-a")
    :ok = VoiceLeases.revoke(@scope, first.token, "session-a")
    :ok = VoiceLeases.revoke(@other, foreign.token, "session-a")
    refute_received {:voice_cancel, _}
  end

  test "a changed channel cancels its own seats and every admission under way" do
    first = admit(@scope, "session-a", 1_000)
    second = admit(@scope, "session-b", 1_000)
    kept = admit(@scope, "session-a", 1_000, %{member: "m_kept", channel: "lounge"})
    foreign = admit(@other, "session-a", 1_000)
    {:ok, joining} = VoiceLeases.reserve(@scope, "session-c", 1_000)
    {:ok, _, _} = VoiceLeases.subscribe(@scope)

    {:ok, late} = VoiceLeases.reserve(@scope, "session-d", 1_000)
    assert {:ok, joined} = VoiceLeases.admit(joining, seat(%{channel: "lounge"}), 1_001)

    :ok = VoiceReview.change(@scope, process: Process.whereis(VoiceLeases), channels: ["voice"])
    {:ok, reviewed, _} = VoiceLeases.unchecked(VoiceLeases, @scope)
    :ok = VoiceLeases.finish_review(@scope, Enum.map(reviewed, &elem(&1, 0)), [])
    assert_received {:voice_cancel, %{target: :seats, reason: :authority, seats: seats}}
    assert Enum.sort(seats) == Enum.sort([entry(first), entry(second)])
    assert {:error, :expired} = VoiceLeases.lookup(@scope, first.token, "session-a", 1_002)

    for {scope, lease, session} <- [{@scope, kept, "session-a"}, {@scope, joined, "session-c"}, {@other, foreign, "session-a"}],
        do: assert({:ok, _} = VoiceLeases.lookup(scope, lease.token, session, 1_002))

    # The worker may have admitted this one before the change.
    assert {:error, :revoked} = VoiceLeases.admit(late, seat(), 1_002)
    refute_received {:voice_cancel, _}
  end

  test "a change of rights cancels the whole community and no other, a catalog notice nobody" do
    lease = admit(@scope, "session-a", 1_000)
    foreign = admit(@other, "session-a", 1_000)
    {:ok, _, _} = VoiceLeases.subscribe(@scope)

    :ok = LiveFeed.publish_catalog(elem(@scope, 0), elem(@scope, 1))
    :sys.get_state(LiveFeed)
    assert {:ok, _} = VoiceLeases.lookup(@scope, lease.token, "session-a", 1_001)
    refute_received {:voice_cancel, _}

    :ok = VoiceLeases.cancel_authority(@scope)
    assert_received {:voice_cancel, event}

    assert event == %{
             scope: @scope,
             target: :community,
             reason: :authority,
             seats: [entry(lease)]
           }

    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "session-a", 1_002)
    assert {:ok, _} = VoiceLeases.lookup(@other, foreign.token, "session-a", 1_002)

    # An SFU may hold a seat this process no longer knows, so say it anyway.
    :ok = VoiceLeases.cancel_authority(@scope)
    assert_received {:voice_cancel, %{target: :community, seats: []}}
  end

  test "expiry cancels a seat without any later request" do
    now = System.system_time(:millisecond)
    {:ok, _, server} = VoiceLeases.subscribe(@scope)
    lease = admit(@scope, "session-a", now, %{session_expires: now + 60})

    # Slow machines may take far longer than the lease lasts.
    assert_receive {:voice_cancel, event}, 10_000
    assert event == %{scope: @scope, target: :seats, reason: :expired, seats: [entry(lease)]}

    # The timer of a lease that was renewed in the meantime does not end it.
    renewed = admit(@scope, "session-a", now, %{session_expires: now + 800_000})
    send(server, {:expire, renewed.token})
    assert {:ok, _} = VoiceLeases.lookup(@scope, renewed.token, "session-a", now)
    refute_received {:voice_cancel, _}
  end

  test "a late renewal never shortens a lease" do
    lease = admit(@scope, "session-a", 1_000)

    {:ok, %{expires_at: 61_040}} =
      VoiceLeases.renew(@scope, lease.token, "session-a", 900_000, 1_040)

    # An earlier renewal arrives second. A grant may already say 61_040.
    assert {:ok, %{expires_at: 61_040}} =
             VoiceLeases.renew(@scope, lease.token, "session-a", 900_000, 1_020)

    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    :ok = VoiceLeases.cancel_authority(@scope)
    assert_received {:voice_cancel, %{seats: [%{expires_at: 61_040}]}}
  end

  test "a snapshot is dated when it is taken, not when it was asked for" do
    lease = admit(@scope, "session-a", 1_000)
    server = Process.whereis(VoiceLeases)
    :sys.suspend(server)
    revoke = Task.async(fn -> VoiceLeases.revoke(@scope, lease.token, "session-a") end)
    wait_for_calls(server, 1)
    subscribe = Task.async(fn -> VoiceLeases.subscribe(@scope) end)
    wait_for_calls(server, 2)

    # The seat is still live here, so a grant may carry this time.
    Process.sleep(5)
    issued_at = System.system_time(:millisecond)
    :sys.resume(server)
    assert Task.await(revoke) == :ok

    # The subscriber saw no event for the seat. Only `at` tells it to refuse.
    assert {:ok, %{at: at, seats: []}, ^server} = Task.await(subscribe)
    assert issued_at <= at
  end

  defp wait_for_calls(server, count) do
    {:messages, messages} = Process.info(server, :messages)

    if Enum.count(messages, &match?({:"$gen_call", _, _}, &1)) < count do
      Process.sleep(1)
      wait_for_calls(server, count)
    end
  end

  test "reservations are released and capped per session and in total" do
    reserve = fn session, now -> VoiceLeases.reserve(@scope, session, now) end
    held = for _ <- 1..4, do: elem({:ok, _} = reserve.("session-a", 1_000), 1)
    assert reserve.("session-a", 1_000) == {:error, :busy}
    assert {:ok, _} = reserve.("session-b", 1_000)

    :ok = VoiceLeases.release(hd(held))
    assert {:error, :revoked} = VoiceLeases.admit(hd(held), seat(), 1_001)
    assert {:ok, _} = reserve.("session-a", 1_001)
    :ok = VoiceLeases.release(make_ref())

    # The rest of the room fills up with other sessions, then refuses.
    results = for n <- 1..400, do: reserve.("session-#{n}", 1_001)
    assert Enum.count(results, &match?({:ok, _}, &1)) == 251
    assert reserve.("session-c", 1_001) == {:error, :busy}
    assert map_size(:sys.get_state(VoiceLeases).reservations) == 256

    # Abandoned places come back without any help.
    assert {:ok, _} = reserve.("session-c", 11_001)
    assert map_size(:sys.get_state(VoiceLeases).reservations) == 1
  end

  test "an unanswered call is an error value, not an exit" do
    :ok = stop_supervised(VoiceLeases)
    unavailable = {:error, :unavailable}

    for result <- [
          VoiceLeases.reserve(@scope, "session-a"),
          VoiceLeases.admit(make_ref(), seat()),
          VoiceLeases.release(make_ref()),
          VoiceLeases.lookup(@scope, "token", "session-a"),
          VoiceLeases.renew(@scope, "token", "session-a", 900_000),
          VoiceLeases.held(@scope, "token"),
          VoiceLeases.give_up(@scope, "token"),
          VoiceLeases.revoke(@scope, "token", "session-a"),
          VoiceLeases.revoke_session(@scope, "session-a"),
          VoiceLeases.cancel_authority(@scope),
          VoiceLeases.subscribe(@scope)
        ] do
      assert result == unavailable
    end
  end

  test "a stopped subscriber is forgotten and a restart ends every seat" do
    parent = self()

    {pid, ref} =
      spawn_monitor(fn ->
        {:ok, _, _} = VoiceLeases.subscribe(@scope)
        send(parent, :subscribed)
        Process.sleep(:infinity)
      end)

    assert_receive :subscribed
    assert map_size(:sys.get_state(VoiceLeases).subscribers) == 1
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^ref, _, _, _}
    assert map_size(:sys.get_state(VoiceLeases).subscribers) == 0

    # A second snapshot does not double the events.
    for _ <- 1..2, do: {:ok, _, _} = VoiceLeases.subscribe(@scope)
    :ok = VoiceLeases.cancel_authority(@scope)
    assert_received {:voice_cancel, _}
    refute_received {:voice_cancel, _}

    lease = admit(@scope, "session-a", 1_000)
    {:ok, _, server} = VoiceLeases.subscribe(@scope)
    monitor = Process.monitor(server)
    :ok = stop_supervised(VoiceLeases)
    assert_receive {:DOWN, ^monitor, _, _, _}

    start_supervised!(VoiceLeases)
    assert {:ok, %{seats: []}, _} = VoiceLeases.subscribe(@scope)
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "session-a", 1_001)
  end

  test "leases, reservations and limits follow a session through its renewals" do
    lease = admit(@scope, "one", 0)
    {:ok, waiting} = VoiceLeases.reserve(@scope, "one", 0)
    assert :ok = VoiceLeases.follow(@scope, "one", "two", 0)
    assert :ok = VoiceLeases.follow(@scope, "one", "two", 0)
    assert :ok = VoiceLeases.follow(@scope, "two", "three", 0)

    # Another community and another session are not affected.
    assert {:error, :expired} = VoiceLeases.lookup(@other, lease.token, "three", 1)
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "four", 1)
    assert {:ok, _} = VoiceLeases.renew(@scope, lease.token, "three", 900_000, 1)

    # The places of one session are counted together, whichever digest it uses.
    for name <- ["two", "three", "one"],
        do: assert({:ok, _} = VoiceLeases.reserve(@scope, name, 1))

    assert {:error, :busy} = VoiceLeases.reserve(@scope, "three", 1)

    assert :ok = VoiceLeases.revoke_session(@scope, "three", 1)
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "one", 1)
    assert {:error, :revoked} = VoiceLeases.admit(waiting, seat(), 1)
  end

  test "a replaced digest means nothing once the worker has forgotten it" do
    minute = 60_000
    lease = admit(@scope, "one", 0)
    assert :ok = VoiceLeases.follow(@scope, "one", "two", 0)
    keep = fn name, at -> VoiceLeases.renew(@scope, lease.token, name, 100 * minute, at) end
    for at <- 1..14, do: assert({:ok, _} = keep.("two", at * 59_000))
    assert :ok = VoiceLeases.follow(@scope, "two", "three", 14 * minute)
    assert {:ok, _} = keep.("one", 14 * minute + 1)

    now = 15 * minute
    assert {:error, :expired} = keep.("one", now)
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "one", now)
    assert :ok = VoiceLeases.revoke_session(@scope, "one", now)
    # Not even as somebody else's first digest.
    assert :ok = VoiceLeases.follow(@scope, "one", "thief", now)
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "thief", now)

    # The sign-in itself goes on, and its next to last digest still counts.
    assert {:ok, _} = keep.("three", now)
    assert :ok = VoiceLeases.revoke_session(@scope, "two", now)
    assert {:error, :expired} = keep.("three", now)
  end

  test "the calls find and end a lease without any bearer, however long it lasts" do
    lease = admit(@scope, "one", 0)
    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    :ok = VoiceLeases.follow(@scope, "one", "two", 0)
    for at <- 1..16, do: {:ok, _} = VoiceLeases.renew(@scope, lease.token, "two", 2_000_000, at * 59_000)
    now = 16 * 59_000

    # The sign-in's first digest is long forgotten.
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "one", now)
    assert {:ok, %{session: "one", session_expires: 2_000_000, expires_at: until}} = VoiceLeases.held(@scope, lease.token, now)
    assert until == now + 60_000
    assert {:error, :expired} = VoiceLeases.held(@other, lease.token, now)
    :ok = VoiceLeases.give_up(@other, lease.token)
    :ok = VoiceLeases.give_up(@scope, "unknown")
    refute_received {:voice_cancel, _}
    :ok = VoiceLeases.give_up(@scope, lease.token)
    assert_received {:voice_cancel, %{target: :seats, reason: :leave, seats: [%{expires_at: ^until}]}}
    assert {:error, :expired} = VoiceLeases.held(@scope, lease.token, now)

    other = admit(@scope, "three", 0)
    assert {:error, :expired} = VoiceLeases.held(@scope, other.token, 60_000)
  end

  test "the socket renews a lease by its token, and a review in between comes first" do
    now = System.system_time(:millisecond)
    lease = admit(@scope, "one", now - 30_000, %{session_expires: now + 40_000})
    extend = fn scope, token, until, at, stamp -> VoiceLeases.extend(scope, token, until, at, stamp) end
    assert {:ok, longer} = extend.(@scope, lease.token, now + 50_000, now, lease.stamp)
    assert longer.expires_at == now + 50_000 and longer.seat_id == lease.seat_id
    assert {:ok, %{expires_at: until}} = extend.(@scope, lease.token, now + 900_000, now, lease.stamp)
    assert until == now + 60_000
    # An earlier one that arrives later takes nothing away.
    assert {:ok, %{expires_at: ^until}} = extend.(@scope, lease.token, now + 900_000, now - 9_000, lease.stamp)

    for {scope, token, until} <- [{@other, lease.token, now + 900_000}, {@scope, "unknown", now + 900_000}, {@scope, lease.token, now - 1}],
        do: assert(extend.(scope, token, until, now, lease.stamp) == {:error, :expired})

    :ok = VoiceReview.change(@scope, process: Process.whereis(VoiceLeases))
    assert extend.(@scope, lease.token, now + 900_000, now, lease.stamp) == {:error, :changed}
    {:ok, %{stamp: stamp, expires_at: ^until}} = VoiceLeases.held(@scope, lease.token)
    assert {:ok, _} = extend.(@scope, lease.token, now + 900_000, now, stamp)
    :ok = VoiceLeases.revoke_session(@scope, "one")
    assert extend.(@scope, lease.token, now + 900_000, now, stamp) == {:error, :expired}
  end

  test "an old link between two digests is forgotten" do
    assert :ok = VoiceLeases.follow(@scope, "one", "two", 0)
    assert :ok = VoiceLeases.follow(@scope, "other", "next", 16 * 60_000)
    refute Map.has_key?(:sys.get_state(VoiceLeases).first, {@scope, "two"})
  end

  # No worker answers here. The first change was saved 4.6 seconds ago.
  test "neither a later change nor a slow lease process puts off the end of an unchecked seat" do
    now = System.system_time(:millisecond)
    lease = admit(@scope, "session", now, %{session_expires: now + 800_000})
    server = Process.whereis(VoiceLeases)
    saved = System.monotonic_time(:millisecond) - 4_600
    # Both wait there before anybody can ask about the seat.
    :sys.suspend(server)

    changes =
      for options <- [[at: saved], []] do
        change = Task.async(fn -> VoiceReview.change(@scope, [process: server] ++ options) end)
        Process.sleep(50)
        change
      end

    :sys.resume(server)
    assert Task.await_many(changes) == [:ok, :ok]
    Process.sleep(600)
    assert VoiceLeases.held(@scope, lease.token) == {:error, :expired}
  end

  test "several changes at once ask the worker one question at a time" do
    Process.register(self(), Intercord.Gateway.MemberStore)
    now = System.system_time(:millisecond)
    admit(@scope, "session", now, %{session_expires: now + 800_000})
    for _ <- 1..5, do: :ok = VoiceReview.change(@scope, process: Process.whereis(VoiceLeases))
    assert_receive {:"$gen_call", _, _}
    refute_receive {:"$gen_call", _, _}, 200
  end
end
