defmodule Intercord.Gateway.VoiceLimitsTest do
  # What one member, or one slow client, may use up.
  use Intercord.Gateway.VoiceCallsCase, async: false

  test "ten joins at once and then one each six seconds, for each member alone", %{calls: calls} do
    bob = person()
    attempt = fn changes -> VoiceClient.enter(VoiceClient.start(:bob), @scope, bob, changes) end
    for _ <- 1..10, do: assert({:ok, _, _} = attempt.(%{}))
    # Also with another sign-in, or a click.
    for changes <- [%{}, %{takeover: true}], do: assert(attempt.(changes) == {:error, :unavailable})
    assert VoiceClient.enter(VoiceClient.start(:bob), @scope, %{bob | session: person().session}) == {:error, :unavailable}
    assert {:ok, _, _} = VoiceClient.enter(VoiceClient.start(:ann), @scope, person())
    assert map_size(settle(calls).seats) == 2

    earlier = fn ms -> :sys.replace_state(calls, &%{&1 | budgets: Map.new(&1.budgets, fn {key, at} -> {key, at - ms} end)}) end
    earlier.(6_001)
    assert {:ok, _, _} = attempt.(%{})
    assert attempt.(%{}) == {:error, :unavailable}
    # Nothing stays behind when it is full again.
    earlier.(60_000)
    send(calls, :sweep)
    assert settle(calls).budgets == %{}
  end

  # The contract's own time, without moving a clock.
  test "a seat without an offer ends after ten seconds" do
    began = System.monotonic_time(:millisecond)
    idle = enter(:idle)
    busy = enter(:busy)
    offer(busy)
    {from, _} = opened(busy)
    assert_receive {:idle, {:closed, :protocol}}, 12_000
    assert System.monotonic_time(:millisecond) - began in 9_900..11_500
    refute live?(idle)
    # This one has sent its offer in time. The host is slow, not the client.
    answer(from, busy)
    assert_receive {:busy, {:answer, _, _}}
    assert live?(busy)
  end

  test "no more than eight offers are with the SFU at once, and the others follow in order", %{calls: calls} do
    seats = for index <- 1..12, do: enter(:many, %{channel: "room-#{index}"})
    Enum.each(seats, &offer/1)
    {now, [gone | later]} = Enum.split(seats, 8)
    asked = for seat <- now, do: {seat, elem(opened(seat), 0)}
    nothing_asked(calls)

    # One that has ended meanwhile costs the SFU nothing.
    run(gone.pid, fn -> VoiceCalls.finish(gone.id) end)
    [{first, from}, {second, other} | _] = asked
    answer(from, first)
    opened(hd(later))
    nothing_asked(calls)
    GenServer.reply(other, {:error, :unavailable})
    opened(Enum.at(later, 1))
    nothing_asked(calls)
    refute live?(second)

    # An offer for a live seat waits as well.
    wait(calls, first)
    offer(first, "again")
    nothing_asked(calls)
    {seat, from} = Enum.at(asked, 2)
    answer(from, seat)
    opened(Enum.at(later, 2))
    {seat, from} = Enum.at(asked, 3)
    answer(from, seat)
    assert_receive {:sfu, _, {:restart, _, "again"}}
    nothing_asked(calls)
  end

  test "an offer for a live seat that ends while it waits costs the SFU nothing", %{calls: calls} do
    ann = join(:ann)
    wait(calls, ann)
    seats = for index <- 1..8, do: enter(:many, %{channel: "room-#{index}"})
    Enum.each(seats, &offer/1)
    [{first, from} | _] = for seat <- seats, do: {seat, elem(opened(seat), 0)}
    offer(ann, "again")
    run(ann.pid, fn -> VoiceCalls.finish(ann.id) end)
    answer(from, first)
    nothing_asked(calls)
  end

  @tag :real_pace
  test "a client that does not ask for a change in time is cut off" do
    ann = join(:ann)
    join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    monitor = Process.monitor(ann.pid)
    assert_receive {:ann, :changed}
    refute_receive {:DOWN, ^monitor, _, _, _}, 1_800
    assert_receive {:DOWN, ^monitor, _, _, :killed}, 2_000
  end

  defp wait(calls, %{id: id}), do: :sys.replace_state(calls, &update_in(&1.seats[id].offered_at, fn at -> at - 5_000 end))
end
