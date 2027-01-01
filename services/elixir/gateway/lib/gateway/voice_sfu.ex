defmodule Intercord.Gateway.VoiceSfu do
  @moduledoc """
  The gateway's one connection to the SFU. `docs/sfu-protocol.md` defines it.

  This process owns the Unix socket. After every connect it first closes the
  community at the SFU except for the seats that are still valid. Until the SFU
  has confirmed that, and whenever the connection is down, callers get
  `{:error, :unavailable}`. That also means that the outcome of a request on its
  way is unknown. The next connect settles it: a seat whose answer never arrived
  is closed.

  The process subscribes to `VoiceLeases` and closes each seat at the SFU when
  its lease ends. `settled/1` waits until the SFU has confirmed that.

  Requests are answered in order and each has a deadline. A missed one means that
  the SFU hangs, and anything outside the protocol that it cannot be trusted. Both
  end the connection.

  `{:error, :invalid}` means that a value breaks the limits of the protocol, and
  `{:error, :offer}` that only the client's offer does. Nothing was sent then. `{:error, {:refused, code}}` has the code of the SFU.
  """

  use GenServer
  require Logger

  alias Intercord.Gateway.{VoiceLeases, VoiceSfuWire}

  @defaults %{
    # For each answer, and for the greeting of the SFU.
    answer_ms: 5_000,
    # The SFU ends unconfirmed seats 10 seconds after it lost the gateway.
    silent_ms: 10_500,
    # The first wait before a new connect. It doubles up to the second
    # number, which leaves several tries before the SFU ends the seats.
    retry_ms: 250,
    max_retry_ms: 5_000,
    # A connection that lasted this long starts again with the shortest wait.
    steady_ms: 10_000
  }
  @send_ms 2_000

  @no_answer "does not answer"
  @broken "broke the protocol"
  @foreign "does not serve this community"
  @no_leases "has to wait for the lease process"

  @doc "`path` is the SFU's socket and `scope` the `{origin, community}` to serve."
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc """
  Open a seat. `request` has `seat_id`, `channel_id`, `grant`, `muted`, `deafened`
  and `sdp`. The answer has `seat_id`, `expires_at`, `sdp`, `hears` and `heard_by`.
  """
  def open(request), do: request({:open, request})

  @doc "Answer a new offer for a live seat. Returns the SDP answer."
  def restart(seat_id, sdp), do: request({:restart, seat_id, sdp})

  @doc "Extend a seat with a later grant. Returns its new expiry."
  def renew(seat_id, grant), do: request({:renew, seat_id, grant})

  @doc """
  Replace both flags. If the SFU is unavailable, they are remembered and set as
  soon as a new connection keeps the seat.
  """
  def set(seat_id, muted, deafened), do: request({:set, seat_id, muted, deafened})

  @doc "End one seat. `:ok` means that its media has stopped in both directions."
  def close(seat_id), do: request({:close, seat_id})

  def health, do: request({:health})

  @doc """
  The same requests without waiting, as `{:open, request}`, `{:restart, seat_id, sdp}`,
  `{:renew, seat_id, grant}` or `{:set, seat_id, muted, deafened}`. Returns `requests`
  with this one under `label`, for `:gen_server.check_response/3`.
  """
  def ask(request, label, requests),
    do: :gen_server.send_request(__MODULE__, {:request, request}, label, requests)

  @doc """
  Send the calling process what happens to the open seats:

      {:voice_sfu, {:connected, seat_id}}
      {:voice_sfu, {:speaking, seat_id, speaking}}
      {:voice_sfu, {:slot, listener_id, speaker_id, slot}}
      {:voice_sfu, {:closed, seat_id, :expired | :media | :unconfirmed | :lost}}

  `:lost` is a seat that did not survive a lost connection. There is no event for
  a seat that the gateway closed itself. Call this once for each process.

  Returns `{:ok, pid}`. Monitor it: if it stops, every seat ends without an event
  and the subscriber must subscribe again.
  """
  def subscribe, do: call(:subscribe, :infinity)

  @doc """
  Wait until every seat whose lease ended before this call has ended at the SFU.
  Report success only after `:ok`. If the connection breaks, that is after the
  next one has closed the seats again, or when the SFU has been left alone for long
  enough to end them itself. The second is no proof if the SFU process hung: it
  counts from when it notices the loss, so a seat can still be open at the SFU until
  the next connect or the end of its grant.
  """
  def settled(timeout \\ 5_000), do: call(:settled, timeout)

  # This process answers every request by its deadline.
  defp request(request), do: call({:request, request}, :infinity)

  # The exit is not passed on, because it would carry a grant or SDP into a log.
  defp call(message, timeout) do
    GenServer.call(__MODULE__, message, timeout)
  catch
    :exit, _ -> {:error, :unavailable}
  end

  @impl true
  def init(opts) do
    state =
      Map.merge(@defaults, Map.new(opts))
      |> Map.merge(%{
        # :down, then :greeting, :syncing and :ready.
        stage: :down,
        socket: nil,
        # The next connect, or the end of the wait for the greeting.
        timer: nil,
        delay: nil,
        ready_at: nil,
        # What the log said last about a connection that is not ready.
        away: nil,
        next: 0,
        # Requests without an answer, oldest first. They hold no SDP or grant.
        pending: :queue.new(),
        # Open seats and the flags that they should have.
        seats: %{},
        # {listener, speaker} pairs that still wait for a slot.
        unplaced: MapSet.new(),
        # Callers of `settled/1` with the request that they wait for.
        settling: [],
        # A timer from the loss of a connection until its seats have ended, then
        # `:over`. An earlier gateway may have left seats, so it starts here.
        silence: nil,
        leases: nil,
        subscribers: %{}
      })

    {:ok, %{state | delay: state.retry_ms, silence: start_timer(state.silent_ms, :silent)}, {:continue, :connect}}
  end

  @impl true
  def handle_continue(:connect, state), do: {:noreply, connect(state)}

  @impl true
  def handle_call({:request, request}, from, state) do
    case VoiceSfuWire.encode(state.next, state.scope, request) do
      {:ok, body} ->
        state = intend(state, request)

        if state.stage == :ready,
          do: {:noreply, transmit(state, kind(request), body, from)},
          else: {:reply, {:error, :unavailable}, state}

      {:error, why} ->
        {:reply, {:error, why}, state}
    end
  end

  def handle_call(:subscribe, {pid, _}, state),
    do: {:reply, {:ok, self()}, put_in(state.subscribers[Process.monitor(pid)], pid)}

  # `VoiceLeases` sends a cancellation before it answers the one who caused it.
  # So it was handled above before this call, or the next connect covers it.
  def handle_call(:settled, from, %{stage: stage} = state) when stage in [:syncing, :ready] do
    closing = for %{id: id, kind: kind} <- :queue.to_list(state.pending), elem(kind, 0) in [:close, :clear, :sync], do: id

    case List.last(closing) do
      nil -> {:reply, :ok, state}
      id -> {:noreply, %{state | settling: [{from, id} | state.settling]}}
    end
  end

  def handle_call(:settled, _from, %{silence: :over} = state), do: {:reply, :ok, state}
  def handle_call(:settled, from, state), do: {:noreply, %{state | settling: [{from, :sync} | state.settling]}}

  @impl true
  def handle_info({:tcp, socket, body}, %{socket: socket} = state) do
    case received(VoiceSfuWire.decode(body), state) do
      {:ok, %{socket: ^socket} = state} ->
        case :inet.setopts(socket, active: :once) do
          :ok -> {:noreply, state}
          _ -> {:noreply, drop(state, @no_answer)}
        end

      {:ok, state} ->
        {:noreply, state}

      {:error, why} ->
        {:noreply, drop(state, why)}
    end
  end

  # The length in front of a message was too large.
  def handle_info({:tcp_error, socket, :emsgsize}, %{socket: socket} = state),
    do: {:noreply, drop(state, @broken)}

  def handle_info({:tcp_closed, socket}, %{socket: socket} = state),
    do: {:noreply, drop(state, @no_answer)}

  def handle_info({:tcp_error, socket, _}, %{socket: socket} = state),
    do: {:noreply, drop(state, @no_answer)}

  # Without a connection the next one learns from the snapshot which leases live.
  def handle_info({:voice_cancel, %{target: target, seats: seats}}, %{stage: stage} = state)
      when stage in [:syncing, :ready] do
    case target do
      :community -> {:noreply, tell(state, {:close_community, System.system_time(:millisecond), []}, {:clear})}
      :seats -> {:noreply, Enum.reduce(seats, state, &(&2 |> intend({:close, &1.seat_id}) |> tell({:close, &1.seat_id}, {:close})))}
    end
  end

  def handle_info({:timeout, timer, :connect}, %{timer: timer} = state), do: {:noreply, connect(state)}
  def handle_info({:timeout, timer, :hello}, %{timer: timer} = state), do: {:noreply, drop(state, @no_answer)}

  def handle_info({:timeout, _, {:late, id}}, state) do
    if :queue.any(&(&1.id == id), state.pending),
      do: {:noreply, drop(state, @no_answer)},
      else: {:noreply, state}
  end

  def handle_info({:timeout, timer, :silent}, %{silence: timer} = state) do
    for {from, _} <- state.settling, do: GenServer.reply(from, :ok)
    {:noreply, lose(%{state | silence: :over, settling: []}, Map.keys(state.seats))}
  end

  # Every lease has ended. The next connection keeps no seat.
  def handle_info({:DOWN, monitor, _, _, _}, %{leases: monitor} = state) do
    state = %{state | leases: nil}
    {:noreply, if(state.socket, do: drop(state, @no_leases), else: state)}
  end

  def handle_info({:DOWN, monitor, _, _, _}, state),
    do: {:noreply, %{state | subscribers: Map.delete(state.subscribers, monitor)}}

  # From an earlier connection or timer.
  def handle_info(_, state), do: {:noreply, state}

  # The connection

  defp connect(state) do
    options = [
      :binary,
      packet: 4,
      packet_size: VoiceSfuWire.max_frame(),
      active: :once,
      send_timeout: @send_ms,
      send_timeout_close: true,
      # Closing must not wait for a reader that hangs.
      linger: {true, 0}
    ]

    case :gen_tcp.connect({:local, state.path}, 0, options, state.answer_ms) do
      {:ok, socket} ->
        %{state | socket: socket, stage: :greeting, timer: start_timer(state.answer_ms, :hello)}

      {:error, _} ->
        state |> away(@no_answer) |> retry()
    end
  end

  defp drop(state, why) do
    :gen_tcp.close(state.socket)
    cancel(state.timer)

    for entry <- :queue.to_list(state.pending) do
      cancel(entry.timer)
      if entry.from, do: GenServer.reply(entry.from, {:error, :unavailable})
    end

    steady = state.ready_at && now() - state.ready_at >= state.steady_ms

    %{
      state
      | socket: nil,
        stage: :down,
        ready_at: nil,
        pending: :queue.new(),
        delay: if(steady, do: state.retry_ms, else: state.delay),
        settling: for({from, _} <- state.settling, do: {from, :sync}),
        # Another loss before the seats were confirmed gives them no more time.
        silence: state.silence || start_timer(state.silent_ms, :silent)
    }
    |> away(why)
    |> retry()
  end

  defp retry(state) do
    timer = start_timer(state.delay, :connect)
    %{state | timer: timer, delay: min(2 * state.delay, state.max_retry_ms)}
  end

  defp away(%{away: why} = state, why), do: state

  defp away(state, why) do
    Logger.warning("The voice service #{why}")
    %{state | away: why}
  end

  # What a request changes here, even if it cannot be sent now.
  defp intend(state, {:set, seat, muted, deafened}) when is_map_key(state.seats, seat),
    do: put_in(state.seats[seat], {muted, deafened})

  defp intend(state, {:set, seat, muted, deafened}), do: opening(state, seat, {muted, deafened})
  defp intend(state, {:close, seat}), do: state |> forget(seat) |> opening(seat, :closed)
  defp intend(state, _), do: state

  # The seat may still wait for the answer to its `open`, which must not bring
  # back the first flags or a seat that was given up.
  defp opening(state, seat, flags) do
    change = fn
      %{kind: {:open, ^seat, {_, _}}} = entry -> %{entry | kind: {:open, seat, flags}}
      entry -> entry
    end

    %{state | pending: state.pending |> :queue.to_list() |> Enum.map(change) |> :queue.from_list()}
  end

  # What has to be known when the answer arrives.
  defp kind({:open, %{seat_id: seat, muted: muted, deafened: deafened}}), do: {:open, seat, {muted, deafened}}
  defp kind(request), do: {elem(request, 0)}

  # A request of this process itself. The connection may have ended before it.
  defp tell(%{socket: nil} = state, _, _), do: state

  defp tell(state, request, kind) do
    {:ok, body} = VoiceSfuWire.encode(state.next, state.scope, request)
    transmit(state, kind, body, nil)
  end

  defp transmit(state, kind, body, from) do
    id = state.next
    entry = %{id: id, kind: kind, from: from, timer: start_timer(state.answer_ms, {:late, id})}
    state = %{state | next: id + 1, pending: :queue.in(entry, state.pending)}

    case :gen_tcp.send(state.socket, body) do
      :ok -> state
      {:error, _} -> drop(state, @no_answer)
    end
  end

  # What arrives

  defp received({:event, {:hello, live}}, %{stage: :greeting} = state) do
    case VoiceLeases.subscribe(state.scope) do
      {:ok, %{at: at, seats: leased}, leases} ->
        cancel(state.timer)
        cancel(state.silence)
        if state.leases, do: Process.demonitor(state.leases, [:flush])
        valid = MapSet.intersection(MapSet.new(live), MapSet.new(leased, & &1.seat_id))
        state = lose(state, Enum.reject(Map.keys(state.seats), &(&1 in valid)))
        # The event with the missing slot may have been lost.
        state = lose(state, state.unplaced |> Enum.map(&elem(&1, 0)) |> Enum.uniq())
        settling = for {from, _} <- state.settling, do: {from, state.next}

        state = %{
          state
          | stage: :syncing,
            timer: nil,
            silence: nil,
            leases: Process.monitor(leases),
            settling: settling
        }

        {:ok, tell(state, {:close_community, at, Map.keys(state.seats)}, {:sync})}

      _ ->
        {:error, @no_leases}
    end
  end

  defp received({:event, event}, %{stage: stage} = state)
       when stage in [:syncing, :ready] and elem(event, 0) != :hello,
       do: {:ok, event(event, state)}

  defp received({:reply, id, reply}, state) do
    with {{:value, %{id: ^id, kind: kind} = entry}, pending} <- :queue.out(state.pending),
         {:ok, result} <- result(kind, reply) do
      cancel(entry.timer)
      if entry.from, do: GenServer.reply(entry.from, result)
      {settled, settling} = Enum.split_with(state.settling, fn {_, until} -> until == id end)
      for {from, _} <- settled, do: GenServer.reply(from, :ok)
      {:ok, answered(kind, reply, %{state | pending: pending, settling: settling})}
    else
      {:error, why} -> {:error, why}
      _ -> {:error, @broken}
    end
  end

  defp received(_, _), do: {:error, @broken}

  # The answer for the caller, if this reply fits the request.
  defp result({:open, seat, _}, {:answer, %{seat_id: seat} = answer}), do: {:ok, {:ok, answer}}
  defp result({:restart}, {:restarted, sdp}), do: {:ok, {:ok, sdp}}
  defp result({:renew}, {:renewed, expires_at}), do: {:ok, {:ok, expires_at}}
  defp result({:health}, {:health, health}), do: {:ok, {:ok, health}}
  defp result(kind, :done) when elem(kind, 0) in [:set, :close, :clear, :sync], do: {:ok, :ok}
  defp result({:sync}, {:refused, :unknown}), do: {:error, @foreign}

  defp result(kind, {:refused, code}) when elem(kind, 0) in [:open, :restart, :renew, :set],
    do: {:ok, {:error, {:refused, code}}}

  defp result(_, _), do: {:error, @broken}

  defp answered({:open, seat, {_, _} = flags}, {:answer, answer}, state) do
    # A listener may have been closed after the SFU wrote this answer.
    unplaced =
      for %{seat_id: listener, slot: nil} <- answer.heard_by,
          is_map_key(state.seats, listener),
          into: state.unplaced,
          do: {listener, seat}

    %{state | seats: Map.put(state.seats, seat, flags), unplaced: unplaced}
  end

  defp answered({:clear}, _, state), do: %{state | seats: %{}, unplaced: MapSet.new()}

  defp answered({:sync}, _, state) do
    if state.away, do: Logger.info("The voice service answers again")
    state = %{state | stage: :ready, ready_at: now(), away: nil}
    # An earlier change may have been lost with the connection.
    Enum.reduce(state.seats, state, fn {seat, {muted, deafened}}, state ->
      tell(state, {:set, seat, muted, deafened}, {:set})
    end)
  end

  defp answered(_, _, state), do: state

  defp event({:slot, listener, speaker, _} = event, state) do
    if {listener, speaker} in state.unplaced, do: publish(state, event)
    %{state | unplaced: MapSet.delete(state.unplaced, {listener, speaker})}
  end

  # The gateway may have closed the seat in the meantime.
  defp event(event, state) when not is_map_key(state.seats, elem(event, 1)), do: state

  defp event(event, state) do
    publish(state, event)
    if elem(event, 0) == :closed, do: forget(state, elem(event, 1)), else: state
  end

  defp lose(state, seats) do
    Enum.reduce(seats, state, fn seat, state ->
      publish(state, {:closed, seat, :lost})
      forget(state, seat)
    end)
  end

  defp forget(state, seat) do
    unplaced = MapSet.reject(state.unplaced, fn {listener, speaker} -> seat in [listener, speaker] end)
    %{state | seats: Map.delete(state.seats, seat), unplaced: unplaced}
  end

  defp publish(state, event), do: for({_, pid} <- state.subscribers, do: send(pid, {:voice_sfu, event}))

  defp start_timer(time, message), do: :erlang.start_timer(time, self(), message)
  defp cancel(timer), do: is_reference(timer) && :erlang.cancel_timer(timer)
  defp now, do: System.monotonic_time(:millisecond)
end
