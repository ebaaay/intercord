defmodule Intercord.Gateway.VoiceSocket do
  @moduledoc """
  A member's voice signaling, as `docs/voice-chat.md` defines it. One connection
  carries one seat.

  This process keeps the order, the limits and the pings of one connection.
  `VoiceCalls` has the seat and `VoiceLeases` its end, and both outlive this process.
  A connection that is lost leaves the seat to them, so the client can resume it.
  Everything else that ends the connection ends the seat first.

  The worker is asked from a process of its own. So a slow one holds up neither a
  kick nor the audio.

  A connection for a camera or screen carries nothing else. It starts with the `join` of
  version 2 that names a `source`, and refuses what belongs to a voice call.

  After the join this process knows its member by the ID of their sign-in and keeps
  nothing of the bearer. The client renews the bearer during a long call, and using an
  old one would end the sign-in.
  """

  @behaviour WebSock

  alias Intercord.Gateway.{LiveFrames, VoiceAdmission, VoiceCalls, VoiceLeases, VoiceSignal}

  @join_ms 5_000
  @ping_ms 10_000
  @silent_ms 15_000
  @update_ms 250
  @renew_gap 10_000
  @max_candidates 32
  # Of messages, and apart from them of pings and pongs: this many at once, then one
  # each time.
  @burst 100
  @refill 100

  # The web server has these names and sentences for a frame that it refuses.
  @bad_frames [:max_frame_size_exceeded, :client_frame_without_mask, :deserialization_failed]

  @doc """
  The options of the upgrade. `max_frame_size` counts the 8 bytes of the frame header
  and single frames only, so the other limit is for messages in parts. `timeout` is
  also how long a closed connection waits for the client's own close.
  """
  def options,
    do: [timeout: 20_000, max_frame_size: 61_448, max_fragmented_message_size: 61_440, compress: false]

  @doc """
  `member` and `sign_in` are from the worker's answer about the bearer, and `session`
  is its digest.
  """
  @impl true
  def init(%{scope: _, member: member, sign_in: _, session: _} = who) do
    if LiveFrames.allow?(member) do
      Process.send_after(self(), :no_join, @join_ms)
      Process.send_after(self(), :ping, @ping_ms)
      Process.send_after(self(), :silent?, @silent_ms)

      {:ok,
       Map.merge(who, %{
         # :waiting for the join, :joining until the seat is there, then :seated
         stage: :waiting,
         received: 0,
         sent: 0,
         heard_at: now(),
         # When each budget is full again.
         budgets: %{messages: now(), controls: now()},
         join: nil,
         # That of the join, and of every message after it.
         version: nil,
         # The place of the seat, see `VoiceCalls.place/1`.
         place: member,
         reservation: nil,
         # The question to the worker: its monitor, and what belongs to the answer.
         asking: nil,
         calls: nil,
         lease: nil,
         renewed_at: nil,
         candidates: 0,
         # What the client knows of its room, and since when.
         people: %{},
         speaking: [],
         # The hands and invitations of a stage, as `VoiceFloor.view/2` has them.
         floor: nil,
         updated_at: nil,
         update_due: false
       })}
    else
      LiveFrames.close(nil)
    end
  end

  ## From the client

  @impl true
  def handle_in({data, opcode: :text}, state) do
    with {:ok, state} <- count(%{state | heard_at: now()}, :messages),
         {:ok, signal} <- VoiceSignal.decode(data, :client, state.received + 1, versions(state)) do
      receive_signal(signal, %{state | received: state.received + 1, version: signal["version"]})
    else
      _ -> fail(state, :protocol)
    end
  end

  def handle_in(_, state), do: fail(state, :protocol)

  defp versions(%{version: nil}), do: [1, 2]
  defp versions(%{version: version}), do: [version]

  # The web server has answered a ping already.
  @impl true
  def handle_control(_, state) do
    case count(%{state | heard_at: now()}, :controls) do
      {:ok, state} -> {:ok, state}
      :error -> fail(state, :protocol)
    end
  end

  defp receive_signal(%{"type" => "join"} = join, %{stage: :waiting} = state), do: join(join, state)
  defp receive_signal(%{"type" => type}, %{stage: stage} = state) when type == "join" or stage != :seated, do: fail(state, :protocol)
  # The decoder does not know for what this connection is.
  defp receive_signal(%{"type" => type}, %{place: {_, _, _}} = state) when type in ["mute", "deafen"], do: fail(state, :protocol)
  defp receive_signal(%{"type" => "leave"}, state), do: fail(state, :leave)

  defp receive_signal(%{"type" => "offer", "sdp" => sdp}, state) do
    VoiceCalls.offer(state.lease.seat_id, sdp)
    {:ok, %{state | candidates: 0}}
  end

  # The SFU answers only what comes from the relay, so it needs none.
  defp receive_signal(%{"type" => "candidate"}, %{candidates: count} = state) when count < @max_candidates,
    do: {:ok, %{state | candidates: count + 1}}

  defp receive_signal(%{"type" => "candidate"}, state), do: fail(state, :protocol)
  defp receive_signal(%{"type" => "mute", "muted" => value}, state), do: flag(state, :muted, value)
  defp receive_signal(%{"type" => "deafen", "deafened" => value}, state), do: flag(state, :deafened, value)

  defp receive_signal(%{"type" => "renew"}, %{renewed_at: at} = state) do
    cond do
      at != nil and now() - at < @renew_gap -> fail(state, :protocol)
      # The answer to the earlier one is still to come.
      state.asking -> {:ok, %{state | renewed_at: now()}}
      true -> {:ok, renew(%{state | renewed_at: now()})}
    end
  end

  defp flag(state, flag, value) do
    VoiceCalls.flag(state.lease.seat_id, flag, value)
    {:ok, state}
  end

  ## Joining

  defp join(join, state) do
    kind = if join["resume"], do: :resume, else: :join
    place = VoiceCalls.place(%{member: state.member, source: join["source"], seat: join["seat"]})
    state = %{state | stage: :joining, join: join, place: place, calls: Process.monitor(VoiceCalls)}

    with :ok <- VoiceCalls.spend(kind, place),
         # A change of rights while the worker answers removes the reservation.
         {:ok, reservation} <- VoiceLeases.reserve(state.scope, state.session) do
      {:ok, ask(%{state | reservation: reservation}, join["channel_id"], wanted(join, state), :join)}
    else
      {:error, :refused} -> close(state)
      _ -> fail(state, :unavailable)
    end
  end

  # Only in a stage somebody has a permission. Without one the worker is asked for
  # `publish`, which it gives in no stage.
  defp wanted(%{"seat" => "publish", "channel_id" => channel}, state) do
    case VoiceLeases.speaks_by(state.scope, channel, state.session, state.member) do
      right when is_binary(right) -> right
      _ -> "publish"
    end
  end

  defp wanted(%{"seat" => seat}, _), do: seat

  defp joined({:ok, %{member: member} = seat}, %{member: member, join: join} = state) do
    seat = if join["source"], do: Map.put(seat, :source, join["source"]), else: seat

    options = %{
      # A picture has neither. It stops when its seat ends.
      muted: join["muted"] == true,
      deafened: join["deafened"] == true,
      takeover: join["takeover"],
      resume: join["resume"],
      session: state.session
    }

    entered = VoiceCalls.enter(state.reservation, seat, options)
    state = %{state | reservation: nil}

    case entered do
      {:ok, lease, ready} -> push([{"ready", ready}], seated(state, lease))
      {:resumed, lease, ready, nil} -> push([{"ready", ready}], seated(state, lease))
      {:resumed, lease, ready, view} -> update([{"ready", ready}], view, :whole, seated(state, lease))
      {:error, :refused} -> close(state)
      {:error, reason} -> close(state, reason)
    end
  end

  defp joined({:error, 401}, state), do: fail(state, :session)
  defp joined({:error, 403}, state), do: fail(state, :denied)
  defp joined(_, state), do: fail(state, :unavailable)

  # Nothing of the bearer stays, and a lease has a digest too.
  defp seated(state, lease) do
    lease = Map.take(lease, [:token, :seat_id, :member, :generation, :channel, :seat, :right])
    %{Map.delete(state, :session) | stage: :seated, join: nil, lease: lease}
  end

  ## Renewing

  defp renew(%{lease: lease} = state) do
    asked_at = System.system_time(:millisecond)

    case VoiceLeases.held(state.scope, lease.token) do
      {:ok, %{stamp: stamp}} -> ask(state, lease.channel, lease[:right] || lease.seat, {:renew, asked_at, stamp})
      # It has ended, and the message that says why is on the way.
      _ -> state
    end
  end

  defp renewed({:ok, admitted}, asked_at, stamp, %{lease: lease} = state) do
    with true <- admitted.member == lease.member and admitted.generation == lease.generation,
         {:ok, lease} <- VoiceLeases.extend(state.scope, lease.token, admitted.session_expires, asked_at, stamp),
         {:ok, ready} <- VoiceCalls.renewed(lease) do
      push([{"ready", ready}], state)
    else
      false -> fail(state, :denied)
      # The worker may have answered before the change, so its answer counts no more.
      {:error, :changed} -> {:ok, renew(state)}
      _ -> {:ok, state}
    end
  end

  defp renewed({:error, 401}, _, _, state), do: fail(state, :session)
  defp renewed({:error, 403}, _, _, state), do: fail(state, :denied)
  # Nobody has decided. The client may ask again until the lease ends.
  defp renewed(_, _, _, state), do: {:ok, state}

  # The reason of its exit is the answer.
  defp ask(%{sign_in: sign_in} = state, channel, seat, purpose) do
    {_, monitor} = spawn_monitor(fn -> exit({:shutdown, {:answer, VoiceAdmission.authorize(sign_in, channel, seat)}}) end)
    %{state | asking: {monitor, purpose}}
  end

  ## From everyone else

  @impl true
  def handle_info({:DOWN, monitor, _, _, reason}, %{asking: {monitor, purpose}} = state) do
    answer = with {:shutdown, {:answer, answer}} <- reason, do: answer
    state = %{state | asking: nil}

    case purpose do
      :join -> joined(answer, state)
      {:renew, asked_at, stamp} -> renewed(answer, asked_at, stamp, state)
    end
  end

  # Every seat has ended with it, and nobody else would tell the client.
  def handle_info({:DOWN, calls, _, _, _}, %{calls: calls} = state), do: fail(state, :unavailable)

  def handle_info({:voice, {:closed, reason}}, state), do: close(state, reason)
  def handle_info({:voice, {:answer, sdp, nil}}, state), do: push([{"answer", %{sdp: sdp}}], state)
  def handle_info({:voice, {:answer, sdp, view}}, state), do: update([{"answer", %{sdp: sdp}}], view, :changes, state)

  def handle_info({:voice, :changed}, %{update_due: true} = state), do: {:ok, state}

  def handle_info({:voice, :changed}, state) do
    Process.send_after(self(), :update, max(0, state.updated_at + @update_ms - now()))
    {:ok, %{state | update_due: true}}
  end

  def handle_info(:update, state) do
    state = %{state | update_due: false}

    case VoiceCalls.view(state.lease.seat_id) do
      {:ok, view} -> update([], view, :changes, state)
      # The seat has ended, and the message that says why is on the way.
      _ -> {:ok, state}
    end
  end

  def handle_info(:no_join, %{stage: :waiting} = state), do: fail(state, :protocol)

  def handle_info(:ping, state) do
    Process.send_after(self(), :ping, @ping_ms)
    {:push, [{:ping, ""}], state}
  end

  def handle_info(:silent?, state) do
    case state.heard_at + @silent_ms - now() do
      # Without waiting for a close from the client, because the hold starts when this
      # process has ended.
      over when over <= 0 ->
        {:stop, {:shutdown, :lost}, 1001, state}

      left ->
        Process.send_after(self(), :silent?, left)
        {:ok, state}
    end
  end

  def handle_info(_, state), do: {:ok, state}

  ## Ending

  # The web server has refused a frame: too large, or not of the protocol. That is not
  # a lost connection, so nothing is held.
  @impl true
  def terminate({:error, reason}, %{stage: :seated} = state) when is_binary(reason) or reason in @bad_frames,
    do: VoiceCalls.finish(state.lease.seat_id)

  def terminate(_, %{reservation: reservation}) when reservation != nil, do: VoiceLeases.release(reservation)
  def terminate(_, _), do: :ok

  # This connection is over. Its own seat ends with it. An attempt to join ends no other
  # seat, and a client that may have wanted to resume gets no reason while it can try again.
  defp fail(%{stage: :seated} = state, reason) do
    VoiceCalls.finish(state.lease.seat_id)
    close(state, reason)
  end

  defp fail(%{join: join} = state, reason) do
    if (join == nil or join["resume"] != false) and VoiceCalls.seat?(state.place),
      do: close(state),
      else: close(state, reason)
  end

  defp close(state), do: {:stop, :normal, 1013, state}

  defp close(state, reason) do
    {:push, frames, state} = push([{"closed", %{reason: reason}}], state)
    {:stop, :normal, 1000, frames, state}
  end

  ## To the client

  defp push(messages, state) do
    {frames, sent} =
      Enum.map_reduce(messages, state.sent, fn {type, fields}, sent ->
        {{:text, Jason.encode!(Map.merge(fields, %{version: state.version || 1, seq: sent + 1, type: type}))}, sent + 1}
      end)

    {:push, frames, %{state | sent: sent}}
  end

  # After a resume the client starts again with the whole room, and hears who speaks
  # also when nobody does.
  defp update(messages, %{people: people, speaking: speaking} = view, what, state) do
    # Version 1 knows no pictures.
    people = if state.version == 2, do: people, else: Map.new(people, fn {member, entry} -> {member, Map.drop(entry, [:camera, :screen])} end)
    left = for {member, _} <- state.people, not is_map_key(people, member), do: member
    set = for {member, entry} <- people, state.people[member] != entry, do: Map.put(entry, :member, member)
    participants = if set ++ left == [], do: [], else: [{"participants", %{set: set, left: left}}]
    speakers = if what == :whole or speaking != state.speaking, do: [{"speaking", %{members: speaking}}], else: []
    # Nobody else gets this message, so a client from before stages never sees it.
    floor = if Map.get(view, :floor) not in [nil, state.floor], do: [{"stage", view.floor}], else: []
    state = %{state | people: people, speaking: speaking, floor: view[:floor], updated_at: now()}

    case messages ++ participants ++ speakers ++ floor do
      [] -> {:ok, state}
      messages -> push(messages, state)
    end
  end

  # The time at which the budget is full again is all there is to remember.
  defp count(state, kind) do
    now = now()
    full_at = max(state.budgets[kind], now) + @refill
    if full_at - now <= @burst * @refill, do: {:ok, put_in(state.budgets[kind], full_at)}, else: :error
  end

  defp now, do: System.monotonic_time(:millisecond)
end
