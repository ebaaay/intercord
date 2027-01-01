defmodule Intercord.Gateway.LinkPreviewsTest do
  use ExUnit.Case

  alias Intercord.Gateway.{LinkPreviews, Thumbnails}
  import ExUnit.CaptureLog

  @moduletag skip: match?({:win32, _}, :os.type()) && "Windows has no Unix sockets here"

  @link "https://news.example/article"
  @text %{title: "Title", description: nil, siteName: "News", image: nil}
  @plain %{title: "Title", description: nil, site_name: "News", image: nil}
  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 300::32, 200::32, 8, 6, 0, 0, 0>>
  @thumbnail %{
    type: "image/png",
    width: 300,
    height: 200,
    bytes: @png,
    original: %{type: "image/webp", width: 3000, height: 2000}
  }

  setup do
    path = Path.join(System.tmp_dir!(), "unfurl-#{System.unique_integer([:positive])}.sock")
    on_exit(fn -> File.rm(path) end)
    {:ok, path: path}
  end

  # A stand-in for the service on a Unix socket. `script` gets each connection
  # and its link in a process of its own.
  defp service(path, script, options \\ []) do
    listen(path, script)
    # Most tests ask for more links than one member may.
    defaults = [address: {:local, path}, port: 0, links: 1_000]
    start_supervised!({LinkPreviews, defaults ++ options})
  end

  defp listen(path, script) do
    listen = [:binary, packet: 4, active: false, ip: {:local, path}, backlog: 20]
    {:ok, listener} = :gen_tcp.listen(0, listen)
    test = self()
    start_supervised!({Task, fn -> serve(listener, script, test) end})
  end

  defp serve(listener, script, test) do
    # The listener ends with the test.
    with {:ok, socket} <- :gen_tcp.accept(listener) do
      spawn_link(fn ->
        {:ok, frame} = :gen_tcp.recv(socket, 0, 5_000)
        %{"version" => 1, "url" => url} = request = Jason.decode!(frame)
        2 = map_size(request)
        send(test, {:asked, url})
        script.(socket, url)
        :gen_tcp.close(socket)
      end)

      serve(listener, script, test)
    end
  end

  defp say(socket, frames) do
    for frame <- frames do
      case frame do
        {:raw, bytes} ->
          :inet.setopts(socket, packet: :raw)
          :gen_tcp.send(socket, bytes)

        bytes ->
          :gen_tcp.send(socket, bytes)
      end
    end
  end

  defp ok(changes \\ %{}),
    do: Jason.encode!(%{version: 1, status: "ok", untrusted: Map.merge(@text, changes)})

  defp picture(bytes), do: ok(%{image: %{type: "image/png", length: byte_size(bytes)}})
  defp refused(reason), do: ~s({"version":1,"status":"refused","reason":"#{reason}"})

  # A stand-in for the thumbnail service. It sends `frames` for every image but
  # "held", which gets no answer.
  defp media(frames) do
    listen = [:binary, packet: 4, active: false, ip: {127, 0, 0, 1}, backlog: 20]
    {:ok, listener} = :gen_tcp.listen(0, listen)
    {:ok, port} = :inet.port(listener)
    test = self()
    start_supervised!({Task, fn -> thumbnails(listener, frames, test) end}, id: :media)
    start_supervised!({Thumbnails, address: {127, 0, 0, 1}, port: port})
  end

  defp thumbnails(listener, frames, test) do
    with {:ok, socket} <- :gen_tcp.accept(listener) do
      :gen_tcp.send(socket, ~s({"version":1,"status":"ready"}))
      {:ok, _} = :gen_tcp.recv(socket, 0, 5_000)
      {:ok, image} = :gen_tcp.recv(socket, 0, 5_000)
      send(test, {:image, image})
      if image != "held", do: say(socket, frames)
      :gen_tcp.recv(socket, 0, 3_000)
      :gen_tcp.close(socket)
      thumbnails(listener, frames, test)
    end
  end

  defp small do
    Jason.encode!(%{
      version: 1,
      status: "ok",
      original: @thumbnail.original,
      thumbnail: Map.take(@thumbnail, [:type, :width, :height]),
      length: byte_size(@png)
    })
  end

  # Holds every request until the test lets it `go`.
  defp held(path, options \\ []) do
    test = self()

    script = fn socket, url ->
      send(test, {:holding, url, self()})
      receive do: (:go -> say(socket, [ok(%{title: url})]))
    end

    service(path, script, options)
  end

  defp go(url) do
    assert_receive {:holding, ^url, service}, 2_000
    send(service, :go)
  end

  defp ask(url, caller), do: Task.async(fn -> LinkPreviews.fetch(url, caller) end)

  # Until the callers of these links have their places.
  defp places(expected), do: wait_for(fn -> jobs() == expected end)

  defp jobs do
    for job <- :sys.get_state(LinkPreviews).jobs, do: {job.url, Enum.map(job.places, & &1.caller)}
  end

  defp wait_for(check) do
    unless check.() do
      Process.sleep(5)
      wait_for(check)
    end
  end

  test "returns the text of a page, and asks once for the same link", %{path: path} do
    service(path, fn socket, _ -> say(socket, [ok()]) end)
    for n <- 1..100, do: assert(LinkPreviews.fetch(@link, n) == {:ok, @plain})
    assert_received {:asked, @link}
    refute_received {:asked, _}
    other = @link <> "?page=2"
    assert LinkPreviews.fetch(other, 1) == {:ok, @plain}
    assert_received {:asked, ^other}
  end

  test "an image comes back as a thumbnail only", %{path: path} do
    media([small(), @png])
    # The largest that the service sends.
    image = :binary.copy("x", 2 * 1024 * 1024)
    service(path, fn socket, _ -> say(socket, [picture(image), image]) end)
    preview = {:ok, %{@plain | image: @thumbnail}}
    assert LinkPreviews.fetch(@link, 1) == preview
    assert_received {:image, ^image}
    assert LinkPreviews.fetch(@link, 2) == preview
    refute_received {:image, _}
  end

  test "without a thumbnail there is only text", %{path: path} do
    nothing = %{title: nil, siteName: nil}

    service(
      path,
      fn socket, url ->
        image = %{type: "image/png", length: 5}
        fields = if url =~ "bare", do: Map.put(nothing, :image, image), else: %{image: image}
        say(socket, [ok(fields), "bytes"])
      end,
      failed_ms: 1
    )

    bare = @link <> "/bare"

    # Not configured. The next question may get one, so nothing is final.
    assert LinkPreviews.fetch(@link, 1) == {:ok, @plain}
    assert LinkPreviews.fetch(bare, 1) == {:error, :busy}
    Process.sleep(10)

    # Refused, which is final.
    media([refused("cannot_decode")])
    for _ <- 1..2, do: assert(LinkPreviews.fetch(@link, 1) == {:ok, @plain})
    assert_received {:image, "bytes"}
    refute_received {:image, _}

    # Nothing is left to show.
    assert LinkPreviews.fetch(bare, 1) == {:error, :refused}
  end

  test "a link does not take the member's own place for a thumbnail", %{path: path} do
    media([small(), @png])
    service(path, fn socket, _ -> say(socket, [picture("bytes"), "bytes"]) end)
    own = spawn(fn -> Thumbnails.make("held", 1) end)
    assert_receive {:image, "held"}, 2_000
    link = ask(@link, 1)
    wait_for(fn -> length(:sys.get_state(Thumbnails).waiting) == 1 end)
    Process.exit(own, :kill)
    assert Task.await(link) == {:ok, %{@plain | image: @thumbnail}}
  end

  test "a link waits behind pictures that came later", %{path: path} do
    media([small(), @png])
    service(path, fn socket, _ -> say(socket, [picture("link"), "link"]) end)
    first = spawn(fn -> Thumbnails.make("held", "first") end)
    assert_receive {:image, "held"}, 2_000
    waiting = fn count -> wait_for(fn -> length(:sys.get_state(Thumbnails).waiting) == count end) end
    link = ask(@link, 1)
    waiting.(1)
    picture = Task.async(fn -> Thumbnails.make("picture", 2) end)
    waiting.(2)
    Process.exit(first, :kill)
    assert Task.await_many([picture, link]) == [{:ok, @thumbnail}, {:ok, %{@plain | image: @thumbnail}}]
    order = for _ <- 1..2, do: (receive do: ({:image, image} -> image))
    assert order == ["picture", "link"]
  end

  test "a slow thumbnail does not cost the text or more time", %{path: path} do
    media([])
    service(path, fn socket, _ -> say(socket, [picture("bytes"), "bytes"]) end, work_ms: 400)
    started = System.monotonic_time(:millisecond)
    assert LinkPreviews.fetch(@link, 1) == {:ok, @plain}
    assert System.monotonic_time(:millisecond) - started < 2_000
  end

  test "asks only for links that the service takes", %{path: path} do
    service(path, fn socket, _ -> say(socket, [ok()]) end)

    for url <- [
          nil,
          "",
          "news.example",
          "http://news.example/",
          "ftp://news.example/",
          "https:///news.example/",
          " https://news.example/",
          "https://news.example/\n",
          "https://news.example/a b",
          "https://exa\tmple.com/",
          "https://news.example/\u0085",
          "https://news.example/\xFF",
          "https://news.example:8443/",
          "https://news.example:80/",
          "https://news.example:4433/",
          "https://user@news.example/",
          "https://user:password@news.example/",
          "https://:password@news.example/",
          "https://news.example:443@other.example/",
          "https://localhost/",
          "https://app.localhost/",
          "https://app.LOCALHOST/",
          "https://gateway/",
          "https://news.example./",
          "https://127.0.0.1/",
          "https://93.184.215.14:443/",
          "https://2130706433/",
          "https://0x7f.1/",
          "https://127.0.0.0x1/",
          "https://127.0.0.0X/",
          "https://[::1]/",
          "https://[::ffff:127.0.0.1]/",
          "https://news.example/" <> String.duplicate("a", 2028),
          # Short enough, but not once it is written as JSON.
          "https://news.example/" <> String.duplicate("\"", 2027)
        ] do
      assert LinkPreviews.fetch(url, 1) == {:error, :refused}
    end

    refute_received {:asked, _}

    for url <- [
          "https://news.example",
          "HTTPS://News.Example:443/a?b=https://user@other.example:1/#part",
          "https://news.example?q",
          "https://news.example#part",
          "https://1.news.example/127.0.0.1",
          "https://bücher.example/é",
          "https://news.example/" <> String.duplicate("a", 2027)
        ] do
      assert LinkPreviews.fetch(url, 1) == {:ok, @plain}
      assert_received {:asked, ^url}
    end
  end

  test "a refusal is final, whatever its reason", %{path: path} do
    service(path, fn socket, url -> say(socket, [refused(Path.basename(url))]) end)

    for reason <-
          ~w(invalid_request url_refused dns_failed address_refused connect_failed tls_failed) ++
            ~w(too_many_redirects http_status response_refused timeout nothing_found) do
      url = "https://news.example/" <> reason
      for _ <- 1..2, do: assert(LinkPreviews.fetch(url, 1) == {:error, :refused})
      assert_received {:asked, ^url}
      refute_received {:asked, _}
    end
  end

  test "believes nothing that does not fit", %{path: path} do
    big = :binary.copy("x", 2 * 1024 * 1024 + 1)
    image = %{type: "image/png", length: 5}

    lies = [
      [],
      ["not json"],
      ["[]"],
      [refused("other")],
      [~s({"version":2,"status":"refused","reason":"timeout"})],
      [~s({"version":1,"status":"refused","reason":"timeout","more":1})],
      [~s({"version":1,"status":"done","reason":"timeout"})],
      [~s({"version":1,"status":"ok","untrusted":null})],
      [ok(%{url: "https://news.example/i.png"})],
      [ok(%{title: 5})],
      [ok(%{description: ["x"]})],
      [ok(%{siteName: %{}})],
      # Too long, cut short, or both frames in one.
      [ok() <> :binary.copy(" ", 4096)],
      [{:raw, <<0, 0>>}],
      [{:raw, <<100::32, "{">>}],
      [{:raw, <<0xFFFFFFFF::32, "{">>}],
      # The image is missing, short, long, too large or something else.
      [ok(%{image: image})],
      [ok(%{image: image}), "byte"],
      [ok(%{image: image}), "bytes!"],
      [ok(%{image: image}), {:raw, <<5::32, "byt">>}],
      [picture(big), big],
      [ok(%{image: %{image | length: 0}}), ""],
      [ok(%{image: %{image | length: "5"}}), "bytes"],
      [ok(%{image: %{image | type: "image/svg+xml"}}), "bytes"],
      [ok(%{image: Map.put(image, :url, "https://news.example")}), "bytes"],
      [ok(%{image: "https://news.example/i.png"}), "bytes"]
    ]

    service(path, fn socket, url ->
      say(socket, Enum.at(lies, String.to_integer(Path.basename(url))))
    end)

    log =
      capture_log(fn ->
        for {lie, n} <- Enum.with_index(lies) do
          result = LinkPreviews.fetch("https://news.example/#{n}", 1)
          assert {n, lie, result} == {n, lie, {:error, :unavailable}}
        end

        :sys.get_state(LinkPreviews)
      end)

    # Said once, and without the link.
    assert length(String.split(log, "does not answer")) == 2
    refute log =~ "news.example"
  end

  test "leaves out text that breaks the rules for text from others", %{path: path} do
    # The most that the service sends, in characters of four bytes.
    most = &String.duplicate("😀", &1)
    full = %{title: most.(256), description: most.(512), siteName: most.(100)}

    answers = %{
      "full" => full,
      "long" => %{title: "Title", description: most.(513), siteName: most.(101)},
      "hidden" => %{title: "a\u202Eb", description: "a\nb", siteName: "Fine"},
      "blank" => %{title: "\u200B", description: "", siteName: " Fine "},
      "nothing" => %{title: "\u2066", siteName: nil}
    }

    service(path, fn socket, url -> say(socket, [ok(answers[Path.basename(url)])]) end)
    get = &LinkPreviews.fetch("https://news.example/" <> &1, 1)

    assert get.("full") ==
             {:ok,
              %{title: full.title, description: full.description, site_name: full.siteName, image: nil}}

    assert get.("long") == {:ok, %{@plain | site_name: nil}}
    only_name = {:ok, %{@plain | title: nil, site_name: "Fine"}}
    assert get.("hidden") == only_name
    assert get.("blank") == only_name
    assert get.("nothing") == {:error, :refused}
  end

  test "gives up on a slow service, and does not ask for that link again at once", %{path: path} do
    # It stops before its answer, or between the answer and the image.
    script = fn socket, url ->
      if url =~ "image", do: say(socket, [picture("bytes")])
      Process.sleep(3_000)
    end

    service(path, script, work_ms: 200)

    for url <- [@link, @link <> "/image"] do
      started = System.monotonic_time(:millisecond)

      capture_log(fn ->
        for _ <- 1..2, do: assert(LinkPreviews.fetch(url, 1) == {:error, :unavailable})
      end)

      assert System.monotonic_time(:millisecond) - started < 1_500
      assert_received {:asked, ^url}
      refute_received {:asked, _}
    end
  end

  test "without a service the answer comes at once, and nothing is kept", %{path: path} do
    assert LinkPreviews.fetch(@link, 1) == {:error, :unavailable}

    # Off, although something listens.
    listen(path, fn socket, _ -> say(socket, [ok()]) end)
    start_supervised!({LinkPreviews, address: nil, port: 0})
    assert LinkPreviews.fetch(@link, 1) == {:error, :unavailable}
    stop_supervised!(LinkPreviews)
    refute_received {:asked, _}

    # Not running at first.
    moved = path <> ".off"
    on_exit(fn -> File.rm(moved) end)
    File.rename!(path, moved)
    start_supervised!({LinkPreviews, address: {:local, path}, port: 0})

    log =
      capture_log(fn ->
        assert LinkPreviews.fetch(@link, 1) == {:error, :unavailable}
        File.rename!(moved, path)
        assert LinkPreviews.fetch(@link, 1) == {:ok, @plain}
      end)

    assert log =~ "The link preview service does not answer"
    refute log =~ "news.example"
  end

  test "keeps answers for a while, and failures for less", %{path: path} do
    script = fn socket, url -> say(socket, [if(url =~ "bad", do: refused("timeout"), else: ok())]) end
    service(path, script, kept_ms: 600, failed_ms: 100)
    bad = "https://news.example/bad"
    both = fn -> {LinkPreviews.fetch(@link, 1), LinkPreviews.fetch(bad, 1)} end
    results = {{:ok, @plain}, {:error, :refused}}

    assert both.() == results
    assert_received {:asked, @link}
    assert_received {:asked, ^bad}
    Process.sleep(150)
    assert both.() == results
    assert_received {:asked, ^bad}
    refute_received {:asked, @link}
    Process.sleep(600)
    assert both.() == results
    assert_received {:asked, @link}
  end

  test "keeps a limited number of answers and bytes", %{path: path} do
    media([small(), @png])

    script = fn socket, url ->
      if url =~ "image", do: say(socket, [picture("bytes"), "bytes"]), else: say(socket, [ok()])
    end

    service(path, script, kept: 3, kept_bytes: 2 * byte_size(@png))
    kept = fn -> :sys.get_state(LinkPreviews).kept |> Map.keys() |> Enum.sort() end

    get = fn name ->
      assert {:ok, _} = LinkPreviews.fetch("https://news.example/" <> name, 1)
      # So that no two of them end in the same millisecond.
      Process.sleep(2)
    end

    Enum.each(~w(1 2 3 4), get)
    assert kept.() == for(n <- 2..4, do: "https://news.example/#{n}")
    Enum.each(~w(image1 image2 image3), get)
    assert kept.() == for(n <- 2..3, do: "https://news.example/image#{n}")
  end

  test "callers who ask for one link at the same time share the request", %{path: path} do
    held(path)
    first = ask(@link, "a")
    assert_receive {:asked, @link}, 2_000
    second = ask(@link, "b")
    places([{@link, ["a", "b"]}])
    go(@link)
    result = {:ok, %{@plain | title: @link}}
    assert Task.await_many([first, second]) == [result, result]
    refute_received {:asked, _}
  end

  test "three links at once, one for each caller, and eight that wait", %{path: path} do
    held(path)
    url = &"https://news.example/#{&1}"
    expected = fn count -> for n <- 1..count, do: {url.(n), [n]} end

    tasks =
      for n <- 1..11 do
        task = ask(url.(n), n)
        places(expected.(n))
        # Neither another link nor the same one, whether served or waiting.
        assert LinkPreviews.fetch(url.(n + 1), n) == {:error, :busy}
        assert LinkPreviews.fetch(url.(n), n) == {:error, :busy}
        task
      end

    assert LinkPreviews.fetch(url.(12), 12) == {:error, :busy}
    # A link that has a place already needs no other.
    joined = ask(url.(11), 12)
    places(expected.(10) ++ [{url.(11), [11, 12]}])

    for n <- 1..3, do: assert_receive({:asked, _}, 2_000, "request #{n}")
    refute_receive {:asked, _}, 50
    for n <- 1..11, do: go(url.(n))
    titles = for {:ok, preview} <- Task.await_many(tasks), do: preview.title
    assert titles == Enum.map(1..11, url)
    assert {:ok, _} = Task.await(joined)
    assert :sys.get_state(LinkPreviews).jobs == []
  end

  test "one caller gets a few new links in a minute, and others are not held up", %{path: path} do
    service(path, fn socket, _ -> say(socket, [ok()]) end, links: 2, links_ms: 300)
    url = &"https://news.example/#{&1}"
    for n <- 1..2, do: assert(LinkPreviews.fetch(url.(n), 1) == {:ok, @plain})
    assert LinkPreviews.fetch(url.(3), 1) == {:error, :busy}
    # An answer that is kept reaches no site.
    assert LinkPreviews.fetch(url.(1), 1) == {:ok, @plain}
    for n <- 1..2, do: assert_received({:asked, _}, "request #{n}")
    refute_received {:asked, _}
    assert LinkPreviews.fetch(url.(3), 2) == {:ok, @plain}
    Process.sleep(350)
    assert LinkPreviews.fetch(url.(4), 1) == {:ok, @plain}
  end

  test "a request that crashes costs only its own answer", %{path: path} do
    held(path)
    previews = Process.whereis(LinkPreviews)
    before = Process.info(previews, :links)
    link = ask(@link, 1)
    assert_receive {:holding, @link, _}, 2_000
    {:links, links} = Process.info(previews, :links)
    [request] = links -- elem(before, 1)

    log =
      capture_log(fn ->
        Process.exit(request, :kill)
        assert Task.await(link) == {:error, :unavailable}
      end)

    refute log =~ "news.example"
    assert Process.whereis(LinkPreviews) == previews
    assert jobs() == []
  end

  test "a caller who goes away or waits too long gives up the place", %{path: path} do
    held(path, turn_ms: 400)
    url = &"https://news.example/#{&1}"
    running = for n <- 1..3, do: {url.(n), [n]}
    first = spawn(fn -> LinkPreviews.fetch(url.(1), 1) end)
    places(Enum.take(running, 1))
    others = for n <- 2..3, do: ask(url.(n), n)
    for n <- 1..3, do: assert_receive({:asked, _}, 2_000, "request #{n}")

    # Two wait for one link. It stays until both are gone.
    [one, two] =
      for name <- ["one", "two"] do
        pid = spawn(fn -> LinkPreviews.fetch(url.("gone"), name) end)
        wait_for(fn -> Enum.any?(jobs(), fn {_, callers} -> name in callers end) end)
        pid
      end

    Process.exit(one, :kill)
    wait_for(fn -> {url.("gone"), ["two"]} in jobs() end)
    Process.exit(two, :kill)
    wait_for(fn -> length(jobs()) == 3 end)

    assert LinkPreviews.fetch(url.("late"), "late") == {:error, :busy}
    assert length(jobs()) == 3

    # The site is being asked, so this one keeps the place, and the answer stays.
    Process.exit(first, :kill)
    Process.sleep(20)
    assert LinkPreviews.fetch(url.("more"), 1) == {:error, :busy}
    for n <- 1..3, do: go(url.(n))
    assert [{:ok, _}, {:ok, _}] = Task.await_many(others)
    wait_for(fn -> jobs() == [] end)
    assert {:ok, _} = LinkPreviews.fetch(url.(1), 1)
    refute_received {:asked, _}
  end
end
