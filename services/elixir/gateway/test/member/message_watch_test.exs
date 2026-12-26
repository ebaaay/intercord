defmodule Intercord.Gateway.Member.MessageWatchTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed, NoticeTurns}

  @origin "https://intercord.test"

  # A real socket process between the live feed and this test, which stands in
  # for the worker and the client.
  defp socket(session, member \\ "m_" <> random()) do
    parent = self()

    pid =
      spawn_link(fn ->
        {:push, frames, state} = ChannelLiveSocket.init({@origin, id(), session, nil})
        send(parent, {:frames, self(), decoded(frames)})
        loop(parent, state)
      end)

    for _ <- 1..2, do: answer(%{"op" => "auth", "session" => session}, active(member))
    assert_receive {:frames, ^pid, [%{"op" => "ready"}]}, 1_000
    pid
  end

  defp loop(parent, state) do
    result =
      receive do
        {:client, text} -> ChannelLiveSocket.handle_in({text, opcode: :text}, state)
        message -> ChannelLiveSocket.handle_info(message, state)
      end

    case result do
      {:ok, state} ->
        loop(parent, state)

      {:push, frames, state} ->
        send(parent, {:frames, self(), decoded(frames)})
        loop(parent, state)

      {:stop, _, code, _} ->
        send(parent, {:closed, self(), code})
    end
  end

  defp decoded(frames), do: for({:text, text} <- List.wrap(frames), do: Jason.decode!(text))
  defp say(pid, frame), do: send(pid, {:client, Jason.encode!(frame)})
  defp publish(channel, kind), do: LiveFeed.publish_message(@origin, id(), channel, kind)

  defp check(session, channel, reply) do
    assert_receive {:"$gen_call", from, {_, bytes, _}}, 3_000
    assert Jason.decode!(bytes) == %{"op" => "channel_read", "session" => session, "channel" => channel}
    respond(from, reply)
  end

  defp watching(session, channel \\ "general") do
    pid = socket(session)
    say(pid, %{op: "watch", channel: channel})
    check(session, channel, %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching", "channel" => ^channel}]}, 1_000
    pid
  end

  test "a watching client hears of each kind of change after a fresh check, without content" do
    session = sha(random())
    pid = watching(session)

    for kind <- [:create, :update, :delete] do
      publish("general", kind)
      check(session, "general", %{})
      kind = Atom.to_string(kind)
      assert_receive {:frames, ^pid, [frame]}, 1_000
      assert frame == %{"op" => "message", "channel" => "general", "kind" => kind}
    end

    # Other channels and communities stay silent and cost no check.
    publish("staff", :create)
    LiveFeed.publish_message(@origin, "another-community", "general", :create)
    LiveFeed.publish_message("https://other.test", id(), "general", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}
  end

  test "a burst becomes one check and one frame for each kind" do
    session = sha(random())
    pid = watching(session)
    for _ <- 1..40, kind <- [:create, :delete], do: publish("general", kind)
    check(session, "general", %{})
    assert_receive {:frames, ^pid, [%{"kind" => "create"}, %{"kind" => "delete"}]}, 1_000
    refute_receive {:"$gen_call", _, _}, 700
  end

  test "a lost permission stops the notices, and a lost session ends the socket" do
    session = sha(random())
    pid = watching(session)
    publish("general", :create)
    check(session, "general", %{ok: false, error: "denied"})
    assert_receive {:frames, ^pid, [%{"op" => "unwatched", "channel" => "general"}]}, 1_000
    publish("general", :delete)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}

    # Asking again is allowed, and refused the same way.
    say(pid, %{op: "watch", channel: "staff"})
    check(session, "staff", %{ok: false, error: "denied"})
    assert_receive {:frames, ^pid, [%{"op" => "unwatched", "channel" => "staff"}]}, 1_000

    pid = watching(session)
    publish("general", :create)
    check(session, "general", %{ok: false, error: "unauthorized"})
    assert_receive {:closed, ^pid, 1008}, 1_000
    refute_received {:frames, _, _}
  end

  test "a busy worker delays a notice and loses none" do
    session = sha(random())
    pid = watching(session)
    publish("general", :create)
    check(session, "general", %{ok: false, error: "unavailable"})
    publish("general", :delete)
    check(session, "general", %{ok: false, error: "unknown"})
    refute_received {:frames, _, _}
    check(session, "general", %{})
    assert_receive {:frames, ^pid, [%{"kind" => "create"}, %{"kind" => "delete"}]}, 1_000
  end

  test "changing the channel forgets the old one" do
    session = sha(random())
    pid = watching(session)
    publish("general", :create)
    :sys.get_state(LiveFeed)
    say(pid, %{op: "watch", channel: "news"})
    check(session, "news", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching", "channel" => "news"}]}, 1_000
    publish("general", :create)
    refute_receive {:"$gen_call", _, _}, 700

    say(pid, %{op: "watch", channel: nil})
    publish("news", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}
  end

  # The time of each check that arrives within `ms`, each answered with `reply`.
  defp checks(ms, reply, seen \\ []) do
    started = System.monotonic_time(:millisecond)

    receive do
      {:"$gen_call", from, {_, bytes, _}} ->
        if Jason.decode!(bytes)["op"] == "channel_read", do: respond(from, reply)
        now = System.monotonic_time(:millisecond)
        checks(max(ms - (now - started), 0), reply, [now | seen])
    after
      ms -> Enum.reverse(seen)
    end
  end

  defp gaps(times), do: times |> Enum.chunk_every(2, 1, :discard) |> Enum.map(fn [a, b] -> b - a end)

  test "one socket checks at most twice a second, whatever it asks and hears" do
    session = sha(random())
    pid = watching(session)

    # Events all the time.
    spawn_link(fn ->
      for _ <- 1..150 do
        publish("general", :create)
        Process.sleep(10)
      end
    end)

    allowed = checks(1_700, %{})
    assert length(allowed) in 2..4
    assert Enum.all?(gaps(allowed), &(&1 >= 495)), inspect(gaps(allowed))

    # A client that names a refused channel again and again.
    spawn_link(fn ->
      for _ <- 1..150 do
        say(pid, %{op: "watch", channel: "staff"})
        Process.sleep(10)
      end
    end)

    refused = checks(1_700, %{ok: false, error: "denied"})
    assert length(refused) in 2..4
    assert Enum.all?(gaps(refused), &(&1 >= 495)), inspect(gaps(refused))
  end

  test "many sockets share one limit, and each gets its turn" do
    session = sha(random())
    for _ <- 1..12, do: watching(session)
    Process.sleep(600)
    publish("general", :create)
    times = checks(900, %{})
    # One after the other with a pause, and none twice before all had one.
    assert length(times) == 12
    assert Enum.all?(gaps(times), &(&1 >= 24)), inspect(gaps(times))
    for _ <- 1..12, do: assert_receive({:frames, _, [%{"op" => "message"}]}, 100)
  end

  test "a busy worker is asked less and less often" do
    session = sha(random())
    watching(session)
    publish("general", :create)
    waits = 4_200 |> checks(%{ok: false, error: "unavailable"}) |> gaps()
    assert [first, second | _] = waits
    assert first in 990..1_300 and second in 1_490..1_800, inspect(waits)
  end

  test "a change of rights checks the channel before anything happens in it" do
    session = sha(random())
    member = "m_" <> random()
    pid = socket(session, member)
    say(pid, %{op: "watch", channel: "general"})
    check(session, "general", %{})
    assert_receive {:frames, ^pid, [%{"op" => "watching"}]}, 1_000

    changed = fn reply ->
      LiveFeed.publish_catalog(@origin, id())

      for _ <- 1..2 do
        {from, asked} = command()

        case asked["op"] do
          "auth" -> respond(from, active(member))
          "channel_read" -> respond(from, reply)
        end
      end

      assert_receive {:frames, ^pid, [%{"op" => "event", "kind" => "update"}]}, 1_000
    end

    # Still allowed: nothing but the directory's own notice.
    changed.(%{})
    refute_receive {:frames, ^pid, _}, 100
    changed.(%{ok: false, error: "denied"})
    assert_receive {:frames, ^pid, [%{"op" => "unwatched", "channel" => "general"}]}, 1_000

    # The next message there is no news to this client.
    publish("general", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, _, _}
  end

  test "signing out closes that session's sockets at once and no others" do
    token = random()
    mine = watching(sha(token))
    other = watching(sha(random()))
    task = Task.async(fn -> delete(auth(token), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => sha(token)}, %{})
    assert Task.await(task).status == 204
    assert_receive {:closed, ^mine, 1008}, 200
    refute_receive {:closed, ^other, _}, 200

    # A refusal keeps the session.
    kept = random()
    pid = watching(sha(kept))
    task = Task.async(fn -> delete(auth(kept), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => sha(kept)}, %{ok: false, error: "denied"})
    assert Task.await(task).status == 403
    refute_receive {:closed, ^pid, _}, 200
  end

  test "a missing channel and an older worker mean no notices, without asking again" do
    for error <- ["not_found", "invalid"] do
      session = sha(random())
      pid = socket(session)
      say(pid, %{op: "watch", channel: "general"})
      check(session, "general", %{ok: false, error: error})
      assert_receive {:frames, ^pid, [%{"op" => "unwatched"}]}, 1_000
      refute_receive {:"$gen_call", _, _}, 1_200
    end
  end

  test "a socket that closes gives its turn to the next" do
    {:ok, turns} = GenServer.start_link(NoticeTurns, nil)
    parent = self()

    waiter = fn name, kind, act ->
      spawn(fn ->
        GenServer.cast(turns, {:ask, kind, self()})
        send(parent, :asked)
        receive do: (:notice_turn -> send(parent, {:turn, name}))
        act.()
      end)

      assert_receive :asked
    end

    done = fn used? -> fn -> GenServer.cast(turns, {:done, self(), used?}) end end
    hold = fn -> receive do: (:go -> :ok) end
    waiter.(:first, :notice, hold)
    assert_receive {:turn, :first}
    for n <- 1..3, do: waiter.({:notice, n}, :notice, done.(true))
    for n <- 1..2, do: waiter.({:answer, n}, :answer, done.(false))
    refute_receive {:turn, _}, 60
    %{turn: {first, _}} = :sys.get_state(turns)
    Process.exit(first, :kill)

    # New answers go first, but only every second time.
    order =
      for _ <- 1..5 do
        assert_receive {:turn, name}, 200
        name
      end

    assert order == [{:answer, 1}, {:notice, 1}, {:answer, 2}, {:notice, 2}, {:notice, 3}]
  end

  test "a client from before this version never gets a frame it does not know" do
    pid = socket(sha(random()))
    publish("general", :create)
    refute_receive {:"$gen_call", _, _}, 700
    refute_received {:frames, ^pid, _}
  end

  test "malformed requests end the socket" do
    for frame <- [
          %{op: "watch"},
          %{op: "watch", channel: ""},
          %{op: "watch", channel: "a b"},
          %{op: "watch", channel: 1},
          %{op: "watch", channel: ["general"]},
          %{op: "watch", channel: "general", since: 1},
          %{op: "unwatch"}
        ] do
      pid = socket(sha(random()))
      say(pid, frame)
      assert_receive {:closed, ^pid, 1008}, 1_000
    end

    # One frame is at most 256 bytes.
    pid = socket(sha(random()))
    send(pid, {:client, ~s({"op":"ping"}) <> String.duplicate(" ", 244)})
    assert_receive {:closed, ^pid, 1008}, 1_000
    refute_received {:"$gen_call", _, _}
  end
end
