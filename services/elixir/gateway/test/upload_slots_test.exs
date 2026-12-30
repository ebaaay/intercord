defmodule Intercord.Gateway.UploadSlotsTest do
  # Real connections, because the limits are about requests whose body is still
  # on its way. The test process stands in for the storage worker.
  use ExUnit.Case, async: false
  import Intercord.Gateway.MemberCase
  alias Intercord.Gateway.{MemberGateway, RequestBody, Retro, UploadSlots}

  @upload_size 6 * 1024 * 1024
  @busy ~s({"error":"Too Many Requests","reason":"burst","retryAfterMs":2000})

  setup context do
    member_gateway(%{community: Retro.id()})

    if max_ms = context[:max_ms] do
      stop_supervised!(UploadSlots)
      start_supervised!({UploadSlots, max_ms: max_ms})
    end

    server =
      start_supervised!({Bandit, plug: Intercord.Gateway.Endpoint, ip: :loopback, port: 0, startup_log: false})

    {:ok, {_, port}} = ThousandIsland.listener_info(server)
    %{port: port}
  end

  test "a flood of one session is refused before its bodies and before the worker", %{port: port} do
    token = random()
    member = "m_" <> random()
    flood = for _ <- 1..32, do: start_upload(port, token)
    for _ <- 1..2, do: let_in(member)

    answers = flood |> Enum.map(&Task.async(fn -> response(&1, 2_000) end)) |> Task.await_many()
    assert Enum.count(answers, &(&1 == nil)) == 2
    assert [{429, headers, @busy}] = answers |> Enum.reject(&is_nil/1) |> Enum.uniq_by(&{elem(&1, 0), elem(&1, 2)})
    assert headers =~ "retry-after: 2\r\n"
    refute_received {:"$gen_call", _, _}

    # Nobody else notices.
    other = start_upload(port, random(), ~s({}))
    let_in("m_" <> random())
    assert {422, _, _} = response(other)
  end

  test "a member with several sessions and all members together have a limit", %{port: port} do
    member = "m_" <> random()
    for _ <- 1..2, do: admitted(port, member)

    third = start_upload(port, random())
    let_in(member)
    assert {429, _, @busy} = response(third)

    for _ <- 1..2, do: admitted(port, "m_" <> random())
    fifth = start_upload(port, random())
    let_in("m_" <> random())
    assert {429, _, @busy} = response(fifth)
    assert used() == 4
  end

  test "a stranger takes no place and no memory", %{port: port} do
    sent = String.duplicate(" ", @upload_size - 1)
    before = :erlang.memory(:binary)

    strangers =
      for n <- 1..10 do
        socket = start_upload(port, random())

        if n > 5 do
          {from, %{"op" => "auth"}} = command()
          respond(from, %{ok: false, error: "unauthorized"})
          assert {401, _, _} = response(socket)
        else
          {from, %{"op" => "auth"}} = command()
          GenServer.reply(from, :not_sent)
          assert {503, _, _} = response(socket)
        end

        :ok = :gen_tcp.send(socket, sent)
        socket
      end

    await(fn -> used() == 0 end)
    # The last byte is missing, so the gateway is still reading all ten.
    assert :erlang.memory(:binary) - before - byte_size(sent) < 8 * 1024 * 1024

    # The connection is still in step afterwards.
    for socket <- strangers do
      :ok = :gen_tcp.send(socket, " ")
      head(socket, "GET", "/v1/communities/#{Retro.id()}/channels", [])
      assert {401, _, _} = response(socket)
    end
  end

  test "a refused upload gives its place back with the answer", %{port: port} do
    for _ <- 1..2, member = "m_" <> random(), _ <- 1..2, do: admitted(port, member)
    {token, member} = {random(), "m_" <> random()}

    # Their bodies never come.
    for _ <- 1..3 do
      socket = start_upload(port, token)
      let_in(member)
      assert {429, _, @busy} = response(socket)
      await(fn -> map_size(:sys.get_state(UploadSlots).slots) == 4 end)
    end
  end

  test "an old timer does not end the next upload on its connection" do
    test = self()

    connection =
      spawn_link(fn ->
        for _ <- 1..2 do
          :ok = UploadSlots.take("session")
          send(test, :taken)
          receive do: (:next -> UploadSlots.release())
        end
      end)

    Process.unlink(connection)
    monitor = Process.monitor(connection)
    assert_receive :taken
    old = :sys.get_state(UploadSlots).slots[connection].monitor
    send(connection, :next)
    assert_receive :taken
    new = :sys.get_state(UploadSlots).slots[connection].monitor

    send(UploadSlots, {:expired, connection, old})
    assert map_size(:sys.get_state(UploadSlots).slots) == 1
    refute_receive {:DOWN, ^monitor, _, _, _}, 200
    send(UploadSlots, {:expired, connection, new})
    assert_receive {:DOWN, ^monitor, _, _, :killed}
  end

  test "every way out frees the slot", %{port: port} do
    member = "m_" <> random()

    for {name, body, answer, status} <- [
          {"refused", ~s({}), nil, 422},
          {"not JSON", "nonsense", nil, 400},
          {"lost by the worker", upload(), nil_reply(), 503},
          {"stored", upload(), %{attachment: stored(), replay: false}, 200}
        ] do
      # More often than there are places, on one connection.
      token = random()
      socket = connect(port)

      for _ <- 1..5 do
        send_upload(socket, token, byte_size(body))
        let_in(member)
        :ok = :gen_tcp.send(socket, body)

        if answer do
          {from, %{"op" => "attachment_upload"}} = command()
          if answer == nil_reply(), do: GenServer.reply(from, nil), else: respond(from, answer)
        end

        assert {^status, _, _} = response(socket), name
      end

      await(fn -> used() == 0 end)
    end

    for leave <- [&:gen_tcp.close/1, &:gen_tcp.shutdown(&1, :write)], part <- ["", String.duplicate(" ", 100_000)] do
      sockets = for _ <- 1..2, do: admitted(port, member)

      for socket <- sockets do
        :ok = :gen_tcp.send(socket, part)
        leave.(socket)
      end

      await(fn -> used() == 0 end)
    end
  end

  @tag max_ms: 300
  test "a client that sends a little now and then loses its connection and its slot", %{port: port} do
    socket = connect(port)

    head(socket, "POST", "/v1/communities/#{Retro.id()}/attachments", [
      "authorization: Bearer #{random()}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n"
    ])

    let_in("m_" <> random())
    await(fn -> used() == 1 end)

    trickle =
      Task.async(fn ->
        fn -> Process.sleep(20) && :gen_tcp.send(socket, "1\r\n \r\n") end
        |> Stream.repeatedly()
        |> Enum.find(&(&1 != :ok))
      end)

    await(fn -> used() == 0 end)
    assert {:error, _} = Task.await(trickle)
  end

  test "a slow line has time for a whole file, and its slot lasts longer" do
    # 8 MiB as base64 at 2 Mbit/s, then two answers of the worker and the reply.
    assert MemberGateway.attachment_ms() >= 8 * 1024 * 1024 * 4 / 3 * 8 / 2_000
    assert :sys.get_state(UploadSlots).max_ms >= MemberGateway.attachment_ms() + 2 * 5_500 + 30_000
  end

  defmodule Recorder do
    @moduledoc "Stands for a connection, and says how its body is read."
    def read_req_body({test, [piece | rest]}, opts) do
      send(test, {:read, opts})
      {if(rest == [], do: :ok, else: :more), piece, {test, rest}}
    end
  end

  test "only a file is read in pieces and with more time" do
    conn = put_in(auth(random()).adapter, {Recorder, {self(), [~s({"a":), ~s("b"), "}"]}})
    assert MemberGateway.attachment_body(RequestBody.start(conn)) == {:ok, %{"a" => "b"}}

    for _ <- 1..3 do
      assert_received {:read, opts}
      assert opts[:length] == 524_288 and opts[:read_timeout] == 15_000
    end

    conn = put_in(auth(random()).adapter, {Recorder, {self(), ["{}"]}})
    assert MemberGateway.body(RequestBody.start(conn)) == {:ok, %{}}
    assert_received {:read, opts}
    assert opts[:length] == 262_144 and opts[:read_timeout] == nil
  end

  test "without the process that counts nothing is accepted", %{port: port} do
    stop_supervised!(UploadSlots)
    assert {503, _, _} = port |> start_upload(random()) |> response()
    refute_received {:"$gen_call", _, _}
  end

  test "a snapshot is followed by a pause of three times as long as it took" do
    assert UploadSlots.snapshot("a") == :ok
    %{reading: {_, _, began}} = :sys.get_state(UploadSlots)
    Process.sleep(300)
    UploadSlots.snapshot_done()
    %{rested_at: rested, spacing: spacing} = :sys.get_state(UploadSlots)
    assert rested - began >= 1_200 and spacing >= 1_200
    Process.sleep(wait("b"))
    assert now() >= rested
    assert UploadSlots.snapshot("b") == :ok
  end

  test "members who were given a time go ahead of a member who asks again" do
    assert UploadSlots.snapshot("busy") == :ok
    for member <- ["b", "c"], do: wait(member)
    %{snapshots: %{"b" => {:turn, b, _}, "c" => {:turn, c, _}}, spacing: spacing} = :sys.get_state(UploadSlots)
    assert c == b + spacing
    # Asking again neither helps nor harms.
    wait("b")
    assert %{"b" => {:turn, ^b, _}} = :sys.get_state(UploadSlots).snapshots
    UploadSlots.snapshot_done()

    # Two seconds later both are due. The busy member has to line up behind them.
    pass(2_000)
    change(&%{&1 | line: now() + 3_000})
    assert wait("busy") > 2_000
    assert UploadSlots.snapshot("b") == :ok
    assert wait("c") > 0
    UploadSlots.snapshot_done()
    pass(4_000)
    assert UploadSlots.snapshot("c") == :ok
    UploadSlots.snapshot_done()

    # Nobody is remembered for longer than needed.
    pass(20_000)
    assert UploadSlots.snapshot("d") == :ok
    assert Map.keys(:sys.get_state(UploadSlots).snapshots) == ["d"]
  end

  test "of two members whose times have come, the one with the earlier place goes first" do
    assert UploadSlots.snapshot("busy") == :ok
    for member <- ["first", "second"], do: wait(member)
    %{snapshots: %{"second" => {:turn, _, place}}} = :sys.get_state(UploadSlots)
    UploadSlots.snapshot_done()
    pass(2_000)
    change(&%{&1 | rested_at: now(), spacing: 1_000})

    # The second one is quicker, and hears a time behind the first one. Coming
    # back early does not change the places.
    assert wait("second") > 0
    %{snapshots: %{"first" => {:turn, _, first}, "second" => {:turn, _, second}}} = :sys.get_state(UploadSlots)
    assert first < second and second == place
    change(&%{&1 | rested_at: now()})
    assert UploadSlots.snapshot("first") == :ok
    UploadSlots.snapshot_done()

    # Somebody who does not come back holds up nobody for long.
    pass(20_000)
    for member <- ["busy", "gone", "later"], do: UploadSlots.snapshot(member)
    UploadSlots.snapshot_done()
    pass(7_000)
    change(&%{&1 | snapshots: Map.update!(&1.snapshots, "later", fn {:turn, _, place} -> {:turn, now(), place} end)})
    assert UploadSlots.snapshot("later") == :ok
  end

  test "a reader that dies or loses its answer does not keep the others out" do
    task = Task.async(fn -> UploadSlots.snapshot("a") end)
    assert Task.await(task) == :ok
    await(fn -> :sys.get_state(UploadSlots).reading == nil end)
    # Its command may still be with the worker.
    assert wait("b") in 2_000..5_000

    pass(20_000)
    :sys.suspend(UploadSlots)
    # Waits for the answer as long as a call does.
    lost = Task.async(fn -> {UploadSlots.snapshot("c"), Process.sleep(:infinity)} end)
    Process.sleep(5_100)
    :sys.resume(UploadSlots)
    assert %{reading: nil, snapshots: %{"c" => {:served, _}}} = :sys.get_state(UploadSlots)
    Task.shutdown(lost, :brutal_kill)
  end

  defp wait(member) do
    assert {:error, {:rate_limited, wait, false}} = UploadSlots.snapshot(member)
    wait
  end

  defp now, do: System.monotonic_time(:millisecond)
  defp change(fun), do: :sys.replace_state(UploadSlots, fun)

  # Moves all times back instead of waiting.
  defp pass(ms) do
    change(fn state ->
      snapshots = Map.new(state.snapshots, fn {member, entry} -> {member, put_elem(entry, 1, elem(entry, 1) - ms)} end)
      %{state | snapshots: snapshots, rested_at: state.rested_at - ms, line: state.line - ms}
    end)
  end

  defp nil_reply, do: :lost

  defp upload do
    Jason.encode!(%{channel: "general", nonce: "n", filename: "a", contentType: "text/plain", data: "aGk="})
  end

  defp stored do
    %{
      id: "att-" <> String.duplicate("a", 64),
      channelId: "general",
      filename: "a",
      contentType: "text/plain",
      size: 2,
      sha256: String.duplicate("b", 64),
      data: "aGk=",
      createdAt: "2026-01-02T03:04:05.000Z"
    }
  end

  # An upload that has its place and still has to send its body.
  defp admitted(port, member) do
    used = used()
    socket = start_upload(port, random())
    let_in(member)
    await(fn -> used() == used + 1 end)
    socket
  end

  defp let_in(member) do
    {from, %{"op" => "auth"}} = command()
    respond(from, active(member))
  end

  # The slots that count for others.
  defp used, do: Enum.count(:sys.get_state(UploadSlots).slots, fn {_, slot} -> slot.member end)

  defp await(condition, tries \\ 500) do
    cond do
      condition.() -> :ok
      tries == 0 -> flunk("did not happen in time")
      true -> Process.sleep(10) && await(condition, tries - 1)
    end
  end

  defp connect(port) do
    {:ok, socket} = :gen_tcp.connect(~c"localhost", port, [:binary, active: false, nodelay: true])
    socket
  end

  defp start_upload(port, token, body \\ nil) do
    socket = connect(port)
    send_upload(socket, token, if(body, do: byte_size(body), else: @upload_size))
    if body, do: :ok = :gen_tcp.send(socket, body)
    socket
  end

  defp send_upload(socket, token, size) do
    head(socket, "POST", "/v1/communities/#{Retro.id()}/attachments", [
      "authorization: Bearer #{token}\r\ncontent-type: application/json\r\ncontent-length: #{size}\r\n"
    ])
  end

  defp head(socket, method, path, headers) do
    :ok =
      :gen_tcp.send(socket, [
        "#{method} #{path} HTTP/1.1\r\nhost: intercord.test\r\nx-forwarded-proto: https\r\n",
        headers,
        "\r\n"
      ])
  end

  # Status, headers and body, or nil when nothing comes.
  defp response(socket, timeout \\ 5_000, data \\ "") do
    with {:ok, more} <- :gen_tcp.recv(socket, 0, timeout) do
      data = data <> more

      with [head, body] <- String.split(data, "\r\n\r\n", parts: 2),
           [_, length] <- Regex.run(~r/\r\ncontent-length: (\d+)/i, head),
           true <- byte_size(body) >= String.to_integer(length) do
        <<"HTTP/1.1 ", status::binary-size(3), headers::binary>> = head
        {String.to_integer(status), String.downcase(headers) <> "\r\n", body}
      else
        _ -> response(socket, timeout, data)
      end
    else
      {:error, _} -> nil
    end
  end
end
