defmodule Intercord.Gateway.VoiceSocket do
  @moduledoc """
  A member's voice signaling, as `docs/voice-chat.md` defines it. One connection
  carries one seat.

  This process keeps the order of one connection. Its limits follow.
  `VoiceCalls` has the seat and `VoiceLeases` its end, and both outlive this process.
  A connection that is lost leaves the seat to them, so the client can resume it.
  Everything else that ends the connection ends the seat first.

  The worker is asked from a process of its own. So a slow one holds up neither a
  kick nor the audio.

  After the join this process knows its member by the ID of their sign-in and keeps
  nothing of the bearer. The client renews the bearer during a long call, and using an
  old one would end the sign-in.
  """

  @behaviour WebSock

  alias Intercord.Gateway.{LiveFrames, VoiceAdmission, VoiceCalls, VoiceLeases, VoiceSignal}

  @join_ms 5_000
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

      {:ok,
       Map.merge(who, %{
         # :waiting for the join, :joining until the seat is there, then :seated
         stage: :waiting,
         received: 0,
         sent: 0,
         join: nil,
         reservation: nil,
         # The monitor of the question to the worker.
         asking: nil,
         calls: nil,
         lease: nil,
         # What the client knows of its room.
         people: %{},
         speaking: []
       })}
    else
      LiveFrames.close(nil)
    end
  end

  ## From the client

  @impl true
  def handle_in({data, opcode: :text}, state) do
    case VoiceSignal.decode(data, :client, state.received + 1) do
      {:ok, signal} -> receive_signal(signal, %{state | received: state.received + 1})
      _ -> fail(state, :protocol)
    end
  end

  def handle_in(_, state), do: fail(state, :protocol)

  defp receive_signal(%{"type" => "join"} = join, %{stage: :waiting} = state), do: join(join, state)
  defp receive_signal(%{"type" => type}, %{stage: stage} = state) when type == "join" or stage != :seated, do: fail(state, :protocol)
  defp receive_signal(%{"type" => "leave"}, state), do: fail(state, :leave)

  defp receive_signal(%{"type" => "offer", "sdp" => sdp}, state) do
    VoiceCalls.offer(state.lease.seat_id, sdp)
    {:ok, state}
  end

  defp receive_signal(%{"type" => "mute", "muted" => value}, state), do: flag(state, :muted, value)
  defp receive_signal(%{"type" => "deafen", "deafened" => value}, state), do: flag(state, :deafened, value)

  # The SFU answers only what comes from the relay, so it needs no candidate. A seat
  # that is not renewed ends within a minute.
  defp receive_signal(%{"type" => type}, state) when type in ["candidate", "renew"], do: {:ok, state}

  defp flag(state, flag, value) do
    VoiceCalls.flag(state.lease.seat_id, flag, value)
    {:ok, state}
  end

  ## Joining

  defp join(join, state) do
    kind = if join["resume"], do: :resume, else: :join
    state = %{state | stage: :joining, join: join, calls: Process.monitor(VoiceCalls)}

    with :ok <- VoiceCalls.spend(kind, state.member),
         # A change of rights while the worker answers removes the reservation.
         {:ok, reservation} <- VoiceLeases.reserve(state.scope, state.session) do
      {:ok, ask(%{state | reservation: reservation}, join["channel_id"], join["seat"])}
    else
      {:error, :refused} -> close(state)
      _ -> fail(state, :unavailable)
    end
  end

  defp joined({:ok, %{member: member} = seat}, %{member: member, join: join} = state) do
    options = %{
      muted: join["muted"],
      deafened: join["deafened"],
      takeover: join["takeover"],
      resume: join["resume"],
      session: state.session
    }

    entered = VoiceCalls.enter(state.reservation, seat, options)
    state = %{state | reservation: nil}

    case entered do
      {:ok, lease, ready} -> push([{"ready", ready}], seated(state, lease))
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
    lease = Map.take(lease, [:token, :seat_id, :member, :generation, :channel, :seat])
    %{Map.delete(state, :session) | stage: :seated, join: nil, lease: lease}
  end

  # The reason of its exit is the answer.
  defp ask(%{sign_in: sign_in} = state, channel, seat) do
    {_, monitor} = spawn_monitor(fn -> exit({:shutdown, {:answer, VoiceAdmission.authorize(sign_in, channel, seat)}}) end)
    %{state | asking: monitor}
  end

  ## From everyone else

  @impl true
  def handle_info({:DOWN, monitor, _, _, reason}, %{asking: monitor} = state) do
    answer = with {:shutdown, {:answer, answer}} <- reason, do: answer
    joined(answer, %{state | asking: nil})
  end

  # Every seat has ended with it, and nobody else would tell the client.
  def handle_info({:DOWN, calls, _, _, _}, %{calls: calls} = state), do: fail(state, :unavailable)

  def handle_info({:voice, {:closed, reason}}, state), do: close(state, reason)
  def handle_info({:voice, {:answer, sdp, nil}}, state), do: push([{"answer", %{sdp: sdp}}], state)
  def handle_info({:voice, {:answer, sdp, view}}, state), do: update([{"answer", %{sdp: sdp}}], view, :changes, state)

  def handle_info({:voice, :changed}, state) do
    case VoiceCalls.view(state.lease.seat_id) do
      {:ok, view} -> update([], view, :changes, state)
      # The seat has ended, and the message that says why is on the way.
      _ -> {:ok, state}
    end
  end

  def handle_info(:no_join, %{stage: :waiting} = state), do: fail(state, :protocol)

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
    if (join == nil or join["resume"] != false) and VoiceCalls.seat?(state.member),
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
        {{:text, Jason.encode!(Map.merge(fields, %{version: 1, seq: sent + 1, type: type}))}, sent + 1}
      end)

    {:push, frames, %{state | sent: sent}}
  end

  # After a resume the client starts again with the whole room, and hears who speaks
  # also when nobody does.
  defp update(messages, %{people: people, speaking: speaking}, what, state) do
    left = for {member, _} <- state.people, not is_map_key(people, member), do: member
    set = for {member, entry} <- people, state.people[member] != entry, do: Map.put(entry, :member, member)
    participants = if set ++ left == [], do: [], else: [{"participants", %{set: set, left: left}}]
    speakers = if what == :whole or speaking != state.speaking, do: [{"speaking", %{members: speaking}}], else: []
    state = %{state | people: people, speaking: speaking}

    case messages ++ participants ++ speakers do
      [] -> {:ok, state}
      messages -> push(messages, state)
    end
  end
end
