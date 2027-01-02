defmodule Intercord.Gateway.VoiceLeases do
  @moduledoc """
  Short-lived gateway leases for an authenticated voice seat.

  The lease is bound to the community scope, the presented member session and
  the exact membership generation the worker authorized. It is an admission
  handle only. It is not an SFU grant and carries no media endpoint or
  authorization decision for a client to override.

  Admission takes two steps. `reserve/3` runs before the worker is asked, and
  `admit/3` records the lease afterwards. A revocation in between removes the
  reservation, so an answer from before a kick cannot become a lease after it.
  `release/1` returns the place when the worker does not admit.

  A member has one voice seat in a scope. A new one replaces it in the same step that
  records the lease, so a refused admission leaves the earlier seat as it is.

  A camera and a screen have seats of their own, one for each `source` and direction
  (`send` or `watch`). They depend on the voice seat of the same sign-in in the same
  channel, and watching depends on the one who sends. Whatever ends the seat that
  another one depends on ends both in the same step. A viewer is told whether the picture
  was stopped (`:leave`) or only lost its connection (`:lost`), and may then come back.

  A sign-in replaces its bearer every few minutes. `follow/3` records that two
  digests belong together, so that a lease and a revocation still find each
  other. A lease keeps the digest that the sign-in had first in this process.
  Once the worker has forgotten a replaced digest, it means nothing here either,
  also when it is that first one.

  Every function returns `{:error, :unavailable}` when this process does not
  answer in time. The exit itself is not passed on, because it would carry the
  lease token and session digest into a log. A revocation that times out stays
  queued, but the caller must not report it as done.

  Each lease has a random seat ID that is safe to show an SFU. `subscribe/2`
  lets the connection to an SFU learn which seat IDs have ended:

      {:voice_cancel, %{scope: scope, target: :seats | :community, reason: reason,
                        seats: [%{seat_id: id, expires_at: ms}]}}

  In a stage nobody gets a seat that speaks without a permission. `VoiceFloor` has the
  rules about it, and its data is here beside the seats. Each subscriber also gets
  `{:voice_floor, channel, %{hands: [member], invited: [member]}}` after a change.

  After a change of rights `review/3` marks the seats that it may concern. The worker
  is asked about them in a process of its own. A seat without an answer ends here when
  its time is over, whatever became of that process or of whoever made the change.

  `:seats` ends the listed seats. `:community` ends every seat in the scope,
  including any the subscriber holds that are not listed. The event is in the
  subscriber's mailbox before the revoking call returns. No grant for a listed
  seat outlives `expires_at`, so refusing its ID until then is enough.
  """

  use GenServer

  alias Intercord.Gateway.{VoiceFloor, VoiceReview}

  @ttl_ms 60_000
  # Longer than a worker request can take. A later answer is refused.
  @reservation_ms 10_000
  @max_leases 256
  # Counted apart, so that pictures take no place from voice.
  @max_pictures 256
  # Every listener has a slot for each publisher. The SFU has the same numbers.
  @max_room 64
  @max_publishers 16
  @max_reservations 256
  @max_session_reservations 4
  # A digest is replaced or ends within 15 minutes.
  @follow_ms 16 * 60_000
  # The worker remembers a replaced one for 15 minutes. Never outlast it.
  @replaced_ms 15 * 60_000 - 10_000
  @token_bytes 32
  @seat_bytes 16
  # Five seconds after a change of rights no seat may be unchecked. This is less, so
  # that the SFU hears of it in time.
  @review_ms 4_750
  # The worker takes so many seats in one question.
  @review_batch 64
  # Longer than a client tries to bring a lost picture back.
  @lost_ms 45_000
  # Before the process that asks is started again after a failure.
  @reviewer_pause 100

  def start_link(_opts) do
    GenServer.start_link(
      __MODULE__,
      %{leases: %{}, reservations: %{}, subscribers: %{}, transfers: %{}, first: %{}, reviewers: %{}, turn: 0, gone: %{}, lost: %{}, floor: VoiceFloor.new()},
      name: __MODULE__
    )
  end

  @doc """
  Call before asking the worker to authorize a seat. Returns `{:error, :busy}`
  when the session, or all sessions together, already wait for too many.
  """
  def reserve(scope, session, now \\ System.system_time(:millisecond)) do
    call({:reserve, scope, session, now})
  end

  @doc """
  Record the seat a worker authorized. `seat` holds `member`, `generation`,
  `channel`, `seat` and `session_expires`, the end of the member session.

  An earlier seat of the same sign-in ends as `:replaced`. One of another sign-in
  does so only with `takeover: true`, otherwise the answer is `{:error, :replaced}`.
  The earlier seat does not count when the room is `:full` or the scope `:busy`.

  For a picture, `seat` is `send` or `watch` and `source` is `camera` or `screen`. A
  second sender of a source in a room is `:full`. The answer is `{:error, :no_call}`
  without a voice seat. When nobody sends that source, it is `{:error, :lost}` if the last
  picture was lost a moment ago, and otherwise `{:error, :no_picture}`.

  In a stage `seat` has `stage: true`, and one that speaks also the `right` that the
  worker has checked. Without a free permission for it the answer is `{:error, :denied}`.
  """
  def admit(reservation, seat, now \\ System.system_time(:millisecond)) do
    call({:admit, reservation, seat, now})
  end

  @doc "Give up a reservation the worker did not admit."
  def release(reservation), do: call({:release, reservation})

  @doc """
  One step on a stage, see `VoiceFloor.step/6`. `who` has the `member` and `generation` of
  the worker's answer, and `reservation` is from before the question. So a change of rights
  in between makes the answer worthless, and this returns `{:error, :revoked}`. Otherwise
  `{:ok, ended?}`, where `ended?` says that a seat that spoke has ended.
  """
  def floor(reservation, channel, who, step), do: call({:floor, reservation, channel, who, step})

  @doc "Who has invited this sign-in to speak, or nil."
  def invited_by(scope, channel, session, who), do: call({:invited_by, scope, channel, session, who})

  @doc "By which right this sign-in may speak in a stage now, or nil. See `VoiceFloor.right/6`."
  def speaks_by(scope, channel, session, member), do: call({:speaks_by, scope, channel, session, member})

  def lookup(scope, token, session, now \\ System.system_time(:millisecond)) do
    call({:lookup, scope, token, session, now})
  end

  def renew(scope, token, session, session_expires, now \\ System.system_time(:millisecond), stamp \\ nil) do
    call({:renew, scope, token, session, session_expires, now, stamp})
  end

  @doc """
  The live lease of a token, for the process that keeps the calls. It has no bearer,
  and the first one of a long call means nothing here any more.
  """
  def held(scope, token, now \\ System.system_time(:millisecond)), do: call({:held, scope, token, now})

  @doc """
  Renew the lease of a token, for the client process that has the seat. It asks the
  worker with the ID of its sign-in and keeps no bearer, which changes during a long
  call. `stamp` is the one that the lease had before the worker was asked. After a
  review in between the answer is `{:error, :changed}`: ask the worker again.
  """
  def extend(scope, token, session_expires, started_at, stamp),
    do: call({:extend, scope, token, session_expires, started_at, stamp})

  @doc """
  End the lease of a token, for the same process. `reason` is for the pictures that end
  with a voice seat, because the client of the seat itself is told by that process.
  """
  def give_up(scope, token, reason \\ :leave), do: call({:give_up, scope, token, reason})

  def revoke(scope, token, session, reason \\ :leave) when reason in [:leave, :denied] do
    call({:revoke, scope, token, session, reason})
  end

  @doc "The worker has replaced this session's digest. Repeating the call is safe."
  def follow(scope, session, next, now \\ System.system_time(:millisecond)) do
    call({:follow, scope, session, next, now})
  end

  def revoke_session(scope, session, now \\ System.system_time(:millisecond)) do
    call({:revoke_session, scope, session, now})
  end

  @doc """
  The worker does not know this digest. If it is the newest one here, the sign-in
  is over. A replaced one can be long out of use, and ends nothing.
  """
  def revoke_unknown(scope, session, now \\ System.system_time(:millisecond)) do
    call({:revoke_unknown, scope, session, now})
  end

  @doc """
  A change of rights was saved. `VoiceReview.change/2` describes `change`. Returns
  `{:ok, gone?}`, where `gone?` says that the named member had a seat within the last
  minute, which the SFU may still have.
  """
  def review(scope, change, timeout \\ 5_000), do: call({:review, scope, change}, __MODULE__, timeout)

  @doc """
  The next seats to ask the worker about, as `{token, seat}`, and the time by which the
  first of them ends. Only for the process that asks. It names the lease process that
  started it, so that none from before a restart can answer for a newer question.
  """
  def unchecked(server, scope), do: call({:unchecked, scope}, server)

  @doc "The worker's answer for seats of `unchecked/2`."
  def finish_review(scope, refused, allowed, server \\ __MODULE__),
    do: call({:finish_review, scope, refused, allowed}, server)

  def worker_down(scope), do: GenServer.cast(__MODULE__, {:worker_down, scope})
  def cancel_authority(scope), do: call({:cancel_authority, scope})

  @doc """
  Send the calling process every later cancellation in `scope`.

  The snapshot lists the seats that are live at `at`. A grant issued at or
  before `at` for any other seat has ended. This process reads `at` together
  with the seats, so no seat can come and go unseen in between. Monitor the
  returned process: if it stops, every seat has ended and the subscriber must
  subscribe again. A process that is subscribed already gets a new snapshot only.
  """
  def subscribe(scope), do: call({:subscribe, scope})

  defp call(message, server \\ __MODULE__, timeout \\ 5_000) do
    GenServer.call(server, message, timeout)
  catch
    :exit, _ -> {:error, :unavailable}
  end

  @impl true
  def init(state), do: {:ok, state}

  @impl true
  def handle_call({:review, scope, %{process: process}}, _from, state) when process != self() do
    # The replacement may have admitted a seat before the write committed.
    {:reply, {:ok, true}, end_scope(state, scope)}
  end

  def handle_call({:review, scope, %{transfer: transfer} = change}, _from, state) do
    case transfer do
      {revision, true} when revision <= :erlang.map_get(scope, state.transfers) ->
        {:reply, :repeat, state}

      _ ->
        state = drop_reservations(state, &(&1.scope == scope))
        state = end_member(state, scope, change.member)
        # From here on every seat is checked or ends, so a repetition has nothing to do.
        state = if transfer, do: put_in(state.transfers[scope], elem(transfer, 0)), else: state
        {:reply, {:ok, gone?(state, scope, change.member)}, mark(state, scope, change.channels, change.at + @review_ms)}
    end
  end

  # The oldest question first, so that one without an answer does not hold up the others.
  def handle_call({:unchecked, scope}, _from, state) do
    batch =
      for({token, %{scope: ^scope, check: %{} = check} = lease} <- state.leases, do: {{check.turn, due(check)}, token, lease})
      |> Enum.sort()
      |> Enum.take(@review_batch)

    turn = state.turn + 1
    ask = fn {_, token, %{check: check}}, leases -> put_in(leases[token].check, %{asked: due(check), since: nil, turn: turn}) end
    seats = for {_, token, lease} <- batch, do: {token, lease |> Map.take([:member, :generation, :channel]) |> Map.put(:seat, lease[:right] || lease.seat)}
    due = batch |> Enum.map(fn {{_, due}, _, _} -> due end) |> Enum.min(fn -> nil end)
    {:reply, {:ok, seats, due}, %{state | leases: Enum.reduce(batch, state.leases, ask), turn: turn}}
  end

  def handle_call({:finish_review, scope, refused, allowed}, _from, state) do
    # An answer says nothing about a change that was saved after the question.
    keep = fn token, leases ->
      case leases do
        %{^token => %{check: %{since: nil}}} -> put_in(leases[token].check, nil)
        %{^token => %{check: %{}}} -> put_in(leases[token].check.asked, nil)
        _ -> leases
      end
    end

    state = %{state | leases: Enum.reduce(allowed, state.leases, keep)}
    {:reply, :ok, end_leases(state, scope, :authority, fn {token, _} -> token in refused end)}
  end

  def handle_call({:cancel_authority, scope}, _from, state), do: {:reply, :ok, end_scope(state, scope)}

  def handle_call({:reserve, scope, session, now}, _from, state)
      when is_tuple(scope) and is_binary(session) and is_integer(now) do
    session = first(state, scope, session, now)
    # The cap keeps this scan short whatever callers do.
    state = drop_reservations(state, &(&1.expires_at <= now))
    held = Enum.count(state.reservations, fn {_, entry} -> entry.session == session end)

    if held >= @max_session_reservations or map_size(state.reservations) >= @max_reservations do
      {:reply, {:error, :busy}, state}
    else
      reservation = make_ref()
      entry = %{scope: scope, session: session, started_at: now, expires_at: now + @reservation_ms}
      {:reply, {:ok, reservation}, put_in(state.reservations[reservation], entry)}
    end
  end

  def handle_call({:floor, reservation, channel, who, step}, _from, state) do
    now = System.system_time(:millisecond)
    {entry, state} = pop_in(state, [:reservations, reservation])

    if is_nil(entry) or entry.expires_at <= now do
      {:reply, {:error, :revoked}, state}
    else
      room = {entry.scope, channel}

      case VoiceFloor.step(state.floor, state.leases, room, Map.put(who, :session, entry.session), step, now) do
        {:ok, floor, ended} ->
          Process.send_after(self(), {:floor, entry.scope}, VoiceFloor.max_wait() + 10)
          # The permission is gone before the seat ends.
          state = change_floor(state, floor)
          {:reply, {:ok, ended != []}, Enum.reduce(ended, state, &end_lease(&2, &1, :authority))}

        {:error, _} = error ->
          {:reply, error, state}
      end
    end
  end

  def handle_call({:invited_by, scope, channel, session, who}, _from, state) do
    now = System.system_time(:millisecond)
    who = Map.put(who, :session, first(state, scope, session, now))
    {:reply, VoiceFloor.invited_by(state.floor, state.leases, {scope, channel}, who, now), state}
  end

  def handle_call({:speaks_by, scope, channel, session, member}, _from, state) do
    now = System.system_time(:millisecond)
    {:reply, VoiceFloor.right(state.floor, state.leases, {scope, channel}, member, first(state, scope, session, now), now), state}
  end

  def handle_call({:release, reservation}, _from, state) do
    {_, state} = pop_in(state, [:reservations, reservation])
    {:reply, :ok, state}
  end

  def handle_call(
        {:admit, reservation,
         %{
           member: member,
           generation: generation,
           channel: channel,
           seat: seat,
           session_expires: session_expires
         } = request, now},
        _from,
        state
      )
      when is_binary(member) and is_integer(generation) and is_binary(channel) and
             (seat in ["listen", "publish"] or (seat in ["send", "watch"] and :erlang.map_get(:source, request) in ["camera", "screen"])) and
             is_integer(session_expires) and is_integer(now) do
    {entry, state} = pop_in(state, [:reservations, reservation])
    others = if entry, do: Map.filter(state.leases, fn {_, lease} -> lease.scope == entry.scope end), else: %{}
    {earlier, others} = Map.split_with(others, fn {_, lease} -> lease.member == member and place(lease) == place(request) end)

    cond do
      is_nil(entry) or entry.expires_at <= now or session_expires <= now ->
        {:reply, {:error, :revoked}, state}

      request[:takeover] != true and Enum.any?(earlier, fn {_, lease} -> lease.session != entry.session end) ->
        {:reply, {:error, :replaced}, state}

      seat == "publish" and is_map_key(request, :stage) and
          not VoiceFloor.free?(state.floor, state.leases, {entry.scope, channel}, %{member: member, generation: generation, session: entry.session}, request[:right], now) ->
        {:reply, {:error, :denied}, state}

      picture?(request) and not in_call?(others, %{member: member, generation: generation, channel: channel, session: entry.session}) ->
        {:reply, {:error, :no_call}, state}

      seat == "watch" and not sent?(others, channel, request.source) ->
        {:reply, {:error, if(lost?(state, {entry.scope, channel, request.source}), do: :lost, else: :no_picture)}, state}

      Enum.count(others, fn {_, lease} -> picture?(lease) == picture?(request) end) >=
          if(picture?(request), do: @max_pictures, else: @max_leases) ->
        {:reply, {:error, :busy}, state}

      if(seat == "send", do: sent?(others, channel, request.source), else: seat != "watch" and full?(others, channel, seat)) ->
        {:reply, {:error, :full}, state}

      true ->
      token = random(@token_bytes)

      # Before the earlier seat ends, which would end a permission that still waits.
      state =
        if seat == "publish" and is_map_key(request, :stage),
          do: %{state | floor: VoiceFloor.take(state.floor, {entry.scope, channel}, member, token)},
          else: state

      state = Enum.reduce(Map.keys(earlier), state, &end_lease(&2, &1, :replaced))

      lease = %{
        scope: entry.scope,
        session: entry.session,
        member: member,
        generation: generation,
        channel: channel,
        seat: seat,
        seat_id: random(@seat_bytes),
        stamp: make_ref(),
        # Set while a change of rights waits for the worker's answer about this seat.
        check: nil,
        issued_at: now,
        session_expires: session_expires,
        expires_at: min(entry.started_at + @ttl_ms, session_expires)
      }

      lease = if picture?(request), do: Map.put(lease, :source, request.source), else: lease
      # In a stage the right is what a renewal and a review ask about.
      lease = Map.merge(lease, Map.take(request, [:stage, :right]))

      Process.send_after(self(), {:expire, token}, lease.expires_at - now)
      {:reply, {:ok, Map.put(lease, :token, token)}, put_in(state.leases[token], lease)}
    end
  end

  def handle_call({:lookup, scope, token, session, now}, _from, state) do
    session = first(state, scope, session, now)
    state = expire(state, token, now)

    case state.leases[token] do
      %{scope: ^scope, session: ^session} = lease ->
        {:reply, {:ok, lease}, state}

      _ ->
        {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:held, scope, token, now}, _from, state) do
    state = expire(state, token, now)

    case state.leases[token] do
      %{scope: ^scope} = lease -> {:reply, {:ok, lease}, state}
      _ -> {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:give_up, scope, token, reason}, _from, state) do
    state = if match?(%{scope: ^scope}, state.leases[token]), do: end_lease(state, token, reason), else: state
    {:reply, :ok, state}
  end

  def handle_call({:renew, scope, token, session, session_expires, started_at, stamp}, _from, state)
      when is_integer(session_expires) and is_integer(started_at) do
    now = if stamp, do: System.system_time(:millisecond), else: started_at
    session = first(state, scope, session, now)
    state = expire(state, token, now)

    case state.leases[token] do
      %{scope: ^scope, session: ^session} = lease -> lengthen(state, token, lease, session_expires, started_at, stamp, now)
      _ -> {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:extend, scope, token, session_expires, started_at, stamp}, _from, state)
      when is_integer(session_expires) and is_integer(started_at) and is_reference(stamp) do
    now = System.system_time(:millisecond)
    state = expire(state, token, now)

    case state.leases[token] do
      %{scope: ^scope} = lease -> lengthen(state, token, lease, session_expires, started_at, stamp, now)
      _ -> {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:revoke, scope, token, session, reason}, _from, state) do
    session = first(state, scope, session)

    case state.leases[token] do
      %{scope: ^scope, session: ^session} ->
        {:reply, :ok, end_lease(state, token, reason)}

      nil ->
        {:reply, :ok, state}

      _ ->
        {:reply, {:error, :unauthorized}, state}
    end
  end

  def handle_call({:follow, scope, session, next, now}, _from, state) do
    first = first(state, scope, session, now)

    known =
      state.first
      |> Map.filter(fn {_, {_, until, _}} -> until > now end)
      |> Map.put({scope, session}, {first, now + @replaced_ms, :replaced})
      |> Map.put({scope, next}, {first, now + @follow_ms, :newest})

    {:reply, :ok, %{state | first: known}}
  end

  def handle_call({:revoke_unknown, scope, session, now}, from, state) do
    case state.first do
      %{{^scope, ^session} => {_, _, :replaced}} -> {:reply, :ok, state}
      _ -> handle_call({:revoke_session, scope, session, now}, from, state)
    end
  end

  def handle_call({:revoke_session, scope, session, now}, _from, state) do
    session = first(state, scope, session, now)

    known =
      Map.reject(state.first, fn {{of, _}, {first, _, _}} -> of == scope and first == session end)

    state =
      %{state | first: known}
      |> drop_reservations(&(&1.scope == scope and &1.session == session))
      |> end_session(scope, session)

    {:reply, :ok, state}
  end

  def handle_call({:subscribe, scope}, {pid, _}, state) do
    now = System.system_time(:millisecond)
    live = Enum.filter(state.leases, fn {_, lease} -> lease.scope == scope end)
    known? = Enum.any?(state.subscribers, fn {_, subscriber} -> subscriber == {scope, pid} end)
    state = if known?, do: state, else: put_in(state.subscribers[Process.monitor(pid)], {scope, pid})
    {:reply, {:ok, %{at: now, seats: seats(live)}, self()}, state}
  end

  @impl true
  def handle_cast({:worker_down, scope}, state), do: {:noreply, end_scope(state, scope)}

  # One timer follows each lease through its renewals.
  @impl true
  def handle_info({:expire, token}, state) do
    now = System.system_time(:millisecond)

    case state.leases[token] do
      nil ->
        {:noreply, state}

      %{expires_at: expires_at} when expires_at > now ->
        Process.send_after(self(), {:expire, token}, expires_at - now)
        {:noreply, state}

      _ ->
        {:noreply, end_lease(state, token, :expired)}
    end
  end

  # The time of some seats is over, unless an answer came.
  def handle_info({:overdue, scope}, state) do
    now = monotonic()
    {:noreply, end_leases(state, scope, :authority, fn {_, %{check: check}} -> check != nil and due(check) <= now end)}
  end

  # A seat has ended, or the time of an invitation or a permission.
  def handle_info({:floor, _}, state),
    do: {:noreply, change_floor(state, VoiceFloor.prune(state.floor, state.leases, System.system_time(:millisecond)))}

  def handle_info({:reviewer, scope}, state), do: {:noreply, start_reviewer(state, scope)}

  def handle_info({:DOWN, ref, :process, _, reason}, state) do
    case Enum.find(state.reviewers, fn {_, reviewer} -> reviewer == ref end) do
      {scope, _} ->
        state = %{state | reviewers: Map.delete(state.reviewers, scope)}
        # A change may have come after it had asked for the last time.
        if reason == :normal do
          {:noreply, start_reviewer(state, scope)}
        else
          Process.send_after(self(), {:reviewer, scope}, @reviewer_pause)
          {:noreply, state}
        end

      nil ->
        {_, state} = pop_in(state, [:subscribers, ref])
        {:noreply, state}
    end
  end

  # `asked` is for the changes that the question on its way covers, and `since` for
  # later ones. Each is the time by which the first of them needs its answer.
  defp mark(state, scope, channels, due) do
    concerned? = fn lease -> lease.scope == scope and (is_nil(channels) or lease.channel in channels) end

    leases =
      Map.new(state.leases, fn {token, lease} ->
        check = lease.check || %{asked: nil, since: nil, turn: 0}

        if concerned?.(lease),
          do: {token, %{lease | stamp: make_ref(), check: %{check | since: min(check.since, due)}}},
          else: {token, lease}
      end)

    if leases != state.leases, do: Process.send_after(self(), {:overdue, scope}, max(due - monotonic(), 0))
    start_reviewer(%{state | leases: leases}, scope)
  end

  # A number is less than `nil`.
  defp due(check), do: min(check.asked, check.since)

  defp start_reviewer(state, scope) do
    if is_map_key(state.reviewers, scope) or not Enum.any?(state.leases, fn {_, lease} -> lease.scope == scope and lease.check != nil end) do
      state
    else
      {_, ref} = spawn_monitor(VoiceReview, :run, [self(), scope])
      put_in(state.reviewers[scope], ref)
    end
  end

  defp lengthen(state, _, %{stamp: current}, _, _, stamp, _) when stamp != nil and stamp != current,
    do: {:reply, {:error, :changed}, state}

  defp lengthen(state, token, old, session_expires, started_at, _, now) when session_expires > now do
    # Renewals can arrive out of order. A grant may already carry the later
    # expiry, and a cancellation must never list an earlier one.
    expires_at = max(old.expires_at, min(started_at + @ttl_ms, session_expires))
    lease = %{old | expires_at: expires_at, session_expires: max(old.session_expires, session_expires)}
    {:reply, {:ok, Map.put(lease, :token, token)}, put_in(state.leases[token], lease)}
  end

  defp lengthen(state, _, _, _, _, _, _), do: {:reply, {:error, :expired}, state}

  defp picture?(lease), do: lease.seat in ["send", "watch"]

  # A member has one seat in each place.
  defp place(%{seat: seat, source: source}) when seat in ["send", "watch"], do: {source, seat}
  defp place(_), do: :voice

  defp in_call?(leases, seat) do
    who = Map.take(seat, [:member, :generation, :channel, :session])
    Enum.any?(leases, fn {_, lease} -> not picture?(lease) and Map.take(lease, [:member, :generation, :channel, :session]) == who end)
  end

  defp sent?(leases, channel, source),
    do: Enum.any?(leases, fn {_, lease} -> lease.channel == channel and place(lease) == {source, "send"} end)

  defp full?(leases, channel, seat) do
    seats = for {_, %{channel: ^channel} = lease} <- leases, not picture?(lease), do: lease.seat

    length(seats) >= @max_room or
      (seat == "publish" and Enum.count(seats, &(&1 == "publish")) >= @max_publishers)
  end

  defp first(state, scope, session, now \\ System.system_time(:millisecond)) do
    case state.first do
      %{{^scope, ^session} => {first, until, _}} when until > now ->
        first

      # A newer digest still leads to this one, so the worker has forgotten it.
      known ->
        if Enum.any?(known, fn {{of, _}, {first, until, _}} ->
             of == scope and first == session and until > now
           end),
           do: :forgotten,
           else: session
    end
  end

  # The timer ends an idle lease. This check covers a clock that moved ahead.
  defp expire(state, token, now) do
    case state.leases[token] do
      %{expires_at: expires_at} when expires_at <= now -> end_lease(state, token, :expired)
      _ -> state
    end
  end

  defp drop_reservations(state, drop?) do
    %{state | reservations: Map.reject(state.reservations, fn {_, entry} -> drop?.(entry) end)}
  end

  defp end_lease(state, token, reason) do
    {%{scope: scope}, _} = pop_in(state, [:leases, token])
    end_leases(state, scope, reason, fn {each, _} -> each == token end)
  end

  # A picture ends for the reason of the voice seat, and then it is over for its viewers:
  # the client of a lost call closes the camera for good. Only a picture that is lost by
  # itself can come back. Nothing depends on a viewer, so this ends after two more steps.
  defp end_leases(state, scope, reason, ends?, alone \\ true) do
    {ended, leases} = Enum.split_with(state.leases, fn {_, lease} = entry -> lease.scope == scope and ends?.(entry) end)
    state = %{state | leases: Map.new(leases)}

    if ended == [] do
      state
    else
      here = Map.filter(state.leases, fn {_, lease} -> lease.scope == scope end)
      viewers = if alone and reason in [:unavailable, :expired, :replaced], do: :lost, else: :leave

      state
      |> remember_lost(viewers, ended)
      |> notify(scope, :seats, reason, ended)
      |> end_leases(scope, reason, fn {_, lease} -> picture?(lease) and not in_call?(here, lease) end, false)
      |> end_leases(scope, viewers, fn {_, lease} -> lease.seat == "watch" and not sent?(here, lease.channel, lease.source) end)
    end
  end

  # For a viewer whose own connection was lost at the same time and who asks again.
  defp remember_lost(state, viewers, ended) do
    now = monotonic()
    places = for {_, %{seat: "send"} = lease} <- ended, do: {lease.scope, lease.channel, lease.source}
    lost = state.lost |> Map.filter(fn {_, until} -> until > now end) |> Map.drop(places)
    %{state | lost: if(viewers == :lost, do: Map.merge(lost, Map.new(places, &{&1, now + @lost_ms})), else: lost)}
  end

  # That clock can be negative.
  defp lost?(state, place), do: is_map_key(state.lost, place) and state.lost[place] > monotonic()

  defp end_session(state, scope, session),
    do: end_leases(state, scope, :session, fn {_, lease} -> lease.session == session end)

  # Somebody who was let in again since has a later generation.
  defp end_member(state, _, nil), do: state

  defp end_member(state, scope, {member, generation}),
    do: end_leases(state, scope, :authority, fn {_, lease} -> lease.member == member and (generation == :infinity or lease.generation <= generation) end)

  defp end_scope(state, scope) do
    state = drop_reservations(state, &(&1.scope == scope))
    {ended, leases} = Enum.split_with(state.leases, fn {_, lease} -> lease.scope == scope end)
    notify(%{state | leases: Map.new(leases)}, scope, :community, :authority, ended)
  end

  defp change_floor(%{floor: floor} = state, floor), do: state

  defp change_floor(%{floor: before} = state, floor) do
    for {scope, channel} = room <- Map.keys(Map.merge(before, floor)),
        view = VoiceFloor.view(floor, room),
        view != VoiceFloor.view(before, room),
        {_, {^scope, pid}} <- state.subscribers,
        do: send(pid, {:voice_floor, channel, view})

    %{state | floor: floor}
  end

  # Remembers who had a seat until no grant of it can be valid any more.
  defp notify(state, scope, target, reason, ended) do
    floor = if target == :community, do: VoiceFloor.clear(state.floor, scope), else: VoiceFloor.ended(state.floor, ended, reason)
    state = change_floor(state, floor)
    event = %{scope: scope, target: target, reason: reason, seats: seats(ended)}
    for {_, {^scope, pid}} <- state.subscribers, do: send(pid, {:voice_cancel, event})
    # After the step that ended them, which may just be putting another seat in their place.
    if state.floor != VoiceFloor.new(), do: send(self(), {:floor, scope})
    now = System.system_time(:millisecond)
    gone = Map.filter(state.gone, fn {_, until} -> until > now end)
    # An earlier seat may have had a later end than the one that replaced it.
    add = fn {_, lease}, gone -> Map.update(gone, {scope, lease.member}, lease.expires_at, &max(&1, lease.expires_at)) end
    %{state | gone: Enum.reduce(ended, gone, add)}
  end

  defp gone?(_, _, nil), do: false
  defp gone?(state, scope, {member, _}), do: Map.get(state.gone, {scope, member}, 0) > System.system_time(:millisecond)

  defp seats(leases),
    do: Enum.map(leases, fn {_, lease} -> Map.take(lease, [:seat_id, :expires_at]) end)

  defp monotonic, do: System.monotonic_time(:millisecond)

  defp random(bytes), do: Base.url_encode64(:crypto.strong_rand_bytes(bytes), padding: false)
end
