defmodule Intercord.Gateway.ThumbnailsTest do
  use ExUnit.Case

  alias Intercord.Gateway.{Thumbnails, ThumbnailSides}
  import ExUnit.CaptureLog

  @ready ~s({"version":1,"status":"ready"})
  @image "an image"
  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 300::32, 200::32, 8, 6, 0, 0, 0>>
  @jpeg <<0xFF, 0xD8, 0xFF, 0xE0, 4::16, 0, 0, 0xFF, 0xDB, 3::16, 0, 0xFF, 0xC0, 11::16, 8,
          200::16, 300::16, 1, 1, 0x11, 0>>

  # A stand-in for the service. `script` gets each connection with its number.
  defp service(script, options \\ []) do
    listen = [:binary, packet: 4, active: false, ip: {127, 0, 0, 1}, backlog: 20]
    {:ok, listener} = :gen_tcp.listen(0, listen)
    {:ok, port} = :inet.port(listener)
    test = self()
    start_supervised!({Task, fn -> serve(listener, script, test, 1) end})
    start_supervised!({Thumbnails, [address: {127, 0, 0, 1}, port: port] ++ options})
  end

  defp serve(listener, script, test, number) do
    # The listener ends with the test.
    with {:ok, socket} <- :gen_tcp.accept(listener) do
      send(test, {:connected, number})
      script.(socket, number)
      :gen_tcp.close(socket)
      serve(listener, script, test, number + 1)
    end
  end

  # The caller may go away at any point.
  defp answer(socket, frames) do
    with :ok <- :gen_tcp.send(socket, @ready),
         {:ok, ~s({"version":1})} <- :gen_tcp.recv(socket, 0, 5_000),
         {:ok, image} <- :gen_tcp.recv(socket, 0, 5_000) do
      for frame <- frames, do: :gen_tcp.send(socket, frame)
      # Until the caller has read everything. A close could throw it away.
      :gen_tcp.recv(socket, 0, 1_000)
      image
    end
  end

  defp ok(bytes, changes \\ %{}) do
    %{
      version: 1,
      status: "ok",
      original: %{type: "image/webp", width: 3000, height: 2000},
      thumbnail: %{type: "image/png", width: 300, height: 200},
      length: byte_size(bytes)
    }
    |> Map.merge(changes)
    |> Jason.encode!()
  end

  test "returns a checked thumbnail" do
    test = self()
    service(fn socket, _ -> send(test, {:image, answer(socket, [ok(@png), @png])}) end)

    assert Thumbnails.make(@image, "m") ==
             {:ok,
              %{
                type: "image/png",
                width: 300,
                height: 200,
                bytes: @png,
                original: %{type: "image/webp", width: 3000, height: 2000}
              }}

    assert_receive {:image, @image}, 2_000
    assert Thumbnails.measure(@jpeg) == {"image/jpeg", 300, 200}
  end

  # A service that knows `side` and `still`, or one from before them.
  defp sized(newer) do
    test = self()

    service(fn socket, _ ->
      :gen_tcp.send(socket, @ready)
      {:ok, header} = :gen_tcp.recv(socket, 0, 5_000)
      send(test, {:header, header})

      if newer or header == ~s({"version":1}) do
        {:ok, _} = :gen_tcp.recv(socket, 0, 5_000)
        for frame <- [ok(@png), @png], do: :gen_tcp.send(socket, frame)
      else
        :gen_tcp.send(socket, ~s({"version":1,"status":"refused","reason":"invalid_request"}))
      end

      :gen_tcp.recv(socket, 0, 1_000)
    end)
  end

  test "asks for a smaller still picture, and takes no larger one" do
    sized(true)
    assert {:ok, %{width: 300}} = Thumbnails.make(@image, "m", %{side: 300})
    assert_receive {:header, ~s({"version":1,"side":300,"still":true})}
    assert Thumbnails.make(@image, "m", %{side: 299}) == {:error, :no_result}
    assert {:ok, _} = Thumbnails.make(@image, "m")
    assert_receive {:header, ~s({"version":1})}
  end

  test "a service from before smaller pictures is found out" do
    on_exit(fn -> Thumbnails.put_sides(false) end)
    Thumbnails.put_sides(true)
    sized(false)
    probe = start_supervised!({ThumbnailSides, "/media"})
    assert_receive {:header, ~s({"version":1,"side":1,"still":true})}
    :sys.get_state(probe)
    refute Thumbnails.sides?()
    assert {:ok, _} = Thumbnails.make(@image, "m")
  end

  test "a service that makes smaller pictures is found, also if it starts later" do
    on_exit(fn -> Thumbnails.put_sides(false) end)
    pixel = <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 1::32, 1::32, 8, 0, 0, 0, 0>>
    size = %{type: "image/png", width: 1, height: 1}

    service(fn socket, number ->
      if number > 1 do
        :gen_tcp.send(socket, @ready)
        for _ <- 1..2, do: {:ok, _} = :gen_tcp.recv(socket, 0, 5_000)
        for frame <- [ok(pixel, %{thumbnail: size}), pixel], do: :gen_tcp.send(socket, frame)
        :gen_tcp.recv(socket, 0, 1_000)
      end
    end, accept_ms: 50)

    capture_log(fn ->
      probe = start_supervised!({ThumbnailSides, "/media"})
      :sys.get_state(probe)
      refute Thumbnails.sides?()
      send(probe, :ask)
      :sys.get_state(probe)
      assert Thumbnails.sides?()
      stop_supervised!(ThumbnailSides)
    end)

    assert GenServer.start(ThumbnailSides, nil) == :ignore
    refute Thumbnails.sides?()
  end

  test "sends eight MiB, and refuses more or nothing without asking" do
    test = self()
    service(fn socket, _ -> send(test, {:size, byte_size(answer(socket, [ok(@png), @png]))}) end)
    most = 8 * 1024 * 1024
    assert {:ok, _} = Thumbnails.make(:binary.copy("x", most), "m")
    assert_receive {:size, ^most}, 2_000
    assert_received {:connected, 1}

    for bytes <- ["", :binary.copy("x", most + 1)],
        do: assert(Thumbnails.make(bytes, "m") == {:error, {:refused, :invalid_size}})

    refute_received {:connected, _}
  end

  test "names why the service refused an image" do
    reasons = ~w(unsupported_type too_many_pixels cannot_decode animated)

    service(fn socket, number ->
      reason = Enum.at(reasons, number - 1)
      answer(socket, [~s({"version":1,"status":"refused","reason":"#{reason}"})])
    end)

    for reason <- reasons do
      expected = String.to_existing_atom(reason)
      assert Thumbnails.make(@image, "m") == {:error, {:refused, expected}}
    end
  end

  test "believes nothing that does not fit" do
    big = :binary.copy("x", 1_100_001)
    thumbnail = %{type: "image/png", width: 300, height: 200}
    original = %{type: "image/webp", width: 3000, height: 2000}
    long = :binary.copy(" ", 512)

    lies = [
      ["not json"],
      ["[]"],
      [~s({"version":2,"status":"refused","reason":"cannot_decode"})],
      [~s({"version":1,"status":"refused","reason":"other"})],
      [~s({"version":1,"status":"refused","reason":"cannot_decode","more":1})],
      [~s({"version":1,"status":"done"})],
      [ok(@png) <> long, @png],
      [ok(@png, %{more: 1}), @png],
      # The second frame is missing, short, long or too large.
      [ok(@png)],
      [ok(@png), binary_part(@png, 0, 20)],
      [ok(@png), @png <> "x"],
      [ok(big), big],
      [ok(@png, %{length: 0}), ""],
      [ok(@png, %{length: "33"}), @png],
      # The bytes say something else than the description.
      [ok(@jpeg), @jpeg],
      [ok("GIF89a"), "GIF89a"],
      [ok(@png, %{thumbnail: %{thumbnail | width: 299}}), @png],
      [ok(@png, %{thumbnail: %{thumbnail | type: "image/svg+xml"}}), @png],
      [ok(@png, %{thumbnail: Map.put(thumbnail, :url, "https://example.com")}), @png],
      [ok(@png, %{thumbnail: nil}), @png]
    ]

    huge = <<binary_part(@png, 0, 16)::binary, 513::32, 200::32, 8, 6, 0, 0, 0>>
    lies = lies ++ [[ok(huge, %{thumbnail: %{thumbnail | width: 513}}), huge]]

    lies =
      lies ++
        for change <- [
              %{type: "image/gif"},
              %{width: 0},
              %{width: 16_385, height: 1},
              %{width: 8_000, height: 5_001},
              %{height: 2.5},
              %{name: "x"}
            ],
            do: [ok(@png, %{original: Map.merge(original, change)}), @png]

    service(fn socket, number -> answer(socket, Enum.at(lies, number - 1)) end, result_ms: 1_500)

    for {lie, number} <- Enum.with_index(lies, 1) do
      result = Thumbnails.make(@image, "m")
      assert result == {:error, :no_result}, "#{number}: #{inspect(result)} #{inspect(lie, limit: 5)}"
    end

    for number <- 1..length(lies), do: assert_received({:connected, ^number})
  end

  test "tries again until the service is ready" do
    service(
      fn
        # Closed at once, as systemd does while another request is served.
        _, number when number <= 3 -> :ok
        # Accepted, but silent.
        _, 4 -> Process.sleep(150)
        socket, 5 -> answer(socket, [ok(@png), @png])
      end,
      ready_ms: 100,
      retry_ms: 5
    )

    assert {:ok, _} = Thumbnails.make(@image, "m")
    for number <- 1..5, do: assert_received({:connected, ^number})
  end

  test "an end after `ready` is not a reason to try again" do
    service(
      fn
        socket, 1 -> :gen_tcp.send(socket, @ready)
        socket, 2 -> answer(socket, [])
      end,
      result_ms: 300,
      retry_ms: 5
    )

    for _ <- 1..2, do: assert(Thumbnails.make(@image, "m") == {:error, :no_result})
    assert_received {:connected, 1}
    assert_received {:connected, 2}
    refute_received {:connected, 3}
  end

  test "gives up on a service that never accepts, and says so once" do
    service(fn _, _ -> :ok end, accept_ms: 100, retry_ms: 5)

    log =
      capture_log(fn ->
        for _ <- 1..2, do: assert(Thumbnails.make(@image, "m") == {:error, :unavailable})
        :sys.get_state(Thumbnails)
      end)

    assert length(String.split(log, "does not answer")) == 2
  end

  test "a caller can give less time, and hears which part ran out" do
    limits = %{turn_ms: 100, accept_ms: 200, result_ms: 300}

    took = fn result ->
      started = System.monotonic_time(:millisecond)
      assert Thumbnails.make(@image, "short", limits) == {:error, result}
      assert System.monotonic_time(:millisecond) - started < 1_500
    end

    # Accepted, but never ready. Then ready, but without an answer.
    service(fn
      socket, 1 -> :gen_tcp.recv(socket, 0, 2_000)
      socket, _ -> answer(socket, [])
    end)

    capture_log(fn ->
      took.(:unavailable)
      took.(:no_result)
      :sys.get_state(Thumbnails)
    end)

    first = Task.async(fn -> Thumbnails.make(@image, "first") end)
    assert_receive {:connected, 3}, 2_000
    took.(:busy)
    Task.shutdown(first)
  end

  test "another protocol is not a service" do
    service(fn socket, _ -> :gen_tcp.send(socket, ~s({"version":2,"status":"ready"})) end)
    capture_log(fn -> assert Thumbnails.make(@image, "m") == {:error, :unavailable} end)
    assert_received {:connected, 1}
    refute_received {:connected, 2}
  end

  test "without a service the answer comes at once" do
    assert Thumbnails.make(@image, "m") == {:error, :unavailable}
    start_supervised!({Thumbnails, address: nil, port: 0})
    assert Thumbnails.make(@image, "m") == {:error, :unavailable}
    stop_supervised!(Thumbnails)

    # Nothing listens there.
    {:ok, listener} = :gen_tcp.listen(0, ip: {127, 0, 0, 1})
    {:ok, port} = :inet.port(listener)
    :gen_tcp.close(listener)
    start_supervised!({Thumbnails, address: {127, 0, 0, 1}, port: port, ready_ms: 500})
    capture_log(fn -> assert Thumbnails.make(@image, "m") == {:error, :unavailable} end)
  end

  # Holds the only place until the test sends `:go`.
  defp held(options \\ []) do
    test = self()

    service(
      fn socket, _ ->
        send(test, {:holding, self()})
        receive do: (:go -> answer(socket, [ok(@png), @png]))
      end,
      options
    )
  end

  defp go do
    assert_receive {:holding, service}, 2_000
    send(service, :go)
  end

  defp in_queue(count) do
    if length(:sys.get_state(Thumbnails).waiting) != count do
      Process.sleep(5)
      in_queue(count)
    end
  end

  test "each caller has one place, and they take turns" do
    held()
    test = self()

    one = fn name ->
      Task.async(fn ->
        result = Thumbnails.make(@image, name)
        send(test, {:served, name})
        result
      end)
    end

    first = one.("flood")
    assert_receive {:connected, 1}, 2_000
    # The one who is being served cannot also wait.
    assert Thumbnails.make(@image, "flood") == {:error, :busy}

    others =
      for {name, count} <- Enum.with_index(~w(a b c d e f g h), 1) do
        task = one.(name)
        in_queue(count)
        assert Thumbnails.make(@image, name) == {:error, :busy}
        task
      end

    assert Thumbnails.make(@image, "one too many") == {:error, :busy}

    go()
    assert {:ok, _} = Task.await(first)
    # Back in line, behind everyone who came before.
    again = one.("flood")
    in_queue(8)
    for _ <- 1..9, do: go()
    for task <- others ++ [again], do: assert({:ok, _} = Task.await(task))

    order = for _ <- 1..10, do: (receive do: ({:served, name} -> name))
    assert order == ~w(flood a b c d e f g h flood)
  end

  test "the picture of the community goes first and links go last" do
    held()
    test = self()

    # Each stands in line before the next one asks.
    line = fn callers, before ->
      for {{name, limits}, count} <- Enum.with_index(callers, before) do
        task =
          Task.async(fn ->
            assert {:ok, _} = Thumbnails.make(@image, name, limits)
            send(test, {:served, name})
          end)

        if count == 0, do: assert_receive({:connected, 1}, 2_000), else: in_queue(count)
        task
      end
    end

    [low, normal, high] = [%{priority: :low}, %{}, %{priority: :high}]
    links = line.([{"running", low}] ++ for(n <- 1..4, do: {"link #{n}", low}), 0)
    assert Thumbnails.make(@image, "link 5", low) == {:error, :busy}

    # Links leave places for the others, and those leave some for the picture.
    others = line.(for(n <- 1..4, do: {"file #{n}", normal}), 5)
    assert Thumbnails.make(@image, "file 5", normal) == {:error, :busy}
    assert Thumbnails.make(@image, "link 5", low) == {:error, :busy}
    pictures = line.(for(n <- 1..2, do: {"picture #{n}", high}), 9)
    assert Thumbnails.make(@image, "picture 3", high) == {:error, :busy}

    for _ <- 1..11, do: go()
    Task.await_many(links ++ others ++ pictures)
    order = for _ <- 1..11, do: (receive do: ({:served, name} -> name))

    assert order ==
             ["running", "picture 1", "picture 2"] ++
               for(n <- 1..4, do: "file #{n}") ++ for(n <- 1..4, do: "link #{n}")
  end

  test "a caller who goes away or waits too long gives up the place" do
    # Long enough to see both in the queue on a busy machine.
    held(turn_ms: 1_000)
    parent = self()

    spawn_caller = fn name ->
      spawn(fn -> send(parent, {:result, name, Thumbnails.make(@image, name)}) end)
    end

    first = spawn_caller.("first")
    assert_receive {:holding, service}, 2_000
    gone = spawn_caller.("gone")
    in_queue(1)
    spawn_caller.("late")
    in_queue(2)
    Process.exit(gone, :kill)
    in_queue(1)
    assert_receive {:result, "late", {:error, :busy}}, 2_000
    assert :sys.get_state(Thumbnails).waiting == []

    # The one at the front ends in the middle of the request.
    Process.exit(first, :kill)
    next = Task.async(fn -> Thumbnails.make(@image, "next") end)
    send(service, :go)
    go()
    assert {:ok, _} = Task.await(next)
    refute_received {:result, _, {:ok, _}}
  end

  test "a turn that fails gives up the place, although its process lives on" do
    service(fn socket, _ -> answer(socket, [ok(@png), @png]) end)
    limits = %{turn_ms: 500}

    assert_raise RuntimeError, fn -> Thumbnails.make(@image, "m", limits, fn _ -> raise "x" end) end
    assert Thumbnails.make(@image, "m", limits, fn _ -> exit(:x) end) == {:error, :unavailable}
    assert catch_throw(Thumbnails.make(@image, "m", limits, fn _ -> throw(:x) end)) == :x
    assert {:ok, _} = Thumbnails.make(@image, "m", limits)
  end
end
