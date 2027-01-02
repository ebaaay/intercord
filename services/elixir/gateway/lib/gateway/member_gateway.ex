defmodule Intercord.Gateway.MemberGateway do
  @moduledoc """
  Opt-in, private member API. This plug owns the entire endpoint in member mode:
  unsupported routes cannot fall through to the demo or anonymous live reads.

  This file keeps the TLS and origin check, the community check, sign-in and
  sessions, body limits, and the choice of feature module. Each module in
  `member/` holds the routes and validators of one feature.

  To add a feature file:

    1. Create `member/<name>.ex` with this module as its `@behaviour`. The
       compiler warns about a missing callback, and CI treats that as an error.
       `member/roles.ex` is a short example.
    2. In `dispatch/4`, match routes as `{:community, "/<name>/..."}` and end
       with a clause that returns `{:error, 404}`. Call `bearer/1` before
       `body/1`, and check every worker reply before returning it.
    3. In `query?/2`, return true only for routes that parse a query string.
       Every other request with one is refused before its origin is checked.
    4. In `changes/0`, list every route with a method other than GET. A route
       that is not listed answers 404. Mark it `:ends_voice` if it can take
       rights from a member, `:ends_member` if it takes all of one member's and
       answers with `member_id`, `retry` and perhaps `target_generation`, otherwise
       `:keeps_voice`. This file then ends voice seats and tells connected clients
       to reload. A `:keeps_voice` route can
       tell them itself with `LiveFeed.publish_catalog/2`, which ends no seat.
       That notice reaches every member, so use it only for what all may know.
       Add the route to the tables in `test/member/changes_test.exs`.
    5. Add the first path segment to `feature/1` below.
       Add the module to the `alias` list above it. Keep member routes below
       the community path. `DiscordApi` owns the `/api/v10` namespace, and `BotApi`
       answers there whoever comes with the token of a bot.
    6. Put tests in `test/member/<name>_test.exs`, with a denied case. Add the
       routes to `@routes` in `test/member_community_test.exs`.

  Checks that several features need are in `member/fields.ex`.
  """

  @behaviour Plug
  import Plug.Conn
  import Phoenix.Controller, only: [json: 2]

  alias Intercord.Gateway.{
    ChannelLiveSocket,
    LiveFeed,
    MemberProof,
    MemberStore,
    RequestBody,
    UploadSlots,
    VoiceLeases,
    VoiceReview
  }

  alias Intercord.Gateway.Member.{
    Attachments,
    AuditLog,
    AutoMod,
    Bans,
    BotApi,
    ChannelChange,
    ChannelPermissions,
    ChannelSettings,
    ChannelMessages,
    Directory,
    DiscordApi,
    Fields,
    FormData,
    Forum,
    Icon,
    Invites,
    MemberDirectory,
    Messages,
    Moderation,
    Onboarding,
    Ownership,
    Pictures,
    Pins,
    Polls,
    Profile,
    Reactions,
    ReadState,
    RoleChanges,
    Roles,
    Search,
    Settings,
    Stage,
    ThreadMembers,
    Voice
  }

  @type path :: {:community | :discord, String.t()} | String.t()

  @doc "Answer one request. The origin is already checked, the session is not."
  @callback dispatch(Plug.Conn.t(), map, method :: String.t(), path) ::
              {:ok, term} | {:error, term} | {:reply, Plug.Conn.t()} | {:upgrade, Plug.Conn.t(), term} |
                {:upgrade, Plug.Conn.t(), socket :: module, term, options :: keyword}

  @doc "Whether the route takes a query string."
  @callback query?(method :: String.t(), path) :: boolean

  @doc """
  Every route that is not a GET, and whether it affects voice authority.
  `:id` stands for one path segment. Ownership and channel changes account for idempotent replies.
  """
  @callback changes() :: [
              {method :: String.t(), path,
               :ends_voice | :ends_member | :transfers | :channels | :keeps_voice}
            ]

  @max_revision Fields.max_revision()
  @max_body 262_144
  @max_attachment_body 12 * 1024 * 1024
  # 8 MiB as base64 at 2 Mbit/s.
  @max_attachment_ms 45_000

  # Errors that mean nothing changed. `:not_sent` never reached the worker, and
  # `:not_committed` means that the worker gave up before its commit. The caller
  # of such a request may be anyone, so it must not end anyone's seat.
  @refusals [
    400,
    401,
    403,
    404,
    409,
    413,
    415,
    422,
    429,
    :banned,
    :bad_request,
    :not_sent,
    :not_committed
  ]

  @impl true
  def init(opts), do: opts

  @impl true
  def call(conn, _opts) do
    conn = RequestBody.start(conn)
    MemberStore.forget_removal()

    case Application.fetch_env(:gateway, :membership) do
      :error ->
        conn

      {:ok, config} ->
        conn = put_resp_header(conn, "cache-control", "no-store")
        path = config |> scoped_path(conn.request_path) |> BotApi.path(conn)
        answer = route(conn, config, conn.method, path)
        conn = RequestBody.finish(conn)

        case answer do
          {:upgrade, conn, socket_state} ->
            options = [timeout: 45_000, max_frame_size: 256, max_fragmented_message_size: 256]
            upgrade(conn, ChannelLiveSocket, socket_state, options)

          {:upgrade, conn, socket, socket_state, options} ->
            upgrade(conn, socket, socket_state, options)

          {:reply, sent} ->
            sent

          {:ok, :empty} ->
            send_resp(conn, 204, "")

          {:ok, data} ->
            json(conn, data)

          {:error, error} when is_tuple(path) and elem(path, 0) in [:discord, :bot] ->
            DiscordApi.error(conn, error)

          {:error, {:rate_limited, _, _} = error} when path == {:community, "/search"} ->
            DiscordApi.error(conn, error)

          {:error, :search_too_many_words} when path == {:community, "/search"} ->
            conn
            |> put_status(422)
            |> json(%{error: "Search supports up to ten different words.", code: "search_too_many_words"})

          {:error, {:automod, fields}} ->
            conn |> put_status(422) |> json(Map.merge(%{error: "Unprocessable Entity", code: "automod"}, fields))

          {:error, {:rate_limited, wait, slowmode}} ->
            # The header has whole seconds, so round up. Never invite a client
            # back too early.
            conn
            |> put_resp_header("retry-after", Integer.to_string(div(wait + 999, 1000)))
            |> put_status(429)
            |> json(%{
              error: Plug.Conn.Status.reason_phrase(429),
              retryAfterMs: wait,
              reason: if(slowmode, do: "slowmode", else: "burst")
            })

          # Only after a verified sign-in. A client that does not know the code
          # sees an ordinary refusal.
          {:error, :banned} ->
            conn |> put_status(403) |> json(%{error: "Forbidden", code: "banned"})

          # As above. The bearer is one that this person got after a verified
          # sign-in. Neither the moderator nor their reason is ever named.
          {:error, 401} ->
            body = %{error: "Unauthorized"}
            why = MemberStore.removal()
            conn |> put_status(401) |> json(if(why, do: Map.put(body, :code, why), else: body))

          {:error, code} ->
            code = normalize_error_code(code)
            conn |> put_status(code) |> json(%{error: Plug.Conn.Status.reason_phrase(code)})
        end
        |> halt()
        |> complete()
    end
  after
    UploadSlots.release()
  end

  defp upgrade(conn, socket, state, options) do
    WebSockAdapter.upgrade(conn, socket, state, options)
  rescue
    WebSockAdapter.UpgradeError -> conn |> put_status(400) |> json(%{error: "Bad Request"})
  end

  defp complete(%{state: :upgraded} = conn), do: conn

  # The answer is sent. A body that nobody wants must not hold the slot.
  defp complete(conn) do
    UploadSlots.release()
    RequestBody.discard(conn)
  end

  # The one community this gateway serves comes from its configuration. Its
  # routes are matched as `{:community, rest}`. Every other path stays a string,
  # so another community's ID matches no route and never reaches the store.
  defp scoped_path(_, "/api/v10" = path), do: {:discord, path}
  defp scoped_path(_, "/api/v10/" <> path), do: {:discord, path}

  defp scoped_path(config, path) do
    prefix = "/v1/communities/" <> config.community

    if String.starts_with?(path, prefix),
      do: {:community, binary_part(path, byte_size(prefix), byte_size(path) - byte_size(prefix))},
      else: path
  end

  # The first path segment below the community names the feature.
  defp feature({:community, ""}), do: {:ok, Directory}

  defp feature({:community, path}) do
    case String.split(path, "/", parts: 3) do
      ["", "channel-permissions" | _] -> {:ok, ChannelPermissions}
      ["", "channel-settings" | _] -> {:ok, ChannelSettings}
      ["", "channels", rest] -> {:ok, channel_feature(rest)}
      ["", "channels"] -> {:ok, Directory}
      ["", "directory" | _] -> {:ok, MemberDirectory}
      ["", "threads", rest] -> {:ok, if(ThreadMembers.path?(rest), do: ThreadMembers, else: Forum)}
      ["", name | _] when name in ["forums", "threads"] -> {:ok, Forum}
      ["", "invites" | _] -> {:ok, Invites}
      ["", "moderation" | _] -> {:ok, Moderation}
      ["", "read-state" | _] -> {:ok, ReadState}
      ["", "search"] -> {:ok, Search}
      ["", "bans" | _] -> {:ok, Bans}
      ["", "audit-log" | _] -> {:ok, AuditLog}
      ["", "automod"] -> {:ok, AutoMod}
      ["", "roles" | _] -> {:ok, Roles}
      ["", "role-settings" | _] -> {:ok, RoleChanges}
      ["", "settings", "icon"] -> {:ok, Icon}
      ["", "icon" | _] -> {:ok, Icon}
      ["", name | _] when name in ["banner", "card-pictures", "emojis", "role-icons", "stickers"] -> {:ok, Pictures}
      ["", "settings" | _] -> {:ok, Settings}
      ["", "voice" | _] -> {:ok, Voice}
      ["", "attachments" | _] -> {:ok, Attachments}
      ["", "ownership" | _] -> {:ok, Ownership}
      _ -> :error
    end
  end

  defp feature("/.well-known/communities"), do: {:ok, Directory}
  defp feature({:bot, _}), do: {:ok, BotApi}

  defp feature({:discord, path}) do
    cond do
      Onboarding.path?(path) -> {:ok, Onboarding}
      Stage.path?(path) -> {:ok, Stage}
      true -> {:ok, DiscordApi}
    end
  end

  defp feature(_), do: {:ok, Messages}

  defp channel_feature(path) do
    cond do
      Pins.path?(path) -> Pins
      Polls.path?(path) -> Polls
      Reactions.path?(path) -> Reactions
      path =~ "/" -> ChannelMessages
      true -> Directory
    end
  end

  defp route(conn, config, method, {kind, _} = path) when kind in [:discord, :bot],
    do: checked(conn, config, method, path)

  defp route(%{query_string: query} = conn, config, method, path) when query != "" do
    with {:ok, module} <- feature(path), true <- module.query?(method, path) do
      checked(conn, config, method, path)
    else
      _ -> {:error, 400}
    end
  end

  defp route(_, config, "GET", "/health") do
    with {:ok, _} <- Directory.policy(config) do
      {:ok, %{status: "ok", membership: %{version: 1, storage: "mongo"}}}
    end
  end

  defp route(conn, config, method, path), do: checked(conn, config, method, path)

  # The service binds only to 127.0.0.1 behind its own TLS proxy. The operator
  # origin and community never come from forwarded headers or request bodies.
  defp checked(conn, config, method, path) do
    if "https://" <> conn.host == config.origin and
         get_req_header(conn, "x-forwarded-proto") == ["https"] do
      serve(conn, config, method, path, effect(method, path))
    else
      {:error, 404}
    end
  end

  # A route that nobody classified is refused, so none can forget voice seats.
  defp serve(_, _, _, _, nil), do: {:error, 404}

  defp serve(conn, config, method, path, :keeps_voice), do: dispatch(conn, config, method, path)

  defp serve(conn, config, method, path, effect) do
    enabled = voice_enabled?(config)
    write = fn -> authority_write(dispatch(conn, config, method, path), config, effect, enabled) end

    case if(enabled, do: MemberStore.with_voice_authority(effect, write), else: write.()) do
      {:closing, data, until} -> {:ok, closing(conn, data, until)}
      answer -> answer
    end
  end

  # The change is saved and the seat has ended here. Only the SFU may be late, and it
  # is told until it confirms. A client has to ask for the field, because the earlier
  # ones take no answer with a field that they do not know.
  defp closing(conn, data, until) do
    if VoiceReview.closed?(until) or get_req_header(conn, "intercord-voice") != ["1"],
      do: data,
      else: Map.put(data, :voice, "closing")
  end

  defp voice_enabled?(config), do: Map.get(config, :voice_enabled) == true

  defp authority_write({:ok, data}, config, effect, enabled),
    do: authority_changed(config, data, effect, enabled)

  defp authority_write({:error, code} = refused, _, _, _) when code in @refusals, do: refused
  defp authority_write({:error, {:rate_limited, _, _}} = refused, _, _, _), do: refused

  defp authority_write(unclear, config, _, enabled) do
    if enabled, do: VoiceLeases.cancel_authority({config.origin, config.community})
    LiveFeed.publish_catalog(config.origin, config.community)
    unclear
  end

  defp effect("GET", _), do: :keeps_voice
  # A bot has no route that changes a right, and every other one gets its own refusal.
  defp effect(_, {:bot, _}), do: :keeps_voice

  defp effect(method, path) do
    Enum.find_value(changes(path), fn {listed, route, effect} ->
      if listed == method and matches?(route, path), do: effect
    end)
  end

  defp changes({:community, "/membership" <> _}), do: membership_changes()

  defp changes(path) do
    case feature(path) do
      {:ok, module} -> module.changes()
      :error -> []
    end
  end

  @doc "The sign-in routes of this file, listed as in `c:changes/0`."
  def membership_changes do
    [
      {"POST", {:community, "/membership/resume"}, :keeps_voice},
      {"POST", {:community, "/membership/join"}, :keeps_voice},
      {"DELETE", {:community, "/membership/session"}, :keeps_voice},
      {"POST", {:community, "/membership/session/renew"}, :keeps_voice},
      {"DELETE", {:community, "/membership"}, :ends_voice}
    ]
  end

  defp matches?({kind, route}, {kind, path}), do: matches?(route, path)

  defp matches?(route, path) when is_binary(route) and is_binary(path) do
    {route, path} = {String.split(route, "/"), String.split(path, "/")}

    length(route) == length(path) and
      Enum.all?(Enum.zip(route, path), fn {part, given} -> part in [":id", given] end)
  end

  defp matches?(_, _), do: false

  # It is saved, so the answer is a success. `VoiceLeases` sees to the seats.
  defp authority_changed(_, %{retry: true} = data, :transfers, false), do: {:ok, data}
  defp authority_changed(config, %{revision: revision, retry: repeat} = data, :transfers, enabled) do
    case review(config, enabled, transfer: {revision, repeat}) do
      :repeat -> {:ok, data}
      _ -> changed(config, data)
    end
  end

  # Text-only changes do not need a seat review.
  defp authority_changed(config, %{"changed" => changed, "voice" => channels} = data, :channels, enabled) do
    reply = ChannelChange.reply(data)
    if channels != [], do: review(config, enabled, channels: channels)
    if changed, do: changed(config, reply), else: {:ok, reply}
  end

  # A repeated request may be older than the member's return, so only the review can
  # end a seat then. The first one has ended the seat of that time.
  defp authority_changed(config, %{member_id: member, retry: repeat} = data, :ends_member, enabled) do
    generation = if repeat, do: 0, else: Map.get(data, :target_generation, :infinity)
    ended = review(config, enabled, member: {member, generation})
    {:ok, _} = changed(config, data)

    case ended do
      # Without an SFU there is nobody to wait for.
      {:closing, until} when is_map_key(config, :sfu_socket) and config.sfu_socket != nil -> {:closing, data, until}
      _ -> {:ok, data}
    end
  end

  defp authority_changed(config, data, _, enabled) do
    review(config, enabled, [])
    changed(config, data)
  end

  defp review(config, true, options), do: VoiceReview.change({config.origin, config.community}, options)
  defp review(_, false, _), do: :ok

  defp changed(config, data) do
    LiveFeed.publish_catalog(config.origin, config.community)
    {:ok, data}
  end

  defp dispatch(conn, config, "POST", {:community, "/membership/resume"}) do
    with {:ok, %{"proof" => assertion} = fields} when map_size(fields) == 1 <- body(conn),
         {:ok, proof} <- MemberProof.verify(config, assertion) do
      command = Map.merge(%{op: "resume"}, Profile.of(conn, config, proof))
      exchange(config, proof, command)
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
      config
      |> exchange(proof, Map.merge(command, Profile.of(conn, config, proof)))
      |> announce_change(config)
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  # The rules are in docs/host-membership-increment.md, "Session renewal". The
  # answer holds no bearer: the client has made the next one itself.
  defp dispatch(conn, config, "POST", {:community, "/membership/session/renew"}) do
    scope = {config.origin, config.community}

    with {:ok, session} <- bearer(conn),
         {:ok, %{"next" => next} = fields} when map_size(fields) == 1 <- body(conn),
         true <- digest?(next) do
      case MemberStore.request(%{op: "renew", session: session, next: next}) do
        {:ok, %{"member" => member, "active" => true, "expires" => expires}} ->
          # Voice leases follow first. If they cannot, the client repeats the
          # same request, and the worker answers it again.
          with true <- MemberProof.member?(member),
               {:ok, metadata} <- metadata(config, member, expires),
               :ok <- if(voice_enabled?(config), do: VoiceLeases.follow(scope, session, next), else: :ok) do
            LiveFeed.renew_session(config.origin, config.community, session, next)
            {:ok, %{metadata: metadata}}
          else
            _ -> {:error, 503}
          end

        # Two parties used this bearer, and that ended the sign-in. Any other
        # 401 can come from a bearer that was forgotten long ago, and may not end
        # the call of whoever holds the sign-in now.
        {:error, :reused} ->
          LiveFeed.end_session(config.origin, config.community, session)
          revoked = if voice_enabled?(config), do: VoiceLeases.revoke_session(scope, session), else: :ok
          with :ok <- revoked, do: {:error, 401}

        {:error, 401} = error ->
          revoked = if voice_enabled?(config), do: VoiceLeases.revoke_unknown(scope, session), else: :ok
          with :ok <- revoked, do: error

        {:error, _} = error ->
          error

        _ ->
          {:error, 503}
      end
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

      scope = {config.origin, config.community}

      # A refusal keeps the session and its seats. Anything else ends the seats
      # of this bearer, even if the worker did not get to answer. See
      # `VoiceLeases.revoke_unknown/2` for one that the worker does not know.
      revoked =
        case {voice_enabled?(config), op, result} do
          {disabled, _, _} when disabled != true -> :ok
          {true, "leave", {:error, reason}} when reason in [:not_sent, :not_committed] -> :ok
          {true, "leave", {:error, {:rate_limited, _, _}}} -> :ok
          {true, _, {:error, 403}} -> :ok
          {true, _, {:error, 401}} -> VoiceLeases.revoke_unknown(scope, session)
          {true, "revoke", {:ok, reply}} when reply == %{} -> VoiceLeases.revoke_unknown(scope, session)
          _ -> VoiceLeases.revoke_session(scope, session)
        end

      # The same for its live sockets, which would otherwise find out later.
      if result != {:error, 403}, do: LiveFeed.end_session(config.origin, config.community, session)

      case result do
        # The review finds seats belonging to the member's other sessions.
        {:ok, response} when map_size(response) == 0 and op == "leave" ->
          {:ok, :empty}

        {:ok, response} when response in [%{}, %{"ended" => true}] and op == "revoke" ->
          with :ok <- revoked, do: {:ok, :empty}

        {:error, _} = error ->
          error

        _ ->
          {:error, 503}
      end
    end
  end

  defp dispatch(conn, config, method, path) do
    case feature(path) do
      {:ok, Voice} -> if voice_enabled?(config), do: Voice.dispatch(conn, config, method, path), else: {:error, 404}
      {:ok, module} -> module.dispatch(conn, config, method, path)
      :error -> {:error, 404}
    end
  end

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
        with {:ok, metadata} <- metadata(config, member, expires),
             do: {:ok, %{metadata: metadata, credential: credential}}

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

  # A session as its owner sees it, without any credential.
  defp metadata(config, member, expires) when is_integer(expires) do
    remaining = expires - System.system_time(:millisecond) - 1

    if remaining in 1..900_000,
      do:
        {:ok,
         %{
           origin: config.origin,
           community_id: config.community,
           member_id: member,
           remaining_ms: remaining
         }},
      else: {:error, 503}
  end

  defp metadata(_, _, _), do: {:error, 503}

  defp digest?(value), do: is_binary(value) and Regex.match?(~r/\A[0-9a-f]{64}\z/, value)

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

  @doc "Whether an error means that the worker changed nothing."
  def refusal?({:rate_limited, _, _}), do: true
  def refusal?({:automod, _}), do: true
  def refusal?(code), do: code in @refusals

  @doc """
  Tell connected clients to reload, for a route that ends no voice seat. After an
  unclear answer the change may have been saved, so they are told as well.
  """
  def announce_change(result, config) do
    refused = with {:error, code} <- result, do: refusal?(code), else: (_ -> false)
    unless refused, do: LiveFeed.publish_catalog(config.origin, config.community)
    result
  end

  @doc "The digest of the session token, never the token itself."
  def bearer(conn) do
    with ["Bearer " <> token] <- get_req_header(conn, "authorization"),
         true <- MemberProof.token?(token) do
      {:ok, MemberProof.digest(token)}
    else
      _ -> {:error, 401}
    end
  end

  @doc "The JSON body as a map without duplicate keys. The limit is 256 KiB."
  def body(conn, limit \\ @max_body) do
    read(conn, &RequestBody.read(&1, limit))
  end

  @doc "How long the body of an upload may take."
  def attachment_ms, do: @max_attachment_ms

  @doc "As `body/1`, with the limits for an upload: 12 MiB, and time for a slow line."
  def attachment_body(conn) do
    read(conn, &RequestBody.read_slowly(&1, @max_attachment_body, @max_attachment_ms))
  end

  @doc "A picture upload has a 2 MiB JSON body."
  def icon_body(conn), do: read(conn, &RequestBody.read_slowly(&1, 2 * 1024 * 1024, 45_000))

  @doc "An emoji or a role icon: 256 KiB as base64 and a few more fields. nginx has the same limit."
  def expression_body(conn), do: read(conn, &RequestBody.read_slowly(&1, 512 * 1024, 45_000))

  @doc "A banner: 512 KiB as base64. nginx has the same limit, also for the form of a sticker."
  def banner_body(conn), do: read(conn, &RequestBody.read_slowly(&1, 720 * 1024, 45_000))

  @doc "The fields of a form with a file, which has at most 512 KiB."
  def form_body(conn) do
    with [type] <- get_req_header(conn, "content-type"),
         {:ok, "multipart", "form-data", %{"boundary" => boundary}} <- Plug.Conn.Utils.media_type(type) do
      case RequestBody.read_slowly(conn, 720 * 1024, 45_000) do
        {:ok, data} -> FormData.parse(data, boundary)
        :error -> {:error, 400}
        :too_large -> {:error, 413}
      end
    else
      _ -> {:error, 415}
    end
  end

  defp read(conn, read_body) do
    with [type] <- get_req_header(conn, "content-type"),
         {:ok, "application", "json", _} <- Plug.Conn.Utils.media_type(type) do
      case read_body.(conn) do
        {:ok, data} -> decode(data)
        :error -> {:error, 400}
        :too_large -> {:error, 413}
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
end
