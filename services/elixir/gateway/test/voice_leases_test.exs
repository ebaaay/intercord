defmodule Intercord.Gateway.VoiceLeasesTest do
  use ExUnit.Case, async: false

  alias Intercord.Gateway.{LiveFeed, VoiceLeases}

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
    {:ok, lease} = VoiceLeases.admit(reservation, seat(fields), now)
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
    leases = for _ <- 1..3, do: admit(@scope, "session-a", 1_000)
    assert leases |> Enum.uniq_by(& &1.seat_id) |> length() == 3

    for lease <- leases do
      assert {:ok, <<_::128>>} = Base.url_decode64(lease.seat_id, padding: false)
      assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.seat_id, "session-a", 1_001)
    end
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
          fn -> VoiceLeases.revoke_scope(@scope) end,
          fn -> VoiceLeases.revoke_session(@scope, "session-a") end,
          fn -> LiveFeed.publish_catalog(elem(@scope, 0), elem(@scope, 1)) end
        ] do
      {:ok, reservation} = VoiceLeases.reserve(@scope, "session-a", 1_000)
      :ok = revoke.()
      assert {:error, :revoked} = VoiceLeases.admit(reservation, seat(), 1_001)
      assert {:ok, %{seats: []}, _} = VoiceLeases.subscribe(@scope, 1_001)
    end
  end

  test "unrelated revocations do not refuse an admission in flight" do
    {:ok, reservation} = VoiceLeases.reserve(@scope, "session-a", 1_000)
    :ok = VoiceLeases.revoke_scope(@other)
    :ok = VoiceLeases.revoke_session(@scope, "session-b")
    :ok = VoiceLeases.revoke_session(@other, "session-a")
    assert {:ok, _} = VoiceLeases.admit(reservation, seat(), 1_001)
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
    second = admit(@scope, "session-a", 1_000, %{seat: "publish"})
    kept = admit(@scope, "session-b", 1_000)
    foreign = admit(@other, "session-a", 1_000)

    assert {:ok, %{at: 1_001, seats: seats}, pid} = VoiceLeases.subscribe(@scope, 1_001)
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

  test "catalog invalidation cancels the whole community and no other" do
    lease = admit(@scope, "session-a", 1_000)
    foreign = admit(@other, "session-a", 1_000)
    {:ok, _, _} = VoiceLeases.subscribe(@scope, 1_001)

    :ok = LiveFeed.publish_catalog(elem(@scope, 0), elem(@scope, 1))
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
    :ok = VoiceLeases.revoke_scope(@scope)
    assert_received {:voice_cancel, %{target: :community, seats: []}}
  end

  test "expiry cancels a seat without any later request" do
    now = System.system_time(:millisecond)
    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    lease = admit(@scope, "session-a", now, %{session_expires: now + 60})
    renewed = admit(@scope, "session-a", now, %{session_expires: now + 60})
    {:ok, renewed} = VoiceLeases.renew(@scope, renewed.token, "session-a", now + 250, now)

    assert_receive {:voice_cancel, %{target: :seats, reason: :expired, seats: [ended]}}, 1_000
    assert ended == entry(lease)
    refute_received {:voice_cancel, _}

    assert_receive {:voice_cancel, %{reason: :expired, seats: [ended]}}, 1_000
    assert ended == entry(renewed)
  end

  test "a stopped subscriber is forgotten and a restart ends every seat" do
    parent = self()

    {pid, ref} =
      spawn_monitor(fn ->
        {:ok, _, _} = VoiceLeases.subscribe(@scope, 1_000)
        send(parent, :subscribed)
        Process.sleep(:infinity)
      end)

    assert_receive :subscribed
    assert map_size(:sys.get_state(VoiceLeases).subscribers) == 1
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^ref, _, _, _}
    assert map_size(:sys.get_state(VoiceLeases).subscribers) == 0

    lease = admit(@scope, "session-a", 1_000)
    {:ok, _, server} = VoiceLeases.subscribe(@scope, 1_000)
    monitor = Process.monitor(server)
    :ok = stop_supervised(VoiceLeases)
    assert_receive {:DOWN, ^monitor, _, _, _}

    start_supervised!(VoiceLeases)
    assert {:ok, %{seats: []}, _} = VoiceLeases.subscribe(@scope, 1_001)
    assert {:error, :expired} = VoiceLeases.lookup(@scope, lease.token, "session-a", 1_001)
  end
end
