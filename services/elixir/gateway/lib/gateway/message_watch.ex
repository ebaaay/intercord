defmodule Intercord.Gateway.MessageWatch do
  @moduledoc """
  The one channel whose messages a live socket watches.

  A client names it with `{"op":"watch","channel":"general"}`, or with `null` for
  none. The answer is `watching`, or `unwatched` when the member may not read the
  channel. After that, `message` says that messages were created, updated or
  deleted, never which ones or what they say.

  In place of a channel it can be a private thread, `{"op":"watch","thread":"thread-1"}`,
  here `{:thread, id}`. A thread that the member does not see is `unwatched`, exactly
  as one that does not exist.

  The worker checks the session and the channel before every one of these frames,
  and after every change of roles, channels or members. Each socket has at most
  two checks a second, and `NoticeTurns` makes the checks of all of them one after
  the other. Events that arrive while a check waits are sent together. A lost
  event does no harm: a client reads the changes since its last visit from the
  database.
  """

  alias Intercord.Gateway.NoticeTurns

  @interval_ms 500
  @max_failures 8
  # A change made through another gateway or in the database is not announced here.
  @readable_ms 60_000

  defstruct channel: nil, answer: false, kinds: [], waiting: false, changed: nil, read: nil, last: nil, failures: 0

  def new, do: %__MODULE__{}

  @doc "Watch another channel. The answer waits for its turn like an event."
  def watch(watch, channel) do
    # Its turn may be near. If the check has begun, `checked` asks once more.
    if watch.waiting, do: NoticeTurns.change(channel)
    watch = %{watch | channel: channel, answer: channel != nil, kinds: [], read: nil}
    if channel, do: wait(watch, @interval_ms), else: watch
  end

  @doc "Something happened in a channel."
  def message(%{channel: channel} = watch, channel, kind) when channel != nil do
    kinds = if kind in watch.kinds, do: watch.kinds, else: watch.kinds ++ [kind]
    wait(%{watch | kinds: kinds}, @interval_ms)
  end

  def message(watch, _, _), do: watch

  @doc "Rights may have changed, so check the channel before anything happens in it."
  # Also without a channel: the check of an earlier watch may still be under way,
  # and must not count when the client watches that channel again.
  def recheck(%{channel: nil} = watch), do: %{watch | changed: System.monotonic_time()}
  # A check that has already begun may have read the old rights. `checked` then
  # makes another one.
  def recheck(watch), do: wait(%{watch | changed: System.monotonic_time(), read: nil}, @interval_ms)

  @doc """
  Whether a check has said so in the last minute, and nothing has changed since it
  began. For frames that need no check of their own.
  """
  def readable?(watch), do: watch.read != nil and System.monotonic_time() - watch.read <= to_native(@readable_ms)

  @doc "Another question, begun then, has shown that the member may read the channel."
  def readable(%{channel: channel, changed: changed} = watch, channel, began) when changed == nil or began > changed,
    do: %{watch | read: began}

  def readable(watch, _, _), do: watch

  @doc "Check the channel once more, without a frame."
  def refresh(%{channel: nil} = watch), do: watch
  def refresh(watch), do: wait(watch, @interval_ms)

  @doc "The socket's own limit has passed. Queue for a turn."
  def ask(watch, who) do
    NoticeTurns.ask(if(watch.answer, do: :answer, else: :notice), who, watch.channel)
    watch
  end

  @doc "Use the result of a check: the frames to send now, or `:revoked` when the session is over."
  def checked(watch, checked, result, began) do
    watch = %{watch | waiting: false}
    watch = if result == :unused, do: watch, else: %{watch | last: now()}

    cond do
      result == {:error, 401} -> :revoked
      watch.channel == nil -> {:ok, [], watch}
      # The client went on to another channel, or rights changed meanwhile.
      watch.channel != checked or (watch.changed != nil and began <= watch.changed) -> {:ok, [], wait(watch, @interval_ms)}
      true -> use_result(watch, result, began)
    end
  end

  defp use_result(%{channel: channel} = watch, result, began) do
    case result do
      {:ok, reply} when map_size(reply) == 0 ->
        answer = if watch.answer, do: [Map.put(place(channel), :op, "watching")], else: []
        events = for kind <- watch.kinds, do: Map.merge(place(channel), %{op: "message", kind: kind})
        {:ok, answer ++ events, %{watch | answer: false, kinds: [], failures: 0, read: began}}

      # Permission lost, channel removed, or a worker from before this command.
      {:error, code} when code in [403, 404, 422] ->
        {:ok, [Map.put(place(channel), :op, "unwatched")], %{new() | last: watch.last}}

      # Nothing is lost by waiting, so a busy worker does not end the socket.
      _ ->
        failures = min(watch.failures + 1, @max_failures)
        {:ok, [], wait(%{watch | failures: failures}, (failures + 1) * @interval_ms)}
    end
  end

  defp place({:thread, thread}), do: %{thread: thread}
  defp place(channel), do: %{channel: channel}

  defp wait(%{waiting: true} = watch, _), do: watch

  # The socket asks itself, also when it may do so at once.
  defp wait(watch, interval) do
    since = if watch.last, do: now() - watch.last, else: interval
    Process.send_after(self(), :ask_notice_turn, max(interval - since, 0))
    %{watch | waiting: true}
  end

  defp to_native(ms), do: System.convert_time_unit(ms, :millisecond, :native)
  defp now, do: System.monotonic_time(:millisecond)
end
