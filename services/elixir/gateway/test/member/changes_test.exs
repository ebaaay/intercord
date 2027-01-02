defmodule Intercord.Gateway.Member.ChangesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.Member.ThreadMembers
  alias Intercord.Gateway.{CommunityIcon, LiveFeed, MemberGateway, MemberProof, MemberStore, SearchLimit, VoiceLeases}

  @pin_route {:community, "/channels/:id/pins/:id"}

  # Whether voice seats end when the route changed something or may have. Use
  # :ends_voice for a route that can take rights from a member, and :ends_member
  # for one that takes them all from the member whom it names.
  @expected [
    {"POST", {:community, "/membership/resume"}, :keeps_voice},
    {"POST", {:community, "/membership/join"}, :keeps_voice},
    {"DELETE", {:community, "/membership/session"}, :keeps_voice},
    {"POST", {:community, "/membership/session/renew"}, :keeps_voice},
    {"DELETE", {:community, "/membership"}, :ends_voice},
    {"PUT", {:community, "/channels"}, :ends_voice},
    {"PUT", {:community, "/roles"}, :ends_voice},
    {"POST", {:community, "/role-settings"}, :channels},
    {"PATCH", {:community, "/role-settings/:id"}, :channels},
    {"DELETE", {:community, "/role-settings/:id"}, :channels},
    {"PUT", {:community, "/role-settings/order"}, :channels},
    {"PUT", {:community, "/role-settings/members/:id"}, :channels},
    {"PUT", {:community, "/settings"}, :keeps_voice},
    {"PUT", {:community, "/settings/icon"}, :keeps_voice},
    {"POST", {:discord, "guilds/:id/emojis"}, :keeps_voice},
    {"PATCH", {:discord, "guilds/:id/emojis/:id"}, :keeps_voice},
    {"DELETE", {:discord, "guilds/:id/emojis/:id"}, :keeps_voice},
    {"PATCH", {:discord, "guilds/:id/roles/:id"}, :keeps_voice},
    {"POST", {:discord, "guilds/:id/stickers"}, :keeps_voice},
    {"PATCH", {:discord, "guilds/:id/stickers/:id"}, :keeps_voice},
    {"DELETE", {:discord, "guilds/:id/stickers/:id"}, :keeps_voice},
    {"PATCH", {:discord, "guilds/:id"}, :keeps_voice},
    {"PUT", {:community, "/automod"}, :keeps_voice},
    {"POST", {:community, "/channel-settings"}, :keeps_voice},
    {"PATCH", {:community, "/channel-settings/:id"}, :channels},
    {"POST", {:community, "/channel-settings/:id/move"}, :channels},
    {"POST", {:community, "/channel-settings/:id/delete"}, :channels},
    {"PATCH", {:community, "/channel-permissions/:id"}, :channels},
    {"POST", {:community, "/channel-permissions/:id/sync"}, :channels},
    {"POST", {:community, "/moderation/timeouts"}, :ends_member},
    {"POST", {:community, "/moderation/timeout-removals"}, :keeps_voice},
    {"POST", {:community, "/moderation/kicks"}, :ends_member},
    {"POST", {:community, "/bans"}, :ends_member},
    {"POST", {:community, "/bans/removals"}, :keeps_voice},
    {"PUT", {:discord, "guilds/:id/onboarding"}, :keeps_voice},
    {"PUT", {:discord, "guilds/:id/onboarding-responses"}, :keeps_voice},
    {"PATCH", {:discord, "guilds/:id/voice-states/:id"}, :keeps_voice},
    {"POST", {:community, "/ownership/transfer"}, :transfers},
    {"POST", {:community, "/ownership/consent"}, :keeps_voice},
    {"POST", {:community, "/read-state"}, :keeps_voice},
    {"POST", {:community, "/search"}, :keeps_voice},
    {"POST", {:community, "/invites"}, :keeps_voice},
    {"POST", {:community, "/invites/revoke"}, :keeps_voice},
    {"POST", {:community, "/attachments"}, :keeps_voice},
    {"POST", {:community, "/forums/:id/threads"}, :keeps_voice},
    {"POST", {:community, "/threads/:id/messages"}, :keeps_voice},
    {"PATCH", {:community, "/threads/:id"}, :keeps_voice},
    {"PUT", {:community, "/threads/:id/members/:id"}, :keeps_voice},
    {"DELETE", {:community, "/threads/:id/members/:id"}, :keeps_voice},
    {"POST", "/v1/channels/:id/messages", :keeps_voice},
    {"POST", {:community, "/channels/:id/polls"}, :keeps_voice},
    {"PUT", {:community, "/channels/:id/polls/:id/vote"}, :keeps_voice},
    {"POST", {:community, "/channels/:id/polls/:id/end"}, :keeps_voice},
    {"POST", {:community, "/channels/:id/messages"}, :keeps_voice},
    {"PATCH", {:community, "/channels/:id/messages/:id"}, :keeps_voice},
    {"DELETE", {:community, "/channels/:id/messages/:id"}, :keeps_voice},
    {"PUT", @pin_route, :keeps_voice},
    {"DELETE", @pin_route, :keeps_voice},
    {"PUT", {:community, "/channels/:id/messages/:id/reactions/:id/@me"}, :keeps_voice},
    {"DELETE", {:community, "/channels/:id/messages/:id/reactions/:id/@me"}, :keeps_voice},
    {"DELETE", {:community, "/channels/:id/messages/:id/reactions/:id/:id"}, :keeps_voice},
    {"DELETE", {:community, "/channels/:id/messages/:id/reactions/:id"}, :keeps_voice},
    {"DELETE", {:community, "/channels/:id/messages/:id/reactions"}, :keeps_voice}
  ]

  # Found by their behaviour, so a new feature file cannot be left out.
  defp listed do
    features =
      for module <- Application.spec(:gateway, :modules),
          Code.ensure_loaded!(module),
          MemberGateway in Keyword.get(module.module_info(:attributes), :behaviour, []),
          do: module

    assert length(features) >= 8
    MemberGateway.membership_changes() ++ Enum.flat_map(features, & &1.changes())
  end

  defp url({:community, path}), do: community() <> url(path)
  defp url({:discord, path}), do: "/api/v10/" <> (path |> String.replace("guilds/:id", "guilds/9") |> String.replace(":id", "123"))

  defp url(path) do
    for {part, id} <- [
          {"/messages/:id", "/messages/msg-1"},
          {"/pins/:id", "/pins/msg-1"},
          {"/polls/:id", "/polls/msg-1"},
          {"/reactions/:id/:id", "/reactions/:id/m_" <> String.duplicate("A", 43)},
          {"/reactions/:id", "/reactions/%F0%9F%91%8D"},
          {"/role-settings/members/:id", "/role-settings/members/m_" <> String.duplicate("A", 43)},
          {"/threads/:id/members/:id", "/threads/thread-1/members/m_" <> String.duplicate("A", 43)},
          {":id", "thread-1"}
        ],
        reduce: path,
        do: (path -> String.replace(path, part, id))
  end

  defp send_empty(conn, method, route),
    do: dispatch(conn, @endpoint, method, url(route), if(method == "DELETE", do: nil, else: "{}"))

  test "every route that is not a GET says whether it ends voice seats" do
    assert Enum.sort(listed()) == Enum.sort(@expected)

    # The route exists and is reached: it refuses a missing session or proof.
    for {method, route, _} <- listed() do
      assert send_empty(request(), method, route).status in [401, 422], "#{method} #{inspect(route)}"
    end

    refute_received {:"$gen_call", _, _}
  end

  test "a method that a feature does not list is refused before the store is asked" do
    known = for {method, route, _} <- listed(), do: {method, route}

    for {_, route} <- known,
        method <- ~w(HEAD OPTIONS POST PUT PATCH DELETE),
        # An older role can have the ID "order", so PATCH and DELETE also match it.
        not (route == {:community, "/role-settings/order"} and method in ~w(PATCH DELETE)),
        {method, route} not in known do
      assert send_empty(auth(random()), method, route).status == 404, "#{method} #{inspect(route)}"
    end

    refute_received {:"$gen_call", _, _}
  end

  # A valid body and worker reply for every route that ends voice seats.
  defp samples do
    target = "m_" <> random()
    general = %{id: "general", name: "general", type: "text", parentId: nil, position: 0, topic: nil, slowmode: 0}
    role = %{id: "thread-1", name: "Talkers", color: nil, hoist: false, permissions: "1048576", position: 1}
    reply = %{changed: true, retry: false, voice: ["voice"]}

    [
      {"DELETE", {:community, "/membership"}, nil, %{}},
      {"PUT", {:community, "/channels"}, %{revision: 1, channels: [general]}, %{revision: 2}},
      {"PUT", {:community, "/roles"},
       %{revision: 1, roles: [], assignments: [], channels: [%{id: "general", overwrites: []}]}, %{revision: 2}},
      {"POST", {:community, "/role-settings"},
       role |> Map.drop([:id, :position]) |> Map.put(:requestId, "c"),
       Map.put(reply, :role, %{role | id: "role-" <> String.duplicate("A", 22)})},
      {"PATCH", {:community, "/role-settings/:id"},
       %{from: %{name: "Members"}, to: %{name: "Talkers"}, requestId: "p"}, Map.put(reply, :role, role)},
      {"DELETE", {:community, "/role-settings/:id"}, %{requestId: "d"}, reply},
      {"PUT", {:community, "/role-settings/order"}, %{from: ["a", "b"], to: ["b", "a"], requestId: "o"}, reply},
      {"PUT", {:community, "/role-settings/members/:id"},
       %{generation: 3, role: "thread-1", give: false, requestId: "m"}, reply},
      {"POST", {:community, "/moderation/timeouts"},
       %{target: target, target_generation: 3, duration_seconds: 60, request_id: "t"},
       %{member: target, generation: 3, until: 1_800_000_000_000, revision: 1, retry: false}},
      {"POST", {:community, "/moderation/kicks"}, %{target: target, target_generation: 3, request_id: "k"},
       %{member: target, generation: 3, revision: 4, retry: false}},
      {"POST", {:community, "/bans"}, %{target: target, request_id: "b"}, %{member: target, retry: false}},
      {"POST", {:community, "/ownership/transfer"}, %{target: target, target_generation: 3, revision: 1},
       %{member: target, revision: 2, retry: false}},
      {"PATCH", {:community, "/channel-settings/:id"},
       %{changes: %{name: %{from: "News", to: "Old news"}}, request_id: "u"},
       %{channel: "thread-1", retry: false, changed: true, voice: ["voice"]}},
      {"POST", {:community, "/channel-settings/:id/move"},
       %{from: %{parent: nil, after: nil}, to: %{parent: "top", after: nil}, request_id: "m"},
       %{channel: "thread-1", retry: false, changed: true, voice: ["voice"]}},
      {"POST", {:community, "/channel-settings/:id/delete"}, %{name: "General", request_id: "d"},
       %{channel: "thread-1", retry: false, changed: true, voice: ["voice"]}},
      {"PATCH", {:community, "/channel-permissions/:id"},
       %{
         changes: [
           %{type: "role", id: "everyone", from: %{allow: "0", deny: "0"}, to: %{allow: "0", deny: "1048576"}}
         ],
         request_id: "p"
       }, %{channel: "thread-1", retry: false, changed: true, voice: ["voice"]}},
      {"POST", {:community, "/channel-permissions/:id/sync"}, %{from: [], request_id: "s"},
       %{channel: "thread-1", retry: false, changed: true, voice: ["voice"]}}
    ]
  end

  # The same for the other routes: every worker reply in order, and whether
  # connected clients are told to reload. Voice routes have their own tests.
  defp keeping(%{private: key, config: config}) do
    me = "m_" <> random()
    time = "2026-01-02T03:04:05.000Z"
    att = "att-" <> String.duplicate("a", 64)
    text = %{id: "msg-1", authorId: me, content: "Hi", createdAt: time}
    starter = %{text | id: "fmsg-2"}

    thread = %{
      id: "thread-1",
      channelId: "thread-1",
      title: "A bug",
      authorId: me,
      tags: [],
      starterId: "fmsg-2",
      pinned: true,
      locked: false,
      archived: false,
      visibility: "public",
      createdAt: time,
      activityAt: time
    }

    sealed = ThreadMembers.seal(config, {"thread-1", "m_" <> String.duplicate("A", 43)}, 1)
    membership = %{membership: sealed, requestId: "r"}
    upload = %{channel: "general", nonce: "n", filename: "a", contentType: "text/plain", data: "aGk="}

    stored =
      upload
      |> Map.delete(:nonce)
      |> Map.merge(%{id: att, size: 2, sha256: String.duplicate("b", 64), createdAt: time})
      |> Map.put(:channelId, "general")

    invite = "inv-" <> String.duplicate("a", 32)

    made = %{id: invite, inviter: me, created: 1, expires: 60_001, remaining: 1, maxUses: 1}

    {:ok, proof} = MemberProof.verify(config, issue(key, me).token)
    offer = MemberProof.offer(config, proof, 0)
    asked = [active(me)]

    user = %{id: "1", username: me, global_name: nil, avatar: nil, discriminator: "0", intercord_id: me}
    helper = %{id: "helper", discordId: "123", name: "Helper", position: 1, color: nil, hoist: false,
               permissions: "0", editable: true, icon: nil, emoji: nil}
    everyone = %{helper | id: "everyone", discordId: "9", position: 0}
    icons = %{roles: [helper, everyone], own: "0"}
    emojis = %{emojis: [%{id: "123", name: "retro", animated: false}], canAdd: true, me: user}
    sticker = %{id: "123", name: "Cat", tags: "cat", description: nil}
    stickers = %{stickers: [sticker], canAdd: true, me: user}
    settings = %{revision: 1, name: "Retro", description: nil, direct: true, banner: sha("old") |> binary_part(0, 32)}
    reacted = %{changed: true, reactions: [%{emoji: "👍", count: 1, me: true}]}
    reactions = "/channels/:id/messages/:id/reactions"
    pin_replies = [%{changed: true}]
    questions = %{guild_id: "9", mode: 0, enabled: false, intercord_revision: 1, prompts: [], default_channel_ids: []}
    wishes = %{onboarding_responses: [], added_channel_ids: [], removed_channel_ids: [], show_all_channels: true,
               revision: 0, onboarding_revision: 1}
    poll = %{question: "Hi", answers: [%{id: 1, text: "Yes", count: 0, me: false}],
             multiple: false, endsAt: "2026-01-03T03:04:05.000Z", ended: false, voters: 0}

    [
      {"POST", {:community, "/membership/resume"}, %{proof: issue(key, me).token}, asked, :not_told},
      {"POST", {:community, "/membership/join"}, %{admission: offer, revision: 0}, asked, :told},
      {"DELETE", {:community, "/membership/session"}, nil, [%{}], :not_told},
      {"POST", {:community, "/membership/session/renew"}, %{next: sha("next")}, asked, :not_told},
      {"POST", {:community, "/ownership/consent"}, %{revision: 1}, [%{member: me, generation: 1, revision: 1}],
       :not_told},
      {"POST", {:community, "/read-state"},
       %{revision: 0, marks: [%{channel: "general", message: "msg-1", unread: false}]},
       [%{member: me, sign_in: "s", changed: true, revision: 1,
         positions: [%{channel: "general", message: "msg-1"}]}], :not_told},
      {"POST", {:community, "/search"}, %{content: "Hi"},
       asked ++ [%{origin: config.origin, communityId: config.community, messageSearch: 1},
                 %{messages: [], total: 0, atLeast: false, next: nil}], :not_told},
      {"PUT", {:community, "/settings"},
       %{
         revision: 1,
         from: %{name: "Retro", description: nil, direct: true},
         name: "Arcade",
         description: nil,
         direct: true,
         request_id: "r"
       }, [%{revision: 2, retry: false}],
       :told},
      {"PUT", {:community, "/settings/icon"}, %{from: nil, request_id: "icon-1", data: nil},
       asked ++ [%{}, %{icon: nil, changed: false, retry: false}], :not_told},
      {"POST", {:discord, "guilds/:id/emojis"}, %{name: "retro", image: "data:image/png;base64,aGk="},
       asked ++ [emojis, %{emoji: "123", changed: true, retry: false}], :told},
      {"PATCH", {:discord, "guilds/:id/emojis/:id"}, %{name: "games"},
       asked ++ [emojis, %{emoji: "123", changed: true, retry: false}], :told},
      {"DELETE", {:discord, "guilds/:id/emojis/:id"}, nil,
       asked ++ [emojis, %{emoji: "123", changed: false, retry: false}], :not_told},
      {"PATCH", {:discord, "guilds/:id/roles/:id"}, %{unicode_emoji: "🎉"},
       asked ++ [icons, %{icon: nil, emoji: "🎉", changed: true, retry: false}], :told},
      {"POST", {:discord, "guilds/:id/stickers"}, {:form, %{"name" => "Cat", "tags" => "cat", "file" => "picture"}},
       asked ++ [stickers, %{sticker: "123", changed: true, retry: false}], :told},
      {"PATCH", {:discord, "guilds/:id/stickers/:id"}, %{name: "Dog"},
       asked ++ [stickers, %{sticker: "123", changed: true, retry: false}], :told},
      {"DELETE", {:discord, "guilds/:id/stickers/:id"}, nil,
       asked ++ [stickers, %{sticker: "123", changed: false, retry: false}], :not_told},
      {"PATCH", {:discord, "guilds/:id"}, %{banner: nil},
       asked ++ [settings, %{banner: nil, changed: true, retry: false}], :told},
      {"PUT", {:community, "/automod"}, %{revision: 1, rules: [], request_id: "r"},
       asked ++ [%{revision: 2, retry: false}], :not_told},
      {"POST", {:community, "/channel-settings"}, %{name: "News", type: "text", parent: nil, request_id: "c"},
       [%{channel: "c-1", retry: false, changed: true, voice: []}], :told},
      {"POST", {:community, "/moderation/timeout-removals"}, %{target: me, target_generation: 3, request_id: "u"},
       [%{member: me, generation: 3, revision: 2, retry: false}], :told},
      {"POST", {:community, "/bans/removals"}, %{target: me, request_id: "u"}, [%{member: me, retry: false}], :not_told},
      {"POST", {:community, "/invites"}, %{max_age: 60, max_uses: 1, request_id: "r"},
       [%{retry: false, code: true, invite: made}], :not_told},
      {"POST", {:community, "/invites/revoke"}, %{id: invite, request_id: "r"}, [%{invite: invite, retry: false}],
       :not_told},
      {"POST", {:community, "/attachments"}, upload, asked ++ [%{attachment: stored, replay: false}], :not_told},
      {"POST", "/v1/channels/:id/messages", %{nonce: "n", content: "Hi"}, asked ++ [%{message: text, replay: false}],
       :not_told},
      {"POST", {:community, "/channels/:id/messages"}, %{nonce: "n", content: "Hi"},
       asked ++ [%{message: text, replay: false}], :not_told},
      {"PATCH", {:community, "/channels/:id/messages/:id"}, %{nonce: "n", content: "Hi"},
       asked ++ [%{message: Map.put(text, :editedAt, time), replay: false}], :not_told},
      {"DELETE", {:community, "/channels/:id/messages/:id"}, %{nonce: "n"}, asked ++ [%{id: "msg-1", replay: false}],
       :not_told},
      {"POST", {:community, "/channels/:id/polls"}, %{nonce: "n", question: "Hi", answers: [%{text: "Yes"}]},
       asked ++ [%{message: Map.put(text, :poll, poll), replay: false}], :not_told},
      {"PUT", {:community, "/channels/:id/polls/:id/vote"}, %{answers: []},
       [%{changed: false, poll: poll}], :not_told},
      {"POST", {:community, "/channels/:id/polls/:id/end"}, nil,
       [%{changed: false, poll: %{poll | ended: true}}], :not_told},
      {"PUT", {:discord, "guilds/:id/onboarding"}, %{enabled: false},
       [%{onboarding: questions, changed: true, retry: false}], :told},
      {"PUT", {:discord, "guilds/:id/onboarding-responses"}, wishes,
       [%{responses: Map.merge(wishes, %{guild_id: "9", intercord_id: me, enabled: true, pending: false, channel_ids: nil})}],
       :not_told},
      {"PUT", @pin_route, nil, pin_replies, :not_told},
      {"DELETE", @pin_route, nil, pin_replies, :not_told},
      {"PUT", {:community, reactions <> "/:id/@me"}, nil, [reacted], :not_told},
      {"DELETE", {:community, reactions <> "/:id/@me"}, nil, [reacted], :not_told},
      {"DELETE", {:community, reactions <> "/:id/:id"}, %{nonce: "n"}, [reacted], :not_told},
      {"DELETE", {:community, reactions <> "/:id"}, %{nonce: "n"}, [reacted], :not_told},
      {"DELETE", {:community, reactions}, %{nonce: "n"}, [reacted], :not_told},
      {"POST", {:community, "/forums/:id/threads"}, %{nonce: "n", title: "A bug", tags: [], content: "Hi"},
       asked ++ [%{thread: thread, starter: starter, replay: false}], :not_told},
      {"POST", {:community, "/threads/:id/messages"}, %{nonce: "n", content: "Hi"},
       asked ++ [%{thread: thread, message: %{text | id: "fmsg-3"}, replay: false}], :not_told},
      {"PATCH", {:community, "/threads/:id"}, %{nonce: "n", pinned: true}, [%{thread: thread, replay: false}],
       :not_told},
      {"PUT", {:community, "/threads/:id/members/:id"}, membership, [%{changed: false}], :not_told},
      {"DELETE", {:community, "/threads/:id/members/:id"}, membership, [%{changed: false}], :not_told}
    ]
  end

  # Another member is in a call while the request runs. Each reply is a worker
  # answer, or `nil` when it never comes.
  defp offer_pictures do
    names = [:expressions, :stickers, :banner]
    for name <- names, do: :persistent_term.put({MemberStore, name}, true)
    on_exit(fn -> for name <- names, do: :persistent_term.erase({MemberStore, name}) end)
  end

  defp encoded({:form, fields}) do
    parts = for {name, value} <- fields, do: ~s(--x\r\nContent-Disposition: form-data; name="#{name}"\r\n\r\n#{value}\r\n)
    {"multipart/form-data; boundary=x", Enum.join(parts) <> "--x--"}
  end

  defp encoded(body), do: {"application/json", body && Jason.encode!(body)}

  defp outcome(method, route, body, replies) do
    scope = {"https://intercord.test", id()}
    :ok = VoiceLeases.cancel_authority(scope)
    {:ok, reservation} = VoiceLeases.reserve(scope, "another session")

    {:ok, _} =
      VoiceLeases.admit(reservation, %{
        member: "m_" <> random(),
        generation: 1,
        channel: "voice",
        seat: "listen",
        session_expires: System.system_time(:millisecond) + 60_000
      })

    task =
      Task.async(fn ->
        {type, body} = encoded(body)
        random() |> auth() |> put_req_header("content-type", type) |> dispatch(@endpoint, method, url(route), body)
      end)

    for reply <- List.wrap(replies) do
      {from, _} = command()
      if is_map(reply), do: respond(from, reply), else: GenServer.reply(from, reply)
    end

    status = Task.await(task).status
    if Process.whereis(LiveFeed), do: :sys.get_state(LiveFeed)
    reviewed()
    seats = map_size(:sys.get_state(VoiceLeases).leases)
    told = clients_told()
    refute_received {:"$gen_call", _, _}
    {status, seats, told}
  end

  # The answer does not wait for the review.
  defp reviewed do
    if Enum.any?(:sys.get_state(VoiceLeases).leases, fn {_, lease} -> lease.check != nil end) do
      Process.sleep(1)
      reviewed()
    end
  end

  defp clients_told do
    receive do
      {:live, %{kind: "update"}} -> :told
    after
      0 -> :not_told
    end
  end

  test "every route that ends voice seats does so when it changed something or may have" do
    ends = for {method, route, effect} <- listed(), effect != :keeps_voice, do: {method, route}

    assert Enum.sort(ends) == Enum.sort(for {method, route, _, _} <- samples(), do: {method, route})
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for {method, route, body, reply} <- samples() do
      label = "#{method} #{inspect(route)}"
      # Saved: seats end and connected clients are told.
      status = if route == {:community, "/membership"}, do: 204, else: 200
      assert outcome(method, route, body, [reply, %{allowed: [false]}]) == {status, 0, :told}, label

      # Unclear: no answer, an unknown error, or a success that makes no sense.
      # Live connections check their rights again, as the change may be saved.
      for unclear <- [nil, %{ok: false, error: "unknown"}, %{ok: true, odd: 1}] do
        assert outcome(method, route, body, [unclear]) == {503, 0, :told}, "#{label} #{inspect(unclear)}"
      end
    end
  end

  test "a route that tells clients also does so when its answer was lost, and ends no seat", context do
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    offer_pictures()
    :persistent_term.put({MemberStore, :onboarding}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :onboarding}) end)
    thumbnail_service(context.config)

    for {method, route, body, replies, :told} <- keeping(context) do
      label = "#{method} #{inspect(route)}"
      # The last request is the change.
      outcome = fn last -> outcome(method, route, body, Enum.drop(replies, -1) ++ [last]) end

      for unclear <- [nil, %{ok: false, error: "unknown"}, %{ok: true, odd: 1}] do
        assert outcome.(unclear) == {503, 1, :told}, "#{label} #{inspect(unclear)}"
      end

      # The worker changed nothing, also when it never got the request or gave up.
      assert outcome.(%{ok: false, error: "denied"}) == {403, 1, :not_told}, label

      for refusal <- [:not_sent, %{ok: false, error: "unavailable"}] do
        assert outcome.(refusal) == {503, 1, :not_told}, "#{label} #{inspect(refusal)}"
      end
    end
  end

  test "a join is announced even if its session has no time left", context do
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)
    join = {:community, "/membership/join"}
    {method, ^join, body, [reply], :told} = Enum.find(keeping(context), &(elem(&1, 1) == join))

    assert outcome(method, join, body, [%{reply | expires: 1}]) == {503, 1, :told}
  end

  test "a changed channel reviews seats, and a repeat ends none" do
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)
    named = for {method, route, :channels} <- listed(), do: {method, route}
    assert named != []

    for {method, route, body, reply} <- samples(), {method, route} in named do
      label = "#{method} #{inspect(route)}"
      assert outcome(method, route, body, %{reply | voice: ["another"]}) == {200, 1, :told}, label
      assert outcome(method, route, body, %{reply | voice: []}) == {200, 1, :told}, label
      same = %{reply | changed: false, voice: []}
      # Anyone with the right can send these as often as they like.
      assert outcome(method, route, body, same) == {200, 1, :not_told}, label
      assert outcome(method, route, body, %{same | retry: true}) == {200, 1, :not_told}, label
    end
  end

  test "a repeated transfer ends voice seats only if its first answer never arrived" do
    restart = fn ->
      :ok = stop_supervised(VoiceLeases)
      start_supervised!(VoiceLeases)
    end

    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)
    target = "m_" <> random()

    transfer = fn revision, reply, reviewed ->
      body = %{target: target, target_generation: 3, revision: revision - 1, request_id: "t-#{revision}"}
      replies = if reviewed, do: [reply, %{allowed: [false]}], else: [reply]
      outcome("POST", {:community, "/ownership/transfer"}, body, replies)
    end

    first = &transfer.(&1, %{member: target, revision: &1, retry: false}, true)
    repeat = &transfer.(&1, %{member: target, revision: &1, retry: true}, &2)

    # The first answer arrived. The former owner can repeat the request forever.
    assert first.(5) == {200, 0, :told}
    for _ <- 1..3, do: assert(repeat.(5, false) == {200, 1, :not_told})
    assert repeat.(4, false) == {200, 1, :not_told}

    # It was lost. Seats end at once, and again when the repeat is answered: the
    # commit may have come after the loss, and a seat in between.
    assert transfer.(6, nil, false) == {503, 0, :told}
    assert repeat.(6, true) == {200, 0, :told}
    for revision <- [6, 5, 6], do: assert(repeat.(revision, false) == {200, 1, :not_told})

    # After a restart this gateway has seen no answer.
    restart.()
    assert repeat.(6, true) == {200, 0, :told}
    assert repeat.(6, false) == {200, 1, :not_told}

    # A real transfer always counts, even if a restored backup counts lower.
    assert first.(2) == {200, 0, :told}
    assert repeat.(2, false) == {200, 1, :not_told}
    assert repeat.(3, true) == {200, 0, :told}
  end

  # Runs `request` while another member is in a call, and counts the seats left.
  defp seats_after(request, replies \\ []) do
    scope = {"https://intercord.test", id()}
    :ok = VoiceLeases.cancel_authority(scope)
    {:ok, reservation} = VoiceLeases.reserve(scope, "another session")
    expires = System.system_time(:millisecond) + 60_000
    seat = %{member: "m_" <> random(), generation: 1, channel: "voice", seat: "listen", session_expires: expires}
    {:ok, _} = VoiceLeases.admit(reservation, seat)
    task = Task.async(request)

    for reply <- replies do
      {from, _} = command()
      if reply, do: respond(from, reply), else: GenServer.reply(from, nil)
    end

    status = Task.await(task).status
    refute_received {:"$gen_call", _, _}
    {status, map_size(:sys.get_state(VoiceLeases).leases)}
  end

  test "clients are told to reload only after the lease process knows of the change" do
    scope = {"https://intercord.test", id()}
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for {method, route, body, reply} <- samples() do
      task =
        Task.async(fn ->
          dispatch(auth(random()), @endpoint, method, url(route), body && Jason.encode!(body))
        end)

      {from, _} = command()
      :sys.suspend(VoiceLeases)
      respond(from, reply)
      # A seat could still be renewed, so a client that reloads now is too early.
      refute_receive {:live, _}, 100
      :sys.resume(VoiceLeases)
      assert Task.await(task).status in [200, 204]
      assert_receive {:live, %{kind: "update"}}
      assert {:ok, %{seats: []}, _} = VoiceLeases.subscribe(scope)
    end
  end

  test "a malformed request ends nobody's voice seat, whoever sends it" do
    for {method, route, body, _} <- samples(), body != nil do
      valid = Jason.encode!(body)
      plain = &put_req_header(&1, "content-type", "text/plain")

      for {conn, body, status} <- [
            {auth(random()), "", 400},
            {auth(random()), String.slice(valid, 0..-2//1), 400},
            {auth(random()), valid <> String.duplicate(" ", 262_144), 413},
            {plain.(auth(random())), valid, 415},
            {request(), valid, 401}
          ] do
        assert seats_after(fn -> dispatch(conn, @endpoint, method, url(route), body) end) == {status, 1},
               "#{method} #{inspect(route)} #{status}"
      end
    end
  end

  test "reading changes no rights, so it ends nobody's voice seat" do
    member = "m_" <> random()

    for path <- [
          "",
          "/channels",
          "/channels/live",
          "/roles",
          "/role-settings",
          "/ownership",
          "/moderation/timeouts",
          "/attachments/att-" <> String.duplicate("a", 64),
          "/forums/help/threads",
          "/threads/thread-1"
        ] do
      # The worker's answer is lost, as it is when its queue is slow.
      assert seats_after(fn -> get(auth(random()), community() <> path) end, [nil]) == {503, 1}, path
    end

    for {path, reply} <- [
          {community() <> "/ownership", %{owner: member, revision: 1, targets: []}},
          {community() <> "/channels", %{revision: 1, channels: [], members: [member]}},
          {"/v1/channels/general/messages", %{members: [member], messages: []}}
        ] do
      assert seats_after(fn -> get(auth(random()), path) end, [reply]) == {200, 1}, path
    end
  end

  test "a refusal changed nothing, so it ends nobody's voice seat" do
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)

    for {method, route, body, _} <- samples() do
      for {reply, status} <- [
            {%{error: "unauthorized"}, 401},
            {%{error: "denied"}, 403},
            {%{error: "not_found"}, 404},
            {%{error: "conflict"}, 409},
            {%{error: "invalid"}, 422},
            # With the wait, and as workers from before it answer.
            {%{error: "rate_limited", retryAfterMs: 5_000, slowmode: true}, 429},
            {%{error: "rate_limited"}, 429}
          ] do
        assert outcome(method, route, body, Map.put(reply, :ok, false)) == {status, 1, :not_told},
               "#{method} #{inspect(route)} #{inspect(reply)}"
      end

      # The worker never received the command.
      assert outcome(method, route, body, :not_sent) == {503, 1, :not_told}

      # The worker gave up before its commit.
      unchanged = %{ok: false, error: "unavailable"}
      assert outcome(method, route, body, unchanged) == {503, 1, :not_told}

      # The gateway refused the body and asked nobody.
      if body, do: assert(outcome(method, route, %{}, []) == {422, 1, :not_told})
    end
  end

  test "a lost answer to a route that takes no rights ends nobody's voice seat" do
    assert outcome("POST", {:community, "/ownership/consent"}, %{revision: 1}, [nil]) == {503, 1, :not_told}
    assert outcome("DELETE", {:community, "/membership/session"}, nil, [nil]) == {503, 1, :not_told}
  end

  test "a join, a forum post and every other route that takes no rights keeps calls alive", context do
    :persistent_term.put({MemberStore, :onboarding}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :onboarding}) end)
    start_supervised!({SearchLimit, []})
    {:ok, _, _} = LiveFeed.subscribe_catalog("https://intercord.test", id(), nil)
    :persistent_term.put({MemberStore, :community_icon}, true)
    :persistent_term.put({MemberStore, :pins}, true)
    :persistent_term.put({MemberStore, :polls}, true)
    :persistent_term.put({MemberStore, :private_threads}, true)
    on_exit(fn ->
      :persistent_term.erase({MemberStore, :community_icon})
      :persistent_term.erase({MemberStore, :pins})
      :persistent_term.erase({MemberStore, :polls})
      :persistent_term.erase({MemberStore, :private_threads})
    end)
    offer_pictures()
    start_supervised!(CommunityIcon)
    thumbnail_service(context.config)
    samples = keeping(context)
    keeps = for {method, route, :keeps_voice} <- listed(), do: {method, route}
    # These have tests of their own, as they need the calls to run. stage_test.exs has the second.
    voice = for {_, {kind, path}} = route <- keeps, {kind, path} == {:discord, "guilds/:id/voice-states/:id"} or String.starts_with?(path, "/voice/"), do: route
    assert Enum.sort(keeps -- voice) == Enum.sort(for {method, route, _, _, _} <- samples, do: {method, route})

    for {method, route, body, replies, told} <- samples do
      # Without a reaction, the answer still names the others.
      status = if route == @pin_route or (method == "DELETE" and not (inspect(route) =~ ~r{/reactions|/members/})), do: 204, else: 200
      status = if route in [{:discord, "guilds/:id/emojis"}, {:discord, "guilds/:id/stickers"}], do: 201, else: status
      assert outcome(method, route, body, replies) == {status, 1, told}, "#{method} #{inspect(route)}"
    end
  end

  test "voice seats end even when nobody can be told" do
    :ok = Supervisor.terminate_child(Intercord.Gateway.Supervisor, LiveFeed)
    on_exit(fn -> {:ok, _} = Supervisor.restart_child(Intercord.Gateway.Supervisor, LiveFeed) end)

    for {method, route, body, reply} <- samples() do
      status = if route == {:community, "/membership"}, do: 204, else: 200

      assert outcome(method, route, body, [reply, %{allowed: [false]}]) == {status, 0, :not_told},
             "#{method} #{inspect(route)}"
    end
  end
end
