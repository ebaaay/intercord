defmodule Intercord.Gateway.LinkCardsTest do
  use ExUnit.Case, async: false
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LinkCards, LinkPreviews, LiveFeed, MemberStore, Thumbnails}
  import ExUnit.CaptureLog

  @moduletag skip: match?({:win32, _}, :os.type()) && "Windows has no Unix sockets here"
  @moduletag community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"

  @origin "https://intercord.test"
  @link "https://news.example/secret-article"
  @time "2026-01-02T03:04:05.000Z"

  setup %{config: config} do
    socket = Path.join(System.tmp_dir!(), "cards-#{System.unique_integer([:positive])}.sock")
    on_exit(fn -> File.rm(socket) end)
    key = {MemberStore, :link_previews}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, config.community, nil)
    token = random()
    %{socket: socket, token: token, session: sha(token), me: "m_" <> random()}
  end

  # The gateway with the unfurl service of `script`, which gets each link.
  defp start(%{config: config, socket: socket}, script) do
    Application.put_env(:gateway, :membership, Map.put(config, :unfurl_socket, socket))

    if script do
      {:ok, listener} = :gen_tcp.listen(0, [:binary, packet: 4, active: false, ip: {:local, socket}, backlog: 20])
      test = self()
      start_supervised!({Task, fn -> serve(listener, script, test) end})
    end

    start_supervised!({LinkPreviews, address: {:local, socket}, port: 0, work_ms: 500})
    start_supervised!({LinkCards, config})
  end

  defp serve(listener, script, test) do
    with {:ok, socket} <- :gen_tcp.accept(listener) do
      spawn_link(fn ->
        {:ok, frame} = :gen_tcp.recv(socket, 0, 5_000)
        url = Jason.decode!(frame)["url"]
        send(test, {:asked, url, self()})
        script.(socket, url)
        :gen_tcp.close(socket)
      end)

      serve(listener, script, test)
    end
  end

  # The thumbnail service, for one picture.
  defp shrink(listener, bytes, {width, height}, test) do
    {:ok, socket} = :gen_tcp.accept(listener)
    :ok = :gen_tcp.send(socket, ~s({"version":1,"status":"ready"}))
    {:ok, header} = :gen_tcp.recv(socket, 0, 5_000)
    {:ok, image} = :gen_tcp.recv(socket, 0, 5_000)
    send(test, {:shrink, header, image})
    size = %{type: "image/png", width: width, height: height}
    made = %{version: 1, status: "ok", original: size, thumbnail: size, length: byte_size(bytes)}
    for frame <- [Jason.encode!(made), bytes], do: :gen_tcp.send(socket, frame)
    :gen_tcp.recv(socket, 0, 1_000)
  end

  defp page(texts \\ %{}, picture \\ nil) do
    untrusted = Map.merge(%{title: "<b>T</b>", description: "Words", siteName: nil, image: nil}, texts)
    frame = Jason.encode!(%{version: 1, status: "ok", untrusted: untrusted})
    fn socket, _ -> for frame <- [frame | List.wrap(picture)], do: :gen_tcp.send(socket, frame) end
  end

  defp held(script) do
    fn socket, url ->
      receive do: (:go -> script.(socket, url))
    end
  end

  defp message(number, author, content),
    do: %{"id" => "msg-#{number}", "authorId" => author, "content" => content, "createdAt" => @time}

  # One post, until its author has the answer.
  defp say(context, number, content) do
    body = %{"content" => content, "nonce" => "n#{number}"}
    path = community() <> "/channels/general/messages"
    task = Task.async(fn -> dispatch(auth(context.token), @endpoint, :post, path, Jason.encode!(body)) end)
    answer(%{"op" => "auth", "session" => context.session}, active(context.me))
    command = Map.merge(body, %{"op" => "post", "current" => true, "session" => context.session, "channel" => "general"})
    sent = message(number, context.me, content)
    answer(command, %{message: sent, replay: false})
    assert json_response(Task.await(task), 200) == sent
  end

  defp embed(context, op, number, fields \\ %{}),
    do: Map.merge(%{"op" => op, "session" => context.session, "channel" => "general", "message" => "msg-#{number}"}, fields)

  defp notices do
    :sys.get_state(LiveFeed)

    receive do
      {:message, _, kind} -> [kind | notices()]
    after
      0 -> []
    end
  end

  defp idle do
    unless match?(%{running: none, waiting: []} when none == %{}, :sys.get_state(LinkCards)) do
      Process.sleep(5)
      idle()
    end
  end

  test "a card comes after the answer, from the link that the worker names", context do
    start(context, held(page()))
    say(context, 1, "See #{@link} and https://other.example/")
    assert notices() == ["create"]
    answer(embed(context, "embed_wanted", 1), %{url: @link})
    assert_receive {:asked, @link, service}, 1_000
    # The site has not answered yet, and the author posts on.
    say(context, 2, "no link here")
    assert notices() == ["create"]
    send(service, :go)
    card = %{"url" => @link, "title" => "<b>T</b>", "description" => "Words"}
    answer(embed(context, "embed_set", 1, card), %{stored: true})
    idle()
    assert notices() == ["update"]
    # After an unclear answer the card may be there, so clients look again.
    say(context, 3, @link)
    answer(embed(context, "embed_wanted", 3), %{url: @link})
    answer(embed(context, "embed_set", 3, card), %{ok: false, error: "unknown"})
    idle()
    assert notices() == ["create", "update"]
    refute_received {:"$gen_call", _, _}
  end

  test "a small thumbnail goes with the card, and a large one does not", context do
    on_exit(fn -> Thumbnails.put_sides(false) end)

    # The last is from a thumbnail service that makes only large ones.
    for {side, {width, height} = size} <- [{128, {128, 72}}, {nil, {128, 128}}, {nil, {129, 3}}] do
      bytes = <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", width::32, height::32, 8, 6, 0, 0, 0>>
      {:ok, listener} = :gen_tcp.listen(0, [:binary, packet: 4, active: false, ip: {127, 0, 0, 1}])
      {:ok, port} = :inet.port(listener)
      test = self()
      start_supervised!({Task, fn -> shrink(listener, bytes, size, test) end}, id: :media)
      start_supervised!({Thumbnails, address: {127, 0, 0, 1}, port: port})
      Thumbnails.put_sides(side != nil)
      start(context, page(%{image: %{type: "image/png", length: 5}}, "image"))
      say(context, 1, @link)
      answer(embed(context, "embed_wanted", 1), %{url: @link})
      assert_receive {:shrink, header, "image"}, 1_000
      assert Jason.decode!(header)["side"] == side
      card = %{"url" => @link, "title" => "<b>T</b>", "description" => "Words"}
      card = if width <= 128, do: Map.put(card, "image", %{"data" => Base.encode64(bytes)}), else: card
      answer(embed(context, "embed_set", 1, card), %{stored: true})
      idle()
      for id <- [LinkCards, LinkPreviews, Thumbnails, :media, Task], do: stop_supervised(id)
      File.rm(context.socket)
    end
  end

  test "an edit asks again, and a card that came too late tells nobody", context do
    start(context, page())
    path = community() <> "/channels/general/messages/msg-1"
    body = %{"content" => @link, "nonce" => "n"}
    task = Task.async(fn -> dispatch(auth(context.token), @endpoint, :patch, path, Jason.encode!(body)) end)
    answer(%{"op" => "auth", "session" => context.session}, active(context.me))
    edited = Map.put(message(1, context.me, @link), "editedAt", @time)
    answer(embed(context, "message_edit", 1, body), %{message: edited, replay: false})
    assert Task.await(task).status == 200
    assert notices() == ["update"]
    answer(embed(context, "embed_wanted", 1), %{url: @link})
    answer(embed(context, "embed_set", 1, %{"url" => @link, "title" => "<b>T</b>", "description" => "Words"}), %{stored: false})
    idle()
    assert notices() == []
  end

  test "nothing is asked or fetched where it is off", %{config: config} = context do
    start(context, page())
    for {socket, worker} <- [{nil, true}, {context.socket, false}, {context.socket, :unknown}] do
      Application.put_env(:gateway, :membership, Map.put(config, :unfurl_socket, socket))
      :persistent_term.put({MemberStore, :link_previews}, worker)
      say(context, 1, @link)
      idle()
      refute_received {:"$gen_call", _, _}
      refute_received {:asked, _, _}
    end
  end

  test "a message without a card in the worker's eyes is not fetched", context do
    start(context, page())

    for reply <- [%{}, %{ok: false, error: "denied"}, %{url: nil}, %{url: "http://news.example/"}] do
      say(context, 1, @link)
      answer(embed(context, "embed_wanted", 1), reply)
      idle()
    end

    refute_received {:asked, _, _}
    refute_received {:"$gen_call", _, _}
  end

  test "a service that refuses, lies, is silent or is gone leaves the plain link and no trace", context do
    scripts = [
      fn socket, _ -> :gen_tcp.send(socket, ~s({"version":1,"status":"refused","reason":"timeout"})) end,
      fn socket, _ -> :gen_tcp.send(socket, ~s({"version":1,"status":"ok","untrusted":"#{@link}"})) end,
      fn socket, _ -> :gen_tcp.send(socket, String.duplicate("a", 5_000)) end,
      fn _, _ -> Process.sleep(700) end,
      page(%{title: nil, description: nil}),
      nil
    ]

    for script <- scripts do
      log =
        capture_log(fn ->
          start(context, script)
          say(context, 1, @link)
          answer(embed(context, "embed_wanted", 1), %{url: @link})
          idle()
        end)

      refute log =~ "news.example"
      refute log =~ context.session
      refute_received {:"$gen_call", _, _}
      assert notices() == ["create"]
      for id <- [LinkCards, LinkPreviews, Task], do: stop_supervised(id)
      File.rm(context.socket)
    end
  end

  test "one member has three places, one after another, and does not hold up others", context do
    start(context, held(page()))
    say(context, 1, @link <> "/1")
    answer(embed(context, "embed_wanted", 1), %{url: @link <> "/1"})
    assert_receive {:asked, _, first}, 1_000
    for n <- 2..4, do: say(context, n, "#{@link}/#{n}")

    token = random()
    other = %{context | token: token, session: sha(token), me: "m_" <> random()}
    say(other, 5, @link <> "/5")
    answer(embed(other, "embed_wanted", 5), %{url: @link <> "/5"})
    assert_receive {:asked, _, second}, 1_000
    send(second, :go)
    texts = %{"title" => "<b>T</b>", "description" => "Words"}
    answer(embed(other, "embed_set", 5, Map.put(texts, "url", @link <> "/5")), %{stored: true})

    send(first, :go)
    answer(embed(context, "embed_set", 1, Map.put(texts, "url", @link <> "/1")), %{stored: true})
    # The fourth found no place.
    for n <- 2..3, do: answer(embed(context, "embed_wanted", n), %{})
    idle()
    refute_received {:"$gen_call", _, _}
  end

  test "all together have sixteen places", context do
    start(context, nil)
    config = Application.fetch_env!(:gateway, :membership)
    for n <- 1..20, do: LinkCards.want(config, "general", message(n, "m_#{n}", @link), "session")
    assert map_size(:sys.get_state(LinkCards).running) == 16
  end

  test "the host offers cards only with a service and a worker that keeps them", %{config: config, socket: socket} do
    for {path, worker, expected} <- [{socket, true, %{"version" => 1}}, {nil, true, nil}, {socket, false, nil}] do
      Application.put_env(:gateway, :membership, Map.put(config, :unfurl_socket, path))
      :persistent_term.put({MemberStore, :link_previews}, worker)
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: true, messageActions: 1})
      answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
      assert json_response(Task.await(task), 200)["linkPreviews"] == expected
    end
  end
end
