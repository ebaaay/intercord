defmodule Intercord.Gateway.MemberStore do
  @moduledoc """
  One private length-prefixed connection to the scoped Mongo worker. No shell,
  TCP listener, second authorization cache, or automatic retry of a mutation.
  """

  use GenServer
  use Intercord.Gateway.Redacted
  require Logger

  @timeout 5_000
  # The worker answers by the deadline that it was given. Giving it up ends
  # every session, so allow for a busy machine.
  @grace 2_000
  # The caller waits longer than that, so that it hears what happened.
  @call_timeout @timeout + @grace + 1_000
  # Allow the old worker's budget plus MongoDB's lifetime and cleanup interval.
  @voice_quiet_ms 95_000
  @max_waiting 32
  @max_request 262_144
  @max_reply 1_048_576
  @max_attachment_request 12 * 1024 * 1024
  @max_attachment_reply 12 * 1024 * 1024
  # The longest slowmode, six hours.
  @max_wait 21_600_000
  # The largest roles and channels that the worker stores, with a page of members.
  @max_directory_reply 5 * 1024 * 1024
  # The worker's exit codes when it and the community do not match. Only an
  # operator can change that, so say what to do and look again less often.
  @mismatches %{
    3 =>
      "This community needs an upgrade. Stop the gateway, take a backup, then run " <>
        "`intercord-mongo --upgrade`.",
    4 =>
      "A newer version has upgraded this community, and this version cannot read it. " <>
        "Run the newer version, or restore a backup from before that upgrade."
  }
  @retry 1_000
  @mismatch_retry 60_000
  @errors %{
    "unauthorized" => 401,
    "reused" => :reused,
    "denied" => 403,
    "banned" => :banned,
    "not_found" => 404,
    "conflict" => 409,
    "invalid" => 422,
    "unavailable" => :not_committed,
    # Too many exist already, so there is no time to wait for.
    "too_many" => 429
  }

  def start_link(config), do: GenServer.start_link(__MODULE__, config, name: __MODULE__)

  # What a crash report may say about the state: no command and no answer.
  def report_facts(%{port: port, current: current, waiting: {rear, front}}),
    do: %{
      port_open: port != nil,
      in_flight: current != nil,
      waiting: length(rear) + length(front)
    }

  def with_voice_authority(effect, fun) do
    Process.put(:voice_authority, {:pending, effect})

    try do
      result = fun.()
      case Process.get(:voice_authority) do
        {pid, monitor} when is_pid(pid) -> GenServer.cast(pid, {:authority_done, monitor})
        _ -> :ok
      end
      result
    after
      Process.delete(:voice_authority)
      Process.delete(:voice_lease_process)
    end
  end

  def lease_process, do: Process.get(:voice_lease_process)

  @doc """
  Send one command and give it five seconds, queue included. Only a worker that
  is late with its answer makes the caller wait longer. Without an
  answer from the worker's own rules there are three outcomes:

    * `{:error, :not_sent}`: the worker never received it.
    * `{:error, :not_committed}`: the worker gave up before the commit. Like
      `:not_sent`, this changed nothing.
    * `{:error, 503}`: the commit may have happened.

  Clients see all three as 503. `{:error, {:rate_limited, wait_ms, slowmode?}}`
  is a 429 whose wait is known.
  """
  def request(command, deadline \\ nil) do
    forget_removal()
    max_request = request_limit(command)
    max_reply = reply_limit(command)

    with {:ok, bytes} <- Jason.encode(command),
         true <- byte_size(bytes) <= max_request,
         pid when is_pid(pid) <- Process.whereis(__MODULE__),
         # A stuck process must not collect messages. The exact limit is
         # enforced inside, where callers cannot race each other.
         {:message_queue_len, n} when n < @max_waiting <- Process.info(pid, :message_queue_len) do
      now = System.monotonic_time(:millisecond)
      within = if deadline, do: min(deadline - now, @timeout), else: @timeout
      wait = if deadline, do: within, else: @call_timeout
      timing = timing(command, now + within)
      wire = if wait > 0, do: GenServer.call(pid, {timing, bytes, max_reply}, wait), else: :not_sent
      reply = unwrap(wire, pid, timing)

      case reply do
        %{"ok" => true} = reply -> {:ok, Map.delete(reply, "ok")}
        %{"ok" => false, "error" => "rate_limited"} = reply -> {:error, rate_limit(reply)}
        %{"ok" => false, "error" => "unauthorized", "because" => why} -> removed(why)
        %{"ok" => false, "error" => error} -> {:error, Map.get(@errors, error, 503)}
        :not_sent -> {:error, :not_sent}
        _ -> {:error, 503}
      end
    else
      false -> {:error, 413}
      _ -> {:error, :not_sent}
    end
  catch
    :exit, {:noproc, _} -> {:error, :not_sent}
    :exit, _ -> {:error, 503}
  end

  defp unwrap({:authority, monitor, result}, pid, _) do
    Process.put(:voice_authority, {pid, monitor})
    result
  end

  defp unwrap(reply, _, {:voice, deadline}), do: if(remaining(deadline) > 0, do: reply)
  defp unwrap(reply, _, _), do: reply

  defp timing(%{op: op}, deadline) when op in ["voice_admit", "voice_review"], do: {:voice, deadline}

  defp timing(_, deadline) do
    case Process.get(:voice_authority) do
      {:pending, effect} ->
        Process.put(:voice_lease_process, Process.whereis(Intercord.Gateway.VoiceLeases))
        {:authority, deadline, effect}

      _ ->
        deadline
    end
  end

  @doc """
  Why a moderator ended the membership of the sign-in that this process asked
  about last: `"kicked"`, `"banned"` or nil. To everything else such an answer is
  an ordinary 401.
  """
  def removal, do: Process.get(:member_removal)

  @doc "A connection can carry the requests of several people, one after another."
  def forget_removal, do: Process.delete(:member_removal)

  defp removed(why) do
    if why in ["kicked", "banned"], do: Process.put(:member_removal, why)
    {:error, 401}
  end

  # A worker from before waits names only the error.
  defp rate_limit(%{"retryAfterMs" => wait, "slowmode" => slowmode})
       when is_integer(wait) and wait in 1..@max_wait and is_boolean(slowmode),
       do: {:rate_limited, wait, slowmode}

  defp rate_limit(_), do: 429

  # One command is with the worker at a time (`current`). The others wait here,
  # so the process always sees every caller and can refuse the 33rd.
  @impl true
  def init(config) do
    Process.flag(:trap_exit, true)
    send(self(), :connect)

    {:ok,
     Map.merge(config, %{
       port: nil,
       current: nil,
       waiting: :queue.new(),
       deadlines: false,
       told: nil,
       voice_ready_at: System.monotonic_time(:millisecond) + @voice_quiet_ms
     })}
  end

  @impl true
  def handle_info(:connect, %{port: nil} = state) do
    case open(state.executable) do
      nil -> {:noreply, disconnect(state)}
      port -> {:noreply, start(%{state | port: port}, :connect, ~s({"op":"ping"}), @max_reply, @timeout)}
    end
  end

  def handle_info(
        {port, {:data, data}},
        %{port: port, current: %{max_reply: max_reply} = current} = state
      )
      when byte_size(data) <= max_reply do
    Process.cancel_timer(current.timer)
    state = %{state | current: nil}

    case Jason.decode(data) do
      {:ok, %{"ok" => ok} = reply} when is_boolean(ok) ->
        reply = if not state.deadlines and reply["error"] == "unavailable",
          do: %{reply | "error" => "unknown"}, else: reply
        answered(current.from, watch_authority(current, reply), state)

      _ -> failed(current.from, state)
    end
  end

  # The port delivers whole frames, so this one is over and the next answer
  # belongs to the next command. Only this caller goes without one. What it
  # asked for may have been carried out.
  def handle_info({port, {:data, data}}, %{port: port, current: %{from: from} = current} = state)
      when is_port(port) and from != :connect do
    Process.cancel_timer(current.timer)
    Logger.error("Refused an answer of #{byte_size(data)} bytes. The limit is #{current.max_reply}.")
    answered(from, nil, %{state | current: nil})
  end

  # The worker looked at the community and refused to serve it.
  def handle_info(
        {port, {:exit_status, code}},
        %{port: port, current: %{from: :connect}} = state
      )
      when is_port(port) and is_map_key(@mismatches, code) do
    if state.told != code, do: Logger.error(@mismatches[code])
    {:noreply, disconnect(%{state | told: code}, @mismatch_retry)}
  end

  # An exit, interrupted call or unsolicited frame discards the stream. A
  # delayed response can never become the result of another user's request.
  def handle_info({port, _}, %{port: port} = state) when is_port(port),
    do: {:noreply, disconnect(state)}

  def handle_info({:EXIT, port, _}, %{port: port} = state) when is_port(port),
    do: {:noreply, disconnect(state)}

  def handle_info({:expired, id}, %{current: %{id: id}} = state),
    do: {:noreply, disconnect(state)}

  def handle_info({:DOWN, _, :process, _, _}, state) do
    Intercord.Gateway.VoiceLeases.worker_down({state.origin, state.community})
    {:noreply, state}
  end

  def handle_info(_, state), do: {:noreply, state}

  @impl true
  def handle_cast({:authority_done, monitor}, state) do
    Process.demonitor(monitor, [:flush])
    {:noreply, state}
  end

  @impl true
  def handle_call({{:voice, deadline}, bytes, max_reply}, from, state) do
    if state.deadlines and remaining(state.voice_ready_at) <= 0 do
      handle_call({deadline, bytes, max_reply}, from, state)
    else
      {:reply, :not_sent, state}
    end
  end

  def handle_call({timing, _, _} = command, from, state) do
    cond do
      state.port == nil or remaining(deadline(timing)) <= 0 ->
        {:reply, :not_sent, state}

      :queue.len(state.waiting) >= @max_waiting ->
        {:reply, :not_sent, state}

      true ->
        {:noreply, next(%{state | waiting: :queue.in({from, command}, state.waiting)})}
    end
  end

  defp deadline({:authority, deadline, _}), do: deadline
  defp deadline(deadline), do: deadline

  # A caller may disappear after the worker wrote. A refusal and a confirmed
  # text-only edit need no follow-up, even if their caller is already gone.
  defp watch_authority(%{authority: :channels}, %{"ok" => true, "voice" => [], "changed" => changed,
       "retry" => retry, "channel" => channel} = reply)
       when map_size(reply) == 5 and is_boolean(changed) and is_boolean(retry) and is_binary(channel) and not (changed and retry),
       do: reply
  defp watch_authority(_, %{"ok" => false, "error" => error} = reply)
       when is_map_key(@errors, error) or error == "rate_limited", do: reply

  defp watch_authority(%{authority: effect, from: {pid, _}}, reply) when not is_nil(effect),
    do: {:authority, Process.monitor(pid), reply}

  defp watch_authority(_, reply), do: reply

  defp answered(:connect, reply, state) do
    case reply do
      %{"ok" => true, "origin" => origin, "communityId" => id, "direct" => direct} = ping
      when origin == state.origin and id == state.community and is_boolean(direct) and
             (not is_map_key(ping, "historyPagination") or
                :erlang.map_get("historyPagination", ping) == 1) ->
        {:noreply, next(%{state | deadlines: ping["deadlines"] == 1, told: nil})}

      _ ->
        {:noreply, disconnect(state)}
    end
  end

  defp answered(from, reply, state) do
    GenServer.reply(from, reply)
    {:noreply, next(state)}
  end

  defp failed(from, state) do
    if from != :connect, do: GenServer.reply(from, nil)
    {:noreply, disconnect(state)}
  end

  # Send the next command whose caller still waits.
  defp next(%{current: nil, port: port} = state) when port != nil do
    case :queue.out(state.waiting) do
      {:empty, _} ->
        state

      {{:value, {{pid, _} = from, {timing, bytes, max_reply}}}, waiting} ->
        state = %{state | waiting: waiting}
        left = remaining(deadline(timing))

        if left > 0 and Process.alive?(pid) do
          effect = if match?({:authority, _, _}, timing), do: elem(timing, 2)
          start(state, from, timed(bytes, left, state), max_reply, left, effect)
        else
          GenServer.reply(from, :not_sent)
          next(state)
        end
    end
  end

  defp next(state), do: state

  defp start(state, from, bytes, max_reply, left, authority \\ nil) do
    if send_frame(state.port, bytes) do
      id = make_ref()
      timer = Process.send_after(self(), {:expired, id}, left + @grace)
      %{state | current: %{from: from, id: id, timer: timer, max_reply: max_reply, authority: authority}}
    else
      if from != :connect, do: GenServer.reply(from, :not_sent)
      disconnect(state)
    end
  end

  defp timed(bytes, left, %{deadlines: true}),
    do: [~s({"within_ms":), Integer.to_string(left), ~s(,"command":), bytes, "}"]

  defp timed(bytes, _, _), do: bytes

  defp remaining(deadline), do: deadline - System.monotonic_time(:millisecond)

  defp open(path) do
    Port.open({:spawn_executable, String.to_charlist(path)}, [
      :binary,
      :use_stdio,
      :exit_status,
      {:packet, 4}
    ])
  rescue
    _ -> nil
  end

  # A closed port raises and a busy one returns false. Neither took the frame.
  defp send_frame(port, bytes) do
    Port.command(port, bytes, [:nosuspend])
  rescue
    ArgumentError -> false
  end

  defp request_limit(%{op: op}) when op in ["attachment_upload", "attachment_get"],
    do: @max_attachment_request

  defp request_limit(_), do: @max_request

  defp reply_limit(%{op: op}) when op in ["attachment_upload", "attachment_get"],
    do: @max_attachment_reply

  defp reply_limit(%{op: "directory"}), do: @max_directory_reply
  defp reply_limit(_), do: @max_reply

  # The current command may have been carried out. The waiting ones were not.
  defp disconnect(state, retry \\ @retry) do
    if state.port && Port.info(state.port), do: Port.close(state.port)

    state =
      if state.deadlines do
        Intercord.Gateway.VoiceLeases.worker_down({state.origin, state.community})
        %{state | voice_ready_at: System.monotonic_time(:millisecond) + @voice_quiet_ms}
      else
        state
      end

    if state.current do
      Process.cancel_timer(state.current.timer)
      if state.current.from != :connect, do: GenServer.reply(state.current.from, nil)
    end

    for {from, _} <- :queue.to_list(state.waiting), do: GenServer.reply(from, :not_sent)
    Process.send_after(self(), :connect, retry)
    %{state | port: nil, current: nil, waiting: :queue.new(), deadlines: false}
  end
end
