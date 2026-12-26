defmodule Intercord.Gateway.MemberGatewayTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest
  import Plug.Conn
  alias Intercord.Gateway.{
    ChannelLiveSocket,
    LiveFeed,
    MemberConfig,
    MemberHistory,
    MemberProof,
    MemberStore,
    VoiceGrant,
    VoiceLeases
  }

  @endpoint Intercord.Gateway.Endpoint
  @id Intercord.Gateway.Retro.id()
  @origin "https://intercord.test"
  @issuer "https://id.intercord.test"
  @community "/v1/communities/#{@id}"
  @messages "/v1/channels/general/messages"

  setup do
    {public, private} = :crypto.generate_key(:eddsa, :ed25519)

    config = %{
      origin: @origin,
      community: @id,
      issuer: @issuer,
      public: public,
      key: :crypto.strong_rand_bytes(32)
    }

    Process.register(self(), MemberStore)
    start_supervised!(VoiceLeases)
    :error = Application.fetch_env(:gateway, :membership)
    Application.put_env(:gateway, :membership, config)
    on_exit(fn -> Application.delete_env(:gateway, :membership) end)
    %{private: private, config: config}
  end

  defp request do
    build_conn()
    |> Map.put(:host, "intercord.test")
    |> put_req_header("x-forwarded-proto", "https")
    |> put_req_header("content-type", "application/json")
  end

  test "membership mode never falls back to public sample, guest writes or anonymous live" do
    for path <- [@messages, @community <> "/channels"] do
      conn = get(request(), path)
      assert json_response(conn, 401) == %{"error" => "Unauthorized"}
      assert get_resp_header(conn, "access-control-allow-origin") == []
      assert get_resp_header(conn, "cache-control") == ["no-store"]
    end

    assert get(request(), "/v1/channels/general/live").status == 404
    assert get(request(), "/api/v10/channels/1/messages").status == 404
    assert post(request(), @messages, "").status == 401

    payload = Jason.encode!(%{nonce: "anonymous-post", content: "Hello"})
    task = Task.async(fn -> post(request(), @messages, payload) end)
    conn = Task.await(task)
    assert json_response(conn, 401) == %{"error" => "Unauthorized"}
    assert get_resp_header(conn, "cache-control") == ["no-store"]
    refute_received {:"$gen_call", _, _}
  end

  test "voice admission binds a short lease to the authenticated session and seat", %{config: config} do
    token = random()
    session = sha(token)
    member = "m_" <> random()
    voice = %{
      id: "voice",
      name: "Voice",
      type: "voice",
      parentId: nil,
      position: 1,
      topic: nil,
      slowmode: 0,
      canSend: false,
      canConnect: true,
      canSpeak: true
    }
    general = %{
      id: "general",
      name: "general",
      type: "text",
      parentId: nil,
      position: 0,
      topic: nil,
      slowmode: 0,
      canSend: true
    }

    task =
      Task.async(fn ->
        post(
          auth(token),
          @community <> "/voice/admit",
          Jason.encode!(%{channel_id: "voice", seat: "publish"})
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(%{"op" => "channels", "session" => session}, %{revision: 4, channels: [general, voice]})
    response = Task.await(task) |> json_response(200)
    assert response["version"] == 1
    assert response["channel_id"] == "voice"
    assert response["seat"] == "publish"
    assert is_binary(response["lease"])
    assert is_integer(response["expires_at"])

    grant =
      post(
        auth(token),
        @community <> "/voice/grant",
        Jason.encode!(%{lease: response["lease"]})
      )
      |> json_response(200)

    assert grant["channel_id"] == "voice"
    assert grant["seat"] == "publish"
    assert grant["expires_at"] == response["expires_at"]
    assert {:ok, verified} = VoiceGrant.verify(VoiceGrant.public_key(config), grant["grant"])

    assert %{"member" => ^member, "channel_id" => "voice", "seat" => "publish"} = verified
    assert verified["origin"] == @origin and verified["community"] == @id

    # Neither the bearer nor the lease leaves the gateway inside the grant.
    refute grant["grant"] |> String.split(".") |> Enum.at(1) |> Base.url_decode64!(padding: false) =~
             ~r/#{token}|#{session}|#{response["lease"]}/

    # The lease belongs to one session, and the body carries nothing else.
    for {conn, body, status} <- [
          {auth(random()), %{lease: response["lease"]}, 403},
          {auth(token), %{lease: random()}, 403},
          {auth(token), %{lease: response["lease"], seat: "publish"}, 403},
          {request(), %{lease: response["lease"]}, 401}
        ] do
      assert post(conn, @community <> "/voice/grant", Jason.encode!(body)).status == status
    end

    renew =
      Task.async(fn ->
        post(
          auth(token),
          @community <> "/voice/renew",
          Jason.encode!(%{lease: response["lease"]})
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(%{"op" => "channels", "session" => session}, %{revision: 4, channels: [general, voice]})
    renewed = Task.await(renew) |> json_response(200)
    assert renewed["lease"] == response["lease"]
    assert renewed["expires_at"] >= response["expires_at"]

    assert delete(
             auth(token),
             @community <> "/voice/lease",
             Jason.encode!(%{lease: response["lease"]})
           ).status == 204

    assert post(
             auth(token),
             @community <> "/voice/grant",
             Jason.encode!(%{lease: response["lease"]})
           ).status == 403
  end

  test "voice renewal revokes a lease after its current capability is removed" do
    token = random()
    session = sha(token)
    member = "m_" <> random()
    voice = fn can_speak ->
      %{
        id: "voice",
        name: "Voice",
        type: "voice",
        parentId: nil,
        position: 1,
        topic: nil,
        slowmode: 0,
        canSend: false,
        canConnect: true,
        canSpeak: can_speak
      }
    end
    general = %{
      id: "general",
      name: "general",
      type: "text",
      parentId: nil,
      position: 0,
      topic: nil,
      slowmode: 0,
      canSend: true
    }

    admit = Task.async(fn ->
      post(
        auth(token),
        @community <> "/voice/admit",
        Jason.encode!(%{channel_id: "voice", seat: "publish"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(%{"op" => "channels", "session" => session}, %{revision: 4, channels: [general, voice.(true)]})
    response = Task.await(admit) |> json_response(200)

    renew = Task.async(fn ->
      post(
        auth(token),
        @community <> "/voice/renew",
        Jason.encode!(%{lease: response["lease"]})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(%{"op" => "channels", "session" => session}, %{revision: 5, channels: [general, voice.(false)]})
    assert Task.await(renew) |> json_response(403) == %{"error" => "Forbidden"}

    assert post(
             auth(token),
             @community <> "/voice/renew",
             Jason.encode!(%{lease: response["lease"]})
           )
           |> json_response(403) == %{"error" => "Forbidden"}
  end

  test "attachment routes pass the documented payload size through both boundaries" do
    token = random()
    session = sha(token)
    upload_data = String.duplicate("A", 300_000)
    attachment_id = "att-" <> String.duplicate("a", 64)

    upload =
      Task.async(fn ->
        post(
          auth(token),
          @community <> "/attachments",
          Jason.encode!(%{
            channel: "general",
            nonce: "large-upload",
            filename: "large.bin",
            contentType: "application/octet-stream",
            data: upload_data
          })
        )
      end)

    answer(
      %{
        "op" => "attachment_upload",
        "session" => session,
        "channel" => "general",
        "nonce" => "large-upload",
        "filename" => "large.bin",
        "contentType" => "application/octet-stream",
        "data" => upload_data
      },
      %{
        attachment: %{
          id: attachment_id,
          channelId: "general",
          filename: "large.bin",
          contentType: "application/octet-stream",
          size: 8_388_608,
          sha256: String.duplicate("b", 64),
          data: "aGVsbG8=",
          createdAt: "2026-01-02T03:04:05.000Z"
        },
        replay: false
      }
    )

    assert upload |> Task.await() |> json_response(200) |> Map.fetch!("attachment")

    download_data = String.duplicate("A", 1_100_000)

    download =
      Task.async(fn ->
        get(auth(token), @community <> "/attachments/" <> attachment_id)
      end)

    answer(
      %{"op" => "attachment_get", "session" => session, "attachment" => attachment_id},
      %{
        attachment: %{
          id: attachment_id,
          channelId: "general",
          filename: "large.bin",
          contentType: "application/octet-stream",
          size: 1_100_000,
          sha256: String.duplicate("c", 64),
          data: download_data,
          createdAt: "2026-01-02T03:04:05.000Z"
        }
      }
    )

    assert download
           |> Task.await()
           |> json_response(200)
           |> Map.fetch!("attachment")
           |> Map.fetch!("data") == download_data
  end

  test "forum routes forward authenticated commands and strip worker envelopes" do
    member = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    task =
      Task.async(fn ->
        post(
          auth(token),
          @community <> "/forums/help/threads",
          Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
        )
      end)

    answer(%{"op" => "auth", "session" => sha(token)}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => sha(token),
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: false}
    )

    assert Task.await(task) |> json_response(200) == %{"thread" => thread, "starter" => starter}

    list_task =
      Task.async(fn ->
        get(auth(token), @community <> "/forums/help/threads?sort=created&limit=10")
      end)

    answer(
      %{
        "op" => "forum_list",
        "session" => sha(token),
        "channel" => "help",
        "sort" => "created",
        "limit" => 10
      },
      %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(list_task) |> json_response(200) == %{
             "threads" => [%{"thread" => thread, "starter" => starter}],
             "nextCursor" => nil
           }
  end

  test "forum routes forward visibility and bind public and private responses" do
    member = "m_" <> random()
    token = random()
    session = sha(token)

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    private_thread = %{thread | "visibility" => "private"}

    for {visibility, response_thread} <- [{"public", thread}, {"private", private_thread}] do
      nonce = "post-" <> visibility

      post_task =
        Task.async(fn ->
          post(
            auth(token),
            @community <> "/forums/help/threads",
            Jason.encode!(%{
              nonce: nonce,
              title: "A bug",
              tags: ["bug"],
              content: "Details",
              visibility: visibility
            })
          )
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))

      answer(
        %{
          "op" => "forum_post",
          "session" => session,
          "channel" => "help",
          "nonce" => nonce,
          "title" => "A bug",
          "tags" => ["bug"],
          "content" => "Details",
          "visibility" => visibility
        },
        %{thread: response_thread, starter: starter, replay: false}
      )

      assert Task.await(post_task) |> json_response(200) == %{
               "thread" => response_thread,
               "starter" => starter
             }

      list_task =
        Task.async(fn ->
          get(auth(token), @community <> "/forums/help/threads?visibility=" <> visibility)
        end)

      answer(
        %{
          "op" => "forum_list",
          "session" => session,
          "channel" => "help",
          "visibility" => visibility
        },
        %{threads: [%{thread: response_thread, starter: starter}], nextCursor: nil, replay: false}
      )

      assert Task.await(list_task) |> json_response(200) == %{
               "threads" => [%{"thread" => response_thread, "starter" => starter}],
               "nextCursor" => nil
             }
    end

    # An omitted visibility still defaults to public, so a private acknowledgement is rejected.
    task =
      Task.async(fn ->
        post(
          auth(token),
          @community <> "/forums/help/threads",
          Jason.encode!(%{nonce: "post-default", title: "A bug", tags: ["bug"], content: "Details"})
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-default",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: private_thread, starter: starter, replay: false}
    )

    assert Task.await(task).status == 503

    # A private list request never accepts a public entry.
    task =
      Task.async(fn ->
        get(auth(token), @community <> "/forums/help/threads?visibility=private")
      end)

    answer(
      %{"op" => "forum_list", "session" => session, "channel" => "help", "visibility" => "private"},
      %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(task).status == 503

    for body <- [
          %{
            nonce: "bad",
            title: "A bug",
            tags: ["bug"],
            content: "Details",
            visibility: "secret"
          },
          %{
            nonce: "bad",
            title: "A bug",
            tags: ["bug"],
            content: "Details",
            visibility: nil
          },
          %{nonce: "bad", title: "A bug", tags: ["bug"], content: "Details", visibility: 1}
        ] do
      bad_task =
        Task.async(fn ->
          post(auth(token), @community <> "/forums/help/threads", Jason.encode!(body))
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))
      assert Task.await(bad_task).status == 422
      refute_received {:"$gen_call", _, _}
    end
  end

  test "forum thread not_found worker errors return 404" do
    member = "m_" <> random()
    token = random()
    session = sha(token)

    task = Task.async(fn -> get(auth(token), @community <> "/threads/thread-1") end)

    answer(
      %{"op" => "forum_thread", "session" => session, "thread" => "thread-1"},
      %{ok: false, error: "not_found"}
    )

    assert Task.await(task).status == 404

    task =
      Task.async(fn ->
        post(
          auth(token),
          @community <> "/threads/thread-1/messages",
          Jason.encode!(%{nonce: "reply-1", content: "A reply"})
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_reply",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "reply-1",
        "content" => "A reply"
      },
      %{ok: false, error: "not_found"}
    )

    assert Task.await(task).status == 404

    task =
      Task.async(fn ->
        patch(
          auth(token),
          @community <> "/threads/thread-1",
          Jason.encode!(%{nonce: "update-1", locked: true})
        )
      end)

    answer(
      %{
        "op" => "forum_update",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "update-1",
        "locked" => true
      },
      %{ok: false, error: "not_found"}
    )

    assert Task.await(task).status == 404
  end

  test "forum routes reject malformed query and worker responses before returning data" do
    token = random()

    for query <- [
          "limit=0",
          "visibility=secret",
          "visibility=",
          "visibility=public&visibility=private"
        ] do
      assert get(auth(token), @community <> "/forums/help/threads?" <> query).status == 400
    end

    refute_received { :"$gen_call", _, _ }

    task =
      Task.async(fn ->
        get(auth(token), @community <> "/forums/help/threads")
      end)

    answer(
      %{"op" => "forum_list", "session" => sha(token), "channel" => "help"},
      %{threads: [%{"unexpected" => true}], nextCursor: nil, replay: false}
    )

    assert Task.await(task).status == 503

    for body <- [
          %{nonce: "n", pinned: true, bogus: true},
          %{nonce: "n", locked: "yes"},
          %{nonce: "n"}
        ] do
      assert patch(auth(token), @community <> "/threads/thread-1", Jason.encode!(body)).status ==
               422
    end

    for path <- [
          @community <> "/threads/thread-0",
          @community <> "/threads/thread-9223372036854775808"
        ] do
      assert patch(auth(token), path, Jason.encode!(%{nonce: "n", locked: true})).status == 404
      assert get(auth(token), path).status == 404
    end

    refute_received {:"$gen_call", _, _}
  end

  test "forum list and detail responses bind channel, starter, order and canonical data" do
    member = "m_" <> random()
    other = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    reply = %{
      "id" => "fmsg-3",
      "authorId" => member,
      "content" => "A reply",
      "createdAt" => "2026-01-02T03:05:00.000Z"
    }

    list_command = %{"op" => "forum_list", "session" => sha(token), "channel" => "help"}

    bad_list = fn entries, cursor ->
      task =
        Task.async(fn -> get(auth(token), @community <> "/forums/help/threads") end)

      answer(list_command, %{threads: entries, nextCursor: cursor, replay: false})
      assert Task.await(task).status == 503
    end

    good_entry = %{thread: thread, starter: starter}
    bad_list.([%{thread: %{thread | "channelId" => "other"}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "archived" => true}, starter: starter}], nil)
    bad_list.([%{thread: thread, starter: %{starter | "id" => "fmsg-9"}}], nil)
    bad_list.([%{thread: thread, starter: %{starter | "authorId" => other}}], nil)
    bad_list.([%{thread: thread, starter: %{starter | "createdAt" => "2026-01-02T03:04:06.000Z"}}], nil)
    bad_list.([good_entry, good_entry], nil)
    bad_list.([%{thread: %{thread | "tags" => ["bug", "bug"]}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "activityAt" => "2026-01-02T03:04:04.000Z"}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "activityAt" => "2026-13-40T99:99:99.000Z"}, starter: starter}], nil)
    bad_list.([%{thread: Map.delete(thread, "visibility"), starter: starter}], nil)
    bad_list.([%{thread: %{thread | "visibility" => "secret"}, starter: starter}], nil)
    bad_list.([%{thread: %{thread | "visibility" => "private"}, starter: starter}], nil)
    bad_list.([good_entry], "not-a-cursor")
    bad_list.([good_entry], "VFC1.abcd")
    bad_list.([good_entry], "vfc1." <> String.duplicate("a", 1024))
    bad_list.([good_entry], "vfc1.0000")
    bad_list.([], "vfc1.0000")

    task = Task.async(fn -> get(auth(token), @community <> "/forums/help/threads") end)
    answer(list_command, %{threads: [good_entry], nextCursor: nil, replay: false})

    assert Task.await(task) |> json_response(200) == %{
             "threads" => [%{"thread" => thread, "starter" => starter}],
             "nextCursor" => nil
           }

    detail_command = %{"op" => "forum_thread", "session" => sha(token), "thread" => "thread-1"}

    bad_detail = fn detail ->
      task = Task.async(fn -> get(auth(token), @community <> "/threads/thread-1") end)
      answer(detail_command, detail)
      assert Task.await(task).status == 503
    end

    bad_detail.(%{thread: %{thread | "id" => "thread-2"}, messages: [starter, reply]})
    bad_detail.(%{thread: thread, messages: [reply]})
    bad_detail.(%{thread: thread, messages: [%{starter | "authorId" => other}, reply]})
    bad_detail.(%{thread: thread, messages: [%{starter | "createdAt" => "2026-01-02T03:04:06.000Z"}, reply]})
    bad_detail.(%{thread: thread, messages: [starter, %{reply | "id" => "fmsg-2"}]})
    bad_detail.(%{thread: thread, messages: [starter, %{reply | "id" => "fmsg-1"}, reply]})
    bad_detail.(%{thread: thread, messages: [starter, reply, %{reply | "id" => "fmsg-3"}]})
    bad_detail.(%{thread: %{thread | "createdAt" => "2026-13-40T99:99:99.000Z"}, messages: [starter, reply]})
    bad_detail.(%{thread: Map.delete(thread, "visibility"), messages: [starter, reply]})
    bad_detail.(%{thread: %{thread | "visibility" => "secret"}, messages: [starter, reply]})
    bad_detail.(%{thread: Map.put(thread, "extra", true), messages: [starter, reply]})

    task = Task.async(fn -> get(auth(token), @community <> "/threads/thread-1") end)
    answer(detail_command, %{thread: thread, messages: [starter, reply]})

    assert Task.await(task) |> json_response(200) == %{
             "thread" => thread,
             "messages" => [starter, reply]
           }

    private_thread = %{thread | "visibility" => "private"}

    task = Task.async(fn -> get(auth(token), @community <> "/threads/thread-1") end)
    answer(detail_command, %{thread: private_thread, messages: [starter, reply]})

    assert Task.await(task) |> json_response(200) == %{
             "thread" => private_thread,
             "messages" => [starter, reply]
           }
  end

  test "forum list pages stay within the requested limit and cursor bounds" do
    member = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    first = %{thread: thread, starter: starter}

    second = %{
      thread: %{thread | "id" => "thread-2", "starterId" => "fmsg-4"},
      starter: %{starter | "id" => "fmsg-4"}
    }

    command = %{
      "op" => "forum_list",
      "session" => sha(token),
      "channel" => "help",
      "limit" => 1
    }

    bad = fn entries, cursor ->
      task =
        Task.async(fn -> get(auth(token), @community <> "/forums/help/threads?limit=1") end)

      answer(command, %{threads: entries, nextCursor: cursor, replay: false})
      assert Task.await(task).status == 503
    end

    # A cursor-free page may not exceed the requested limit.
    bad.([first, second], nil)

    # A non-nil cursor requires a full page of `limit` entries.
    bad.([], "vfc1." <> String.duplicate("0", 46))

    # Worker cursors are vfc1 tokens with even-length lowercase hex. Current
    # cursors have a 14-byte header (46..592 payload hex characters); legacy
    # cursors omit the flags byte and start at 44.
    for cursor <- [
          "not-a-cursor",
          "VFC1." <> String.duplicate("0", 46),
          "vfc1.0000",
          "vfc1." <> String.duplicate("0", 42),
          "vfc1." <> String.duplicate("0", 45),
          "vfc1." <> String.duplicate("0", 47),
          "vfc1." <> String.duplicate("g", 46),
          "vfc1." <> String.duplicate("0", 594)
        ] do
      bad.([first], cursor)
    end

    minimum = forum_cursor("a", "thread-1")
    legacy_minimum = forum_cursor("a", "thread-1", legacy: true)
    valid = forum_cursor("help", "thread-1")
    private_archived = forum_cursor("help", "thread-1", archived: true, private: true)

    maximum =
      forum_cursor(String.duplicate("c", 128), "thread-9223372036854775807",
        tag: String.duplicate("t", 128)
      )

    assert byte_size(minimum) == 51
    assert byte_size(legacy_minimum) == 49
    assert byte_size(valid) == 57
    assert byte_size(private_archived) == 57
    assert byte_size(maximum) == 597

    for cursor <- [minimum, legacy_minimum, valid, private_archived, maximum] do
      task =
        Task.async(fn -> get(auth(token), @community <> "/forums/help/threads?limit=1") end)

      answer(command, %{threads: [first], nextCursor: cursor, replay: false})

      assert Task.await(task) |> json_response(200) == %{
               "threads" => [%{"thread" => thread, "starter" => starter}],
               "nextCursor" => cursor
             }
    end
  end

  test "forum list forwards the archived filter and binds archived state" do
    member = "m_" <> random()
    token = random()

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    archived_thread = %{thread | "archived" => true}

    for value <- ["yes", "1", "TRUE", ""] do
      assert get(auth(token), @community <> "/forums/help/threads?archived=" <> value).status ==
               400
    end

    assert get(auth(token), @community <> "/forums/help/threads?archived=true&archived=false").status ==
             400

    refute_received {:"$gen_call", _, _}

    task =
      Task.async(fn -> get(auth(token), @community <> "/forums/help/threads?archived=true") end)

    answer(
      %{
        "op" => "forum_list",
        "session" => sha(token),
        "channel" => "help",
        "archived" => true
      },
      %{threads: [%{thread: archived_thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(task) |> json_response(200) == %{
             "threads" => [%{"thread" => archived_thread, "starter" => starter}],
             "nextCursor" => nil
           }

    # Open lists never accept archived entries; archived lists never accept open ones.
    for {path, command, reply} <- [
          {
            "/forums/help/threads",
            %{"op" => "forum_list", "session" => sha(token), "channel" => "help"},
            %{
              threads: [%{thread: archived_thread, starter: starter}],
              nextCursor: nil,
              replay: false
            }
          },
          {
            "/forums/help/threads?archived=true",
            %{
              "op" => "forum_list",
              "session" => sha(token),
              "channel" => "help",
              "archived" => true
            },
            %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
          }
        ] do
      task = Task.async(fn -> get(auth(token), @community <> path) end)
      answer(command, reply)
      assert Task.await(task).status == 503
    end

    task =
      Task.async(fn -> get(auth(token), @community <> "/forums/help/threads?archived=false") end)

    answer(
      %{
        "op" => "forum_list",
        "session" => sha(token),
        "channel" => "help",
        "archived" => false
      },
      %{threads: [%{thread: thread, starter: starter}], nextCursor: nil, replay: false}
    )

    assert Task.await(task) |> json_response(200) == %{
             "threads" => [%{"thread" => thread, "starter" => starter}],
             "nextCursor" => nil
           }
  end

  test "forum mutation acknowledgements must match the authenticated command" do
    member = "m_" <> random()
    other = "m_" <> random()
    token = random()
    session = sha(token)

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    reply = %{
      "id" => "fmsg-3",
      "authorId" => member,
      "content" => "A reply",
      "createdAt" => "2026-01-02T03:05:00.000Z"
    }

    post_body = %{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"}

    post_command = %{
      "op" => "forum_post",
      "session" => session,
      "channel" => "help",
      "nonce" => "post-1",
      "title" => "A bug",
      "tags" => ["bug"],
      "content" => "Details"
    }

    bad_post = fn response ->
      task =
        Task.async(fn ->
          post(auth(token), @community <> "/forums/help/threads", Jason.encode!(post_body))
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))
      answer(post_command, response)
      assert Task.await(task).status == 503
    end

    bad_post.(%{thread: %{thread | "channelId" => "other"}, starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "title" => "Changed"}, starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "tags" => ["question"]}, starter: starter, replay: false})
    bad_post.(%{thread: thread, starter: %{starter | "content" => "Changed"}, replay: false})
    bad_post.(%{thread: %{thread | "authorId" => other}, starter: %{starter | "authorId" => other}, replay: false})
    bad_post.(%{thread: thread, starter: %{starter | "createdAt" => "2026-01-02T03:04:06.000Z"}, replay: false})
    bad_post.(%{thread: Map.delete(thread, "visibility"), starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "visibility" => "private"}, starter: starter, replay: false})
    bad_post.(%{thread: %{thread | "visibility" => "secret"}, starter: starter, replay: false})

    task =
      Task.async(fn ->
        post(auth(token), @community <> "/forums/help/threads", Jason.encode!(post_body))
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(post_command, %{thread: thread, starter: starter, replay: false})

    assert Task.await(task) |> json_response(200) == %{"thread" => thread, "starter" => starter}

    reply_body = %{nonce: "reply-1", content: "A reply"}

    reply_command = %{
      "op" => "forum_reply",
      "session" => session,
      "thread" => "thread-1",
      "nonce" => "reply-1",
      "content" => "A reply"
    }

    bad_reply = fn response ->
      task =
        Task.async(fn ->
          post(
            auth(token),
            @community <> "/threads/thread-1/messages",
            Jason.encode!(reply_body)
          )
        end)

      answer(%{"op" => "auth", "session" => session}, active(member))
      answer(reply_command, response)
      assert Task.await(task).status == 503
    end

    bad_reply.(%{thread: %{thread | "id" => "thread-2"}, message: reply, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "authorId" => other}, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "content" => "Changed"}, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "id" => "fmsg-2"}, replay: false})
    bad_reply.(%{thread: thread, message: %{reply | "id" => "fmsg-1"}, replay: false})
    bad_reply.(%{thread: Map.delete(thread, "visibility"), message: reply, replay: false})

    task =
      Task.async(fn ->
        post(
          auth(token),
          @community <> "/threads/thread-1/messages",
          Jason.encode!(reply_body)
        )
      end)

    answer(%{"op" => "auth", "session" => session}, active(member))
    answer(reply_command, %{thread: thread, message: reply, replay: false})

    assert Task.await(task) |> json_response(200) == %{"thread" => thread, "message" => reply}

    update_command = %{
      "op" => "forum_update",
      "session" => session,
      "thread" => "thread-1",
      "nonce" => "update-1",
      "locked" => true
    }

    bad_update = fn response ->
      task =
        Task.async(fn ->
          patch(
            auth(token),
            @community <> "/threads/thread-1",
            Jason.encode!(%{nonce: "update-1", locked: true})
          )
        end)

      answer(update_command, response)
      assert Task.await(task).status == 503
    end

    bad_update.(%{thread: thread, replay: false})
    bad_update.(%{thread: %{thread | "id" => "thread-2", "locked" => true}, replay: false})
    bad_update.(%{thread: %{thread | "locked" => true, "activityAt" => "2026-01-02T03:04:04.000Z"}, replay: false})
    bad_update.(%{thread: %{thread | "locked" => true}, replay: false, extra: true})
    bad_update.(%{thread: Map.delete(thread, "visibility"), replay: false})

    updated = %{thread | "locked" => true}

    task =
      Task.async(fn ->
        patch(
          auth(token),
          @community <> "/threads/thread-1",
          Jason.encode!(%{nonce: "update-1", locked: true})
        )
      end)

    answer(update_command, %{thread: updated, replay: false})
    assert Task.await(task) |> json_response(200) == %{"thread" => updated}
  end

  test "channel directory projects forum metadata without inventing a latest message" do
    member = "m_" <> random()
    token = random()

    help = %{
      id: "help",
      name: "Help",
      type: "forum",
      parentId: nil,
      position: 1,
      topic: "Questions",
      slowmode: 0,
      canSend: false,
      canPost: true,
      canModerate: false,
      forum: %{
        guidelines: "Read the guidelines before posting.",
        tags: [
          %{id: "bug", name: "Bug", required: true, restricted: false},
          %{id: "verified", name: "Verified", required: false, restricted: true}
        ]
      }
    }

    task = Task.async(fn -> get(auth(token), @community <> "/channels") end)
    {from, params} = command()
    assert params == %{"op" => "channels", "session" => sha(token)}

    respond(from, %{
      revision: 4,
      channels: [
        %{
          id: "general",
          name: "general",
          type: "text",
          parentId: nil,
          position: 0,
          topic: nil,
          slowmode: 0,
          canSend: true
        },
        help
      ]
    })

    {history_from, history_params} = command()

    assert history_params == %{
             "op" => "history",
             "channel" => "general",
             "session" => sha(token)
           }

    message = %{
      "id" => "msg-2",
      "authorId" => member,
      "content" => "Recent message",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    respond(history_from, %{members: [member], messages: [message]})

    assert Task.await(task) |> json_response(200) == %{
             "catalogRevision" => 4,
             "channels" => [
               %{
                 "id" => "general",
                 "name" => "general",
                 "category" => "Text channels",
                 "topic" => "",
                 "type" => "text",
                 "slowmode" => 0,
                 "canSend" => true,
                 "latestMessageId" => "msg-2"
               },
               %{
                 "id" => "help",
                 "name" => "Help",
                 "category" => "Text channels",
                 "topic" => "Questions",
                 "type" => "forum",
                 "slowmode" => 0,
                 "canSend" => false,
                 "canPost" => true,
                 "canModerate" => false,
                 "forum" => %{
                   "guidelines" => "Read the guidelines before posting.",
                   "tags" => [
                     %{"id" => "bug", "name" => "Bug", "required" => true, "restricted" => false},
                     %{"id" => "verified", "name" => "Verified", "required" => false, "restricted" => true}
                   ]
                 }
               }
             ],
             "members" => [
               %{
                 "id" => member,
                 "name" => "Member " <> binary_part(member, 2, 8),
                 "role" => "Members",
                 "color" => "#C0C5CE"
               }
             ]
           }
  end

  test "voice channel directory preserves separate connect and speak capabilities" do
    token = random()
    general = %{
      "id" => "general",
      "name" => "general",
      "type" => "text",
      "parentId" => nil,
      "position" => 0,
      "topic" => nil,
      "slowmode" => 0,
      "canSend" => true
    }
    voice = %{
      "id" => "voice",
      "name" => "Voice",
      "type" => "voice",
      "parentId" => nil,
      "position" => 1,
      "topic" => "Audio room",
      "slowmode" => 0,
      "canSend" => false,
      "canConnect" => true,
      "canSpeak" => false
    }

    task = Task.async(fn -> get(auth(token), @community <> "/channels") end)
    {from, params} = command()
    assert params == %{"op" => "channels", "session" => sha(token)}
    respond(from, %{revision: 4, channels: [general, voice]})
    {history_from, history_params} = command()
    assert history_params == %{"op" => "history", "channel" => "general", "session" => sha(token)}
    respond(history_from, %{members: [], messages: []})

    assert Task.await(task) |> json_response(200) == %{
             "catalogRevision" => 4,
             "channels" => [
               %{
                 "id" => "general",
                 "name" => "general",
                 "category" => "Text channels",
                 "topic" => "",
                 "type" => "text",
                 "slowmode" => 0,
                 "canSend" => true
               },
               %{
                 "id" => "voice",
                 "name" => "Voice",
                 "category" => "Text channels",
                 "topic" => "Audio room",
                 "type" => "voice",
                 "slowmode" => 0,
                 "canSend" => false,
                 "canConnect" => true,
                 "canSpeak" => false
               }
             ],
             "members" => []
           }
  end

  test "forum channel directory rejects malformed worker metadata" do
    token = random()
    tag = %{"id" => "bug", "name" => "Bug", "required" => false, "restricted" => false}
    forum = %{"guidelines" => "Read before posting.", "tags" => [tag]}

    text = %{
      "id" => "general",
      "name" => "general",
      "type" => "text",
      "parentId" => nil,
      "position" => 0,
      "topic" => nil,
      "slowmode" => 0,
      "canSend" => true
    }

    help = %{
      "id" => "help",
      "name" => "Help",
      "type" => "forum",
      "parentId" => nil,
      "position" => 1,
      "topic" => nil,
      "slowmode" => 0,
      "canSend" => false,
      "canPost" => true,
      "canModerate" => false,
      "forum" => forum
    }

    invalid = [
      [text, Map.delete(help, "canPost")],
      [text, Map.delete(help, "canModerate")],
      [text, Map.put(help, "canPost", "yes")],
      [text, Map.put(help, "canModerate", nil)],
      [text, Map.put(help, "canSend", true)],
      [text, Map.put(help, "latestMessageId", "msg-1")],
      [text, Map.delete(help, "forum")],
      [text, Map.put(help, "forum", Map.delete(forum, "guidelines"))],
      [text, Map.put(help, "forum", Map.put(forum, "extra", true))],
      [
        text,
        Map.put(help, "forum", %{forum | "tags" => [%{"id" => "bug", "name" => "Bug", "required" => false}]})
      ],
      [
        text,
        Map.put(help, "forum", %{forum | "tags" => [%{tag | "required" => true, "restricted" => true}]})
      ],
      [
        text,
        Map.put(help, "forum", %{forum | "tags" => [tag, %{tag | "name" => "Other"}]})
      ],
      [
        text,
        Map.put(help, "forum", %{forum | "tags" => [tag, %{tag | "id" => "other", "name" => "  bUg "}]})
      ],
      [
        text,
        Map.put(help, "forum", %{forum | "tags" => [tag, %{tag | "id" => "other", "name" => String.duplicate("x", 41)}]})
      ],
      [text, Map.put(help, "forum", %{forum | "tags" => []})],
      [text, Map.put(help, "forum", %{forum | "guidelines" => "   "})],
      [text, Map.put(help, "forum", %{forum | "guidelines" => "bad" <> <<0x202E::utf8>> <> "text"})],
      [Map.put(text, "forum", forum), help]
    ]

    for channels <- invalid do
      task = Task.async(fn -> get(auth(token), @community <> "/channels") end)
      {from, params} = command()
      assert params == %{"op" => "channels", "session" => sha(token)}
      respond(from, %{revision: 4, channels: channels})
      assert Task.await(task).status == 503
    end

    refute_received {:"$gen_call", _, _}
  end

  test "owner channel replacement validates forum metadata and nested duplicate keys" do
    token = random()
    path = @community <> "/channels"

    forum = %{
      "guidelines" => "Read the guidelines before posting.",
      "tags" => [%{"id" => "bug", "name" => "Bug", "required" => false, "restricted" => false}]
    }

    channel = %{
      "id" => "help",
      "name" => "Help",
      "type" => "forum",
      "parentId" => nil,
      "position" => 0,
      "topic" => nil,
      "slowmode" => 0,
      "permissionsMode" => "custom",
      "overwrites" => [],
      "forum" => forum
    }

    task =
      Task.async(fn ->
        put(auth(token), path, Jason.encode!(%{revision: 4, channels: [channel]}))
      end)

    {from, params} = command()

    assert params == %{
             "op" => "replace_channels",
             "revision" => 4,
             "session" => sha(token),
             "channels" => [channel]
           }

    respond(from, %{revision: 5})
    assert Task.await(task) |> json_response(200) == %{"revision" => 5}

    for invalid <- [
          %{channel | "type" => "text"},
          %{channel | "forum" => %{forum | "guidelines" => "  "}},
          %{channel | "forum" => %{forum | "tags" => []}},
          %{
            channel
            | "forum" => %{
                forum
                | "tags" => [
                    %{"id" => "bug", "name" => "Bug", "required" => true, "restricted" => true}
                  ]
              }
          }
        ] do
      assert put(auth(token), path, Jason.encode!(%{revision: 4, channels: [invalid]})).status ==
               422
    end

    duplicate_forum =
      ~s({"revision":4,"channels":[{"id":"help","name":"Help","type":"forum","parentId":null,"position":0,"topic":null,"slowmode":0,"forum":{"guidelines":"First","guidelines":"Second","tags":[{"id":"bug","name":"Bug","required":false,"restricted":false}]}}]})

    duplicate_tag =
      ~s({"revision":4,"channels":[{"id":"help","name":"Help","type":"forum","parentId":null,"position":0,"topic":null,"slowmode":0,"forum":{"guidelines":"First","tags":[{"id":"bug","name":"Bug","required":false,"required":true,"restricted":false}]}}]})

    for body <- [duplicate_forum, duplicate_tag] do
      assert put(auth(token), path, body).status == 400
    end

    refute_received {:"$gen_call", _, _}
  end

  test "owner channel replacement accepts emoji newer than the OTP Unicode tables" do
    token = random()

    forum = %{
      guidelines: "Be kind \u{1FAE0}",
      tags: [%{id: "new", name: "\u{1F972} \u{1FAE9}", required: false, restricted: false}]
    }

    channel = %{
      id: "help",
      name: "help",
      type: "forum",
      parentId: nil,
      position: 0,
      topic: nil,
      slowmode: 0,
      forum: forum
    }

    task =
      Task.async(fn ->
        put(
          auth(token),
          @community <> "/channels",
          Jason.encode!(%{revision: 0, channels: [channel]})
        )
      end)

    {from, %{"op" => "replace_channels"}} = command()
    respond(from, %{revision: 1})
    assert json_response(Task.await(task), 200) == %{"revision" => 1}
  end

  test "forum mutations publish catalog invalidation only after validated worker responses" do
    member = "m_" <> random()
    token = random()
    session = sha(token)

    thread = %{
      "id" => "thread-1",
      "channelId" => "help",
      "title" => "A bug",
      "authorId" => member,
      "tags" => ["bug"],
      "starterId" => "fmsg-2",
      "pinned" => false,
      "locked" => false,
      "archived" => false,
      "visibility" => "public",
      "createdAt" => "2026-01-02T03:04:05.000Z",
      "activityAt" => "2026-01-02T03:04:05.000Z"
    }

    starter = %{
      "id" => "fmsg-2",
      "authorId" => member,
      "content" => "Details",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    reply = %{
      "id" => "fmsg-3",
      "authorId" => member,
      "content" => "A reply",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    {:ok, [%{epoch: epoch, seq: seq}], _} = LiveFeed.subscribe_catalog(@origin, @id, nil)

    invalid_post = Task.async(fn ->
      post(
        auth(token),
        @community <> "/forums/help/threads",
        Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: "no"}
    )

    assert Task.await(invalid_post).status == 503

    invalid_reply = Task.async(fn ->
      post(
        auth(token),
        @community <> "/threads/thread-1/messages",
        Jason.encode!(%{nonce: "reply-1", content: "A reply"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_reply",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "reply-1",
        "content" => "A reply"
      },
      %{thread: thread, message: %{reply | "id" => "msg-3"}, replay: false}
    )

    assert Task.await(invalid_reply).status == 503

    invalid_update = Task.async(fn ->
      patch(
        auth(token),
        @community <> "/threads/thread-1",
        Jason.encode!(%{nonce: "update-1", locked: true})
      )
    end)

    answer(
      %{
        "op" => "forum_update",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "update-1",
        "locked" => true
      },
      %{thread: %{thread | "locked" => "yes"}, replay: false}
    )

    assert Task.await(invalid_update).status == 503
    refute_receive {:live, _}

    post_task = Task.async(fn ->
      post(
        auth(token),
        @community <> "/forums/help/threads",
        Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: false}
    )

    assert Task.await(post_task) |> json_response(200) == %{"thread" => thread, "starter" => starter}
    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next}}
    assert next == seq + 1

    replay_task = Task.async(fn ->
      post(
        auth(token),
        @community <> "/forums/help/threads",
        Jason.encode!(%{nonce: "post-1", title: "A bug", tags: ["bug"], content: "Details"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_post",
        "session" => session,
        "channel" => "help",
        "nonce" => "post-1",
        "title" => "A bug",
        "tags" => ["bug"],
        "content" => "Details"
      },
      %{thread: thread, starter: starter, replay: true}
    )

    assert Task.await(replay_task) |> json_response(200) ==
             %{"thread" => thread, "starter" => starter}

    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next2}}
    assert next2 == next + 1

    reply_task = Task.async(fn ->
      post(
        auth(token),
        @community <> "/threads/thread-1/messages",
        Jason.encode!(%{nonce: "reply-1", content: "A reply"})
      )
    end)

    answer(%{"op" => "auth", "session" => session}, active(member))

    answer(
      %{
        "op" => "forum_reply",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "reply-1",
        "content" => "A reply"
      },
      %{thread: thread, message: reply, replay: false}
    )

    assert Task.await(reply_task) |> json_response(200) ==
             %{"thread" => thread, "message" => reply}

    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next3}}
    assert next3 == next2 + 1

    updated = %{thread | "locked" => true}

    update_task = Task.async(fn ->
      patch(
        auth(token),
        @community <> "/threads/thread-1",
        Jason.encode!(%{nonce: "update-1", locked: true})
      )
    end)

    answer(
      %{
        "op" => "forum_update",
        "session" => session,
        "thread" => "thread-1",
        "nonce" => "update-1",
        "locked" => true
      },
      %{thread: updated, replay: false}
    )

    assert Task.await(update_task) |> json_response(200) == %{"thread" => updated}
    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next4}}
    assert next4 == next3 + 1
  end

  test "the configured operator must match; a scope mismatch is not a healthy member service" do
    missing = request() |> delete_req_header("x-forwarded-proto")
    assert get(missing, @community).status == 404
    assert get(request(), "https://elsewhere.test" <> @community).status == 404

    assert %{"origin" => @origin, "communities" => %{"retro" => @id}} =
             get(request(), "/.well-known/communities") |> json_response(200)

    health = Task.async(fn -> get(build_conn(), "/health") end)
    answer(%{"op" => "ping"}, %{origin: "https://other.test", communityId: @id, direct: true})
    assert Task.await(health).status == 503

    metadata = Task.async(fn -> get(request(), @community) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: @id, direct: false})

    answer(%{"op" => "settings"}, %{
      name: "Retro Games",
      branding: %{
        version: 1,
        description: "A community for classic games, hardware and high scores.",
        icon: nil
      }
    })

    assert Task.await(metadata) |> json_response(200) ==
             %{
               "id" => @id,
               "name" => "Retro Games",
               "branding" => %{
                 "version" => 1,
                 "description" => "A community for classic games, hardware and high scores."
               },
               "membership" => %{"version" => 1, "direct" => false}
             }
  end

  test "settings accepts the worker's omitted nullable branding fields" do
    metadata = Task.async(fn -> get(request(), @community) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: @id, direct: true})
    answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})

    assert Task.await(metadata) |> json_response(200) == %{
             "id" => @id,
             "name" => "Retro Games",
             "branding" => %{"version" => 1},
             "membership" => %{"version" => 1, "direct" => true}
           }
  end

  test "signed login is one operation, explicit admission another; two identities keep authorship",
       %{private: key} do
    alice = "m_" <> random()
    bob = "m_" <> random()
    a = join(key, alice)
    b = join(key, bob)
    refute a == b

    first = send_message(alice, a, "hello from Alice", "msg-1")
    second = send_message(bob, b, "hello from Bob", "msg-2")
    history = %{members: [alice, bob], messages: [first, second]}

    for token <- [a, b] do
      command = %{"op" => "history", "channel" => "general", "session" => sha(token)}
      task = Task.async(fn -> get(auth(token), @messages) end)
      answer(command, history)
      assert Task.await(task) |> json_response(200) == [first, second]

      task = Task.async(fn -> get(auth(token), @community <> "/channels") end)

      answer(%{"op" => "channels", "session" => sha(token)}, %{
        revision: 0,
        channels: [
          %{
            id: "general",
            name: "general",
            type: "text",
            parentId: nil,
            position: 0,
            topic: nil,
            slowmode: 0
          }
        ]
      })

      answer(command, history)

      assert %{
               "catalogRevision" => 0,
               "channels" => [%{"id" => "general", "latestMessageId" => "msg-2"}],
               "members" => [%{"id" => ^alice}, %{"id" => ^bob}]
             } =
               Task.await(task) |> json_response(200)
    end

    for {path, op} <- [{"/membership/session", "revoke"}, {"/membership", "leave"}] do
      task = Task.async(fn -> delete(auth(a), @community <> path) end)
      answer(%{"op" => op, "session" => sha(a)}, %{})
      assert Task.await(task).status == 204
    end
  end

  test "community metadata comes from the scoped worker settings row" do
    task = Task.async(fn -> get(request(), @community) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: @id, direct: true})

    answer(%{"op" => "settings"}, %{
      name: "Scoped Games",
      branding: %{
        version: 1,
        description: "Stored description",
        icon: "https://intercord.test/icon.png"
      }
    })

    assert Task.await(task) |> json_response(200) == %{
             "id" => @id,
             "name" => "Scoped Games",
             "branding" => %{
               "version" => 1,
               "description" => "Stored description",
               "icon" => "https://intercord.test/icon.png"
             },
             "membership" => %{"version" => 1, "direct" => true}
           }
  end

  test "a valid invite admits an eligible member when direct joining is disabled",
       %{private: key} do
    metadata_task = Task.async(fn -> get(request(), @community) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: @id, direct: false})

    answer(%{"op" => "settings"}, %{
      name: "Retro Games",
      branding: %{
        version: 1,
        description: "A community for classic games, hardware and high scores.",
        icon: nil
      }
    })

    assert %{"membership" => %{"direct" => false}} = json_response(Task.await(metadata_task), 200)

    member = "m_" <> random()
    invite = random()
    proof = issue(key, member)
    offer_task = Task.async(fn -> resume(proof.token) end)
    {offer_from, resume_command} = command()

    assert resume_command == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => proof.discord_id,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => resume_command["session"]
           }

    respond(offer_from, %{member: member, active: false, revision: 0})

    offered = json_response(Task.await(offer_task), 200)

    assert %{
             "state" => "inactive",
             "admission" => offer,
             "member_id" => ^member,
             "revision" => 0
           } = offered

    refute Map.has_key?(offered, "credential")

    body = Jason.encode!(%{admission: offer, revision: 0, invite: invite})
    join_task = Task.async(fn -> post(request(), @community <> "/membership/join", body) end)
    {join_from, join_command} = command()
    session = Map.fetch!(join_command, "session")

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "discord_id" => proof.discord_id,
             "invite" => sha(invite),
             "revision" => 0,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, "icp2", 0, proof.jti]),
             "session" => session
           }

    respond(join_from, active(member))
    grant(Task.await(join_task), member, session)
  end

  test "canonical Discord ID stays bound from resume through the signed offer into join",
       %{private: key} do
    member = "m_" <> random()
    canonical = "18446744073709551615"
    proof = issue(key, member, discord_id: canonical)
    task = Task.async(fn -> resume(proof.token) end)
    {from, command} = command()

    assert command == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => canonical,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => command["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})
    offer = json_response(Task.await(task), 200)["admission"]

    # The signed offer carries the same canonical ID. Changing it invalidates
    # the offer, and a client supplied ID cannot override the verified value.
    ["ica2", payload, signature] = String.split(offer, ".")
    assert length(String.split(offer, ".")) == 3

    [member_claim, old_id | rest] =
      payload |> Base.url_decode64!(padding: false) |> Jason.decode!()

    assert old_id == canonical
    assert length(rest) == 4
    tampered_payload = Jason.encode!([member_claim, "18446744073709551614" | rest]) |> encode()
    tampered = Enum.join(["ica2", tampered_payload, signature], ".")

    assert post(
             request(),
             @community <> "/membership/join",
             Jason.encode!(%{admission: tampered, revision: 0})
           ).status == 401

    # Re-labelling the canonical payload as a legacy offer fails closed.
    assert post(
             request(),
             @community <> "/membership/join",
             Jason.encode!(%{
               admission: Enum.join(["ica1", payload, signature], "."),
               revision: 0
             })
           ).status == 401

    assert post(
             request(),
             @community <> "/membership/join",
             Jason.encode!(%{admission: offer, revision: 0, discord_id: "1"})
           ).status == 422

    refute_received {:"$gen_call", _, _}

    task = Task.async(fn -> accept(offer, 0) end)
    {from, join_command} = command()
    session = join_command["session"]

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "discord_id" => canonical,
             "revision" => 0,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, "icp2", 0, proof.jti]),
             "session" => session
           }

    respond(from, active(member))
    grant(Task.await(task), member, session)
  end

  test "pre-#165 icp1 proofs keep unbound semantics and emit exact five-element ica1 offers", %{
    private: key,
    config: config
  } do
    member = "m_" <> random()
    proof = issue_legacy(key, member)
    task = Task.async(fn -> resume(proof.token) end)
    {from, resume_command} = command()

    assert resume_command == %{
             "op" => "resume",
             "member" => member,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, proof.jti]),
             "session" => resume_command["session"]
           }

    refute Map.has_key?(resume_command, "discord_id")
    respond(from, %{member: member, active: false, revision: 0})
    offered = Task.await(task) |> json_response(200)

    assert %{
             "state" => "inactive",
             "member_id" => ^member,
             "revision" => 0,
             "admission" => offer
           } = offered

    assert ["ica1", payload, mac] = String.split(offer, ".")

    assert [^member, jti, issued, expires, 0] =
             payload |> Base.url_decode64!(padding: false) |> Jason.decode!()

    assert jti == proof.jti
    assert issued == proof.issued
    assert expires == proof.expires
    assert byte_size(mac) == 43
    assert mac == encode(offer_mac(config, "ica1.", payload))
    refute mac == encode(offer_mac(config, "ica2.", payload))

    assert MemberProof.accept(config, offer, 0) ==
             {:ok,
              %{
                format: :icp1_unbound,
                member: member,
                jti: proof.jti,
                issued: proof.issued,
                expires: proof.expires
              }}

    # A five-element offer cannot be relabelled or cross-signed as ica2.
    assert MemberProof.accept(config, "ica2." <> payload <> "." <> mac, 0) == {:error, 401}

    assert MemberProof.accept(
             config,
             signed_offer(config, "ica2", "ica2.", [member, jti, issued, expires, 0]),
             0
           ) == {:error, 401}

    task = Task.async(fn -> accept(offer, 0) end)
    {from, join_command} = command()
    session = join_command["session"]

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, proof.jti]),
             "session" => session,
             "revision" => 0
           }

    refute Map.has_key?(join_command, "discord_id")
    respond(from, active(member))
    grant(Task.await(task), member, session)
  end

  test "PR-165-era icp1 proofs stay bound under the original domain and emit six-element ica1 offers",
       %{private: key, config: config} do
    member = "m_" <> random()
    canonical = "18446744073709551615"
    proof = issue_bound(key, member, discord_id: canonical)

    assert {:ok,
            %{
              format: :icp1_bound,
              member: ^member,
              discord_id: ^canonical,
              jti: jti,
              issued: issued,
              expires: expires,
              intent: "join"
            }} = MemberProof.verify(config, proof.token)

    # The nine-claim form is bound to the icp1. prefix and signature domain.
    ["icp1", payload, signature] = String.split(proof.token, ".")
    assert MemberProof.verify(config, "icp2." <> payload <> "." <> signature) == {:error, 401}

    ["icp2", canonical_payload, canonical_signature] =
      String.split(issue(key, member, discord_id: canonical).token, ".")

    assert MemberProof.verify(config, "icp1." <> canonical_payload <> "." <> canonical_signature) ==
             {:error, 401}

    task = Task.async(fn -> resume(proof.token) end)
    {from, resume_command} = command()

    assert resume_command == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => canonical,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, proof.jti]),
             "session" => resume_command["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})
    offered = Task.await(task) |> json_response(200)

    assert %{
             "state" => "inactive",
             "member_id" => ^member,
             "revision" => 0,
             "admission" => offer
           } = offered

    assert ["ica1", offer_payload, mac] = String.split(offer, ".")

    assert [^member, ^canonical, ^jti, ^issued, ^expires, 0] =
             offer_payload |> Base.url_decode64!(padding: false) |> Jason.decode!()

    assert byte_size(mac) == 43
    assert mac == encode(offer_mac(config, "ica1.", offer_payload))
    refute mac == encode(offer_mac(config, "ica2.", offer_payload))

    assert MemberProof.accept(config, offer, 0) ==
             {:ok,
              %{
                format: :icp1_bound,
                member: member,
                discord_id: canonical,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    # Prefixes and MAC domains are not interchangeable.
    assert MemberProof.accept(config, "ica2." <> offer_payload <> "." <> mac, 0) == {:error, 401}

    assert MemberProof.accept(
             config,
             "ica1." <>
               offer_payload <> "." <> encode(offer_mac(config, "ica2.", offer_payload)),
             0
           ) == {:error, 401}

    assert MemberProof.accept(
             config,
             signed_offer(config, "ica2", "ica1.", [member, canonical, jti, issued, expires, 0]),
             0
           ) == {:error, 401}

    task = Task.async(fn -> accept(offer, 0) end)
    {from, join_command} = command()
    session = join_command["session"]

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "discord_id" => canonical,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, proof.jti]),
             "session" => session,
             "revision" => 0
           }

    respond(from, active(member))
    grant(Task.await(task), member, session)
  end

  test "replaying a proof preserves the selected wire format and digest", %{private: key} do
    for proof <- [
          issue(key, "m_" <> random()),
          issue_bound(key, "m_" <> random()),
          issue_legacy(key, "m_" <> random())
        ] do
      member = proof.member

      expected =
        case proof.format do
          :icp2 -> sha(["resume", 0, "icp2", 0, proof.jti])
          format when format in [:icp1_bound, :icp1_unbound] -> sha(["resume", 0, proof.jti])
        end

      task = Task.async(fn -> resume(proof.token) end)
      {from, first} = command()
      assert first["member"] == member
      assert first["proof"] == expected

      if proof.format == :icp1_unbound do
        refute Map.has_key?(first, "discord_id")
      else
        assert first["discord_id"] == proof.discord_id
      end

      respond(from, %{ok: false, error: "denied"})
      assert Task.await(task).status == 403

      task = Task.async(fn -> resume(proof.token) end)
      {from, retry} = command()
      assert retry["proof"] == first["proof"]
      assert retry["member"] == member
      refute retry["session"] == first["session"]

      if proof.format == :icp1_unbound do
        refute Map.has_key?(retry, "discord_id")
      else
        assert retry["discord_id"] == first["discord_id"]
      end

      respond(from, %{ok: false, error: "denied"})
      assert Task.await(task).status == 403
    end
  end

  test "versioned offers retain exact layouts and separate MAC domains", %{config: config} do
    member = "m_" <> random()
    discord = "18446744073709551615"
    now = System.system_time(:millisecond)
    jti = random()
    issued = now - 20
    expires = now + 60_000

    unbound_proof = %{
      intent: "join",
      format: :icp1_unbound,
      member: member,
      jti: jti,
      issued: issued,
      expires: expires
    }

    bound_proof = %{
      intent: "join",
      format: :icp1_bound,
      member: member,
      discord_id: discord,
      jti: jti,
      issued: issued,
      expires: expires
    }

    canonical_proof = %{bound_proof | format: :icp2}

    unbound = MemberProof.offer(config, unbound_proof, 0)
    bound = MemberProof.offer(config, bound_proof, 0)
    canonical = MemberProof.offer(config, canonical_proof, 0)

    assert ["ica1", unbound_payload, unbound_mac] = String.split(unbound, ".")

    assert unbound_payload |> Base.url_decode64!(padding: false) |> Jason.decode!() ==
             [member, jti, issued, expires, 0]

    assert ["ica1", bound_payload, bound_mac] = String.split(bound, ".")

    assert bound_payload |> Base.url_decode64!(padding: false) |> Jason.decode!() ==
             [member, discord, jti, issued, expires, 0]

    assert ["ica2", canonical_payload, canonical_mac] = String.split(canonical, ".")

    assert canonical_payload |> Base.url_decode64!(padding: false) |> Jason.decode!() ==
             [member, discord, jti, issued, expires, 0]

    assert bound_payload == canonical_payload
    assert unbound_mac == encode(offer_mac(config, "ica1.", unbound_payload))
    assert bound_mac == encode(offer_mac(config, "ica1.", bound_payload))
    assert canonical_mac == encode(offer_mac(config, "ica2.", canonical_payload))
    refute bound_mac == canonical_mac

    assert byte_size(unbound_mac) == 43 and byte_size(bound_mac) == 43 and
             byte_size(canonical_mac) == 43

    assert MemberProof.accept(config, unbound, 0) ==
             {:ok,
              %{
                format: :icp1_unbound,
                member: member,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    assert MemberProof.accept(config, bound, 0) ==
             {:ok,
              %{
                format: :icp1_bound,
                member: member,
                discord_id: discord,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    assert MemberProof.accept(config, canonical, 0) ==
             {:ok,
              %{
                format: :icp2,
                member: member,
                discord_id: discord,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    assert MemberProof.accept(config, unbound, 1) == {:error, 401}
    assert MemberProof.accept(config, bound, 1) == {:error, 401}
    assert MemberProof.accept(config, canonical, 1) == {:error, 401}

    noncanonical_payload = noncanonical(canonical_payload)

    noncanonical_payload_offer =
      "ica2." <>
        noncanonical_payload <>
        "." <> encode(offer_mac(config, "ica2.", noncanonical_payload))

    bad_offers = [
      # Exact array length and ordering per wire state.
      signed_offer(config, "ica1", "ica1.", [member, jti, issued, expires]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, issued, expires]),
      signed_offer(config, "ica1", "ica1.", [member, jti, issued, expires, 0, 1]),
      signed_offer(config, "ica1", "ica1.", [discord, member, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, issued, expires, 0, 1]),
      signed_offer(config, "ica2", "ica2.", [member, jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, issued, expires, 0, 1]),
      signed_offer(config, "ica2", "ica2.", [jti, member, discord, issued, expires, 0]),
      # MAC domains and wire prefixes are not interchangeable.
      signed_offer(config, "ica2", "ica1.", [member, discord, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica2.", [member, discord, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica2.", [member, jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica1.", [member, jti, issued, expires, 0]),
      signed_offer(config, "ica3", "ica3.", [member, discord, jti, issued, expires, 0]),
      "ica1." <> canonical_payload <> "." <> canonical_mac,
      "ica2." <> bound_payload <> "." <> bound_mac,
      "ica2." <> unbound_payload <> "." <> unbound_mac,
      "ica1." <> bound_payload <> "." <> encode(offer_mac(config, "ica2.", bound_payload)),
      # Value, lifetime and canonical-encoding checks.
      signed_offer(config, "ica1", "ica1.", [member, "0", jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, "01", jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, 1, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, issued, issued + 120_001, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, now - 60_000, now - 1000, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, now + 20_000, now + 60_000, 0]),
      signed_offer(config, "ica2", "ica2.", [member, "0", jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, "01", jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, 1, jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, issued, issued + 120_001, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, now - 60_000, now - 1000, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, now + 20_000, now + 60_000, 0]),
      unbound <> "=",
      "ica1." <> unbound_payload <> "=." <> unbound_mac,
      "ica1." <> unbound_payload <> "." <> unbound_mac <> "=",
      bound <> "=",
      "ica1." <> bound_payload <> "=." <> bound_mac,
      "ica1." <> bound_payload <> "." <> bound_mac <> "=",
      canonical <> "=",
      "ica2." <> canonical_payload <> "=." <> canonical_mac,
      "ica2." <> canonical_payload <> "." <> canonical_mac <> "=",
      "ica2." <> canonical_payload <> "." <> noncanonical(canonical_mac),
      noncanonical_payload_offer,
      signed_offer_body(
        config,
        "ica1",
        "ica1.",
        " " <> Jason.encode!([member, jti, issued, expires, 0])
      ),
      signed_offer_body(
        config,
        "ica2",
        "ica2.",
        " " <> Jason.encode!([member, discord, jti, issued, expires, 0])
      ),
      "ica2." <> canonical_payload <> "." <> canonical_mac <> ".extra"
    ]

    for offer <- bad_offers do
      assert MemberProof.accept(config, offer, 0) == {:error, 401}
    end

    for invalid <- [
          %{canonical_proof | intent: "resume"},
          %{bound_proof | intent: "resume"},
          %{canonical_proof | discord_id: "01"},
          %{bound_proof | discord_id: "01"},
          Map.delete(canonical_proof, :discord_id),
          Map.delete(bound_proof, :discord_id),
          Map.delete(canonical_proof, :format),
          Map.delete(bound_proof, :format),
          Map.delete(unbound_proof, :format),
          %{bound_proof | format: :icp1_unbound},
          %{unbound_proof | format: :icp1_bound},
          %{unbound_proof | format: :icp2}
        ] do
      assert_raise ArgumentError, fn -> MemberProof.offer(config, invalid, 0) end
    end
  end

  test "canonical Discord ID validator accepts positive uint64 decimal strings only", %{
    config: config
  } do
    assert MemberProof.snowflake?("1")
    assert MemberProof.snowflake?("18446744073709551615")

    now = System.system_time(:millisecond)

    for bad <- [
          nil,
          true,
          1,
          [],
          %{},
          "",
          "0",
          "0810000000000000001",
          "-1",
          "+1",
          " 1",
          "1 ",
          "1a",
          "100000000000000000000",
          "18446744073709551616"
        ] do
      refute MemberProof.snowflake?(bad), "accepted invalid canonical Discord ID #{inspect(bad)}"

      for format <- [:icp1_bound, :icp2] do
        assert_raise ArgumentError, fn ->
          MemberProof.offer(
            config,
            %{
              intent: "join",
              format: format,
              member: "m_" <> random(),
              discord_id: bad,
              jti: random(),
              issued: now - 20,
              expires: now + 60_000
            },
            0
          )
        end
      end

      for {prefix, domain} <- [{"ica1", "ica1."}, {"ica2", "ica2."}] do
        offer =
          signed_offer(
            config,
            prefix,
            domain,
            ["m_" <> random(), bad, random(), now - 20, now + 60_000, 0]
          )

        assert MemberProof.accept(config, offer, 0) == {:error, 401},
               "accepted signed #{prefix} offer with invalid Discord ID #{inspect(bad)}"
      end
    end
  end

  test "ownership transfer forwards only the scoped owner command and validates fields" do
    owner = random()
    target = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    body = Jason.encode!(%{target: target, target_generation: 3, revision: 0})
    task = Task.async(fn -> post(auth(token), @community <> "/ownership/transfer", body) end)
    {from, command} = command()

    assert command == %{
             "op" => "transfer_ownership",
             "session" => sha(token),
             "target" => target,
             "target_generation" => 3,
             "revision" => 0
           }

    respond(from, %{member: target, revision: 1, retry: false})

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => target,
             "revision" => 1,
             "retry" => false
           }

    for invalid <- [
          %{target: owner, target_generation: 0, revision: 0},
          %{target: "guest", target_generation: 1, revision: 0},
          %{target: target, target_generation: 1, revision: 0, extra: true}
        ] do
      assert post(auth(token), @community <> "/ownership/transfer", Jason.encode!(invalid)).status ==
               422
    end
  end

  test "ownership consent accepts only the recipient's exact revision" do
    member = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))

    task =
      Task.async(fn ->
        post(auth(token), @community <> "/ownership/consent", Jason.encode!(%{revision: 2}))
      end)

    {from, command} = command()

    assert command == %{
             "op" => "consent_ownership",
             "session" => sha(token),
             "revision" => 2
           }

    respond(from, %{member: member, generation: 4, revision: 2})

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => member,
             "target_generation" => 4,
             "revision" => 2
           }

    for invalid <- [
          %{},
          %{revision: 0, extra: true},
          %{revision: -1},
          %{revision: 9_007_199_254_740_992}
        ] do
      assert post(auth(token), @community <> "/ownership/consent", Jason.encode!(invalid)).status ==
               422
    end
  end

  test "members read ownership revision while only the owner receives targets" do
    owner = "m_" <> random()
    target = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    task = Task.async(fn -> get(auth(token), @community <> "/ownership") end)
    {from, command} = command()
    assert command == %{"op" => "ownership", "session" => sha(token)}
    respond(from, %{owner: owner, revision: 2, targets: [%{member: target, generation: 4}]})

    assert Task.await(task) |> json_response(200) == %{
             "owner" => owner,
             "revision" => 2,
             "targets" => [%{"member" => target, "generation" => 4}]
           }

    task = Task.async(fn -> get(auth(token), @community <> "/ownership") end)
    {from, command} = command()
    assert command == %{"op" => "ownership", "session" => sha(token)}
    respond(from, %{owner: owner, revision: 2, targets: []})

    assert Task.await(task) |> json_response(200) == %{
             "owner" => owner,
             "revision" => 2,
             "targets" => []
           }

    for invalid <- [
          %{owner: owner, revision: 2, targets: [%{member: owner, generation: 1}]},
          %{owner: owner, revision: 2, targets: [%{member: target, generation: 0}]},
          %{owner: owner, revision: 2, targets: [%{member: target, generation: 1, extra: true}]},
          %{owner: "guest", revision: 2, targets: []}
        ] do
      task = Task.async(fn -> get(auth(token), @community <> "/ownership") end)
      {bad_from, _} = command()
      respond(bad_from, invalid)
      assert Task.await(task).status == 503
    end
  end

  test "roles routes preserve the revisioned worker contract and reject malformed replacement bodies" do
    token = encode(:crypto.strong_rand_bytes(32))
    task = Task.async(fn -> get(auth(token), @community <> "/roles") end)
    {from, params} = command()
    assert params == %{"op" => "roles", "session" => sha(token)}

    respond(from, %{
      revision: 7,
      roles: [%{id: "everyone"}],
      assignments: [],
      channels: [%{id: "general"}],
      effectivePermissions: []
    })

    assert Task.await(task) |> json_response(200) == %{
             "revision" => 7,
             "roles" => [%{"id" => "everyone"}],
             "assignments" => [],
             "channels" => [%{"id" => "general"}],
             "effectivePermissions" => []
           }

    for payload <- [
          Jason.encode!(%{revision: 7, roles: [], assignments: [], channels: []}),
          Jason.encode!(%{revision: 7, roles: [], assignments: [], channels: [%{}, %{}]}),
          Jason.encode!(%{revision: -1, roles: [], assignments: [], channels: [%{}]})
        ] do
      assert put(auth(token), @community <> "/roles", payload).status == 422
      refute_received {:"$gen_call", _, _}
    end
  end

  test "channel catalog routes preserve owner revision and reject malformed entries" do
    token = encode(:crypto.strong_rand_bytes(32))

    catalog = [
      %{
        id: "text",
        name: "Text channels",
        type: "category",
        parentId: nil,
        position: 0,
        topic: nil,
        slowmode: 0
      },
      %{
        id: "general",
        name: "general",
        type: "text",
        parentId: "text",
        position: 1,
        topic: "Chat",
        slowmode: 5
      }
    ]

    task = Task.async(fn -> get(auth(token), @community <> "/channels") end)
    {from, params} = command()
    assert params == %{"op" => "channels", "session" => sha(token)}
    respond(from, %{revision: 4, channels: catalog})
    history_task = command()
    {_history_from, history_params} = history_task
    assert history_params == %{"op" => "history", "channel" => "general", "session" => sha(token)}
    respond(elem(history_task, 0), %{members: [], messages: []})

    assert Task.await(task) |> json_response(200) == %{
             "catalogRevision" => 4,
             "channels" => [
               %{
                 "id" => "general",
                 "name" => "general",
                 "category" => "Text channels",
                 "topic" => "Chat",
                 "type" => "text",
                 "slowmode" => 5
               }
             ],
             "members" => []
           }

    replacement = %{revision: 4, channels: catalog}

    task =
      Task.async(fn ->
        put(auth(token), @community <> "/channels", Jason.encode!(replacement))
      end)

    {from, params} = command()

    assert params == %{
             "op" => "replace_channels",
             "revision" => 4,
             "session" => sha(token),
             "channels" =>
               Enum.map(catalog, fn channel ->
                 Map.new(channel, fn {key, value} -> {Atom.to_string(key), value} end)
               end)
           }

    respond(from, %{revision: 5})
    assert Task.await(task) |> json_response(200) == %{"revision" => 5}

    for invalid <- [
          %{revision: 4, channels: []},
          %{
            revision: 4,
            channels: [
              %{
                id: "general",
                name: "general",
                type: "unknown",
                parentId: nil,
                position: 0,
                topic: nil,
                slowmode: 0
              }
            ]
          },
          %{revision: -1, channels: catalog}
        ] do
      assert put(auth(token), @community <> "/channels", Jason.encode!(invalid)).status == 422
      refute_received {:"$gen_call", _, _}
    end
  end

  test "revoking one session leaves the other member able to send and read", %{private: key} do
    alice = "m_" <> random()
    bob = "m_" <> random()
    a = join(key, alice)
    b = join(key, bob)
    alice_session = sha(a)
    bob_session = sha(b)
    first = send_message(alice, a, "hello from Alice", "msg-1")
    denied = %{ok: false, error: "unauthorized"}

    task = Task.async(fn -> delete(auth(a), @community <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => alice_session}, %{})
    assert Task.await(task).status == 204

    task = Task.async(fn -> get(auth(a), @messages) end)
    answer(%{"op" => "history", "channel" => "general", "session" => alice_session}, denied)
    assert Task.await(task) |> json_response(401) == %{"error" => "Unauthorized"}

    retry = Jason.encode!(%{nonce: "same", content: first["content"]})
    task = Task.async(fn -> post(auth(a), @messages, retry) end)
    answer(%{"op" => "auth", "session" => alice_session}, denied)
    assert Task.await(task) |> json_response(401) == %{"error" => "Unauthorized"}
    refute_received {:"$gen_call", _, _}

    second = send_message(bob, b, "still here from Bob", "msg-2")
    task = Task.async(fn -> get(auth(b), @messages) end)

    answer(%{"op" => "history", "channel" => "general", "session" => bob_session}, %{
      members: [alice, bob],
      messages: [first, second]
    })

    assert Task.await(task) |> json_response(200) == [first, second]
  end

  test "a post denied by storage after successful auth cannot succeed", %{private: key} do
    alice = "m_" <> random()
    bob = "m_" <> random()
    a = join(key, alice)
    b = join(key, bob)
    session = sha(a)
    content = "Alice's pending message"
    payload = Jason.encode!(%{nonce: "pending-a", content: content})
    pending = Task.async(fn -> post(auth(a), @messages, payload) end)
    {from, command} = command()
    assert command == %{"op" => "auth", "session" => session}

    # Hold the positive auth reply until the independent revoke has completed.
    revoke = Task.async(fn -> delete(auth(a), @community <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => session}, %{})
    assert Task.await(revoke).status == 204
    respond(from, active(alice))

    answer(
      %{
        "op" => "post",
        "session" => session,
        "channel" => "general",
        "nonce" => "pending-a",
        "content" => content
      },
      %{ok: false, error: "unauthorized"}
    )

    assert Task.await(pending) |> json_response(401) == %{"error" => "Unauthorized"}
    refute_received {:"$gen_call", _, _}

    sent = send_message(bob, b, "Bob can still send", "msg-1")
    history = Task.async(fn -> get(auth(b), @messages) end)

    answer(%{"op" => "history", "channel" => "general", "session" => sha(b)}, %{
      members: [alice, bob],
      messages: [sent]
    })

    assert Task.await(history) |> json_response(200) == [sent]
  end

  test "nonmember cannot enroll via resume, or turn an invalid session into a post", %{
    private: key
  } do
    member = "m_" <> random()
    proof = issue(key, member, intent: "resume")
    task = Task.async(fn -> resume(proof.token) end)
    {from, params} = command()

    assert params == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => proof.discord_id,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => params["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})
    assert Task.await(task) |> json_response(403) == %{"error" => "Forbidden"}

    invalid = random()
    task = Task.async(fn -> post(auth(invalid), @messages, "not even JSON") end)
    answer(%{"op" => "auth", "session" => sha(invalid)}, %{ok: false, error: "unauthorized"})
    assert Task.await(task).status == 401

    for payload <- [
          Jason.encode!(%{content: "a", nonce: "same", authorId: member}),
          ~s({"content":"a","nonce":"a","nonce":"b"}),
          Jason.encode!(%{content: "a", nonce: "bad value"}),
          Jason.encode!(%{content: String.duplicate("a", 2001), nonce: "same"})
        ] do
      task = Task.async(fn -> post(auth(invalid), @messages, payload) end)
      answer(%{"op" => "auth", "session" => sha(invalid)}, active(member))
      assert Task.await(task).status in [400, 422]
    end

    refute_received {:"$gen_call", _, _}
  end

  test "only the pinned, intended, short-lived, host-local claims may reach storage", %{
    private: key,
    config: config
  } do
    {_, other} = :crypto.generate_key(:eddsa, :ed25519)
    member = "m_" <> random()
    now = System.system_time(:millisecond)
    canonical = proof_claims(member)
    legacy = legacy_claims(member)
    canonical_json = canonical |> Jason.OrderedObject.new() |> Jason.encode!()
    pinned = issue(key, member)
    [prefix, payload, signature] = String.split(pinned.token, ".")

    # Both icp1 layouts and canonical icp2 are valid when their exact claims,
    # prefix and signature domain agree.
    assert {:ok, %{format: :icp1_bound, discord_id: id}} =
             MemberProof.verify(config, sign(key, canonical, "icp1").token)

    assert id == canonical[:discord_id]

    assert {:ok, %{format: :icp1_unbound}} =
             MemberProof.verify(config, issue_legacy(key, member).token)

    assert {:ok, %{format: :icp2, discord_id: ^id}} =
             MemberProof.verify(config, pinned.token)

    for proof <- [
          issue(other, member).token,
          issue(key, member, iss: "https://other.test").token,
          issue(key, member, aud: "https://other.test").token,
          issue(key, member, community_id: "other").token,
          issue(key, member, discord_id: "0").token,
          issue(key, member, discord_id: "0810000000000000001").token,
          issue(key, member, discord_id: "-810000000000000001").token,
          issue(key, member, discord_id: "+810000000000000001").token,
          issue(key, member, discord_id: " 810000000000000001").token,
          issue(key, member, discord_id: "810000000000000001 ").token,
          issue(key, member, discord_id: "81000000000000000a").token,
          issue(key, member, discord_id: "100000000000000000000").token,
          issue(key, member, discord_id: "18446744073709551616").token,
          issue(key, member, discord_id: 810_000_000_000_000_001).token,
          issue(key, member, discord_id: nil).token,
          issue(key, member, discord_id: true).token,
          issue(key, member, discord_id: []).token,
          issue_bound(key, member, discord_id: "0").token,
          issue_bound(key, member, discord_id: "18446744073709551616").token,
          issue_bound(key, member, discord_id: nil).token,
          issue_bound(key, member, discord_id: 810_000_000_000_000_001).token,
          # The three wire states cannot borrow each other's prefix, layout or
          # ordering. The nine-claim icp1-bound form is valid only under icp1.
          sign(key, legacy, "icp2").token,
          sign(key, move(canonical, :discord_id, 4), "icp2").token,
          sign(key, move(canonical, :discord_id, 4), "icp1").token,
          sign(key, move(legacy, :sub, 2), "icp1").token,
          sign(key, proof_claims(member, omit: :discord_id), "icp2").token,
          sign(key, legacy_claims(member, omit: :jti), "icp1").token,
          sign(key, proof_claims(member, extra: "discard"), "icp2").token,
          sign(key, proof_claims(member, extra: "discard"), "icp1").token,
          sign(key, legacy_claims(member, extra: "discard"), "icp1").token,
          # Signature domains and wire prefixes are distinct.
          sign_domain(key, "icp2", "icp1", canonical),
          sign_domain(key, "icp1", "icp2", canonical),
          sign_domain(key, "icp1", "icp2", legacy),
          sign_domain(key, "icp3", "icp3", canonical),
          sign_domain(key, "icp0", "icp0", canonical),
          sign_domain(key, "ICP2", "ICP2", canonical),
          # Canonical JSON and exact base64url envelopes only.
          sign_raw(key, "icp2", encode(String.replace(canonical_json, ",", ", "))),
          sign_raw(
            key,
            "icp2",
            encode(
              String.replace(
                canonical_json,
                ~s("intent":"join"),
                ~s("intent":"resume","intent":"join")
              )
            )
          ),
          sign_raw(key, "icp2", encode(<<0xC3, 0x28>>)),
          sign_raw(key, "icp2", encode(~s({"not":"a proof"}))),
          sign_raw(key, "icp2", noncanonical(payload)),
          prefix <> "." <> payload <> "=." <> signature,
          prefix <> "." <> payload <> "." <> signature <> "=",
          prefix <> "." <> payload <> "." <> noncanonical(signature),
          prefix <> "." <> payload <> "." <> signature <> ".extra",
          prefix <> "." <> payload,
          # Per-target, lifetime and purpose constraints.
          issue(key, "guest").token,
          issue(key, member, exp: now - 10).token,
          issue(key, member, iat: now + 20_000).token,
          issue(key, member, exp: now + 200_000).token,
          issue(key, member, intent: "other").token
        ] do
      assert resume(proof) |> json_response(401) == %{"error" => "Unauthorized"}
    end

    assert resume(pinned.token <> "=").status == 401

    assert post(request(), @community <> "/membership/resume", ~s({"proof":1,"proof":2})).status ==
             400

    assert post(request(), @community <> "/membership/resume", String.duplicate("x", 262_145)).status ==
             413

    assert post(
             request(),
             @community <> "/membership/join",
             Jason.encode!(%{admission: pinned.token, revision: 0})
           ).status == 401

    refute_received {:"$gen_call", _, _}
  end

  test "invalidated and fresh grants cannot be confused or redirected", %{private: key} do
    member = "m_" <> random()
    proof = issue(key, member, intent: "resume")
    task = Task.async(fn -> resume(proof.token) end)
    {from, params} = command()
    assert params["member"] == member
    assert params["discord_id"] == proof.discord_id
    respond(from, active(member))
    token = grant(Task.await(task), member, params["session"])

    task = Task.async(fn -> resume(proof.token) end)
    {from, retry} = command()
    assert retry["proof"] == params["proof"]
    assert retry["discord_id"] == params["discord_id"]
    refute retry["session"] == params["session"]
    respond(from, %{ok: false, error: "denied"})
    assert Task.await(task).status == 403

    history = Task.async(fn -> get(auth(token), @messages) end)

    answer(%{"op" => "history", "channel" => "general", "session" => sha(token)}, %{
      ok: false,
      error: "denied"
    })

    assert Task.await(history).status == 403

    fresh = issue(key, member, intent: "resume")
    task = Task.async(fn -> resume(fresh.token) end)
    {from, _} = command()
    respond(from, active("m_" <> random()))
    assert Task.await(task).status == 503
  end

  test "member message attachments are checked against the post and projected only to opted-in history" do
    author = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)
    id = "att-" <> String.duplicate("a", 64)
    meta = %{"id" => id, "filename" => "memo.txt", "contentType" => "text/plain", "size" => 5,
             "sha256" => sha("hello")}
    message = member_message(1, author, %{"content" => "", "attachments" => [meta]})
    data = %{"attachments" => [id], "content" => "", "nonce" => "message-1"}

    for {reply, expected} <- [
          {message, 200},
          {put_in(message["attachments"], [Map.put(meta, "data", "aGVsbG8=")]), 503},
          {put_in(message["attachments"], [%{meta | "id" => "att-" <> String.duplicate("b", 64)}]), 503}
        ] do
      sent = Task.async(fn -> post(auth(token), @messages, Jason.encode!(data)) end)
      answer(%{"op" => "auth", "session" => session}, active(author))
      command = Map.merge(data, %{"op" => "post", "channel" => "general", "session" => session})
      answer(command, %{message: reply, replay: false})
      response = Task.await(sent)
      assert response.status == expected
      if expected == 200, do: assert(json_response(response, 200) == message)
    end

    duplicate = Task.async(fn ->
      post(auth(token), @messages, Jason.encode!(%{data | "attachments" => [id, id]}))
    end)

    answer(%{"op" => "auth", "session" => session}, active(author))
    assert Task.await(duplicate).status == 422
    refute_received {:"$gen_call", _, _}

    upload_body = %{
      "channel" => "general", "nonce" => "upload-1", "filename" => "memo.txt",
      "contentType" => "text/plain", "data" => "aGVsbG8=", "scoped" => true
    }

    path = @community <> "/attachments"
    assert post(auth(token), path, Jason.encode!(%{upload_body | "scoped" => false})).status == 422
    refute_received {:"$gen_call", _, _}
    pending = Task.async(fn -> post(auth(token), path, Jason.encode!(upload_body)) end)
    upload_command = Map.merge(upload_body, %{"op" => "attachment_upload", "session" => session})
    upload_response = Map.merge(meta, %{
      "data" => "aGVsbG8=", "channelId" => "general",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    })
    answer(upload_command, %{attachment: upload_response, replay: false})
    assert Task.await(pending) |> json_response(200) == %{"attachment" => upload_response}

    legacy = message |> Map.delete("attachments") |> Map.put("content", "[Attachment]")

    for {suffix, expected} <- [{"?limit=50", legacy}, {"?limit=50&attachments=1", message}] do
      pending = Task.async(fn -> get(auth(token), @messages <> suffix) end)

      answer(%{"op" => "history_page", "session" => session, "channel" => "general"}, %{
        members: [author],
        authors: [author],
        messages: [message],
        nextBefore: nil
      })

      assert Task.await(pending) |> json_response(200) == %{
               "messages" => [expected],
               "authors" => [author],
               "nextCursor" => nil
             }
    end
  end

  test "member history pages are authenticated, cursor-bound and return page authors without the active roster",
       %{config: config} do
    alice = "m_" <> random()
    active_bob = "m_" <> random()
    departed = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)

    first = member_message(1, alice)
    second = member_message(2, departed)

    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)

    answer(
      %{"op" => "history_page", "session" => session, "channel" => "general"},
      %{
        members: [alice, active_bob],
        authors: [alice, departed],
        messages: [first, second],
        nextBefore: nil
      }
    )

    response = Task.await(task) |> json_response(200)

    assert response == %{
             "messages" => [first, second],
             "authors" => [alice, departed],
             "nextCursor" => nil
           }

    refute Map.has_key?(response, "members")

    cursor = MemberHistory.encode(9, config, "general")

    for query <- ["limit=50&cursor=#{cursor}", "cursor=#{cursor}&limit=50"] do
      task = Task.async(fn -> get(auth(token), @messages <> "?" <> query) end)

      answer(
        %{"op" => "history_page", "session" => session, "channel" => "general", "before" => 9},
        %{
          members: [alice],
          authors: [alice],
          messages: [member_message(7, alice)],
          nextBefore: nil
        }
      )

      assert Task.await(task) |> json_response(200) == %{
               "messages" => [member_message(7, alice)],
               "authors" => [alice],
               "nextCursor" => nil
             }
    end

    # A cursor is bound to its channel; mismatches fail before storage is called.
    other = MemberHistory.encode(9, config, "news")
    assert get(auth(token), @messages <> "?limit=50&cursor=#{other}").status == 400

    assert get(auth(token), "/v1/channels/news/messages?limit=50&cursor=#{cursor}").status ==
             400

    refute_received {:"$gen_call", _, _}

    news =
      Task.async(fn ->
        get(auth(token), "/v1/channels/news/messages?limit=50&cursor=#{other}")
      end)

    answer(
      %{"op" => "history_page", "session" => session, "channel" => "news", "before" => 9},
      %{
        members: [alice],
        authors: [alice],
        messages: [member_message(7, alice)],
        nextBefore: nil
      }
    )

    assert Task.await(news) |> json_response(200) == %{
             "messages" => [member_message(7, alice)],
             "authors" => [alice],
             "nextCursor" => nil
           }

    # A 50-row page signs its oldest selected sequence as the opaque next cursor.
    rows = Enum.map(1..50, &member_message(&1, alice))
    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)

    answer(
      %{"op" => "history_page", "session" => session, "channel" => "general"},
      %{members: [alice], authors: [alice], messages: rows, nextBefore: 1}
    )

    page = Task.await(task) |> json_response(200)
    assert length(page["messages"]) == 50
    assert MemberHistory.decode(page["nextCursor"], config, "general") == {:ok, 1}
    refute page["nextCursor"] == cursor
  end

  test "strict member history queries reject malformed, duplicate and unknown parameters before storage",
       %{config: config} do
    alice = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    cursor = MemberHistory.encode(5, config, "general")

    for query <- [
          "cursor=#{cursor}",
          "limit=51",
          "limit=050",
          "limit=50&extra=1",
          "limit=50&limit=50",
          "limit=50&cursor=",
          "limit=50&cursor=invalid",
          "limit=50&cursor=#{cursor}&cursor=#{cursor}",
          "limit=50&cursor=#{cursor}&extra=1",
          "limit=50&before=5",
          "limit=50&"
        ] do
      assert get(auth(token), @messages <> "?" <> query).status == 400, query
    end

    payload = Jason.encode!(%{nonce: "n", content: "hello"})
    assert post(auth(token), @messages <> "?limit=50", payload).status == 400
    assert delete(auth(token), @messages <> "?limit=50").status == 400
    assert get(auth(token), @community <> "/channels?limit=50").status == 400
    assert get(auth(token), @messages <> "/extra?limit=50").status == 400
    refute_received {:"$gen_call", _, _}

    # Authentication precedes query parsing, and anonymous reads never fall back.
    for query <- ["limit=50", "limit=50&cursor=bad", "limit=51"] do
      conn = get(request(), @messages <> "?" <> query)
      assert json_response(conn, 401) == %{"error" => "Unauthorized"}
    end

    refute_received {:"$gen_call", _, _}

    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)

    answer(
      %{"op" => "history_page", "session" => sha(token), "channel" => "general"},
      %{members: [alice], authors: [], messages: [], nextBefore: nil}
    )

    assert Task.await(task) |> json_response(200) == %{
             "messages" => [],
             "authors" => [],
             "nextCursor" => nil
           }
  end

  test "member history worker replies must match the exact page contract or fail closed", %{
    config: config
  } do
    alice = "m_" <> random()
    bob = "m_" <> random()
    departed = "m_" <> random()
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)
    command = %{"op" => "history_page", "session" => session, "channel" => "general"}

    base = %{
      members: [alice, bob],
      authors: [alice, bob],
      messages: [member_message(1, alice), member_message(4, bob)],
      nextBefore: nil
    }

    fifty = Enum.map(1..50, &member_message(&1, alice))
    valid_fifty = %{members: [alice], authors: [alice], messages: fifty, nextBefore: 1}

    # Sequence gaps are allowed, and a full page may sign its oldest sequence.
    for response <- [base, valid_fifty] do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)
      answer(command, response)
      body = Task.await(task) |> json_response(200)
      assert body["messages"] == response.messages
      assert body["authors"] == response.authors

      if response.nextBefore do
        assert MemberHistory.decode(body["nextCursor"], config, "general") == {:ok, 1}
      else
        assert body["nextCursor"] == nil
      end
    end

    invalid = [
      Map.put(base, :extra, true),
      Map.delete(base, :members),
      Map.delete(base, :authors),
      Map.delete(base, :messages),
      Map.delete(base, :nextBefore),
      %{base | members: nil},
      %{base | members: [alice, alice]},
      %{base | members: ["guest"]},
      %{base | members: [1]},
      %{base | authors: nil},
      %{base | authors: [alice, alice]},
      %{base | authors: [alice]},
      %{base | authors: [alice, bob, departed]},
      %{base | authors: ["guest", "guest", "guest"]},
      %{
        base
        | messages: [
            member_message(1, alice, %{"editedAt" => "2026-01-02T03:04:05.000Z"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            Map.delete(member_message(1, alice), "content"),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"content" => ""}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"id" => "msg-0"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"id" => "msg-01"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"id" => "m-1"}),
            member_message(4, bob)
          ]
      },
      %{base | messages: [member_message(1, "guest"), member_message(4, bob)]},
      %{
        base
        | messages: [
            member_message(1, alice, %{"createdAt" => "2026-01-02T03:04:05Z"}),
            member_message(4, bob)
          ]
      },
      %{
        base
        | messages: [
            member_message(1, alice, %{"extra" => true}),
            member_message(4, bob)
          ]
      },
      %{base | messages: [member_message(4, bob), member_message(1, alice)]},
      %{base | messages: [member_message(1, alice), member_message(1, alice)]},
      %{base | nextBefore: "1"},
      %{base | nextBefore: 0},
      %{base | nextBefore: -1},
      %{base | nextBefore: 9_223_372_036_854_775_808},
      %{base | nextBefore: 1},
      %{valid_fifty | nextBefore: 2},
      %{valid_fifty | nextBefore: 51},
      %{valid_fifty | authors: [alice, bob]},
      %{valid_fifty | members: [alice, alice]}
    ]

    for response <- invalid do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)
      answer(command, response)
      assert Task.await(task).status == 503
      refute_received {:"$gen_call", _, _}
    end

    # Cursor pages must contain only rows strictly older than the requested sequence.
    cursor = MemberHistory.encode(10, config, "general")

    cursor_command = %{
      "op" => "history_page",
      "session" => session,
      "channel" => "general",
      "before" => 10
    }

    for response <- [
          %{
            members: [alice, bob],
            authors: [alice, bob],
            messages: [member_message(9, alice), member_message(10, bob)],
            nextBefore: nil
          },
          %{
            members: [alice],
            authors: [alice],
            messages: [member_message(11, alice)],
            nextBefore: nil
          }
        ] do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50&cursor=#{cursor}") end)
      answer(cursor_command, response)
      assert Task.await(task).status == 503
      refute_received {:"$gen_call", _, _}
    end

    task = Task.async(fn -> get(auth(token), @messages <> "?limit=50&cursor=#{cursor}") end)

    answer(cursor_command, %{
      members: [alice, bob],
      authors: [alice, bob],
      messages: [member_message(1, alice), member_message(4, bob)],
      nextBefore: nil
    })

    assert Task.await(task) |> json_response(200) == %{
             "messages" => [member_message(1, alice), member_message(4, bob)],
             "authors" => [alice, bob],
             "nextCursor" => nil
           }
  end

  test "member history authorization failures fail closed without retry or fallback" do
    token = encode(:crypto.strong_rand_bytes(32))
    session = sha(token)
    command = %{"op" => "history_page", "session" => session, "channel" => "general"}

    for {error, status} <- [
          {"unauthorized", 401},
          {"denied", 403},
          {"invalid", 422},
          {"unavailable", 503}
        ] do
      task = Task.async(fn -> get(auth(token), @messages <> "?limit=50") end)
      answer(command, %{ok: false, error: error})
      assert Task.await(task).status == status
      refute_received {:"$gen_call", _, _}
    end
  end

  test "metadata advertises historyPagination only for an integer worker capability version 1" do
    cases = [
      {:absent, :absent},
      {1, true},
      {nil, :invalid},
      {2, :invalid},
      {1.0, :invalid},
      {"1", :invalid},
      {true, :invalid},
      {%{version: 1}, :invalid}
    ]

    for {capability, expected} <- cases do
      task = Task.async(fn -> get(request(), @community) end)
      ping = %{origin: @origin, communityId: @id, direct: true}

      ping =
        case capability do
          :absent -> ping
          value -> Map.put(ping, :historyPagination, value)
        end

      answer(%{"op" => "ping"}, ping)

      if expected == :invalid do
        assert Task.await(task).status == 503
        refute_received {:"$gen_call", _, _}
      else
        answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
        body = Task.await(task) |> json_response(200)

        if expected == true do
          assert body["historyPagination"] == %{"version" => 1}
        else
          refute Map.has_key?(body, "historyPagination")
        end
      end
    end
  end

  test "attachment limits are additive and require message attachment support" do
    limits = %{"version" => 1, "maxFileBytes" => 4096, "maxFilesPerMessage" => 2}
    base = %{origin: @origin, communityId: @id, direct: true, historyPagination: 1}
    capable = Map.put(base, :messageAttachments, 1)

    for {ping, expected} <- [
          {capable, nil},
          {Map.put(capable, :attachmentLimits, limits), limits},
          {Map.put(base, :attachmentLimits, limits), :invalid},
          {Map.put(capable, :attachmentLimits, %{limits | "maxFileBytes" => 8_388_609}), :invalid},
          {Map.put(capable, :attachmentLimits, %{limits | "maxFilesPerMessage" => 0}), :invalid},
          {Map.put(capable, :attachmentLimits, %{limits | "maxFilesPerMessage" => 2.0}), :invalid},
          {Map.put(capable, :attachmentLimits, Map.put(limits, "extra", 1)), :invalid}
        ] do
      task = Task.async(fn -> get(request(), @community) end)
      answer(%{"op" => "ping"}, ping)

      if expected == :invalid do
        assert Task.await(task).status == 503
        refute_received {:"$gen_call", _, _}
      else
        answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
        body = Task.await(task) |> json_response(200)
        assert body["messageAttachments"] == %{"version" => 1}
        assert body["attachmentLimits"] == expected
      end
    end
  end

  @tag :tmp_dir
  test "partial, mixed guest or invalid profiles never fall back to the demo", %{tmp_dir: dir} do
    key = Path.join(dir, "key")
    public = Path.join(dir, "public")
    secret = :crypto.strong_rand_bytes(32)
    File.write!(key, secret)
    File.chmod!(key, 0o400)
    File.write!(public, :crypto.strong_rand_bytes(32))

    env = %{
      "INTERCORD_MEMBERSHIP" => "1",
      "INTERCORD_ORIGIN" => @origin,
      "INTERCORD_ID_ISSUER" => @issuer,
      "INTERCORD_COMMUNITY_ID" => @id,
      "INTERCORD_ID_PUBLIC_KEY_FILE" => public,
      "INTERCORD_MEMBER_KEY_FILE" => key,
      "INTERCORD_MEMBER_STORE" => __ENV__.file,
      "INTERCORD_MONGO_URI_FILE" => Path.join(dir, "private-uri")
    }

    assert MemberConfig.load!(fn _ -> nil end) == nil
    profile = MemberConfig.load!(&Map.get(env, &1))
    assert profile.key == secret
    refute inspect(profile) =~ inspect(secret)
    File.chmod!(key, 0o644)
    assert_raise RuntimeError, fn -> MemberConfig.load!(&Map.get(env, &1)) end
    File.chmod!(key, 0o400)

    for changes <- [
          %{"INTERCORD_MEMBERSHIP" => nil},
          %{"INTERCORD_MEMBERSHIP" => "true"},
          %{"INTERCORD_LAB_TOKEN" => random()},
          %{"INTERCORD_ID_ISSUER" => @origin},
          %{"INTERCORD_MEMBER_STORE" => "untrusted"},
          %{"INTERCORD_ID_PUBLIC_KEY_FILE" => key},
          %{"INTERCORD_COMMUNITY_ID" => "different"}
        ] do
      config = Map.merge(env, changes)
      assert_raise RuntimeError, fn -> MemberConfig.load!(&Map.get(config, &1)) end
    end
  end

defp member_message(sequence, author, overrides \\ %{}) do
    Map.merge(
      %{
        "id" => "msg-#{sequence}",
        "authorId" => author,
        "content" => "seeded #{sequence}",
        "createdAt" => "2026-01-02T03:04:05.000Z"
      },
      overrides
    )
  end

test "moderation timeout routes forward exact commands, validate state and publish catalog invalidation" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = @community <> "/moderation/timeouts"
    {:ok, [%{epoch: epoch, seq: seq}], _} = LiveFeed.subscribe_catalog(@origin, @id, nil)

    task =
      Task.async(fn ->
        post(
          auth(token),
          path,
          Jason.encode!(%{
            target: target,
            target_generation: 3,
            duration_seconds: 60,
            request_id: "req-1"
          })
        )
      end)

    {from, command} = command()

    assert command == %{
             "op" => "apply_timeout",
             "session" => sha(token),
             "target" => target,
             "target_generation" => 3,
             "duration_seconds" => 60,
             "request_id" => "req-1"
           }

    respond(from, %{
      member: target,
      generation: 3,
      until: 1_800_000_000_000,
      revision: 2,
      retry: false
    })

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => target,
             "target_generation" => 3,
             "until" => 1_800_000_000_000,
             "revision" => 2,
             "retry" => false
           }

    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next}}
    assert next == seq + 1

    # An exact retry stays idempotent across the gateway and still invalidates
    # the catalog so the affected member is reauthorized immediately.
    task =
      Task.async(fn ->
        post(
          auth(token),
          path,
          Jason.encode!(%{
            target: target,
            target_generation: 3,
            duration_seconds: 60,
            request_id: "req-1"
          })
        )
      end)

    {from, retry_command} = command()
    assert retry_command == command

    respond(from, %{
      member: target,
      generation: 3,
      until: 1_800_000_000_000,
      revision: 2,
      retry: true
    })

    assert Task.await(task) |> json_response(200) == %{
             "member_id" => target,
             "target_generation" => 3,
             "until" => 1_800_000_000_000,
             "revision" => 2,
             "retry" => true
           }

    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: next2}}
    assert next2 == next + 1

    task = Task.async(fn -> get(auth(token), path) end)
    {from, params} = command()
    assert params == %{"op" => "timeouts", "session" => sha(token)}

    respond(from, %{
      members: [%{member: target, generation: 3}],
      timeouts: [
        %{member: target, generation: 3, until: 1_800_000_000_000, revision: 2}
      ]
    })

    assert Task.await(task) |> json_response(200) == %{
             "members" => [%{"member" => target, "generation" => 3}],
             "timeouts" => [
               %{
                 "member" => target,
                 "generation" => 3,
                 "until" => 1_800_000_000_000,
                 "revision" => 2
               }
             ]
           }

    # The published invalidation reauthorizes an existing live socket; a
    # timed-out member is closed instead of receiving the update.
    event = %{op: "event", epoch: epoch, seq: next2, kind: "update"}

    state = %{
      origin: @origin,
      community: @id,
      session: sha(token),
      epoch: epoch,
      seq: next,
      monitor: make_ref()
    }

    socket =
      Task.async(fn -> ChannelLiveSocket.handle_info({:live, event}, state) end)

    answer(%{"op" => "auth", "session" => sha(token)}, %{ok: false, error: "unauthorized"})
    assert {:stop, :normal, 1008, stopped} = Task.await(socket)
    assert stopped == %{state | seq: next2}
  end

  test "a live socket waits out a busy store without losing order or authorization" do
    session = sha(random())
    member = "m_" <> random()
    parent = self()
    event = &%{op: "event", epoch: "e", seq: &1, kind: "update"}

    socket = fn ->
      state = %{
        origin: @origin,
        community: @id,
        session: session,
        epoch: "e",
        seq: 0,
        monitor: make_ref()
      }

      spawn_link(fn ->
        Stream.repeatedly(fn -> receive do: (message -> message) end)
        |> Enum.reduce_while(state, fn message, state ->
          result =
            if message == :ping,
              do: ChannelLiveSocket.handle_in({~s({"op":"ping"}), opcode: :text}, state),
              else: ChannelLiveSocket.handle_info(message, state)

          case result do
            {:ok, state} ->
              {:cont, state}

            {:push, frames, state} ->
              frames = for {:text, text} <- List.wrap(frames), do: Jason.decode!(text)
              send(parent, {:pushed, Enum.map(frames, &{&1["op"], &1["seq"]})})
              {:cont, state}

            {:stop, _, code, _} ->
              send(parent, {:closed, code})
              {:halt, state}
          end
        end)
      end)
    end

    check = fn reply ->
      assert_receive {:"$gen_call", from, {_, bytes, _}}, 3_000
      assert Jason.decode!(bytes) == %{"op" => "auth", "session" => session}
      respond(from, reply)
    end

    busy = %{ok: false, error: "unavailable"}

    pid = socket.()
    send(pid, {:live, event.(1)})
    check.(busy)
    send(pid, {:live, event.(2)})
    send(pid, :ping)
    send(pid, {:live, event.(3)})
    check.(busy)
    refute_received {:pushed, _}
    check.(active(member))
    assert_receive {:pushed, [{"event", 1}, {"event", 2}, {"pong", 2}, {"event", 3}]}, 1_000
    refute_receive {:"$gen_call", _, _}, 600
    send(pid, {:live, event.(4)})
    check.(active(member))
    assert_receive {:pushed, [{"event", 4}]}, 1_000

    pid = socket.()
    send(pid, {:live, event.(1)})
    check.(busy)
    check.(%{ok: false, error: "unauthorized"})
    assert_receive {:closed, 1008}, 1_000

    pid = socket.()
    send(pid, {:live, event.(1)})
    for _ <- 1..6, do: check.(busy)
    assert_receive {:closed, 1013}, 1_000
    refute_received {:pushed, _}
  end

  test "moderation timeout input fails closed before any worker dispatch" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = @community <> "/moderation/timeouts"
    base = %{target: target, target_generation: 1, duration_seconds: 60, request_id: "req-1"}

    assert post(request(), path, Jason.encode!(base)).status == 401

    invalid = [
      Map.delete(base, :target),
      Map.delete(base, :target_generation),
      Map.delete(base, :duration_seconds),
      Map.delete(base, :request_id),
      Map.put(base, :extra, true),
      %{base | target: "guest"},
      %{base | target: "m_" <> String.duplicate("a", 42)},
      %{base | target: 1},
      %{base | target_generation: 0},
      %{base | target_generation: -1},
      %{base | target_generation: 9_007_199_254_740_992},
      %{base | target_generation: 1.5},
      %{base | target_generation: "1"},
      %{base | duration_seconds: 0},
      %{base | duration_seconds: -1},
      %{base | duration_seconds: 2_419_201},
      %{base | duration_seconds: 1.5},
      %{base | duration_seconds: true},
      %{base | request_id: ""},
      %{base | request_id: String.duplicate("x", 129)},
      %{base | request_id: "bad id"},
      %{base | request_id: "bad/id"},
      %{base | request_id: 1}
    ]

    for body <- invalid do
      assert post(auth(token), path, Jason.encode!(body)).status == 422
    end

    duplicate =
      ~s({"target":"#{target}","target_generation":1,"duration_seconds":60,"request_id":"a","request_id":"b"})

    assert post(auth(token), path, duplicate).status == 400
    assert get(request(), path).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "moderation timeout responses reject malformed or inconsistent worker state" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    other = "m_" <> random()
    path = @community <> "/moderation/timeouts"

    request_body =
      Jason.encode!(%{
        target: target,
        target_generation: 3,
        duration_seconds: 60,
        request_id: "req-1"
      })

    valid_apply = %{
      member: target,
      generation: 3,
      until: 1_800_000_000_000,
      revision: 2,
      retry: false
    }

    {:ok, [%{epoch: _epoch, seq: _seq}], _} = LiveFeed.subscribe_catalog(@origin, @id, nil)

    for response <- [
          %{valid_apply | member: other},
          %{valid_apply | generation: 2},
          %{valid_apply | until: 0},
          %{valid_apply | revision: -1},
          %{valid_apply | retry: "no"},
          Map.delete(valid_apply, :until),
          Map.put(valid_apply, :extra, true)
        ] do
      task = Task.async(fn -> post(auth(token), path, request_body) end)
      {from, _command} = command()
      respond(from, response)
      assert Task.await(task).status == 503
    end

    refute_receive {:live, _}

    for response <- [
          %{members: [], timeouts: [], extra: true},
          %{members: [%{member: target, generation: 0}], timeouts: []},
          %{members: [%{member: target, generation: 1, extra: true}], timeouts: []},
          %{
            members: [%{member: target, generation: 1}, %{member: target, generation: 1}],
            timeouts: []
          },
          %{
            members: [%{member: target, generation: 1}, %{member: target, generation: 2}],
            timeouts: []
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: target, generation: 2, until: 1, revision: 0}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: other, generation: 1, until: 1, revision: 0}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: target, generation: 1, until: 0, revision: 0}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [%{member: target, generation: 1, until: 1, revision: -1}]
          },
          %{
            members: [%{member: target, generation: 1}],
            timeouts: [
              %{member: target, generation: 1, until: 1, revision: 0},
              %{member: target, generation: 1, until: 2, revision: 1}
            ]
          }
        ] do
      task = Task.async(fn -> get(auth(token), path) end)
      {from, _command} = command()
      respond(from, response)
      assert Task.await(task).status == 503
    end

  end

  test "moderation kicks forward exact commands and publish catalog invalidation" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = @community <> "/moderation/kicks"
    body = Jason.encode!(%{target: target, target_generation: 3, request_id: "req-1"})
    {:ok, [%{epoch: epoch, seq: seq}], _} = LiveFeed.subscribe_catalog(@origin, @id, nil)

    # An exact retry also invalidates the catalog.
    for {retry, offset} <- [{false, 1}, {true, 2}] do
      task = Task.async(fn -> post(auth(token), path, body) end)
      {from, command} = command()

      assert command == %{
               "op" => "kick",
               "session" => sha(token),
               "target" => target,
               "target_generation" => 3,
               "request_id" => "req-1"
             }

      respond(from, %{member: target, generation: 3, revision: 4, retry: retry})

      assert Task.await(task) |> json_response(200) == %{
               "member_id" => target,
               "target_generation" => 3,
               "revision" => 4,
               "retry" => retry
             }

      next = seq + offset
      assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: ^next}}
    end

    # The invalidation closes a kicked member's live socket.
    state = %{
      origin: @origin,
      community: @id,
      session: sha(token),
      epoch: epoch,
      seq: seq,
      monitor: make_ref()
    }

    event = %{op: "event", epoch: epoch, seq: seq + 1, kind: "update"}
    socket = Task.async(fn -> ChannelLiveSocket.handle_info({:live, event}, state) end)
    answer(%{"op" => "auth", "session" => sha(token)}, %{ok: false, error: "unauthorized"})
    assert {:stop, :normal, 1008, _} = Task.await(socket)
  end

  test "moderation kick input fails closed before any worker dispatch" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = @community <> "/moderation/kicks"
    base = %{target: target, target_generation: 1, request_id: "req-1"}

    assert post(request(), path, Jason.encode!(base)).status == 401
    assert post(auth(token), path <> "?extra=true", Jason.encode!(base)).status == 400
    assert get(auth(token), path).status == 404

    for body <- [
          Map.delete(base, :target),
          Map.delete(base, :target_generation),
          Map.delete(base, :request_id),
          Map.put(base, :duration_seconds, 60),
          %{base | target: "guest"},
          %{base | target: 1},
          %{base | target_generation: 0},
          %{base | target_generation: 9_007_199_254_740_992},
          %{base | target_generation: 1.5},
          %{base | target_generation: "1"},
          %{base | request_id: ""},
          %{base | request_id: String.duplicate("x", 129)},
          %{base | request_id: "bad/id"},
          %{base | request_id: 1}
        ] do
      assert post(auth(token), path, Jason.encode!(body)).status == 422
    end

    duplicate =
      ~s({"target":"#{target}","target_generation":1,"request_id":"a","request_id":"b"})

    assert post(auth(token), path, duplicate).status == 400
    refute_received {:"$gen_call", _, _}
  end

  test "moderation kick failures and malformed worker replies do not publish" do
    token = encode(:crypto.strong_rand_bytes(32))
    target = "m_" <> random()
    path = @community <> "/moderation/kicks"
    body = Jason.encode!(%{target: target, target_generation: 3, request_id: "req-1"})
    valid = %{member: target, generation: 3, revision: 4, retry: false}
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, @id, nil)

    for {response, status} <- [
          {%{ok: false, error: "denied"}, 403},
          {%{ok: false, error: "conflict"}, 409},
          {%{ok: false, error: "unauthorized"}, 401},
          {%{valid | member: "m_" <> random()}, 503},
          {%{valid | generation: 2}, 503},
          {%{valid | revision: 3}, 503},
          {%{valid | revision: 5}, 503},
          {%{valid | revision: 4.0}, 503},
          {%{valid | retry: "no"}, 503},
          {Map.delete(valid, :retry), 503},
          {Map.put(valid, :extra, true), 503}
        ] do
      task = Task.async(fn -> post(auth(token), path, body) end)
      {from, _command} = command()
      respond(from, response)
      assert Task.await(task).status == status
    end

    refute_receive {:live, _}
  end

  defp issue(key, member, overrides \\ []) do
    sign(key, proof_claims(member, overrides), "icp2")
  end

  defp issue_bound(key, member, overrides \\ []) do
    sign(key, proof_claims(member, overrides), "icp1")
  end

  defp issue_legacy(key, member, overrides \\ []) do
    sign(key, legacy_claims(member, overrides), "icp1")
  end

  defp proof_claims(member, overrides \\ []) do
    now = System.system_time(:millisecond)

    claims = [
      iss: @issuer,
      aud: @origin,
      community_id: @id,
      discord_id: discord_id(member),
      sub: member,
      jti: random(),
      iat: now - 20,
      exp: now + 60_000,
      intent: "join"
    ]

    apply_overrides(claims, overrides)
  end

  defp legacy_claims(member, overrides \\ []) do
    now = System.system_time(:millisecond)

    claims = [
      iss: @issuer,
      aud: @origin,
      community_id: @id,
      sub: member,
      jti: random(),
      iat: now - 20,
      exp: now + 60_000,
      intent: "join"
    ]

    apply_overrides(claims, overrides)
  end

  defp apply_overrides(claims, overrides) do
    Enum.reduce(overrides, claims, fn
      {:omit, key}, acc -> Keyword.delete(acc, key)
      {key, value}, acc -> List.keystore(acc, key, 0, {key, value})
    end)
  end

  defp move(claims, key, index) do
    {entry, rest} = List.keytake(claims, key, 0)
    List.insert_at(rest, index, entry)
  end

  defp sign(key, claims, prefix) do
    payload = claims |> Jason.OrderedObject.new() |> Jason.encode!() |> encode()
    signature = :crypto.sign(:eddsa, :none, prefix <> "." <> payload, [key, :ed25519])

    %{
      token: prefix <> "." <> payload <> "." <> encode(signature),
      member: claims[:sub],
      jti: claims[:jti],
      issued: claims[:iat],
      expires: claims[:exp],
      discord_id: Keyword.get(claims, :discord_id),
      format:
        case prefix do
          "icp1" -> if Keyword.has_key?(claims, :discord_id), do: :icp1_bound, else: :icp1_unbound
          "icp2" -> :icp2
        end
    }
  end

  defp sign_domain(key, wire_prefix, signed_prefix, claims) do
    payload = claims |> Jason.OrderedObject.new() |> Jason.encode!() |> encode()
    signature = :crypto.sign(:eddsa, :none, signed_prefix <> "." <> payload, [key, :ed25519])
    wire_prefix <> "." <> payload <> "." <> encode(signature)
  end

  defp sign_raw(key, prefix, payload, signed_prefix \\ nil) do
    signed_prefix = signed_prefix || prefix
    signature = :crypto.sign(:eddsa, :none, signed_prefix <> "." <> payload, [key, :ed25519])
    prefix <> "." <> payload <> "." <> encode(signature)
  end

  defp noncanonical(value) do
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    <<prefix::binary-size(byte_size(value) - 1), last>> = value
    {index, 1} = :binary.match(alphabet, <<last>>)
    prefix <> <<:binary.at(alphabet, Bitwise.bxor(index, 1))>>
  end

  defp offer_mac(config, domain, payload) do
    :crypto.mac(:hmac, :sha256, config.key, [
      domain,
      config.public,
      config.issuer,
      0,
      config.origin,
      0,
      config.community,
      0,
      payload
    ])
  end

  defp signed_offer(config, prefix, domain, fields) do
    signed_offer_body(config, prefix, domain, Jason.encode!(fields))
  end

  defp signed_offer_body(config, prefix, domain, body) do
    payload = encode(body)
    prefix <> "." <> payload <> "." <> encode(offer_mac(config, domain, payload))
  end

  defp discord_id(member) do
    <<value::unsigned-big-integer-size(64), _::binary>> = :crypto.hash(:sha256, member)
    if value == 0, do: "1", else: Integer.to_string(value)
  end

  defp join(key, member) do
    proof = issue(key, member)
    task = Task.async(fn -> resume(proof.token) end)
    {from, params} = command()

    assert params == %{
             "op" => "resume",
             "expires" => proof.expires,
             "member" => member,
             "discord_id" => proof.discord_id,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => params["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})

    assert %{
             "state" => "inactive",
             "admission" => offer,
             "member_id" => ^member,
             "remaining_ms" => remaining,
             "revision" => 0
           } =
             inactive =
             Task.await(task) |> json_response(200)

    assert remaining in 1..60_000
    refute Map.has_key?(inactive, "credential")
    assert String.starts_with?(offer, "ica2.")
    assert accept(offer, 1).status == 401
    assert accept(offer <> "x", 0).status == 401

    task = Task.async(fn -> accept(offer, 0) end)
    {from, params} = command()

    assert params == %{
             "op" => "join",
             "expires" => proof.expires,
             "member" => member,
             "discord_id" => proof.discord_id,
             "proof" => sha(["join", 0, "icp2", 0, proof.jti]),
             "session" => params["session"],
             "revision" => 0
           }

    respond(from, active(member))
    grant(Task.await(task), member, params["session"])
  end

  defp grant(conn, member, digest) do
    assert %{
             "credential" => token,
             "metadata" => %{
               "member_id" => ^member,
               "origin" => @origin,
               "community_id" => @id,
               "remaining_ms" => remaining
             }
           } = json_response(conn, 200)

    assert remaining in 1..900_000
    assert sha(token) == digest
    assert byte_size(token) == 43
    token
  end

  defp send_message(author, token, content, id) do
    session = sha(token)

    task =
      Task.async(fn ->
        post(auth(token), @messages, Jason.encode!(%{nonce: "same", content: content}))
      end)

    answer(%{"op" => "auth", "session" => session}, active(author))

    message = %{
      "id" => id,
      "authorId" => author,
      "content" => content,
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    answer(
      %{
        "op" => "post",
        "session" => session,
        "nonce" => "same",
        "channel" => "general",
        "content" => content
      },
      %{message: message, replay: false}
    )

    assert Task.await(task) |> json_response(200) == message
    message
  end

  # Mirrors the worker's vfc1 cursor layout: pinned, archived/visibility flags,
  # big-endian order, channel, sort code and optional tag/thread bindings. The
  # legacy layout omits the flags byte.
  defp forum_cursor(channel, thread, options \\ []) do
    tag = Keyword.get(options, :tag, "")
    order = Keyword.get(options, :order, 1)
    archived = if Keyword.get(options, :archived, false), do: 1, else: 0
    private = if Keyword.get(options, :private, false), do: 2, else: 0
    flags = archived + private
    legacy = Keyword.get(options, :legacy, false)

    payload =
      if legacy do
        <<0::8, order::unsigned-big-64, byte_size(channel)::8, channel::binary, 0::8,
          byte_size(tag)::8, tag::binary, byte_size(thread)::8, thread::binary>>
      else
        <<0::8, flags::8, order::unsigned-big-64, byte_size(channel)::8, channel::binary, 0::8,
          byte_size(tag)::8, tag::binary, byte_size(thread)::8, thread::binary>>
      end

    "vfc1." <> Base.encode16(payload, case: :lower)
  end

  # Script the private worker boundary, not the verifier, HTTP calls or claims.
  defp command do
    assert_receive {:"$gen_call", from, {deadline, bytes, _max_reply}}, 1000
    assert deadline > System.monotonic_time(:millisecond)
    {from, Jason.decode!(bytes)}
  end

  defp answer(expected, reply) do
    {from, params} = command()
    assert params == expected
    respond(from, reply)
  end

  defp respond(from, reply) do
    wire = reply |> Map.put_new(:ok, true) |> Jason.encode!() |> Jason.decode!()
    GenServer.reply(from, wire)
  end

  defp active(member),
    do: %{
      member: member,
      revision: 1,
      active: true,
      expires: System.system_time(:millisecond) + 900_000
    }

  defp encode(bytes), do: Base.url_encode64(bytes, padding: false)
  defp random, do: encode(:crypto.strong_rand_bytes(32))
  defp sha(data), do: Base.encode16(:crypto.hash(:sha256, data), case: :lower)
  defp auth(token), do: request() |> put_req_header("authorization", "Bearer " <> token)

  defp resume(proof),
    do: post(request(), @community <> "/membership/resume", Jason.encode!(%{proof: proof}))

  defp accept(offer, revision),
    do:
      post(
        request(),
        @community <> "/membership/join",
        Jason.encode!(%{admission: offer, revision: revision})
      )
end
