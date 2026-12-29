defmodule Intercord.Gateway.PublicLiveTest do
  use ExUnit.Case, async: false

  import ExUnit.CaptureLog
  alias Intercord.Gateway.{Endpoint, LabStore, LiveFeed, PublicLive, PublicLiveSlots, Retro, Roles}

  @path "/v1/public/live/"
  @tcp [ip: {127, 0, 0, 1}, port: 0]

  setup do
    original = Retro.configured_directory()
    on_exit(fn -> Retro.put_directory(original) end)
    {:ok, directory: original}
  end

  test "heartbeat, message notice, bounded resume and indistinguishable refusals", %{
    directory: original
  } do
    address = server(@tcp)
    {socket, headers} = request(address, "general")
    assert headers =~ " 200 "
    assert headers =~ "access-control-allow-origin: *"
    refute headers =~ "access-control-allow-credentials"
    refute headers =~ "set-cookie"
    assert %{"op" => "ready", "epoch" => epoch, "seq" => first} = frame(socket)
    assert frame(socket) == %{"op" => "pong", "epoch" => epoch, "seq" => first}
    LiveFeed.publish("general", :create)

    assert frame(socket) == event(epoch, first + 1, "create")
    :gen_tcp.close(socket)
    for _ <- 1..32, do: LiveFeed.publish("general", :delete)

    {resumed, _} = request(address, "general?epoch=#{epoch}&seq=#{first + 1}")

    for seq <- (first + 2)..(first + 33) do
      assert frame(resumed) == event(epoch, seq, "delete")
    end

    assert frame(resumed)["op"] == "ready"

    {stale, _} = request(address, "general?epoch=#{epoch}&seq=#{first}")
    assert frame(stale) == %{"op" => "reset", "epoch" => epoch, "seq" => first + 33}
    assert frame(stale)["op"] == "ready"
    {removed, _} = request(address, "nintendo")
    assert frame(removed)["op"] == "ready"
    hide(original, "general", "nintendo")
    LiveFeed.publish("general", :update)
    assert frame(resumed) == :end
    assert frame(stale) == :end
    assert frame(removed) == :end
    {headers, body} = refusal(address, "general")
    assert {^headers, ^body} = refusal(address, "nintendo")
    assert headers =~ " 404 "
    assert headers =~ "access-control-allow-origin: *"
    assert Jason.decode!(body) == %{"error" => "Not Found"}
    assert {_, bad_headers} = request(address, "arcade?epoch=a&seq=1&token=fake")
    assert bad_headers =~ " 400 "

    Retro.put_directory(original)
    {restored, _} = request(address, "general?epoch=#{epoch}&seq=#{first + 33}")
    assert frame(restored) == %{"op" => "ready", "epoch" => epoch, "seq" => first + 33}
  end

  test "catalog heartbeats coalesce latest-message changes in another public channel", %{
    directory: original
  } do
    path = temp("catalog")
    on_exit(fn -> File.rm(path) end)
    start_supervised!({LabStore, path: path, origin: "https://intercord.test"})
    address = server(@tcp)
    {socket, _} = request(address, "nintendo")
    {catalog, _} = request(address, "catalog")
    assert frame(catalog)["op"] == "ready"
    assert %{"op" => "ready", "epoch" => epoch, "seq" => seq} = frame(socket)
    assert {:ok, _} = LabStore.post("general", "catalog", "New in another public channel")
    assert {:ok, _} = LabStore.post("general", "coalesce", "Another update in the same interval")
    tick(LiveFeed)
    for reader <- [socket, catalog], do: assert(frame(reader)["op"] == "activity")
    [pid] = web_readers("nintendo")
    :erlang.suspend_process(pid)
    try do
      for nonce <- ["stale-1", "stale-2"] do
        assert {:ok, _} = LabStore.post("general", nonce, "Public when sampled")
        tick(LiveFeed)
        assert frame(catalog)["op"] == "activity"
      end
      hide(original, "general")
    after
      :erlang.resume_process(pid)
    end
    assert frame(socket) == %{"op" => "catalog", "epoch" => epoch, "seq" => seq}
    assert frame(socket)["op"] == "pong"
    tick(LiveFeed)
    assert frame(catalog)["op"] == "catalog"
    # Even a store write while hidden cannot change the public projection.
    assert {:ok, _} = LabStore.post("general", "hidden", "A private test fixture")
    tick(LiveFeed)
    assert frame(catalog)["op"] == "pong"
  end

  test "unavailable scopes take the same indexed path, including after a stream starts", %{directory: original} do
    address = server(@tcp)
    {hidden, _} = request(address, "general")
    {removed, _} = request(address, "nintendo")
    assert frame(hidden)["op"] == "ready"
    assert frame(removed)["op"] == "ready"
    pids = [hd(web_readers("general")), hd(web_readers("nintendo"))]
    hide(original, "general", "nintendo")
    functions = [{Retro, :public_index, 0}, {Retro, :authorize, 2}, {Roles, :allowed?, 2}]
    for function <- functions, do: :erlang.trace_pattern(function, true)
    on_exit(fn -> for function <- functions, do: :erlang.trace_pattern(function, false) end)
    probe = Task.async(fn ->
      receive do
        :check ->
          assert PublicLive.authorize("general") == PublicLive.authorize("nintendo")
          :erlang.trace_delivered(self())
      end
    end)
    for pid <- [probe.pid | pids], do: :erlang.trace(pid, true, [:call])

    send(probe.pid, :check)
    Task.await(probe)
    tick(LiveFeed)
    assert frame(hidden) == :end
    assert frame(removed) == :end
    for {pid, count} <- [{probe.pid, 2} | Enum.map(pids, &{&1, 1})] do
      :erlang.trace_delivered(pid)
      assert_receive {:trace_delivered, ^pid, _}
      for _ <- 1..count, do: assert_received({:trace, ^pid, :call, {Retro, :public_index, []}})
      refute_received {:trace, ^pid, :call, _}
    end
  end

  test "256 subscribers share each heartbeat over five simulated minutes" do
    {:ok, feed} = GenServer.start_link(LiveFeed, %{})
    readers = for _ <- 1..256 do
      {:ok, [_], ^feed, ref} = GenServer.call(feed, {:subscribe, :web_catalog, nil, :web})
      ref
    end
    function = {Retro, :public_index, 0}
    :erlang.trace_pattern(function, true)
    :erlang.trace(feed, true, [:call])
    on_exit(fn -> :erlang.trace_pattern(function, false) end)

    for _ <- 1..60 do
      for _ <- 1..2, do: GenServer.cast(feed, {:publish, "general", :create, true})
      tick(feed)
      for ref <- readers do
        assert_receive {:web_live, ^ref, {:beat, _, true}}
        LiveFeed.web_written(feed, :web_catalog, ref)
      end
    end
    :erlang.trace_delivered(feed)
    assert_receive {:trace_delivered, ^feed, _}
    # Two writes and one shared projection lookup per interval.
    for _ <- 1..180, do: assert_received({:trace, ^feed, :call, {Retro, :public_index, []}})
    refute_received {:trace, ^feed, :call, _}

    for ref <- readers, do: send(feed, {:DOWN, ref, :process, self(), :normal})
    tick(feed)
    refute Map.has_key?(:sys.get_state(feed), :web_tick)
    :erlang.trace_delivered(feed)
    assert_receive {:trace_delivered, ^feed, _}
    refute_received {:trace, ^feed, :call, _}
  end

  defp tick(feed) do
    %{web_tick: %{timer: timer}} = :sys.get_state(feed)
    :erlang.cancel_timer(timer)
    send(feed, {:timeout, timer, :web_tick})
  end

  test "a stalled connection cannot queue more than one replay window or stall another reader" do
    address = server(@tcp)
    before = web_readers("arcade")
    {slow, _} = request(address, "arcade")
    assert frame(slow)["op"] == "ready"
    [pid] = web_readers("arcade") -- before
    {fast, _} = request(address, "arcade")
    assert frame(fast)["op"] == "ready"

    # Suspend the live connection at the write boundary to make backpressure
    # deterministic across OS socket buffers and scheduling.
    :erlang.suspend_process(pid)

    try do
      for _ <- 1..40 do
        LiveFeed.publish("arcade", :create)
        assert frame(fast)["op"] == "event"
      end

      {:messages, messages} = Process.info(pid, :messages)
      assert Enum.count(messages, &match?({:web_live, _, _}, &1)) == 32
    after
      :erlang.resume_process(pid)
    end

    # One notice can already be in the blocked receive when the queue fills.
    ending = frame(slow)
    assert ending == :end or (ending["op"] == "event" and frame(slow) == :end)
    LiveFeed.publish("arcade", :delete)
    assert frame(fast)["kind"] == "delete"
  end

  test "a stalled feed releases disconnected and connected readers without another notice" do
    limits(2, 2)
    address = server(@tcp)
    {gone, _} = request(address, "general")
    {connected, _} = request(address, "nintendo")
    assert frame(gone)["op"] == "ready"
    assert frame(connected)["op"] == "ready"
    [gone_ref, connected_ref] =
      for channel <- ["general", "nintendo"], pid <- web_readers(channel), do: Process.monitor(pid)

    :sys.suspend(LiveFeed)
    try do
      :ok = :gen_tcp.close(gone)
      {_, headers} = request(address, "unknown")
      assert headers =~ " 429 "
      assert_receive {:DOWN, ^gone_ref, :process, _, _}, 12_000
      assert frame(connected) == :end
      assert_receive {:DOWN, ^connected_ref, :process, _, _}
      # Refusals still pass admission even while the feed is suspended.
      {_, headers} = request(address, "unknown")
      assert headers =~ " 404 "
    after
      :sys.resume(LiveFeed)
    end
  end

  test "the TCP limit is checked before cursor parsing and ignores spoofed addresses" do
    limits(2, 3)
    address = server(@tcp)

    for ip <- ["192.0.2.1", "192.0.2.2"] do
      {socket, _} = request(address, "general", ip)
      assert frame(socket)["op"] == "ready"
    end

    {_, headers} = request(address, "general?invalid", "192.0.2.3")
    assert headers =~ " 429 "
  end

  @tag skip: match?({:win32, _}, :os.type()) && "requires Unix sockets"
  test "the private Unix listener takes the verified nginx address and enforces a global limit" do
    limits(2, 3)
    path = temp("public-live.sock")
    on_exit(fn -> File.rm(path) end)
    address = server(ip: {:local, path}, port: 0)

    for ip <- ["192.0.2.1", "192.0.2.1", "192.0.2.2"] do
      {socket, headers} = request(address, "general", ip)
      assert headers =~ " 200 "
      assert frame(socket)["op"] == "ready"
    end

    {_, headers} = request(address, "unknown", "192.0.2.3")
    assert headers =~ " 429 "
  end

  test "places are counted for an IPv6 /64 and /48, and come back" do
    {:ok, slots} = GenServer.start_link(PublicLiveSlots, [])

    take = fn address ->
      parent = self()

      pid =
        spawn(fn ->
          send(parent, {:answer, self(), GenServer.call(slots, {:take, address})})
          Process.sleep(:infinity)
        end)

      assert_receive {:answer, ^pid, answer}
      {pid, answer}
    end

    full = {:error, :too_many_requests}
    # One person who takes another address of the same /64 for each stream.
    held = for i <- 1..10, do: take.({0x2001, 0xDB8, 1, 1, 0, 0, 0, i})
    assert Enum.all?(held, &match?({_, :ok}, &1))
    assert {_, ^full} = take.({0x2001, 0xDB8, 1, 1, 9, 9, 9, 9})

    # One customer who has a whole /48 gets four times as many.
    for net <- 2..4, i <- 1..10, do: assert({_, :ok} = take.({0x2001, 0xDB8, 1, net, 0, 0, 0, i}))
    assert {_, ^full} = take.({0x2001, 0xDB8, 1, 5, 0, 0, 0, 1})
    assert {_, :ok} = take.({0x2001, 0xDB8, 2, 1, 0, 0, 0, 1})

    # IPv4 addresses stay apart, also when a listener for IPv6 reports them.
    for i <- 1..50 do
      assert {_, :ok} = take.({0, 0, 0, 0, 0, 0xFFFF, 0xC000, i})
      assert {_, :ok} = take.({192, 0, 2, i})
    end

    {pid, :ok} = hd(held)
    :erlang.trace(slots, true, [:receive])
    Process.exit(pid, :kill)
    assert_receive {:trace, ^slots, :receive, {:DOWN, _, :process, ^pid, _}}
    assert {_, :ok} = take.({0x2001, 0xDB8, 1, 1, 9, 9, 9, 9})
    assert {_, ^full} = take.({0x2001, 0xDB8, 1, 1, 9, 9, 9, 9})
  end

  test "an abnormal stop redacts admission data from the crash report" do
    {:ok, pid} = GenServer.start(PublicLiveSlots, [])
    address = {192, 0, 2, 123}

    report =
      capture_log(fn ->
        :sys.log(pid, true)
        assert GenServer.call(pid, {:take, address}) == :ok
        GenServer.stop(pid, :fixture_failure)
      end)

    assert report =~ "terminating"
    refute report =~ inspect(address)
    refute report =~ "192.0.2.123"
  end

  defp limits(per_address, total) do
    cycle = fn a, t ->
      :sys.replace_state(PublicLiveSlots, fn {slots, _, _, key} -> {slots, a, t, key} end)
    end

    {_, old_address, old_total, _} = :sys.get_state(PublicLiveSlots)
    cycle.(per_address, total)
    on_exit(fn -> cycle.(old_address, old_total) end)
  end

  defp server(opts) do
    pid = start_supervised!({Bandit, [plug: Endpoint, startup_log: false] ++ opts})
    {:ok, address} = ThousandIsland.listener_info(pid)
    address
  end

  defp request(address, scope), do: request(address, scope, "192.0.2.1")

  defp request({:local, path}, scope, forwarded),
    do: request({{:local, path}, 0}, scope, forwarded)

  defp request({ip, port}, scope, forwarded) do
    {:ok, socket} = :gen_tcp.connect(ip, port, [:binary, active: false, packet: :line])

    :ok =
      :gen_tcp.send(socket, [
        "GET #{@path}#{scope} HTTP/1.1\r\nHost: intercord.test\r\nOrigin: https://discord.com\r\n",
        "Cookie: bait=fictional\r\nAuthorization: Bearer fictional\r\nConnection: close\r\n",
        "X-Intercord-Live-Address: #{forwarded}\r\n\r\n"
      ])

    {socket, headers(socket, "")}
  end

  defp refusal(address, scope) do
    {socket, headers} = request(address, scope)
    :ok = :inet.setopts(socket, packet: :raw)
    [_, length] = Regex.run(~r/content-length: (\d+)/, headers)
    {:ok, body} = :gen_tcp.recv(socket, String.to_integer(length), 2000)
    {String.replace(headers, ~r/^date: .*\r\n/m, ""), body}
  end

  defp headers(socket, acc) do
    case :gen_tcp.recv(socket, 0, 2000) do
      {:ok, "\r\n"} -> acc
      {:ok, line} -> headers(socket, acc <> line)
    end
  end

  defp frame(socket) do
    case :gen_tcp.recv(socket, 0, 7000) do
      {:ok, "0\r\n"} ->
        :end

      {:error, :closed} ->
        :end

      {:ok, _length} ->
        assert {:ok, line} = :gen_tcp.recv(socket, 0, 2000)
        assert {:ok, "\r\n"} = :gen_tcp.recv(socket, 0, 2000)
        Jason.decode!(line)
    end
  end

  defp hide(directory, channel, removed \\ nil) do
    channels =
      for c <- directory.channels, c.id != removed do
        if c.id == channel, do: %{c | publicPermissions: "0"}, else: c
      end

    Retro.put_directory(%{directory | channels: channels})
  end

  defp temp(name),
    do: Path.join(System.tmp_dir!(), "#{System.unique_integer([:positive])}-#{name}")

  defp event(epoch, seq, kind),
    do: %{"op" => "event", "epoch" => epoch, "seq" => seq, "kind" => kind}

  defp web_readers(channel) do
    for {_, {pid, {:web, _}}} <- :sys.get_state(LiveFeed)[channel][:listeners] || %{}, do: pid
  end
end
