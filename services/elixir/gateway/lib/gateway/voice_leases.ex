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

  A change that may take rights away is followed by a review (`VoiceReview`).
  `begin_review/1` lists the live seats and marks every reservation: the
  worker may have answered it before the change, so `admit/3` refuses it as
  `:changed` and the caller asks again. A lease recorded before that moment is in
  the list. So no seat escapes the question whether it is still allowed.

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
  @token_bytes 32
  @seat_bytes 16

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, %{leases: %{}, reservations: %{}, subscribers: %{}, transfers: %{}},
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
    call({:renew, scope, token, session, session_expires, now})
  end

  def revoke(scope, token, session, reason \\ :leave) when reason in [:leave, :denied] do
    call({:revoke, scope, token, session, reason})
  end

  def revoke_session(scope, session) do
    call({:revoke_session, scope, session})
  end

  def revoke_scope(scope) do
    call({:revoke_scope, scope})
  end

  @doc """
  The live seats that a committed change may have taken the right from. Each has
  `token`, `member`, `generation`, `channel` and `seat`.
  """
  def begin_review(scope), do: call({:begin_review, scope})

  @doc "End the seats that the worker no longer allows."
  def finish_review(scope, tokens), do: call({:finish_review, scope, tokens})

  @doc """
  The newest transfer whose seats were reviewed here, or `nil`.

  A former owner can repeat a completed transfer forever. A repeat needs a review
  only if none has been made for that revision or a later one, as when the first
  answer was lost.
  """
  def reviewed_transfer(scope), do: call({:reviewed_transfer, scope})

  @doc "Record a transfer once its review is complete."
  def transfer_reviewed(scope, revision), do: call({:transfer_reviewed, scope, revision})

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

  @impl true
  def handle_call({:reserve, scope, session, now}, _from, state)
      when is_tuple(scope) and is_binary(session) and is_integer(now) do
    # The cap keeps this scan short whatever callers do.
    state = drop_reservations(state, &(&1.expires_at <= now))
    held = Enum.count(state.reservations, fn {_, entry} -> entry.session == session end)

    if held >= @max_session_reservations or map_size(state.reservations) >= @max_reservations do
      {:reply, {:error, :busy}, state}
    else
      reservation = make_ref()
      expires_at = now + @reservation_ms
      entry = %{scope: scope, session: session, expires_at: expires_at, changed: false}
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

    if entry && entry.expires_at > now && session_expires > now && not entry.changed do
      token = random(@token_bytes)

      lease = %{
        scope: entry.scope,
        session: entry.session,
        member: member,
        generation: generation,
        channel: channel,
        seat: seat,
        seat_id: random(@seat_bytes),
        issued_at: now,
        expires_at: min(now + @ttl_ms, session_expires)
      }

      Process.send_after(self(), {:expire, token}, lease.expires_at - now)
      {:reply, {:ok, Map.put(lease, :token, token)}, put_in(state.leases[token], lease)}
    else
      changed = entry && entry.changed && entry.expires_at > now
      {:reply, {:error, if(changed, do: :changed, else: :revoked)}, state}
    end
  end

  def handle_call({:lookup, scope, token, session, now}, _from, state) do
    state = expire(state, token, now)

    case state.leases[token] do
      %{scope: ^scope, session: ^session} = lease ->
        {:reply, {:ok, lease}, state}

      _ ->
        {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:renew, scope, token, session, session_expires, now}, _from, state)
      when is_integer(session_expires) and is_integer(now) do
    state = expire(state, token, now)

    case state.leases[token] do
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
    case state.leases[token] do
      %{scope: ^scope, session: ^session} ->
        {:reply, :ok, end_lease(state, token, reason)}

      nil ->
        {:reply, :ok, state}

      _ ->
        {:reply, {:error, :unauthorized}, state}
    end
  end

  def handle_call({:revoke_session, scope, session}, _from, state) do
    state =
      state
      |> drop_reservations(&(&1.scope == scope and &1.session == session))
      |> end_leases(scope, :session, fn _, lease -> lease.session == session end)

    {:reply, :ok, state}
  end

  def handle_call({:revoke_scope, scope}, _from, state) do
    {:reply, :ok, end_scope(state, scope)}
  end

  def handle_call({:begin_review, scope}, _from, state) do
    reservations =
      Map.new(state.reservations, fn
        {key, %{scope: ^scope} = entry} -> {key, %{entry | changed: true}}
        other -> other
      end)

    seats =
      for {token, %{scope: ^scope} = lease} <- state.leases do
        lease |> Map.take([:member, :generation, :channel, :seat]) |> Map.put(:token, token)
      end

    {:reply, {:ok, seats}, %{state | reservations: reservations}}
  end

  def handle_call({:finish_review, scope, tokens}, _from, state) do
    refused = MapSet.new(tokens)
    state = end_leases(state, scope, :authority, fn token, _ -> token in refused end)
    {:reply, :ok, state}
  end

  def handle_call({:reviewed_transfer, scope}, _from, state) do
    {:reply, {:ok, state.transfers[scope]}, state}
  end

  # A restored backup can bring back lower revisions, so do not keep the highest
  # one but the newest.
  def handle_call({:transfer_reviewed, scope, revision}, _from, state) when is_integer(revision) do
    {:reply, :ok, put_in(state.transfers[scope], revision)}
  end

  def handle_call({:subscribe, scope}, {pid, _}, state) do
    now = System.system_time(:millisecond)
    live = Enum.filter(state.leases, fn {_, lease} -> lease.scope == scope end)
    state = put_in(state.subscribers[Process.monitor(pid)], {scope, pid})
    {:reply, {:ok, %{at: now, seats: seats(live)}, self()}, state}
  end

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

  defp end_leases(state, scope, reason, ends?) do
    {ended, leases} =
      Enum.split_with(state.leases, fn {token, lease} ->
        lease.scope == scope and ends?.(token, lease)
      end)

    if ended != [], do: notify(state, scope, :seats, reason, ended)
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

  defp seats(leases), do: Enum.map(leases, fn {_, lease} -> Map.take(lease, [:seat_id, :expires_at]) end)

  defp random(bytes), do: Base.url_encode64(:crypto.strong_rand_bytes(bytes), padding: false)
end
