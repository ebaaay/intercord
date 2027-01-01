defmodule Intercord.Gateway.VoiceSfuServiceTest do
  @moduledoc """
  Against the real `intercord-sfu` program. Set INTERCORD_TEST_SFU to its path.
  Only Linux runs it. No audio is sent.
  """
  use ExUnit.Case, async: false

  alias Intercord.Gateway.{MemberProof, VoiceCalls, VoiceClient, VoiceGrant, VoiceLeases, VoiceSfu, VoiceTurn}

  @moduletag :sfu_service
  @moduletag :capture_log
  @scope {"https://intercord.test", "community"}
  @config %{origin: "https://intercord.test", community: "community", key: :binary.copy(<<7>>, 32)}
  @fixtures Path.expand("../../../sfu/tests/fixtures", __DIR__)

  setup do
    directory = Path.join(System.tmp_dir!(), "sfu-#{System.pid()}-#{System.unique_integer([:positive])}")
    File.mkdir!(directory)
    File.chmod!(directory, 0o750)
    on_exit(fn -> File.rm_rf!(directory) end)
    {uid, 0} = System.cmd("id", ["-u"])
    {:ok, probe} = :gen_udp.open(0, ip: {127, 0, 0, 1})
    {:ok, port} = :inet.port(probe)
    :gen_udp.close(probe)
    socket = Path.join(directory, "control.sock")

    config = %{
      version: 1,
      socket: socket,
      gateway_uid: uid |> String.trim() |> String.to_integer(),
      media: "127.0.0.1:#{port}",
      relay: "127.0.0.1",
      communities: [
        %{
          origin: @config.origin,
          community: @config.community,
          public_key: Base.url_encode64(VoiceGrant.public_key(@config), padding: false)
        }
      ]
    }

    file = Path.join(directory, "sfu.json")
    File.write!(file, Jason.encode!(config))
    pid = run(file)
    start_supervised!(VoiceLeases)
    start_supervised!({VoiceSfu, path: socket, scope: @scope, retry_ms: 50})
    {:ok, _} = VoiceSfu.subscribe()
    assert VoiceSfu.settled() == :ok
    {:ok, config: file, pid: pid}
  end

  defp run(file) do
    program = System.fetch_env!("INTERCORD_TEST_SFU")
    port = Port.open({:spawn_executable, program}, args: ["--same-user-for-tests", file])
    {:os_pid, pid} = Port.info(port, :os_pid)
    on_exit(fn -> stop(pid) end)
    pid
  end

  defp stop(pid), do: System.cmd("kill", ["-9", "#{pid}"], stderr_to_stdout: true)

  defp lease(seat) do
    session = MemberProof.digest(MemberProof.mint())
    {:ok, reservation} = VoiceLeases.reserve(@scope, session)
    member = "m_" <> MemberProof.mint()
    expires = System.system_time(:millisecond) + 900_000

    {:ok, lease} =
      VoiceLeases.admit(reservation, %{
        member: member,
        generation: 3,
        channel: "voice",
        seat: seat,
        session_expires: expires
      })

    lease
  end

  defp grant(lease) do
    {:ok, %{grant: grant}} = VoiceGrant.issue(@config, lease)
    grant
  end

  # The SFU refuses a grant from the same millisecond as the last
  # `close_community`, or an earlier one.
  defp pass_the_millisecond, do: Process.sleep(2)

  defp request(lease) do
    sdp = File.read!(Path.join(@fixtures, "chromium_#{lease.seat}.sdp"))
    %{seat_id: lease.seat_id, channel_id: "voice", grant: grant(lease), muted: false, deafened: false, sdp: sdp}
  end

  test "opens, changes, keeps and closes real seats", %{config: file, pid: pid} do
    assert VoiceSfu.health() == {:ok, %{seats: 0, connected: 0, rooms: 0, max_seats: 64}}
    pass_the_millisecond()
    [speaker, listener] = leases = [lease("publish"), lease("listen")]
    [first, second] = for lease <- leases, do: request(lease)
    [speaking, listening] = for lease <- leases, do: lease.seat_id

    assert {:ok, %{hears: [], heard_by: [], expires_at: expires}} = VoiceSfu.open(first)
    assert expires == speaker.expires_at
    assert {:ok, %{hears: [%{seat_id: ^speaking, slot: 0}], heard_by: [], sdp: "v=0" <> _}} = VoiceSfu.open(second)
    assert VoiceSfu.open(first) == {:error, {:refused, :ended}}
    assert VoiceSfu.set(speaking, true, false) == :ok
    assert {:ok, ^expires} = VoiceSfu.renew(speaking, grant(speaker))
    assert VoiceSfu.renew(speaking, grant(listener)) == {:error, {:refused, :grant}}
    assert {:ok, "v=0" <> _} = VoiceSfu.restart(speaking, first.sdp)
    assert VoiceSfu.restart(speaking, "v=0") == {:error, {:refused, :offer}}
    assert {:ok, %{seats: 2, rooms: 1}} = VoiceSfu.health()

    # A short interruption keeps both seats.
    :ok = :gen_tcp.shutdown(:sys.get_state(VoiceSfu).socket, :read_write)
    until(fn -> :sys.get_state(VoiceSfu).stage != :ready end)
    assert VoiceSfu.settled() == :ok
    assert {:ok, %{seats: 2}} = VoiceSfu.health()

    # The end of a lease ends its seat, and the next one only the community.
    :ok = VoiceLeases.revoke(@scope, listener.token, listener.session)
    assert VoiceSfu.settled() == :ok
    assert {:ok, %{seats: 1}} = VoiceSfu.health()
    assert VoiceSfu.set(listening, false, false) == {:error, {:refused, :unknown}}
    :ok = VoiceLeases.cancel_authority(@scope)
    assert VoiceSfu.settled() == :ok
    assert {:ok, %{seats: 0}} = VoiceSfu.health()
    refute_received {:voice_sfu, _}

    # A new SFU knows no seat.
    pass_the_millisecond()
    lease = lease("publish")
    seat = lease.seat_id
    assert {:ok, _} = VoiceSfu.open(request(lease))
    stop(pid)
    until(fn -> :sys.get_state(VoiceSfu).stage != :ready end)
    run(file)
    assert_receive {:voice_sfu, {:closed, ^seat, :lost}}, 15_000
    assert VoiceSfu.settled() == :ok
    assert {:ok, %{seats: 0}} = VoiceSfu.health()
  end

  defp calls do
    turn = %VoiceTurn{urls: ["turn:turn.example.org:3478?transport=udp"], secret: String.duplicate("a", 64)}
    start_supervised!({VoiceCalls, config: @config, turn: turn})
  end

  defp sdp(seat), do: File.read!(Path.join(@fixtures, "chromium_#{seat}.sdp"))

  # Joins right away, also in the millisecond in which the community was closed.
  defp call(name, changes \\ %{}) do
    pid = VoiceClient.start(name)
    person = Map.take(changes[:person] || VoiceClient.person(), [:member, :session])
    {:ok, lease, _} = VoiceClient.enter(pid, @scope, person, changes)
    VoiceClient.run(pid, fn -> VoiceCalls.offer(lease.seat_id, changes[:sdp] || sdp(lease.seat)) end)
    Map.merge(person, %{name: name, pid: pid, lease: lease})
  end

  defp view(%{pid: pid, lease: lease}) do
    {:ok, view} = VoiceClient.run(pid, fn -> VoiceCalls.view(lease.seat_id) end)
    view
  end

  defp people(seat), do: Map.new(view(seat).people, fn {member, entry} -> {member, entry.slot} end)

  test "calls open, replace and end real seats" do
    calls()
    ann = call(:ann)
    assert_receive {:ann, {:answer, "v=0" <> _, %{people: people}}}, 5_000
    assert Map.keys(people) == [ann.member]
    bob = call(:bob)
    assert_receive {:bob, {:answer, "v=0" <> _, _}}, 5_000
    eve = call(:eve, %{channel: "lounge", seat: "listen"})
    assert_receive {:eve, {:answer, "v=0" <> _, _}}, 5_000
    assert people(ann) == %{ann.member => nil, bob.member => 0}
    assert people(bob) == %{ann.member => 0, bob.member => nil}
    assert people(eve) == %{eve.member => nil}
    assert {:ok, %{seats: 3, rooms: 2}} = VoiceSfu.health()

    # The SFU takes one seat of a member at a time, so the first is gone by then.
    again = call(:again, %{person: %{bob | session: VoiceClient.person().session}, takeover: true})
    assert_receive {:bob, {:closed, :replaced}}
    assert_receive {:again, {:answer, _, _}}, 5_000
    assert {:ok, %{seats: 3}} = VoiceSfu.health()
    # His old slot rests for a while.
    assert people(ann) == %{ann.member => nil, bob.member => 1}

    :ok = VoiceLeases.finish_review(@scope, [again.lease.token], nil)
    assert_receive {:again, {:closed, :authority}}
    assert VoiceSfu.settled() == :ok
    assert {:ok, %{seats: 2}} = VoiceSfu.health()
    assert people(ann) == %{ann.member => nil}

    call(:cat, %{sdp: String.replace(sdp("publish"), "a=sendonly", "a=inactive")})
    assert_receive {:cat, {:closed, :protocol}}, 5_000

    for _ <- 1..20 do
      :ok = VoiceLeases.cancel_authority(@scope)
      call(:dan)
      assert_receive {:dan, {:answer, _, _}}, 5_000
    end

    for name <- [:ann, :eve], do: assert_received({^name, {:closed, :authority}})
    assert VoiceSfu.settled() == :ok
    assert {:ok, %{seats: 1}} = VoiceSfu.health()
  end

  # The SFU ends the connection when the gateway does not read its answers.
  test "nobody makes the SFU drop the connection by joining again and again" do
    calls()
    ann = call(:ann, %{channel: "lounge"})
    assert_receive {:ann, {:answer, _, _}}, 5_000
    socket = :sys.get_state(VoiceSfu).socket

    join = fn pid, person ->
      with {:ok, lease, _} <- VoiceClient.enter(pid, @scope, person, %{channel: "room-#{:erlang.phash2(person.member, 20)}"}),
           do: VoiceClient.run(pid, fn -> VoiceCalls.offer(lease.seat_id, sdp("publish")) end)
    end

    # One member alone, and then sixty together within their budgets.
    eve = VoiceClient.person()
    pid = VoiceClient.start(:eve)
    answers = for _ <- 1..300, do: join.(pid, eve)
    until(fn -> :sys.get_state(VoiceCalls).offers == 0 end)
    assert :sys.get_state(VoiceSfu).socket == socket
    assert Enum.count(answers, &(&1 == :ok)) in 10..11

    everybody = for _ <- 1..60, do: {VoiceClient.start(:many), VoiceClient.person()}
    for _ <- 1..5, {pid, person} <- everybody, do: join.(pid, person)

    for _ <- everybody, do: assert_receive({:many, {:answer, _, _}}, 10_000)
    assert :sys.get_state(VoiceSfu).socket == socket
    assert is_map_key(people(ann), ann.member)
    assert VoiceSfu.settled() == :ok
    assert {:ok, %{seats: 62}} = VoiceSfu.health()
  end

  test "a seat of the real SFU goes on while its client is away" do
    calls()
    ann = call(:ann)
    assert_receive {:ann, {:answer, _, _}}, 5_000
    bob = call(:bob)
    assert_receive {:bob, {:answer, _, _}}, 5_000
    token = :sys.get_state(VoiceCalls).seats[bob.lease.seat_id].token
    VoiceClient.stop(bob.pid)
    pid = VoiceClient.start(:again)
    id = bob.lease.seat_id
    assert {:resumed, %{seat_id: ^id}, _, %{people: people}} = VoiceClient.enter(pid, @scope, bob, %{resume: token, muted: true})
    assert people[bob.member].muted and people[ann.member].slot == 0
    VoiceClient.run(pid, fn -> VoiceCalls.offer(id, sdp("publish")) end)
    assert_receive {:again, {:answer, "v=0" <> _, nil}}, 5_000
    assert {:ok, %{seats: 2}} = VoiceSfu.health()
  end

  defp until(done?) do
    unless done?.() do
      Process.sleep(1)
      until(done?)
    end
  end
end
