defmodule Intercord.Gateway.ChannelLiveSocket do
  @moduledoc """
  Authenticated, content-free notices: the channel catalog changed, or messages
  changed in the one channel that the client watches (`MessageWatch`). A client can
  also ask to hear which other channel (`UnreadFeed`) or private thread of theirs
  (`ThreadFeed`) has a new message, and who is typing in the watched one
  (`MemberTyping`).
  """
  @behaviour WebSock

  alias Intercord.Gateway.{LiveFeed, MemberStore, MemberTyping, MessageWatch, NoticeTurns, ReadFeed, ThreadFeed, UnreadFeed}
  alias Intercord.Gateway.Member.Fields
  alias Intercord.Gateway.LiveFrames

  @max_frame 256
  @max_retries 5
  @retry_ms 250
  @max_pending 32
  @reads_ms 1_000

  @impl true
  def init({origin, community, session, cursor}) do
    # Keep the sign-in's ID instead of the bearer's digest. The bearer is
    # replaced during the socket's life, and using an old one ends the sign-in.
    with {:ok, sign_in, member} <- authorize(session),
         true <- LiveFrames.allow?(member),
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
        typing: MemberTyping.new()
      }

      {:push, Enum.map(frames, &encode/1), state}
    else
      false -> LiveFrames.close(nil)
      # Also for a member with too many sockets. A client tries again after this
      # code, each time later, and reads by polling meanwhile. 1008 would sign it out.
      {:error, reason} when reason in [:temporary, :full] -> {:stop, :normal, 1013, nil}
      _ -> {:stop, :normal, 1008, nil}
    end
  end

  @impl true
  def handle_in(frame, state), do: LiveFrames.count(state.member, state, fn -> read(frame, state) end)

  # A ping of the protocol itself, which the web server has answered already.
  @impl true
  def handle_control(_, state), do: LiveFrames.count(state.member, state, fn -> {:ok, state} end)

  defp read({data, opcode: :text}, state) when byte_size(data) <= @max_frame do
    case Jason.decode(data) do
      {:ok, %{"op" => "ping"} = ping} when map_size(ping) == 1 ->
        deliver(%{op: "pong", epoch: state.epoch, seq: state.seq}, state)

      {:ok, %{"op" => "watch", "channel" => channel} = watch} when map_size(watch) == 2 ->
        if is_nil(channel) or Fields.valid_id?(channel),
          do: {:ok, %{state | watch: MessageWatch.watch(state.watch, channel), typing: MemberTyping.watch(state.typing, nil)}},
          else: {:stop, :normal, 1008, state}

      {:ok, %{"op" => "watch", "channel" => channel, "typing" => true} = watch} when map_size(watch) == 3 ->
        if Fields.valid_id?(channel),
          do: {:ok, %{state | watch: MessageWatch.watch(state.watch, channel), typing: MemberTyping.watch(state.typing, channel)}},
          else: {:stop, :normal, 1008, state}

      {:ok, %{"op" => "watch", "thread" => thread} = watch} when map_size(watch) == 2 ->
        if Fields.valid_thread_id?(thread),
          do: {:ok, %{state | watch: MessageWatch.watch(state.watch, {:thread, thread}), typing: MemberTyping.watch(state.typing, nil)}},
          else: {:stop, :normal, 1008, state}

      {:ok, %{"op" => "threads"} = ask} when map_size(ask) == 1 ->
        ThreadFeed.follow({state.origin, state.community}, state.sign_in, state.member)
        {:ok, state}

      {:ok, %{"op" => "typing", "channel" => channel} = mark} when map_size(mark) == 2 ->
        if Fields.valid_id?(channel),
          do: {:ok, typed(MemberTyping.typed(state.typing, channel), state)},
          else: {:stop, :normal, 1008, state}

      # Only on request: an older client closes on a frame it does not know.
      {:ok, %{"op" => "reads"} = ask} when map_size(ask) == 1 ->
        # One retry at a time.
        if is_map_key(state, :asking_reads),
          do: {:ok, state},
          else: handle_info(:follow_reads, Map.put(state, :asking_reads, true))

      {:ok, %{"op" => "unread"} = ask} when map_size(ask) == 1 ->
        UnreadFeed.follow({state.origin, state.community}, state.sign_in, state.member)
        {:ok, Map.delete(state, :unread_mentions)}

      {:ok, %{"op" => "unread", "mentions" => true} = ask} when map_size(ask) == 2 ->
        UnreadFeed.follow_mentions({state.origin, state.community}, state.sign_in, state.member)
        {:ok, Map.put(state, :unread_mentions, true)}

      _ ->
        {:stop, :normal, 1008, state}
    end
  end

  defp read(_, state), do: {:stop, :normal, 1008, state}

  @impl true
  def handle_info({:live, event}, state) do
    # The change may have hidden the watched channel, and nothing may show later
    # that messages arrive there.
    state = Map.replace_lazy(%{state | seq: event.seq}, :watch, &MessageWatch.recheck/1)
    state = Map.replace_lazy(state, :typing, &MemberTyping.changed/1)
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

  def handle_info({:post_checked, channel, result, began}, state) do
    case MemberTyping.checked(state.typing, channel, result, began) do
      :revoked ->
        {:stop, :normal, 1008, state}

      # Whoever may post may read, so this member's own check can wait as well.
      {:tell, _} = answer ->
        {:ok, typed(answer, %{state | watch: MessageWatch.readable(state.watch, channel, began)})}

      answer ->
        {:ok, typed(answer, state)}
    end
  end

  def handle_info({:typing, _, member}, %{member: member} = state), do: {:ok, state}

  def handle_info({:typing, channel, member}, %{typing: %{channel: channel}} = state) do
    cond do
      MessageWatch.readable?(state.watch) -> {:ok, %{state | typing: MemberTyping.heard(state.typing, member)}}
      # The answer about this member's own typing will say it too.
      state.typing.asking -> {:ok, state}
      # Too old, so ask for the next mark. A change has already asked.
      true -> {:ok, %{state | watch: MessageWatch.refresh(state.watch)}}
    end
  end

  # The socket may have waited for the worker. A change that was announced
  # meanwhile is in the mailbox already and goes first.
  def handle_info(:typing_due, state) do
    send(self(), :show_typing)
    {:ok, state}
  end

  # The reader's right may have ended since these members typed.
  def handle_info(:show_typing, state) do
    {members, typing} = MemberTyping.take(state.typing)
    state = %{state | typing: typing}

    if members != [] and MessageWatch.readable?(state.watch) and not is_map_key(state, :pending),
      do: {:push, [encode(%{op: "typing", channel: typing.channel, members: members})], state},
      else: {:ok, state}
  end

  # An opted-in client gets mentions for its watched channel from the page.
  def handle_info({:unread, channel, _}, %{watch: %{channel: channel}, unread_mentions: true} = state),
    do: {:ok, state}

  def handle_info({:unread, channel, _, _}, %{watch: %{channel: channel}, unread_mentions: true} = state),
    do: {:ok, state}

  # The client follows the messages of this channel already.
  def handle_info({:unread, channel, _}, %{watch: %{channel: channel, answer: false}} = state), do: {:ok, state}

  def handle_info({:unread, channel, message, count}, %{unread_mentions: true} = state),
    do: {:push, [encode(%{op: "unread", channel: channel, message: message, mentions: count})], state}

  def handle_info({:unread, channel, message, _}, state), do: handle_info({:unread, channel, message}, state)

  # `UnreadFeed` has just asked the worker about this sign-in and the channel.
  def handle_info({:unread, channel, message}, state),
    do: {:push, [encode(%{op: "unread", channel: channel, message: message})], state}

  def handle_info({:thread, thread, _, _}, %{watch: %{channel: {:thread, thread}, answer: false}} = state), do: {:ok, state}

  # `ThreadFeed` has just asked the worker about this sign-in and the thread.
  def handle_info({:thread, thread, channel, message}, state) do
    frame = %{op: "thread", thread: thread, channel: channel}
    {:push, [encode(if(message, do: Map.put(frame, :message, message), else: frame))], state}
  end

  # The first frame says that later changes will be announced, so a client that
  # reads its state now misses none.
  def handle_info(:follow_reads, state) do
    case ReadFeed.subscribe({state.origin, state.community}, state.sign_in) do
      :ok ->
        {:push, [encode(%{op: "reads"})], Map.delete(state, :asking_reads)}

      {:error, :revoked} ->
        {:stop, :normal, 1008, state}

      {:error, :temporary} ->
        Process.send_after(self(), :follow_reads, :rand.uniform(@retry_ms * @max_retries))
        {:ok, state}
    end
  end

  def handle_info({:reads, sign_in}, %{sign_in: sign_in} = state), do: {:ok, state}

  # Every frame needs a check by the one storage worker, and the client then reads
  # its state again. So changes within a second or two share one frame, and the
  # sockets of one member do not all ask at the same moment.
  def handle_info({:reads, _}, %{reads_due: true} = state), do: {:ok, state}

  def handle_info({:reads, _}, state) do
    Process.send_after(self(), :reads_due, @reads_ms + :rand.uniform(@reads_ms))
    {:ok, Map.put(state, :reads_due, true)}
  end

  def handle_info(:reads_due, state),
    do: deliver(%{op: "reads"}, Map.delete(state, :reads_due))

  def handle_info({:reauthorize, attempt}, %{pending: frames} = state),
    do: flush(frames, attempt, Map.delete(state, :pending))

  def handle_info({:DOWN, ref, :process, _, _}, %{monitor: ref} = state),
    do: {:stop, {:shutdown, :restart}, state}

  def handle_info(_, state), do: {:ok, state}

  defp typed({:ask, typing}, state) do
    NoticeTurns.ask_post({state.sign_in, state.member}, typing.channel)
    %{state | typing: typing}
  end

  defp typed({:tell, typing}, state) do
    LiveFeed.publish_typing(state.origin, state.community, typing.channel, state.member)
    %{state | typing: typing}
  end

  defp typed({:ok, typing}, state), do: %{state | typing: typing}

  defp authorize(session) do
    case MemberStore.request(%{op: "auth", session: session}) do
      {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}}
      when is_binary(member) and is_binary(sign_in) ->
        {:ok, sign_in, member}

      {:error, code} when code in [401, 403] -> {:error, :revoked}
      _ -> {:error, :temporary}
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
