defmodule Intercord.Gateway.VoiceSocketTest do
  # The socket on a real web server. The test plays the worker and the SFU.
  use Intercord.Gateway.VoiceCallsCase, async: false

  alias Intercord.Gateway.{LiveFrames, MemberStore, VoiceReview, VoiceSocket, VoiceWire}
  import Intercord.Gateway.VoiceWire, only: [say: 2, say: 3, raw: 2, frame: 2, frame: 3]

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

  # The socket's own state, to move its clocks.
  defp adjust(%{socket: socket}, change) do
    :sys.replace_state(socket, fn {tcp, state} -> {tcp, update_in(state.connection.websock_state, change)} end)
  end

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

  @picture %{version: 2, channel_id: "voice", source: "camera", seat: "send", takeover: false, resume: false}

  # Another socket of the same person for a camera or screen.
  defp picture(name, port, person, fields \\ %{}) do
    client = client(name, port, Map.take(person, [:member, :session, :sign_in]))
    fields = Map.merge(@picture, fields)
    say(client.wire, "join", fields)
    {from, asked} = worker()
    assert asked == %{"op" => "voice_admit", "session" => person.sign_in, "channel" => "voice", "seat" => fields.seat}
    allow(from, client, %{seat: fields.seat})
    assert_receive {^name, "ready", ready}
    Map.merge(client, %{ready: ready, id: :sys.get_state(VoiceCalls).members[{person.member, fields.source, fields.seat}]})
  end

  defp open_picture(%{name: name} = client) do
    say(client.wire, "offer", %{sdp: "offer"})
    {from, _} = opened(client)
    answer(from, client)
    assert_receive {^name, "answer", %{"sdp" => "answer"}}
    client
  end

  test "a camera goes over a socket of its own, and only version 2 hears who shows it", %{port: port, calls: calls} do
    ann = client(:ann, port) |> ready() |> talk()
    bob = client(:bob, port) |> ready(%{version: 2}) |> talk([{ann, 0}], [{ann, 0}])
    assert Enum.all?(bob.participants["set"], &(&1["camera"] == false and &1["screen"] == false))
    assert_receive {:ann, "participants", %{"set" => [entry]}}
    refute is_map_key(entry, "camera")

    camera = picture(:camera, port, ann) |> open_picture()
    assert_receive {:bob, "participants", %{"set" => [entry], "left" => []}}
    assert entry["member"] == ann.member and entry["camera"] and not entry["screen"] and entry["slot"] == 0
    watch = picture(:watch, port, bob, %{seat: "watch"}) |> open_picture()

    # The renewal asks for the right of this seat.
    say(camera.wire, "renew")
    {from, asked} = worker()
    assert asked["seat"] == "send" and asked["session"] == ann.sign_in
    allow(from, camera, %{seat: "send"})
    assert_receive {:camera, "ready", %{"resumed" => true}}

    # A lost socket takes nothing away.
    VoiceWire.drop(camera.wire)
    gone(camera.socket)
    again = picture(:again, port, ann, %{resume: camera.ready["resume_token"]})
    assert again.id == camera.id and again.ready["resumed"]
    settle(calls)
    for {name, type, _} <- messages(), name in [:again, :watch, :ann, :bob], do: flunk("#{name} got #{type}")

    say(again.wire, "leave")
    ended(again, "leave")
    ended(watch, "leave")
    assert_receive {:bob, "participants", %{"set" => [%{"camera" => false}]}}
    assert runs?(ann) and runs?(bob)
    for {:ann, type, _} <- messages(), do: flunk("version 1 got #{type}")
  end

  test "a camera and a screen run side by side, each under its own name", %{port: port} do
    ann = client(:ann, port) |> ready(%{version: 2}) |> talk()
    camera = picture(:camera, port, ann) |> open_picture()
    screen = picture(:screen, port, ann, %{source: "screen"}) |> open_picture()
    sources = for {_, %{seat: "send"} = lease} <- :sys.get_state(VoiceLeases).leases, do: lease.source
    assert Enum.sort(sources) == ["camera", "screen"] and camera.id != nil and screen.id not in [nil, camera.id]

    say(camera.wire, "leave")
    ended(camera, "leave")
    assert VoiceCalls.seat?({ann.member, "screen", "send"}) and not VoiceCalls.seat?({ann.member, "camera", "send"})
    assert runs?(ann)
  end

  test "the connection of a picture takes nothing of a call, and no other version", %{port: port} do
    ann = client(:ann, port) |> ready(%{version: 2}) |> talk()

    for {wrong, index} <- [
          &say(&1, "mute", %{muted: true}),
          &say(&1, "deafen", %{deafened: false}),
          &say(&1, "join", @join),
          &raw(&1, frame(1, ~s({"version":1,"seq":3,"type":"leave"})))
        ] |> Enum.with_index() do
      camera = picture(:"camera#{index}", port, ann) |> open_picture()
      wrong.(camera.wire)
      ended(camera, "protocol")
      assert runs?(ann) and not VoiceCalls.seat?({ann.member, "camera", "send"})
    end

    # Version 1 has no pictures, and a call keeps the version of its join.
    other = client(:other, port)
    say(other.wire, "join", %{@picture | version: 1})
    ended(other, "protocol")
    raw(ann.wire, frame(1, ~s({"version":1,"seq":3,"type":"mute","muted":true})))
    ended(ann, "protocol")
  end

  test "a picture that is refused or loses its right leaves the call alone", %{port: port} do
    ann = client(:ann, port) |> ready(%{version: 2}) |> talk()

    for {answer, reason} <- [{refuse("denied"), "denied"}, {refuse("unauthorized"), "session"}, {%{seat: "publish"}, "unavailable"}] do
      camera = client(:camera, port, Map.take(ann, [:member, :session, :sign_in]))
      say(camera.wire, "join", @picture)
      {from, _} = worker()
      if answer[:error], do: respond(from, answer), else: allow(from, camera, answer)
      ended(camera, reason)
      assert runs?(ann) and :sys.get_state(VoiceLeases).reservations == %{}
    end

    camera = picture(:late, port, ann) |> open_picture()
    say(camera.wire, "renew")
    {from, _} = worker()
    respond(from, refuse("denied"))
    ended(camera, "denied")
    assert runs?(ann)

    # And the other way around it does not survive the call.
    camera = picture(:last, port, ann) |> open_picture()
    say(ann.wire, "leave")
    ended(camera, "leave")
  end

  defp messages(found \\ []) do
    receive do
      {_, type, %{}} = message when is_binary(type) -> messages([message | found])
    after
      300 -> found
    end
  end

  # As if the last one was long ago.
  defp later(client), do: adjust(client, &%{&1 | renewed_at: nil})

  test "a renewal asks for the sign-in, whatever bearer it has now", %{port: port, calls: calls} do
    ann = client(:ann, port) |> ready() |> talk()
    id = ann.id
    # More than 15 minutes of renewals. The worker and the leases forget the first ones.
    Enum.reduce(1..3, ann.session, fn index, session ->
      :ok = VoiceLeases.follow(@scope, session, "bearer #{index}")
      "bearer #{index}"
    end)

    :sys.replace_state(VoiceLeases, fn state ->
      %{state | first: Map.reject(state.first, fn {_, {_, _, age}} -> age == :replaced end)}
    end)

    token = settle(calls).seats[id].lease.token
    assert VoiceLeases.lookup(@scope, token, ann.session) == {:error, :expired}
    Process.sleep(5)
    say(ann.wire, "renew")
    {from, asked} = worker()
    assert asked["session"] == ann.sign_in and asked["op"] == "voice_admit"
    allow(from, ann)
    assert_receive {:ann, "ready", %{"resumed" => true, "expires_in_ms" => left}}
    assert left > 59_000
    assert_receive {:sfu, _, {:renew, ^id, _}}

    # Nobody decided, so nothing is said.
    for answer <- [refuse("unavailable"), %{member: "guest"}] do
      later(ann)
      say(ann.wire, "renew")
      {from, _} = worker()
      if answer[:error], do: respond(from, answer), else: allow(from, ann, answer)
      refute_receive {:ann, _, _}, 50
    end

    # A review in between has more to say than an answer from before it.
    later(ann)
    say(ann.wire, "renew")
    {from, _} = worker()
    :ok = VoiceReview.change(@scope, process: Process.whereis(VoiceLeases))
    {review, %{"op" => "voice_review"}} = worker()
    respond(review, %{allowed: [true]})
    allow(from, ann)
    {from, _} = worker()
    refute_received {:ann, "ready", _}
    allow(from, ann)
    assert_receive {:ann, "ready", _}

    say(ann.wire, "renew")
    ended(ann, "protocol")
    refute runs?(ann)
  end

  test "a renewal that finds no right ends the call, and a slow worker holds up no kick", %{port: port} do
    for {answer, reason} <- [
          {refuse("unauthorized"), "session"},
          {refuse("denied"), "denied"},
          {%{generation: 4}, "denied"},
          {%{member: person().member}, "denied"}
        ] do
      ann = client(:ann, port) |> ready() |> talk()
      say(ann.wire, "renew")
      {from, _} = worker()
      if answer[:error], do: respond(from, answer), else: allow(from, ann, answer)
      ended(ann, reason)
      refute runs?(ann)
    end

    ann = client(:ann, port) |> ready() |> talk()
    say(ann.wire, "renew")
    worker()
    :ok = VoiceLeases.finish_review(@scope, [:sys.get_state(VoiceCalls).seats[ann.id].lease.token], [])
    ended(ann, "authority")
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
  test "every limit ends the call, and nothing of it is held", %{port: port} do
    candidate = %{candidate: "candidate:1", sdp_mid: "0"}
    large = ~s({"version":1,"seq":2,"type":"mute","muted":true})
    pad = &(large <> String.duplicate(" ", &1 - byte_size(large)))

    at_limit = client(:largest, port) |> ready() |> talk()
    raw(at_limit.wire, frame(1, String.replace(pad.(61_440), "seq\":2", "seq\":3")))
    assert_receive {:sfu, _, {:set, _, true, false}}
    parts = for(_ <- 1..3, do: frame(0, String.duplicate(" ", 20_000), 0))
    raw(at_limit.wire, [frame(1, ~s({"version":1,"seq":4), 0), frame(0, ~s(,"type":"mute","muted":false})), frame(9, "")])
    assert_receive {:sfu, _, {:set, _, false, false}}

    for {name, over, reason} <- [
          {:messages, fn wire -> for _ <- 1..105, do: say(wire, "mute", %{muted: true}) end, "protocol"},
          {:candidates, fn wire -> for _ <- 1..33, do: say(wire, "candidate", candidate) end, "protocol"},
          {:pings, fn wire -> raw(wire, for(_ <- 1..105, do: frame(9, ""))) end, "protocol"},
          {:frame, &raw(&1, frame(1, pad.(61_441))), 1009},
          {:parts, &raw(&1, [frame(1, large, 0) | parts ++ parts]), 1009},
          {:unmasked, &raw(&1, <<0x81, 2, "{}">>), 1002}
        ] do
      person = client(name, port) |> ready() |> talk()
      over.(person.wire)
      if is_integer(reason), do: dropped(person, reason), else: ended(person, reason)
      refute runs?(person)
    end

    # A new offer has candidates of its own.
    person = client(:again, port) |> ready() |> talk()
    for _ <- 1..32, do: say(person.wire, "candidate", candidate)
    :sys.replace_state(VoiceCalls, &put_in(&1.seats[person.id].offered_at, 0 - 1_000_000_000_000))
    say(person.wire, "offer", %{sdp: "next"})
    for _ <- 1..32, do: say(person.wire, "candidate", candidate)
    say(person.wire, "mute", %{muted: true})
    id = person.id
    assert_receive {:sfu, _, {:set, ^id, true, false}}
  end

  test "updates are merged, four a second", %{port: port, calls: calls} do
    ann = client(:ann, port) |> ready() |> talk()
    bob = join(:bob, %{}, [{ann, 0}], [{ann, 0}])
    cat = join(:cat, %{}, [{ann, 0}, {bob, 1}], [{ann, 1}, {bob, 1}])
    assert_receive {:ann, "participants", first}
    began = System.monotonic_time(:millisecond)

    for index <- 1..50 do
      flag(bob, :muted, rem(index, 2) == 0)
      event(calls, {:speaking, cat.id, rem(index, 2) == 0})
      Process.sleep(10)
    end

    seen = messages()
    spent = System.monotonic_time(:millisecond) - began
    for type <- ["participants", "speaking"], do: assert(Enum.count(seen, &match?({:ann, ^type, _}, &1)) in 1..(div(spent, 250) + 1))
    # Each has the last state only, and the two together have everything.
    room = for {:ann, "participants", message} <- [{:ann, "participants", first} | Enum.reverse(seen)], entry <- message["set"], into: %{}, do: {entry["member"], entry}
    assert room[bob.member]["muted"] and is_map_key(room, cat.member)
    assert {:ann, "speaking", %{"members" => [speaker]}} = Enum.find(seen, &match?({:ann, "speaking", _}, &1))
    assert speaker == cat.member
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

  # The contract's own times.
  @tag timeout: 60_000
  test "silence loses the connection but not the seat, and a join has five seconds", %{port: port, calls: calls} do
    client(:idle, port)
    ann = client(:ann, port) |> ready() |> talk()
    bob = client(:bob, port) |> ready() |> talk([{ann, 0}], [{ann, 0}])
    VoiceWire.deaf(ann.wire)
    began = System.monotonic_time(:millisecond)
    spent = fn -> System.monotonic_time(:millisecond) - began end
    assert_receive {:idle, "closed", %{"reason" => "protocol"}}, 6_000
    assert spent.() in 4_500..6_000
    assert_receive {:ann, :end, 1001}, 16_500
    assert spent.() in 14_500..16_500
    gone(ann.socket)
    settle(calls)
    assert runs?(ann) and runs?(bob)
    refute_received {:bob, :end, _}
  end

  @tag :capture_log
  test "a member over the limit of all live sockets gets no new one", %{port: port} do
    person = person()
    for _ <- 1..600, do: LiveFrames.allow?(person.member)
    refused = client(:ann, port, person)
    dropped(refused, 4008)
  end
end
