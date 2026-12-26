defmodule Intercord.Gateway.MessageWatch do
  @moduledoc """
  The one channel whose messages a live socket watches.

  A client names it with `{"op":"watch","channel":"general"}`, or with `null` for
  none. The answer is `watching`, or `unwatched` when the member may not read the
  channel. After that, `message` says that messages were created, updated or
  deleted, never which ones or what they say.

  The worker checks the session and the channel before every one of these frames,
  and after every change of roles, channels or members. Each socket checks at
  most twice a second, and `NoticeTurns` limits all of them together. Events that
  arrive while a check waits are sent together. A lost event does no harm: a
  client reads the changes since its last visit from the database.
  """

  alias Intercord.Gateway.{MemberStore, NoticeTurns}

  @interval_ms 500
  @max_failures 8

  defstruct channel: nil, answer: false, kinds: [], waiting: false, last: nil, failures: 0

  def new, do: %__MODULE__{}

  @doc "Watch another channel. The answer waits for its turn like an event."
  def watch(watch, nil), do: %{watch | channel: nil, answer: false, kinds: []}
  def watch(watch, channel), do: wait(%{watch | channel: channel, answer: true, kinds: []}, @interval_ms)

  @doc "Something happened in a channel."
  def message(%{channel: channel} = watch, channel, kind) when is_binary(channel) do
    kinds = if kind in watch.kinds, do: watch.kinds, else: watch.kinds ++ [kind]
    wait(%{watch | kinds: kinds}, @interval_ms)
  end

  def message(watch, _, _), do: watch

  @doc "Rights may have changed, so check the channel before anything happens in it."
  def recheck(%{channel: nil} = watch), do: watch
  def recheck(watch), do: wait(watch, @interval_ms)

  @doc "The socket's own limit has passed. Queue for a turn."
  def ask(watch) do
    NoticeTurns.ask(if watch.answer, do: :answer, else: :notice)
    watch
  end

  @doc "Use the turn: the frames to send now, or `:revoked` when the session is over."
  def turn(%{channel: nil} = watch, _session) do
    NoticeTurns.done(false)
    {:ok, [], %{watch | waiting: false}}
  end

  def turn(%{channel: channel} = watch, session) do
    result = MemberStore.request(%{op: "channel_read", session: session, channel: channel})
    NoticeTurns.done(true)
    watch = %{watch | waiting: false, last: now()}

    case result do
      {:ok, reply} when map_size(reply) == 0 ->
        answer = if watch.answer, do: [%{op: "watching", channel: channel}], else: []
        events = for kind <- watch.kinds, do: %{op: "message", channel: channel, kind: kind}
        {:ok, answer ++ events, %{watch | answer: false, kinds: [], failures: 0}}

      {:error, 401} ->
        :revoked

      # Permission lost, channel removed, or a worker from before this command.
      {:error, code} when code in [403, 404, 422] ->
        {:ok, [%{op: "unwatched", channel: channel}], %{new() | last: watch.last}}

      # Nothing is lost by waiting, so a busy worker does not end the socket.
      _ ->
        failures = min(watch.failures + 1, @max_failures)
        {:ok, [], wait(%{watch | failures: failures}, (failures + 1) * @interval_ms)}
    end
  end

  defp wait(%{waiting: true} = watch, _), do: watch

  defp wait(watch, interval) do
    since = if watch.last, do: now() - watch.last, else: interval
    if since >= interval, do: ask(watch), else: Process.send_after(self(), :ask_notice_turn, interval - since)
    %{watch | waiting: true}
  end

  defp now, do: System.monotonic_time(:millisecond)
end
