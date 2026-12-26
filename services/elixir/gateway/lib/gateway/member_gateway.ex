defmodule Intercord.Gateway.MemberGateway do
  @moduledoc """
  Opt-in, private member API. This plug owns the entire endpoint in member mode:
  unsupported routes cannot fall through to demo, v10 or anonymous live reads.
  """

  @behaviour Plug
  import Plug.Conn
  import Phoenix.Controller, only: [json: 2]
  alias Intercord.Gateway

  alias Intercord.Gateway.{
    ChannelLiveSocket,
    LiveFeed,
    LiveSocket,
    MemberHistory,
    MemberProof,
    MemberStore,
    VoiceGrant,
    VoiceLeases
  }

  @messages "/v1/channels/general/messages"
  @authority_changes [
    {"DELETE", {:community, "/membership"}},
    {"POST", {:community, "/ownership/transfer"}},
    {"POST", {:community, "/moderation/timeouts"}},
    {"POST", {:community, "/moderation/kicks"}},
    {"PUT", {:community, "/roles"}},
    {"PUT", {:community, "/channels"}}
  ]
  @max_revision 9_007_199_254_740_991
  @max_sequence 9_223_372_036_854_775_807
  @max_body 262_144
  @max_attachment_body 12 * 1024 * 1024
  @max_attachment_bytes 8 * 1024 * 1024
  @max_message_attachments 4
  @invalid_forum_text ~r/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, _opts) do
    case Application.fetch_env(:gateway, :membership) do
      :error ->
        conn

      {:ok, config} ->
        conn = put_resp_header(conn, "cache-control", "no-store")

        case route(conn, config, conn.method, scoped_path(config, conn.request_path)) do
          {:upgrade, conn, socket_state} ->
            try do
              WebSockAdapter.upgrade(conn, ChannelLiveSocket, socket_state,
                timeout: 45_000,
                max_frame_size: 256
              )
            rescue
              WebSockAdapter.UpgradeError ->
                conn |> put_status(400) |> json(%{error: "Bad Request"})
            end

          {:ok, :empty} ->
            send_resp(conn, 204, "")

          {:ok, data} ->
            json(conn, data)

          {:error, code} ->
            code = normalize_error_code(code)
            conn |> put_status(code) |> json(%{error: Plug.Conn.Status.reason_phrase(code)})
        end
        |> halt()
    end
  end

  # The one community this gateway serves comes from its configuration. Its
  # routes are matched as `{:community, rest}`. Every other path stays a string,
  # so another community's ID matches no route and never reaches the store.
  defp scoped_path(config, path) do
    prefix = "/v1/communities/" <> config.community

    if String.starts_with?(path, prefix),
      do: {:community, binary_part(path, byte_size(prefix), byte_size(path) - byte_size(prefix))},
      else: path
  end

  defp route(%{query_string: query} = conn, config, method, path) when query != "" do
    cond do
      method == "GET" and path == {:community, "/channels/live"} ->
        route(conn, config, method, path, :cursor)

      method == "GET" and forum_list_path?(path) ->
        route(conn, config, method, path, :forum_list)

      method == "GET" and (path == @messages or channel_path?(path)) ->
        route(conn, config, method, path, :history)

      true ->
        {:error, 400}
    end
  end

  defp route(conn, config, method, path) do
    if method == "GET" and forum_list_path?(path),
      do: route(conn, config, method, path, :forum_list),
      else: route(conn, config, method, path, :plain)
  end

  defp route(_, config, "GET", "/health", _) do
    with {:ok, _} <- policy(config) do
      {:ok, %{status: "ok", membership: %{version: 1, storage: "mongo"}}}
    end
  end

  # The service binds only to 127.0.0.1 behind its own TLS proxy. The operator
  # origin and community never come from forwarded headers or request bodies.
  defp route(conn, config, method, path, query_mode) do
    if "https://" <> conn.host == config.origin and
         get_req_header(conn, "x-forwarded-proto") == ["https"] do
      result = dispatch(conn, config, method, path, query_mode)
      if result == {:error, 503} and {method, path} in @authority_changes, do: end_voice(config)
      result
    else
      {:error, 404}
    end
  end

  # The worker may have committed a change whose answer was lost, so nothing
  # is published. Voice seats must still not outlive a kick or timeout. A
  # command that was never sent is `:not_sent` and ends nothing: the caller of
  # such a request may be anyone.
  defp end_voice(config), do: VoiceLeases.revoke_scope({config.origin, config.community})

  defp authority_changed(config, data) do
    with :ok <- LiveFeed.publish_catalog(config.origin, config.community), do: {:ok, data}
  end

  defp dispatch(conn, config, "GET", {:community, "/channels/live"}, :cursor) do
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

  defp dispatch(conn, config, "GET", {:community, "/channels/live"}, :plain),
    do: dispatch(conn, config, "GET", {:community, "/channels/live"}, :cursor)

  defp dispatch(conn, config, "GET", @messages, :history),
    do: member_history(conn, config, "general")

  defp dispatch(conn, config, "GET", path, :history) do
    with [channel] <-
           Regex.run(~r/\A\/v1\/channels\/([A-Za-z0-9_-]{1,128})\/messages\z/, path,
             capture: :all_but_first
           ) do
      member_history(conn, config, channel)
    else
      _ -> {:error, 404}
    end
  end

  defp dispatch(conn, _, "GET", {:community, path}, :forum_list) do
    with [channel] <-
           Regex.run(~r/\A\/forums\/([A-Za-z0-9_-]{1,128})\/threads\z/, path,
             capture: :all_but_first),
         {:ok, session} <- bearer(conn),
         {:ok, fields} <- forum_list_query(conn.query_string, channel),
         {:ok, response} <- MemberStore.request(Map.merge(fields, %{op: "forum_list", session: session})),
         limit = Map.get(fields, :limit, 20),
         archived = Map.get(fields, :archived, false),
         visibility = Map.get(fields, :visibility, "public"),
         true <- valid_forum_list_response?(response, channel, limit, archived, visibility) do
      {:ok, Map.drop(response, ["ok", "replay"])}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, config, method, path, :plain),
    do: dispatch(conn, config, method, path)

  defp dispatch(_, config, "GET", "/.well-known/communities"),
    do: {:ok, Gateway.discovery(config.origin, "retro", %{"retro" => config.community})}

  defp dispatch(_, config, "GET", {:community, ""}) do
    with {:ok, policy} <- policy_state(config),
         {:ok, settings} <- settings(config) do
      metadata = %{
        id: config.community,
        name: settings["name"],
        branding: settings["branding"],
        membership: %{version: 1, direct: policy.direct}
      }

      metadata =
        if policy.history_pagination,
          do: Map.put(metadata, :historyPagination, %{version: 1}),
          else: metadata

      metadata =
        if policy.message_attachments,
          do: Map.put(metadata, :messageAttachments, %{version: 1}),
          else: metadata

      metadata =
        if policy.attachment_limits,
          do: Map.put(metadata, :attachmentLimits, policy.attachment_limits),
          else: metadata

      {:ok, metadata}
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/voice/admit"}) do
    scope = {config.origin, config.community}

    # Reserve before asking. A kick, timeout or logout that finishes while the
    # worker's answer is on its way removes the reservation.
    with {:ok, session} <- bearer(conn),
         {:ok, %{"channel_id" => channel, "seat" => seat} = fields} when map_size(fields) == 2 <- body(conn),
         true <- valid_voice_id?(channel) and seat in ["listen", "publish"],
         {:ok, reservation} <- VoiceLeases.reserve(scope, session),
         {:ok, lease} <- admit_voice(reservation, authorize_voice(session, channel, seat)) do
      {:ok, voice_lease_response(lease)}
    else
      {:error, :revoked} -> {:error, 409}
      {:error, :busy} -> {:error, 429}
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/voice/grant"}) do
    scope = {config.origin, config.community}

    # `now` is read before the lookup, so a grant is never dated after the
    # moment its lease was known to be live.
    with {:ok, session} <- bearer(conn),
         {:ok, %{"lease" => token} = fields} when map_size(fields) == 1 <- body(conn),
         now = System.system_time(:millisecond),
         {:ok, lease} <- VoiceLeases.lookup(scope, token, session, now),
         {:ok, grant} <- VoiceGrant.issue(config, lease, now) do
      {:ok, grant}
    else
      {:error, :expired} -> {:error, 403}
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/voice/renew"}) do
    scope = {config.origin, config.community}

    with {:ok, session} <- bearer(conn),
         {:ok, %{"lease" => token} = fields} when map_size(fields) == 1 <- body(conn) do
      renew_voice_lease(scope, session, token)
    else
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  defp dispatch(conn, config, "DELETE", {:community, "/voice/lease"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"lease" => token} = fields} when map_size(fields) == 1 <- body(conn),
         :ok <- VoiceLeases.revoke({config.origin, config.community}, token, session) do
      {:ok, :empty}
    else
      {:error, :unauthorized} -> {:error, 403}
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/membership/resume"}) do
    with {:ok, %{"proof" => assertion} = fields} when map_size(fields) == 1 <- body(conn),
         {:ok, proof} <- MemberProof.verify(config, assertion) do
      exchange(config, proof, %{op: "resume"})
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/membership/join"}) do
    with {:ok, %{"admission" => offer, "revision" => revision} = fields}
         when revision in 0..@max_revision <- body(conn),
         {:ok, command} <- join_command(fields, revision),
         {:ok, proof} <- MemberProof.accept(config, offer, revision) do
      exchange(config, proof, command)
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  defp dispatch(conn, config, "DELETE", path)
       when path in [{:community, "/membership/session"}, {:community, "/membership"}] do
    op = if path == {:community, "/membership"}, do: "leave", else: "revoke"

    with {:ok, session} <- bearer(conn) do
      result = MemberStore.request(%{op: op, session: session})

      # A refusal keeps the session and its seats. Anything else ends the
      # seats of this bearer, even if the worker did not get to answer.
      revoked =
        if result == {:error, 403},
          do: :ok,
          else: VoiceLeases.revoke_session({config.origin, config.community}, session)

      case result do
        {:ok, response} when map_size(response) == 0 ->
          published = if op == "leave", do: authority_changed(config, :empty), else: {:ok, :empty}
          with :ok <- revoked, do: published

        {:error, _} = error ->
          error

        _ ->
          {:error, 503}
      end
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/ownership/transfer"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- transfer_command(fields, session),
         {:ok, %{"member" => member, "revision" => revision, "retry" => retry}}
         when is_binary(member) and is_integer(revision) and is_boolean(retry) <-
           MemberStore.request(command) do
      authority_changed(config, %{member_id: member, revision: revision, retry: retry})
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, _, "POST", {:community, "/ownership/consent"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- consent_command(fields, session),
         {:ok, %{"member" => member, "generation" => generation, "revision" => revision}}
         when is_binary(member) and is_integer(generation) and is_integer(revision) <-
           MemberStore.request(command),
         true <-
           MemberProof.member?(member) and generation in 1..@max_revision and
             revision == command.revision do
      {:ok, %{member_id: member, target_generation: generation, revision: revision}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, _, "GET", {:community, "/ownership"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"owner" => owner, "revision" => revision, "targets" => targets}}
         when is_binary(owner) and is_integer(revision) and is_list(targets) <-
           MemberStore.request(%{op: "ownership", session: session}),
         true <-
           MemberProof.member?(owner) and revision in 0..@max_revision and
             valid_ownership_targets?(targets, owner) do
      {:ok, %{owner: owner, revision: revision, targets: targets}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/moderation/timeouts"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- timeout_command(fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_timeout_result?(response, command) do
      authority_changed(config, %{
        member_id: response["member"],
        target_generation: response["generation"],
        until: response["until"],
        revision: response["revision"],
        retry: response["retry"]
      })
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, config, "POST", {:community, "/moderation/kicks"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- kick_command(fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_kick_result?(response, command) do
      authority_changed(config, %{
        member_id: response["member"],
        target_generation: response["generation"],
        revision: response["revision"],
        retry: response["retry"]
      })
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, _, "GET", {:community, "/moderation/timeouts"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, response} <- MemberStore.request(%{op: "timeouts", session: session}),
         true <- valid_timeout_state?(response) do
      {:ok, %{members: response["members"], timeouts: response["timeouts"]}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, _, "GET", {:community, "/roles"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, response} <- MemberStore.request(%{op: "roles", session: session}),
         true <- valid_roles_response?(response) do
      {:ok, response}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, config, "PUT", {:community, "/roles"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- roles_command(fields, session),
         {:ok, %{"revision" => revision}}
         when is_integer(revision) and revision in 1..@max_revision <-
           MemberStore.request(command) do
      authority_changed(config, %{revision: revision})
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, _, "GET", {:community, "/channels"}) do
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

  defp dispatch(conn, config, "PUT", {:community, "/channels"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- body(conn),
         {:ok, command} <- channels_command(fields, session),
         {:ok, %{"revision" => revision}}
         when is_integer(revision) and revision in 1..@max_revision <-
           MemberStore.request(command) do
      authority_changed(config, %{revision: revision})
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, _, "GET", @messages) do
    with {:ok, session} <- bearer(conn),
         {:ok, %{"members" => members, "messages" => messages}} <-
           MemberStore.request(%{op: "history", channel: "general", session: session}),
         true <- valid_history?(members, messages) do
      {:ok, Enum.map(messages, &legacy_message/1)}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, _, "GET", {:community, "/attachments/" <> attachment}) do
    with true <- Regex.match?(~r/\Aatt-[0-9a-f]{64}\z/, attachment),
         {:ok, session} <- bearer(conn),
         {:ok, response} <- MemberStore.request(%{op: "attachment_get", session: session, attachment: attachment}),
         true <- valid_attachment_response?(response) do
      {:ok, Map.drop(response, ["ok"])}
    else
      {:error, _} = error -> error
      _ -> {:error, 404}
    end
  end

  defp dispatch(conn, _, "GET", {:community, path}) do
    case forum_thread_id(path) do
      thread when is_binary(thread) ->
        with {:ok, session} <- bearer(conn),
             {:ok, response} <-
               MemberStore.request(%{op: "forum_thread", session: session, thread: thread}),
             true <- valid_forum_thread_response?(response, thread) do
          {:ok, Map.drop(response, ["ok"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end

      nil ->
        {:error, 404}
    end
  end

  defp dispatch(conn, _, "GET", path) do
    with [channel] <-
           Regex.run(~r/\A\/v1\/channels\/([A-Za-z0-9_-]{1,128})\/messages\z/, path,
             capture: :all_but_first),
         {:ok, session} <- bearer(conn),
         {:ok, %{"members" => members, "messages" => messages}} <-
           MemberStore.request(%{op: "history", channel: channel, session: session}),
         true <- valid_history?(members, messages) do
      {:ok, Enum.map(messages, &legacy_message/1)}
    else
      {:error, _} = error -> error
      _ -> if channel_path?(path), do: {:error, 503}, else: {:error, 404}
    end
  end

  defp dispatch(conn, _, "POST", @messages), do: post_message(conn, "general")

  defp dispatch(conn, _, "POST", {:community, "/attachments"}) do
    with {:ok, session} <- bearer(conn),
         {:ok, fields} <- attachment_body(conn),
         {:ok, command} <- attachment_upload_command(fields, session),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_attachment_response?(response) do
      {:ok, Map.drop(response, ["ok", "replay"])}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp dispatch(conn, config, "POST", {:community, path}) do
    case forum_post_route(path) do
      {:post, channel} ->
        with {:ok, session} <- bearer(conn),
             {:ok, %{"active" => true, "member" => author}} <-
               MemberStore.request(%{op: "auth", session: session}),
             {:ok, fields} <- body(conn),
             {:ok, command} <- forum_post_command(fields, session, channel),
             {:ok, response} <- MemberStore.request(command),
             true <- valid_forum_post_response?(response, command, author) do
          LiveFeed.publish_catalog(config.origin, config.community)
          {:ok, Map.drop(response, ["ok", "replay"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end

      {:reply, thread} ->
        with {:ok, session} <- bearer(conn),
             {:ok, %{"active" => true, "member" => author}} <-
               MemberStore.request(%{op: "auth", session: session}),
             {:ok, fields} <- body(conn),
             {:ok, command} <- forum_reply_command(fields, session, thread),
             {:ok, response} <- MemberStore.request(command),
             true <- valid_forum_reply_response?(response, command, author) do
          LiveFeed.publish_catalog(config.origin, config.community)
          {:ok, Map.drop(response, ["ok", "replay"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end

      :none ->
        {:error, 404}
    end
  end

  defp dispatch(conn, _, "POST", path) do
    with [channel] <-
           Regex.run(~r/\A\/v1\/channels\/([A-Za-z0-9_-]{1,128})\/messages\z/, path,
             capture: :all_but_first) do
      post_message(conn, channel)
    else
      _ -> {:error, 404}
    end
  end

  defp dispatch(conn, config, "PATCH", {:community, path}) do
    case forum_thread_id(path) do
      thread when is_binary(thread) ->
        with {:ok, session} <- bearer(conn),
             {:ok, fields} <- body(conn),
             {:ok, command} <- forum_update_command(fields, session, thread),
             {:ok, response} <- MemberStore.request(command),
             true <- valid_forum_update_response?(response, command) do
          LiveFeed.publish_catalog(config.origin, config.community)
          {:ok, Map.drop(response, ["ok", "replay"])}
        else
          {:error, _} = error -> error
          _ -> {:error, 503}
        end

      nil ->
        {:error, 404}
    end
  end

  defp dispatch(_, _, _, _), do: {:error, 404}

  defp post_message(conn, channel) do
    # Resolve the author before reading content. The worker rechecks the
    # session, channel permissions and attachment ownership in the write transaction.
    with {:ok, session} <- bearer(conn),
         {:ok, %{"active" => true, "member" => author}} <-
           MemberStore.request(%{op: "auth", session: session}),
         {:ok, fields} <- body(conn),
         {:ok, command} <- post_command(fields, session, channel),
         {:ok, %{"message" => %{"authorId" => ^author} = message, "replay" => replay}} <-
           MemberStore.request(command),
         true <- is_boolean(replay) and message["content"] == command.content and
                   valid_message?(message),
         ids <- Enum.map(Map.get(message, "attachments", []), & &1["id"]),
         true <- ids == Map.get(command, :attachments, []) do
      {:ok, message}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp member_history(conn, config, channel) do
    with {:ok, session} <- bearer(conn),
         {:ok, before, attachments} <- MemberHistory.query(conn.query_string, config, channel),
         {:ok, response} <- MemberStore.request(history_page_command(session, channel, before)),
         true <- valid_history_page?(response, before),
         {:ok, next_cursor} <- next_cursor(response["nextBefore"], config, channel) do
      messages =
        if attachments, do: response["messages"], else: Enum.map(response["messages"], &legacy_message/1)

      {:ok, %{messages: messages, authors: response["authors"], nextCursor: next_cursor}}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  defp history_page_command(session, channel, nil),
    do: %{op: "history_page", session: session, channel: channel}

  defp history_page_command(session, channel, before),
    do: %{op: "history_page", session: session, channel: channel, before: before}

  defp next_cursor(nil, _config, _channel), do: {:ok, nil}

  defp next_cursor(before, config, channel)
       when is_integer(before) and before in 1..@max_sequence,
       do: {:ok, MemberHistory.encode(before, config, channel)}

  defp next_cursor(_, _, _), do: {:error, 503}

  defp channel_path?(path) when is_binary(path),
    do: Regex.match?(~r/\A\/v1\/channels\/[A-Za-z0-9_-]{1,128}\/messages\z/, path)

  defp channel_path?(_), do: false

  defp forum_list_path?({:community, path}),
    do: Regex.match?(~r/\A\/forums\/[A-Za-z0-9_-]{1,128}\/threads\z/, path)

  defp forum_list_path?(_), do: false

  defp directory_members(_session, %{"members" => members}) when is_list(members) do
    if Enum.all?(members, &MemberProof.member?/1), do: {:ok, {members, []}}, else: {:error, 503}
  end

  defp directory_members(session, _response) do
    case MemberStore.request(%{op: "history", channel: "general", session: session}) do
      {:ok, %{"members" => members, "messages" => messages}} ->
        if valid_history?(members, messages), do: {:ok, {members, messages}}, else: {:error, 503}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  defp policy(config) do
    with {:ok, %{direct: direct}} <- policy_state(config), do: {:ok, direct}
  end

  defp policy_state(config) do
    case MemberStore.request(%{op: "ping"}) do
      {:ok, %{"origin" => origin, "communityId" => id, "direct" => direct} = reply}
      when origin == config.origin and id == config.community and is_boolean(direct) ->
        pagination = Map.get(reply, "historyPagination", 0)
        attachments = Map.get(reply, "messageAttachments", 0)

        with true <- not Map.has_key?(reply, "historyPagination") or pagination === 1,
             true <- not Map.has_key?(reply, "messageAttachments") or (attachments === 1 and pagination === 1),
             {:ok, limits} <- attachment_limits(reply, attachments === 1) do
          {:ok,
           %{
             direct: direct,
             history_pagination: pagination === 1,
             message_attachments: attachments === 1,
             attachment_limits: limits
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
      {:ok, %{"name" => name, "branding" => branding}}
      when is_binary(name) and is_map(branding) ->
        with true <- valid_name?(name),
             {:ok, branding} <- valid_branding(branding) do
          {:ok, %{"name" => name, "branding" => branding}}
        else
          _ -> {:error, 503}
        end

      _ ->
        {:error, 503}
    end
  end

  defp valid_name?(name) do
    trimmed = String.trim(name)
    String.length(trimmed) in 1..100 and not String.match?(name, ~r/[\x00-\x1F\x7F]/)
  end

  defp valid_branding(%{"version" => 1} = branding) do
    with true <- map_size(branding) in 1..3,
         true <- Map.keys(branding) -- ["version", "description", "icon"] == [],
         true <- valid_description?(Map.get(branding, "description")),
         true <- valid_optional_icon?(Map.get(branding, "icon")) do
      {:ok, Map.reject(branding, fn {_key, value} -> is_nil(value) end)}
    else
      _ -> {:error, 503}
    end
  end

  defp valid_branding(_), do: {:error, 503}

  defp valid_description?(nil), do: true

  defp valid_description?(description) when is_binary(description),
    do: String.length(String.trim(description)) in 1..160

  defp valid_description?(_), do: false

  defp valid_optional_icon?(nil), do: true
  defp valid_optional_icon?(icon), do: valid_icon?(icon)

  defp valid_icon?(icon) when is_binary(icon) do
    case URI.parse(icon) do
      %URI{scheme: "https", host: host, userinfo: nil, fragment: nil} when is_binary(host) ->
        String.length(icon) <= 2048 and not String.match?(icon, ~r/[\s\x00-\x1F\x7F]/)

      _ ->
        false
    end
  end

  defp valid_icon?(_), do: false

  defp join_command(fields, revision) when map_size(fields) == 2,
    do: {:ok, %{op: "join", revision: revision}}

  defp join_command(%{"invite" => invite} = fields, revision) when map_size(fields) == 3 do
    if MemberProof.token?(invite),
      do: {:ok, %{op: "join", revision: revision, invite: MemberProof.digest(invite)}},
      else: {:error, 422}
  end

  defp join_command(_, _), do: {:error, 422}

  defp exchange(config, proof, command) do
    credential = MemberProof.mint()
    member = proof.member

    # Identity-proof and offer redemption use distinct one-use namespaces.
    # The selected wire format stays fixed across retries. The two `icp1`
    # layouts keep the original unversioned digest so a proof consumed by an
    # old gateway cannot be replayed against a new one in a mixed fleet;
    # only `icp2` uses a version-separated digest. Unbound legacy proofs omit
    # `discord_id`; both bound formats carry the verified canonical ID.
    request =
      Map.merge(command, %{
        member: member,
        expires: proof.expires,
        session: MemberProof.digest(credential)
      })
      |> Map.merge(proof_fields(proof, command.op))

    case MemberStore.request(request) do
      {:ok, %{"member" => ^member, "active" => true, "revision" => rev, "expires" => expires}}
      when rev in 1..@max_revision and is_integer(expires) ->
        remaining = expires - System.system_time(:millisecond) - 1

        if remaining in 1..900_000 do
          if command.op == "join", do: LiveFeed.publish_catalog(config.origin, config.community)

          metadata = %{
            origin: config.origin,
            community_id: config.community,
            member_id: member,
            remaining_ms: remaining
          }

          {:ok, %{metadata: metadata, credential: credential}}
        else
          {:error, 503}
        end

      {:ok, %{"member" => ^member, "active" => false, "revision" => revision}}
      when command.op == "resume" and revision in 0..@max_revision ->
        remaining = proof.expires - System.system_time(:millisecond) - 1

        if proof.intent == "join" and remaining in 1..120_000 do
          {:ok,
           %{
             state: "inactive",
             member_id: member,
             revision: revision,
             admission: MemberProof.offer(config, proof, revision),
             remaining_ms: remaining
           }}
        else
          {:error, 403}
        end

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  defp proof_fields(%{format: :icp1_unbound, jti: jti}, op) do
    %{proof: MemberProof.digest([op, 0, jti])}
  end

  defp proof_fields(%{format: :icp1_bound, discord_id: discord_id, jti: jti}, op) do
    %{
      discord_id: discord_id,
      proof: MemberProof.digest([op, 0, jti])
    }
  end

  defp proof_fields(%{format: :icp2, discord_id: discord_id, jti: jti}, op) do
    %{
      discord_id: discord_id,
      proof: MemberProof.digest([op, 0, "icp2", 0, jti])
    }
  end

  defp normalize_error_code(code) when is_integer(code), do: code
  defp normalize_error_code(:bad_request), do: 400
  defp normalize_error_code(_), do: 503

  defp bearer(conn) do
    with ["Bearer " <> token] <- get_req_header(conn, "authorization"),
         true <- MemberProof.token?(token) do
      {:ok, MemberProof.digest(token)}
    else
      _ -> {:error, 401}
    end
  end

  defp body(conn) do
    body(conn, @max_body)
  end

  defp attachment_body(conn) do
    body(conn, @max_attachment_body)
  end

  defp body(conn, max_body) do
    with [type] <- get_req_header(conn, "content-type"),
         {:ok, "application", "json", _} <- Plug.Conn.Utils.media_type(type) do
      case read_body(conn, length: max_body, read_length: max_body) do
        {:ok, data, _} when byte_size(data) <= max_body -> decode(data)
        {:error, _} -> {:error, 400}
        _ -> {:error, 413}
      end
    else
      _ -> {:error, 415}
    end
  end

  defp decode(data) do
    with {:ok, %Jason.OrderedObject{} = document} <-
           Jason.decode(data, objects: :ordered_objects),
         {:ok, %{} = fields} <- normalize_json(document) do
      {:ok, fields}
    else
      _ -> {:error, 400}
    end
  end

  # Duplicate JSON keys are ambiguous at every nesting level, not only at the
  # top-level command. Normalize ordered objects into plain maps only after
  # every object has been checked so array elements and forum metadata receive
  # the same treatment as the outer command.
  defp normalize_json(%Jason.OrderedObject{values: pairs}) do
    keys = Enum.map(pairs, &elem(&1, 0))

    if length(keys) == length(Enum.uniq(keys)) do
      Enum.reduce_while(pairs, {:ok, %{}}, fn {key, value}, {:ok, map} ->
        case normalize_json(value) do
          {:ok, normalized} -> {:cont, {:ok, Map.put(map, key, normalized)}}
          :error -> {:halt, :error}
        end
      end)
    else
      :error
    end
  end

  defp normalize_json(list) when is_list(list) do
    Enum.reduce_while(list, {:ok, []}, fn value, {:ok, values} ->
      case normalize_json(value) do
        {:ok, normalized} -> {:cont, {:ok, [normalized | values]}}
        :error -> {:halt, :error}
      end
    end)
    |> case do
      {:ok, values} -> {:ok, Enum.reverse(values)}
      :error -> :error
    end
  end

  defp normalize_json(value), do: {:ok, value}

  defp forum_list_query(query, channel) do
    with {:ok, fields} <- strict_query(query),
         true <- Map.keys(fields) -- ["tag", "sort", "limit", "archived", "visibility", "cursor"] == [],
         {:ok, tag} <- query_optional_id(fields, "tag"),
         {:ok, sort} <- query_optional_sort(fields),
         {:ok, limit} <- query_limit(fields),
         {:ok, archived} <- query_optional_archived(fields),
         {:ok, visibility} <- optional_visibility(fields, 400),
         {:ok, cursor} <- query_optional_cursor(fields) do
      {:ok,
       %{channel: channel}
       |> put_optional(:tag, tag)
       |> put_optional(:sort, sort)
       |> put_optional(:limit, limit)
       |> put_optional(:archived, archived)
       |> put_optional(:visibility, visibility)
       |> put_optional(:cursor, cursor)}
    else
      _ -> {:error, 400}
    end
  end

  defp strict_query("") do
    {:ok, %{}}
  end

  defp strict_query(query) when is_binary(query) and byte_size(query) <= 2048 do
    pairs = String.split(query, "&", trim: false)

    with true <- Enum.all?(pairs, &(String.split(&1, "=", parts: 2) |> length() == 2)),
         decoded <- Enum.map(pairs, fn pair ->
           [key, value] = String.split(pair, "=", parts: 2)
           {URI.decode_www_form(key), URI.decode_www_form(value)}
         end),
         true <- Enum.all?(decoded, fn {key, _} -> key != "" end),
         keys = Enum.map(decoded, &elem(&1, 0)),
         true <- length(keys) == length(Enum.uniq(keys)) do
      {:ok, Map.new(decoded)}
    else
      _ -> {:error, 400}
    end
  rescue
    URI.Error -> {:error, 400}
  end

  defp strict_query(_), do: {:error, 400}

  defp query_optional_id(fields, key) do
    case Map.fetch(fields, key) do
      :error -> {:ok, nil}
      {:ok, value} when is_binary(value) and byte_size(value) in 1..128 ->
        if Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value), do: {:ok, value}, else: {:error, 400}

      _ -> {:error, 400}
    end
  end

  defp query_optional_sort(fields) do
    case Map.fetch(fields, "sort") do
      :error -> {:ok, nil}
      {:ok, value} when value in ["latest", "created"] -> {:ok, value}
      _ -> {:error, 400}
    end
  end

  defp query_limit(fields) do
    case Map.fetch(fields, "limit") do
      :error -> {:ok, nil}
      {:ok, value} when is_binary(value) ->
        case Integer.parse(value) do
          {limit, ""} when limit in 1..50 -> {:ok, limit}
          _ -> {:error, 400}
        end

      _ -> {:error, 400}
    end
  end

  defp query_optional_archived(fields) do
    case Map.fetch(fields, "archived") do
      :error -> {:ok, nil}
      {:ok, "true"} -> {:ok, true}
      {:ok, "false"} -> {:ok, false}
      _ -> {:error, 400}
    end
  end

  defp optional_visibility(fields, error) do
    case Map.fetch(fields, "visibility") do
      :error -> {:ok, nil}
      {:ok, value} when value in ["public", "private"] -> {:ok, value}
      _ -> {:error, error}
    end
  end

  defp query_optional_cursor(fields) do
    case Map.fetch(fields, "cursor") do
      :error -> {:ok, nil}
      {:ok, value} when is_binary(value) and byte_size(value) in 1..1024 ->
        if Regex.match?(~r/\Avfc1\.[0-9a-f]+\z/, value), do: {:ok, value}, else: {:error, 400}

      _ -> {:error, 400}
    end
  end

  defp put_optional(map, _key, nil), do: map
  defp put_optional(map, key, value), do: Map.put(map, key, value)

  defp forum_post_command(fields, session, channel)
       when is_map(fields) and map_size(fields) in 4..5 do
    with %{"nonce" => nonce, "title" => title, "tags" => tags, "content" => content} <- fields,
         true <-
           Enum.all?(Map.keys(fields), &(&1 in ["nonce", "title", "tags", "content", "visibility"])),
         {:ok, visibility} <- optional_visibility(fields, 422),
         true <- valid_id?(nonce),
         true <- valid_forum_title?(title),
         true <- is_list(tags) and length(tags) <= 20,
         true <- Enum.all?(tags, &valid_id?/1) and length(tags) == length(Enum.uniq(tags)),
         true <- valid_content?(content) do
      {:ok,
       %{op: "forum_post", session: session, channel: channel, nonce: nonce, title: title,
         tags: tags, content: content}
       |> put_optional(:visibility, visibility)}
    else
      _ -> {:error, 422}
    end
  end

  defp forum_post_command(_, _, _), do: {:error, 422}

  defp forum_reply_command(fields, session, thread)
       when is_map(fields) and map_size(fields) == 2 do
    with %{"nonce" => nonce, "content" => content} <- fields,
         true <- valid_id?(nonce),
         true <- valid_content?(content) do
      {:ok, %{op: "forum_reply", session: session, thread: thread, nonce: nonce, content: content}}
    else
      _ -> {:error, 422}
    end
  end

  defp forum_reply_command(_, _, _), do: {:error, 422}

  defp forum_update_command(fields, session, thread)
       when is_map(fields) and map_size(fields) in 2..4 do
    with %{"nonce" => nonce} <- fields,
         true <- valid_id?(nonce),
         true <- Enum.all?(Map.keys(fields), &(&1 in ["nonce", "pinned", "locked", "archived"])),
         changes = Map.take(fields, ["pinned", "locked", "archived"]),
         true <- map_size(changes) in 1..3,
         true <- Enum.all?(changes, fn {_, value} -> is_boolean(value) end) do
      {:ok, Map.merge(%{op: "forum_update", session: session, thread: thread, nonce: nonce},
                      Map.new(changes, fn {key, value} -> {String.to_atom(key), value} end))}
    else
      _ -> {:error, 422}
    end
  end

  defp forum_update_command(_, _, _), do: {:error, 422}

  defp attachment_upload_command(fields, session) when is_map(fields) and map_size(fields) in [5, 6] do
    with %{"channel" => channel, "nonce" => nonce, "filename" => filename,
           "contentType" => content_type, "data" => data} <- fields,
         true <- valid_id?(channel) and valid_id?(nonce),
         true <- is_binary(filename) and String.length(filename) in 1..255,
         true <- is_binary(content_type) and String.length(content_type) in 1..128,
         true <- is_binary(data) and byte_size(data) in 4..11_184_812 and
                   Regex.match?(~r/\A[A-Za-z0-9+\/]*={0,2}\z/, data),
         true <- map_size(fields) == 5 or fields["scoped"] === true do
      command = %{op: "attachment_upload", session: session, channel: channel, nonce: nonce,
                  filename: filename, contentType: content_type, data: data}
      {:ok, if(fields["scoped"] === true, do: Map.put(command, :scoped, true), else: command)}
    else
      _ -> {:error, 422}
    end
  end

  defp attachment_upload_command(_, _), do: {:error, 422}

  defp valid_attachment_response?(%{"attachment" => attachment} = response) do
    map_size(response) in [1, 2] and is_map(attachment) and
      is_binary(attachment["id"]) and Regex.match?(~r/\Aatt-[0-9a-f]{64}\z/, attachment["id"]) and
      valid_id?(attachment["channelId"]) and is_binary(attachment["filename"]) and
      is_binary(attachment["contentType"]) and is_integer(attachment["size"]) and
      attachment["size"] in 1..@max_attachment_bytes and is_binary(attachment["sha256"]) and
      Regex.match?(~r/\A[0-9a-f]{64}\z/, attachment["sha256"]) and
      is_binary(attachment["data"]) and byte_size(attachment["data"]) <= 11_184_812
  end

  defp valid_attachment_response?(_), do: false

  defp valid_id?(value),
    do: is_binary(value) and byte_size(value) in 1..128 and Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value)

  defp valid_forum_title?(value),
    do: is_binary(value) and String.trim(value) != "" and String.length(value) <= 100 and
      not Enum.any?(String.to_charlist(value), &invalid_forum_character?/1)

  defp invalid_forum_character?(character) when character <= 0x1F or character == 0x7F, do: true
  defp invalid_forum_character?(character) when character in [0x61C, 0x200E, 0x200F], do: true
  defp invalid_forum_character?(character) when character in 0x202A..0x202E, do: true
  defp invalid_forum_character?(character) when character in 0x2066..0x2069, do: true
  defp invalid_forum_character?(character) when character in [0x2028, 0x2029], do: true
  defp invalid_forum_character?(_), do: false

  defp forum_post_route(path) do
    case Regex.run(
           ~r/\A\/forums\/([A-Za-z0-9_-]{1,128})\/threads\z/,
           path,
           capture: :all_but_first
         ) do
      [channel] ->
        {:post, channel}

      nil ->
        case forum_reply_thread_id(path) do
          thread when is_binary(thread) -> {:reply, thread}
          nil -> :none
        end
    end
  end

  defp forum_thread_id(path) do
    case Regex.run(
           ~r/\A\/threads\/(thread-[1-9][0-9]{0,18})\z/,
           path,
           capture: :all_but_first
         ) do
      [thread] -> if valid_thread_id?(thread), do: thread
      nil -> nil
    end
  end

  defp forum_reply_thread_id(path) do
    case Regex.run(
           ~r/\A\/threads\/(thread-[1-9][0-9]{0,18})\/messages\z/,
           path,
           capture: :all_but_first
         ) do
      [thread] -> if valid_thread_id?(thread), do: thread
      nil -> nil
    end
  end

  defp valid_forum_post_response?(
         %{"thread" => thread, "starter" => starter, "replay" => replay} = response,
         command,
         author
       ) do
    map_size(response) == 3 and is_boolean(replay) and
      valid_forum_thread?(thread) and valid_forum_message?(starter) and
      thread["channelId"] == command.channel and thread["authorId"] == author and
      thread["visibility"] == Map.get(command, :visibility, "public") and
      starter["authorId"] == author and starter["id"] == thread["starterId"] and
      starter["content"] == command.content and starter["createdAt"] == thread["createdAt"] and
      thread["title"] == command.title and Enum.sort(thread["tags"]) == Enum.sort(command.tags)
  end

  defp valid_forum_post_response?(_, _, _), do: false

  defp valid_forum_list_response?(
         %{"threads" => threads, "nextCursor" => cursor, "replay" => replay} = response,
         channel,
         limit,
         archived,
         visibility
       ) do
    map_size(response) == 3 and is_boolean(replay) and is_list(threads) and
      length(threads) <= limit and
      Enum.all?(threads, &valid_forum_thread_with_starter?(&1, channel, archived, visibility)) and
      unique_forum_threads?(threads) and valid_forum_cursor?(cursor) and
      (is_nil(cursor) or length(threads) == limit)
  end

  defp valid_forum_list_response?(_, _, _, _, _), do: false

  defp valid_forum_thread_response?(
         %{"thread" => thread, "messages" => messages} = response,
         thread_id
       ) do
    map_size(response) == 2 and valid_forum_thread?(thread) and thread["id"] == thread_id and
      is_list(messages) and length(messages) in 1..200 and
      Enum.all?(messages, &valid_forum_message?/1) and
      valid_forum_message_sequence?(messages) and valid_forum_detail_starter?(thread, hd(messages))
  end

  defp valid_forum_thread_response?(_, _), do: false

  defp valid_forum_reply_response?(
         %{"thread" => thread, "message" => message, "replay" => replay} = response,
         command,
         author
       ) do
    map_size(response) == 3 and is_boolean(replay) and
      valid_forum_thread?(thread) and valid_forum_message?(message) and
      thread["id"] == command.thread and message["authorId"] == author and
      message["content"] == command.content and message["id"] != thread["starterId"] and
      forum_message_number(message["id"]) > forum_message_number(thread["starterId"])
  end

  defp valid_forum_reply_response?(_, _, _), do: false

  defp valid_forum_update_response?(
         %{"thread" => thread, "replay" => replay} = response,
         command
       ) do
    map_size(response) == 2 and is_boolean(replay) and valid_forum_thread?(thread) and
      thread["id"] == command.thread and
      Enum.all?(
        [pinned: "pinned", locked: "locked", archived: "archived"],
        fn {key, field} ->
          not Map.has_key?(command, key) or Map.get(thread, field) == Map.get(command, key)
        end
      )
  end

  defp valid_forum_update_response?(_, _), do: false

  defp valid_forum_thread_with_starter?(
         %{"thread" => thread, "starter" => starter} = value,
         channel,
         archived,
         visibility
       ) do
    map_size(value) == 2 and valid_forum_thread?(thread) and valid_forum_message?(starter) and
      thread["channelId"] == channel and thread["archived"] == archived and
      thread["visibility"] == visibility and starter["id"] == thread["starterId"] and
      starter["authorId"] == thread["authorId"] and starter["createdAt"] == thread["createdAt"]
  end

  defp valid_forum_thread_with_starter?(_, _, _, _), do: false

  defp unique_forum_threads?(threads) do
    ids = Enum.map(threads, & &1["thread"]["id"])
    length(ids) == length(Enum.uniq(ids))
  end

  defp valid_forum_detail_starter?(thread, starter) do
    starter["id"] == thread["starterId"] and starter["authorId"] == thread["authorId"] and
      starter["createdAt"] == thread["createdAt"]
  end

  defp valid_forum_message_sequence?(messages) do
    messages
    |> Enum.map(&forum_message_number(&1["id"]))
    |> strictly_increasing?()
  end

  defp forum_message_number(id),
    do: id |> String.replace_prefix("fmsg-", "") |> String.to_integer()

  defp valid_forum_cursor?(nil), do: true

  # The current worker encodes vfc1.<hex> over a 14-byte header; legacy
  # cursors omit the flags byte and use a 13-byte header. Both carry a channel
  # (1..128 bytes), optional tag (0..128 bytes) and thread ID (8..26 bytes),
  # so the payload is 22..296 bytes (44..592 hex characters).
  defp valid_forum_cursor?("vfc1." <> payload) when byte_size(payload) in 44..592 do
    rem(byte_size(payload), 2) == 0 and Regex.match?(~r/\A[0-9a-f]+\z/, payload)
  end

  defp valid_forum_cursor?(_), do: false

  defp valid_forum_thread?(
         %{
           "id" => id,
           "channelId" => channel,
           "title" => title,
           "authorId" => author,
           "tags" => tags,
           "starterId" => starter,
           "pinned" => pinned,
           "locked" => locked,
           "archived" => archived,
           "visibility" => visibility,
           "createdAt" => created,
           "activityAt" => activity
         } = value
       ) do
    map_size(value) == 12 and valid_thread_id?(id) and valid_id?(channel) and
      valid_forum_title?(title) and MemberProof.member?(author) and is_list(tags) and
      length(tags) <= 20 and Enum.all?(tags, &valid_id?/1) and length(Enum.uniq(tags)) == length(tags) and
      valid_message_id?(starter) and is_boolean(pinned) and is_boolean(locked) and
      is_boolean(archived) and visibility in ["public", "private"] and
      valid_forum_timestamp?(created) and
      valid_forum_timestamp?(activity) and forum_timestamp_before_or_equal?(created, activity)
  end

  defp valid_forum_thread?(_), do: false

  defp valid_forum_message?(
         %{"id" => id, "authorId" => author, "content" => content, "createdAt" => created} =
           value
       ) do
    map_size(value) == 4 and valid_message_id?(id) and MemberProof.member?(author) and
      valid_content?(content) and valid_forum_timestamp?(created)
  end

  defp valid_forum_message?(_), do: false

  defp valid_forum_timestamp?(value) when is_binary(value) do
    Regex.match?(~r/\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\z/, value) and
      match?({:ok, _, 0}, DateTime.from_iso8601(value))
  end

  defp valid_forum_timestamp?(_), do: false

  defp forum_timestamp_before_or_equal?(left, right) do
    with {:ok, left, 0} <- DateTime.from_iso8601(left),
         {:ok, right, 0} <- DateTime.from_iso8601(right) do
      DateTime.compare(left, right) in [:eq, :lt]
    else
      _ -> false
    end
  end

  defp valid_thread_id?(value) when is_binary(value) do
    Regex.match?(~r/\Athread-[1-9][0-9]{0,18}\z/, value) and
      String.to_integer(String.replace_prefix(value, "thread-", "")) <= @max_sequence
  end

  defp valid_thread_id?(_), do: false

  defp valid_message_id?(value) when is_binary(value) do
    Regex.match?(~r/\Afmsg-[1-9][0-9]{0,18}\z/, value) and
      String.to_integer(String.replace_prefix(value, "fmsg-", "")) <= @max_sequence
  end

  defp valid_message_id?(_), do: false

  defp post_command(%{"content" => content, "nonce" => nonce} = fields, session, channel) do
    command = %{op: "post", session: session, channel: channel, nonce: nonce, content: content}

    case fields do
      %{"attachments" => ids} when map_size(fields) == 3 ->
        if valid_id?(nonce) and valid_attachment_ids?(ids) and (content == "" or valid_content?(content)),
          do: {:ok, Map.put(command, :attachments, ids)},
          else: {:error, 422}

      _ ->
        if map_size(fields) == 2 and valid_id?(nonce) and valid_content?(content),
          do: {:ok, command},
          else: {:error, 422}
    end
  end

  defp post_command(_, _, _), do: {:error, 422}

  defp valid_attachment_ids?(ids) when is_list(ids) and length(ids) in 1..@max_message_attachments do
    Enum.all?(ids, &valid_attachment_id?/1) and length(Enum.uniq(ids)) == length(ids)
  end

  defp valid_attachment_ids?(_), do: false

  defp valid_attachment_id?(id), do: is_binary(id) and Regex.match?(~r/\Aatt-[0-9a-f]{64}\z/, id)

  defp consent_command(%{"revision" => revision} = fields, session)
       when map_size(fields) == 1 and is_integer(revision) and revision in 0..@max_revision,
       do: {:ok, %{op: "consent_ownership", session: session, revision: revision}}

  defp consent_command(_, _), do: {:error, 422}

  # The request ID finds a completed transfer again after a lost reply. Clients
  # that do not send one can repeat a transfer only within the same session.
  defp transfer_command(%{"request_id" => request_id} = fields, session)
       when is_binary(request_id) do
    with true <- Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, request_id),
         {:ok, command} <- transfer_command(Map.delete(fields, "request_id"), session) do
      {:ok, Map.put(command, :request_id, request_id)}
    else
      _ -> {:error, 422}
    end
  end

  defp transfer_command(
         %{"target" => target, "target_generation" => generation, "revision" => revision} =
           fields,
         session
       )
       when map_size(fields) == 3 and is_binary(target) and is_integer(generation) and
              is_integer(revision) and generation in 1..@max_revision and
              revision in 0..@max_revision do
    if Regex.match?(~r/\Am_[A-Za-z0-9_-]{43}\z/, target),
      do:
        {:ok,
         %{
           op: "transfer_ownership",
           session: session,
           target: target,
           target_generation: generation,
           revision: revision
         }},
      else: {:error, 422}
  end

  defp transfer_command(_, _), do: {:error, 422}

  defp timeout_command(
         %{
           "target" => target,
           "target_generation" => generation,
           "duration_seconds" => duration,
           "request_id" => request_id
         } = fields,
         session
       )
       when map_size(fields) == 4 and is_integer(generation) and generation in 1..@max_revision and
              is_integer(duration) and duration in 1..2_419_200 and is_binary(request_id) do
    if timeout_member?(target) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, request_id),
      do:
        {:ok,
         %{
           op: "apply_timeout",
           session: session,
           target: target,
           target_generation: generation,
           duration_seconds: duration,
           request_id: request_id
         }},
      else: {:error, 422}
  end

  defp timeout_command(_, _), do: {:error, 422}

  defp valid_timeout_result?(
         %{
           "member" => member,
           "generation" => generation,
           "until" => until,
           "revision" => revision,
           "retry" => retry
         } = response,
         %{target: target, target_generation: expected}
       )
       when map_size(response) == 5 and member == target and generation == expected and
              is_integer(generation) and generation in 1..@max_revision and is_integer(until) and
              until in 1..@max_revision and is_integer(revision) and revision in 0..@max_revision and
              is_boolean(retry),
       do: true

  defp valid_timeout_result?(_, _), do: false

  defp kick_command(
         %{"target" => target, "target_generation" => generation, "request_id" => request_id} =
           fields,
         session
       )
       when map_size(fields) == 3 and is_integer(generation) and generation in 1..@max_revision and
              is_binary(request_id) do
    if timeout_member?(target) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, request_id),
      do:
        {:ok,
         %{
           op: "kick",
           session: session,
           target: target,
           target_generation: generation,
           request_id: request_id
         }},
      else: {:error, 422}
  end

  defp kick_command(_, _), do: {:error, 422}

  defp valid_kick_result?(
         %{
           "member" => member,
           "generation" => generation,
           "revision" => revision,
           "retry" => retry
         } = response,
         %{target: target, target_generation: expected}
       )
       when map_size(response) == 4 and member == target and is_integer(generation) and
              generation == expected and is_integer(revision) and revision == expected + 1 and
              revision in 1..@max_revision and is_boolean(retry),
       do: true

  defp valid_kick_result?(_, _), do: false

  defp valid_timeout_state?(%{"members" => members, "timeouts" => timeouts} = state)
       when map_size(state) == 2 and is_list(members) and is_list(timeouts) and
              length(members) <= 256 and length(timeouts) <= 256 do
    pairs = Enum.map(members, &timeout_member_pair/1)
    entries = Enum.map(timeouts, &timeout_entry/1)

    with true <- Enum.all?(pairs, &is_tuple/1),
         true <-
           length(Enum.uniq(Enum.map(pairs, fn {member, _generation} -> member end))) ==
             length(members),
         true <- Enum.all?(entries, &is_tuple/1),
         true <-
           length(Enum.uniq(Enum.map(entries, fn {member, _, _, _} -> member end))) ==
             length(entries) do
      active = Map.new(pairs)

      Enum.all?(entries, fn {member, generation, _, _} ->
        Map.get(active, member) == generation
      end)
    else
      _ -> false
    end
  end

  defp valid_timeout_state?(_), do: false

  defp timeout_member_pair(%{"member" => member, "generation" => generation} = entry)
       when map_size(entry) == 2 and is_integer(generation) and generation in 1..@max_revision do
    if timeout_member?(member), do: {member, generation}
  end

  defp timeout_member_pair(_), do: nil

  defp timeout_entry(
         %{
           "member" => member,
           "generation" => generation,
           "until" => until,
           "revision" => revision
         } = entry
       )
       when map_size(entry) == 4 and is_integer(generation) and generation in 1..@max_revision and
              is_integer(until) and until in 1..@max_revision and is_integer(revision) and
              revision in 0..@max_revision do
    if timeout_member?(member), do: {member, generation, until, revision}
  end

  defp timeout_entry(_), do: nil

  defp timeout_member?(member) when is_binary(member),
    do: Regex.match?(~r/\Am_[A-Za-z0-9_-]{43}\z/, member)

  defp timeout_member?(_), do: false

  defp roles_command(
         %{
           "revision" => revision,
           "roles" => roles,
           "assignments" => assignments,
           "channels" => channels
         } = fields,
         session
       )
       when map_size(fields) == 4 and is_integer(revision) and revision in 0..@max_revision and
              is_list(roles) and is_list(assignments) and is_list(channels) do
    if length(roles) <= 250 and length(assignments) <= 256 and length(channels) in 1..200 and
         Enum.all?(roles, &is_map/1) and Enum.all?(assignments, &is_map/1) and
         Enum.all?(channels, &valid_role_channel_input?/1),
       do:
         {:ok,
          %{
            op: "replace_roles",
            session: session,
            revision: revision,
            roles: roles,
            assignments: assignments,
            channels: channels
          }},
       else: {:error, 422}
  end

  defp roles_command(_, _), do: {:error, 422}

  defp valid_role_channel_input?(%{"id" => id, "overwrites" => overwrites})
       when is_binary(id) and is_list(overwrites),
       do: true

  defp valid_role_channel_input?(_), do: false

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

  defp valid_roles_response?(
         %{
           "revision" => revision,
           "roles" => roles,
           "assignments" => assignments,
           "channels" => channels,
           "effectivePermissions" => effective
         } = response
       )
       when map_size(response) == 5 and is_integer(revision) and revision in 0..@max_revision and
              is_list(roles) and is_list(assignments) and is_list(channels) and is_list(effective) do
    length(roles) in 1..250 and length(assignments) <= 256 and length(channels) in 1..200 and
      Enum.all?(roles, &is_map/1) and Enum.all?(assignments, &is_map/1) and
      Enum.all?(channels, &is_map/1) and Enum.all?(effective, &is_map/1)
  end

  defp valid_roles_response?(_), do: false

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

  defp valid_voice_id?(value) when is_binary(value),
    do: Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, value)

  defp valid_voice_id?(_), do: false

  defp admit_voice(reservation, {:ok, admitted}), do: VoiceLeases.admit(reservation, admitted)

  defp admit_voice(reservation, refused) do
    VoiceLeases.release(reservation)
    refused
  end

  # One worker transaction decides generation, timeout, channel kind and
  # permission. The reply must be for the seat that was asked about.
  defp authorize_voice(session, channel, seat) do
    with {:ok, response} <-
           MemberStore.request(%{op: "voice_admit", session: session, channel: channel, seat: seat}) do
      case response do
        %{
          "member" => member,
          "generation" => generation,
          "channel" => ^channel,
          "seat" => ^seat,
          "expires" => expires
        }
        when map_size(response) == 5 and is_integer(generation) and
               generation in 1..@max_revision and is_integer(expires) ->
          remaining = expires - System.system_time(:millisecond)

          if MemberProof.member?(member) and remaining in 1..900_000,
            do:
              {:ok,
               %{
                 member: member,
                 generation: generation,
                 channel: channel,
                 seat: seat,
                 session_expires: expires
               }},
            else: {:error, 503}

        _ ->
          {:error, 503}
      end
    end
  end

  defp renew_voice_lease(scope, session, token) do
    with {:ok, lease} <- VoiceLeases.lookup(scope, token, session),
         {:ok, admitted} <- authorize_voice(session, lease.channel, lease.seat),
         true <- admitted.member == lease.member and admitted.generation == lease.generation,
         {:ok, renewed} <- VoiceLeases.renew(scope, token, session, admitted.session_expires) do
      {:ok, voice_lease_response(renewed)}
    else
      {:error, :expired} -> {:error, 403}
      {:error, code} when code in [401, 403] -> deny_voice_lease(scope, token, session, code)
      {:error, _} = error -> error
      _ -> deny_voice_lease(scope, token, session, 403)
    end
  end

  defp deny_voice_lease(scope, token, session, code) do
    with :ok <- VoiceLeases.revoke(scope, token, session, :denied), do: {:error, code}
  end

  defp voice_lease_response(%{token: token, channel: channel, seat: seat, expires_at: expires_at}),
    do: %{version: 1, lease: token, channel_id: channel, seat: seat, expires_at: expires_at}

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

  defp valid_forum?(%{"guidelines" => guidelines, "tags" => tags} = forum) when map_size(forum) == 2,
    do: valid_forum_text?(guidelines, 2000) and valid_forum_tags?(tags)

  defp valid_forum?(_), do: false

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

  defp valid_ownership_targets?(targets, owner) when length(targets) <= 256 do
    Enum.all?(targets, fn
      %{"member" => member, "generation" => generation} = target
      when map_size(target) == 2 and is_binary(member) and is_integer(generation) and
             generation in 1..@max_revision ->
        member != owner and MemberProof.member?(member)

      _ ->
        false
    end)
  end

  defp valid_ownership_targets?(_, _), do: false

  defp valid_content?(content) do
    is_binary(content) and String.trim(content) != "" and
      length(String.to_charlist(content)) <= 2000 and
      not Regex.match?(~r/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, content)
  end

  defp valid_history?(members, messages) do
    is_list(members) and length(members) <= 256 and Enum.all?(members, &MemberProof.member?/1) and
      is_list(messages) and length(messages) <= 50 and
      Enum.all?(messages, &(valid_message?(&1) and &1["authorId"] in members))
  end

  defp valid_history_page?(
         %{
           "members" => members,
           "authors" => authors,
           "messages" => messages,
           "nextBefore" => next_before
         } = response,
         before
       )
       when map_size(response) == 4 and is_list(members) and is_list(authors) and
              is_list(messages) do
    sequences = Enum.map(messages, &message_sequence/1)

    valid_ids?(members, 256) and valid_ids?(authors, 50) and length(messages) <= 50 and
      Enum.all?(messages, &valid_message?/1) and
      page_authors_match?(authors, messages) and
      ordered_sequences?(sequences) and
      valid_next_before?(next_before, sequences, before)
  end

  defp valid_history_page?(_, _), do: false

  defp valid_ids?(ids, max) do
    is_list(ids) and length(ids) <= max and Enum.all?(ids, &is_binary/1) and
      Enum.all?(ids, &MemberProof.member?/1) and length(Enum.uniq(ids)) == length(ids)
  end

  defp page_authors_match?(authors, messages) do
    message_authors = MapSet.new(messages, & &1["authorId"])
    message_authors == MapSet.new(authors) and MapSet.size(message_authors) == length(authors)
  end

  defp message_sequence(%{"id" => "msg-" <> digits}) do
    case Integer.parse(digits) do
      {sequence, ""} when sequence in 1..@max_sequence -> {:ok, sequence}
      _ -> :error
    end
  end

  defp message_sequence(_), do: :error

  defp ordered_sequences?(sequences) do
    if Enum.all?(sequences, &match?({:ok, _}, &1)) do
      sequences
      |> Enum.map(fn {:ok, sequence} -> sequence end)
      |> strictly_increasing?()
    else
      false
    end
  end

  defp strictly_increasing?([]), do: true
  defp strictly_increasing?([_]), do: true

  defp strictly_increasing?([left, right | rest]),
    do: left < right and strictly_increasing?([right | rest])

  defp valid_next_before?(next_before, sequences, before) do
    values = for {:ok, sequence} <- sequences, do: sequence

    inside_before = is_nil(before) or Enum.all?(values, &(&1 < before))

    next_valid =
      cond do
        is_nil(next_before) ->
          true

        is_integer(next_before) and next_before in 1..@max_sequence and length(values) == 50 ->
          next_before == hd(values)

        true ->
          false
      end

    inside_before and next_valid
  end

  defp valid_message?(
         %{"id" => id, "authorId" => author, "content" => body, "createdAt" => time} = message
       )
       when is_binary(id) and is_binary(time) do
    MemberProof.member?(author) and valid_message_body?(message, body) and
      Regex.match?(~r/\Amsg-[1-9][0-9]{0,19}\z/, id) and
      Regex.match?(~r/\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\z/, time) and
      match?({:ok, _, 0}, DateTime.from_iso8601(time))
  end

  defp valid_message?(_), do: false

  defp valid_message_body?(%{"attachments" => attachments} = message, content)
       when map_size(message) == 5 and is_list(attachments) and length(attachments) in 1..@max_message_attachments do
    Enum.all?(attachments, &valid_attachment_reference?/1) and
      valid_attachment_ids?(Enum.map(attachments, & &1["id"])) and
      (content == "" or valid_content?(content))
  end

  defp valid_message_body?(message, content), do: map_size(message) == 4 and valid_content?(content)

  defp valid_attachment_reference?(
         %{"id" => id, "filename" => filename, "contentType" => type, "size" => size, "sha256" => digest} = reference
       ) when map_size(reference) == 5 and is_integer(size) and size in 1..@max_attachment_bytes do
    valid_attachment_id?(id) and valid_attachment_text?(filename, 255) and valid_attachment_text?(type, 128) and
      is_binary(digest) and Regex.match?(~r/\A[0-9a-f]{64}\z/, digest)
  end

  defp valid_attachment_reference?(_), do: false

  defp valid_attachment_text?(value, limit) do
    is_binary(value) and length(String.to_charlist(value)) in 1..limit and
      not Regex.match?(~r/[\p{Cc}\x{202D}\x{202E}]/u, value)
  end

  defp legacy_message(%{"attachments" => _} = message) do
    message = Map.delete(message, "attachments")
    if message["content"] == "", do: %{message | "content" => "[Attachment]"}, else: message
  end

  defp legacy_message(message), do: message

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
