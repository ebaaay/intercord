defmodule Intercord.Gateway.Member.IconTest do
  use ExUnit.Case, async: false
  use Intercord.Gateway.MemberCase
  import ExUnit.CaptureLog

  alias Intercord.Gateway.{
    CommunityIcon,
    LiveFeed,
    MemberConfig,
    MemberStore,
    Thumbnails,
    WorkerLine
  }

  @moduletag community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"

  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 1::32, 1::32, 8, 6, 0, 0, 0>>
  @data Base.encode64(@png)
  @hash binary_part(:crypto.hash(:sha256, @png) |> Base.encode16(case: :lower), 0, 32)
  @remove %{from: @hash, request_id: "req-1", data: nil}
  @upload %{@remove | from: nil, data: Base.encode64("original")}
  @dimensions %{type: "image/png", width: 1, height: 1}
  @image Map.put(@dimensions, :data, @data)
  @picture Map.put(@image, :hash, @hash)
  @ready_image Jason.encode!(%{
                 version: 1,
                 status: "ok",
                 original: @dimensions,
                 thumbnail: @dimensions,
                 length: byte_size(@png)
               })
  @session String.duplicate("b", 64)
  @member "m_" <> String.duplicate("A", 43)
  @someone "m_" <> String.duplicate("B", 43)
  @other String.duplicate("0", 32)

  setup %{config: config} do
    :persistent_term.put({MemberStore, :community_icon}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :community_icon}) end)
    start_supervised!(CommunityIcon)
    # The struct that the real gateway has, which is stricter than a plain map.
    config = struct(MemberConfig, config)
    Application.put_env(:gateway, :membership, %{config | media_socket: "/media"})
    %{config: config}
  end

  test "a public picture is revalidated, and a flood of misses shares a read" do
    read = Task.async(fn -> get(request(), path()) end)
    answer(%{"op" => "icon_get"}, %{icon: @picture})
    response = Task.await(read)
    assert response.status == 200 and response.resp_body == @png

    for {key, value} <- [
          {"etag", ~s("#{@hash}")},
          {"content-type", "image/png"},
          {"cache-control", "public, no-cache"},
          {"x-content-type-options", "nosniff"},
          {"content-security-policy", "default-src 'none'; sandbox"}
        ],
        do: assert(get_resp_header(response, key) == [value])

    condition = put_req_header(request(), "if-none-match", ~s("other", W/"#{@hash}"))
    assert %{status: 304, resp_body: ""} = get(condition, path())
    unrelated = put_req_header(request(), "if-none-match", ~s("before,*,after"))
    assert get(unrelated, path()).status == 200

    for n <- 1..1000 do
      hash = binary_part(sha(Integer.to_string(n)), 0, 32)
      assert get(request(), path(hash)).status == 404
    end

    assert get(request(), path()).status == 200
    assert get(request(), "/v1/communities/wrong/icon/" <> @hash).status == 404

    task = permitted(Jason.encode!(@remove))
    answer(set(@remove, nil, nil), %{icon: nil, changed: true, retry: false})
    assert json_response(Task.await(task), 200)["icon"] == nil
    assert get(condition, path()).status == 404
    refute_received {:"$gen_call", _, _}
    assert WorkerLine.place(%{op: "icon_set", session: @session}) == {:long, {:session, @session}}
    assert WorkerLine.place(%{op: "icon_get"}) == {:host, {:host, "icon_get"}}
  end

  test "unsupported workers omit metadata and no route asks them for a picture", %{config: config} do
    :persistent_term.put({MemberStore, :community_icon}, false)
    assert get(request(), path()).status == 404
    assert Task.await(save(random(), "{}")).status == 404
    refute Map.has_key?(metadata(config, %{}), "communityIcon")

    for media <- [true, false] do
      if not media, do: Application.put_env(:gateway, :membership, config)
      meta = metadata(config, %{communityIcon: 1})
      assert meta["communityIcon"] == %{"version" => 1, "hash" => @hash, "change" => media}
      refute Map.has_key?(meta["branding"], "icon")
    end

    # Without a picture the field stays, or nobody could upload the first one.
    assert metadata(config, %{communityIcon: 1}, nil)["communityIcon"] ==
             %{"version" => 1, "hash" => nil, "change" => false}

    refute_received {:"$gen_call", _, _}
  end

  test "while the worker restarts, the current picture stays and nothing looks final" do
    warm()
    # From the end of one worker until the next one has answered a ping.
    :persistent_term.erase({MemberStore, :community_icon})
    assert get(request(), path()).status == 200
    assert Task.await(save(random(), Jason.encode!(@upload))).status == 503
    refute_received {:"$gen_call", _, _}

    Process.sleep(2_050)
    read = Task.async(fn -> get(request(), path(@other)) end)
    {from, %{"op" => "icon_get"}} = command()
    GenServer.reply(from, :not_sent)
    assert Task.await(read).status == 503
  end

  test "a failed read keeps the picture and does not call another hash missing" do
    warm()
    Process.sleep(2_050)
    read = Task.async(fn -> get(request(), path(@other)) end)
    answer(%{"op" => "icon_get"}, %{ok: false, error: "unknown"})
    assert Task.await(read).status == 503

    assert get(request(), path()).status == 200
    # One question in two seconds, whoever asks.
    assert get(request(), path(@other)).status == 503
    refute_received {:"$gen_call", _, _}
  end

  test "readers of the current picture wait neither for a change nor for an invented hash" do
    warm()
    Process.sleep(2_050)
    stranger = Task.async(fn -> get(request(), path(@other)) end)
    {from, %{"op" => "icon_get"}} = command()
    assert readers() == [200]
    respond(from, %{icon: @picture})
    assert Task.await(stranger).status == 404

    change = permitted(Jason.encode!(@remove))
    {from, %{"op" => "icon_set"}} = command()
    assert readers() == [200]
    respond(from, %{icon: nil, changed: true, retry: false})
    assert Task.await(change).status == 200
    assert readers() == [404]
  end

  test "an unclear change ends the picture in memory" do
    warm()
    change = permitted(Jason.encode!(@remove))
    answer(set(@remove, nil, nil), %{ok: false, error: "unknown"})
    assert Task.await(change).status == 503

    read = Task.async(fn -> get(request(), path()) end)
    answer(%{"op" => "icon_get"}, %{icon: nil})
    assert Task.await(read).status == 404
  end

  test "a picture that does not match its description is not shown" do
    wrong = [
      %{hash: @other},
      %{type: "image/jpeg"},
      %{width: 2},
      %{height: 2},
      %{data: Base.encode64(@png <> "x")}
    ]

    for change <- wrong do
      read = Task.async(fn -> get(request(), path(change[:hash] || @hash)) end)
      answer(%{"op" => "icon_get"}, %{icon: Map.merge(@picture, change)})
      assert Task.await(read).status == 503
      stop_supervised!(CommunityIcon)
      start_supervised!(CommunityIcon)
    end
  end

  test "a member has two uploads at a time, however many sign-ins they use" do
    held =
      for _ <- 1..2 do
        task = signed_in(random(), "{}")
        {from, %{"op" => "editable_settings"}} = command()
        {task, from}
      end

    assert Task.await(signed_in(random(), "{}")).status == 429
    refute_received {:"$gen_call", _, _}

    for {task, from} <- held do
      respond(from, %{ok: false, error: "denied"})
      assert Task.await(task).status == 403
    end
  end

  test "someone who is kicked during the change hears it" do
    change = permitted(Jason.encode!(@remove))
    refused = %{ok: false, error: "unauthorized", because: "kicked"}
    answer(set(@remove, nil, nil), refused)
    assert json_response(Task.await(change), 401)["code"] == "kicked"
  end

  test "permission, strict JSON and the size limit precede the decoder" do
    listener = media()
    assert put(request(), community() <> "/settings/icon", "{}").status == 401
    assert Task.await(permitted("not JSON", %{ok: false, error: "denied"})).status == 403

    for {body, status} <- [
          {~s({"from":null,"from":null,"request_id":"r","data":null}), 400},
          {Jason.encode!(Map.put(@upload, :name, "file.png")), 422},
          {Jason.encode!(%{@upload | data: "!!!!"}), 422},
          # The last bits must be zero.
          {Jason.encode!(%{@upload | data: "QR=="}), 422},
          {Jason.encode!(%{@upload | data: String.duplicate("A", 2 * 1024 * 1024)}), 413}
        ],
        do: assert(Task.await(permitted(body)).status == status)

    assert :gen_tcp.accept(listener, 50) == {:error, :timeout}
    refute_received {:"$gen_call", _, _}
  end

  test "the worker gets only the thumbnail and can settle an unclear answer on retry" do
    listener = media()
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for retry <- [false, true] do
      task = permitted(Jason.encode!(@upload))
      socket = original(listener)
      :ok = :gen_tcp.send(socket, @ready_image)
      :ok = :gen_tcp.send(socket, @png)

      result =
        if retry,
          do: %{icon: @hash, changed: true, retry: true},
          else: %{ok: false, error: "unknown"}

      answer(set(@upload, sha("original"), @image), result)
      :gen_tcp.close(socket)

      if retry do
        assert json_response(Task.await(task), 200)["retry"]
        refute_receive {:live, %{kind: "update"}}
      else
        assert Task.await(task).status == 503
        assert_receive {:live, %{kind: "update"}}
      end
    end

    read = Task.async(fn -> get(request(), path()) end)
    answer(%{"op" => "icon_get"}, %{icon: @picture})
    assert Task.await(read).resp_body == @png
  end

  test "slow or refused media writes nothing and frees the thumbnail place", %{config: config} do
    listener = media()
    slow = permitted(Jason.encode!(@upload))
    socket = original(listener)
    assert Task.await(permitted(Jason.encode!(@upload))).status == 429
    assert :gen_tcp.recv(socket, 0, 4_900) == {:error, :closed}
    assert Task.await(slow).status == 422
    refused = permitted(Jason.encode!(@upload))
    socket = original(listener)
    :ok = :gen_tcp.send(socket, ~s({"version":1,"status":"refused","reason":"cannot_decode"}))
    assert Task.await(refused).status == 422

    Application.put_env(:gateway, :membership, config)
    assert Task.await(permitted(Jason.encode!(@upload))).status == 503
    refute_received {:"$gen_call", _, _}
  end

  test "a good picture is not refused because another one is being made" do
    listener = media()
    first = permitted(Jason.encode!(@upload))
    socket = original(listener)
    second = permitted(Jason.encode!(@upload), %{}, @someone)
    assert Task.await(second).status == 429
    :gen_tcp.close(socket)
    assert Task.await(first).status == 422
    refute_received {:"$gen_call", _, _}
  end

  test "the picture of the community goes before other pictures that wait" do
    listener = media()
    first = Task.async(fn -> Thumbnails.make("original", "first") end)
    socket = original(listener)
    other = spawn(fn -> Thumbnails.make("other", "other") end)
    waiting(1)
    icon = permitted(Jason.encode!(@upload))
    waiting(2)
    :gen_tcp.close(socket)
    assert Task.await(first) == {:error, :no_result}
    # Fails if the other one comes first.
    :gen_tcp.close(original(listener))
    assert Task.await(icon).status == 422
    Process.exit(other, :kill)
  end

  test "a media service that never gets ready is a fault of the host, and is logged" do
    listener = media()

    # Accepted but silent, as while another connection holds the place. Then
    # closed at once, as when the unit fails at every start.
    log =
      capture_log(fn ->
        silent = permitted(Jason.encode!(@upload))
        {:ok, _} = :gen_tcp.accept(listener, 1_000)
        assert Task.await(silent).status == 503
        # It logs after the caller has the answer.
        :sys.get_state(Thumbnails)
      end)

    assert log =~ "The thumbnail service does not answer"

    closing = Task.async(fn -> close_all(listener) end)
    capture_log(fn -> assert Task.await(permitted(Jason.encode!(@upload))).status == 503 end)
    Task.shutdown(closing, :brutal_kill)
    refute_received {:"$gen_call", _, _}
  end

  defp waiting(count) do
    if length(:sys.get_state(Thumbnails).waiting) != count do
      Process.sleep(5)
      waiting(count)
    end
  end

  defp path(hash \\ @hash), do: community() <> "/icon/" <> hash

  defp save(token, body),
    do: Task.async(fn -> put(auth(token), community() <> "/settings/icon", body) end)

  defp warm do
    read = Task.async(fn -> get(request(), path()) end)
    answer(%{"op" => "icon_get"}, %{icon: @picture})
    assert Task.await(read).status == 200
  end

  # What many readers at once get. None of them may reach the worker.
  defp readers do
    reads = for _ <- 1..64, do: Task.async(fn -> get(request(), path()).status end)
    reads |> Task.await_many(1_000) |> Enum.uniq()
  end

  defp close_all(listener) do
    {:ok, socket} = :gen_tcp.accept(listener)
    :gen_tcp.close(socket)
    close_all(listener)
  end

  defp permitted(body, permission \\ %{}, member \\ @member) do
    task = signed_in(random(), body, member)
    answer(%{"op" => "editable_settings", "session" => @session}, permission)
    task
  end

  defp signed_in(token, body, member \\ @member) do
    task = save(token, body)

    answer(%{"op" => "auth", "session" => sha(token)}, %{
      member: member,
      active: true,
      sign_in: @session
    })

    task
  end

  defp set(fields, source, image),
    do:
      fields
      |> Map.delete(:data)
      |> Map.merge(%{op: "icon_set", session: @session, source: source, image: image})
      |> Jason.encode!()
      |> Jason.decode!()

  defp metadata(config, capabilities, hash \\ @hash) do
    task = Task.async(fn -> get(request(), community()) end)

    ping = %{origin: config.origin, communityId: id(), direct: false}
    answer(%{"op" => "ping"}, Map.merge(ping, capabilities))

    answer(%{"op" => "settings"}, %{
      name: "Retro",
      branding: %{version: 1, icon: "https://elsewhere.test/icon.png"},
      icon: hash
    })

    json_response(Task.await(task), 200)
  end

  defp media do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, packet: 4, active: false, ip: {127, 0, 0, 1}])
    {:ok, port} = :inet.port(listener)
    start_supervised!({Thumbnails, address: {127, 0, 0, 1}, port: port})
    listener
  end

  defp original(listener) do
    {:ok, socket} = :gen_tcp.accept(listener, 1_000)
    :ok = :gen_tcp.send(socket, ~s({"version":1,"status":"ready"}))
    assert {:ok, ~s({"version":1})} = :gen_tcp.recv(socket, 0, 1_000)
    assert {:ok, "original"} = :gen_tcp.recv(socket, 0, 1_000)
    socket
  end
end
