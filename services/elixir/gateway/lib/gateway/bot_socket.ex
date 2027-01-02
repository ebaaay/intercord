defmodule Intercord.Gateway.BotSocket do
  @moduledoc """
  The gateway connection of a bot, in the form that Discord's libraries speak.

  A notice only wakes this process. It then reads on after the last message that it sent,
  with the bot's own token, and sends what the worker answers at that moment. So the
  rights are those of each delivery, a lost notice costs seconds and no message, and a
  message from another gateway arrives too. In turn it looks at one channel every two
  seconds, which also finds out within that time that the token has ended.

  The worker is asked from a process of its own, one question at a time and with a pause
  after each, so a busy channel costs the members of a community little.
  """

  @behaviour WebSock

  alias Intercord.Gateway.{BotAccess, BotSessions, LiveFeed}
  alias Intercord.Gateway.Member.BotView

  @heartbeat_ms 41_250
  # A library may wait five seconds between HELLO and IDENTIFY. `look` is the time between
  # two snapshots after a change, and `always` the one without any.
  @timing %{identify: 20_000, silent: 62_000, tick: 2_000, rest: 250, look: 30_000, always: 300_000, retry: 500, opening: 12_000}
  @max_payload 4_096
  # Discord's limit for what a connection sends.
  @max_frames 120
  @frames_ms 60_000
  @page 50
  # How far back to look for the first message of a channel that was empty.
  @max_pages 20

  @guilds 1
  @guild_messages 512
  @message_content 32_768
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
        # By their local names: what the bot was told, and after which message to read on.
        # That is an ID, `:empty` if there is none yet, or `:closed` if it may not read.
        channels: %{},
        places: %{},
        # What to ask the worker next, and the question that is open.
        dirty: [],
        check: false,
        # false, :later with a timer, or true
        look: false,
        looked_at: now(),
        asking: nil,
        # The timer of the pause, or nil.
        resting: nil,
        failures: 0,
        turn: 0,
        # The channels that are still to be read after RESUME.
        catching: nil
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
      {:ok, bot} -> open(%{state | bot: bot}, {:resume, id, seq})
      _ -> close(4004, state)
    end
  end

  defp resume(_, state), do: close(4002, state)

  defp open(state, how) do
    %{bot: bot, timing: timing} = state
    owner = self()
    until = now() + timing.opening
    {:ok, ask(Map.merge(state, %{stage: :opening, until: until}), {:auth, how}, fn -> persist(fn -> BotAccess.auth(bot) end, owner, until, timing) end)}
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
    state = if state.stage == :open, do: look_soon(state), else: state
    next(%{state | check: true})
  end

  def handle_info(:look, state), do: next(%{state | look: true})

  # The snapshot may be older than this message.
  def handle_info({:message, channel, "create"}, %{stage: :opening} = state),
    do: {:ok, %{state | dirty: [channel | state.dirty] |> Enum.uniq() |> Enum.take(@page)}}

  def handle_info({:message, channel, "create"}, state), do: state |> dirty(channel) |> next()

  def handle_info(:tick, state) do
    Process.send_after(self(), :tick, state.timing.tick)
    # A change made through another gateway is not announced here.
    state = if state.look == false and now() - state.looked_at > state.timing.always, do: %{state | look: true}, else: state

    case readable(state) do
      [] -> next(%{state | check: true})
      channels -> %{state | turn: state.turn + 1} |> dirty(Enum.at(channels, rem(state.turn, length(channels)))) |> next()
    end
  end

  # A newer connection of this bot has its place.
  def handle_info(:bot_replaced, state), do: close(4009, state)
  def handle_info(:no_identify, %{stage: :waiting} = state), do: close(4003, state)
  # A newer connection needs the place. Whoever got a session in the meantime keeps it.
  def handle_info(:crowded_out, %{session: nil} = state), do: close(1013, state)

  def handle_info(:silent?, state) do
    case state.beat_at + state.timing.silent - now() do
      left when left <= 0 -> close(4009, state)
      left ->
        Process.send_after(self(), :silent?, left)
        {:ok, state}
    end
  end

  def handle_info(:caught_up?, %{catching: catching} = state) when catching != nil, do: resumed([], state)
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
            owner = self()

            with {:ok, state} <- follow(%{state | member: member, session: id}),
                 do: {:ok, ask(state, :open, fn -> persist(fn -> BotView.snapshot(bot, member, place) end, owner, until, timing) end)}

          # As Discord does. The library waits and signs in again.
          {:error, :soon} -> invalid(state)
          {:error, :spent} -> close(4008, state)
        end

      {:resume, id, seq} ->
        case BotSessions.resume(id, member, fingerprint, seq) do
          {:ok, info, places} -> follow_on(%{state | member: member, session: id, seq: seq}, info, places)
          :error -> invalid(state)
        end
    end
  end

  defp answered(:open, {:ok, snapshot}, state) do
    channels = told(snapshot)
    places = Map.new(channels, fn {local, row} -> {local, row["last_message_id"] || :empty} end)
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

    state = opened(%{state | channels: channels, places: places, looked_at: now()}, snapshot["id"])
    state = %{state | dirty: Enum.filter(readable(state), &(&1 in state.dirty))}
    events = [{"READY", ready, :state}] ++ if(wants?(state, @guilds), do: [{"GUILD_CREATE", guild, :state}], else: [])
    with :ok <- keep(state), do: push(events, state), else: (_ -> close(4009, state))
  end

  # Not now. The library comes back, and a session that there is stays.
  defp answered(what, _, state) when what == :open or elem(what, 0) == :auth, do: close(4000, state)

  defp answered({:read, channel}, {:ok, messages, place}, state) do
    state = %{state | failures: 0}
    # Rights that changed meanwhile may have taken the channel away.
    moved = is_map_key(state.places, channel) and state.places[channel] != place
    state = if moved, do: put_in(state.places[channel], place), else: state
    state = if length(messages) >= @page, do: dirty(state, channel), else: state
    events = for message <- Enum.reverse(messages), do: {"MESSAGE_CREATE", event(message, state), {channel, message["id"]}}

    # After a break there is no event that says where this channel begins.
    kept = if moved and messages == [], do: keep(state, channel), else: :ok

    cond do
      kept != :ok -> close(4009, state)
      state.catching == nil -> push(events, state)
      true -> caught(events, channel, state)
    end
  end

  # It may no longer read there, or the channel is gone. What it still sees is asked next.
  defp answered({:read, channel}, {:error, code}, state) when code in [403, 404, 422] do
    state = if state.places[channel] == :closed, do: state, else: look_soon(put_in(state.places[channel], :closed))
    if state.catching == nil, do: {:ok, state}, else: caught([], channel, state)
  end

  # Nothing is lost by waiting: the place in the channel stays.
  defp answered({:read, channel}, _, state), do: {:ok, state |> dirty(channel) |> failed()}
  defp answered(:check, _, state), do: {:ok, state}

  defp answered(:look, {:ok, snapshot}, state) do
    channels = told(snapshot)
    old = state.channels
    gone = Map.drop(old, Map.keys(channels))
    added = Map.drop(channels, Map.keys(old))
    changed = for {local, row} <- channels, was = old[local], same(was) != same(row), into: %{}, do: {local, row}

    places =
      state.places |> Map.drop(Map.keys(gone)) |> Map.merge(Map.new(added, fn {local, row} -> {local, row["last_message_id"] || :empty} end))

    state = %{state | channels: channels, places: places, looked_at: now(), dirty: state.dirty -- Map.keys(gone)}
    state = if state.catching, do: %{state | catching: state.catching -- Map.keys(gone)}, else: state

    events =
      for {name, rows} <- [{"CHANNEL_DELETE", gone}, {"CHANNEL_CREATE", added}, {"CHANNEL_UPDATE", changed}],
          {_, row} <- Enum.sort_by(rows, fn {_, row} -> row["position"] end),
          wants?(state, @guilds),
          do: {name, BotView.discord(row), :state}

    with :ok <- keep(state), do: push(events, state), else: (_ -> close(4009, state))
  end

  # Others read snapshots too, one at a time.
  defp answered(:look, {:error, {:rate_limited, wait, _}}, state) do
    Process.send_after(self(), :look, wait)
    {:ok, %{state | look: :later}}
  end

  defp answered(:look, _, state) do
    Process.send_after(self(), :look, state.timing.look)
    {:ok, %{state | look: :later}}
  end

  ## Opening

  defp follow(state) do
    case LiveFeed.subscribe_catalog(state.origin, state.community, nil, state.member) do
      {:ok, _, feed} -> {:ok, %{state | feed: Process.monitor(feed)}}
      _ -> close(1013, state)
    end
  end

  defp follow_on(state, info, places) do
    state = %{state | intents: info.intents, channels: info.channels}
    # A channel whose place nobody wrote down was closed when the connection ended.
    places = Map.new(info.channels, fn {local, _} -> {local, places[local] || :closed} end)

    with {:ok, state} <- follow(%{state | places: places}) do
      state = opened(state, info.guild)
      Process.send_after(self(), :caught_up?, state.timing.opening)
      channels = readable(state)
      # Its channels may have changed meanwhile.
      state = look_soon(state)
      if channels == [], do: resumed([], state), else: next(%{state | catching: channels, dirty: channels})
    end
  end

  defp opened(state, guild) do
    Process.send_after(self(), :tick, state.timing.tick)
    Map.merge(state, %{stage: :open, guild: guild})
  end

  # RESUMED comes after what the bot has missed. A channel with more than one page goes on
  # after it.
  defp caught(events, channel, state) do
    case List.delete(state.catching, channel) do
      [] -> resumed(events, state)
      left -> push(events, %{state | catching: left})
    end
  end

  defp resumed(events, state), do: push(events ++ [{"RESUMED", %{_trace: []}, :note}], %{state | catching: nil})

  # Without a session, see `close/2`.
  defp invalid(state), do: {:stop, {:shutdown, :no_session}, 4009, [frame(9, false)], state}

  ## Asking the worker

  # One question at a time, and a pause after it. Each begins with the token, so a read is
  # a check as well, and many changes do not hold up the messages. A snapshot is due once
  # in a while only and goes first, or a busy channel would hold it up.
  defp next(%{stage: :open, asking: nil, resting: nil} = state) do
    %{bot: bot, member: member} = state
    place = Map.take(state, [:origin, :community])

    cond do
      state.look == true ->
        {:ok, ask(%{state | look: false}, :look, fn -> BotView.snapshot(bot, member, place) end)}

      state.dirty != [] ->
        [channel | dirty] = state.dirty
        {id, from} = {state.channels[channel]["id"], state.places[channel]}
        {:ok, ask(%{state | dirty: dirty, check: false}, {:read, channel}, fn -> read(bot, place, id, from) end)}

      state.check ->
        {:ok, ask(%{state | check: false}, :check, fn -> BotAccess.auth(bot) end)}

      true ->
        {:ok, state}
    end
  end

  defp next(state), do: {:ok, state}

  defp ask(state, what, question) do
    {_, monitor} = spawn_monitor(fn -> exit({:shutdown, {:answer, question.()}}) end)
    %{state | asking: {monitor, what}}
  end

  # The new messages, newest first, and the place after them.
  defp read(bot, place, channel, :closed) do
    with {:ok, messages} <- BotView.messages(bot, place, channel, 1, nil),
         do: {:ok, [], if(messages == [], do: :empty, else: hd(messages)["id"])}
  end

  defp read(bot, place, channel, :empty), do: first(bot, place, channel, nil, [], @max_pages)

  defp read(bot, place, channel, id) do
    with {:ok, messages} <- BotView.messages(bot, place, channel, @page, {:after, id}),
         do: {:ok, messages, if(messages == [], do: id, else: hd(messages)["id"])}
  end

  # Everything here is new. Begin with the oldest page.
  defp first(bot, place, channel, from, newer, pages) do
    case BotView.messages(bot, place, channel, @page, from) do
      {:ok, []} -> {:ok, newer, if(newer == [], do: :empty, else: hd(newer)["id"])}
      {:ok, messages} when length(messages) == @page and pages > 1 ->
        first(bot, place, channel, {:before, List.last(messages)["id"]}, messages, pages - 1)
      {:ok, messages} -> {:ok, messages, hd(messages)["id"]}
      error -> error
    end
  end

  # Ask again while nothing is decided and the connection is there. The library waits 15
  # seconds for READY.
  defp persist(question, owner, until, timing) do
    case question.() do
      {:error, reason} = error when reason != 401 ->
        wait = with {:rate_limited, wait, _} <- reason, do: wait, else: (_ -> timing.retry)
        if now() + wait < until do
          Process.sleep(wait)
          if Process.alive?(owner), do: persist(question, owner, until, timing), else: error
        else
          error
        end

      answer ->
        answer
    end
  end

  defp dirty(state, channel) do
    if is_map_key(state.places, channel) and channel in readable(state) and channel not in state.dirty,
      do: %{state | dirty: state.dirty ++ [channel]},
      else: state
  end

  defp readable(state) do
    if wants?(state, @guild_messages),
      do: for({local, %{"type" => type}} <- Enum.sort(state.channels), type in [0, 5], do: local),
      else: []
  end

  # Snapshots cost the worker much, and the members wait for theirs in the same line.
  defp look_soon(%{look: false} = state) do
    Process.send_after(self(), :look, max(state.looked_at + state.timing.look - now(), 0))
    %{state | look: :later}
  end

  defp look_soon(state), do: state

  defp rest(state, time) do
    pause = make_ref()
    Process.send_after(self(), {:rested, pause}, time)
    %{state | resting: pause}
  end

  # A worker in trouble is asked less often.
  defp failed(state) do
    failures = min(state.failures + 1, 8)
    rest(%{state | failures: failures}, state.timing.rest * failures * 2)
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

  defp event(message, state) do
    message = message |> BotView.discord() |> Map.put("guild_id", state.guild)
    mine = message["author"]["id"] == state.bot.id or Enum.any?(message["mentions"], &(&1["id"] == state.bot.id))

    if mine or wants?(state, @message_content),
      do: message,
      else: Map.merge(message, %{"content" => "", "attachments" => [], "embeds" => []})
  end

  defp told(snapshot), do: Map.new(snapshot["channels"], &{&1["intercord_id"], &1})
  # New messages change no channel.
  defp same(row), do: Map.delete(row, "last_message_id")
  defp wants?(state, intent), do: Bitwise.band(state.intents, intent) != 0

  defp keep(state), do: BotSessions.keep(state.session, info(state), state.places |> Map.reject(fn {_, place} -> place == :closed end))
  defp keep(state, channel), do: BotSessions.keep(state.session, info(state), Map.take(state.places, [channel]))
  defp info(state), do: Map.take(state, [:intents, :channels, :guild])

  @doc "Where a bot connects, for the library to add its version."
  def url("https://" <> host), do: "wss://" <> host <> "/api/v10/gateway/live"

  # Otherwise the web server waits up to 90 seconds for the other side to close as well.
  # Strangers who never do that would pile up outside of their places.
  defp close(code, %{session: nil} = state), do: {:stop, {:shutdown, :no_session}, code, state}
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
