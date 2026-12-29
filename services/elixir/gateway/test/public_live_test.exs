defmodule Intercord.Gateway.PublicLiveTest do
  use ExUnit.Case, async: false

  alias Intercord.Gateway.{Endpoint, LiveFeed, PublicLiveSlots}

  @path "/v1/public/live/"
  @tcp [ip: {127, 0, 0, 1}, port: 0]

  setup do
    original = Application.fetch_env!(:gateway, :retro_directory)
    on_exit(fn -> Application.put_env(:gateway, :retro_directory, original) end)
    {:ok, directory: original}
  end

  test "public heartbeat, message notice, bounded resume and refusal on lost rights", %{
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

    assert frame(socket) == %{
             "op" => "event",
             "epoch" => epoch,
             "seq" => first + 1,
             "kind" => "create"
           }

    :gen_tcp.close(socket)
    for _ <- 1..32, do: LiveFeed.publish("general", :delete)

    {resumed, _} = request(address, "general?epoch=#{epoch}&seq=#{first + 1}")

    for seq <- (first + 2)..(first + 33) do
      assert frame(resumed) == %{
               "op" => "event",
               "epoch" => epoch,
               "seq" => seq,
               "kind" => "delete"
             }
    end

    assert frame(resumed)["op"] == "ready"

    {stale, _} = request(address, "general?epoch=#{epoch}&seq=#{first}")
    assert frame(stale) == %{"op" => "reset", "epoch" => epoch, "seq" => first + 33}
    assert frame(stale)["op"] == "ready"
    hide(original, "general")
    LiveFeed.publish("general", :update)
    assert frame(resumed) == :end
    assert frame(stale) == :end
    assert {_denied, denied_headers} = request(address, "general")
    assert denied_headers =~ " 403 "
    assert denied_headers =~ "access-control-allow-origin: *"
    assert {_bad, bad_headers} = request(address, "nintendo?epoch=a&seq=1&token=fake")
    assert bad_headers =~ " 400 "

    Application.put_env(:gateway, :retro_directory, original)
    {restored, _} = request(address, "general?epoch=#{epoch}&seq=#{first + 33}")
    assert frame(restored) == %{"op" => "ready", "epoch" => epoch, "seq" => first + 33}
  end

  test "the catalog only signals a change to the public channel list", %{directory: original} do
    address = server(@tcp)
    {socket, _} = request(address, "nintendo")
    assert %{"op" => "ready", "epoch" => epoch, "seq" => seq} = frame(socket)
    hide(original, "general")
    assert frame(socket) == %{"op" => "catalog", "epoch" => epoch, "seq" => seq}
    {catalog, _} = request(address, "catalog")
    assert frame(catalog)["op"] == "ready"
    assert frame(catalog)["op"] == "pong"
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
    path = Path.join(System.tmp_dir!(), "public-live-#{System.unique_integer([:positive])}.sock")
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

  defp limits(per_address, total) do
    {_, old_address, old_total} = :sys.get_state(PublicLiveSlots)
    :sys.replace_state(PublicLiveSlots, fn {slots, _, _} -> {slots, per_address, total} end)

    on_exit(fn ->
      :sys.replace_state(PublicLiveSlots, fn {slots, _, _} -> {slots, old_address, old_total} end)
    end)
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
        "GET ",
        @path,
        scope,
        " HTTP/1.1\r\nHost: intercord.test\r\nOrigin: https://discord.com\r\n",
        "Cookie: bait=fictional\r\nAuthorization: Bearer fictional\r\n",
        "X-Intercord-Live-Address: ",
        forwarded,
        "\r\n\r\n"
      ])

    {socket, headers(socket, "")}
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

  defp hide(directory, channel) do
    channels =
      Enum.map(directory.channels, fn c ->
        if c.id == channel, do: %{c | publicPermissions: "0"}, else: c
      end)

    Application.put_env(:gateway, :retro_directory, %{directory | channels: channels})
  end

  defp web_readers(channel) do
    for {_, {pid, {:web, _}}} <- :sys.get_state(LiveFeed)[channel][:listeners] || %{}, do: pid
  end
end
