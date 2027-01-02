defmodule Intercord.Gateway.VoiceSfuTest do
  # The test itself plays the SFU on a real Unix socket. Calls to the gateway's
  # side run in tasks.
  use ExUnit.Case, async: false

  import ExUnit.CaptureLog
  alias Intercord.Gateway.{MemberProof, VoiceGrant, VoiceLeases, VoiceSfu, VoiceSfuWire}

  @origin "https://intercord.test"
  @scope {@origin, "community"}
  @config %{origin: @origin, community: "community", key: :binary.copy(<<7>>, 32)}
  @sdp "v=0\r\ns=\"MARKER-sdp\"\r\n"
  @most 30_208
  @unavailable {:error, :unavailable}

  @moduletag :capture_log

  # services/sfu/src/wire.rs reads the requests and writes the rest in its own test.
  @shared Path.expand("../../../sfu/tests/fixtures/gateway_messages.json", __DIR__)

  setup do
    path = Path.join(System.tmp_dir!(), "sfu-#{System.pid()}-#{System.unique_integer([:positive])}.sock")
    {:ok, listener} = :gen_tcp.listen(0, [:binary, packet: 4, active: false, ifaddr: {:local, path}])
    on_exit(fn -> File.rm(path) end)
    start_supervised!(VoiceLeases)
    {:ok, path: path, listener: listener}
  end

  defp start(context, options \\ []) do
    start_supervised!({VoiceSfu, [path: context.path, scope: @scope, retry_ms: 10, max_retry_ms: 40] ++ options})
    accept(context)
  end

  defp accept(%{listener: listener}) do
    {:ok, socket} = :gen_tcp.accept(listener, 5_000)
    socket
  end

  defp push(socket, message), do: :ok = :gen_tcp.send(socket, Jason.encode!(Map.put(message, :version, 1)))
  defp hello(socket, seats \\ []), do: push(socket, %{type: "hello", seats: seats})

  defp take(socket) do
    {:ok, body} = :gen_tcp.recv(socket, 0, 5_000)
    assert %{"version" => 1, "id" => id, "type" => _} = message = Jason.decode!(body)
    {id, Map.drop(message, ["version", "id"])}
  end

  defp done(socket, id), do: push(socket, %{id: id, type: "done"})
  defp quiet?(socket), do: :gen_tcp.recv(socket, 0, 50) == {:error, :timeout}
  defp closed?(socket), do: :gen_tcp.recv(socket, 0, 5_000) == {:error, :closed}

  # Greets, confirms and waits until the gateway has read that.
  defp sync(socket, live \\ [], keep \\ []) do
    hello(socket, live)
    {id, message} = take(socket)
    assert %{"type" => "close_community", "origin" => @origin, "community" => "community"} = message
    assert %{"before" => before} = message
    assert map_size(message) == 5
    assert Enum.sort(message["keep"]) == Enum.sort(keep)
    assert abs(System.system_time(:millisecond) - before) < 5_000
    waiting = Task.async(fn -> VoiceSfu.settled() end)
    done(socket, id)
    assert Task.await(waiting) == :ok
    socket
  end

  defp lease(seat \\ "publish") do
    session = MemberProof.digest(MemberProof.mint())
    {:ok, reservation} = VoiceLeases.reserve(@scope, session)

    {:ok, lease} =
      VoiceLeases.admit(reservation, %{
        member: "m_" <> MemberProof.mint(),
        generation: 3,
        channel: "voice",
        seat: seat,
        session_expires: System.system_time(:millisecond) + 900_000
      })

    lease
  end

  defp grant(lease) do
    {:ok, %{grant: grant}} = VoiceGrant.issue(@config, lease)
    grant
  end

  defp request(lease, changes \\ %{}) do
    Map.merge(
      %{seat_id: lease.seat_id, channel_id: "voice", grant: grant(lease), muted: false, deafened: false, sdp: @sdp},
      changes
    )
  end

  defp answer(id, seat, changes \\ %{}) do
    Map.merge(
      %{id: id, type: "answer", seat_id: seat, expires_at: 9, sdp: @sdp, hears: [], heard_by: []},
      changes
    )
  end

  defp open(socket, lease, changes \\ %{}, answer \\ %{}) do
    task = Task.async(fn -> VoiceSfu.open(request(lease, changes)) end)
    {id, %{"type" => "open"}} = take(socket)
    push(socket, answer(id, lease.seat_id, answer))
    assert {:ok, %{seat_id: _}} = Task.await(task)
    lease.seat_id
  end

  defp seat(n), do: Base.url_encode64(<<n::128>>, padding: false)

  test "without a process every call is unavailable" do
    assert VoiceSfu.health() == @unavailable
    assert VoiceSfu.settled() == @unavailable
  end

  test "sends nothing before the greeting and opens nothing before the community is confirmed", context do
    socket = start(context)
    open = request(lease())
    assert quiet?(socket)
    assert VoiceSfu.open(open) == @unavailable
    hello(socket, [seat(1)])
    # A seat that an earlier gateway left is not kept.
    assert {id, %{"type" => "close_community", "keep" => []}} = take(socket)
    assert VoiceSfu.open(open) == @unavailable
    assert quiet?(socket)
    done(socket, id)
    assert VoiceSfu.settled() == :ok
    task = Task.async(fn -> VoiceSfu.open(open) end)
    assert {_, %{"type" => "open"}} = take(socket)
    :gen_tcp.close(socket)
    assert Task.await(task) == @unavailable
  end

  test "sends every request in its exact form and returns the answers in order", context do
    socket = context |> start() |> sync()
    lease = lease()
    seat = lease.seat_id
    open = request(lease, %{muted: true})
    task = Task.async(fn -> VoiceSfu.open(open) end)
    {id, message} = take(socket)

    assert message == %{
             "type" => "open",
             "origin" => @origin,
             "community" => "community",
             "channel_id" => "voice",
             "grant" => open.grant,
             "muted" => true,
             "deafened" => false,
             "sdp" => @sdp
           }

    hears = [%{seat_id: seat(1), slot: 0}, %{seat_id: seat(2), slot: 15}]
    heard_by = [%{seat_id: seat(1), slot: 3}, %{seat_id: seat(2), slot: nil}]
    push(socket, answer(id, seat, %{hears: hears, heard_by: heard_by}))

    assert Task.await(task) ==
             {:ok, %{seat_id: seat, expires_at: 9, sdp: @sdp, hears: hears, heard_by: heard_by}}

    grant = grant(lease)
    counts = %{seats: 1, connected: 0, rooms: 1, max_seats: 64}

    # All wait at once. Each gets its own answer.
    asked =
      for {call, sent, reply, result} <- [
            {fn -> VoiceSfu.restart(seat, @sdp) end, %{"type" => "restart", "seat_id" => seat, "sdp" => @sdp},
             %{type: "restarted", sdp: "v=1"}, {:ok, "v=1"}},
            {fn -> VoiceSfu.renew(seat, grant) end, %{"type" => "renew", "seat_id" => seat, "grant" => grant},
             %{type: "renewed", expires_at: 12}, {:ok, 12}},
            {fn -> VoiceSfu.set(seat, true, false) end,
             %{"type" => "set", "seat_id" => seat, "muted" => true, "deafened" => false}, %{type: "done"}, :ok},
            {fn -> VoiceSfu.health() end, %{"type" => "health"}, Map.put(counts, :type, "health"), {:ok, counts}},
            {fn -> VoiceSfu.close(seat) end, %{"type" => "close", "seat_id" => seat}, %{type: "done"}, :ok}
          ] do
        task = Task.async(call)
        assert {id, ^sent} = take(socket)
        {task, Map.put(reply, :id, id), result}
      end

    for {_, reply, _} <- asked, do: push(socket, reply)
    for {task, _, result} <- asked, do: assert(Task.await(task) == result)
    ids = for {_, %{id: id}, _} <- asked, do: id
    assert ids == Enum.to_list((id + 1)..(id + 5))
  end

  test "passes on why the SFU refused", context do
    socket = context |> start() |> sync()

    for code <- ~w(grant ended offer limit unsynced unknown) do
      task = Task.async(fn -> VoiceSfu.renew(seat(1), grant(lease())) end)
      {id, _} = take(socket)
      push(socket, %{id: id, type: "refused", code: code})
      assert Task.await(task) == {:error, {:refused, String.to_existing_atom(code)}}
    end
  end

  test "never sends what the SFU could not read, and sends the largest valid offer", context do
    socket = context |> start() |> sync()
    lease = lease()
    good = request(lease)

    for change <- [
          %{sdp: ""},
          %{sdp: String.duplicate("a", @most + 1)},
          %{sdp: "v=0\r\ns=\u00E9"},
          %{sdp: "v=0\0"},
          %{sdp: "v=0\t"},
          %{sdp: <<255>>},
          %{sdp: nil},
          %{grant: ""},
          %{grant: good.grant <> "="},
          %{grant: "icvg2." <> String.duplicate("a", 8_192) <> "." <> String.duplicate("a", 86)},
          %{channel_id: ""},
          %{channel_id: String.duplicate("a", 129)},
          %{channel_id: "voice\n"},
          %{seat_id: "short"},
          # Another spelling of the same 16 bytes.
          %{seat_id: String.duplicate("A", 21) <> "B"},
          %{muted: nil},
          %{deafened: "false"}
        ],
        # The client has written the offer, and the gateway everything else.
        why = if(is_map_key(change, :sdp), do: :offer, else: :invalid),
        do: assert(VoiceSfu.open(Map.merge(good, change)) == {:error, why}, inspect(change))

    for result <- [
          VoiceSfu.open(Map.delete(good, :sdp)),
          VoiceSfu.restart("short", @sdp),
          VoiceSfu.renew(lease.seat_id, "grant"),
          VoiceSfu.set(lease.seat_id, 1, false),
          VoiceSfu.close(nil)
        ],
        do: assert(result == {:error, :invalid})

    assert VoiceSfu.restart(lease.seat_id, "") == {:error, :offer}
    assert quiet?(socket)
    # Every byte is escaped.
    sdp = String.duplicate("\"", @most)
    task = Task.async(fn -> VoiceSfu.open(%{good | sdp: sdp}) end)
    assert {id, %{"sdp" => ^sdp}} = take(socket)
    push(socket, answer(id, lease.seat_id, %{sdp: sdp}))
    assert {:ok, %{sdp: ^sdp}} = Task.await(task)
  end

  test "passes on events of open seats only", context do
    socket = context |> start() |> sync()
    {:ok, _} = VoiceSfu.subscribe()
    listener = open(socket, lease("listen"))
    speaker = open(socket, lease(), %{}, %{heard_by: [%{seat_id: listener, slot: nil}]})

    for event <- [
          %{type: "connected", seat_id: seat(9)},
          %{type: "slot", seat_id: speaker, speaker_id: listener, slot: 1},
          %{type: "connected", seat_id: speaker},
          %{type: "speaking", seat_id: speaker, speaking: true},
          %{type: "slot", seat_id: listener, speaker_id: speaker, slot: 4},
          %{type: "seat_closed", seat_id: speaker, reason: "media"},
          %{type: "speaking", seat_id: speaker, speaking: false},
          %{type: "seat_closed", seat_id: listener, reason: "expired"}
        ],
        do: push(socket, event)

    for expected <- [
          {:connected, speaker},
          {:speaking, speaker, true},
          {:slot, listener, speaker, 4},
          {:closed, speaker, :media},
          {:closed, listener, :expired}
        ] do
      assert_receive {:voice_sfu, event}, 2_000
      assert event == expected
    end

    refute_received {:voice_sfu, _}
  end

  test "reads only the exact format" do
    seat = seat(1)
    other = seat(2)
    place = ~s({"seat_id":"#{other}","slot":0})
    answer = ~s("type":"answer","seat_id":"#{seat}","expires_at":9,"sdp":"v","hears":[#{place}],"heard_by":[]})

    good = [
      ~s({"version":1,"id":1,) <> answer,
      ~s({"version":1,"id":1,"type":"restarted","sdp":"v"}),
      ~s({"version":1,"id":1,"type":"renewed","expires_at":9}),
      ~s({"version":1,"id":1,"type":"done"}),
      ~s({"version":1,"id":1,"type":"health","seats":1,"connected":1,"rooms":1,"max_seats":64}),
      ~s({"version":1,"id":1,"type":"refused","code":"limit"}),
      ~s({"version":1,"type":"hello","seats":["#{seat}"]}),
      ~s({"version":1,"type":"connected","seat_id":"#{seat}"}),
      ~s({"version":1,"type":"speaking","seat_id":"#{seat}","speaking":true}),
      ~s({"version":1,"type":"slot","seat_id":"#{seat}","speaker_id":"#{other}","slot":15}),
      ~s({"version":1,"type":"seat_closed","seat_id":"#{seat}","reason":"unconfirmed"})
    ]

    for body <- good do
      assert VoiceSfuWire.decode(body) != :error, body
      # One field more, twice, fewer, or another version.
      for extra <- [~s("x":1,), ~s("version":1,), ~s("type":"done",)],
          do: assert(VoiceSfuWire.decode("{" <> extra <> String.slice(body, 1..-1//1)) == :error, extra <> body)

      fields = Jason.decode!(body)
      for {key, _} <- fields, do: assert(VoiceSfuWire.decode(Jason.encode!(Map.delete(fields, key))) == :error, key)
      assert VoiceSfuWire.decode(Jason.encode!(%{fields | "version" => 2})) == :error
      assert VoiceSfuWire.decode(" " <> body) == :error
      assert VoiceSfuWire.decode(body <> body) == :error
    end

    changes = [
      {0, "id", -1},
      {0, "id", 1.0},
      {0, "id", 9_007_199_254_740_992},
      {0, "id", nil},
      {0, "version", 1.0},
      {0, "seat_id", "short"},
      {0, "seat_id", seat <> "\n"},
      {0, "expires_at", "9"},
      {0, "sdp", ""},
      {0, "sdp", "\u00E9"},
      {0, "sdp", String.duplicate("a", @most + 1)},
      {0, "hears", nil},
      {0, "hears", [%{seat_id: other, slot: nil}]},
      {0, "hears", [%{seat_id: other, slot: 16}]},
      {0, "hears", [%{seat_id: other, slot: 0, x: 1}]},
      {0, "hears", [%{seat_id: other, slot: 0}, %{seat_id: seat(3), slot: 0}]},
      {0, "hears", [%{seat_id: other, slot: 0}, %{seat_id: other, slot: 1}]},
      {0, "heard_by", [%{seat_id: seat, slot: 0}]},
      {0, "heard_by", for(n <- 10..73, do: %{seat_id: seat(n), slot: 0})},
      {4, "seats", -1},
      {5, "code", "other"},
      {7, "id", 1},
      {6, "seats", [seat, seat]},
      {6, "seats", for(n <- 1..1_025, do: seat(n))},
      {8, "speaking", 1},
      {9, "slot", 16},
      {9, "speaker_id", seat},
      {10, "reason", "lost"}
    ]

    for {index, key, value} <- changes do
      body = good |> Enum.at(index) |> Jason.decode!() |> Map.put(key, value) |> Jason.encode!()
      assert VoiceSfuWire.decode(body) == :error, "#{key} #{inspect(value, limit: 3)}"
    end

    for body <- ["", "[]", "not json", ~s(["done",1]), String.duplicate(" ", 76_801)],
        do: assert(VoiceSfuWire.decode(body) == :error)
  end

  test "agrees with the SFU about every message" do
    shared = @shared |> File.read!() |> Jason.decode!()
    [seat, other, third] = ~w(CQkJCQkJCQkJCQkJCQkJCQ AAAAAAAAAAAAAAAAAAAAAA _____________________w)
    grant = "icvg2.e30." <> String.duplicate("A", 86)
    sdp = "v=0\r\n"

    open = %{
      seat_id: seat,
      channel_id: "voice",
      grant: grant,
      muted: true,
      deafened: false,
      sdp: sdp <> "s=\"\\/~\r\n"
    }

    requests = [
      {0, {:open, open}},
      {1, {:restart, seat, sdp}},
      {2, {:renew, seat, grant}},
      {3, {:set, seat, false, true}},
      {4, {:close, seat}},
      {5, {:health}},
      {9_007_199_254_740_991, {:close_community, 1_800_000_000_000, [seat, other]}}
    ]

    written =
      for {id, request} <- requests do
        {:ok, body} = VoiceSfuWire.encode(id, {@origin, "one"}, request)
        Jason.decode!(body)
      end

    assert written == shared["requests"]
    read = fn messages -> for message <- messages, do: VoiceSfuWire.decode(Jason.encode!(message)) end

    answer = %{
      seat_id: seat,
      expires_at: 1_800_000_060_000,
      sdp: sdp,
      hears: [%{seat_id: other, slot: 15}],
      heard_by: [%{seat_id: other, slot: 0}, %{seat_id: third, slot: nil}]
    }

    assert read.(shared["replies"]) == [
             {:reply, 0, {:answer, answer}},
             {:reply, 1, {:restarted, sdp}},
             {:reply, 2, {:renewed, 1_800_000_060_000}},
             {:reply, 3, :done},
             {:reply, 4, :done},
             {:reply, 5, {:health, %{seats: 3, connected: 2, rooms: 1, max_seats: 64}}},
             {:reply, 9_007_199_254_740_991, {:refused, :unknown}}
           ]

    refused = for code <- shared["refusals"], do: %{version: 1, id: 1, type: "refused", code: code}
    codes = [:grant, :ended, :offer, :limit, :unsynced, :unknown]
    assert read.(refused) == for(code <- codes, do: {:reply, 1, {:refused, code}})

    assert read.(shared["events"]) == [
             {:event, {:hello, [seat]}},
             {:event, {:connected, seat}},
             {:event, {:speaking, seat, true}},
             {:event, {:slot, seat, other, 15}},
             {:event, {:closed, seat, :expired}},
             {:event, {:closed, seat, :media}},
             {:event, {:closed, seat, :unconfirmed}}
           ]
  end

  test "takes the largest messages and nothing larger" do
    seats = for n <- 1..1_024, do: seat(n)
    hello = Jason.encode!(%{version: 1, type: "hello", seats: seats})
    assert VoiceSfuWire.decode(hello) == {:event, {:hello, seats}}

    "{" <> rest = hello
    padded = fn size -> "{" <> String.duplicate(" ", size - byte_size(hello)) <> rest end
    assert {:event, _} = VoiceSfuWire.decode(padded.(76_800))
    assert VoiceSfuWire.decode(padded.(76_801)) == :error

    heard_by = for n <- 10..72, do: %{seat_id: seat(n), slot: nil}
    full = 1 |> answer(seat(1), %{heard_by: heard_by}) |> Map.put(:version, 1) |> Jason.encode!()
    assert {:reply, 1, {:answer, %{heard_by: ^heard_by}}} = VoiceSfuWire.decode(full)

    grant = &("icvg2." <> String.duplicate("a", &1 - 93) <> "." <> String.duplicate("a", 86))
    assert {:ok, _} = VoiceSfuWire.encode(1, @scope, {:renew, seat(1), grant.(8_192)})
    assert VoiceSfuWire.encode(1, @scope, {:renew, seat(1), grant.(8_193)}) == {:error, :invalid}

    # One for voice and one for a picture, and no other kind.
    for {kind, known?} <- [{"icvg2.", true}, {"icvg3.", true}, {"icvg1.", false}, {"icvg4.", false}] do
      renew = {:renew, seat(1), String.replace_prefix(grant.(200), "icvg2.", kind)}
      assert {kind, match?({:ok, _}, VoiceSfuWire.encode(1, @scope, renew))} == {kind, known?}
    end
  end

  test "an SFU that stops reading does not hold up the gateway", context do
    context |> start(answer_ms: 60_000) |> sync()
    open = request(lease(), %{sdp: String.duplicate("\"", @most)})
    # More than the socket holds. One send waits, and its limit ends the connection.
    tasks = for _ <- 1..50, do: Task.async(fn -> VoiceSfu.open(open) end)
    assert Enum.uniq(Task.await_many(tasks, 10_000)) == [@unavailable]
    context |> accept() |> sync()
  end

  test "ends the connection over anything outside the protocol", context do
    first = start(context)

    # Before the greeting.
    done(first, 0)
    assert closed?(first)

    # In the place of an answer to a `set`, which `id` belongs to.
    lies = [
      fn socket, _ -> hello(socket) end,
      fn socket, id -> done(socket, id + 1) end,
      fn socket, id -> push(socket, %{id: id, type: "renewed", expires_at: 9}) end,
      fn socket, id -> push(socket, %{id: id, type: "done", more: 1}) end,
      fn socket, id -> push(socket, %{id: id, type: "secret-type"}) end,
      fn socket, _ -> :ok = :gen_tcp.send(socket, "") end,
      fn socket, _ ->
        :ok = :inet.setopts(socket, packet: :raw)
        :ok = :gen_tcp.send(socket, <<76_801::32, "{">>)
      end
    ]

    for lie <- lies do
      socket = context |> accept() |> sync()
      task = Task.async(fn -> VoiceSfu.set(seat(1), true, true) end)
      {id, _} = take(socket)
      lie.(socket, id)
      assert Task.await(task) == @unavailable
      assert closed?(socket)
    end

    # An answer for another seat, and replies in the wrong order.
    socket = context |> accept() |> sync()
    task = Task.async(fn -> VoiceSfu.open(request(lease())) end)
    {id, _} = take(socket)
    push(socket, answer(id, seat(1)))
    assert Task.await(task) == @unavailable

    socket = context |> accept() |> sync()
    tasks = for _ <- 1..2, do: Task.async(fn -> VoiceSfu.close(seat(1)) end)
    [_, {second, _}] = for _ <- 1..2, do: take(socket)
    done(socket, second)
    for task <- tasks, do: assert(Task.await(task) == @unavailable)

    # A renewal needs its new expiry.
    socket = context |> accept() |> sync()
    task = Task.async(fn -> VoiceSfu.renew(seat(1), grant(lease())) end)
    {id, _} = take(socket)
    done(socket, id)
    assert Task.await(task) == @unavailable

    # A close cannot be refused.
    socket = context |> accept() |> sync()
    task = Task.async(fn -> VoiceSfu.close(seat(1)) end)
    {id, _} = take(socket)
    push(socket, %{id: id, type: "refused", code: "unknown"})
    assert Task.await(task) == @unavailable
    context |> accept() |> sync()
  end

  test "a slow answer ends the connection, and nobody waits for it", context do
    socket = context |> start(answer_ms: 200) |> sync()
    lease = lease()
    # The second one waits behind the first.
    tasks = for call <- [fn -> VoiceSfu.open(request(lease)) end, fn -> VoiceSfu.health() end], do: Task.async(call)
    for _ <- 1..2, do: take(socket)
    started = System.monotonic_time(:millisecond)
    for task <- tasks, do: assert(Task.await(task) == @unavailable)
    assert System.monotonic_time(:millisecond) - started < 2_000
    assert closed?(socket)

    # The seat may have opened. Nobody has its answer, so it is not kept.
    socket = accept(context)
    sync(socket, [lease.seat_id], [])

    # No greeting at all.
    :gen_tcp.close(socket)
    assert context |> accept() |> closed?()
    context |> accept() |> sync()
  end

  test "a lost connection fails waiting calls and keeps valid seats with their flags", context do
    socket = context |> start() |> sync()
    {:ok, _} = VoiceSfu.subscribe()
    [kept, ended, gone, late] = leases = for _ <- 1..4, do: lease()
    for lease <- leases, do: open(socket, lease, %{muted: true})
    waiting = Task.async(fn -> VoiceSfu.set(kept.seat_id, false, true) end)
    take(socket)
    :gen_tcp.close(socket)
    assert Task.await(waiting) == @unavailable

    socket = accept(context)
    # While nothing can be sent: a new flag, a lost lease and a seat given up.
    assert VoiceSfu.set(kept.seat_id, true, true) == @unavailable
    :ok = VoiceLeases.revoke(@scope, ended.token, ended.session)
    assert VoiceSfu.close(late.seat_id) == @unavailable

    live = for lease <- [kept, ended, late], do: lease.seat_id
    hello(socket, live ++ [seat(1)])
    keep = [kept.seat_id]
    assert {id, %{"type" => "close_community", "keep" => ^keep}} = take(socket)
    assert quiet?(socket)
    done(socket, id)
    seat = kept.seat_id
    assert {id, %{"type" => "set", "seat_id" => ^seat, "muted" => true, "deafened" => true}} = take(socket)
    done(socket, id)

    lost = for _ <- 1..2, do: assert_receive({:voice_sfu, {:closed, _, :lost}}, 2_000) |> elem(1) |> elem(1)
    assert Enum.sort(lost) == Enum.sort([ended.seat_id, gone.seat_id])
    push(socket, %{type: "connected", seat_id: seat})
    assert_receive {:voice_sfu, {:connected, ^seat}}, 2_000
    refute_received {:voice_sfu, _}
  end

  test "a mute before the answer to `open` survives a reconnect", context do
    socket = context |> start() |> sync()
    lease = lease()
    seat = lease.seat_id
    opening = Task.async(fn -> VoiceSfu.open(request(lease)) end)
    {open, %{"muted" => false}} = take(socket)
    muting = Task.async(fn -> VoiceSfu.set(seat, true, true) end)
    {set, %{"type" => "set"}} = take(socket)
    push(socket, answer(open, seat))
    done(socket, set)
    assert {:ok, _} = Task.await(opening)
    assert Task.await(muting) == :ok
    :gen_tcp.close(socket)
    socket = context |> accept() |> sync([seat], [seat])
    assert {id, %{"type" => "set", "seat_id" => ^seat, "muted" => true, "deafened" => true}} = take(socket)
    # The SFU may have ended the seat just now. That is no reason to leave.
    push(socket, %{id: id, type: "refused", code: "unknown"})
    health = Task.async(fn -> VoiceSfu.health() end)
    assert {_, %{"type" => "health"}} = take(socket)
    Task.shutdown(health)
  end

  test "a seat given up before the answer to `open` is not kept", context do
    socket = context |> start() |> sync()
    {:ok, _} = VoiceSfu.subscribe()

    give_up = [
      fn lease -> VoiceSfu.close(lease.seat_id) end,
      fn lease -> VoiceLeases.revoke(@scope, lease.token, lease.session) end
    ]

    Enum.reduce(give_up, socket, fn give_up, socket ->
      lease = lease()
      seat = lease.seat_id
      opening = Task.async(fn -> VoiceSfu.open(request(lease)) end)
      {open, _} = take(socket)
      closing = Task.async(fn -> give_up.(lease) end)
      assert {_, %{"type" => "close", "seat_id" => ^seat}} = take(socket)
      push(socket, answer(open, seat))
      assert {:ok, _} = Task.await(opening)
      :gen_tcp.close(socket)
      Task.await(closing)
      context |> accept() |> sync([seat], [])
    end)

    # The gateway closed them itself.
    refute_received {:voice_sfu, _}
  end

  test "an answer that names a listener who has just been closed leaves nothing behind", context do
    socket = context |> start() |> sync()
    {:ok, _} = VoiceSfu.subscribe()
    listener = open(socket, lease("listen"))
    speaker = lease()
    opening = Task.async(fn -> VoiceSfu.open(request(speaker)) end)
    {open, _} = take(socket)
    closing = Task.async(fn -> VoiceSfu.close(listener) end)
    {close, _} = take(socket)
    push(socket, answer(open, speaker.seat_id, %{heard_by: [%{seat_id: listener, slot: nil}]}))
    done(socket, close)
    assert {:ok, _} = Task.await(opening)
    assert Task.await(closing) == :ok
    :gen_tcp.close(socket)
    context |> accept() |> sync([speaker.seat_id], [speaker.seat_id])
    refute_received {:voice_sfu, _}
  end

  test "a closed community leaves no seat to report as lost", context do
    socket = context |> start() |> sync()
    {:ok, _} = VoiceSfu.subscribe()
    open(socket, lease())
    :ok = VoiceLeases.cancel_authority(@scope)
    settled = Task.async(fn -> VoiceSfu.settled() end)
    {id, %{"type" => "close_community"}} = take(socket)
    done(socket, id)
    assert Task.await(settled) == :ok
    :gen_tcp.close(socket)
    context |> accept() |> sync()
    refute_received {:voice_sfu, _}
  end

  test "a subscriber can see that the process stopped", context do
    socket = context |> start() |> sync()
    {:ok, pid} = VoiceSfu.subscribe()
    monitor = Process.monitor(pid)
    seat = open(socket, lease())
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^monitor, _, _, :killed}, 2_000
    context |> accept() |> sync([seat], [])
    assert {:ok, next} = VoiceSfu.subscribe()
    assert next != pid
  end

  test "a listener with an unknown slot is not kept", context do
    socket = context |> start() |> sync()
    [deaf, fine, speaker] = leases = [lease("listen"), lease("listen"), lease()]
    for lease <- [deaf, fine], do: open(socket, lease)
    waiting = for lease <- [deaf, fine], do: %{seat_id: lease.seat_id, slot: nil}
    open(socket, speaker, %{}, %{heard_by: waiting})
    push(socket, %{type: "slot", seat_id: fine.seat_id, speaker_id: speaker.seat_id, slot: 2})
    :gen_tcp.close(socket)
    all = for lease <- leases, do: lease.seat_id
    hello(socket = accept(context), all)
    assert {_, %{"keep" => keep}} = take(socket)
    assert Enum.sort(keep) == Enum.sort([fine.seat_id, speaker.seat_id])
  end

  test "a seat ends at the SFU with its lease, and `settled` waits for that", context do
    socket = context |> start() |> sync()
    lease = lease()
    seat = open(socket, lease)
    :ok = VoiceLeases.revoke(@scope, lease.token, lease.session)
    settled = Task.async(fn -> VoiceSfu.settled() end)
    assert {id, %{"type" => "close", "seat_id" => ^seat}} = take(socket)
    assert Task.yield(settled, 100) == nil
    done(socket, id)
    assert Task.await(settled) == :ok
    assert VoiceSfu.settled() == :ok

    # Also before its grant was presented.
    unused = lease()
    seat = unused.seat_id
    :ok = VoiceLeases.revoke_session(@scope, unused.session)
    assert {id, %{"type" => "close", "seat_id" => ^seat}} = take(socket)
    done(socket, id)

    before = System.system_time(:millisecond)
    :ok = VoiceLeases.cancel_authority(@scope)
    assert {_, %{"type" => "close_community", "keep" => [], "before" => at}} = take(socket)
    assert at >= before

    # The outcome is unknown until the next connection has closed it again.
    settled = Task.async(fn -> VoiceSfu.settled() end)
    assert Task.yield(settled, 50) == nil
    :gen_tcp.close(socket)
    socket = accept(context)
    assert Task.yield(settled, 50) == nil
    hello(socket)
    {id, %{"type" => "close_community"}} = take(socket)
    assert Task.yield(settled, 50) == nil
    done(socket, id)
    assert Task.await(settled) == :ok
  end

  test "a cancellation while the community is being confirmed is sent too", context do
    socket = context |> start() |> sync()
    lease = lease()
    seat = open(socket, lease)
    :gen_tcp.close(socket)
    hello(socket = accept(context), [seat])
    assert {sync, %{"keep" => [^seat]}} = take(socket)
    :ok = VoiceLeases.revoke(@scope, lease.token, lease.session)
    settled = Task.async(fn -> VoiceSfu.settled() end)
    assert {close, %{"type" => "close", "seat_id" => ^seat}} = take(socket)
    done(socket, sync)
    assert Task.yield(settled, 100) == nil
    # A seat that is being closed gets no flags.
    assert quiet?(socket)
    done(socket, close)
    assert Task.await(settled) == :ok
  end

  test "after enough silence the seats have ended without an answer", context do
    socket = context |> start(silent_ms: 300, answer_ms: 60_000) |> sync()
    {:ok, _} = VoiceSfu.subscribe()
    seat = open(socket, lease())
    :gen_tcp.close(socket)
    # It accepts, but never greets, so it was never told to keep a seat.
    socket = accept(context)
    settled = Task.async(fn -> VoiceSfu.settled() end)
    assert Task.yield(settled, 100) == nil
    assert Task.await(settled) == :ok
    assert_receive {:voice_sfu, {:closed, ^seat, :lost}}
    assert VoiceSfu.settled() == :ok
    sync(socket, [seat], [])
  end

  test "more lost connections give unconfirmed seats no more time", context do
    socket = context |> start(silent_ms: 400) |> sync()
    open(socket, lease())
    :gen_tcp.close(socket)
    # Until it notices the loss, `settled` has nothing to wait for.
    until_down()
    settled = Task.async(fn -> VoiceSfu.settled(3_000) end)
    assert hang_up(context, settled) == :ok
  end

  defp until_down do
    if :sys.get_state(VoiceSfu).stage == :ready do
      Process.sleep(1)
      until_down()
    end
  end

  # Drops every connection before the greeting until the task has a result.
  defp hang_up(context, task) do
    context |> accept() |> :gen_tcp.close()

    case Task.yield(task, 0) do
      {:ok, result} -> result
      nil -> hang_up(context, task)
    end
  end

  test "a steady connection starts again with the shortest wait", context do
    socket = context |> start(steady_ms: 1_000) |> sync()

    socket =
      Enum.reduce(1..3, socket, fn _, socket ->
        :gen_tcp.close(socket)
        context |> accept() |> sync()
      end)

    assert :sys.get_state(VoiceSfu).delay == 40
    Process.sleep(1_100)
    :gen_tcp.close(socket)
    accept(context)
    # The wait after the next failure.
    assert :sys.get_state(VoiceSfu).delay == 20
  end

  test "a new lease process keeps no seat", context do
    socket = context |> start() |> sync()
    seat = open(socket, lease())
    :ok = stop_supervised(VoiceLeases)
    assert closed?(socket)
    # Nothing is confirmed while nobody knows the leases.
    socket = accept(context)
    hello(socket, [seat])
    assert closed?(socket)
    start_supervised!(VoiceLeases)
    greet(context, seat)
  end

  # Until a connection finds the new lease process.
  defp greet(context, seat) do
    socket = accept(context)
    hello(socket, [seat])

    case :gen_tcp.recv(socket, 0, 5_000) do
      {:ok, body} -> assert %{"type" => "close_community", "keep" => []} = Jason.decode!(body)
      {:error, :closed} -> greet(context, seat)
    end
  end

  test "waits longer after each failed connect, and says so once", context do
    :gen_tcp.close(context.listener)
    File.rm!(context.path)

    log =
      capture_log(fn ->
        start_supervised!({VoiceSfu, path: context.path, scope: @scope, retry_ms: 10, max_retry_ms: 100})
        assert :sys.get_state(VoiceSfu).delay < 100
        Process.sleep(400)
        assert :sys.get_state(VoiceSfu).delay == 100
      end)

    assert length(String.split(log, "does not answer")) == 2
  end

  test "logs why it left, and nothing that was sent", context do
    log =
      capture_log(fn ->
        socket = context |> start() |> sync()
        task = Task.async(fn -> VoiceSfu.open(request(lease())) end)
        {id, _} = take(socket)
        push(socket, %{id: id, type: "MARKER-type", sdp: @sdp})
        assert Task.await(task) == @unavailable
        socket = accept(context)
        hello(socket)
        {id, _} = take(socket)
        push(socket, %{id: id, type: "refused", code: "unknown"})
        assert closed?(socket)
        context |> accept() |> sync()
      end)

    assert log =~ "broke the protocol"
    assert log =~ "does not serve this community"
    assert log =~ "answers again"
    for private <- ["MARKER", "icvg2", @origin, "sfu-"], do: refute(log =~ private)
  end
end
