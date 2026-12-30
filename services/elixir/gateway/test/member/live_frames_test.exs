defmodule Intercord.Gateway.Member.LiveFramesTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFrames, LiveSocket, NoticeTurns}

  @origin "https://intercord.test"
  @limit 600
  @too_many 4008
  @nothing ~s({"op":"watch","channel":null})

  # The shared 60 seconds must not end in the middle of a test.
  setup do
    :sys.suspend(LiveFrames)
    on_exit(fn -> :sys.resume(LiveFrames) end)
  end

  # A socket process. This test stands in for the worker and the client.
  defp socket(member) do
    parent = self()
    session = sha(random())

    pid =
      spawn_link(fn ->
        {:push, _, state} = ChannelLiveSocket.init({@origin, id(), session, nil})
        send(parent, {:open, self()})
        loop(parent, state)
      end)

    for _ <- 1..2, do: answer_auth(member, session)
    assert_receive {:open, ^pid}, 5_000
    pid
  end

  defp answer_auth(member, session) do
    {from, %{"op" => "auth"}} = command()
    respond(from, %{active(member) | sign_in: session})
  end

  defp loop(parent, state) do
    result =
      receive do
        {:client, texts} -> client(texts, state)
        {:control, opcode} -> ChannelLiveSocket.handle_control({"", opcode: opcode}, state)
        message -> ChannelLiveSocket.handle_info(message, state)
      end

    case result do
      {:ok, state} ->
        loop(parent, state)

      {:push, frames, state} ->
        for {:text, text} <- List.wrap(frames), do: send(parent, {:frame, self(), Jason.decode!(text)})
        loop(parent, state)

      {:stop, _, code, _} ->
        send(parent, {:closed, self(), code})
    end
  end

  # Frames that arrive together, as from one packet.
  defp client(texts, state) do
    Enum.reduce_while(texts, {:ok, state}, fn text, {:ok, state} ->
      case ChannelLiveSocket.handle_in({text, opcode: :text}, state) do
        {:ok, _} = next -> {:cont, next}
        other -> {:halt, other}
      end
    end)
  end

  defp say(pid, texts), do: send(pid, {:client, List.wrap(texts)})
  defp watch(channel), do: Jason.encode!(%{op: "watch", channel: channel})
  defp waiting(pid), do: pid |> Process.info(:message_queue_len) |> elem(1)

  test "a member's sockets share one limit, which a reconnect does not renew" do
    member = "m_" <> random()
    # Opening one counts as well.
    [first, second] = for _ <- 1..2, do: socket(member)
    other = socket("m_" <> random())
    for pid <- [first, second], do: say(pid, List.duplicate(@nothing, div(@limit, 2) - 1))
    refute_receive {:closed, _, _}, 200

    say(second, @nothing)
    assert_receive {:closed, ^second, @too_many}, 5_000
    session = sha(random())
    task = Task.async(fn -> ChannelLiveSocket.init({@origin, id(), session, nil}) end)
    answer_auth(member, session)
    assert {:stop, {:shutdown, _}, @too_many, nil} = Task.await(task)

    # Nobody else is concerned.
    say(other, ~s({"op":"ping"}))
    answer_auth("m", random())
    assert_receive {:frame, ^other, %{"op" => "pong"}}, 5_000

    # The other socket goes on in the next window.
    :sys.resume(LiveFrames)
    send(LiveFrames, :next_window)
    :sys.get_state(LiveFrames)
    say(first, ~s({"op":"ping"}))
    answer_auth(member, random())
    assert_receive {:frame, ^first, %{"op" => "pong"}}, 5_000
  end

  test "every kind of frame counts, and none over the limit reaches the worker" do
    member = "m_" <> random()
    texts = [~s({"op":"ping"}), ~s({"op":"reads"}), ~s({"op":"unread"}), watch("general"), ~s({"op":"new"}), "{", ""]
    kinds = for(text <- texts, do: {:client, [text]}) ++ [{:control, :ping}, {:control, :pong}]
    [one | _] = pids = for _ <- kinds, do: socket(member)
    say(one, List.duplicate(@nothing, @limit - length(pids) - 1))
    # The last one that is allowed.
    send(one, {:control, :ping})
    refute_receive {:closed, _, _}, 100

    for {pid, frame} <- Enum.zip(pids, kinds) do
      send(pid, frame)
      assert_receive {:closed, ^pid, @too_many}, 5_000
    end

    refute_receive {:"$gen_call", _, _}, 100
  end

  test "a guest's socket has the same limit" do
    {:push, _, state} = LiveSocket.init({"general", nil})
    ping = {~s({"op":"ping"}), opcode: :text}
    for _ <- 1..@limit, do: assert({:push, _, ^state} = LiveSocket.handle_in(ping, state))
    assert {:stop, _, @too_many, ^state} = LiveSocket.handle_in(ping, state)
    assert {:stop, _, @too_many, ^state} = LiveSocket.handle_control({"", opcode: :ping}, state)
  end

  test "a socket has one open change, and the last channel counts" do
    pids = for _ <- 1..3, do: socket("m_" <> random())
    # Nobody is checked meanwhile. Each socket waits for its first turn.
    for pid <- pids, do: say(pid, watch("first"))
    assert_receive {:"$gen_call", from, _}, 5_000
    Process.sleep(50)
    :sys.suspend(NoticeTurns)

    # As when somebody holds the key for the next channel.
    for pid <- pids, n <- 1..60, channel <- [nil, "channel-#{n}"], do: say(pid, watch(channel))
    Process.sleep(200)
    assert Enum.map(pids, &waiting/1) == [0, 0, 0]
    assert waiting(Process.whereis(NoticeTurns)) <= length(pids)
    :sys.resume(NoticeTurns)
    respond(from, %{})

    for _ <- pids do
      {from, asked} = command()
      assert %{"op" => "channel_read", "channel" => "channel-60"} = asked
      respond(from, %{})
    end

    for pid <- pids, do: assert_receive({:frame, ^pid, %{"op" => "watching", "channel" => "channel-60"}}, 5_000)
    assert :ets.info(NoticeTurns, :size) == 0
    refute_received {:closed, _, _}
  end

  test "one request for read notices is open at a time" do
    member = "m_" <> random()
    pid = socket(member)
    say(pid, ~s({"op":"reads"}))
    {from, %{"op" => "auth"}} = command()
    say(pid, List.duplicate(~s({"op":"reads"}), 20))
    respond(from, %{ok: false, error: "unavailable"})
    answer_auth(member, random())
    assert_receive {:frame, ^pid, %{"op" => "reads"}}, 5_000
    refute_receive {:"$gen_call", _, _}, 1_300
  end

  test "the count starts again by itself" do
    start_supervised!({LiveFrames, name: :short_window, window_ms: 50})
    for _ <- 1..(@limit + 1), do: LiveFrames.allow?("m", :short_window)
    wait_for_next_window(100)
  end

  defp wait_for_next_window(times) do
    unless LiveFrames.allow?("m", :short_window) do
      assert times > 0
      Process.sleep(20)
      wait_for_next_window(times - 1)
    end
  end
end
