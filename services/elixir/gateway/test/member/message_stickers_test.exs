defmodule Intercord.Gateway.Member.MessageStickersTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{MemberStore, SearchLimit}

  @time "2026-01-02T03:04:05.000Z"
  @cat %{"id" => "9", "name" => "Retro cat"}

  setup do
    for name <- [:message_stickers, :pins], do: :persistent_term.put({MemberStore, name}, true)
    on_exit(fn -> for name <- [:message_stickers, :pins], do: :persistent_term.erase({MemberStore, name}) end)
    token = random()
    %{token: token, session: sha(token), me: "m_" <> random()}
  end

  defp path(suffix), do: community() <> "/channels/general" <> suffix

  defp message(me, extra \\ %{}),
    do: Map.merge(%{"id" => "msg-5", "authorId" => me, "content" => "", "createdAt" => @time, "stickers" => [@cat]}, extra)

  defp write(context, method, path, body, command, reply) do
    task = Task.async(fn -> dispatch(auth(context.token), @endpoint, method, path(path), Jason.encode!(body)) end)
    answer(%{"op" => "auth", "session" => context.session}, active(context.me))
    if command, do: answer(Map.merge(command, %{"session" => context.session, "channel" => "general"}), reply)
    response = Task.await(task)
    refute_received {:"$gen_call", _, _}
    response
  end

  defp read(context, path, command, reply) do
    task = Task.async(fn -> get(auth(context.token), path(path)) end)
    answer(Map.merge(command, %{"session" => context.session, "channel" => "general"}), reply)
    Task.await(task)
  end

  test "a post names up to three stickers and needs no text", %{me: me} = context do
    for {content, reply} <- [{"", message(me)}, {"Look", message(me, %{"content" => "Look"})}] do
      body = %{"content" => content, "nonce" => "n", "stickers" => ["9"]}
      command = Map.merge(body, %{"op" => "post", "current" => true})
      assert json_response(write(context, :post, "/messages", body, command, %{message: reply, replay: false}), 200) == reply

      for wrong <- [
            Map.delete(reply, "stickers"),
            %{reply | "stickers" => [%{@cat | "id" => "8"}]},
            %{reply | "stickers" => [%{@cat | "name" => "a"}]},
            %{reply | "stickers" => [Map.put(@cat, "url", "x")]},
            %{reply | "content" => "other"}
          ],
          do: assert(write(context, :post, "/messages", body, command, %{message: wrong, replay: false}).status == 503)

      assert write(context, :post, "/messages", body, command, %{ok: false, error: "invalid"}).status == 422
    end

    for bad <- [[], ["9", "9"], ["1", "2", "3", "4"], ["x"], [9], "9", nil] do
      body = %{"content" => "", "nonce" => "n", "stickers" => bad}
      assert write(context, :post, "/messages", body, nil, nil).status == 422
    end

    # A text that is only the names counts as none, and no other one does.
    for {content, status} <- [{":Retro cat:", 200}, {"Retro cat", 503}] do
      body = %{"content" => content, "nonce" => "n", "stickers" => ["9"]}
      command = Map.merge(body, %{"op" => "post", "current" => true})
      assert write(context, :post, "/messages", body, command, %{message: message(me), replay: false}).status == status
    end

    # Without one, a message still needs a text, and no answer may have any.
    assert write(context, :post, "/messages", %{"content" => "", "nonce" => "n"}, nil, nil).status == 422
    body = %{"content" => "Look", "nonce" => "n"}
    command = Map.merge(body, %{"op" => "post", "current" => true})
    reply = %{message: message(me, %{"content" => "Look"}), replay: false}
    assert write(context, :post, "/messages", body, command, reply).status == 503
  end

  test "an edit gives stickers only to a client that asks", %{me: me} = context do
    edited = message(me, %{"editedAt" => "2026-01-02T03:05:00.000Z"})
    body = %{"content" => "", "nonce" => "n", "with" => ["stickers"]}
    command = %{"op" => "message_edit", "message" => "msg-5", "nonce" => "n", "content" => "", "stickers" => true}
    reply = %{message: edited, replay: false}
    assert json_response(write(context, :patch, "/messages/msg-5", body, command, reply), 200) == edited
    plain = Map.delete(body, "with")
    assert write(context, :patch, "/messages/msg-5", plain, Map.delete(command, "stickers"), reply).status == 503
    assert write(context, :patch, "/messages/msg-5", %{body | "with" => ["polls"]}, nil, nil).status == 422
  end

  test "pages, pins and searches show them only to a client that asks", %{me: me, config: config} = context do
    page = %{
      "authors" => [me],
      "messages" => [message(me)],
      "nextBefore" => nil,
      "canManage" => false,
      "change" => "0",
      "updated" => [message(me)],
      "deleted" => [],
      "reset" => false
    }

    command = %{"op" => "message_page", "since" => "0"}
    asked = read(context, "/messages?since=0&with=stickers", Map.put(command, "with", ["stickers"]), page)
    assert %{"messages" => [shown], "updated" => [shown]} = json_response(asked, 200)
    assert shown == message(me)
    assert read(context, "/messages?since=0", command, page).status == 503

    pins = %{"pins" => [%{"pinnedAt" => @time, "by" => me, "message" => message(me)}], "more" => false}
    asked = read(context, "/pins?with=stickers", %{"op" => "pins", "stickers" => true}, pins)
    assert json_response(asked, 200) == pins
    later = "2026-01-02T03:04:06.000Z"
    command = %{"op" => "pins", "stickers" => true, "before" => later}
    assert read(context, "/pins?with=stickers&before=" <> later, command, pins).status == 200
    assert read(context, "/pins", %{"op" => "pins"}, pins).status == 503

    for bad <- ["with=polls", "with=stickers&with=stickers", "with=stickers&"],
        do: assert(get(auth(context.token), path("/pins?" <> bad)).status == 400)

    start_supervised!({SearchLimit, []})
    hit = Map.put(message(me), "channel", "general")
    found = %{messages: [hit], total: 1, atLeast: false, next: nil}

    for {fields, command, status} <- [
          {%{"with" => ["stickers"]}, %{"stickers" => true}, 200},
          {%{}, %{}, 503}
        ] do
      body = Map.put(fields, "content", "cat")
      task = Task.async(fn -> dispatch(auth(context.token), @endpoint, "POST", community() <> "/search", Jason.encode!(body)) end)
      answer(%{"op" => "auth", "session" => context.session}, active(me))
      answer(%{"op" => "ping"}, %{origin: config.origin, communityId: config.community, messageSearch: 1})
      answer(Map.merge(command, %{"op" => "search", "session" => context.session, "content" => "cat"}), found)
      assert Task.await(task).status == status
    end

    for bad <- [%{"stickers" => true}, %{"with" => ["polls"]}] do
      body = Jason.encode!(Map.put(bad, "content", "cat"))
      assert dispatch(auth(context.token), @endpoint, "POST", community() <> "/search", body).status == 422
    end
  end

  test "an older worker never gets a command with stickers", context do
    for {known, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put({MemberStore, :message_stickers}, known)
      assert get(auth(context.token), path("/messages?with=stickers")).status == status
      assert get(auth(context.token), path("/pins?with=stickers")).status == status
      post = %{"content" => "", "nonce" => "n", "stickers" => ["9"]}
      assert write(context, :post, "/messages", post, nil, nil).status == status
      edit = %{"content" => "", "nonce" => "n", "with" => ["stickers"]}
      assert write(context, :patch, "/messages/msg-5", edit, nil, nil).status == status
      search = Jason.encode!(%{"content" => "cat", "with" => ["stickers"]})
      assert dispatch(auth(context.token), @endpoint, "POST", community() <> "/search", search).status == status
    end

    refute_received {:"$gen_call", _, _}
  end

  test "the metadata names them only with their list and message actions", %{config: config} do
    shown = fn capabilities ->
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, Map.merge(%{origin: config.origin, communityId: id(), direct: false}, capabilities))
      answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
      json_response(Task.await(task), 200)["memberMessageStickers"]
    end

    all = %{discordApi: %{version: 1, guildId: "123"}, stickers: 1, messageStickers: 1, messageActions: 1}
    assert shown.(all) == %{"version" => 1}
    for {name, _} <- all, do: assert(shown.(Map.delete(all, name)) == nil)
  end
end
