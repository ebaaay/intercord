defmodule Intercord.Gateway.VoiceStageTest do
  # A stage over real sockets. The test plays the worker and the SFU.
  use Intercord.Gateway.VoiceCallsCase, async: false

  alias Intercord.Gateway.{LiveFrames, MemberStore, VoiceSocket, VoiceWire}
  import Intercord.Gateway.VoiceWire, only: [say: 2, say: 3]

  defmodule Upgrade do
    @behaviour Plug
    @impl true
    def init(test), do: test

    @impl true
    def call(conn, test) do
      send(test, {:socket, self()})
      receive do: ({:who, who} -> WebSockAdapter.upgrade(conn, VoiceSocket, who, VoiceSocket.options()))
    end
  end

  setup do
    Process.register(self(), MemberStore)
    :sys.suspend(LiveFrames)
    on_exit(fn -> :sys.resume(LiveFrames) end)
    server = start_supervised!({Bandit, plug: {Upgrade, self()}, ip: {127, 0, 0, 1}, port: 0, startup_log: false})
    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    {:ok, port: port}
  end

  # Opens a socket and joins. The worker is asked for `asks` and answers as in a stage.
  defp enter(name, port, person, asks, fields \\ %{}) do
    wire = VoiceWire.open(name, port, "/")
    assert_receive {:socket, socket}
    who = person |> Map.take([:member, :session]) |> Map.merge(%{sign_in: "sign-in", scope: @scope})
    send(socket, {:who, who})
    join = %{channel_id: "stage", seat: "listen", muted: false, deafened: false, takeover: false, resume: false}
    say(wire, "join", Map.merge(join, fields))
    client = Map.merge(person, %{name: name, wire: wire, socket: socket})
    answer_worker(client, asks)
    client
  end

  defp asked do
    assert_receive {:"$gen_call", from, {{:from, _, _, {:voice, _}}, bytes, _}}, 2_000
    {from, Jason.decode!(bytes)}
  end

  defp answer_worker(client, asks) do
    {from, asked} = asked()
    assert asked == %{"op" => "voice_admit", "session" => "sign-in", "channel" => "stage", "seat" => asks}

    # It has no seat `publish` in a stage.
    answer =
      if asks == "publish",
        do: %{ok: false, error: "denied"},
        else: %{ok: true, member: client.member, generation: 3, channel: "stage", seat: asks, stage: true, expires: System.system_time(:millisecond) + 800_000}

    GenServer.reply(from, answer |> Jason.encode!() |> Jason.decode!())
  end

  defp seated(%{name: name, member: member} = client) do
    assert_receive {^name, "ready", ready}
    id = :sys.get_state(VoiceCalls).members[member]
    Map.merge(client, %{id: id, ready: ready, lease: :sys.get_state(VoiceCalls).seats[id].lease})
  end

  defp talk(%{name: name} = client) do
    say(client.wire, "offer", %{sdp: "offer"})
    {from, request} = opened(client)
    answer(from, client)
    assert_receive {^name, "answer", _}
    assert_receive {^name, "participants", _}
    assert_receive {^name, "stage", stage}
    Map.merge(client, %{grant: claims(request.grant), stage: Map.take(stage, ["hands", "invited"])})
  end

  defp listener(name, port, person), do: enter(name, port, person, "listen") |> seated() |> talk()

  defp step(person, step) do
    {:ok, reservation} = VoiceLeases.reserve(@scope, person.session)
    VoiceLeases.floor(reservation, "stage", who(person), step)
  end

  defp who(%{member: member}), do: %{member: member, generation: 3}
  defp invite(moderator, target), do: {:ok, false} = step(moderator, {:invite, who(target)})
  defp speaks(target, moderator), do: {:ok, false} = step(target, {:accept, who(moderator)})
  defp told(name), do: (assert_receive({^name, "stage", stage}); {stage["hands"], stage["invited"]})
  defp closed(name, reason), do: assert_receive({^name, "closed", %{"reason" => ^reason}}, 2_000)

  test "a listener becomes a speaker and is sent back, and the SFU hears of both", %{port: port} do
    ann = listener(:ann, port, person())
    ben = listener(:ben, port, person())
    assert ben.stage == %{"hands" => [], "invited" => []} and ben.grant["seat"] == "listen"
    publish = %{seat: "publish", takeover: true}

    # Without a permission the worker is asked for a seat that no stage has.
    enter(:early, port, ben, "publish", publish)
    closed(:early, "denied")
    assert live?(ben)

    step(ben, :raise)
    assert told(:ann) == {[ben.member], []}
    invite(ann, ben)
    assert told(:ann) == {[], [ben.member]}
    enter(:eager, port, ben, "publish", publish)
    closed(:eager, "denied")
    speaks(ben, ann)
    assert told(:ann) == {[], []}

    speaker = enter(:speaker, port, ben, "speak", publish) |> seated()
    closed(:ben, "replaced")
    speaker = talk(speaker)
    assert speaker.grant["seat"] == "publish"
    # A renewal asks for the same right again.
    say(speaker.wire, "renew")
    answer_worker(speaker, "speak")
    assert_receive {:speaker, "ready", %{"resumed" => true}}

    assert step(ann, {:send_back, who(ben)}) == {:ok, true}
    closed(:speaker, "authority")
    refute live?(speaker)
    enter(:again, port, ben, "publish", publish)
    closed(:again, "denied")
    # Coming back to the audience needs no click and no permission.
    assert %{grant: %{"seat" => "listen"}} = listener(:back, port, ben)
  end

  test "the seat of a speaker comes after the connection of the audience was closed", %{port: port, calls: calls} do
    ann = listener(:ann, port, person())
    ben = listener(:ben, port, person())
    invite(ann, ben)
    speaks(ben, ann)
    VoiceWire.drop(ben.wire)
    event(calls, {:closed, ben.id, :gone})
    settle(calls)
    refute live?(ben)
    assert %{grant: %{"seat" => "publish"}} = enter(:speaker, port, ben, "speak", %{seat: "publish", takeover: true}) |> seated() |> talk()
  end

  test "a speaker who lost only the socket comes back to the same seat, until somebody sends them back", %{port: port} do
    ann = listener(:ann, port, person())
    ben = listener(:ben, port, person())
    invite(ann, ben)
    speaks(ben, ann)
    speaker = enter(:one, port, ben, "speak", %{seat: "publish", takeover: true}) |> seated() |> talk()
    resume = %{seat: "publish", resume: speaker.ready["resume_token"]}

    VoiceWire.drop(speaker.wire)
    next = enter(:two, port, ben, "speak", resume) |> seated()
    assert next.ready["resumed"] and next.id == speaker.id
    # The whole state of the stage again, also if nothing has changed.
    assert told(:two) == {[], []}

    VoiceWire.drop(next.wire)
    assert {:ok, true} = step(ann, {:send_back, who(ben)})
    enter(:three, port, ben, "publish", resume)
    closed(:three, "denied")
    refute live?(speaker)
  end

  test "a moderator who loses the right is sent back, and the one they invited speaks on", %{port: port} do
    ann = listener(:ann, port, person())
    ben = listener(:ben, port, person())
    {:ok, false} = step(ann, :moderate)
    moderator = enter(:mod, port, ann, "moderate", %{seat: "publish", takeover: true}) |> seated() |> talk()
    invite(ann, ben)
    speaks(ben, ann)
    speaker = enter(:speaker, port, ben, "speak", %{seat: "publish", takeover: true}) |> seated() |> talk()

    change = %{process: Process.whereis(VoiceLeases), at: System.monotonic_time(:millisecond), channels: ["stage"], transfer: nil, member: nil}
    {:ok, _} = GenServer.call(VoiceLeases, {:review, @scope, change})
    {from, %{"op" => "voice_review", "seats" => seats}} = asked()
    assert Enum.sort(Enum.map(seats, & &1["seat"])) == ["moderate", "speak"]
    GenServer.reply(from, %{"ok" => true, "allowed" => Enum.map(seats, &(&1["seat"] != "moderate"))})
    closed(:mod, "authority")
    refute live?(moderator)
    assert live?(speaker)
  end

  test "nobody in a voice channel gets the message of a stage", %{calls: calls} do
    ann = join(:ann)
    {:ok, _, _} = VoiceLeases.subscribe(@scope)
    send(calls, {:voice_floor, "voice", %{hands: [ann.member], invited: []}})
    settle(calls)
    {:ok, view} = run(ann.pid, fn -> VoiceCalls.view(ann.id) end)
    refute is_map_key(view, :floor)
  end
end
