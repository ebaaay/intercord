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

  `:seats` ends the listed seats. `:community` ends every seat in the scope,
  including any the subscriber holds that are not listed. The event is in the
  subscriber's mailbox before the revoking call returns. No grant for a listed
  seat outlives `expires_at`, so refusing its ID until then is enough.
  """

  use GenServer

  @ttl_ms 60_000
  # Longer than a worker request can take. A later answer is refused.
  @reservation_ms 10_000
  @max_reservations 256
  @max_session_reservations 4
  # A digest is replaced or ends within 15 minutes.
  @follow_ms 16 * 60_000
  # The worker remembers a replaced one for 15 minutes. Never outlast it.
  @replaced_ms 15 * 60_000 - 10_000
  @token_bytes 32
  @seat_bytes 16

  def start_link(_opts) do
    GenServer.start_link(
      __MODULE__,
      %{
        leases: %{},
        reservations: %{},
        subscribers: %{},
        transfers: %{},
        first: %{},
        changes: %{}
      },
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
  """
  def admit(reservation, seat, now \\ System.system_time(:millisecond)) do
    call({:admit, reservation, seat, now})
  end

  @doc "Give up a reservation the worker did not admit."
  def release(reservation), do: call({:release, reservation})

  def lookup(scope, token, session, now \\ System.system_time(:millisecond)) do
    call({:lookup, scope, token, session, now})
  end

  def renew(scope, token, session, session_expires, now \\ System.system_time(:millisecond)) do
    call({:renew, scope, token, session, session_expires, now, nil})
  end

  def renew_checked(scope, token, session, session_expires, stamp) do
    call(
      {:renew, scope, token, session, session_expires, System.system_time(:millisecond), stamp}
    )
  end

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
  The worker does not know this digest. If it is the newest one here, the worker
  has restarted and the sign-in is over. A replaced one can be long out of use,
  and ends nothing.
  """
  def revoke_unknown(scope, session, now \\ System.system_time(:millisecond)) do
    call({:revoke_unknown, scope, session, now})
  end

  def revoke_scope(scope) do
    call({:revoke_scope, scope})
  end

  def begin_change(scope),
    do: call({:begin_change, scope, System.monotonic_time(:millisecond) + 4_900})

  def review(scope, ref, transfer), do: call({:review, scope, ref, transfer})
  def finish_change(scope, ref, result), do: call({:finish_change, scope, ref, result})
  def worker_down(scope), do: GenServer.cast(__MODULE__, {:worker_down, scope})

  @doc """
  End the seats in some channels. A seat that is being admitted does not name its
  channel yet, so those of the whole community have to start again.
  """
  def revoke_channels(scope, channels) when is_list(channels) do
    call({:revoke_channels, scope, channels})
  end

  @doc """
  End every seat after ownership moved to `revision`.

  A former owner can repeat a completed transfer forever. A `repeat` ends seats
  only if this process has not ended them for that revision or a later one, as
  when the first answer was lost. Returns whether seats were ended.
  """
  def revoke_transfer(scope, revision, repeat) do
    call({:revoke_transfer, scope, revision, repeat})
  end

  @doc """
  Send the calling process every later cancellation in `scope`.

  The snapshot lists the seats that are live at `at`. A grant issued at or
  before `at` for any other seat has ended. This process reads `at` together
  with the seats, so no seat can come and go unseen in between. Monitor the
  returned process: if it stops, every seat has ended and the subscriber must
  subscribe again.
  """
  def subscribe(scope), do: call({:subscribe, scope})

  defp call(message) do
    GenServer.call(__MODULE__, message)
  catch
    :exit, _ -> {:error, :unavailable}
  end

  @impl true
  def init(state), do: {:ok, state}

  def handle_call({:begin_change, scope, deadline}, {pid, _}, state) do
    cond do
      is_map_key(state.changes, scope) ->
        {:reply, {:error, :busy}, state}

      System.monotonic_time(:millisecond) >= deadline ->
        {:reply, {:error, :unavailable}, state}

      true ->
        ref = Process.monitor(pid)
        {:reply, {:ok, ref}, put_in(state.changes[scope], ref)}
    end
  end

  def handle_call({:review, scope, ref, transfer}, _from, state) do
    case {state.changes[scope], transfer} do
      {^ref, {revision, true}} when revision <= :erlang.map_get(scope, state.transfers) ->
        {:reply, :repeat, state}

      {^ref, _} ->
        seats = for {token, %{scope: ^scope} = lease} <- state.leases, do: {token, lease}
        {:reply, {:ok, seats}, state}

      _ ->
        {:reply, {:error, :unavailable}, state}
    end
  end

  def handle_call({:finish_change, scope, ref, result}, _from, state) do
    if state.changes[scope] == ref do
      Process.demonitor(ref, [:flush])
      {_, state} = pop_in(state.changes[scope])
      {reply, state} = finish(state, scope, result)
      {:reply, reply, state}
    else
      # This process has restarted since the change began. It may have admitted
      # a seat on an answer from before the commit.
      state = if result == :unchanged, do: state, else: end_scope(state, scope)
      {:reply, {:error, :unavailable}, state}
    end
  end

  def handle_call({:reserve, scope, _, _}, _from, state) when is_map_key(state.changes, scope),
    do: {:reply, {:error, :unavailable}, state}

  @impl true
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
      entry = %{scope: scope, session: session, expires_at: now + @reservation_ms}
      {:reply, {:ok, reservation}, put_in(state.reservations[reservation], entry)}
    end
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
         }, now},
        _from,
        state
      )
      when is_binary(member) and is_integer(generation) and is_binary(channel) and
             seat in ["listen", "publish"] and is_integer(session_expires) and is_integer(now) do
    {entry, state} = pop_in(state, [:reservations, reservation])

    if entry && entry.expires_at > now && session_expires > now &&
         not is_map_key(state.changes, entry.scope) do
      token = random(@token_bytes)

      lease = %{
        scope: entry.scope,
        session: entry.session,
        member: member,
        generation: generation,
        channel: channel,
        seat: seat,
        seat_id: random(@seat_bytes),
        stamp: make_ref(),
        issued_at: now,
        expires_at: min(now + @ttl_ms, session_expires)
      }

      Process.send_after(self(), {:expire, token}, lease.expires_at - now)
      {:reply, {:ok, Map.put(lease, :token, token)}, put_in(state.leases[token], lease)}
    else
      {:reply, {:error, :revoked}, state}
    end
  end

  def handle_call({:lookup, scope, _, _, _}, _from, state) when is_map_key(state.changes, scope),
    do: {:reply, {:error, :unavailable}, state}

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

  def handle_call({:renew, scope, _, _, _, _, _}, _from, state)
      when is_map_key(state.changes, scope),
      do: {:reply, {:error, :unavailable}, state}

  def handle_call({:renew, scope, token, session, session_expires, now, stamp}, _from, state)
      when is_integer(session_expires) and is_integer(now) do
    session = first(state, scope, session, now)
    state = expire(state, token, now)

    case state.leases[token] do
      %{scope: ^scope, session: ^session, stamp: current}
      when not is_nil(stamp) and stamp != current ->
        {:reply, {:error, :changed}, state}

      %{scope: ^scope, session: ^session} = old when session_expires > now ->
        # Renewals can arrive out of order. A grant may already carry the later
        # expiry, and a cancellation must never list an earlier one.
        expires_at = max(old.expires_at, min(now + @ttl_ms, session_expires))
        lease = %{old | expires_at: expires_at}
        {:reply, {:ok, Map.put(lease, :token, token)}, put_in(state.leases[token], lease)}

      _ ->
        {:reply, {:error, :expired}, state}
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

  def handle_call({:revoke_scope, scope}, _from, state) do
    {:reply, :ok, end_scope(state, scope)}
  end

  def handle_call({:revoke_channels, _, []}, _from, state), do: {:reply, :ok, state}

  def handle_call({:revoke_channels, scope, channels}, _from, state) do
    state = drop_reservations(state, &(&1.scope == scope))

    {ended, leases} =
      Enum.split_with(state.leases, fn {_, lease} -> lease.scope == scope and lease.channel in channels end)

    if ended != [], do: notify(state, scope, :seats, :authority, ended)
    {:reply, :ok, %{state | leases: Map.new(leases)}}
  end

  def handle_call({:revoke_transfer, scope, revision, repeat}, _from, state)
      when is_integer(revision) and is_boolean(repeat) do
    if repeat and revision <= Map.get(state.transfers, scope, -1) do
      {:reply, {:ok, false}, state}
    else
      # A restored backup can bring back lower revisions, so do not keep the
      # highest one but the newest.
      state = put_in(state.transfers[scope], revision)
      {:reply, {:ok, true}, end_scope(state, scope)}
    end
  end

  def handle_call({:subscribe, scope}, {pid, _}, state) do
    now = System.system_time(:millisecond)
    live = Enum.filter(state.leases, fn {_, lease} -> lease.scope == scope end)
    state = put_in(state.subscribers[Process.monitor(pid)], {scope, pid})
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

  def handle_info({:DOWN, ref, :process, _, _}, state) do
    {_, state} = pop_in(state, [:subscribers, ref])

    case Enum.find(state.changes, fn {_, monitor} -> monitor == ref end) do
      {scope, ^ref} ->
        {_, state} = pop_in(state.changes[scope])
        {:noreply, end_scope(state, scope)}

      nil ->
        {:noreply, state}
    end
  end

  defp finish(state, _, :unchanged), do: {:ok, state}
  defp finish(state, scope, :unclear), do: {{:error, :unavailable}, end_scope(state, scope)}

  defp finish(state, scope, {deadline, refused, transfer}) do
    if System.monotonic_time(:millisecond) < deadline do
      state = drop_reservations(state, &(&1.scope == scope))

      {ended, leases} =
        Enum.split_with(state.leases, fn {token, lease} ->
          lease.scope == scope and token in refused
        end)

      if ended != [], do: notify(state, scope, :seats, :authority, ended)

      leases =
        Map.new(leases, fn
          {token, %{scope: ^scope} = lease} -> {token, %{lease | stamp: make_ref()}}
          entry -> entry
        end)

      state = %{state | leases: leases}
      state = if transfer, do: put_in(state.transfers[scope], elem(transfer, 0)), else: state
      {:ok, state}
    else
      finish(state, scope, :unclear)
    end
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
    {lease, state} = pop_in(state, [:leases, token])
    notify(state, lease.scope, :seats, reason, [{token, lease}])
    state
  end

  defp end_session(state, scope, session) do
    {ended, leases} =
      Enum.split_with(state.leases, fn {_, lease} ->
        lease.scope == scope and lease.session == session
      end)

    if ended != [], do: notify(state, scope, :seats, :session, ended)
    %{state | leases: Map.new(leases)}
  end

  defp end_scope(state, scope) do
    state = drop_reservations(state, &(&1.scope == scope))
    {ended, leases} = Enum.split_with(state.leases, fn {_, lease} -> lease.scope == scope end)
    notify(state, scope, :community, :authority, ended)
    %{state | leases: Map.new(leases)}
  end

  defp notify(state, scope, target, reason, ended) do
    event = %{scope: scope, target: target, reason: reason, seats: seats(ended)}
    for {_, {^scope, pid}} <- state.subscribers, do: send(pid, {:voice_cancel, event})
  end

  defp seats(leases),
    do: Enum.map(leases, fn {_, lease} -> Map.take(lease, [:seat_id, :expires_at]) end)

  defp random(bytes), do: Base.url_encode64(:crypto.strong_rand_bytes(bytes), padding: false)
end
