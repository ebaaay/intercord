defmodule Intercord.Gateway.UnreadFeed do
  @moduledoc """
  Tells members that a channel has a new message, as `{:unread, channel, message}`
  to the sockets that asked for it.

  One message can concern everybody who is online. The storage worker answers for
  up to 256 sign-ins at once which of them may read the channel, and nobody else
  hears of it. A channel is asked about at most once a second, and only one
  question is open at a time. Messages that arrive meanwhile are one notice, of the
  newest. A question without a clear answer sends nothing: clients also read the
  directory now and then.
  """

  use GenServer

  alias Intercord.Gateway.Member.Mentions
  alias Intercord.Gateway.MemberStore

  @batch 256
  @rest_ms 1_000
  # As in `NoticeTurns`, so that a large community leaves the worker time.
  @pause_ms 25
  @max_waiting 200
  @max_watermarks 400
  @fresh_ms 60_000

  @type scope :: {origin :: String.t(), community :: String.t()}

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)

  @doc "Send the calling socket the notices of its sign-in."
  @spec follow(scope, sign_in :: String.t(), member :: String.t()) :: :ok
  def follow(scope, sign_in, member),
    do: GenServer.cast(__MODULE__, {:follow, self(), {scope, sign_in, member}})

  @doc "Send the calling socket unread notices with mention counts when available."
  def follow_mentions(scope, sign_in, member),
    do: GenServer.cast(__MODULE__, {:follow, self(), {scope, sign_in, member, :mentions}})

  @doc "Announce a confirmed post to eligible readers."
  @spec publish(scope, channel :: String.t(), message :: String.t(), author :: String.t(), created_at :: String.t()) :: :ok
  def publish(scope, channel, message, author, created_at),
    do: GenServer.cast(__MODULE__, {:publish, {scope, channel}, message, author, created_at})

  @impl true
  def init(opts) do
    clock = Keyword.get(opts, :clock, fn -> System.system_time(:millisecond) end)
    {:ok, %{sockets: %{}, waiting: %{}, resting: MapSet.new(), number: 0, check: nil,
            watermarks: %{}, clock: clock}}
  end

  @impl true
  def handle_cast({:follow, pid, who}, state) do
    if not is_map_key(state.sockets, pid), do: Process.monitor(pid)
    {:noreply, put_in(state.sockets[pid], who)}
  end

  def handle_cast({:publish, key, message, author, created_at}, state) do
    if map_size(state.waiting) < @max_waiting or is_map_key(state.waiting, key) do
      entry = Map.get(state.waiting, key, %{number: state.number, message: message, author: author,
                                          only_author: author, fresh_span: nil})
      newest =
        if sequence(message) >= sequence(entry.message),
          do: %{entry | message: message, author: author},
          else: entry

      fresh_span =
        if recent?(created_at, state.clock.()),
          do: extend_span(entry.fresh_span, sequence(message)),
          else: entry.fresh_span

      only_author = if entry.only_author == author, do: author, else: nil
      entry = %{newest | only_author: only_author, fresh_span: fresh_span}
      {:noreply, next(%{state | waiting: Map.put(state.waiting, key, entry), number: state.number + 1})}
    else
      {:noreply, state}
    end
  end

  defp recent?(created_at, now) do
    with {:ok, time, 0} <- DateTime.from_iso8601(created_at) do
      now - DateTime.to_unix(time, :millisecond) <= @fresh_ms
    else
      _ -> false
    end
  end

  defp extend_span(nil, sequence), do: {sequence, sequence}
  defp extend_span({first, last}, sequence), do: {min(first, sequence), max(last, sequence)}

  @impl true
  def handle_info({ref, result}, %{check: %{ref: ref} = check} = state) do
    Process.demonitor(ref, [:flush])
    {_, channel} = check.key

    with {:ok, %{"allowed" => allowed} = reply} when is_list(allowed) <- result,
         true <- length(allowed) == length(check.asked) and Enum.all?(allowed, &is_boolean/1),
         {:ok, counts} <- counts(reply, allowed, check) do
      for {{_, pids}, true, count} <- Enum.zip([check.asked, allowed, counts]),
          {pid, wants_mentions, own_latest} <- pids,
          not own_latest or count > 0 do
        notice = if wants_mentions and count > 0,
          do: {:unread, channel, check.message, count},
          else: {:unread, channel, check.message}
        send(pid, notice)
      end

      Process.send_after(self(), :next_batch, @pause_ms)
      {:noreply, %{state | check: %{check | ref: nil}}}
    else
      _ -> {:noreply, finish(state)}
    end
  end

  def handle_info(:next_batch, %{check: %{batches: []}} = state), do: {:noreply, finish(state)}
  def handle_info(:next_batch, %{check: check} = state), do: {:noreply, %{state | check: ask(check)}}
  def handle_info({:rested, key}, state), do: {:noreply, next(update_in(state.resting, &MapSet.delete(&1, key)))}
  def handle_info({:DOWN, _, :process, pid, _}, state), do: {:noreply, %{state | sockets: Map.delete(state.sockets, pid)}}
  def handle_info(_, state), do: {:noreply, state}

  defp finish(%{check: %{key: key}} = state) do
    Process.send_after(self(), {:rested, key}, @rest_ms)
    next(%{state | check: nil, resting: MapSet.put(state.resting, key)})
  end

  defp next(%{check: nil} = state) do
    ready = Enum.reject(state.waiting, fn {key, _} -> key in state.resting end)

    case Enum.min_by(ready, fn {_, entry} -> entry.number end, fn -> nil end) do
      nil ->
        state

      {{scope, _} = key, entry} ->
        {previous, _} = Map.get(state.watermarks, key, {0, 0})
        newest = sequence(entry.message)
        state = %{state | waiting: Map.delete(state.waiting, key)}
        state = remember(state, key, newest, entry.number, newest > previous)

        span = fresh_span(entry.fresh_span, previous)
        counts? = MemberStore.mention_counts?() == true and not is_nil(span)
        %{author: author, only_author: only_author} = entry

        # A sign-in can have several sockets, and one answer is enough for them.
        listeners =
          Enum.reduce(state.sockets, %{}, fn
            {pid, {^scope, sign_in, member, :mentions}}, asked when counts? and member != only_author ->
              listener(asked, sign_in, {pid, true, member == author})

            {pid, {^scope, sign_in, member, :mentions}}, asked when member != author ->
              listener(asked, sign_in, {pid, false, false})

            {pid, {^scope, sign_in, member}}, asked when member != author ->
              listener(asked, sign_in, {pid, false, false})

            _, asked ->
              asked
          end)

        case Enum.chunk_every(listeners, @batch) do
          [] -> next(state)
          batches -> %{state | check: ask(%{key: key, span: span, message: entry.message, batches: batches})}
        end
    end
  end

  defp next(state), do: state

  defp fresh_span({first, last}, previous) when last > previous, do: {max(first, previous + 1), last}
  defp fresh_span(_, _), do: nil

  defp ask(%{key: {_, channel}, batches: [batch | rest]} = check) do
    command = %{op: "channel_readers", channel: channel, sessions: Enum.map(batch, &elem(&1, 0))}
    mentions = Enum.any?(batch, fn {_, pids} -> Enum.any?(pids, &elem(&1, 1)) end)
    command =
      if mentions do
        {first, last} = check.span
        Map.put(command, :messages, %{from: "msg-#{first}", to: "msg-#{last}"})
      else
        command
      end
    task =
      Task.async(fn ->
        with :ok <- Mentions.available(MemberStore.mention_counts?(), mentions),
          do: MemberStore.request(command)
      end)

    Map.merge(check, %{ref: task.ref, asked: batch, batches: rest, mentions: mentions})
  end

  # Remember confirmed posts even when nobody is listening. Age gates
  # counts for a channel that the feed no longer remembers.
  defp remember(state, key, newest, number, true) do
    watermarks = Map.put(state.watermarks, key, {newest, number})

    if map_size(watermarks) > @max_watermarks do
      {oldest, _} = Enum.min_by(watermarks, fn {_, {_, age}} -> age end)
      %{state | watermarks: Map.delete(watermarks, oldest)}
    else
      %{state | watermarks: watermarks}
    end
  end

  defp remember(state, _, _, _, false), do: state

  defp listener(asked, sign_in, socket),
    do: Map.update(asked, sign_in, [socket], &[socket | &1])

  defp counts(reply, allowed, %{mentions: false}) when map_size(reply) == 1,
    do: {:ok, Enum.map(allowed, fn _ -> 0 end)}

  defp counts(%{"mentions" => counts} = reply, allowed, %{mentions: true} = check)
       when map_size(reply) == 2 and is_list(counts) and length(counts) == length(allowed) do
    {first, last} = check.span
    span = last - first + 1

    if Enum.all?(Enum.zip(allowed, counts), fn
         {false, count} -> count === 0
         {true, count} -> Mentions.count?(count) and count <= span
       end), do: {:ok, counts}, else: :error
  end

  defp counts(_, _, _), do: :error

  defp sequence("msg-" <> number), do: String.to_integer(number)
end
