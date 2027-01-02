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

  A member has one seat in a scope. A new one replaces it in the same step that
  records the lease, so a refused admission leaves the earlier seat as it is.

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
  @max_leases 256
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

  def start_link(_opts) do
    GenServer.start_link(
      __MODULE__,
      %{leases: %{}, reservations: %{}, subscribers: %{}, transfers: %{}, first: %{}},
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
  """
  def admit(reservation, seat, now \\ System.system_time(:millisecond)) do
    call({:admit, reservation, seat, now})
  end

  @doc "Give up a reservation the worker did not admit."
  def release(reservation), do: call({:release, reservation})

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

  @doc "End the lease of a token as `:leave`, for the same process."
  def give_up(scope, token), do: call({:give_up, scope, token})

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

  def review(scope, process, channels, transfer), do: call({:review, scope, process, channels, transfer})
  def finish_review(scope, denied, transfer), do: call({:finish_review, scope, denied, transfer})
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

  defp call(message) do
    GenServer.call(__MODULE__, message)
  catch
    :exit, _ -> {:error, :unavailable}
  end

  @impl true
  def init(state), do: {:ok, state}

  @impl true
  def handle_call({:review, scope, process, _, _}, _from, state) when process != self() do
    # The replacement may have admitted a seat before the write committed.
    {:reply, {:error, :restarted}, end_scope(state, scope)}
  end

  def handle_call({:review, scope, _, channels, transfer}, _from, state) do
    case transfer do
      {revision, true} when revision <= :erlang.map_get(scope, state.transfers) ->
        {:reply, :repeat, state}

      _ ->
        state = drop_reservations(state, &(&1.scope == scope))
        seats = for {token, %{scope: ^scope} = lease} <- state.leases,
                    is_nil(channels) or lease.channel in channels,
                    do: {token, Map.take(lease, [:member, :generation, :channel, :seat])}
        leases = Enum.reduce(seats, state.leases, fn {token, _}, leases -> put_in(leases[token].stamp, make_ref()) end)
        {:reply, {:ok, seats}, %{state | leases: leases}}
    end
  end

  def handle_call({:finish_review, scope, denied, transfer}, _from, state) do
    {ended, live} = Map.split(state.leases, denied)
    if map_size(ended) > 0, do: notify(state, scope, :seats, :authority, ended)
    state = %{state | leases: live}
    state = if transfer, do: put_in(state.transfers[scope], elem(transfer, 0)), else: state
    {:reply, :ok, state}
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
             seat in ["listen", "publish"] and is_integer(session_expires) and is_integer(now) do
    {entry, state} = pop_in(state, [:reservations, reservation])
    others = if entry, do: Map.filter(state.leases, fn {_, lease} -> lease.scope == entry.scope end), else: %{}
    {earlier, others} = Map.split_with(others, fn {_, lease} -> lease.member == member end)

    cond do
      is_nil(entry) or entry.expires_at <= now or session_expires <= now ->
        {:reply, {:error, :revoked}, state}

      request[:takeover] != true and Enum.any?(earlier, fn {_, lease} -> lease.session != entry.session end) ->
        {:reply, {:error, :replaced}, state}

      map_size(others) >= @max_leases ->
        {:reply, {:error, :busy}, state}

      full?(others, channel, seat) ->
        {:reply, {:error, :full}, state}

      true ->
      state = Enum.reduce(Map.keys(earlier), state, &end_lease(&2, &1, :replaced))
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
        session_expires: session_expires,
        expires_at: min(entry.started_at + @ttl_ms, session_expires)
      }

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

  def handle_call({:give_up, scope, token}, _from, state) do
    state = if match?(%{scope: ^scope}, state.leases[token]), do: end_lease(state, token, :leave), else: state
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

  def handle_info({:DOWN, ref, :process, _, _}, state) do
    {_, state} = pop_in(state, [:subscribers, ref])

    {:noreply, state}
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

  defp full?(leases, channel, seat) do
    seats = for {_, %{channel: ^channel} = lease} <- leases, do: lease.seat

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
