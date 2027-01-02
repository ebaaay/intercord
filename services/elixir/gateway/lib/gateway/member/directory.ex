defmodule Intercord.Gateway.Member.Directory do
  @moduledoc "Discovery, community metadata, the channel catalog and its live socket."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway
  alias Intercord.Gateway.{CommunityIcon, LinkCards, LiveSocket, MemberGateway, MemberProof, MemberStore, Thumbnails}
  alias Intercord.Gateway.Member.{CommunityText, Fields, Messages}
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1]
  import MemberGateway, only: [bearer: 1, body: 1]

  @max_revision Fields.max_revision()
  @max_attachment_bytes Fields.max_attachment_bytes()
  @max_message_attachments Fields.max_message_attachments()
  @invalid_forum_text ~r/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u

  # Clients take exactly this value, see docs/voice-chat.md. Another version gets a key of its own.
  @voice_chat %{version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true}
  # Beside it for clients that know cameras and screens.
  @voice_chat_v2 %{version: 2, transport: "sfu", encryption: "dtls-srtp", camera: true, screen: true}

  @impl true
  def dispatch(conn, config, "GET", {:community, "/channels/live"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, cursor} <- LiveSocket.cursor(conn.query_string),
         {:ok, %{"active" => true, "member" => member}} <-
           MemberStore.request(%{op: "auth", session: session}),
         true <- is_binary(member) do
      {:upgrade, conn, {config.origin, config.community, session, cursor}}
    else
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  def dispatch(_, config, "GET", "/.well-known/communities") do
    slug = Map.get(config, :slug, "retro")
    old_slugs = Map.get(config, :old_slugs, if(Map.has_key?(config, :slug), do: [], else: ["retro"]))
    communities = Map.new([slug | old_slugs], &{&1, config.community})
    {:ok, Gateway.discovery(config.origin, slug, communities)}
  end

  def dispatch(_, config, "GET", {:community, ""}) do
    with {:ok, policy} <- policy_state(config),
         {:ok, settings} <- settings(config) do
      metadata = %{
        id: config.community,
        name: settings["name"],
        branding: settings["branding"],
        membership: %{version: 1, direct: policy.direct},
        # Outside `membership`, whose exact keys older clients check.
        signIn: %{version: 1, issuer: config.issuer}
      }

      metadata =
        if policy.message_search, do: Map.put(metadata, :memberSearch, %{version: 1}), else: metadata

      metadata =
        if policy.history_pagination,
          do: Map.put(metadata, :historyPagination, %{version: 1}),
          else: metadata

      metadata =
        if policy.invites, do: Map.put(metadata, :invites, %{version: 1}), else: metadata

      metadata =
        if policy.message_attachments,
          do: Map.put(metadata, :messageAttachments, %{version: 1}),
          else: metadata

      # By the operator's settings, not by whether the SFU answers now. A client ends its
      # call when this is gone, and would not come back after a short loss of the SFU.
      metadata =
        if Map.get(config, :voice_enabled) == true,
          do: Map.put(metadata, :voiceChat, @voice_chat),
          else: metadata

      metadata =
        if Map.get(config, :voice_enabled) == true and policy.voice_pictures,
          do: Map.put(metadata, :voiceChatV2, @voice_chat_v2),
          else: metadata

      metadata =
        if Map.get(config, :voice_enabled) == true and policy.stages,
          do: Map.put(metadata, :stageChannels, %{version: 1}),
          else: metadata

      metadata =
        if policy.message_attachments and Map.get(config, :media_socket) != nil,
          do: Map.put(metadata, :attachmentThumbnails, %{version: 1}),
          else: metadata

      metadata =
        if policy.message_actions,
          do: Map.put(metadata, :memberMessageActions, %{version: 1}),
          else: metadata

      metadata = if policy.message_mentions, do: Map.put(metadata, :memberMentions, %{version: 1}), else: metadata
      metadata = if policy.mention_counts, do: Map.put(metadata, :memberMentionCounts, %{version: 1}), else: metadata
      # Only where the operator lets the host contact linked sites.
      metadata = if LinkCards.on?(config), do: Map.put(metadata, :linkPreviews, %{version: 1}), else: metadata
      metadata = if policy.message_polls, do: Map.put(metadata, :memberPolls, %{version: 1}), else: metadata
      metadata =
        if policy.private_threads,
          do: Map.merge(metadata, %{privateThreads: %{version: 1}, privateThreadNotices: %{version: 1}}),
          else: metadata

      metadata = if policy.thread_rights, do: Map.put(metadata, :threadRights, %{version: 1}), else: metadata
      metadata = if policy.thread_auto_archive, do: Map.put(metadata, :threadAutoArchive, %{version: 1}), else: metadata
      metadata = if policy.message_threads, do: Map.put(metadata, :messageThreads, %{version: 1}), else: metadata
      metadata = if policy.message_window, do: Map.put(metadata, :memberMessageWindow, %{version: 1}), else: metadata
      metadata = if policy.onboarding, do: Map.put(metadata, :memberOnboarding, %{version: 1}), else: metadata
      metadata = if policy.message_pins, do: Map.put(metadata, :memberPins, %{version: 1}), else: metadata

      metadata =
        if policy.attachment_dimensions,
          do: Map.put(metadata, :attachmentDimensions, %{version: 1}),
          else: metadata

      metadata =
        if policy.message_reactions,
          do: Map.put(metadata, :memberMessageReactions, %{version: 1}),
          else: metadata

      metadata =
        if policy.read_state,
          do: Map.merge(metadata, %{readState: %{version: 1}, unreadNotices: %{version: 1}}),
          else: metadata

      metadata =
        if policy.audit_log, do: Map.put(metadata, :auditLog, %{version: 1}), else: metadata

      metadata =
        if policy.auto_moderation, do: Map.put(metadata, :autoModeration, %{version: 1}), else: metadata

      metadata =
        if policy.typing,
          do: Map.put(metadata, :memberTyping, %{version: 1}),
          else: metadata

      metadata =
        if policy.member_directory,
          do: Map.put(metadata, :memberDirectory, %{version: 1}),
          else: metadata

      metadata =
        if policy.member_roles, do: Map.put(metadata, :memberRoles, %{version: 1}), else: metadata

      metadata =
        if policy.attachment_limits,
          do: Map.put(metadata, :attachmentLimits, policy.attachment_limits),
          else: metadata

      metadata =
        if policy.forum_pagination,
          do: Map.put(metadata, :forumPagination, %{version: 1}),
          else: metadata

      hash = settings["icon"]

      metadata =
        if policy.community_icon and (is_nil(hash) or CommunityIcon.hash?(hash)),
          do: Map.put(metadata, :communityIcon, %{version: 1, hash: hash, change: Map.get(config, :media_socket) != nil}),
          else: metadata

      change = Map.get(config, :media_socket) != nil and Thumbnails.sides?()
      metadata = if policy.expressions, do: Map.merge(metadata, %{memberEmoji: %{version: 1, change: change}, memberRoleIcons: %{version: 1, change: change}}), else: metadata

      metadata = if policy.message_stickers, do: Map.put(metadata, :memberMessageStickers, %{version: 1}), else: metadata
      metadata = if policy.banner, do: Map.put(metadata, :memberBanner, %{version: 1, change: change}), else: metadata
      metadata = if policy.stickers, do: Map.put(metadata, :memberStickers, %{version: 1, change: change}), else: metadata

      {:ok, if(policy.discord_api, do: Map.put(metadata, :memberDiscordApi, policy.discord_api), else: metadata)}
    end
  end

  def dispatch(conn, _, "GET", {:community, "/channels"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"revision" => revision, "channels" => channels} = response} <-
           MemberStore.request(%{op: "channels", session: session}),
         true <- valid_channels_response?(revision, channels),
         {:ok, {members, messages}} <- directory_members(session, response) do
      {:ok, directory(members, messages, revision, channels)}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "PUT", {:community, "/channels"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- channels_command(fields, session),
         {:ok, %{"revision" => revision}}
         when is_integer(revision) and revision in 1..@max_revision <-
           MemberStore.request(command) do
      {:ok, %{revision: revision}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?("GET", {:community, "/channels/live"}), do: true
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"PUT", {:community, "/channels"}, :ends_voice}]

  defp directory_members(_session, %{"members" => members}) when is_list(members) do
    if Enum.all?(members, &MemberProof.member?/1), do: {:ok, {members, []}}, else: {:error, 503}
  end

  defp directory_members(session, _response) do
    case MemberStore.request(%{op: "history", channel: "general", session: session}) do
      {:ok, %{"members" => members, "messages" => messages}} ->
        if Messages.valid_history?(members, messages), do: {:ok, {members, messages}}, else: {:error, 503}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  def policy(config) do
    with {:ok, %{direct: direct}} <- policy_state(config), do: {:ok, direct}
  end

  @doc "Only workers that advertise version 1 can serve pins."
  def pins_available do
    case MemberStore.pins?() do
      true -> :ok
      false -> {:error, 404}
      :unknown -> {:error, :not_sent}
    end
  end

  defp policy_state(config) do
    case MemberStore.request(%{op: "ping"}) do
      {:ok, %{"origin" => origin, "communityId" => id, "direct" => direct} = reply}
      when origin == config.origin and id == config.community and is_boolean(direct) ->
        pagination = Map.get(reply, "historyPagination", 0)
        attachments = Map.get(reply, "messageAttachments", 0)
        directory = Map.get(reply, "memberDirectory", 0)

        with true <- Map.get(reply, "invites", 1) === 1,
             true <- not Map.has_key?(reply, "historyPagination") or pagination === 1,
             true <- not Map.has_key?(reply, "messageAttachments") or (attachments === 1 and pagination === 1),
             true <- Map.get(reply, "messageActions", 1) === 1,
             true <- Map.get(reply, "messageSearch", 1) === 1,
             true <- Map.get(reply, "messageMentions", 1) === 1,
             true <- not Map.has_key?(reply, "messagePolls") or
                       (reply["messagePolls"] === 1 and reply["messageActions"] === 1),
             true <- Map.get(reply, "mentionCounts", 1) === 1,
             # A worker can have threads in text channels without private ones.
             true <- match?(%{"version" => 1}, Map.get(reply, "textThreads", %{"version" => 1})),
             # Dimensions are in those pages too, beside each attachment.
             true <- not Map.has_key?(reply, "attachmentDimensions") or
                       (reply["attachmentDimensions"] === 1 and attachments === 1 and
                          Map.has_key?(reply, "messageActions")),
             true <- not Map.has_key?(reply, "messagePins") or
                       (reply["messagePins"] === 1 and Map.has_key?(reply, "messageActions")),
             true <- not Map.has_key?(reply, "messageWindow") or
                       (reply["messageWindow"] === 1 and Map.has_key?(reply, "messageActions")),
             # Reactions are part of the pages that came with message actions.
             true <- not Map.has_key?(reply, "messageReactions") or
                       (reply["messageReactions"] === 1 and Map.has_key?(reply, "messageActions")),
             true <- not Map.has_key?(reply, "forumPagination") or reply["forumPagination"] === 1,
             true <- Map.get(reply, "readState", 1) === 1,
             true <- Map.get(reply, "auditLog", 1) === 1,
             true <- Map.get(reply, "autoModeration", 1) === 1,
             true <- Map.get(reply, "typing", 1) === 1,
             # Departed authors are only in the pages, not in this directory.
             true <- not Map.has_key?(reply, "memberDirectory") or (directory === 1 and pagination === 1),
             true <- Map.get(reply, "memberRoles", %{"version" => 1}) === %{"version" => 1},
             {:ok, limits} <- attachment_limits(reply, attachments === 1),
             {:ok, discord_api} <- Intercord.Gateway.Member.DiscordGuild.capability(reply) do
          {:ok,
           %{
             direct: direct,
             history_pagination: pagination === 1,
             message_attachments: attachments === 1,
             message_search: Map.has_key?(reply, "messageSearch"),
             attachment_dimensions: reply["attachmentDimensions"] === 1,
             # Its routes are under Discord's ID of the community.
             onboarding: reply["onboarding"] === 1 and discord_api != nil,
             message_pins: reply["messagePins"] === 1,
             message_polls: reply["messagePolls"] === 1,
             private_threads: match?(%{"private" => 1}, reply["textThreads"]),
             # Only once the operator has upgraded the community.
             thread_auto_archive: match?(%{"autoArchive" => 1}, reply["textThreads"]),
             message_threads: Map.has_key?(reply, "messageActions") and match?(%{"messages" => 1}, reply["textThreads"]),
             # Only the directory has them.
             thread_rights: directory === 1 and match?(%{"rights" => 1}, reply["textThreads"]),
             # Only the directory says who may share.
             voice_pictures: directory === 1 and reply["voicePictures"] === 1,
             # Only once the operator has upgraded the community. The routes are under
             # Discord's ID of it, and only the directory lists stages.
             stages: directory === 1 and reply["stageChannels"] === 1 and discord_api != nil,
             message_mentions: reply["messageMentions"] === 1,
             message_window: reply["messageWindow"] === 1,
             mention_counts: reply["mentionCounts"] === 1,
             message_actions: Map.has_key?(reply, "messageActions"),
             invites: Map.has_key?(reply, "invites"),
             message_reactions: Map.has_key?(reply, "messageReactions"),
             forum_pagination: Map.has_key?(reply, "forumPagination"),
             read_state: Map.has_key?(reply, "readState"),
             audit_log: Map.has_key?(reply, "auditLog"),
             auto_moderation: Map.has_key?(reply, "autoModeration"),
             typing: Map.has_key?(reply, "typing"),
             # Their routes are under Discord's ID of the community.
             expressions: reply["expressions"] === 1 and discord_api != nil,
             # A message names stickers that only their list explains.
             message_stickers:
               reply["messageStickers"] === 1 and reply["messageActions"] === 1 and reply["stickers"] === 1 and
                 discord_api != nil,
             banner: reply["communityBanner"] === 1 and discord_api != nil,
             stickers: reply["stickers"] === 1 and discord_api != nil,
             community_icon: reply["communityIcon"] === 1,
             member_directory: directory === 1,
             member_roles: Map.has_key?(reply, "memberRoles"),
             attachment_limits: limits,
             discord_api: discord_api
           }}
        else
          _ -> {:error, 503}
        end

      _ ->
        {:error, 503}
    end
  end

  defp attachment_limits(%{"attachmentLimits" => limits}, enabled) do
    case limits do
      %{"version" => 1, "maxFileBytes" => bytes, "maxFilesPerMessage" => files}
      when enabled and map_size(limits) == 3 and
             is_integer(bytes) and bytes in 1..@max_attachment_bytes and
             is_integer(files) and files in 1..@max_message_attachments ->
        {:ok, limits}

      _ ->
        {:error, 503}
    end
  end

  defp attachment_limits(_, _), do: {:ok, nil}

  defp settings(_config) do
    case MemberStore.request(%{op: "settings"}) do
      {:ok, %{"name" => name, "branding" => %{"version" => 1} = branding} = reply} ->
        if CommunityText.showable?(name, CommunityText.max_name()),
          do: {:ok, %{"name" => name, "branding" => showable_branding(branding), "icon" => Map.get(reply, "icon", false)}},
          else: {:error, 503}

      _ ->
        {:error, 503}
    end
  end

  # Legacy external picture URLs are private configuration, not public metadata.
  defp showable_branding(branding) do
    description = Map.get(branding, "description")
    if CommunityText.showable?(description, CommunityText.max_description()),
      do: %{"version" => 1, "description" => description},
      else: %{"version" => 1}
  end

  defp channels_command(%{"revision" => revision, "channels" => channels} = fields, session)
       when map_size(fields) == 2 and is_integer(revision) and revision in 0..@max_revision and
              is_list(channels) and length(channels) in 1..200 do
    if Enum.all?(channels, &valid_catalog_channel?/1) do
      {:ok, %{op: "replace_channels", session: session, revision: revision, channels: channels}}
    else
      {:error, 422}
    end
  end

  defp channels_command(_, _), do: {:error, 422}

  defp valid_channels_response?(revision, channels)
       when is_integer(revision) and revision in 0..@max_revision and is_list(channels) and
              length(channels) in 0..200,
       do: Enum.all?(channels, &valid_catalog_response_channel?/1)

  defp valid_channels_response?(_, _), do: false

  # Owner replacement input may omit forum metadata (the worker preserves the
  # existing forum when it is absent) and may carry permissionsMode/overwrites.
  defp valid_catalog_channel?(channel), do: valid_catalog_channel?(channel, :input)

  # Worker directory responses must carry complete forum metadata for forum
  # channels and must never attach forum metadata to any other channel type.
  defp valid_catalog_response_channel?(channel), do: valid_catalog_channel?(channel, :response)

  defp valid_catalog_channel?(
         %{
           "id" => id,
           "name" => name,
           "type" => type,
           "parentId" => parent,
           "position" => position,
           "topic" => topic,
           "slowmode" => slowmode
         } = channel,
         mode
       )
       when is_binary(id) and is_binary(name) and
              type in ["category", "text", "announcement", "forum", "voice"] and
              (is_nil(parent) or is_binary(parent)) and is_integer(position) and position >= 0 and
              (is_nil(topic) or is_binary(topic)) and is_integer(slowmode) and
              slowmode in 0..21_600 do
    valid_catalog_capabilities?(channel, type, mode) and
      valid_catalog_forum?(channel, type, mode)
  end

  defp valid_catalog_channel?(_, _), do: false

  # Forum directory rows must carry explicit worker-derived write and
  # moderation capabilities. A missing boolean is malformed, not permission
  # to fail open in the desktop client.
  defp valid_catalog_capabilities?(channel, "forum", :response) do
    Map.get(channel, "canSend") == false and is_boolean(Map.get(channel, "canPost")) and
      is_boolean(Map.get(channel, "canModerate")) and not Map.has_key?(channel, "latestMessageId")
  end

  defp valid_catalog_capabilities?(channel, "voice", :response) do
    Map.get(channel, "canSend") == false and is_boolean(Map.get(channel, "canConnect")) and
      is_boolean(Map.get(channel, "canSpeak")) and not Map.has_key?(channel, "latestMessageId")
  end

  defp valid_catalog_capabilities?(channel, _type, _mode) do
    (is_nil(Map.get(channel, "canSend")) or is_boolean(Map.get(channel, "canSend"))) and
      (is_nil(Map.get(channel, "canAttach")) or is_boolean(Map.get(channel, "canAttach"))) and
      (is_nil(Map.get(channel, "canPost")) or is_boolean(Map.get(channel, "canPost"))) and
      (is_nil(Map.get(channel, "canModerate")) or is_boolean(Map.get(channel, "canModerate")))
  end

  defp valid_catalog_forum?(channel, "forum", :response) do
    case Map.fetch(channel, "forum") do
      {:ok, forum} -> valid_forum?(forum)
      :error -> false
    end
  end

  defp valid_catalog_forum?(channel, "forum", :input) do
    case Map.fetch(channel, "forum") do
      :error -> true
      {:ok, forum} -> valid_forum?(forum)
    end
  end

  defp valid_catalog_forum?(channel, _type, _mode), do: not Map.has_key?(channel, "forum")

  @doc "Whether stored forum settings are complete and within their limits."
  def valid_forum?(%{"guidelines" => guidelines, "tags" => tags} = forum) when map_size(forum) == 2,
    do: valid_forum_text?(guidelines, 2000) and valid_forum_tags?(tags)

  def valid_forum?(_), do: false

  defp valid_forum_text?(value, max) when is_binary(value) do
    trimmed = String.trim(value)

    length(String.to_charlist(trimmed)) in 1..max and
      not Regex.match?(@invalid_forum_text, value)
  end

  defp valid_forum_text?(_, _), do: false

  defp valid_forum_tags?(tags) when is_list(tags) and length(tags) in 1..20 do
    parsed = Enum.map(tags, &forum_tag/1)

    with true <- Enum.all?(parsed, &is_tuple/1) do
      ids = Enum.map(parsed, &elem(&1, 0))

      names =
        Enum.map(parsed, fn {_id, name, _required, _restricted} ->
          name |> String.trim() |> String.downcase()
        end)

      length(Enum.uniq(ids)) == length(ids) and length(Enum.uniq(names)) == length(names)
    else
      _ -> false
    end
  end

  defp valid_forum_tags?(_), do: false

  defp forum_tag(
         %{"id" => id, "name" => name, "required" => required, "restricted" => restricted} =
           tag
       )
       when map_size(tag) == 4 and is_boolean(required) and is_boolean(restricted) and
              not (required and restricted) do
    if valid_id?(id) and valid_forum_text?(name, 40),
      do: {id, name, required, restricted}
  end

  defp forum_tag(_), do: nil

  defp directory(ids, messages, revision, channels) do
    members =
      Enum.map(ids, fn id ->
        %{id: id, name: "Member " <> binary_part(id, 2, 8), role: "Members", color: "#C0C5CE"}
      end)

    categories =
      channels
      |> Enum.filter(&(&1["type"] == "category"))
      |> Map.new(&{&1["id"], &1["name"]})

    visible =
      channels
      |> Enum.reject(&(&1["type"] == "category"))
      |> Enum.sort_by(& &1["position"])
      |> Enum.map(fn channel ->
        base = %{
          id: channel["id"],
          name: channel["name"],
          category: Map.get(categories, channel["parentId"], "Text channels"),
          topic: channel["topic"] || "",
          type: channel["type"],
          slowmode: channel["slowmode"]
        }

        base =
          if is_boolean(channel["canSend"]),
            do: Map.put(base, :canSend, channel["canSend"]),
            else: base

        base =
          if is_boolean(channel["canAttach"]),
            do: Map.put(base, :canAttach, channel["canAttach"]),
            else: base

        base =
          if is_boolean(channel["canPost"]),
            do: Map.put(base, :canPost, channel["canPost"]),
            else: base

        base =
          if channel["type"] == "forum" and is_boolean(channel["canModerate"]),
            do: Map.put(base, :canModerate, channel["canModerate"]),
            else: base

        base =
          if channel["type"] == "voice" and is_boolean(channel["canConnect"]) and
               is_boolean(channel["canSpeak"]) do
            base
            |> Map.put(:canConnect, channel["canConnect"])
            |> Map.put(:canSpeak, channel["canSpeak"])
          else
            base
          end

        base =
          if channel["type"] == "forum" do
            forum = channel["forum"]

            Map.put(base, :forum, %{
              guidelines: forum["guidelines"],
              tags:
                Enum.map(forum["tags"], fn tag ->
                  %{
                    id: tag["id"],
                    name: tag["name"],
                    required: tag["required"],
                    restricted: tag["restricted"]
                  }
                end)
            })
          else
            base
          end

        cond do
          channel["type"] in ["forum", "voice"] ->
            base

          is_binary(channel["latestMessageId"]) ->
            Map.put(base, :latestMessageId, channel["latestMessageId"])

          channel["id"] == "general" ->
            put_latest(base, messages)

          true ->
            base
        end
      end)

    %{catalogRevision: revision, channels: visible, members: members}
  end

  defp put_latest(channel, []), do: channel

  defp put_latest(channel, messages),
    do: Map.put(channel, :latestMessageId, List.last(messages)["id"])
end
