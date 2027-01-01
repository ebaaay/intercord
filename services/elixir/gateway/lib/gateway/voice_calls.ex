defmodule Intercord.Gateway.VoiceCalls do
  @moduledoc """
  The calls of this community: who has which seat, and why it ends.

  A seat belongs to one lease. `VoiceLeases` says when it has ended, and `VoiceSfu`
  carries the audio. This process joins the two. It decides nothing about rights and
  never waits for the SFU or the worker, so a slow one holds up no other call.

  Each client has a process that owns its seat and calls the functions below. It
  receives `{:voice, message}` with one of these messages:

  - `{:answer, sdp}`: the SFU has answered the last offer
  - `{:closed, reason}`: the seat has ended, with a reason of `docs/voice-chat.md`
  """

  use GenServer

  alias Intercord.Gateway.{VoiceGrant, VoiceLeases, VoiceSfu, VoiceTurn}

  # All calls share one queue to the SFU, so a client may not fill it with offers.
  @offer_gap 5_000
  # A new seat needs a sign-in that lasts longer than its first answers take.
  @least_session 2_000
  # How long to wait before a renewal is sent again that found no connection.
  @retry 1_000
  # A relay ID stays with its member for longer than a relay can stay open.
  # Otherwise a member got past the limit for each ID by joining again and again.
  @relay_memory 900_000
  @sweep 60_000

  @doc "`config` has the origin, community and key of the community, and `turn` is from `VoiceTurn.load/1`."
  def start_link(options), do: GenServer.start_link(__MODULE__, Map.new(options), name: __MODULE__)

  @doc """
  Take the seat that the worker has just authorized for the client process `pid`.

  `reservation` is from `VoiceLeases.reserve/3` before the worker was asked, and `seat`
  what `VoiceLeases.admit/3` takes. `options` has `muted`, `deafened` and `takeover`.
  Returns the lease and the first `ready`, or a reason of `docs/voice-chat.md`.
  """
  def enter(reservation, seat, options, pid \\ self()), do: call({:enter, reservation, seat, options, pid})

  @doc "The lease of the seat was renewed. Returns the next `ready`."
  def renewed(lease, pid \\ self()), do: call({:renewed, lease, pid})

  @doc "End the seat because its own client left or broke a rule. It is told nothing."
  def finish(seat_id), do: call({:finish, seat_id, self()})

  @doc "Pass an offer on. One too many, or one that the SFU refuses, ends the seat as `protocol`."
  def offer(seat_id, sdp), do: GenServer.cast(__MODULE__, {:offer, seat_id, self(), sdp})

  @doc "Change `:muted` or `:deafened`."
  def flag(seat_id, flag, value) when flag in [:muted, :deafened] and is_boolean(value),
    do: GenServer.cast(__MODULE__, {:flag, seat_id, self(), flag, value})

  # An exit would carry a lease into a log.
  defp call(message) do
    GenServer.call(__MODULE__, message)
  catch
    :exit, _ -> {:error, :unavailable}
  end

  @impl true
  def init(%{config: config, turn: turn}) do
    scope = {config.origin, config.community}

    # Seats of an earlier process have no owner any more.
    with {:ok, sfu} <- VoiceSfu.subscribe(),
         {:ok, _, leases} <- VoiceLeases.subscribe(scope),
         :ok <- VoiceLeases.cancel_authority(scope) do
      Process.send_after(self(), :sweep, @sweep)

      {:ok,
       %{
         config: config,
         turn: turn,
         scope: scope,
         # Without one of them every seat has ended.
         needs: [Process.monitor(sfu), Process.monitor(leases)],
         seats: %{},
         # Each member has one seat.
         members: %{},
         # The relay ID of each member, and when it was last used.
         relays: %{},
         requests: :gen_server.reqids_new()
       }}
    else
      _ -> {:stop, :voice_unavailable}
    end
  end

  ## From clients

  @impl true
  def handle_call({:enter, reservation, seat, options, pid}, _from, state) do
    seat = Map.put(seat, :takeover, options.takeover)

    with true <- seat.session_expires - wall() > @least_session,
         {:ok, lease} <- VoiceLeases.admit(reservation, seat) do
      # Its event about the earlier seat comes later and finds nothing to end.
      state = add_seat(state, lease, options, pid)

      case ready(state, lease, false) do
        {:ok, ready, state} -> {:reply, {:ok, lease, ready}, state}
        :error -> {:reply, {:error, :unavailable}, end_seat(state, lease.seat_id, nil)}
      end
    else
      refused ->
        VoiceLeases.release(reservation)
        {:reply, {:error, refusal(refused)}, state}
    end
  end

  # Also for a client that has lost the seat to another one meanwhile.
  def handle_call({:renewed, %{seat_id: id} = lease, pid}, _from, state) when is_map_key(state.seats, id) do
    lease = Enum.max_by([state.seats[id].lease, lease], & &1.expires_at)
    state = state |> put_in([:seats, id, :lease], lease) |> extend(id)

    with true <- owns?(state, id, pid),
         {:ok, ready, state} <- ready(state, lease, true) do
      {:reply, {:ok, ready}, state}
    else
      _ -> {:reply, {:error, :unavailable}, state}
    end
  end

  def handle_call({:renewed, _, _}, _from, state), do: {:reply, {:error, :unavailable}, state}

  def handle_call({:finish, id, pid}, _from, state),
    do: {:reply, :ok, if(owns?(state, id, pid), do: end_seat(state, id, nil), else: state)}

  @impl true
  def handle_cast({:offer, id, pid, sdp}, state),
    do: {:noreply, if(owns?(state, id, pid), do: offered(state, id, sdp), else: state)}

  def handle_cast({:flag, id, pid, flag, value}, state),
    do: {:noreply, if(owns?(state, id, pid), do: set_flags(state, id, %{flag => value}), else: state)}

  ## From everyone else

  @impl true
  def handle_info({:voice_cancel, %{target: :community}}, state),
    do: {:noreply, Enum.reduce(Map.keys(state.seats), state, &drop_seat(&2, &1, :authority))}

  def handle_info({:voice_cancel, %{seats: ended, reason: reason}}, state) do
    drop = fn %{seat_id: id}, state -> drop_seat(state, id, ending(reason, state.seats[id])) end
    {:noreply, Enum.reduce(ended, state, drop)}
  end

  def handle_info({:voice_sfu, event}, state), do: {:noreply, sfu(event, state)}
  def handle_info({:extend, id}, state), do: {:noreply, extend(state, id)}

  def handle_info(:sweep, state) do
    Process.send_after(self(), :sweep, @sweep)
    old = now() - @relay_memory
    keep = fn {member, {_, used}} -> is_map_key(state.members, member) or used > old end
    {:noreply, %{state | relays: Map.filter(state.relays, keep)}}
  end

  def handle_info({:DOWN, ref, :process, pid, _} = message, state) do
    cond do
      ref in state.needs -> {:stop, {:shutdown, :voice_stopped}, state}
      found = Enum.find(state.seats, fn {_, seat} -> seat.socket == {pid, ref} end) -> {:noreply, end_seat(state, elem(found, 0), nil)}
      true -> receive_answer(message, state)
    end
  end

  def handle_info(message, state), do: receive_answer(message, state)

  defp receive_answer(message, state) do
    case :gen_server.check_response(message, state.requests, true) do
      {{:reply, result}, label, requests} ->
        state = %{state | requests: requests}
        # A seat can end while the SFU is still busy with it.
        {:noreply, if(is_map_key(state.seats, elem(label, 1)), do: answered(label, result, state), else: state)}

      _ ->
        {:noreply, state}
    end
  end

  ## Entering

  defp refusal({:error, :revoked}), do: :authority
  defp refusal({:error, reason}) when reason in [:replaced, :full], do: reason
  defp refusal(_), do: :unavailable

  defp add_seat(state, lease, options, pid) do
    old = state.seats[state.members[lease.member]]

    state = if old, do: drop_seat(state, old.lease.seat_id, :replaced), else: state

    seat = %{
      lease: lease,
      muted: options.muted,
      deafened: options.deafened,
      socket: {pid, Process.monitor(pid)},
      # :new until the first offer, :opening until the SFU has answered it
      stage: :new,
      # What the SFU knows: the flags, and the end of the grant.
      sent: nil,
      granted: nil,
      # The offer that waits for its answer, and the time of the last one.
      offer: nil,
      offered_at: nil
    }

    %{
      state
      | seats: Map.put(state.seats, lease.seat_id, seat),
        members: Map.put(state.members, lease.member, lease.seat_id)
    }
  end

  defp ready(state, lease, resumed) do
    {relay, _} = state.relays[lease.member] || {VoiceTurn.new_relay_id(), nil}
    remaining = min(lease.expires_at - wall(), 60_000)

    with true <- remaining > 0,
         {:ok, turn} <- VoiceTurn.issue(state.turn, lease, relay) do
      ready = %{expires_in_ms: remaining, resumed: resumed, turn: turn}
      {:ok, ready, put_in(state.relays[lease.member], {relay, now()})}
    else
      _ -> :error
    end
  end

  ## Changing

  defp owns?(state, id, pid), do: match?(%{^id => %{socket: {^pid, _}}}, state.seats)

  defp offered(state, id, sdp) do
    seat = state.seats[id]

    cond do
      seat.offer != nil or (seat.offered_at && now() - seat.offered_at < @offer_gap) ->
        end_seat(state, id, :protocol)

      seat.stage == :new ->
        open(put_in(state.seats[id], %{seat | stage: :opening, offer: sdp, offered_at: now()}), id, 1)

      true ->
        offer = make_ref()
        state = put_in(state.seats[id], %{seat | offer: offer, offered_at: now()})
        ask(state, {:restart, id, sdp}, {:restart, id, offer})
    end
  end

  defp open(state, id, attempt) do
    seat = state.seats[id]

    with {:ok, grant, expires_at} <- grant(state, seat) do
      request = %{
        seat_id: id,
        channel_id: seat.lease.channel,
        grant: grant,
        muted: seat.muted,
        deafened: seat.deafened,
        sdp: seat.offer
      }

      state
      |> put_in([:seats, id], %{seat | sent: {seat.muted, seat.deafened}, granted: expires_at})
      |> ask({:open, request}, {:open, id, attempt})
    else
      # The lease has ended, and its event is on the way.
      {:error, :expired} -> state
      # Nothing else would answer this offer.
      _ -> end_seat(state, id, :unavailable)
    end
  end

  # The time first, then the lease, and only then the grant. So whatever ends the
  # lease from now on also ends this grant, even if its event is not read here yet.
  defp grant(state, seat) do
    now = wall()

    with {:ok, lease} <- VoiceLeases.held(state.scope, seat.lease.token),
         {:ok, %{grant: grant}} <- VoiceGrant.issue(state.config, lease, now),
         do: {:ok, grant, lease.expires_at}
  end

  defp set_flags(state, id, flags) do
    seat = state.seats[id]
    state = put_in(state.seats[id], Map.merge(seat, flags))
    if seat.stage == :open, do: tell_sfu(state, id), else: state
  end

  defp tell_sfu(state, id) do
    seat = state.seats[id]

    if seat.sent == {seat.muted, seat.deafened},
      do: state,
      else: state |> put_in([:seats, id, :sent], {seat.muted, seat.deafened}) |> ask({:set, id, seat.muted, seat.deafened}, {:set, id})
  end

  # An opening seat is extended when it is open.
  defp extend(state, id) do
    with %{stage: :open, granted: granted, lease: %{expires_at: until}} = seat when until > granted <- state.seats[id],
         {:ok, grant, expires_at} <- grant(state, seat) do
      state |> put_in([:seats, id, :granted], expires_at) |> ask({:renew, id, grant}, {:renew, id, granted})
    else
      _ -> state
    end
  end

  ## The SFU

  defp ask(state, request, label),
    do: %{state | requests: VoiceSfu.ask(request, label, state.requests)}

  defp answered({:open, id, _}, {:ok, %{sdp: sdp}}, state) do
    seat = %{state.seats[id] | stage: :open, offer: nil}
    tell(seat, {:answer, sdp})
    put_in(state.seats[id], seat) |> tell_sfu(id) |> extend(id)
  end

  # A grant from the same millisecond as the last end of a community, or from
  # before it, is refused although the seat was never open. The next one counts.
  defp answered({:open, id, 1}, {:error, {:refused, :ended}}, state), do: open(state, id, 2)

  defp answered({:restart, id, offer}, {:ok, sdp}, state) do
    case state.seats[id] do
      %{offer: ^offer} = seat ->
        tell(seat, {:answer, sdp})
        put_in(state.seats[id].offer, nil)

      _ ->
        state
    end
  end

  defp answered(_, result, state) when result == :ok or elem(result, 0) == :ok, do: state

  # Without a connection the audio goes on for a while. `VoiceSfu` keeps the flags
  # and says when a seat is lost. A client without an answer comes back.
  defp answered({:renew, id, granted}, {:error, :unavailable}, state) do
    Process.send_after(self(), {:extend, id}, @retry)
    put_in(state.seats[id].granted, granted)
  end

  defp answered(label, {:error, :unavailable}, state) when elem(label, 0) in [:set, :restart], do: state

  # The client's fault, not the host's.
  defp answered(label, {:error, why}, state) when why in [:offer, {:refused, :offer}],
    do: end_seat(state, elem(label, 1), :protocol)

  defp answered(label, {:error, {:refused, :limit}}, state), do: end_seat(state, elem(label, 1), :full)
  defp answered(label, {:error, _}, state), do: end_seat(state, elem(label, 1), :unavailable)

  defp sfu({:closed, id, :expired}, state), do: end_seat(state, id, ending(:expired, state.seats[id]))
  defp sfu({:closed, id, _}, state), do: end_seat(state, id, :unavailable)
  defp sfu(_, state), do: state

  ## Ending

  # A lease that ends together with its member session has only expired.
  defp ending(:expired, %{lease: %{expires_at: until, session_expires: until}}), do: :session
  defp ending(reason, _), do: reason

  # The end of the lease is what closes the seat at the SFU.
  defp end_seat(state, id, reason) do
    with %{^id => %{lease: lease}} <- state.seats, do: VoiceLeases.give_up(state.scope, lease.token)
    drop_seat(state, id, reason)
  end

  # Without a reason the client is told nothing, because it already knows.
  defp drop_seat(state, id, _) when not is_map_key(state.seats, id), do: state

  defp drop_seat(state, id, reason) do
    {seat, seats} = Map.pop!(state.seats, id)
    Process.demonitor(elem(seat.socket, 1), [:flush])
    if reason, do: tell(seat, {:closed, reason})
    %{state | seats: seats, members: Map.delete(state.members, seat.lease.member)}
  end

  defp tell(%{socket: {pid, _}}, message), do: send(pid, {:voice, message})

  defp now, do: System.monotonic_time(:millisecond)
  defp wall, do: System.system_time(:millisecond)
end
