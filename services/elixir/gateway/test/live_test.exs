defmodule Intercord.Gateway.LiveTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest

  alias Intercord.Gateway.{LiveFeed, LiveSocket}

  @endpoint Intercord.Gateway.Endpoint
  @path "/v1/channels/general/live"

  test "rejects missing upgrades, invalid cursors and unknown channels" do
    assert json_response(get(build_conn(), @path), 400)
    assert json_response(get(build_conn(), "/v1/channels/unknown/live"), 404)
    assert {:ok, nil} = LiveSocket.cursor("")
    assert {:ok, {"abc_1", 0}} = LiveSocket.cursor("seq=0&epoch=abc_1")
    assert {:ok, {"abc-1", 10}} = LiveSocket.cursor("epoch=abc-1&seq=10")

    for query <- [
          "epoch=a",
          "seq=1",
          "seq=1&seq=2&epoch=a",
          "epoch=a&seq=01",
          "epoch=a&seq=9007199254740992",
          "epoch=a&seq=-1",
          "epoch=a&seq=0&token=x"
        ] do
      assert {:error, :bad_request} = LiveSocket.cursor(query)
      assert json_response(get(build_conn(), @path <> "?" <> query), 400)
    end
  end

  test "replay is bounded and resets expired, foreign and future cursors" do
    channel = "arcade"
    {:ok, [%{epoch: epoch, seq: first}], _} = LiveFeed.subscribe(channel, nil)
    for _ <- 1..33, do: LiveFeed.publish(channel, :create)
    ready = %{op: "ready", epoch: epoch, seq: first + 33}
    reset = %{ready | op: "reset"}

    for cursor <- [{epoch, first}, {"stale", first + 33}, {epoch, first + 34}] do
      assert {:ok, [^reset, ^ready], _} = LiveFeed.subscribe(channel, cursor)
    end

    assert {:ok, frames, _} = LiveFeed.subscribe(channel, {epoch, first + 1})
    assert List.last(frames) == ready
    assert Enum.map(Enum.drop(frames, -1), & &1.seq) == Enum.to_list((first + 2)..(first + 33))
  end

  test "catalog streams are scoped separately from message streams" do
    origin = "https://catalog-#{System.unique_integer([:positive])}.test"
    community = "community-#{System.unique_integer([:positive])}"
    {:ok, [%{epoch: epoch, seq: 0}], _} =
      LiveFeed.subscribe_catalog(origin, community, nil)

    LiveFeed.publish_catalog(origin, community)
    assert_receive {:live, %{kind: "update", epoch: ^epoch, seq: 1}}
    {:ok, [%{epoch: ^epoch, seq: 1}], _} =
      LiveFeed.subscribe_catalog(origin, community, {epoch, 1})

    {:ok, [%{epoch: message_epoch, seq: message_seq}], _} = LiveFeed.subscribe("general", nil)
    LiveFeed.publish("general", :create)
    assert_receive {:live, %{kind: "create", epoch: ^message_epoch, seq: message_next}}
    assert message_next == message_seq + 1
  end

  test "heartbeats track delivered events and visibility revocation stops delivery" do
    original = Application.fetch_env!(:gateway, :retro_directory)
    on_exit(fn -> Application.put_env(:gateway, :retro_directory, original) end)
    assert {:push, [{:text, frame}], state} = LiveSocket.init({"general", nil})
    assert Jason.decode!(frame) == %{"op" => "ready", "epoch" => state.epoch, "seq" => state.seq}
    LiveFeed.publish("general", :delete)
    assert_receive {:live, event}
    assert {:push, {:text, data}, next} = LiveSocket.handle_info({:live, event}, state)
    assert Jason.decode!(data)["kind"] == "delete"
    ping = {~s({"op":"ping"}), opcode: :text}
    assert {:push, {:text, pong}, ^next} = LiveSocket.handle_in(ping, next)

    assert Jason.decode!(pong) == %{
             "op" => "pong",
             "epoch" => state.epoch,
             "seq" => state.seq + 1
           }

    assert {:stop, :normal, 1008, _} =
             LiveSocket.handle_in({~s({"op":"post"}), opcode: :text}, next)

    channels =
      Enum.map(original.channels, fn
        %{id: "general"} = c -> %{c | publicPermissions: "0"}
        c -> c
      end)

    Application.put_env(:gateway, :retro_directory, %{original | channels: channels})
    assert json_response(get(build_conn(), @path), 403)
    assert {:stop, :normal, 1008, _} = LiveSocket.init({"general", nil})
    assert {:stop, :normal, 1008, _} = LiveSocket.handle_in(ping, next)
    assert {:stop, :normal, 1008, _} = LiveSocket.handle_info({:live, event}, next)
  end
end
