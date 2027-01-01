defmodule Intercord.Gateway.Member.AttachmentThumbnailsTest do
  use ExUnit.Case, async: false
  use Intercord.Gateway.MemberCase
  import ExUnit.CaptureLog

  alias Intercord.Gateway.{AttachmentThumbnails, Thumbnails}

  @moduletag community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"

  @alice "m_" <> String.duplicate("A", 43)
  @bob "m_" <> String.duplicate("B", 43)
  @carol "m_" <> String.duplicate("C", 43)
  @side %{type: "image/png", width: 1, height: 1}

  setup %{config: config} do
    config = Map.put(config, :media_socket, "/media")
    Application.put_env(:gateway, :membership, config)
    start_supervised!({AttachmentThumbnails, []})
    %{config: config, listener: media()}
  end

  test "a member gets what the maker wrote, and another one shares it after a check", %{listener: listener} do
    first = open(@alice, "cat")
    made(listener, "cat")
    response = Task.await(first)
    assert response.status == 200 and response.resp_body == png("cat")

    for {key, value} <- [
          # The upload says WebP.
          {"content-type", "image/png"},
          {"cache-control", "no-store"},
          {"x-content-type-options", "nosniff"},
          {"content-security-policy", "default-src 'none'; sandbox"}
        ],
        do: assert(get_resp_header(response, key) == [value])

    # `open/2` answers the session and the attachment check of Bob as well.
    assert Task.await(open(@bob, "cat")).resp_body == png("cat")
    unasked(listener)
  end

  test "the picture of the community goes before thumbnails, also when they fill the queue", %{listener: listener} do
    first = open(@alice, "cat")
    socket = original(listener, "cat")
    second = open(@bob, "dog")
    full(1)
    # As in `Member.Icon`: the member alone.
    for n <- 1..7, do: Task.async(fn -> Thumbnails.make("x", n) end)
    full(8)
    assert json_response(Task.await(open(@carol, "bird")), 429)
    picture = Task.async(fn -> Thumbnails.make("icon", @alice, %{turn_ms: 2_000, priority: :high}) end)
    full(9)
    finish(socket, "cat")
    made(listener, "icon")
    assert {:ok, _} = Task.await(picture)
    made(listener, "dog")
    assert Task.await(first).status == 200 and Task.await(second).status == 200
  end

  test "a thumbnail in memory is for nobody who may not download the file", %{listener: listener} do
    first = open(@alice, "cat")
    made(listener, "cat")
    assert Task.await(first).status == 200

    # The channel was closed to her, or the message deleted.
    hidden = signed_in(@alice, "cat")
    answer(read(@alice, "cat"), %{ok: false, error: "denied"})
    assert json_response(Task.await(hidden), 403) == %{"error" => "Forbidden"}

    # Kicked before the first question, and between the two.
    token = random()
    kicked = Task.async(fn -> get(auth(token), path("cat")) end)
    gone = %{ok: false, error: "unauthorized", because: "kicked"}
    answer(%{"op" => "auth", "session" => sha(token)}, gone)
    assert json_response(Task.await(kicked), 401)["code"] == "kicked"

    kicked = signed_in(@alice, "cat")
    answer(read(@alice, "cat"), gone)
    assert json_response(Task.await(kicked), 401)["code"] == "kicked"

    assert get(request(), path("cat")).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "other types, a broken reply and a host without the maker never reach it", %{
    config: config,
    listener: listener
  } do
    for type <- ["image/gif", "image/svg+xml", "text/plain", "IMAGE/PNG", "image/png; a=b"],
        do: assert(Task.await(open(@alice, "cat", %{contentType: type})).status == 415)

    assert Task.await(open(@alice, "cat", %{sha256: "short"})).status == 404
    assert Task.await(open(@alice, "cat", %{data: "!!!!"})).status == 503

    for wrong <- ["att-" <> String.duplicate("A", 64), "att-short"],
        do: assert(get(auth(random()), community() <> "/attachments/" <> wrong <> "/thumbnail").status == 404)

    Application.put_env(:gateway, :membership, Map.delete(config, :media_socket))
    assert get(auth(random()), path("cat")).status == 404
    refute_received {:"$gen_call", _, _}
    unasked(listener)
  end

  test "a refused image is not sent again", %{listener: listener} do
    first = open(@alice, "bomb")
    socket = original(listener, "bomb")
    :ok = :gen_tcp.send(socket, ~s({"version":1,"status":"refused","reason":"too_many_pixels"}))
    assert Task.await(first).status == 422
    assert Task.await(open(@bob, "bomb")).status == 422
    unasked(listener)
  end

  test "an image without a result gets one more try, later", %{listener: listener} do
    restart(retry_ms: 500)

    for _ <- 1..2 do
      task = open(@alice, "bomb")
      :gen_tcp.close(original(listener, "bomb"))
      assert Task.await(task).status == 422
      assert Task.await(open(@bob, "bomb")).status == 422
      unasked(listener)
      Process.sleep(500)
    end

    assert Task.await(open(@alice, "bomb")).status == 422
    unasked(listener)
  end

  test "a maker that is down is a fault of the host, and the next request asks again", %{listener: listener} do
    {:ok, port} = :inet.port(listener)
    :gen_tcp.close(listener)

    log =
      capture_log(fn ->
        assert Task.await(open(@alice, "cat")).status == 503
        # It logs after the caller has the answer.
        :sys.get_state(Thumbnails)
      end)

    assert log =~ "The thumbnail service does not answer"

    listener = listen(port)
    again = open(@alice, "cat")
    made(listener, "cat")
    assert Task.await(again).status == 200
  end

  test "a slow image holds one place of its member and ends in time", %{listener: listener} do
    slow = open(@alice, "slow")
    socket = original(listener, "slow")

    # Another sign-in of the same member, and another picture.
    second = Task.await(open(@alice, "cat"))
    assert json_response(second, 429)["retryAfterMs"] == 2_000
    assert get_resp_header(second, "retry-after") == ["2"]

    # Bob has a place, but its turn does not come within two seconds.
    assert Task.await(open(@bob, "cat")).status == 429

    assert :gen_tcp.recv(socket, 0, 4_900) == {:error, :closed}
    assert Task.await(slow).status == 422

    next = open(@bob, "cat")
    made(listener, "cat")
    assert Task.await(next).status == 200
  end

  test "a full queue refuses new pictures, and those in memory still come", %{listener: listener} do
    first = open(@alice, "cat")
    made(listener, "cat")
    assert Task.await(first).status == 200

    for n <- 1..9, do: Task.async(fn -> Thumbnails.make("x", n) end)
    full(8)

    assert Task.await(open(@alice, "dog")).status == 429
    assert Task.await(open(@alice, "cat")).resp_body == png("cat")
  end

  test "two members at once take turns, each with their own picture", %{listener: listener} do
    first = open(@alice, "cat")
    socket = original(listener, "cat")
    second = open(@bob, "dog")
    full(1)
    finish(socket, "cat")
    made(listener, "dog")
    assert Task.await(first).resp_body == png("cat")
    assert Task.await(second).resp_body == png("dog")
  end

  test "members who wait for one picture share it, whatever the maker says", %{listener: listener} do
    for {name, end_with, status} <- [
          {"cat", &finish(&1, "cat"), 200},
          {"bomb", &:gen_tcp.close/1, 422}
        ] do
      first = open(@alice, name)
      socket = original(listener, name)
      waiting = for member <- [@bob, @carol], do: open(member, name)
      full(2)

      # The next turn may not begin before the answer is in memory.
      :ok = :sys.suspend(AttachmentThumbnails)
      end_with.(socket)
      unasked(listener)
      assert length(:sys.get_state(Thumbnails).waiting) == 2
      :ok = :sys.resume(AttachmentThumbnails)

      for task <- [first | waiting], do: assert(Task.await(task).status == status)
      unasked(listener)
    end
  end

  test "both questions to the worker end in time for the maker and nginx" do
    task = Task.async(fn -> get(auth(random()), path("cat")) end)
    {from, %{"op" => "auth"}} = command()
    latest = System.monotonic_time(:millisecond) + 6_000

    # By itself a command has five seconds from when it is sent.
    Process.sleep(1_200)
    respond(from, active(@alice))
    assert_receive {:"$gen_call", from, {{:from, _, _, deadline}, bytes, _}}, 5_000
    assert Jason.decode!(bytes) == read(@alice, "cat")
    assert deadline <= latest
    respond(from, %{ok: false, error: "denied"})
    assert Task.await(task).status == 403
  end

  test "who waited in vain gets the picture that was made meanwhile", %{listener: listener} do
    first = open(@alice, "cat")
    socket = original(listener, "cat")
    between = open(@carol, "slow")
    full(1)
    last = open(@bob, "cat")
    full(2)
    finish(socket, "cat")
    assert Task.await(first).status == 200

    # Carol's picture takes the rest of Bob's two seconds.
    socket = original(listener, "slow")
    assert Task.await(last).resp_body == png("cat")
    :gen_tcp.close(socket)
    assert Task.await(between).status == 422
  end

  test "memory has a limit, and what nobody asked for the longest goes first", %{listener: listener} do
    # Room for two, with the 1,024 bytes that each entry counts.
    restart(max_bytes: 2 * (1_024 + byte_size(png("cat"))))

    for name <- ["cat", "dog"] do
      task = open(@alice, name)
      made(listener, name)
      assert Task.await(task).status == 200
    end

    assert Task.await(open(@alice, "cat")).status == 200
    third = open(@alice, "fox")
    made(listener, "fox")
    assert Task.await(third).status == 200
    %{bytes: bytes, max_bytes: most, entries: entries} = :sys.get_state(AttachmentThumbnails)
    assert bytes == most and Enum.sort(Map.keys(entries)) == Enum.sort([sha("cat"), sha("fox")])

    for name <- ["cat", "fox"], do: assert(Task.await(open(@alice, name)).resp_body == png(name))
    unasked(listener)

    again = open(@alice, "dog")
    made(listener, "dog")
    assert Task.await(again).status == 200

    # One that is larger than all the room is served and not kept.
    restart(max_bytes: 1_024)
    large = open(@alice, "cat")
    made(listener, "cat")
    assert Task.await(large).status == 200
    assert %{bytes: 0, entries: entries} = :sys.get_state(AttachmentThumbnails)
    assert entries == %{}
  end

  test "metadata names thumbnails only with attachments and a maker", %{config: config} do
    capable = %{historyPagination: 1, messageAttachments: 1}
    assert metadata(config, capable)["attachmentThumbnails"] == %{"version" => 1}
    refute Map.has_key?(metadata(config, %{historyPagination: 1}), "attachmentThumbnails")

    for without <- [Map.delete(config, :media_socket), %{config | media_socket: nil}] do
      Application.put_env(:gateway, :membership, without)
      refute Map.has_key?(metadata(config, capable), "attachmentThumbnails")
    end
  end

  defp metadata(config, capabilities) do
    task = Task.async(fn -> get(request(), community()) end)
    ping = %{origin: config.origin, communityId: id(), direct: false}
    answer(%{"op" => "ping"}, Map.merge(ping, capabilities))
    answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
    json_response(Task.await(task), 200)
  end

  # The name of a picture is also its content.
  defp attachment(name), do: "att-" <> sha("id of " <> name)
  defp path(name), do: community() <> "/attachments/" <> attachment(name) <> "/thumbnail"

  # The second question names the sign-in, not the bearer.
  defp read(member, name),
    do: %{"op" => "attachment_get", "session" => sha(member), "attachment" => attachment(name)}

  defp signed_in(member, name) do
    token = random()
    task = Task.async(fn -> get(auth(token), path(name)) end)
    answer(%{"op" => "auth", "session" => sha(token)}, active(member))
    task
  end

  # A request that the worker allows.
  defp open(member, name, changes \\ %{}) do
    task = signed_in(member, name)

    file = %{
      id: attachment(name),
      channelId: "general",
      filename: name <> ".webp",
      contentType: "image/webp",
      size: byte_size(name),
      sha256: sha(name),
      data: Base.encode64(name),
      createdAt: "2026-01-02T03:04:05.000Z"
    }

    answer(read(member, name), %{attachment: Map.merge(file, changes)})
    task
  end

  # Each picture has a thumbnail of its own, all of one size.
  defp png(name),
    do: <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 1::32, 1::32, 8, 6, 0, 0, 0>> <> name

  defp media do
    listener = listen(0)
    {:ok, port} = :inet.port(listener)
    start_supervised!({Thumbnails, address: {127, 0, 0, 1}, port: port})
    listener
  end

  defp listen(port) do
    options = [:binary, packet: 4, active: false, ip: {127, 0, 0, 1}, reuseaddr: true]
    {:ok, listener} = :gen_tcp.listen(port, options)
    listener
  end

  defp original(listener, name) do
    {:ok, socket} = :gen_tcp.accept(listener, 1_000)
    :ok = :gen_tcp.send(socket, ~s({"version":1,"status":"ready"}))
    assert {:ok, ~s({"version":1})} = :gen_tcp.recv(socket, 0, 1_000)
    assert {:ok, ^name} = :gen_tcp.recv(socket, 0, 1_000)
    socket
  end

  defp finish(socket, name) do
    bytes = png(name)
    answer = %{version: 1, status: "ok", original: @side, thumbnail: @side, length: byte_size(bytes)}
    :ok = :gen_tcp.send(socket, Jason.encode!(answer))
    :ok = :gen_tcp.send(socket, bytes)
  end

  defp made(listener, name), do: listener |> original(name) |> finish(name)
  defp unasked(listener), do: assert(:gen_tcp.accept(listener, 50) == {:error, :timeout})

  defp full(waiting, tries \\ 200) do
    if length(:sys.get_state(Thumbnails).waiting) != waiting do
      assert tries > 0
      Process.sleep(5)
      full(waiting, tries - 1)
    end
  end

  defp restart(options) do
    stop_supervised!(AttachmentThumbnails)
    start_supervised!({AttachmentThumbnails, options})
  end
end
