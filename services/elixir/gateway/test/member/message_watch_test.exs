defmodule Intercord.Gateway.Member.MessageWatchTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{ChannelLiveSocket, LiveFeed}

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

    refute_received {:"$gen_call", _, _}
  end
end
