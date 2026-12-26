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
  @token_bytes 32
  @seat_bytes 16

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, %{leases: %{}, reservations: %{}, subscribers: %{}},
      name: __MODULE__
    )
  end

  @doc "Call before asking the worker to authorize a seat."
  def reserve(scope, session, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:reserve, scope, session, now})
  end

  @doc """
  Record the seat a worker authorized. `seat` holds `member`, `generation`,
  `channel`, `seat` and `session_expires`, the end of the member session.
  """
  def admit(reservation, seat, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:admit, reservation, seat, now})
  end

  def lookup(scope, token, session, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:lookup, scope, token, session, now})
  end

  def renew(scope, token, session, session_expires, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:renew, scope, token, session, session_expires, now})
  end

  def revoke(scope, token, session, reason \\ :leave) when reason in [:leave, :denied] do
    GenServer.call(__MODULE__, {:revoke, scope, token, session, reason})
  end

  def revoke_session(scope, session) do
    GenServer.call(__MODULE__, {:revoke_session, scope, session})
  end

  def revoke_scope(scope) do
    GenServer.call(__MODULE__, {:revoke_scope, scope})
  end

  @doc """
  Send the calling process every later cancellation in `scope`.

  The snapshot lists the seats that are live at `at`. A grant issued at or
  before `at` for any other seat has ended. Monitor the returned process: if it
  stops, every seat has ended and the subscriber must subscribe again.
  """
  def subscribe(scope, now \\ System.system_time(:millisecond)) do
    GenServer.call(__MODULE__, {:subscribe, scope, now})
  end

  @impl true
  def init(state), do: {:ok, state}

  @impl true
  def handle_call({:reserve, scope, session, now}, _from, state)
      when is_tuple(scope) and is_binary(session) and is_integer(now) do
    state = active(state, now)
    reservation = make_ref()
    entry = %{scope: scope, session: session, expires_at: now + @reservation_ms}
    {:reply, {:ok, reservation}, put_in(state.reservations[reservation], entry)}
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
    {entry, state} = state |> active(now) |> pop_in([:reservations, reservation])

    if entry && session_expires > now do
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
      {:reply, {:error, :revoked}, state}
    end
  end

  def handle_call({:lookup, scope, token, session, now}, _from, state) do
    state = active(state, now)

    case state.leases[token] do
      %{scope: ^scope, session: ^session} = lease ->
        {:reply, {:ok, lease}, state}

      _ ->
        {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:renew, scope, token, session, session_expires, now}, _from, state)
      when is_integer(session_expires) and is_integer(now) do
    state = active(state, now)

    case state.leases[token] do
      %{scope: ^scope, session: ^session} = old when session_expires > now ->
        lease = %{old | expires_at: min(now + @ttl_ms, session_expires)}
        {:reply, {:ok, Map.put(lease, :token, token)}, put_in(state.leases[token], lease)}

      _ ->
        {:reply, {:error, :expired}, state}
    end
  end

  def handle_call({:revoke, scope, token, session, reason}, _from, state) do
    case state.leases[token] do
      %{scope: ^scope, session: ^session} ->
        {:reply, :ok, end_leases(state, scope, reason, &(elem(&1, 0) == token))}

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
      |> end_leases(scope, :session, fn {_, lease} -> lease.session == session end)

    {:reply, :ok, state}
  end

  def handle_call({:revoke_scope, scope}, _from, state) do
    state = drop_reservations(state, &(&1.scope == scope))
    {ended, leases} = Enum.split_with(state.leases, fn {_, lease} -> lease.scope == scope end)
    notify(state, scope, :community, :authority, ended)
    {:reply, :ok, %{state | leases: Map.new(leases)}}
  end

  def handle_call({:subscribe, scope, now}, {pid, _}, state) do
    state = active(state, now)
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

      %{scope: scope} ->
        {:noreply, end_leases(state, scope, :expired, &(elem(&1, 0) == token))}
    end
  end

  def handle_info({:DOWN, ref, :process, _, _}, state) do
    {_, state} = pop_in(state, [:subscribers, ref])
    {:noreply, state}
  end

  defp active(state, now) do
    state = drop_reservations(state, &(&1.expires_at <= now))

    for({_, %{scope: scope, expires_at: at}} <- state.leases, at <= now, uniq: true, do: scope)
    |> Enum.reduce(state, fn scope, state ->
      end_leases(state, scope, :expired, fn {_, lease} -> lease.expires_at <= now end)
    end)
  end

  defp drop_reservations(state, drop?) do
    %{state | reservations: Map.reject(state.reservations, fn {_, entry} -> drop?.(entry) end)}
  end

  defp end_leases(state, scope, reason, ended?) do
    {ended, leases} =
      Enum.split_with(state.leases, fn {_, lease} = entry ->
        lease.scope == scope and ended?.(entry)
      end)

    if ended != [], do: notify(state, scope, :seats, reason, ended)
    %{state | leases: Map.new(leases)}
  end

  defp notify(state, scope, target, reason, ended) do
    event = %{scope: scope, target: target, reason: reason, seats: seats(ended)}
    for {_, {^scope, pid}} <- state.subscribers, do: send(pid, {:voice_cancel, event})
  end

  defp seats(leases), do: Enum.map(leases, fn {_, lease} -> Map.take(lease, [:seat_id, :expires_at]) end)

  defp random(bytes), do: Base.url_encode64(:crypto.strong_rand_bytes(bytes), padding: false)
end
