defmodule Intercord.Gateway.VoiceSocketTest do
  # The socket on a real web server. The test plays the worker and the SFU.
  use Intercord.Gateway.VoiceCallsCase, async: false

  alias Intercord.Gateway.{LiveFrames, MemberStore, VoiceSocket, VoiceWire}
  import Intercord.Gateway.VoiceWire, only: [say: 2, say: 3, raw: 2, frame: 2]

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

  defp client(name, port, person \\ nil) do
    person = Map.merge(%{sign_in: "sign-in of #{name}"}, person || person())
    wire = VoiceWire.open(name, port, "/")
    assert_receive {:socket, socket}
    send(socket, {:who, Map.take(person, [:member, :session, :sign_in]) |> Map.put(:scope, @scope)})
    Map.merge(person, %{name: name, wire: wire, socket: socket})
  end

  @join %{channel_id: "voice", seat: "publish", muted: false, deafened: false, takeover: false, resume: false}

  defp worker do
    assert_receive {:"$gen_call", from, {{:from, _, _, {:voice, _}}, bytes, _}}, 2_000
    {from, Jason.decode!(bytes)}
  end

  defp allow(from, client, fields \\ %{}) do
    answer = %{member: client.member, generation: 3, channel: "voice", seat: "publish", expires: System.system_time(:millisecond) + 800_000}
    respond(from, Map.merge(answer, fields))
  end

  defp respond(from, answer), do: GenServer.reply(from, answer |> Map.put_new(:ok, true) |> Jason.encode!() |> Jason.decode!())
  defp refuse(error), do: %{ok: false, error: error}

  defp asked?, do: receive(do: ({:"$gen_call", _, _} -> true), after: (50 -> false))

  defp ready(%{name: name} = client, fields \\ %{}) do
    say(client.wire, "join", Map.merge(@join, fields))
    {from, asked} = worker()
    assert asked == %{"op" => "voice_admit", "session" => client.sign_in, "channel" => "voice", "seat" => "publish"}
    allow(from, client)
    assert_receive {^name, "ready", ready}
    Map.merge(client, %{ready: ready, id: seat_id(client)})
  end

  defp seat_id(%{member: member}), do: :sys.get_state(VoiceCalls).members[member]

  defp talk(%{name: name} = client, hears \\ [], heard_by \\ []) do
    say(client.wire, "offer", %{sdp: "offer"})
    {from, _} = opened(client)
    answer(from, client, hears, heard_by)
    assert_receive {^name, "answer", %{"sdp" => "answer"}}
    assert_receive {^name, "participants", participants}
    Map.put(client, :participants, participants)
  end

  defp ended(%{name: name, socket: socket}, reason) do
    assert_receive {^name, "closed", %{"reason" => ^reason, "seq" => last}}, 3_000
    assert_receive {^name, :end, 1000}
    gone(socket)
    assert Enum.all?(received(name), &(&1["seq"] < last))
  end

  defp received(name) do
    receive do
      {^name, _, %{} = message} -> [message | received(name)]
    after
      0 -> []
    end
  end

  # Ends without a reason, so the client tries again.
  defp dropped(%{name: name, socket: socket}, code) do
    assert_receive {^name, :end, ^code}, 3_000
    gone(socket)
    refute_received {^name, "closed", _}
  end

  defp gone(socket) do
    monitor = Process.monitor(socket)
    assert_receive {:DOWN, ^monitor, _, _, _}, 3_000
  end

  defp runs?(client), do: VoiceCalls.seat?(client.member)
  defp known(%{"set" => set, "left" => left}), do: {Map.new(set, &{&1["member"], &1["slot"]}), left}

  test "a whole call", %{port: port, calls: calls} do
    ann = client(:ann, port) |> ready(%{muted: true}) |> talk()
    assert %{"resumed" => false, "expires_in_ms" => left} = ann.ready
    assert left in 50_000..60_000
    assert [%{"muted" => true, "slot" => nil}] = ann.participants["set"]
    bob = client(:bob, port) |> ready() |> talk([{ann, 0}], [{ann, 2}])
    assert known(bob.participants) == {%{ann.member => 0, bob.member => nil}, []}
    assert_receive {:ann, "participants", participants}
    assert known(participants) == {%{bob.member => 2}, []}

    id = bob.id
    say(bob.wire, "candidate", %{candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ relay", sdp_mid: "0"})
    say(bob.wire, "mute", %{muted: true})
    assert_receive {:sfu, _, {:set, ^id, true, false}}
    say(bob.wire, "deafen", %{deafened: true})
    assert_receive {:sfu, _, {:set, ^id, true, true}}
    event(calls, {:speaking, ann.id, true})
    assert_receive {:bob, "speaking", %{"members" => [speaker]}}
    assert speaker == ann.member

    say(bob.wire, "leave")
    ended(bob, "leave")
    refute runs?(bob)
    left = bob.member
    assert_receive {:ann, "participants", %{"left" => [^left]}}
    nothing_asked(calls)
    refute asked?()
    # Nothing of the bearer stays.
    {_, %{connection: %{websock_state: state}}} = :sys.get_state(ann.socket)
    refute inspect(state, limit: :infinity, printable_limit: :infinity) =~ ann.session or is_map_key(state, :session)
  end

  test "every message has its time, and a wrong one ends the call", %{port: port, calls: calls} do
    bad = [
      &say(&1, "join", @join),
      &say(&1, "ready", %{}),
      &say(&1, "mute", %{muted: 1}),
      &say(&1, "leave", %{seq: 9}),
      &raw(&1, frame(1, "{")),
      &raw(&1, frame(2, "{}"))
    ]

    early = for type <- ["leave", "renew"], do: &say(&1, type)
    early = [(&say(&1, "offer", %{sdp: "offer"})), (&say(&1, "candidate", %{candidate: "candidate:1", sdp_mid: "0"})) | early]

    for {wrong, index} <- Enum.with_index(tl(bad) ++ early) do
      person = client(:"first#{index}", port)
      wrong.(person.wire)
      ended(person, "protocol")
      refute asked?()
    end

    for {wrong, index} <- Enum.with_index(bad ++ early) do
      person = client(:"second#{index}", port)
      say(person.wire, "join", @join)
      {from, _} = worker()
      wrong.(person.wire)
      ended(person, "protocol")
      assert :sys.get_state(VoiceLeases).reservations == %{}
      allow(from, person)
      refute runs?(person)
    end

    for {wrong, index} <- Enum.with_index(bad) do
      person = client(:"third#{index}", port) |> ready() |> talk()
      wrong.(person.wire)
      ended(person, "protocol")
      refute runs?(person)
    end

    nothing_asked(calls)
  end

  test "a refused join gives the reason, and a seat that runs elsewhere goes on", %{port: port} do
    for {answer, reason} <- [
          {refuse("unauthorized"), "session"},
          {refuse("denied"), "denied"},
          {refuse("unavailable"), "unavailable"},
          {%{member: person().member}, "unavailable"},
          {%{channel: "other"}, "unavailable"},
          {%{generation: 0}, "unavailable"}
        ] do
      person = client(:one, port)
      say(person.wire, "join", @join)
      {from, _} = worker()
      if answer[:error], do: respond(from, answer), else: allow(from, person, answer)
      ended(person, reason)
      assert :sys.get_state(VoiceLeases).reservations == %{}
    end

    # Rights that end while the worker answers.
    person = client(:two, port)
    say(person.wire, "join", @join)
    {from, _} = worker()
    :ok = VoiceLeases.cancel_authority(@scope)
    allow(from, person)
    ended(person, "authority")

    ann = client(:ann, port) |> ready() |> talk()
    other = client(:other, port, %{member: ann.member, session: person().session})
    say(other.wire, "join", @join)
    {from, _} = worker()
    allow(from, other)
    ended(other, "replaced")
    assert runs?(ann)

    click = client(:click, port, %{member: ann.member, session: person().session})
    ready(click, %{takeover: true})
    ended(ann, "replaced")
    assert runs?(click)
  end

  test "an attempt that fails while the seat runs ends without a word", %{port: port} do
    ann = client(:ann, port) |> ready() |> talk()
    resume = %{resume: ann.ready["resume_token"]}
    again = fn -> client(:again, port, Map.take(ann, [:member, :session, :sign_in])) end

    malformed = again.()
    say(malformed.wire, "join", %{@join | seat: "admin"})
    dropped(malformed, 1013)

    for error <- ["denied", "unavailable"] do
      refused = again.()
      say(refused.wire, "join", Map.merge(@join, resume))
      {from, _} = worker()
      respond(from, refuse(error))
      dropped(refused, 1013)
    end

    for _ <- 1..8, do: VoiceCalls.spend(:resume, ann.member)
    flood = again.()
    say(flood.wire, "join", Map.merge(@join, resume))
    dropped(flood, 1013)
    refute asked?()
    assert runs?(ann)

    for _ <- 1..10, do: VoiceCalls.spend(:join, ann.member)
    joined = again.()
    say(joined.wire, "join", @join)
    ended(joined, "unavailable")
    assert runs?(ann)

    # Without a seat there is nothing to protect.
    say(ann.wire, "leave")
    ended(ann, "leave")
    flood = again.()
    say(flood.wire, "join", Map.merge(@join, resume))
    ended(flood, "unavailable")
    malformed = again.()
    say(malformed.wire, "join", %{@join | seat: "admin"})
    ended(malformed, "protocol")
  end

  test "a new socket resumes the call with the whole room", %{port: port, calls: calls} do
    ann = client(:ann, port) |> ready() |> talk()
    bob = client(:bob, port) |> ready() |> talk([{ann, 0}], [{ann, 0}])
    assert_receive {:ann, "participants", _}
    resume = %{resume: bob.ready["resume_token"], muted: true}
    same = Map.take(bob, [:member, :session, :sign_in])

    # First with the earlier one still open, then after a lost connection.
    for lost? <- [false, true], reduce: bob do
      before ->
        if lost?, do: VoiceWire.drop(before.wire) && gone(before.socket)
        next = client(:"bob#{lost?}", port, same) |> ready(resume)
        assert next.id == bob.id and next.ready["resumed"]
        assert next.ready["resume_token"] == bob.ready["resume_token"]
        unless lost?, do: ended(before, "replaced")
        name = next.name
        assert_receive {^name, "participants", room}
        assert known(room) == {%{ann.member => 0, bob.member => nil}, []}
        assert_receive {^name, "speaking", %{"members" => []}}
        next
    end

    settle(calls)
    for {:ann, type, message} <- messages(), do: assert({type, message["left"]} == {"participants", []})
  end

  defp messages(found \\ []) do
    receive do
      {_, type, %{}} = message when is_binary(type) -> messages([message | found])
    after
      300 -> found
    end
  end

  @tag :capture_log
  test "the client is told when the calls are gone", %{port: port, calls: calls} do
    ann = client(:ann, port) |> ready() |> talk()
    eve = client(:eve, port)
    say(eve.wire, "join", @join)
    worker()
    Process.exit(calls, :kill)
    for client <- [ann, eve], do: ended(client, "unavailable")
  end

  @tag :capture_log
  @tag :real_pace
  test "a socket that hangs in a slow client is cut off, and the call goes on", %{port: port, calls: calls} do
    ann = client(:ann, port) |> ready() |> talk()
    monitor = Process.monitor(ann.socket)
    :sys.suspend(ann.socket)
    join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    assert_receive {:DOWN, ^monitor, _, _, :killed}, 4_000
    assert_receive {:ann, :end, nil}
    settle(calls)
    assert runs?(ann)
  end

  @tag :capture_log
  test "a member over the limit of all live sockets gets no new one", %{port: port} do
    person = person()
    for _ <- 1..600, do: LiveFrames.allow?(person.member)
    refused = client(:ann, port, person)
    dropped(refused, 4008)
  end
end
