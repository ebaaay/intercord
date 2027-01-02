defmodule Intercord.Gateway.MemberStore do
  @moduledoc """
  One private length-prefixed connection to the scoped Mongo worker. No shell,
  TCP listener, second authorization cache, or automatic retry of a mutation.
  """

  use GenServer
  require Logger

  alias Intercord.Gateway.{MemberProof, WorkerLine}
  alias Intercord.Gateway.Member.AutoMod

  @timeout 5_000
  # The worker answers by the deadline that it was given. Giving it up ends
  # every call and refuses all others meanwhile, so allow for a busy machine.
  @grace 2_000
  # The caller waits longer than that, so that it hears what happened.
  @call_timeout @timeout + @grace + 1_000
  # Allow the old worker's budget plus MongoDB's lifetime and cleanup interval.
  @voice_quiet_ms 95_000
  # Callers that this process has not looked at yet. `WorkerLine` has the exact limits.
  @max_unread 1_024
  @max_request 262_144
  @max_reply 1_048_576
  @max_attachment_request 12 * 1024 * 1024
  @max_attachment_reply 12 * 1024 * 1024
  # The longest slowmode, six hours.
  @max_wait 21_600_000
  # The largest roles and channels that the worker stores, with a page of members.
  @max_directory_reply 5 * 1024 * 1024
  # 50 messages that each mention as many members as their text can name.
  @max_discord_page 5 * 1024 * 1024
  # The worker's exit codes when it and the community do not match. Only an
  # operator can change that, so say what to do and look again less often.
  @mismatches %{
    3 =>
      "This community needs an upgrade. Stop the gateway, take a backup, then run " <>
        "`intercord-mongo --upgrade`.",
    4 =>
      "A newer version has upgraded this community, and this version cannot read it. " <>
        "Run the newer version, or restore a backup from before that upgrade."
  }
  # A bearer lives for 15 minutes, and a live socket asks about its sign-in more often.
  @forget_ms 20 * 60_000
  @retry 1_000
  @mismatch_retry 60_000
  @errors %{
    "unauthorized" => 401,
    "reused" => :reused,
    "denied" => 403,
    "banned" => :banned,
    "not_found" => 404,
    "conflict" => 409,
    "invalid" => 422,
    "unavailable" => :not_committed,
    # Too many exist already, so there is no time to wait for.
    "too_many" => 429,
    # Onboarding needs more channels that everybody sees.
    "below_requirements" => :below_requirements
  }

  def start_link(config), do: GenServer.start_link(__MODULE__, config, name: __MODULE__)

  @doc "Whether the worker keeps names and pictures. One from before refuses the fields."
  def profiles?, do: :persistent_term.get({__MODULE__, :profiles}, false)

  @doc """
  Whether the worker keeps a picture. `:unknown` until a worker has said so, also
  while it restarts.
  """
  def community_icon?, do: :persistent_term.get({__MODULE__, :community_icon}, :unknown)

  @doc "Whether the worker keeps pins. `:unknown` until a worker has said so, also while it restarts."
  def pins?, do: :persistent_term.get({__MODULE__, :pins}, :unknown)

  @doc "Whether the worker keeps questions for new members. `:unknown` as for pins."
  def onboarding?, do: :persistent_term.get({__MODULE__, :onboarding}, :unknown)

  def polls?, do: :persistent_term.get({__MODULE__, :polls}, :unknown)

  @doc "Whether the worker keeps private threads in text channels. `:unknown` as for pins."
  def private_threads?, do: :persistent_term.get({__MODULE__, :private_threads}, :unknown)

  @doc "Whether the worker says what a member may do with threads. `:unknown` as for pins."
  def thread_rights?, do: :persistent_term.get({__MODULE__, :thread_rights}, :unknown)

  @doc "Whether the worker knows cameras and screens in calls. `:unknown` as for pins."
  def pictures?, do: :persistent_term.get({__MODULE__, :pictures}, :unknown)

  @doc "Whether the worker says in a page which thread started from a message. `:unknown` as for pins."
  def message_threads?, do: :persistent_term.get({__MODULE__, :message_threads}, :unknown)

  @doc "Whether the worker keeps emoji and role icons for Discord's API. `:unknown` as for pins."
  def expressions?, do: :persistent_term.get({__MODULE__, :expressions}, :unknown)

  @doc "Whether the worker keeps stickers. `:unknown` as for pins."
  def stickers?, do: :persistent_term.get({__MODULE__, :stickers}, :unknown)

  @doc "Whether messages can have stickers. `:unknown` as for pins."
  def message_stickers?, do: :persistent_term.get({__MODULE__, :message_stickers}, :unknown)

  @doc "Whether the worker keeps a banner. `:unknown` as for pins."
  def banner?, do: :persistent_term.get({__MODULE__, :banner}, :unknown)

  @doc "Whether the worker keeps cards for links. `:unknown` as for pins."
  def link_previews?, do: :persistent_term.get({__MODULE__, :link_previews}, :unknown)

  @doc """
  The ID of the community on Discord's routes if the worker lets bots in, false if it
  does not know them. `:unknown` as for pins.
  """
  def bots, do: :persistent_term.get({__MODULE__, :bots}, :unknown)

  @doc "Whether a post can say whom it notifies, in Discord's form. `:unknown` as for pins."
  def allowed_mentions?, do: :persistent_term.get({__MODULE__, :allowed_mentions}, :unknown)

  def message_mentions?, do: :persistent_term.get({__MODULE__, :message_mentions}, :unknown)
  def mention_counts?, do: :persistent_term.get({__MODULE__, :mention_counts}, :unknown)
  def message_window?, do: :persistent_term.get({__MODULE__, :message_window}, :unknown)

  @doc "Whether the worker tells the dimensions of pictures. `:unknown` as for pins."
  def attachment_dimensions?, do: :persistent_term.get({__MODULE__, :attachment_dimensions}, :unknown)

  @doc "Whether the worker says in Discord-shaped pages whom a message mentions. One from before refuses the field."
  def discord_mentions?, do: :persistent_term.get({__MODULE__, :discord_mentions}, :unknown)

  def with_voice_authority(effect, fun) do
    Process.put(:voice_authority, {:pending, effect})

    try do
      result = fun.()
      case Process.get(:voice_authority) do
        {pid, monitor} when is_pid(pid) -> GenServer.cast(pid, {:authority_done, monitor})
        _ -> :ok
      end
      result
    after
      Process.delete(:voice_authority)
      Process.delete(:voice_lease_process)
    end
  end

  @doc """
  A question of the gateway itself in the name of a member's sign-in. It does not
  wait behind that member's own requests, because others wait for its answer.
  """
  def check(%{op: op} = command), do: request(command, nil, {:host, {:host, op}})

  def lease_process, do: Process.get(:voice_lease_process)

  @doc """
  Send one command and give it five seconds, queue included. Only a worker that
  is late with its answer makes the caller wait longer. Without an
  answer from the worker's own rules there are three outcomes:

    * `{:error, :not_sent}`: the worker never received it.
    * `{:error, :not_committed}`: the worker gave up before the commit. Like
      `:not_sent`, this changed nothing.
    * `{:error, 503}`: the commit may have happened.

  Clients see all three as 503. `{:error, {:rate_limited, wait_ms, slowmode?}}`
  is a 429 whose wait is known. A member who already has many commands in the line
  gets it as well, and then the worker never received this one.

  `place` is where the command waits, as `WorkerLine.place/1` says for a member's
  own request.
  """
  def request(command, deadline \\ nil, place \\ nil) do
    forget_removal()
    max_request = request_limit(command)
    max_reply = reply_limit(command)

    with {:ok, bytes} <- Jason.encode(command),
         true <- byte_size(bytes) <= max_request,
         pid when is_pid(pid) <- Process.whereis(__MODULE__),
         # A stuck process must not collect messages. The exact limits are
         # enforced inside, where callers cannot race each other.
         {:message_queue_len, n} when n < @max_unread <- Process.info(pid, :message_queue_len) do
      now = System.monotonic_time(:millisecond)
      within = if deadline, do: min(deadline - now, @timeout), else: @timeout
      wait = if deadline, do: within, else: @call_timeout
      timing = timing(command, now + within)
      from = {:from, place || WorkerLine.place(command), names(command), timing}
      wire = if wait > 0, do: GenServer.call(pid, {from, bytes, max_reply}, wait), else: :not_sent
      reply = unwrap(wire, pid, timing)

      case reply do
        %{"ok" => true} = reply -> {:ok, Map.delete(reply, "ok")}
        %{"ok" => false, "error" => "rate_limited"} = reply -> {:error, rate_limit(reply)}
        %{"ok" => false, "error" => "unauthorized", "because" => why} -> removed(why)
        %{"ok" => false, "error" => "search_too_many_words"} = reply
        when map_size(reply) == 2 and :erlang.map_get("op", command) == "search" ->
          {:error, :search_too_many_words}

        %{"ok" => false, "error" => "blocked"} = reply
        when :erlang.map_get(:op, command) in ["post", "message_edit", "forum_post", "forum_reply", "poll_create", "discord_post"] ->
          {:error, blocked(reply)}

        %{"ok" => false, "error" => error} -> {:error, Map.get(@errors, error, 503)}
        :not_sent -> {:error, :not_sent}
        :polls_unsupported -> {:error, 404}
        {:full, wait} -> {:error, {:rate_limited, wait, false}}
        _ -> {:error, 503}
      end
    else
      false -> {:error, 413}
      _ -> {:error, :not_sent}
    end
  catch
    :exit, {:noproc, _} -> {:error, :not_sent}
    :exit, _ -> {:error, 503}
  end

  # The digests that stand for the member whom the worker names in its answer.
  defp names(%{op: "renew", session: session, next: next}), do: [session, next]
  defp names(%{op: op, session: session}) when op in ["auth", "join", "resume"], do: [session]
  defp names(_), do: []

  defp unwrap({:authority, monitor, result}, pid, _) do
    Process.put(:voice_authority, {pid, monitor})
    result
  end

  defp unwrap(reply, _, {:voice, deadline}), do: if(remaining(deadline) > 0, do: reply)
  defp unwrap(reply, _, _), do: reply

  defp timing(%{op: op}, deadline) when op in ["voice_admit", "voice_review", "stage_state"], do: {:voice, deadline}

  defp timing(%{op: op}, deadline) when op in ["poll_create", "poll_vote", "poll_end"], do: {:polls, deadline}
  defp timing(%{op: "message_page", with: extras}, deadline) when is_list(extras) do
    if "polls" in extras, do: {:polls, deadline}, else: deadline
  end

  defp timing(_, deadline) do
    case Process.get(:voice_authority) do
      {:pending, effect} ->
        Process.put(:voice_lease_process, Process.whereis(Intercord.Gateway.VoiceLeases))
        {:authority, deadline, effect}

      _ ->
        deadline
    end
  end

  @doc """
  Why a moderator ended the membership of the sign-in that this process asked
  about last: `"kicked"`, `"banned"` or nil. To everything else such an answer is
  an ordinary 401.
  """
  def removal, do: Process.get(:member_removal)

  @doc "Take over what another process heard from `removal/0` while it asked for this one."
  def put_removal(why), do: if(why, do: Process.put(:member_removal, why))

  @doc "A connection can carry the requests of several people, one after another."
  def forget_removal, do: Process.delete(:member_removal)

  defp removed(why) do
    if why in ["kicked", "banned"], do: Process.put(:member_removal, why)
    {:error, 401}
  end

  # A worker from before waits names only the error.
  defp rate_limit(%{"retryAfterMs" => wait, "slowmode" => slowmode})
       when is_integer(wait) and wait in 1..@max_wait and is_boolean(slowmode),
       do: {:rate_limited, wait, slowmode}

  defp rate_limit(_), do: 429

  defp blocked(reply) when map_size(reply) == 2, do: {:automod, %{}}

  defp blocked(%{"message" => message} = reply) when map_size(reply) == 3 do
    if AutoMod.valid_message?(message), do: {:automod, %{message: message}}, else: 503
  end

  defp blocked(_), do: 503

  # One command is with the worker at a time (`current`). The others wait here in
  # `line`. `members` says which member a bearer or sign-in stands for, so that all
  # devices of one share a turn. It only orders the line: the worker checks every
  # command itself. A bearer that this worker has not named yet waits with all
  # others of that kind.
  @impl true
  def init(config) do
    :persistent_term.erase({__MODULE__, :community_icon})
    :persistent_term.erase({__MODULE__, :onboarding})
    :persistent_term.erase({__MODULE__, :pins})
    :persistent_term.erase({__MODULE__, :polls})
    :persistent_term.erase({__MODULE__, :link_previews})
    :persistent_term.erase({__MODULE__, :private_threads})
    :persistent_term.erase({__MODULE__, :thread_rights})
    :persistent_term.erase({__MODULE__, :pictures})
    :persistent_term.erase({__MODULE__, :message_threads})
    :persistent_term.erase({__MODULE__, :message_mentions})
    :persistent_term.erase({__MODULE__, :mention_counts})
    :persistent_term.erase({__MODULE__, :attachment_dimensions})
    :persistent_term.erase({__MODULE__, :discord_mentions})
    :persistent_term.erase({__MODULE__, :message_window})
    :persistent_term.erase({__MODULE__, :expressions})
    :persistent_term.erase({__MODULE__, :stickers})
    :persistent_term.erase({__MODULE__, :message_stickers})
    :persistent_term.erase({__MODULE__, :banner})
    :persistent_term.erase({__MODULE__, :bots})
    :persistent_term.erase({__MODULE__, :allowed_mentions})
    Process.flag(:trap_exit, true)
    send(self(), :connect)

    {:ok,
     Map.merge(config, %{
       port: nil,
       current: nil,
       line: WorkerLine.new(),
       members: %{},
       swept: System.monotonic_time(:millisecond),
       deadlines: false,
       told: nil,
       voice_ready_at: System.monotonic_time(:millisecond) + @voice_quiet_ms
     })}
  end

  @impl true
  def handle_info(:connect, %{port: nil} = state) do
    case open(state.executable) do
      nil -> {:noreply, disconnect(state)}
      port -> {:noreply, start(%{state | port: port}, :connect, ~s({"op":"ping"}), @max_reply, @timeout)}
    end
  end

  def handle_info(
        {port, {:data, data}},
        %{port: port, current: %{max_reply: max_reply} = current} = state
      )
      when byte_size(data) <= max_reply do
    Process.cancel_timer(current.timer)

    case Jason.decode(data) do
      {:ok, %{"ok" => ok} = reply} when is_boolean(ok) ->
        state = learn(state, current.names, reply)
        reply = if not state.deadlines and reply["error"] == "unavailable",
          do: %{reply | "error" => "unknown"}, else: reply
        answered(current.from, watch_authority(current, reply), state)

      # As with any other end of the stream.
      _ -> {:noreply, disconnect(state)}
    end
  end

  # The port delivers whole frames, so this one is over and the next answer
  # belongs to the next command. Only this caller goes without one. What it
  # asked for may have been carried out.
  def handle_info({port, {:data, data}}, %{port: port, current: %{from: from} = current} = state)
      when is_port(port) and from != :connect do
    Process.cancel_timer(current.timer)
    Logger.error("Refused an answer of #{byte_size(data)} bytes. The limit is #{current.max_reply}.")
    answered(from, nil, state)
  end

  # The worker looked at the community and refused to serve it.
  def handle_info(
        {port, {:exit_status, code}},
        %{port: port, current: %{from: :connect}} = state
      )
      when is_port(port) and is_map_key(@mismatches, code) do
    if state.told != code, do: Logger.error(@mismatches[code])
    {:noreply, disconnect(%{state | told: code}, @mismatch_retry)}
  end

  # An exit, interrupted call or unsolicited frame discards the stream. A
  # delayed response can never become the result of another user's request.
  def handle_info({port, _}, %{port: port} = state) when is_port(port),
    do: {:noreply, disconnect(state)}

  def handle_info({:EXIT, port, _}, %{port: port} = state) when is_port(port),
    do: {:noreply, disconnect(state)}

  def handle_info({:expired, id}, %{current: %{id: id}} = state),
    do: {:noreply, disconnect(state)}

  def handle_info({:DOWN, _, :process, _, _}, state) do
    Intercord.Gateway.VoiceLeases.worker_down({state.origin, state.community})
    {:noreply, state}
  end

  def handle_info(_, state), do: {:noreply, state}

  @impl true
  def handle_cast({:authority_done, monitor}, state) do
    Process.demonitor(monitor, [:flush])
    {:noreply, state}
  end

  @impl true
  def handle_call({{:from, place, names, {:voice, deadline}}, bytes, max_reply}, from, state) do
    if state.deadlines and remaining(state.voice_ready_at) <= 0 do
      handle_call({{:from, place, names, deadline}, bytes, max_reply}, from, state)
    else
      {:reply, :not_sent, state}
    end
  end

  # Repeat the route's check in the process that owns the worker connection.
  # A request can reach it after the capability it observed has changed.
  def handle_call({{:from, place, names, {:polls, deadline}}, bytes, max_reply}, from, state) do
    case polls?() do
      true -> handle_call({{:from, place, names, deadline}, bytes, max_reply}, from, state)
      false -> {:reply, :polls_unsupported, state}
      :unknown -> {:reply, :not_sent, state}
    end
  end

  def handle_call({{:from, place, names, timing}, bytes, max_reply}, from, state) do
    if state.port == nil or remaining(deadline(timing)) <= 0 do
      {:reply, :not_sent, state}
    else
      {{lane, who}, state} = known(place, state)

      case WorkerLine.put(state.line, {lane, who}, {from, timing, names, bytes, max_reply}) do
        {:ok, line} -> {:noreply, next(%{state | line: line})}
        # Only a member's own commands say when there is a place again.
        {:full, wait} -> {:reply, if(match?({:member, _}, who), do: {:full, wait}, else: :not_sent), state}
      end
    end
  end

  defp known({lane, {:session, session}}, state) do
    case state.members do
      %{^session => {member, _}} -> {{lane, {:member, member}}, put_in(state.members[session], {member, now()})}
      _ -> {{:unknown, :unknown}, state}
    end
  end

  defp known(place, state), do: {place, state}

  defp learn(state, [_ | _] = names, %{"ok" => true, "active" => true, "member" => member} = reply)
       when is_binary(member) do
    now = now()
    members = for name <- names ++ List.wrap(reply["sign_in"]), into: state.members, do: {name, {member, now}}

    if now - state.swept < 60_000,
      do: %{state | members: members},
      else: %{state | swept: now, members: Map.filter(members, fn {_, {_, used}} -> now - used < @forget_ms end)}
  end

  defp learn(state, _, _), do: state

  defp deadline({:authority, deadline, _}), do: deadline
  defp deadline(deadline), do: deadline

  # A caller may disappear after the worker wrote. A refusal and a confirmed
  # text-only edit need no follow-up, even if their caller is already gone.
  defp watch_authority(%{authority: :channels}, %{"ok" => true, "voice" => [], "changed" => changed,
       "retry" => retry, "channel" => channel} = reply)
       when map_size(reply) == 5 and is_boolean(changed) and is_boolean(retry) and is_binary(channel) and not (changed and retry),
       do: reply
  defp watch_authority(_, %{"ok" => false, "error" => error} = reply)
       when is_map_key(@errors, error) or error == "rate_limited", do: reply

  defp watch_authority(%{authority: effect, from: {pid, _}}, reply) when not is_nil(effect),
    do: {:authority, Process.monitor(pid), reply}

  defp watch_authority(_, reply), do: reply

  defp answered(from, reply, %{current: %{began: began}} = state) do
    line = WorkerLine.spent(state.line, System.monotonic_time(:microsecond) - began)
    answered(from, reply, %{state | current: nil, line: line})
  end

  defp answered(:connect, reply, state) do
    case reply do
      %{"ok" => true, "origin" => origin, "communityId" => id, "direct" => direct} = ping
      when origin == state.origin and id == state.community and is_boolean(direct) and
             (not is_map_key(ping, "historyPagination") or
                :erlang.map_get("historyPagination", ping) == 1) ->
        :persistent_term.put({__MODULE__, :profiles}, ping["profiles"] == 1)
        :persistent_term.put({__MODULE__, :community_icon}, ping["communityIcon"] === 1)
        :persistent_term.put({__MODULE__, :onboarding}, ping["onboarding"] === 1)
        :persistent_term.put({__MODULE__, :pins}, ping["messagePins"] === 1 and ping["messageActions"] === 1)
        :persistent_term.put({__MODULE__, :polls}, ping["messagePolls"] === 1 and ping["messageActions"] === 1)
        :persistent_term.put({__MODULE__, :link_previews}, ping["linkPreviews"] === 1 and ping["messageActions"] === 1)
        :persistent_term.put({__MODULE__, :private_threads}, match?(%{"version" => 1, "private" => 1}, ping["textThreads"]))
        :persistent_term.put({__MODULE__, :thread_rights}, match?(%{"version" => 1, "rights" => 1}, ping["textThreads"]))
        :persistent_term.put({__MODULE__, :pictures}, ping["voicePictures"] === 1)
        :persistent_term.put({__MODULE__, :message_threads}, match?(%{"version" => 1, "messages" => 1}, ping["textThreads"]) and ping["messageActions"] === 1)
        :persistent_term.put({__MODULE__, :message_mentions}, ping["messageMentions"] === 1)
        :persistent_term.put({__MODULE__, :mention_counts}, ping["mentionCounts"] === 1)
        :persistent_term.put({__MODULE__, :attachment_dimensions}, ping["attachmentDimensions"] === 1)
        :persistent_term.put({__MODULE__, :discord_mentions}, ping["discordMentions"] === 1)
        :persistent_term.put({__MODULE__, :message_window}, ping["messageWindow"] === 1 and ping["messageActions"] === 1)
        :persistent_term.put({__MODULE__, :expressions}, ping["expressions"] === 1)
        :persistent_term.put({__MODULE__, :stickers}, ping["stickers"] === 1)
        :persistent_term.put({__MODULE__, :message_stickers}, ping["messageStickers"] === 1)
        :persistent_term.put({__MODULE__, :banner}, ping["communityBanner"] === 1)
        :persistent_term.put({__MODULE__, :bots}, bots(ping))
        :persistent_term.put({__MODULE__, :allowed_mentions}, ping["allowedMentions"] === 1)
        {:noreply, next(%{state | deadlines: ping["deadlines"] == 1, told: nil})}

      _ ->
        {:noreply, disconnect(state)}
    end
  end

  defp answered(from, reply, state) do
    GenServer.reply(from, reply)
    {:noreply, next(state)}
  end

  defp bots(%{"bots" => 1, "discordApi" => %{"version" => 1, "guildId" => guild}}),
    do: if(MemberProof.snowflake?(guild), do: guild, else: false)

  defp bots(_), do: false

  # Send the next command whose caller still waits.
  defp next(%{current: nil, port: port} = state) when port != nil do
    case WorkerLine.next(state.line) do
      nil ->
        state

      {{{pid, _} = from, timing, names, bytes, max_reply}, line} ->
        state = %{state | line: line}
        left = remaining(deadline(timing))

        if left > 0 and Process.alive?(pid) do
          effect = if match?({:authority, _, _}, timing), do: elem(timing, 2)
          start(state, from, timed(bytes, left, state), max_reply, left, names, effect)
        else
          GenServer.reply(from, :not_sent)
          next(state)
        end
    end
  end

  defp next(state), do: state

  defp start(state, from, bytes, max_reply, left, names \\ [], authority \\ nil) do
    if send_frame(state.port, bytes) do
      id = make_ref()
      timer = Process.send_after(self(), {:expired, id}, left + @grace)
      current = %{from: from, id: id, timer: timer, max_reply: max_reply, names: names, authority: authority}
      %{state | current: Map.put(current, :began, System.monotonic_time(:microsecond))}
    else
      if from != :connect, do: GenServer.reply(from, :not_sent)
      disconnect(state)
    end
  end

  defp timed(bytes, left, %{deadlines: true}),
    do: [~s({"within_ms":), Integer.to_string(left), ~s(,"command":), bytes, "}"]

  defp timed(bytes, _, _), do: bytes

  defp remaining(deadline), do: deadline - now()
  defp now, do: System.monotonic_time(:millisecond)

  defp open(path) do
    Port.open({:spawn_executable, String.to_charlist(path)}, [
      :binary,
      :use_stdio,
      :exit_status,
      {:packet, 4}
    ])
  rescue
    _ -> nil
  end

  # A closed port raises and a busy one returns false. Neither took the frame.
  defp send_frame(port, bytes) do
    Port.command(port, bytes, [:nosuspend])
  rescue
    ArgumentError -> false
  end

  defp request_limit(%{op: op}) when op in ["attachment_upload", "attachment_get"],
    do: @max_attachment_request

  defp request_limit(%{op: op}) when op in ["icon_set", "banner_set"], do: 2 * 1024 * 1024
  # The largest picture as base64, and the words.
  defp request_limit(%{op: "sticker_add"}), do: 768 * 1024

  # With all exempt IDs and four-byte words the compact JSON can exceed 256 KiB.
  defp request_limit(%{op: "automod_save"}), do: 512 * 1024
  defp request_limit(_), do: @max_request

  defp reply_limit(%{op: op}) when op in ["attachment_upload", "attachment_get"],
    do: @max_attachment_reply

  defp reply_limit(%{op: op}) when op in ["directory", "discord_guild"], do: @max_directory_reply
  defp reply_limit(%{op: "discord_messages"}), do: @max_discord_page
  defp reply_limit(%{op: op}) when op in ["icon_get", "banner_get"], do: 2 * 1024 * 1024
  defp reply_limit(_), do: @max_reply

  # The current command may have been carried out. The waiting ones were not.
  defp disconnect(state, retry \\ @retry) do
    :persistent_term.erase({__MODULE__, :community_icon})
    :persistent_term.erase({__MODULE__, :onboarding})
    :persistent_term.erase({__MODULE__, :pins})
    :persistent_term.erase({__MODULE__, :polls})
    :persistent_term.erase({__MODULE__, :link_previews})
    :persistent_term.erase({__MODULE__, :private_threads})
    :persistent_term.erase({__MODULE__, :thread_rights})
    :persistent_term.erase({__MODULE__, :pictures})
    :persistent_term.erase({__MODULE__, :message_threads})
    :persistent_term.erase({__MODULE__, :message_mentions})
    :persistent_term.erase({__MODULE__, :mention_counts})
    :persistent_term.erase({__MODULE__, :attachment_dimensions})
    :persistent_term.erase({__MODULE__, :discord_mentions})
    :persistent_term.erase({__MODULE__, :message_window})
    :persistent_term.erase({__MODULE__, :expressions})
    :persistent_term.erase({__MODULE__, :stickers})
    :persistent_term.erase({__MODULE__, :message_stickers})
    :persistent_term.erase({__MODULE__, :banner})
    :persistent_term.erase({__MODULE__, :bots})
    :persistent_term.erase({__MODULE__, :allowed_mentions})
    if state.port && Port.info(state.port), do: Port.close(state.port)

    state =
      if state.deadlines do
        Intercord.Gateway.VoiceLeases.worker_down({state.origin, state.community})
        %{state | voice_ready_at: System.monotonic_time(:millisecond) + @voice_quiet_ms}
      else
        state
      end

    if state.current do
      Process.cancel_timer(state.current.timer)
      if state.current.from != :connect, do: GenServer.reply(state.current.from, nil)
    end

    for command <- WorkerLine.commands(state.line), do: GenServer.reply(elem(command, 0), :not_sent)
    Process.send_after(self(), :connect, retry)
    # Keep `members`: a bearer stands for the same member in the next worker, and
    # without a name it would wait with those of strangers.
    %{state | port: nil, current: nil, line: WorkerLine.new(), deadlines: false}
  end
end
