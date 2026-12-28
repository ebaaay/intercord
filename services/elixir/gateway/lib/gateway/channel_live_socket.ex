defmodule Intercord.Gateway.ChannelLiveSocket do
  @moduledoc """
  Authenticated, content-free notices: the channel catalog changed, or messages
  changed in the one channel that the client watches (`MessageWatch`).
  """
  @behaviour WebSock

  alias Intercord.Gateway.{LiveFeed, MemberStore, MessageWatch, Typing}
  alias Intercord.Gateway.Member.Fields

  @max_frame 256
  @max_retries 5
  @retry_ms 250
  @max_pending 32

  @impl true
  def init({origin, community, session, cursor}) do
    # Keep the sign-in's ID instead of the bearer's digest. The bearer is
    # replaced during the socket's life, and using an old one ends the sign-in.
    with {:ok, sign_in, member} <- authorize(session),
         {:ok, frames, feed} <- LiveFeed.subscribe_catalog(origin, community, cursor, member),
         {:ok, _, _} <- authorize(sign_in) do
      ready = List.last(frames)

      state = %{
        origin: origin,
        community: community,
        sign_in: sign_in,
        member: member,
        # To recognize a sign-out: of the newest bearer and the one before.
        fingerprints: [LiveFeed.fingerprint(session)],
        epoch: ready.epoch,
        seq: ready.seq,
        monitor: Process.monitor(feed),
        watch: MessageWatch.new(),
        typing: nil,
        last_typing: nil
      }

      {:push, Enum.map(frames, &encode/1), state}
    else
      # Also for a member with too many sockets. A client tries again after this
      # code, each time later, and reads by polling meanwhile. 1008 would sign it out.
      {:error, reason} when reason in [:temporary, :full] -> {:stop, :normal, 1013, nil}
      _ -> {:stop, :normal, 1008, nil}
    end
  end

  @impl true
  def handle_in({data, opcode: :text}, state) when byte_size(data) <= @max_frame do
    case Jason.decode(data) do
      {:ok, %{"op" => "ping"} = ping} when map_size(ping) == 1 ->
        deliver(%{op: "pong", epoch: state.epoch, seq: state.seq}, state)

      {:ok, %{"op" => "watch", "channel" => channel} = watch} when map_size(watch) == 2 ->
        watch(state, channel, false)

      {:ok, %{"op" => "watch", "channel" => channel, "typing" => true} = watch} when map_size(watch) == 3 ->
        watch(state, channel, true)

      {:ok, %{"op" => "typing", "channel" => channel} = frame} when map_size(frame) == 2 ->
        if Fields.valid_id?(channel), do: typing_start(state, channel), else: {:stop, :normal, 1008, state}

      _ ->
        {:stop, :normal, 1008, state}
    end
  end

  def handle_in(_, state), do: {:stop, :normal, 1008, state}

  @impl true
  def handle_info({:live, event}, state) do
    # The change may have hidden the watched channel, and nothing may show later
    # that messages arrive there.
    state = Map.replace_lazy(%{state | seq: event.seq}, :watch, &MessageWatch.recheck/1)
    deliver(event, state)
  end

  def handle_info({:message, channel, kind}, %{watch: watch} = state),
    do: {:ok, %{state | watch: MessageWatch.message(watch, channel, kind)}}

  def handle_info({:session_ended, old}, state),
    do: if(old in state.fingerprints, do: {:stop, :normal, 1008, state}, else: {:ok, state})

  def handle_info({:session_renewed, old, new}, state),
    do: {:ok, if(old in state.fingerprints, do: %{state | fingerprints: [new, old]}, else: state)}

  def handle_info(:ask_notice_turn, state),
    do: {:ok, %{state | watch: MessageWatch.ask(state.watch, {state.sign_in, state.member})}}

  def handle_info({:notice_checked, channel, result, began}, state) do
    case MessageWatch.checked(state.watch, channel, result, began) do
      {:ok, [], watch} -> {:ok, %{state | watch: watch}}
      {:ok, frames, watch} -> {:push, Enum.map(frames, &encode/1), %{state | watch: watch}}
      :revoked -> {:stop, :normal, 1008, state}
    end
  end

  def handle_info({:reauthorize, attempt}, %{pending: frames} = state),
    do: flush(frames, attempt, Map.delete(state, :pending))

  def handle_info(:typing_poll, state) do
    Process.send_after(self(), :typing_poll, 400)

    if typing_ready?(state) do
      Typing.poll(scope(state, state.watch.channel), state.sign_in, state.member, state.typing)
    end

    {:ok, state}
  end

  def handle_info({:typing_checked, {_, _, channel} = scope, checked, began}, state) do
    changed = state.watch.changed

    if channel == state.watch.channel and is_integer(state.typing) do
      marks =
        if quiet?(state) and (changed == nil or began > changed),
          do: Enum.filter(Typing.fresh(scope, state.member, state.typing), &(&1 in checked)),
          else: []

      seen = Enum.reduce(checked, state.typing, fn mark, seen -> max(elem(mark, 2), seen) end)

      frames =
        for {_, member, _, timestamp, _} <- marks,
            do: encode(%{op: "typing", channel: channel, member: member, timestamp: timestamp})

      state = %{state | typing: seen}
      if frames == [], do: {:ok, state}, else: {:push, frames, state}
    else
      {:ok, state}
    end
  end

  def handle_info({:DOWN, ref, :process, _, _}, %{monitor: ref} = state),
    do: {:stop, {:shutdown, :restart}, state}

  def handle_info(_, state), do: {:ok, state}

  defp watch(state, channel, typing) do
    if is_nil(channel) or Fields.valid_id?(channel) do
      enabled = typing and channel != nil
      if enabled and state.typing == nil, do: Process.send_after(self(), :typing_poll, 400)
      seen = if enabled, do: Typing.version(), else: state.typing && false
      {:ok, %{state | watch: MessageWatch.watch(state.watch, channel), typing: seen}}
    else
      {:stop, :normal, 1008, state}
    end
  end

  defp typing_start(state, channel) do
    now = System.monotonic_time(:millisecond)

    if (state.last_typing == nil or now - state.last_typing >= 1_000) and quiet?(state) do
      Typing.start(scope(state, channel), state.sign_in, state.member)
      {:ok, %{state | last_typing: now}}
    else
      {:ok, state}
    end
  end

  defp typing_ready?(state),
    do: is_integer(state.typing) and is_binary(state.watch.channel) and quiet?(state)

  defp quiet?(state),
    do:
      not state.watch.waiting and not Map.has_key?(state, :pending) and
        Process.info(self(), :message_queue_len) == {:message_queue_len, 0}

  defp scope(state, channel), do: {state.origin, state.community, channel}

  defp authorize(session) do
    case MemberStore.request(%{op: "auth", session: session}) do
      {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}}
      when is_binary(member) and is_binary(sign_in) ->
        {:ok, sign_in, member}

      {:error, code} when code in [401, 403] ->
        {:error, :revoked}

      _ ->
        {:error, :temporary}
    end
  end

  # While a retry is pending, later frames wait behind it so that the sequence
  # stays in order. Only the retry itself starts another timer.
  defp deliver(frame, %{pending: frames} = state) when length(frames) < @max_pending,
    do: {:ok, %{state | pending: frames ++ [frame]}}

  defp deliver(_, %{pending: _} = state), do: {:stop, :normal, 1013, state}
  defp deliver(frame, state), do: flush([frame], 0, state)

  # One event makes every socket ask the store at once, which can fill its
  # queue. A random wait spreads them out. Nothing is sent before the check.
  defp flush(frames, attempt, state) do
    case authorize(state.sign_in) do
      {:ok, _, _} ->
        {:push, Enum.map(frames, &encode/1), state}

      {:error, :revoked} ->
        {:stop, :normal, 1008, state}

      {:error, :temporary} when attempt < @max_retries ->
        wait = :rand.uniform(@retry_ms * (attempt + 1))
        Process.send_after(self(), {:reauthorize, attempt + 1}, wait)
        {:ok, Map.put(state, :pending, frames)}

      {:error, :temporary} ->
        {:stop, :normal, 1013, state}
    end
  end

  defp encode(frame), do: {:text, Jason.encode!(frame)}
end
