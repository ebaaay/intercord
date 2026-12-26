defmodule Intercord.Gateway.MessageWatch do
  @moduledoc """
  The one channel whose messages a live socket watches.

  A client names it with `{"op":"watch","channel":"general"}`, or with `null` for
  none. The answer is `watching`, or `unwatched` when the member may not read the
  channel. After that, `message` says that messages were created, updated or
  deleted, never which ones or what they say.

  The worker checks the session and the channel before every one of these
  frames. Events that arrive while a check waits are sent together, and the wait
  grows with the number of connected clients, because they all ask the same
  worker and then read the channel. A lost event does no harm: a client reads
  the changes since its last visit from the database.
  """

  alias Intercord.Gateway.MemberStore

  # The most checks for one socket is one in this time.
  @interval_ms 500
  @spread_ms 100
  # With many clients, together at most about 50 checks a second.
  @per_client_ms 20
  @max_wait_ms 5_000

  defstruct channel: nil, answer: false, kinds: [], timer: nil, last: nil, failures: 0

  def new, do: %__MODULE__{}

  @doc "Watch another channel. The answer waits for its turn like an event."
  def watch(watch, nil), do: %{watch | channel: nil, answer: false, kinds: []}
  def watch(watch, channel), do: schedule(%{watch | channel: channel, answer: true, kinds: []}, 1)

  def message(%{channel: channel} = watch, channel, kind, clients) when is_binary(channel) do
    kinds = if kind in watch.kinds, do: watch.kinds, else: watch.kinds ++ [kind]
    schedule(%{watch | kinds: kinds}, max(@spread_ms, clients * @per_client_ms))
  end

  def message(watch, _, _, _), do: watch

  @doc "The frames to send now, or `:revoked` when the session is over."
  def flush(%{channel: nil} = watch, _session), do: {:ok, [], %{watch | timer: nil}}

  def flush(%{channel: channel} = watch, session) do
    watch = %{watch | timer: nil, last: now()}

    case MemberStore.request(%{op: "channel_read", session: session, channel: channel}) do
      {:ok, reply} when map_size(reply) == 0 ->
        answer = if watch.answer, do: [%{op: "watching", channel: channel}], else: []
        events = for kind <- watch.kinds, do: %{op: "message", channel: channel, kind: kind}
        {:ok, answer ++ events, %{watch | answer: false, kinds: [], failures: 0}}

      {:error, 401} ->
        :revoked

      # Permission lost, channel removed, or a worker from before this command.
      {:error, code} when code in [403, 404, 422] ->
        {:ok, [%{op: "unwatched", channel: channel}], new()}

      # Nothing is lost by waiting, so a busy worker does not end the socket.
      _ ->
        failures = min(watch.failures + 1, 8)
        {:ok, [], schedule(%{watch | failures: failures}, failures * @interval_ms)}
    end
  end

  defp schedule(%{timer: nil} = watch, spread) do
    since = if watch.last, do: now() - watch.last, else: @interval_ms
    wait = max(@interval_ms - since, 0) + :rand.uniform(min(spread, @max_wait_ms))
    %{watch | timer: Process.send_after(self(), :watched_messages, wait)}
  end

  defp schedule(watch, _), do: watch

  defp now, do: System.monotonic_time(:millisecond)
end
