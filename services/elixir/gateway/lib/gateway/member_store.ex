defmodule Intercord.Gateway.MemberStore do
  @moduledoc """
  One private length-prefixed connection to the scoped Mongo worker. No shell,
  TCP listener, second authorization cache, or automatic retry of a mutation.
  """

  use GenServer
  require Logger

  @timeout 5_000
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
  @unavailable {:error, 503}
  @errors %{
    "unauthorized" => 401,
    "denied" => 403,
    "not_found" => 404,
    "conflict" => 409,
    "invalid" => 422
  }

  def start_link(config), do: GenServer.start_link(__MODULE__, config, name: __MODULE__)

  @doc """
  Send one command. `{:error, :not_sent}` means the worker never received it,
  so nothing can have changed. `{:error, 503}` means the outcome is unknown.
  Clients see both as 503. `{:error, {:rate_limited, wait_ms, slowmode?}}` is a
  429 whose wait is known. `{:error, {:storage_full, whose}}` is a 413 for a file
  that fits the size limit but not the space of the "member" or "community".
  """
  def request(command) do
    max_request = request_limit(command)
    max_reply = reply_limit(command)

    with {:ok, bytes} <- Jason.encode(command),
         true <- byte_size(bytes) <= max_request,
         pid when is_pid(pid) <- Process.whereis(__MODULE__),
         {:message_queue_len, n} when n < 32 <- Process.info(pid, :message_queue_len) do
      deadline = System.monotonic_time(:millisecond) + @timeout

      case GenServer.call(pid, {deadline, bytes, max_reply}, @timeout + 500) do
        %{"ok" => true} = reply -> {:ok, Map.delete(reply, "ok")}
        %{"ok" => false, "error" => "rate_limited"} = reply -> {:error, rate_limit(reply)}
        %{"ok" => false, "error" => "storage_full", "of" => of} when of in ["member", "community"] ->
          {:error, {:storage_full, of}}

        %{"ok" => false, "error" => error} -> {:error, Map.get(@errors, error, 503)}
        :not_sent -> {:error, :not_sent}
        _ -> @unavailable
      end
    else
      false -> {:error, 413}
      _ -> {:error, :not_sent}
    end
  catch
    :exit, {:noproc, _} -> {:error, :not_sent}
    :exit, _ -> @unavailable
  end

  # A worker from before waits names only the error.
  defp rate_limit(%{"retryAfterMs" => wait, "slowmode" => slowmode})
       when is_integer(wait) and wait in 1..@max_wait and is_boolean(slowmode),
       do: {:rate_limited, wait, slowmode}

  defp rate_limit(_), do: 429

  @impl true
  def init(config) do
    Process.flag(:trap_exit, true)
    send(self(), :connect)
    {:ok, Map.merge(config, %{port: nil, told: nil})}
  end

  @impl true
  def handle_info(:connect, %{port: nil} = state) do
    port = open(state.executable)
    reply = if port, do: exchange(port, ~s({"op":"ping"}), @timeout)

    case reply do
      %{"ok" => true, "origin" => origin, "communityId" => id, "direct" => direct} = ping
      when origin == state.origin and id == state.community and is_boolean(direct) ->
        case Map.fetch(ping, "historyPagination") do
          :error -> {:noreply, %{state | port: port, told: nil}}
          {:ok, 1} -> {:noreply, %{state | port: port, told: nil}}
          _ -> {:noreply, disconnect(%{state | port: port})}
        end

      {:exited, code} when is_map_key(@mismatches, code) ->
        if state.told != code, do: Logger.error(@mismatches[code])
        {:noreply, disconnect(%{state | port: port, told: code}, @mismatch_retry)}

      _ ->
        {:noreply, disconnect(%{state | port: port})}
    end
  end

  # An exit, interrupted call or unsolicited frame discards the stream. A
  # delayed response can never become the result of another user's request.
  def handle_info({port, _}, %{port: port} = state) when is_port(port),
    do: {:noreply, disconnect(state)}

  def handle_info({:EXIT, port, _}, %{port: port} = state) when is_port(port),
    do: {:noreply, disconnect(state)}

  def handle_info(_, state), do: {:noreply, state}

  @impl true
  def handle_call({deadline, bytes, max_reply}, _from, state) do
    remaining = deadline - System.monotonic_time(:millisecond)

    if state.port && remaining > 0 do
      case exchange(state.port, bytes, remaining, max_reply) do
        failed when failed in [nil, :not_sent] -> {:reply, failed, disconnect(state)}
        {:exited, _} -> {:reply, nil, disconnect(state)}
        reply -> {:reply, reply, state}
      end
    else
      {:reply, :not_sent, state}
    end
  end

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

  defp exchange(port, bytes, timeout, max_reply \\ @max_reply) do
    if send_frame(port, bytes) do
      receive do
        {^port, {:data, data}} when byte_size(data) <= max_reply ->
          case Jason.decode(data) do
            {:ok, %{"ok" => ok} = reply} when is_boolean(ok) -> reply
            _ -> nil
          end

        {^port, {:exit_status, code}} ->
          {:exited, code}

        {^port, _} ->
          nil

        {:EXIT, ^port, _} ->
          nil
      after
        timeout -> nil
      end
    else
      :not_sent
    end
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

  defp disconnect(state, retry \\ @retry) do
    if state.port && Port.info(state.port), do: Port.close(state.port)
    Process.send_after(self(), :connect, retry)
    %{state | port: nil}
  end
end
