defmodule Intercord.Gateway.BotSocket do
  @moduledoc """
  The gateway connection of a bot, in the form that Discord's libraries speak.

  Every two seconds it asks whether the token still works, and at once after a change in
  the community.

  The worker is asked from a process of its own, one question at a time and with a pause
  after each.
  """

  @behaviour WebSock

  alias Intercord.Gateway.{BotAccess, BotSessions, LiveFeed}
  alias Intercord.Gateway.Member.BotView

  @heartbeat_ms 41_250
  # A library may wait five seconds between HELLO and IDENTIFY.
  @timing %{identify: 20_000, silent: 62_000, tick: 2_000, rest: 250, retry: 500, opening: 12_000}
  @max_payload 4_096
  # Discord's limit for what a connection sends.
  @max_frames 120
  @frames_ms 60_000

  @guilds 1
  # Members, presences: lists that a bot cannot have here.
  @disallowed 2 + 256
  @max_intents 33_554_431

  @doc "The options of the upgrade. `max_frame_size` counts the 8 bytes of a frame's header."
  def options, do: [timeout: 90_000, max_frame_size: @max_payload + 8, max_fragmented_message_size: @max_payload, compress: false]

  @impl true
  def init(%{origin: _, community: _, version: version} = place) do
    timing = Map.merge(@timing, Application.get_env(:gateway, :bot_timing, %{}))

    state =
      Map.merge(place, %{
        timing: timing,
        # :waiting for IDENTIFY or RESUME, :opening until the worker has answered, then :open
        stage: :waiting,
        frames: {now(), 0},
        beat_at: now(),
        bot: nil,
        member: nil,
        feed: nil,
        intents: 0,
        session: nil,
        seq: 0,
        # What to ask the worker next, and the question that is open.
        check: false,
        asking: nil,
        # The timer of the pause, or nil.
        resting: nil
      })

    cond do
      version != 10 -> close(4012, state)
      BotSessions.arrive() != :ok -> close(1013, state)
      true ->
        Process.send_after(self(), :no_identify, timing.identify)
        Process.send_after(self(), :silent?, timing.silent)
        {:push, [frame(10, %{heartbeat_interval: @heartbeat_ms})], state}
    end
  end

  ## From the bot

  @impl true
  def handle_in({data, opcode: :text}, state) do
    with {:ok, state} <- count(state) do
      case Jason.decode(data) do
        {:ok, %{"op" => op} = payload} when is_integer(op) -> receive_op(op, payload["d"], state)
        _ -> close(4002, state)
      end
    end
  end

  def handle_in(_, state), do: close(4002, state)

  @impl true
  def handle_control(_, state), do: with({:ok, state} <- count(state), do: {:ok, state})

  defp receive_op(1, last, state) when is_nil(last) or is_integer(last),
    do: {:push, [frame(11, nil)], %{state | beat_at: now()}}

  defp receive_op(1, _, state), do: close(4002, state)
  defp receive_op(2, identify, %{stage: :waiting} = state), do: identify(identify, state)
  defp receive_op(6, resume, %{stage: :waiting} = state), do: resume(resume, state)
  defp receive_op(op, _, state) when op in [2, 6], do: close(4005, state)
  # A status, a voice channel, members and sounds: Intercord has none of them for a bot.
  defp receive_op(op, _, %{stage: stage} = state) when op in [3, 4, 8, 31],
    do: if(stage == :waiting, do: close(4003, state), else: {:ok, state})

  defp receive_op(_, _, state), do: close(4001, state)

  defp identify(%{"token" => token} = identify, state) do
    intents = identify["intents"]

    with {:token, {:ok, bot}} <- {:token, BotAccess.parse(token)},
         {:shard, true} <- {:shard, identify["shard"] in [nil, [0, 1]]},
         {:intents, true} <- {:intents, is_integer(intents) and intents in 0..@max_intents},
         {:allowed, true} <- {:allowed, Bitwise.band(intents, @disallowed) == 0} do
      open(%{state | bot: bot, intents: intents}, :identify)
    else
      {:token, _} -> close(4004, state)
      {:shard, _} -> close(4010, state)
      {:intents, _} -> close(4013, state)
      {:allowed, _} -> close(4014, state)
    end
  end

  defp identify(_, state), do: close(4002, state)

  defp resume(%{"token" => token, "session_id" => id, "seq" => seq}, state) when is_binary(id) and is_integer(seq) do
    case BotAccess.parse(token) do
      # No session can be resumed yet, so the library signs in anew.
      {:ok, _} -> invalid(state)
      _ -> close(4004, state)
    end
  end

  defp resume(_, state), do: close(4002, state)

  defp open(state, how) do
    %{bot: bot, timing: timing} = state
    until = now() + timing.opening
    {:ok, ask(Map.merge(state, %{stage: :opening, until: until}), {:auth, how}, fn -> persist(fn -> BotAccess.auth(bot) end, until, timing) end)}
  end

  ## The answers of the worker

  @impl true
  def handle_info({:DOWN, monitor, _, _, reason}, %{asking: {monitor, what}} = state) do
    answer = with {:shutdown, {:answer, answer}} <- reason, do: answer
    answered(what, answer, rest(%{state | asking: nil}, state.timing.rest))
  end

  def handle_info({:DOWN, feed, _, _, _}, %{feed: feed} = state), do: {:stop, {:shutdown, :restart}, state}

  def handle_info({:rested, pause}, %{resting: pause} = state), do: next(%{state | resting: nil})

  # Who may see what has changed. The bot itself may be gone.
  def handle_info({:live, _}, state) do
    next(%{state | check: true})
  end

  def handle_info(:tick, state) do
    Process.send_after(self(), :tick, state.timing.tick)
    next(%{state | check: true})
  end

  # A newer connection of this bot has its place.
  def handle_info(:bot_replaced, state), do: close(4009, state)
  def handle_info(:no_identify, %{stage: :waiting} = state), do: close(4003, state)

  def handle_info(:silent?, state) do
    case state.beat_at + state.timing.silent - now() do
      left when left <= 0 -> close(4009, state)
      left ->
        Process.send_after(self(), :silent?, left)
        {:ok, state}
    end
  end

  def handle_info(_, state), do: {:ok, state}

  # Every question can find out that the token has ended.
  defp answered(_, {:error, 401}, state) do
    if state.session, do: BotSessions.finish(state.session)
    close(4004, state)
  end

  defp answered({:auth, how}, {:ok, member}, state) do
    %{bot: bot, timing: timing} = state
    fingerprint = LiveFeed.fingerprint(bot.session)

    case how do
      :identify ->
        case BotSessions.start(member, fingerprint) do
          {:ok, id} ->
            until = state.until
            place = Map.take(state, [:origin, :community])

            with {:ok, state} <- follow(%{state | member: member, session: id}),
                 do: {:ok, ask(state, :open, fn -> persist(fn -> BotView.snapshot(bot, member, place) end, until, timing) end)}

          # As Discord does. The library waits and signs in again.
          {:error, :soon} -> invalid(state)
          {:error, :spent} -> close(4008, state)
        end

    end
  end

  defp answered(:open, {:ok, snapshot}, state) do
    me = BotAccess.user(state.bot) || %{}
    url = url(state.origin)

    ready = %{
      v: 10,
      user: Map.merge(me, %{"verified" => true, "mfa_enabled" => false, "flags" => 0}),
      guilds: [%{id: snapshot["id"], unavailable: true}],
      session_id: state.session,
      resume_gateway_url: url,
      shard: [0, 1],
      application: %{id: state.bot.id, flags: 0}
    }

    guild =
      snapshot
      |> BotView.guild()
      |> Map.merge(%{
        "unavailable" => false, "large" => false, "member_count" => length(snapshot["members"]), "threads" => [],
        "voice_states" => [], "presences" => [], "stage_instances" => [], "guild_scheduled_events" => [], "soundboard_sounds" => []
      })

    state = opened(state, snapshot["id"])
    events = [{"READY", ready, :state}] ++ if(wants?(state, @guilds), do: [{"GUILD_CREATE", guild, :state}], else: [])
    with :ok <- keep(state), do: push(events, state), else: (_ -> close(4009, state))
  end

  # Not now. The library comes back, and a session that there is stays.
  defp answered(what, _, state) when what == :open or elem(what, 0) == :auth, do: close(4000, state)

  defp answered(:check, _, state), do: {:ok, state}

  ## Opening

  defp follow(state) do
    case LiveFeed.subscribe_catalog(state.origin, state.community, nil, state.member) do
      {:ok, _, feed} -> {:ok, %{state | feed: Process.monitor(feed)}}
      _ -> close(1013, state)
    end
  end

  defp opened(state, guild) do
    Process.send_after(self(), :tick, state.timing.tick)
    Map.merge(state, %{stage: :open, guild: guild})
  end

  defp invalid(state), do: {:stop, :normal, 4009, [frame(9, false)], state}

  ## Asking the worker

  # One question at a time, and a pause after it. The end of the token is the most urgent.
  defp next(%{stage: :open, asking: nil, resting: nil} = state) do
    bot = state.bot
    if state.check, do: {:ok, ask(%{state | check: false}, :check, fn -> BotAccess.auth(bot) end)}, else: {:ok, state}
  end

  defp next(state), do: {:ok, state}

  defp ask(state, what, question) do
    {_, monitor} = spawn_monitor(fn -> exit({:shutdown, {:answer, question.()}}) end)
    %{state | asking: {monitor, what}}
  end

  # Ask again while nothing is decided. The library waits 15 seconds for READY.
  defp persist(question, until, timing) do
    case question.() do
      {:error, reason} = error when reason != 401 ->
        wait = with {:rate_limited, wait, _} <- reason, do: wait, else: (_ -> timing.retry)
        if now() + wait < until do
          Process.sleep(wait)
          persist(question, until, timing)
        else
          error
        end

      answer ->
        answer
    end
  end

  defp rest(state, time) do
    pause = make_ref()
    Process.send_after(self(), {:rested, pause}, time)
    %{state | resting: pause}
  end

  ## To the bot

  defp push([], state), do: {:ok, state}

  defp push(events, state) do
    numbered = for {event, number} <- Enum.with_index(events, state.seq + 1), do: {number, event}

    records =
      for {number, {_, _, what}} <- numbered do
        case what do
          {channel, message} -> {number, channel, message}
          what -> {number, what}
        end
      end

    case BotSessions.record(state.session, records) do
      :ok ->
        frames = for {number, {name, data, _}} <- numbered, do: {:text, Jason.encode!(%{op: 0, t: name, s: number, d: data})}
        {:push, frames, %{state | seq: state.seq + length(events)}}

      # A newer connection has taken over.
      :lost ->
        close(4009, state)
    end
  end

  defp frame(op, data), do: {:text, Jason.encode!(%{op: op, d: data, s: nil, t: nil})}

  defp wants?(state, intent), do: Bitwise.band(state.intents, intent) != 0

  defp keep(state), do: BotSessions.keep(state.session, Map.take(state, [:intents, :guild]))

  @doc "Where a bot connects, for the library to add its version."
  def url("https://" <> host), do: "wss://" <> host <> "/api/v10/gateway/live"

  defp close(code, state), do: {:stop, :normal, code, state}

  defp count(%{frames: {began, number}} = state) do
    {began, number} = if now() - began >= @frames_ms, do: {now(), 0}, else: {began, number}

    if number < @max_frames,
      do: {:ok, %{state | frames: {began, number + 1}}},
      # Without waiting for the client's own close.
      else: {:stop, {:shutdown, :too_many_frames}, 4008, state}
  end

  defp now, do: System.monotonic_time(:millisecond)
end
