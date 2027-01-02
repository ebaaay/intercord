defmodule Intercord.Gateway.Member.MemberDirectoryTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.MemberStore

  @origin "https://intercord.test"
  @alphabet "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  @nothing String.duplicate("A", 16)

  defp path(known \\ nil),
    do: community() <> "/directory" <> if(known, do: "?known=" <> known, else: "")

  # 66 digests. Each given section gets one that differs from "nothing".
  defp digests(sections, letter \\ "b") do
    Enum.map_join(0..65, fn n ->
      if n in sections, do: String.duplicate(letter, 16), else: @nothing
    end)
  end

  defp member, do: "m_" <> random()

  defp bucket(ids) do
    index = ids |> hd() |> index()
    %{"index" => index, "members" => Enum.map(ids, &%{"id" => &1, "roleIds" => []})}
  end

  defp index(id), do: @alphabet |> :binary.match(binary_part(id, 2, 1)) |> elem(0)

  defp head(owner) do
    %{
      "owner" => owner,
      "can" => %{
        "manageCommunity" => false,
        "manageRoles" => false,
        "manageChannels" => false,
        "editChannels" => false,
        "managePermissions" => false,
        "moderate" => false,
        "kick" => false,
        "ban" => false
      },
      "roles" => [
        %{"id" => "everyone", "name" => "@everyone", "position" => 0, "color" => nil, "hoist" => false},
        %{"id" => "mods", "name" => "Mods", "position" => 1, "color" => "#ff0000", "hoist" => true}
      ],
      "channels" => [
        %{"id" => "games", "name" => "Games", "type" => "category"},
        %{
          "id" => "general",
          "name" => "general",
          "type" => "text",
          "categoryId" => "games",
          "topic" => nil,
          "slowmode" => 0,
          "canSend" => true,
          "canAttach" => true,
          "canReact" => false
        },
        %{
          "id" => "help",
          "name" => "Help",
          "type" => "forum",
          "categoryId" => nil,
          "topic" => "Questions",
          "slowmode" => 5,
          "canPost" => true,
          "canModerate" => false,
          "forum" => %{
            "guidelines" => "Be kind.",
            "tags" => [%{"id" => "bug", "name" => "Bug", "required" => false, "restricted" => false}]
          }
        },
        %{
          "id" => "voice",
          "name" => "Voice",
          "type" => "voice",
          "categoryId" => "games",
          "topic" => nil,
          "slowmode" => 0,
          "canConnect" => true,
          "canSpeak" => false
        }
      ]
    }
  end

  defp full(owner) do
    page = bucket([owner])

    %{
      "version" => 1,
      "digests" => digests([0, 1, page["index"] + 2]),
      "head" => head(owner),
      "latest" => %{"general" => "msg-2"},
      "buckets" => [page]
    }
  end

  defp read(token, known, reply) do
    task = Task.async(fn -> get(auth(token), path(known)) end)
    expected = %{"op" => "directory", "session" => sha(token)}
    answer(if(known, do: Map.put(expected, "known", known), else: expected), reply)
    Task.await(task)
  end

  test "role snowflakes require an explicit request and are validated" do
    key = {Intercord.Gateway.MemberStore, :message_mentions}
    :persistent_term.put(key, false)
    on_exit(fn -> :persistent_term.erase(key) end)
    token = random()
    query = path() <> "?roleIds=true"
    assert get(auth(token), query).status == 404
    :persistent_term.put(key, true)

    reply = full(member())
    roles = Enum.zip_with(reply["head"]["roles"], ["1", "18446744073709551615"], &Map.put(&1, "discordId", &2))
    channels = Enum.map(reply["head"]["channels"], fn channel ->
      if channel["type"] in ["text", "announcement"], do: Map.put(channel, "canMentionAll", true), else: channel
    end)
    extended = put_in(reply, ["head", "roles"], roles) |> put_in(["head", "channels"], channels)
    ask = fn reply ->
      task = Task.async(fn -> get(auth(token), query) end)
      answer(%{"op" => "directory", "session" => sha(token), "roleIds" => true}, reply)
      Task.await(task)
    end

    assert json_response(ask.(extended), 200) == extended
    assert read(token, nil, extended).status == 503
    assert ask.(reply).status == 503
    for id <- ["01", "18446744073709551616", 1, "1"] do
      assert ask.(put_in(extended, ["head", "roles"], [hd(roles), %{List.last(roles) | "discordId" => id}])).status == 503
    end

    # Only text and announcement channels say whether this member may mention
    # everyone, and a worker from before that says nothing.
    changed = fn change -> put_in(extended, ["head", "channels"], Enum.map(channels, change)) end
    text? = &(&1["type"] in ["text", "announcement"])
    for change <- [
          &if(text?.(&1), do: %{&1 | "canMentionAll" => "yes"}, else: &1),
          &Map.put(&1, "canMentionAll", true)
        ] do
      assert ask.(changed.(change)).status == 503
    end
    older = changed.(&Map.delete(&1, "canMentionAll"))
    assert json_response(ask.(older), 200) == older
  end

  test "the banner is asked for and checked only if the worker has one" do
    key = {Intercord.Gateway.MemberStore, :banner}
    on_exit(fn -> :persistent_term.erase(key) end)
    plain = full(member())
    shown = &put_in(plain, ["head", "banner"], &1)
    token = random()

    ask = fn reply ->
      task = Task.async(fn -> get(auth(token), path(nil)) end)
      answer(%{"op" => "directory", "session" => sha(token), "banner" => true}, reply)
      Task.await(task)
    end

    :persistent_term.put(key, false)
    assert read(token, nil, shown.(nil)).status == 503
    :persistent_term.put(key, true)
    for good <- [nil, String.duplicate("a", 32)], do: assert(json_response(ask.(shown.(good)), 200) == shown.(good))
    for bad <- [plain, shown.("a"), shown.(1)], do: assert(ask.(bad).status == 503)
  end

  test "the icons of roles are asked for and checked only if the worker has them" do
    key = {Intercord.Gateway.MemberStore, :expressions}
    on_exit(fn -> :persistent_term.erase(key) end)
    token = random()
    hash = String.duplicate("a", 32)
    plain = full(member())
    rights = %{"createExpressions" => true, "manageExpressions" => false}
    with_icons = fn all -> update_in(plain, ["head", "roles"], fn roles -> Enum.map(roles, &Map.merge(&1, all)) end) end
    icons = fn all -> all |> with_icons.() |> update_in(["head", "can"], &Map.merge(&1, rights)) end

    ask = fn reply ->
      task = Task.async(fn -> get(auth(token), path(nil)) end)
      answer(%{"op" => "directory", "session" => sha(token), "roleIcons" => true}, reply)
      Task.await(task)
    end

    :persistent_term.put(key, false)
    assert json_response(read(token, nil, plain), 200) == plain
    assert read(token, nil, icons.(%{"icon" => nil, "emoji" => nil})).status == 503
    assert read(token, nil, update_in(plain, ["head", "can"], &Map.merge(&1, rights))).status == 503
    :persistent_term.put(key, true)

    for good <- [%{"icon" => nil, "emoji" => nil}, %{"icon" => hash, "emoji" => nil}, %{"icon" => nil, "emoji" => "🛡️"}],
        do: assert(json_response(ask.(icons.(good)), 200) == icons.(good))

    for bad <- [
          %{},
          %{"icon" => hash},
          %{"icon" => hash, "emoji" => "🛡️"},
          %{"icon" => "a", "emoji" => nil},
          %{"icon" => nil, "emoji" => ""},
          %{"icon" => nil, "emoji" => String.duplicate("🛡️", 10)},
          %{"icon" => nil, "emoji" => nil, "data" => "x"}
        ],
        do: assert(ask.(icons.(bad)).status == 503)

    for bad <- [
          %{},
          Map.delete(rights, "createExpressions"),
          Map.delete(rights, "manageExpressions"),
          %{rights | "createExpressions" => 1},
          %{rights | "manageExpressions" => nil},
          Map.put(rights, "other", true)
        ] do
      reply = with_icons.(%{"icon" => nil, "emoji" => nil})
      assert ask.(update_in(reply, ["head", "can"], &Map.merge(&1, bad))).status == 503
    end

    # An answer without a head has no roles.
    unchanged = Map.take(plain, ["version"]) |> Map.put("unchanged", true)
    task = Task.async(fn -> get(auth(token), path(plain["digests"])) end)
    {from, %{"roleIcons" => true}} = command()
    respond(from, unchanged)
    assert json_response(Task.await(task), 200) == unchanged
  end

  test "sends what the worker sent, once it is complete and valid" do
    token = random()
    owner = member()
    reply = full(owner)
    assert read(token, nil, reply) |> json_response(200) == reply

    # The next request names those digests, and nothing comes back twice.
    unchanged = %{"version" => 1, "unchanged" => true}
    assert read(token, reply["digests"], unchanged) |> json_response(200) == unchanged

    # A member with proven and private fields, for someone who may act on them.
    page = bucket([owner])
    [row] = page["members"]
    row = Map.merge(row, %{"discordId" => "175928847299117063", "roleIds" => ["mods"], "generation" => 3})
    delta = %{
      "version" => 1,
      "digests" => digests([0, 1]) |> replace(page["index"] + 2, "c"),
      "buckets" => [%{page | "members" => [row]}]
    }

    assert read(token, reply["digests"], delta) |> json_response(200) == delta

    # The last member of a group left. The digest alone says so.
    empty = %{"version" => 1, "digests" => digests([0, 1]), "buckets" => []}
    assert read(token, reply["digests"], empty) |> json_response(200) == empty
  end

  test "later rights keep the old directory shape, each with one optional boolean" do
    reply = full(member())
    head = reply["head"]
    for right <- ["editRoles", "viewAuditLog"],
        {given, status} <- [{true, 200}, {false, 200}, {nil, 503}, {1, 503}] do
      can = Map.put(head["can"], right, given)
      assert read(random(), nil, %{reply | "head" => %{head | "can" => can}}).status == status
    end
  end

  test "a worker from before canReact is served, and the client learns that nobody said" do
    reply = full(member())
    head = reply["head"]
    [category, text | rest] = head["channels"]
    older = %{reply | "head" => %{head | "channels" => [category, Map.delete(text, "canReact") | rest]}}
    assert read(random(), nil, older) |> json_response(200) == older
  end

  test "what a member may do with threads comes only to whoever asks, and is checked" do
    key = {MemberStore, :thread_rights}
    on_exit(fn -> :persistent_term.erase(key) end)
    token = random()
    both = path() <> "?threadRights=true"

    # An older worker refuses the field, so it is never asked.
    for {known, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put(key, known)
      assert get(auth(token), both).status == status
    end

    :persistent_term.put(key, true)
    reply = full(member())
    rights = %{"canCreatePublicThreads" => true, "canCreatePrivateThreads" => false, "canSendInThreads" => true, "canManageThreads" => false}
    [category, text | rest] = reply["head"]["channels"]
    with_channels = &put_in(reply, ["head", "channels"], &1)
    news = Map.merge(text, %{"id" => "news", "type" => "announcement"})
    told = with_channels.([category, Map.merge(text, rights), Map.merge(news, rights) | rest])

    ask = fn query, fields, reply ->
      task = Task.async(fn -> get(auth(token), path() <> "?" <> query) end)
      answer(Map.merge(%{"op" => "directory", "session" => sha(token)}, fields), reply)
      Task.await(task)
    end

    asked = %{"threadRights" => true}
    assert ask.("threadRights=true", asked, told) |> json_response(200) == told
    unchanged = %{"version" => 1, "unchanged" => true}
    known = digests([0])

    for query <- ["known=#{known}&threadRights=true", "threadRights=true&known=#{known}"],
        do: assert(ask.(query, Map.put(asked, "known", known), unchanged).status == 200)

    # Nobody asked, so no client gets a field that it does not know.
    assert read(token, nil, told).status == 503

    # Together with the IDs of roles, which have a field of their own in each channel.
    mentions = {MemberStore, :message_mentions}
    on_exit(fn -> :persistent_term.erase(mentions) end)
    :persistent_term.put(mentions, true)
    older = digests([0], "c")
    roles = Enum.zip_with(reply["head"]["roles"], ["1", "2"], &Map.put(&1, "discordId", &2))
    add = fn channels, fields -> Enum.map(channels, &if(&1["type"] in ["text", "announcement"], do: Map.merge(&1, fields), else: &1)) end
    all = told |> put_in(["head", "roles"], roles) |> update_in(["head", "channels"], &add.(&1, %{"canMentionAll" => true}))
    fields = Map.merge(asked, %{"roleIds" => true, "known" => older})

    for query <- ["known=#{older}&roleIds=true&threadRights=true", "threadRights=true&known=#{older}&roleIds=true"],
        do: assert(ask.(query, fields, all) |> json_response(200) == all)

    assert ask.("roleIds=true&threadRights=true", Map.delete(fields, "known"), put_in(all, ["head", "channels"], add.(reply["head"]["channels"], %{"canMentionAll" => true}))).status == 503

    wrong =
      [with_channels.([category, Map.merge(text, rights), news | rest]), with_channels.([category, text | rest])] ++
        for({name, _} <- rights, do: with_channels.([category, text |> Map.merge(rights) |> Map.delete(name) | rest])) ++
        for({name, _} <- rights, do: with_channels.([category, text |> Map.merge(rights) |> Map.put(name, 1) | rest])) ++
        for(other <- [category | rest], do: with_channels.([category, Map.merge(text, rights) | rest] |> Enum.map(&if(&1 == other, do: Map.merge(&1, rights), else: &1)))) ++
        [with_channels.([category, text |> Map.merge(rights) |> Map.put("canPinThreads", true) | rest])]

    for reply <- wrong, do: assert(ask.("threadRights=true", asked, reply).status == 503)

    for query <- ["threadRights=true&threadRights=true", "roleIds=true&threadRights=true&threadRights=true", "threadRights=1",
                  "threadRights", "threadRights=true&", "threadRights=true&known=", "threadRights=true&other=true",
                  "known=#{known}&known=#{known}", "roleIds=true&roleIds=true"],
        do: assert(get(auth(token), path() <> "?" <> query).status == 400, query)
  end

  test "a stage has three rights of its own, and no others" do
    token = random()
    stage = %{"id" => "hall", "name" => "Hall", "type" => "stage", "categoryId" => "games", "topic" => nil, "slowmode" => 0,
              "canConnect" => true, "canRequestToSpeak" => true, "canModerateStage" => false}
    with_stage = fn stage -> update_in(full(member()), ["head", "channels"], &(&1 ++ [stage])) end
    reply = with_stage.(stage)
    assert read(token, nil, reply) |> json_response(200) == reply

    for name <- ["canConnect", "canRequestToSpeak", "canModerateStage"], wrong <- [Map.delete(stage, name), %{stage | name => nil}],
        do: assert(read(token, nil, with_stage.(wrong)).status == 503)

    for more <- [%{"canSpeak" => true}, %{"canStream" => true}, %{"type" => "voice"}],
        do: assert(read(token, nil, with_stage.(Map.merge(stage, more))).status == 503)
  end

  test "whether a member may share a picture comes only to whoever asks, beside the rights in threads" do
    for name <- [:pictures, :thread_rights], do: on_exit(fn -> :persistent_term.erase({MemberStore, name}) end)
    token = random()
    path = path() <> "?streamRights=true"

    for {known, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put({MemberStore, :pictures}, known)
      assert get(auth(token), path).status == status
    end

    for name <- [:pictures, :thread_rights], do: :persistent_term.put({MemberStore, name}, true)
    reply = full(member())
    threads = %{"canCreatePublicThreads" => true, "canCreatePrivateThreads" => false, "canSendInThreads" => true, "canManageThreads" => false}
    add = fn reply, types, fields -> update_in(reply, ["head", "channels"], fn channels -> Enum.map(channels, &if(&1["type"] in types, do: Map.merge(&1, fields), else: &1)) end) end
    assert Enum.any?(reply["head"]["channels"], &(&1["type"] == "voice"))

    ask = fn query, fields, reply ->
      task = Task.async(fn -> get(auth(token), path() <> "?" <> query) end)
      answer(Map.merge(%{"op" => "directory", "session" => sha(token)}, fields), reply)
      Task.await(task)
    end

    for can <- [true, false] do
      told = add.(reply, ["voice"], %{"canStream" => can})
      assert ask.("streamRights=true", %{"streamRights" => true}, told) |> json_response(200) == told
      both = add.(told, ["text", "announcement"], threads)
      assert ask.("streamRights=true&threadRights=true", %{"streamRights" => true, "threadRights" => true}, both) |> json_response(200) == both
      # Nobody asked.
      assert read(token, nil, told).status == 503
    end

    for wrong <- [reply, add.(reply, ["voice"], %{"canStream" => 1}), add.(reply, ["voice", "text"], %{"canStream" => true}), add.(reply, ["voice"], %{"canStream" => true, "more" => true})],
        do: assert(ask.("streamRights=true", %{"streamRights" => true}, wrong).status == 503)

    # The longest question that a client has.
    long = "known=#{digests([0])}&roleIds=true&threadRights=true&streamRights=true"
    :persistent_term.put({MemberStore, :message_mentions}, false)
    on_exit(fn -> :persistent_term.erase({MemberStore, :message_mentions}) end)
    assert get(auth(token), path() <> "?" <> long).status == 404
    for query <- ["streamRights=true&streamRights=true", "streamRights=1", "streamRights"], do: assert(get(auth(token), path() <> "?" <> query).status == 400)
  end

  defp replace(digests, section, letter) do
    rest = (section + 1) * 16

    binary_part(digests, 0, section * 16) <>
      String.duplicate(letter, 16) <> binary_part(digests, rest, byte_size(digests) - rest)
  end

  test "the owner's view carries permissions and the revision, and only together" do
    owner = member()
    reply = full(owner)
    can = %{
      "manageCommunity" => true,
      "manageRoles" => true,
      "manageChannels" => true,
      "editChannels" => true,
      "managePermissions" => true,
      "moderate" => true,
      "kick" => true,
      "ban" => true
    }
    roles = Enum.map(reply["head"]["roles"], &Map.merge(&1, %{"permissions" => "68608", "administrator" => false}))
    managed = Map.merge(reply["head"], %{"can" => can, "roles" => roles, "revision" => 4})
    assert read(random(), nil, %{reply | "head" => managed}).status == 200

    for wrong <- [
          Map.delete(managed, "revision"),
          %{managed | "roles" => reply["head"]["roles"]},
          %{managed | "can" => reply["head"]["can"]},
          Map.put(reply["head"], "revision", 4),
          Map.put(reply["head"], "roles", roles),
          %{managed | "roles" => Enum.map(roles, &%{&1 | "permissions" => "18446744073709551616"})},
          %{managed | "roles" => Enum.map(roles, &%{&1 | "permissions" => 8})}
        ] do
      assert read(random(), nil, %{reply | "head" => wrong}).status == 503
    end
  end

  test "who may act on members learns which roles make an administrator, and nobody else" do
    reply = full(member())
    head = reply["head"]
    told = Enum.map(head["roles"], &Map.put(&1, "administrator", &1["id"] == "mods"))
    status = &read(random(), nil, %{reply | "head" => Map.merge(head, &1)}).status
    # A member who is timed out learns until when.
    assert status.(%{"timedOutUntil" => 1_800_000_000_000}) == 200

    for right <- ["moderate", "kick", "ban"] do
      can = %{head["can"] | right => true}
      assert status.(%{"can" => can, "roles" => told}) == 200
      assert status.(%{"can" => can}) == 503
      assert status.(%{"can" => can, "roles" => Enum.map(told, &%{&1 | "administrator" => 1})}) == 503
    end

    assert status.(%{"roles" => told}) == 503
    assert status.(%{"can" => %{head["can"] | "moderate" => true, "ban" => 1}, "roles" => told}) == 503
  end

  test "refuses a malformed answer from the worker" do
    owner = member()
    good = full(owner)
    page = hd(good["buckets"])
    [row] = page["members"]
    head = good["head"]
    [category, text, forum, voice] = head["channels"]
    [everyone, mods] = head["roles"]
    other = if index(owner) == 0, do: 1, else: 0
    with_head = &%{good | "head" => Map.merge(head, &1)}
    with_channel = &with_head.(%{"channels" => [category, &1]})
    with_member = &%{good | "buckets" => [%{page | "members" => [Map.merge(row, &1)]}]}

    invalid = [
      %{good | "version" => 2},
      Map.put(good, "extra", true),
      Map.delete(good, "head"),
      Map.delete(good, "latest"),
      %{good | "digests" => String.slice(good["digests"], 1..-1//1)},
      %{good | "digests" => digests([])},
      # Announces members and never sends them, so a client would ask forever.
      %{good | "buckets" => []},
      %{good | "buckets" => [page, page]},
      %{good | "buckets" => [%{page | "members" => []}]},
      %{good | "buckets" => [%{page | "index" => other}]},
      %{good | "buckets" => [%{page | "members" => [row, row]}]},
      with_member.(%{"id" => "guest"}),
      with_member.(%{"discordId" => "0"}),
      with_member.(%{"discordId" => nil}),
      with_member.(%{"generation" => 0}),
      with_member.(%{"roleIds" => ["mods", "mods"]}),
      with_member.(%{"roleIds" => ["everyone"]}),
      with_member.(%{"name" => "Ann"}),
      %{good | "latest" => %{"general" => "2"}},
      %{good | "latest" => %{"general" => nil}},
      with_head.(%{"owner" => "guest"}),
      with_head.(%{"extra" => 1}),
      with_head.(%{"timedOutUntil" => nil}),
      with_head.(%{"timedOutUntil" => 0}),
      with_head.(%{"timedOutUntil" => 1.5}),
      with_head.(%{"timedOutUntil" => "1800000000000"}),
      with_head.(%{"timedOutUntil" => 9_007_199_254_740_992}),
      with_head.(%{"timedOutUntil" => 1_800_000_000_000, "extra" => 1}),
      with_head.(%{"can" => Map.delete(head["can"], "kick")}),
      with_head.(%{"can" => Map.delete(head["can"], "managePermissions")}),
      with_head.(%{"can" => %{head["can"] | "managePermissions" => 1}}),
      with_head.(%{"can" => Map.delete(head["can"], "ban")}),
      with_head.(%{"can" => Map.delete(head["can"], "editChannels")}),
      with_head.(%{"can" => %{head["can"] | "editChannels" => 1}}),
      with_head.(%{"can" => Map.delete(head["can"], "manageCommunity")}),
      with_head.(%{"can" => Map.put(head["can"], "manageCommunity", 1)}),
      with_head.(%{"roles" => [mods]}),
      with_head.(%{"roles" => [everyone, everyone]}),
      with_head.(%{"roles" => [everyone, %{mods | "color" => "red"}]}),
      with_head.(%{"roles" => [everyone, %{mods | "position" => 0}]}),
      with_head.(%{"roles" => [everyone, %{mods | "name" => "bad" <> <<0x202E::utf8>>}]}),
      with_head.(%{"channels" => [text]}),
      with_head.(%{"channels" => [category, text, text]}),
      with_channel.(Map.put(text, "overwrites", [])),
      with_channel.(Map.put(text, "position", 4)),
      with_channel.(Map.delete(text, "canSend")),
      with_channel.(Map.delete(text, "canAttach")),
      with_channel.(%{text | "canAttach" => "yes"}),
      with_channel.(%{text | "canReact" => 1}),
      with_channel.(Map.put(forum, "canReact", true)),
      with_channel.(Map.put(voice, "canReact", true)),
      with_channel.(%{text | "categoryId" => "hidden"}),
      with_channel.(%{text | "type" => "stage"}),
      with_channel.(Map.delete(forum, "canPost")),
      with_channel.(put_in(forum["forum"]["tags"], [])),
      with_channel.(Map.delete(voice, "canSpeak")),
      %{"version" => 1, "unchanged" => true}
    ]

    for reply <- invalid do
      assert read(random(), nil, reply).status == 503, inspect(reply)
    end

    # Sections that the client already holds must not come again either.
    assert read(random(), good["digests"], good).status == 503
  end

  test "names and topics that the worker accepts with spaces around them do not hide the directory" do
    owner = member()
    good = full(owner)
    [category, text | rest] = good["head"]["channels"]
    [everyone, mods] = good["head"]["roles"]
    pad = String.duplicate(" ", 9_000)
    longest = String.duplicate("\u{1F7E9}", 100)

    padded = [
      %{category | "name" => pad <> "Games" <> pad},
      %{text | "name" => longest <> pad, "topic" => pad <> String.duplicate("\u{1F7E9}", 1024)}
      | rest
    ]

    head = %{good["head"] | "channels" => padded, "roles" => [everyone, %{mods | "name" => pad <> longest}]}
    reply = %{good | "head" => head}
    assert read(random(), nil, reply) |> json_response(200) == reply

    # Still 100 characters, and still something besides the spaces.
    for name <- [longest <> "x", pad] do
      wrong = %{head | "channels" => [category, %{text | "name" => name} | rest]}
      assert read(random(), nil, %{reply | "head" => wrong}).status == 503
    end
  end

  defp in_group(letter), do: "m_" <> letter <> (random() |> binary_part(1, 42))

  test "refuses a group that the client holds and a member in the wrong group" do
    [first, second] = [in_group("a"), in_group("b")]
    [one, two] = [bucket([first]), bucket([second])]
    known = digests([0, 1, one["index"] + 2])
    both = replace(known, two["index"] + 2, "c")
    delta = %{"version" => 1, "digests" => both, "buckets" => [two]}
    assert read(random(), known, delta).status == 200
    # The rest of the answer is progress, so only the repeated group is wrong.
    assert read(random(), known, %{delta | "buckets" => [one, two]}).status == 503

    [row] = one["members"]
    mixed = %{two | "members" => two["members"] ++ [row]}
    assert read(random(), known, %{delta | "buckets" => [mixed]}).status == 503
  end

  test "accepts 5,000 members in one answer and refuses one more" do
    people = fn count ->
      0..(count - 1)
      |> Enum.group_by(&rem(&1, 64))
      |> Enum.sort()
      |> Enum.map(fn {index, numbers} ->
        letter = binary_part(@alphabet, index, 1)
        # The last character of a 43-character key has only 16 valid values.
        ids = Enum.map(numbers, &("m_" <> letter <> String.pad_leading("#{&1}", 41, "0") <> "A"))
        bucket(ids)
      end)
    end

    reply = fn buckets ->
      %{"version" => 1, "digests" => digests(Enum.to_list(2..65)), "buckets" => buckets}
    end

    assert read(random(), nil, reply.(people.(5_000))).status == 200
    assert read(random(), nil, reply.(people.(5_001))).status == 503
  end

  test "allows the worker a larger answer for the directory than for other reads" do
    limit = fn path ->
      task = Task.async(fn -> get(auth(random()), community() <> path) end)
      assert_receive {:"$gen_call", from, {_, _, limit}}, 1_000
      respond(from, %{ok: false, error: "denied"})
      assert Task.await(task).status == 403
      limit
    end

    # The largest roles and channels need about 4.2 MiB, members 512 KiB more.
    assert limit.("/directory") == 5 * 1024 * 1024
    assert limit.("/roles") == 1024 * 1024
  end

  test "refuses a wrong query, a missing session and other methods before the worker" do
    token = random()
    good = digests([0])

    for query <- [
          "known=",
          "known=" <> binary_part(good, 0, 1055),
          "known=" <> good <> "A",
          "known=" <> good <> "&known=" <> good,
          "known=" <> String.replace_prefix(good, "b", "%62"),
          "known=" <> String.replace_prefix(good, "b", "+"),
          "after=" <> good,
          "known"
        ] do
      assert get(auth(token), community() <> "/directory?" <> query).status == 400
    end

    assert get(request(), path()).status == 401
    assert get(auth("short"), path(good)).status == 401
    assert post(auth(token), path(), "{}").status == 404
    assert get(auth(token), community() <> "/directory/extra").status == 404
    assert get(%{auth(token) | host: "other.test"}, path()).status == 404
    assert get(auth(token), "/v1/communities/other/directory").status == 404
    refute_received {:"$gen_call", _, _}
  end

  test "a worker without the command, an ended session and a refusal fail closed" do
    for {error, status} <- [{"invalid", 422}, {"unauthorized", 401}, {"unavailable", 503}] do
      assert read(random(), nil, %{ok: false, error: error}).status == status
    end
  end

  test "a request that never reached the worker is tried again" do
    Process.unregister(MemberStore)
    token = random()
    owner = member()
    task = Task.async(fn -> get(auth(token), path()) end)
    Process.sleep(20)
    Process.register(self(), MemberStore)
    answer(%{"op" => "directory", "session" => sha(token)}, full(owner))
    assert Task.await(task).status == 200
  end

  test "metadata names the directory only when the worker has it" do
    metadata = fn ping ->
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, Map.merge(%{origin: @origin, communityId: id(), direct: true}, ping))
      task
    end

    task = metadata.(%{historyPagination: 1, memberDirectory: 1})
    answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
    assert (Task.await(task) |> json_response(200))["memberDirectory"] == %{"version" => 1}

    task = metadata.(%{historyPagination: 1})
    answer(%{"op" => "settings"}, %{name: "Retro Games", branding: %{version: 1}})
    refute Map.has_key?(Task.await(task) |> json_response(200), "memberDirectory")

    for ping <- [
          %{memberDirectory: 1},
          %{historyPagination: 1, memberDirectory: 2},
          %{historyPagination: 1, memberDirectory: true}
        ] do
      assert Task.await(metadata.(ping)).status == 503
    end
  end
end
