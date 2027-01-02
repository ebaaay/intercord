defmodule Intercord.Gateway.VoiceCalls do
  @moduledoc """
  The calls of this community: who has which seat, and what each client is told.

  A seat belongs to one lease. `VoiceLeases` says when it has ended, and `VoiceSfu`
  carries the audio. This process joins the two. It decides nothing about rights and
  never waits for the SFU or the worker, so a slow one holds up no other call.

  Each client has a process that owns its seat and calls the functions below. It
  receives `{:voice, message}` with one of these messages:

  - `{:answer, sdp, view}`: the SFU has answered the offer. `view` is the room for the
    first offer, and `nil` for a later one and for a picture
  - `:changed`: ask for `view/1` soon. No second one follows before that, so a slow
    client has no queue here
  - `{:closed, reason}`: the seat has ended, with a reason of `docs/voice-chat.md`

  A view is `%{people: %{member => %{muted, deafened, slot, camera, screen}}, speaking: [member]}`.
  It leaves out a speaker whose slot is not known yet. The last two say who shows a picture.
  In a stage it also has `floor`, as `VoiceFloor.view/2` returns it.

  A camera or screen, sent or watched, has a seat and a client process of its own, with
  the same life as a voice seat. Its client learns nothing about the room. `VoiceLeases`
  ends it together with the seat that it depends on.

  A seat outlives its client process for ten seconds if it has had its first answer.
  The audio uses another connection, and the client comes back with the token that
  each `ready` of the seat has. A client process that leaves `:changed` without a
  `view/1` for too long is killed: its reader is too slow. That is a lost client too.
  """

  use GenServer

  alias Intercord.Gateway.{VoiceFloor, VoiceGrant, VoiceLeases, VoiceResume, VoiceSfu, VoiceTurn}

  # All calls share one queue to the SFU, so a client may not fill it with offers.
  @offer_gap 5_000
  # The SFU drops the connection when too many answers wait there to be read. So no
  # more than this many offers are on their way at once, and the others wait here.
  @offers_at_once 8
  # A seat without its first offer keeps a place from somebody else.
  @first_offer 10_000
  @hold 10_000
  # Joins, and apart from them resumes: this many at once, then one each time.
  @budget 10
  @refill 6_000
  # An update may wait for two seconds. The socket asks for one every 250 ms.
  @slow 2_250
  @pace 500
  # A new seat needs a sign-in that lasts longer than its first answers take.
  @least_session 2_000
  # How long to wait before a renewal is sent again that found no connection.
  @retry 1_000
  # Steps on a stage: a hand, an invitation. A moderator may have many to decide about.
  @steps {20, 1_000}
  # A relay ID stays with its member for longer than a relay can stay open.
  # Otherwise a member got past the limit for each ID by joining again and again.
  @relay_memory 900_000
  @sweep 60_000

  @doc """
  `config` has the origin, community and key of the community, and `turn` is from
  `VoiceTurn.load/1`. Tests give their stand-ins more time with `slow_ms`.
  """
  def start_link(options), do: GenServer.start_link(__MODULE__, Map.new(options), name: __MODULE__)

  @doc """
  Take the seat that the worker has just authorized for the client process `pid`.

  `reservation` is from `VoiceLeases.reserve/3` before the worker was asked, and `seat`
  what `VoiceLeases.admit/3` takes. `options` has `muted`, `deafened`, `takeover`,
  `session`, which is the digest of the bearer, and `resume`, which is `false` or a
  token. Returns one of these:

  - `{:ok, lease, ready}`: a new seat
  - `{:resumed, lease, ready, view}`: the seat goes on, and its earlier client is told
    `replaced` if it is still there
  - `{:error, :refused}`: end the connection without a word. The member's seat goes on
  - `{:error, reason}`: with a reason of `docs/voice-chat.md`
  """
  def enter(reservation, seat, options, pid \\ self()), do: call({:enter, reservation, seat, options, pid})

  @doc """
  What `spend/2` and `seat?/1` take: a member has one seat in each place. `seat` has the
  `member`, and for a picture also `source` and `seat`. Voice is the member alone.
  """
  def place(%{member: member, source: source, seat: seat}) when source != nil, do: {member, source, seat}
  def place(%{member: member}), do: member

  @doc """
  Count one `:join` or `:resume` for a place. Call it before the worker is asked.
  Returns `:ok`, or an error as `enter/4` does. `:step` counts one step on a stage for
  the digest of a bearer.
  """
  def spend(kind, place) when kind in [:join, :resume, :step], do: call({:spend, kind, place})

  @doc "Whether the member has a seat there that still runs. An attempt that fails may not end it."
  def seat?(place), do: call({:seat?, place}) == true

  @doc "The lease of the seat was renewed. Returns the next `ready`."
  def renewed(lease, pid \\ self()), do: call({:renewed, lease, pid})

  @doc "What the client of this process should know now."
  def view(seat_id), do: call({:view, seat_id, self()})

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
  def init(%{config: config, turn: turn} = options) do
    scope = {config.origin, config.community}

    # Seats of an earlier process have no owner any more.
    with {:ok, sfu} <- VoiceSfu.subscribe(),
         {:ok, _, leases} <- VoiceLeases.subscribe(scope),
         :ok <- VoiceLeases.cancel_authority(scope) do
      Process.send_after(self(), :sweep, @sweep)
      Process.send_after(self(), :pace, @pace)

      {:ok,
       %{
         config: config,
         turn: turn,
         slow_ms: Map.get(options, :slow_ms, @slow),
         scope: scope,
         # Without one of them every seat has ended.
         needs: [Process.monitor(sfu), Process.monitor(leases)],
         seats: %{},
         # The seat in each place, see `place/1`.
         members: %{},
         # The slot in which a listener hears a speaker, by their seat IDs.
         slots: %{},
         # What `VoiceFloor.view/2` says of each stage.
         floors: %{},
         # The relay ID of each member, and when it was last used.
         relays: %{},
         # When each budget is full again, which says everything about it.
         budgets: %{},
         # Offers that wait for their turn, and how many the SFU has now.
         line: :queue.new(),
         offers: 0,
         requests: :gen_server.reqids_new()
       }}
    else
      _ -> {:stop, :voice_unavailable}
    end
  end

  ## From clients

  @impl true
  def handle_call({:spend, kind, place}, _from, state) do
    case count(state, budget(kind, place)) do
      {true, state} -> {:reply, :ok, state}
      {false, state} -> {:reply, {:error, if(kind == :resume and runs?(state, place), do: :refused, else: :unavailable)}, state}
    end
  end

  def handle_call({:seat?, place}, _from, state), do: {:reply, runs?(state, place), state}

  def handle_call({:enter, reservation, seat, %{resume: token} = options, pid}, from, state) when token != false do
    id = state.members[place(seat)]

    case resume(state, id, seat, options) do
      :admit ->
        # The time of the earlier seat is over, even if the message that says so is
        # not read yet. So this is a join, and counts as one.
        state = end_seat(state, id, :expired)

        case count(state, budget(:join, place(seat))) do
          {true, state} ->
            handle_call({:enter, reservation, seat, %{options | resume: false}, pid}, from, state)

          {false, state} ->
            VoiceLeases.release(reservation)
            {:reply, {:error, :unavailable}, state}
        end

      decision ->
        VoiceLeases.release(reservation)

        with :resume <- decision, {:ok, ready, state} <- ready(state, state.seats[id].lease, true) do
          state = move(state, id, pid, Map.take(options, [:muted, :deafened]))
          {:reply, {:resumed, state.seats[id].lease, ready, view_for(state, id)}, state}
        else
          :replaced -> {:reply, {:error, :replaced}, state}
          _ -> {:reply, {:error, :refused}, state}
        end
    end
  end

  def handle_call({:enter, reservation, seat, options, pid}, _from, state) do
    seat = Map.put(seat, :takeover, options.takeover)

    with true <- seat.session_expires - wall() > @least_session,
         :ok <- needed(state, seat),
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

  def handle_call({:view, id, pid}, _from, state) do
    if owns?(state, id, pid) and state.seats[id].stage == :open and not picture?(state.seats[id]),
      do: {:reply, {:ok, view_of(state, id)}, put_in(state.seats[id].told, nil)},
      else: {:reply, {:error, :unavailable}, state}
  end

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

  def handle_info({:voice_floor, channel, view}, state) do
    nothing = VoiceFloor.view(VoiceFloor.new(), nil)
    floors = if view == nothing, do: Map.delete(state.floors, channel), else: Map.put(state.floors, channel, view)
    {:noreply, tell_room(%{state | floors: floors}, channel)}
  end

  def handle_info({:voice_sfu, event}, state), do: {:noreply, sfu(event, state)}
  def handle_info({:extend, id}, state), do: {:noreply, extend(state, id)}

  def handle_info({:no_offer, id}, state),
    do: {:noreply, if(match?(%{^id => %{stage: :new}}, state.seats), do: end_seat(state, id, :protocol), else: state)}

  def handle_info({:held, id, ref}, state),
    do: {:noreply, if(match?(%{^id => %{socket: {nil, ^ref}}}, state.seats), do: end_seat(state, id, :unavailable), else: state)}

  # It may hang in a write to its socket, so nothing gentler reaches it.
  def handle_info(:pace, state) do
    Process.send_after(self(), :pace, @pace)
    late = now() - state.slow_ms
    for {_, %{told: told, socket: {pid, _}}} <- state.seats, is_pid(pid), told != nil, told < late, do: Process.exit(pid, :kill)
    {:noreply, state}
  end

  def handle_info(:sweep, state) do
    Process.send_after(self(), :sweep, @sweep)
    now = now()
    old = now - @relay_memory
    keep = fn {member, {_, used}} -> is_map_key(state.members, member) or used > old end
    budgets = Map.filter(state.budgets, fn {_, full_at} -> full_at > now end)
    {:noreply, %{state | relays: Map.filter(state.relays, keep), budgets: budgets}}
  end

  def handle_info({:DOWN, ref, :process, pid, _} = message, state) do
    cond do
      ref in state.needs -> {:stop, {:shutdown, :voice_stopped}, state}
      found = Enum.find(state.seats, fn {_, seat} -> seat.socket == {pid, ref} end) -> {:noreply, detach(state, elem(found, 0))}
      true -> receive_answer(message, state)
    end
  end

  def handle_info(message, state), do: receive_answer(message, state)

  defp receive_answer(message, state) do
    case :gen_server.check_response(message, state.requests, true) do
      {{:reply, result}, label, requests} ->
        offer? = elem(label, 0) in [:open, :restart]
        state = %{state | requests: requests, offers: state.offers - if(offer?, do: 1, else: 0)}
        # A seat can end while the SFU is still busy with it.
        state = if is_map_key(state.seats, elem(label, 1)), do: answered(label, result, state), else: state
        {:noreply, next_offer(state)}

      _ ->
        {:noreply, state}
    end
  end

  ## Entering

  defp refusal({:error, :revoked}), do: :authority
  defp refusal({:error, reason}) when reason in [:replaced, :full, :denied], do: reason
  # What the picture needs has just ended, so this is as if it had come a moment later.
  defp refusal({:error, reason}) when reason in [:no_call, :no_picture], do: :leave
  defp refusal({:error, :lost}), do: :lost
  defp refusal(_), do: :unavailable

  # The SFU knows a seat only when it has opened it. `VoiceLeases` checks the rest.
  defp needed(state, %{source: source, member: member, channel: channel, seat: seat}) do
    opening? = fn {_, other} -> other.stage != :open and other.lease.channel == channel and sends?(other, source) end

    cond do
      not match?(%{stage: :open}, state.seats[state.members[member]]) -> {:error, :no_call}
      # It is about to be there.
      seat == "watch" and Enum.any?(state.seats, opening?) -> {:error, :lost}
      true -> :ok
    end
  end

  defp needed(_, _), do: :ok

  defp picture?(%{lease: lease}), do: is_map_key(lease, :source)
  defp sends?(%{lease: lease}, source), do: lease.seat == "send" and lease.source == source

  # Pictures have one of their own, so that they cannot keep a member from a call.
  defp budget(kind, {member, _, _}), do: {{kind, :picture}, member}
  defp budget(kind, member), do: {kind, member}

  defp add_seat(state, lease, options, pid) do
    old = state.seats[state.members[place(lease)]]

    # In the same room the others go on seeing the earlier seat until the new one
    # has audio, so nobody is told that the member left.
    before =
      if old && not picture?(old) && old.lease.channel == lease.channel do
        if old.stage == :open, do: Map.take(old, [:muted, :deafened, :lease]), else: old.before
      end

    state = if old, do: drop_seat(state, old.lease.seat_id, :replaced, before), else: state

    Process.send_after(self(), {:no_offer, lease.seat_id}, @first_offer)

    seat = %{
      lease: lease,
      # Names this call to its own client, which needs it to come back.
      token: Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false),
      muted: options.muted,
      deafened: options.deafened,
      socket: {pid, Process.monitor(pid)},
      # The end of the wait for a client that is gone.
      hold_until: nil,
      # :new until the first offer, :opening until the SFU has answered it
      stage: :new,
      before: before,
      # What the SFU knows: the flags, and the end of the grant.
      sent: nil,
      granted: nil,
      # The offer that waits for its answer, and the time of the last one.
      offer: nil,
      offered_at: nil,
      speaking: false,
      # Since when the client knows of a change and has not asked for it.
      told: nil
    }

    %{
      state
      | seats: Map.put(state.seats, lease.seat_id, seat),
        members: Map.put(state.members, place(lease), lease.seat_id)
    }
  end

  defp ready(state, lease, resumed) do
    {relay, _} = state.relays[lease.member] || {VoiceTurn.new_relay_id(), nil}
    remaining = min(lease.expires_at - wall(), 60_000)

    with true <- remaining > 0,
         {:ok, turn} <- VoiceTurn.issue(state.turn, lease, relay) do
      token = state.seats[lease.seat_id].token
      ready = %{expires_in_ms: remaining, resumed: resumed, resume_token: token, turn: turn}
      {:ok, ready, put_in(state.relays[lease.member], {relay, now()})}
    else
      _ -> :error
    end
  end

  # The time at which the budget is full again is all there is to remember.
  defp count(state, key) do
    now = now()
    {budget, refill} = if match?({:step, _}, key), do: @steps, else: {@budget, @refill}
    full_at = max(Map.get(state.budgets, key, now), now) + refill

    if full_at - now <= budget * refill,
      do: {true, put_in(state.budgets[key], full_at)},
      else: {false, state}
  end

  ## Resuming

  defp runs?(state, place) do
    case state.seats[state.members[place]] do
      nil -> false
      seat -> seat.lease.expires_at > wall() and (seat.hold_until == nil or seat.hold_until > wall())
    end
  end

  defp resume(_, nil, _, _), do: :admit

  defp resume(state, id, wanted, options) do
    %{lease: lease} = seat = state.seats[id]

    held = %{
      session: lease.session,
      member: lease.member,
      generation: lease.generation,
      channel_id: lease.channel,
      seat: lease.seat,
      token: seat.token,
      answered: seat.stage == :open,
      lease_until: lease.expires_at,
      hold_until: seat.hold_until
    }

    # The lease keeps the first digest of its sign-in, and only the lease process
    # knows whether the bearer belongs to it.
    session =
      case VoiceLeases.lookup(state.scope, lease.token, options.session) do
        {:ok, %{session: session}} -> session
        {:error, :expired} -> nil
        _ -> :unknown
      end

    request =
      wanted
      |> Map.take([:member, :generation, :seat])
      |> Map.merge(%{session: session, channel_id: wanted.channel, token: options.resume, bearer_until: wanted.session_expires})

    if session == :unknown, do: :refuse, else: VoiceResume.decision(held, request, wall())
  end

  # The audio goes on without a client, once there is any.
  defp detach(state, id) do
    case state.seats[id] do
      %{stage: :open, socket: {_, ref}} = seat ->
        Process.send_after(self(), {:held, id, ref}, @hold)
        put_in(state.seats[id], %{seat | socket: {nil, ref}, hold_until: wall() + @hold})

      _ ->
        end_seat(state, id, nil)
    end
  end

  # In one step, so nobody sees the seat without an owner. Whatever still comes from
  # the earlier client, or answers it, no longer matters.
  defp move(state, id, pid, flags) do
    seat = state.seats[id]
    Process.demonitor(elem(seat.socket, 1), [:flush])
    tell(seat, {:closed, :replaced})
    alone = %{seat | socket: {nil, nil}, offer: nil, offered_at: nil, hold_until: nil, told: nil}
    state = state |> put_in([:seats, id], alone) |> set_flags(id, flags)
    put_in(state.seats[id].socket, {pid, Process.monitor(pid)})
  end

  ## Changing

  defp owns?(state, id, pid), do: match?(%{^id => %{socket: {^pid, _}}}, state.seats)

  defp offered(state, id, sdp) do
    seat = state.seats[id]

    cond do
      seat.offer != nil or (seat.offered_at && now() - seat.offered_at < @offer_gap) ->
        end_seat(state, id, :protocol)

      seat.stage == :new ->
        state = put_in(state.seats[id], %{seat | stage: :opening, offer: sdp, offered_at: now()})
        line_up(state, {:open, id, 1})

      true ->
        offer = make_ref()
        state = put_in(state.seats[id], %{seat | offer: offer, offered_at: now()})
        line_up(state, {:restart, id, offer, sdp})
    end
  end

  defp line_up(state, offer), do: next_offer(%{state | line: :queue.in(offer, state.line)})

  defp next_offer(%{offers: offers} = state) when offers >= @offers_at_once, do: state

  defp next_offer(state) do
    case :queue.out(state.line) do
      {{:value, offer}, line} -> next_offer(send_offer(offer, %{state | line: line}))
      {:empty, _} -> state
    end
  end

  # Its seat may have ended while it waited, or moved to another client.
  defp send_offer({:open, id, attempt}, state) when is_map_key(state.seats, id), do: open(state, id, attempt)

  defp send_offer({:restart, id, offer, sdp}, state) do
    if match?(%{^id => %{offer: ^offer}}, state.seats),
      do: %{state | offers: state.offers + 1} |> ask({:restart, id, sdp}, {:restart, id, offer}),
      else: state
  end

  defp send_offer(_, state), do: state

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

      %{state | offers: state.offers + 1}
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
    changed = Map.merge(seat, flags)
    state = put_in(state.seats[id], changed)
    if seat.stage == :open and changed != seat, do: state |> tell_sfu(id) |> tell_room(seat.lease.channel), else: state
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

  defp answered({:open, id, _}, {:ok, %{sdp: sdp, hears: hears, heard_by: heard_by}}, state) do
    pairs = for(%{seat_id: speaker, slot: slot} <- hears, do: {{id, speaker}, slot}) ++
              for(%{seat_id: listener, slot: slot} <- heard_by, do: {{listener, id}, slot})

    state = Enum.reduce(pairs, state, &place/2)
    seat = state.seats[id]
    state = forget_slots(state, before_id(seat))
    seat = %{seat | stage: :open, before: nil, offer: nil}
    state = put_in(state.seats[id], seat) |> tell_sfu(id) |> extend(id)
    tell(seat, {:answer, sdp, view_for(state, id)})
    tell_room(state, seat.lease.channel, id)
  end

  # A grant from the same millisecond as the last end of a community, or from
  # before it, is refused although the seat was never open. The next one counts.
  defp answered({:open, id, 1}, {:error, {:refused, :ended}}, state), do: line_up(state, {:open, id, 2})

  defp answered({:restart, id, offer}, {:ok, sdp}, state) do
    case state.seats[id] do
      %{offer: ^offer} = seat ->
        tell(seat, {:answer, sdp, nil})
        put_in(state.seats[id].offer, nil)

      _ ->
        state
    end
  end

  # A client that has come back does not know of this offer any more.
  defp answered({:restart, id, offer}, {:error, _}, %{seats: seats} = state)
       when :erlang.map_get(:offer, :erlang.map_get(id, seats)) != offer,
       do: state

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

  # The voice seat or the sender ended meanwhile.
  defp answered({:open, id, _}, {:error, {:refused, :unknown}}, state),
    do: end_seat(state, id, if(picture?(state.seats[id]), do: :leave, else: :unavailable))

  defp answered(label, {:error, {:refused, :limit}}, state), do: end_seat(state, elem(label, 1), :full)
  defp answered(label, {:error, _}, state), do: end_seat(state, elem(label, 1), :unavailable)

  defp sfu({:speaking, id, speaking}, state) do
    case state.seats do
      %{^id => %{speaking: known} = seat} when known != speaking ->
        put_in(state.seats[id].speaking, speaking) |> tell_room(seat.lease.channel)

      _ ->
        state
    end
  end

  defp sfu({:slot, listener, speaker, slot}, state) do
    placed = place({{listener, speaker}, slot}, state)
    if placed == state, do: state, else: tell_change(placed, listener)
  end

  defp sfu({:closed, id, :expired}, state), do: end_seat(state, id, ending(:expired, state.seats[id]))
  defp sfu({:closed, id, _}, state), do: end_seat(state, id, :unavailable)
  defp sfu(_, state), do: state

  # One of the two can have ended after the SFU wrote this.
  defp place({{listener, speaker} = pair, slot}, state) do
    if is_map_key(state.seats, listener) and is_map_key(state.seats, speaker),
      do: put_in(state.slots[pair], slot),
      else: state
  end

  ## Ending

  # A lease that ends together with its member session has only expired.
  defp ending(:expired, %{lease: %{expires_at: until, session_expires: until}}), do: :session
  defp ending(reason, _), do: reason

  # The end of the lease is what closes the seat at the SFU, and the seats that depend on it.
  defp end_seat(state, id, reason) do
    with %{^id => %{lease: lease}} <- state.seats, do: VoiceLeases.give_up(state.scope, lease.token, reason || :leave)
    drop_seat(state, id, reason)
  end

  # `before` is what the others go on seeing. Without a reason the client is told
  # nothing, because it already knows.
  defp drop_seat(state, id, reason, before \\ nil)
  defp drop_seat(state, id, _, _) when not is_map_key(state.seats, id), do: state

  defp drop_seat(state, id, reason, before) do
    {seat, seats} = Map.pop!(state.seats, id)
    Process.demonitor(elem(seat.socket, 1), [:flush])
    if reason, do: tell(seat, {:closed, reason})
    state = %{state | seats: seats, members: Map.delete(state.members, place(seat.lease))}
    # The slots of a seat that the others still see go with its successor.
    state = if before, do: state, else: state |> forget_slots(id) |> forget_slots(before_id(seat))
    tell_room(state, seat.lease.channel)
  end

  defp before_id(%{before: %{lease: lease}}), do: lease.seat_id
  defp before_id(_), do: nil

  defp forget_slots(state, id),
    do: %{state | slots: Map.reject(state.slots, fn {{listener, speaker}, _} -> id in [listener, speaker] end)}

  ## What clients know

  defp tell(%{socket: {pid, _}}, message) when is_pid(pid), do: send(pid, {:voice, message})
  defp tell(_, _), do: :ok

  defp tell_room(state, channel, except \\ nil) do
    for({id, seat} <- state.seats, seat.lease.channel == channel, id != except, not picture?(seat), do: id)
    |> Enum.reduce(state, &tell_change(&2, &1))
  end

  defp tell_change(state, id) do
    case state.seats[id] do
      %{stage: :open, told: nil, socket: {pid, _}} = seat when is_pid(pid) ->
        tell(seat, :changed)
        put_in(state.seats[id].told, now())

      _ ->
        state
    end
  end

  defp view_for(state, id), do: if(picture?(state.seats[id]), do: nil, else: view_of(state, id))

  defp view_of(state, id) do
    channel = state.seats[id].lease.channel
    {pictures, room} = for({_, seat} <- state.seats, seat.lease.channel == channel, do: seat) |> Enum.split_with(&picture?/1)
    open = for %{stage: :open} = seat <- room, entry = entry(state, id, seat, seat.lease), do: entry

    # The earlier seat of somebody who is joining again. Its slot may already carry
    # another person.
    taken = for {_, %{slot: slot}} <- open, slot != nil, do: slot

    waiting =
      for %{stage: stage, before: %{lease: lease} = before} when stage != :open <- room,
          {member, entry} <- [entry(state, id, before, lease)],
          do: {member, if(entry.slot in taken, do: %{entry | slot: nil}, else: entry)}

    shows = for %{stage: :open, lease: %{seat: "send"} = lease} <- pictures, do: {lease.member, lease.source}
    show = fn {member, entry} -> {member, Map.merge(entry, %{camera: {member, "camera"} in shows, screen: {member, "screen"} in shows})} end
    people = Map.new(open ++ waiting, show)
    speaking = for %{stage: :open, speaking: true, lease: %{member: member}} <- room, is_map_key(people, member), do: member
    view = %{people: people, speaking: Enum.sort(speaking)}

    if is_map_key(state.seats[id].lease, :stage),
      do: Map.put(view, :floor, Map.get(state.floors, channel) || VoiceFloor.view(VoiceFloor.new(), nil)),
      else: view
  end

  defp entry(state, id, flags, lease) do
    slot = state.slots[{id, lease.seat_id}]

    if lease.seat == "listen" or lease.seat_id == id or slot != nil,
      do: {lease.member, %{muted: flags.muted, deafened: flags.deafened, slot: slot}}
  end

  defp now, do: System.monotonic_time(:millisecond)
  defp wall, do: System.system_time(:millisecond)
end
