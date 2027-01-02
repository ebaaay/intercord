defmodule Intercord.Gateway.VoiceFloorTest do
  # Who may speak in a stage. The real lease process, and the test plays the worker.
  use ExUnit.Case, async: false

  alias Intercord.Gateway.{VoiceFloor, VoiceLeases, VoiceReview}

  @scope {"https://intercord.test", "community"}

  setup do
    start_supervised!(VoiceLeases)
    :ok
  end

  defp seat(name, fields) do
    expires = System.system_time(:millisecond) + 900_000
    Map.merge(%{member: "m_#{name}", generation: 3, channel: "stage", seat: "listen", stage: true, session_expires: expires}, fields)
  end

  # A join that the worker has allowed.
  defp join(name, fields, session \\ nil) do
    {:ok, reservation} = VoiceLeases.reserve(@scope, session || "s_#{name}")
    VoiceLeases.admit(reservation, seat(name, fields))
  end

  defp listen(name, fields \\ %{}), do: with({:ok, lease} <- join(name, fields), do: lease)
  defp speak(name, right \\ "speak", session \\ nil), do: join(name, %{seat: "publish", right: right, takeover: true}, session)

  # A step that the worker has allowed.
  defp step(name, step, session \\ nil) do
    {:ok, reservation} = VoiceLeases.reserve(@scope, session || "s_#{name}")
    with {:ok, _} <- VoiceLeases.floor(reservation, "stage", who(name), step), do: :ok
  end

  defp who(name, generation \\ 3), do: %{member: "m_#{name}", generation: generation}
  defp live?(%{token: token}), do: match?({:ok, _}, VoiceLeases.held(@scope, token))
  defp floor, do: :sys.get_state(VoiceLeases).floor

  # What somebody in the stage is told.
  defp view do
    _ = :sys.get_state(VoiceLeases)
    VoiceFloor.view(floor(), {@scope, "stage"})
  end

  # As if this time had passed for everything that waits.
  defp later(kind, ms) do
    :sys.replace_state(VoiceLeases, fn state ->
      update_in(state.floor[{@scope, "stage"}][kind], fn waiting -> Map.new(waiting, fn {member, entry} -> {member, %{entry | until: entry.until - ms}} end) end)
    end)
  end

  defp stage(names), do: Map.new(names, &{&1, listen(&1)})

  # Invited by ann, accepted, and speaking.
  defp speaker(name) do
    :ok = step(:ann, {:invite, who(name)})
    :ok = step(name, {:accept, who(:ann)})
    {:ok, lease} = speak(name)
    lease
  end

  test "nobody gets a seat that speaks without a permission, and keeps the one they have" do
    %{ben: audience} = stage([:ann, :ben])
    for right <- ["speak", "moderate"], do: assert(speak(:ben, right) == {:error, :denied})
    # Not before accepting, and not by a hand.
    assert step(:ben, :raise) == :ok
    assert step(:ann, {:invite, who(:ben)}) == :ok
    assert speak(:ben) == {:error, :denied}
    assert VoiceLeases.speaks_by(@scope, "stage", "s_ben", "m_ben") == nil
    assert step(:ben, {:accept, who(:eve)}) == {:error, :not_invited}
    assert live?(audience)

    # An answer without the right, as from a worker that is wrong, is none.
    assert step(:ben, {:accept, who(:ann)}) == :ok
    assert join(:ben, %{seat: "publish", takeover: true}) == {:error, :denied}
    assert VoiceLeases.speaks_by(@scope, "stage", "s_ben", "m_ben") == "speak"
    assert {:ok, %{seat: "publish", right: "speak"} = lease} = speak(:ben)
    refute live?(audience)
    assert live?(lease)
    # Nobody who is not in the stage gets one.
    assert step(:eve, :moderate) == {:error, :no_seat}
    assert speak(:eve, "moderate") == {:error, :denied}
  end

  test "a permission is for one sign-in, one right, one seat and fifteen seconds" do
    stage([:ann, :ben])
    accept = fn ->
      :ok = step(:ann, {:invite, who(:ben)})
      :ok = step(:ben, {:accept, who(:ann)})
    end

    accept.()
    assert speak(:ben, "speak", "other") == {:error, :denied}
    assert speak(:ben, "moderate") == {:error, :denied}
    assert VoiceLeases.speaks_by(@scope, "stage", "other", "m_ben") == nil
    {:ok, reservation} = VoiceLeases.reserve(@scope, "s_ben")
    assert VoiceLeases.admit(reservation, seat(:ben, %{seat: "publish", right: "speak", generation: 4, takeover: true})) == {:error, :denied}
    assert {:ok, first} = speak(:ben)
    assert speak(:ben) == {:error, :denied}
    assert live?(first)

    # It is over with its seat.
    VoiceLeases.give_up(@scope, first.token)
    assert speak(:ben) == {:error, :denied}
    listen(:ben)
    assert speak(:ben) == {:error, :denied}

    accept.()
    later(:permitted, 14_000)
    assert VoiceLeases.speaks_by(@scope, "stage", "s_ben", "m_ben") == "speak"
    later(:permitted, 1_001)
    assert speak(:ben) == {:error, :denied}
  end

  # The app closes the connection of the audience before it joins as a speaker.
  test "a permission outlasts a lost connection of the audience, and nothing else that ends the seat" do
    accepted = fn ->
      people = stage([:ann, :ben])
      :ok = step(:ann, {:invite, who(:ben)})
      :ok = step(:ben, {:accept, who(:ann)})
      people.ben
    end

    lease = accepted.()
    VoiceLeases.give_up(@scope, lease.token, :unavailable)
    _ = view()
    assert {:ok, %{right: "speak"}} = speak(:ben)

    # Somebody else may take it back in between, and only from this membership.
    lease = accepted.()
    VoiceLeases.give_up(@scope, lease.token, :unavailable)
    assert step(:ann, {:send_back, who(:ben, 4)}) == {:error, :no_seat}
    assert step(:ann, {:send_back, who(:ben)}) == :ok
    assert speak(:ben) == {:error, :denied}

    ends = [
      fn lease -> VoiceLeases.give_up(@scope, lease.token) end,
      fn lease -> VoiceLeases.give_up(@scope, lease.token, :expired) end,
      fn _ -> VoiceLeases.revoke_session(@scope, "s_ben") end,
      fn _ -> VoiceReview.change(@scope, process: Process.whereis(VoiceLeases), member: {"m_ben", 3}) end,
      fn _ -> VoiceLeases.cancel_authority(@scope) end,
      fn _ -> listen(:ben) end
    ]

    for stop <- ends do
      accepted.() |> stop.()
      assert VoiceLeases.speaks_by(@scope, "stage", "s_ben", "m_ben") == nil
      assert speak(:ben) == {:error, :denied}
    end

    # Whoever invited and changes seats in the same way takes no invitation along.
    people = stage([:ann, :ben])
    :ok = step(:ann, {:invite, who(:ben)})
    :ok = step(:ann, :moderate)
    VoiceLeases.give_up(@scope, people.ann.token, :unavailable)
    assert view().invited == ["m_ben"]
    assert {:ok, moderator} = speak(:ann, "moderate")
    assert view().invited == ["m_ben"]
    VoiceLeases.give_up(@scope, moderator.token, :unavailable)
    assert view().invited == []
  end

  test "an invitation waits a minute, and for the member themselves" do
    stage([:ann, :ben, :cat])
    :ok = step(:ann, {:invite, who(:ben)})
    assert VoiceLeases.invited_by(@scope, "stage", "s_ben", who(:ben)) == who(:ann)
    assert VoiceLeases.invited_by(@scope, "stage", "other", who(:ben)) == nil
    assert step(:cat, {:accept, who(:ann)}) == {:error, :not_invited}
    assert step(:ben, {:accept, who(:ann)}, "other") == {:error, :no_seat}
    later(:invited, 59_000)
    assert VoiceLeases.invited_by(@scope, "stage", "s_ben", who(:ben)) == who(:ann)
    later(:invited, 1_001)
    assert VoiceLeases.invited_by(@scope, "stage", "s_ben", who(:ben)) == nil
    assert step(:ben, {:accept, who(:ann)}) == {:error, :not_invited}
    # Declined, withdrawn, and after another seat of the member.
    for stop <- [fn -> step(:ben, :back) end, fn -> step(:ann, {:send_back, who(:ben)}) end, fn -> listen(:ben) && :ok end] do
      :ok = step(:ann, {:invite, who(:ben)})
      assert stop.() == :ok
      assert step(:ben, {:accept, who(:ann)}) == {:error, :not_invited}
    end
  end

  test "whoever is sent back has lost the permission before the seat ends, and everything after it is refused" do
    stage([:ann, :ben])
    lease = speaker(:ben)
    {:ok, %{stamp: stamp}} = VoiceLeases.held(@scope, lease.token)
    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    {:ok, asked} = VoiceLeases.reserve(@scope, "s_ben")
    assert step(:ann, {:send_back, who(:ben)}) == :ok
    # The caller hears of it after the SFU's connection has.
    id = lease.seat_id
    assert_received {:voice_cancel, %{reason: :authority, seats: [%{seat_id: ^id}]}}
    refute live?(lease)
    # A renewal and a join whose answers were on the way.
    now = System.system_time(:millisecond)
    assert VoiceLeases.extend(@scope, lease.token, now + 900_000, now, stamp) == {:error, :expired}
    assert VoiceLeases.admit(asked, seat(:ben, %{seat: "publish", right: "speak", takeover: true})) == {:error, :denied}
    assert VoiceLeases.speaks_by(@scope, "stage", "s_ben", "m_ben") == nil
    assert speak(:ben) == {:error, :denied}

    # The same between accepting and joining.
    listen(:ben)
    :ok = step(:ann, {:invite, who(:ben)})
    :ok = step(:ben, {:accept, who(:ann)})
    :ok = step(:ann, {:send_back, who(:ben)})
    assert speak(:ben) == {:error, :denied}
    # One's own way back does the same.
    lease = speaker(:ben)
    assert step(:ben, :back) == :ok
    refute live?(lease)
    assert speak(:ben) == {:error, :denied}
  end

  test "a change of rights while the worker answers makes the answer worthless" do
    stage([:ann, :ben])
    :ok = step(:ann, {:invite, who(:ben)})

    for {name, step} <- [ben: {:accept, who(:ann)}, ann: {:invite, who(:ben)}, ann: :moderate, ben: :raise] do
      {:ok, reservation} = VoiceLeases.reserve(@scope, "s_#{name}")
      # Without a reviewer here the seats stay until their time is over.
      VoiceReview.change(@scope, process: Process.whereis(VoiceLeases), channels: ["stage"])
      assert VoiceLeases.floor(reservation, "stage", who(name), step) == {:error, :revoked}
      assert VoiceLeases.floor(make_ref(), "stage", who(name), step) == {:error, :revoked}
    end

    assert VoiceLeases.speaks_by(@scope, "stage", "s_ben", "m_ben") == nil
  end

  test "an invitation ends with the one who made it, and not when they begin to speak" do
    stage([:ann, :ben, :cat])
    :ok = step(:ann, {:invite, who(:ben)})
    :ok = step(:ann, :moderate)
    assert {:ok, moderator} = speak(:ann, "moderate")
    assert view().invited == ["m_ben"]
    speaking = speaker(:cat)

    # A kick. Whoever has accepted goes on.
    VoiceReview.change(@scope, process: Process.whereis(VoiceLeases), member: {"m_ann", 3})
    refute live?(moderator)
    assert view().invited == []
    assert step(:ben, {:accept, who(:ann)}) == {:error, :not_invited}
    assert live?(speaking)
    # Back with a later membership, it is not theirs any more.
    {:ok, reservation} = VoiceLeases.reserve(@scope, "s_ann")
    {:ok, _} = VoiceLeases.admit(reservation, seat(:ann, %{generation: 5}))
    assert step(:ben, {:accept, who(:ann)}) == {:error, :not_invited}
    # Without a seat in the stage nobody invites, and everybody can be sent back.
    assert step(:eve, {:invite, who(:ben)}) == {:error, :no_seat}
    assert step(:eve, {:send_back, who(:cat)}) == :ok
    refute live?(speaking)
  end

  test "hands keep their order, and nothing is left of whoever is invited, dismissed or gone" do
    people = stage([:ann, :ben, :cat, :dan, :eve, :fay])
    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    for name <- [:dan, :ben, :dan, :cat, :eve, :fay], do: :ok = step(name, :raise)
    assert view() == %{hands: ~w(m_dan m_ben m_cat m_eve m_fay), invited: []}
    assert_received {:voice_floor, "stage", %{hands: ["m_dan"], invited: []}}
    :ok = step(:ben, :lower)
    :ok = step(:ann, {:send_back, who(:eve)})
    VoiceLeases.give_up(@scope, people.fay.token)
    assert view() == %{hands: ~w(m_dan m_cat), invited: []}
    :ok = step(:ann, {:invite, who(:cat)})
    assert view() == %{hands: ["m_dan"], invited: ["m_cat"]}
    # A hand after the invitation says nothing new.
    :ok = step(:cat, :raise)
    assert view() == %{hands: ["m_dan"], invited: ["m_cat"]}
    for target <- [who(:fay), who(:zoe), who(:dan, 4), who(:ann)], do: assert(step(:ann, {:invite, target}) == {:error, :no_seat})
    VoiceLeases.worker_down(@scope)
    assert view() == %{hands: [], invited: []} and floor() == %{}
    _ = :sys.get_state(VoiceLeases)
    messages = for {:voice_floor, "stage", view} <- elem(Process.info(self(), :messages), 1), do: view
    assert List.last(messages) == %{hands: [], invited: []}
  end

  test "sixteen people speak, counting those on their way" do
    names = for n <- 1..17, do: :"p#{n}"
    stage([:ann | names])
    for name <- names, do: :ok = step(:ann, {:invite, who(name)})
    {first, [last, late]} = Enum.split(names, 15)
    for name <- first, do: :ok = step(name, {:accept, who(:ann)})
    for name <- first, do: assert({:ok, _} = speak(name))
    :ok = step(last, {:accept, who(:ann)})
    assert step(late, {:accept, who(:ann)}) == {:error, :full}
    assert step(:ann, :moderate) == {:error, :full}
    assert {:ok, _} = speak(last)
    assert step(late, {:accept, who(:ann)}) == {:error, :full}
    :ok = step(:ann, {:send_back, who(last)})
    assert step(late, {:accept, who(:ann)}) == :ok
  end

  test "a review asks for the right by which somebody speaks" do
    stage([:ann, :ben, :cat])
    :ok = step(:ann, :moderate)
    {:ok, moderator} = speak(:ann, "moderate")
    speaking = speaker(:ben)
    leases = Process.whereis(VoiceLeases)
    :sys.replace_state(leases, fn state -> %{state | reviewers: %{@scope => make_ref()}} end)
    VoiceReview.change(@scope, process: Process.whereis(VoiceLeases), channels: ["stage"])
    {:ok, asked, _} = VoiceLeases.unchecked(leases, @scope)
    assert Enum.sort(for {_, seat} <- asked, do: {seat.member, seat.seat}) == [{"m_ann", "moderate"}, {"m_ben", "speak"}, {"m_cat", "listen"}]
    refused = for {token, %{seat: "moderate"}} <- asked, do: token
    :ok = VoiceLeases.finish_review(@scope, refused, for({token, _} <- asked, token not in refused, do: token))
    refute live?(moderator)
    assert live?(speaking)
    assert speak(:ann, "moderate") == {:error, :denied}
  end
end
