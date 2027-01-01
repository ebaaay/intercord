defmodule Intercord.Gateway.Member.DirectoryTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.ChannelLiveSocket

  @origin "https://intercord.test"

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

    task = Task.async(fn -> get(auth(token), community() <> "/channels") end)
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

  test "announcement channels carry each member's own right to post" do
    token = random()

    channel = fn id, type, position, can_send ->
      %{"id" => id, "name" => id, "type" => type, "parentId" => nil, "position" => position,
        "topic" => nil, "slowmode" => 0, "canSend" => can_send}
    end

    for can_send <- [true, false] do
      task = Task.async(fn -> get(auth(token), community() <> "/channels") end)
      {from, _} = command()

      respond(from, %{
        revision: 4,
        members: [],
        channels: [channel.("general", "text", 0, true), channel.("news", "announcement", 1, can_send)]
      })

      channels = (Task.await(task) |> json_response(200))["channels"]
      assert %{"type" => "announcement", "canSend" => ^can_send} = Enum.find(channels, &(&1["id"] == "news"))
    end
  end

  test "the right to attach files is a separate flag and must be a boolean" do
    token = random()

    general = %{"id" => "general", "name" => "general", "type" => "text", "parentId" => nil, "position" => 0,
                "topic" => nil, "slowmode" => 0, "canSend" => true}

    read = fn channel ->
      task = Task.async(fn -> get(auth(token), community() <> "/channels") end)
      answer(%{"op" => "channels", "session" => sha(token)}, %{revision: 1, members: [], channels: [channel]})
      Task.await(task)
    end

    for can_attach <- [true, false] do
      response = read.(Map.put(general, "canAttach", can_attach))
      assert [%{"canSend" => true, "canAttach" => ^can_attach}] = json_response(response, 200)["channels"]
    end

    assert [channel] = json_response(read.(general), 200)["channels"]
    refute Map.has_key?(channel, "canAttach")
    for invalid <- ["true", 1, %{}], do: assert(read.(Map.put(general, "canAttach", invalid)).status == 503)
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

    task = Task.async(fn -> get(auth(token), community() <> "/channels") end)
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
      task = Task.async(fn -> get(auth(token), community() <> "/channels") end)
      {from, params} = command()
      assert params == %{"op" => "channels", "session" => sha(token)}
      respond(from, %{revision: 4, channels: channels})
      assert Task.await(task).status == 503
    end

    refute_received {:"$gen_call", _, _}
  end

  test "owner channel replacement validates forum metadata and nested duplicate keys" do
    token = random()
    path = community() <> "/channels"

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
          community() <> "/channels",
          Jason.encode!(%{revision: 0, channels: [channel]})
        )
      end)

    {from, %{"op" => "replace_channels"}} = command()
    respond(from, %{revision: 1})
    assert json_response(Task.await(task), 200) == %{"revision" => 1}
  end

  test "settings accepts the worker's omitted nullable branding fields" do
    metadata = Task.async(fn -> get(request(), community()) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: true})
    answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})

    assert Task.await(metadata) |> json_response(200) == %{
             "id" => id(),
             "name" => "Retro Games",
             "branding" => %{"version" => 1},
             "membership" => %{"version" => 1, "direct" => true},
             "signIn" => %{"version" => 1, "issuer" => "https://id.intercord.test"},
             "voiceChat" => %{"version" => 1, "transport" => "sfu", "encryption" => "dtls-srtp", "audioOnly" => true}
           }
  end

  test "community metadata comes from the scoped worker settings row" do
    task = Task.async(fn -> get(request(), community()) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: true})

    answer(%{"op" => "settings"}, %{
      name: "Scoped Games",
      branding: %{
        version: 1,
        description: "Stored description",
        icon: "https://intercord.test/icon.png"
      }
    })

    assert Task.await(task) |> json_response(200) == %{
             "id" => id(),
             "name" => "Scoped Games",
             "branding" => %{
               "version" => 1,
               "description" => "Stored description"
             },
             "membership" => %{"version" => 1, "direct" => true},
             "signIn" => %{"version" => 1, "issuer" => "https://id.intercord.test"},
             "voiceChat" => %{"version" => 1, "transport" => "sfu", "encryption" => "dtls-srtp", "audioOnly" => true}
           }
  end

  test "legacy icon URLs and descriptions clients refuse are left out" do
    for {branding, shown} <- [
          {%{description: "Re\u202Etro", icon: "https://intercord.test/icon.png"}, %{}},
          {%{description: "Games", icon: "https://intercord.test:99999/icon.png"}, %{"description" => "Games"}},
          {%{description: String.duplicate("e\u0301", 100), icon: 1}, %{}}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: true})
      answer(%{"op" => "settings"}, %{name: "Retro", branding: Map.put(branding, :version, 1)})
      assert json_response(Task.await(task), 200)["branding"] == Map.put(shown, "version", 1)
    end

    # Older names stay visible, although they could not be saved today.
    for name <- ["Re\u200Btro", String.duplicate("😀", 100)] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: true})
      answer(%{"op" => "settings"}, %{name: name, branding: %{version: 1}})
      assert json_response(Task.await(task), 200)["name"] == name
    end

    # Without a name there is nothing to show.
    for name <- ["Re\u202Etro", "\uFEFF", String.duplicate("e\u0301", 51)] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: true})
      answer(%{"op" => "settings"}, %{name: name, branding: %{version: 1}})
      assert Task.await(task).status == 503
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

    task = Task.async(fn -> get(auth(token), community() <> "/channels") end)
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
        put(auth(token), community() <> "/channels", Jason.encode!(replacement))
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
      assert put(auth(token), community() <> "/channels", Jason.encode!(invalid)).status == 422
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
      task = Task.async(fn -> get(request(), community()) end)
      ping = %{origin: @origin, communityId: id(), direct: true}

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

  test "invite support is announced only when the worker has it" do
    base = %{origin: @origin, communityId: id(), direct: false}

    for {ping, status} <- [
          {base, 200},
          {Map.put(base, :invites, 1), 200},
          {Map.put(base, :invites, 2), 503}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, ping)

      if status == 200,
        do: answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})

      reply = Task.await(task)
      assert reply.status == status

      if status == 200 do
        expected = if ping[:invites], do: %{"version" => 1}
        assert json_response(reply, 200)["invites"] == expected
      end
    end
  end

  test "attachment limits are additive and require message attachment support" do
    limits = %{"version" => 1, "maxFileBytes" => 4096, "maxFilesPerMessage" => 2}
    base = %{origin: @origin, communityId: id(), direct: true, historyPagination: 1}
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
      task = Task.async(fn -> get(request(), community()) end)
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

  test "dimensions are announced only with the pages and attachments that carry them" do
    base = %{origin: @origin, communityId: id(), direct: true, historyPagination: 1}
    capable = Map.merge(base, %{messageAttachments: 1, messageActions: 1})

    for {ping, expected} <- [
          {capable, nil},
          {Map.put(capable, :attachmentDimensions, 1), %{"version" => 1}},
          {Map.put(capable, :attachmentDimensions, 1.0), :invalid},
          {Map.put(capable, :attachmentDimensions, 2), :invalid},
          {Map.merge(base, %{messageActions: 1, attachmentDimensions: 1}), :invalid},
          {Map.merge(base, %{messageAttachments: 1, attachmentDimensions: 1}), :invalid}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, ping)

      if expected == :invalid do
        assert Task.await(task).status == 503
        refute_received {:"$gen_call", _, _}
      else
        answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
        assert json_response(Task.await(task), 200)["attachmentDimensions"] == expected
      end
    end
  end

  test "a live socket waits out a busy store without losing order or authorization" do
    session = sha(random())
    member = "m_" <> random()
    parent = self()
    event = &%{op: "event", epoch: "e", seq: &1, kind: "update"}

    socket = fn ->
      state = %{
        origin: @origin,
        community: id(),
        sign_in: session,
        member: member,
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

  defp open_socket(query) do
    auth(random())
    |> put_req_header("connection", "upgrade")
    |> put_req_header("upgrade", "websocket")
    |> put_req_header("sec-websocket-version", "13")
    |> put_req_header("sec-websocket-key", Base.encode64(:crypto.strong_rand_bytes(16)))
    # Plug refuses to set this header, but the upgrade needs it.
    |> Map.update!(:req_headers, &[{"host", "intercord.test"} | &1])
    |> get(community() <> "/channels/live" <> query)
  end

  test "the live socket opens only for an active session" do
    member = "m_" <> random()

    for {reply, status} <- [
          {%{active: true, member: member}, 101},
          {%{active: false, member: member}, 403},
          {%{member: member}, 403},
          {%{active: "true", member: member}, 403},
          {%{active: true}, 403},
          {%{active: true, member: nil}, 403},
          {%{ok: false, error: "unauthorized"}, 401}
        ] do
      task = Task.async(fn -> open_socket("") end)
      {from, %{"op" => "auth"}} = command()
      respond(from, reply)
      conn = Task.await(task)
      assert conn.status == status, inspect(reply)
      assert conn.state == if(status == 101, do: :upgraded, else: :sent)
    end
  end

  test "the live socket resumes from a cursor in the query string" do
    task = Task.async(fn -> open_socket("?epoch=abc&seq=1") end)
    {from, %{"op" => "auth"}} = command()
    respond(from, active("m_" <> random()))
    assert Task.await(task).status == 101

    for query <- ["?epoch=abc", "?epoch=abc&seq=-1", "?epoch=abc&seq=1&token=x"] do
      assert open_socket(query).status == 400
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a forum channel names each tag once, from the owner and from the worker" do
    tag = fn id, name -> %{id: id, name: name, required: false, restricted: false} end

    channel = fn tags ->
      %{
        id: "help",
        name: "Help",
        type: "forum",
        parentId: nil,
        position: 0,
        topic: nil,
        slowmode: 0,
        canSend: false,
        canPost: true,
        canModerate: false,
        forum: %{guidelines: "Be kind", tags: tags}
      }
    end

    for {tags, valid} <- [
          {[tag.("bug", "Bug"), tag.("idea", "Idea")], true},
          {[tag.("bug", "Bug"), tag.("bug", "Idea")], false},
          {[tag.("bug", "Bug"), tag.("idea", " bUG ")], false},
          {[tag.("", "Bug")], false}
        ] do
      body = Jason.encode!(%{revision: 1, channels: [channel.(tags)]})
      save = Task.async(fn -> put(auth(random()), community() <> "/channels", body) end)

      if valid do
        {from, %{"op" => "replace_channels"}} = command()
        respond(from, %{revision: 2})
      end

      assert Task.await(save).status == if(valid, do: 200, else: 422)

      read = Task.async(fn -> get(auth(random()), community() <> "/channels") end)
      {from, %{"op" => "channels"}} = command()
      respond(from, %{revision: 1, channels: [channel.(tags)], members: []})
      assert Task.await(read).status == if(valid, do: 200, else: 503)
      refute_received {:"$gen_call", _, _}
    end
  end

  test "a host that claims more than four attachments per message is refused" do
    for {files, status} <- [{4, 200}, {5, 503}] do
      task = Task.async(fn -> get(request(), community()) end)
      {from, %{"op" => "ping"}} = command()

      respond(from, %{
        origin: @origin,
        communityId: id(),
        direct: true,
        historyPagination: 1,
        messageAttachments: 1,
        attachmentLimits: %{version: 1, maxFileBytes: 1, maxFilesPerMessage: files}
      })

      if status == 200 do
        {from, %{"op" => "settings"}} = command()
        respond(from, %{name: "Arcade", branding: %{version: 1}})
      end

      assert Task.await(task).status == status
    end
  end
end
