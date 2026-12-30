defmodule Intercord.Gateway.UnavailableChannelTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest
  import Plug.Conn

  alias Intercord.Gateway.{LabStore, LiveFeed, LiveSocket, Retro}

  @endpoint Intercord.Gateway.Endpoint
  @moduletag :tmp_dir
  @token String.duplicate("a", 64)
  @post %{nonce: "one", content: "Hello"}
  @discord_post Map.put(@post, :enforce_nonce, true)
  @missing_access ~s({"code":50001,"message":"Missing Access"})

  setup %{tmp_dir: tmp} do
    opts = [
      origin: "https://intercord.test",
      token_hash: :crypto.hash(:sha256, @token),
      path: Path.join(tmp, "chat.dets"),
      limit: 100
    ]

    start_supervised!({LabStore, opts})
    Application.put_env(:gateway, :lab, opts)
    original = Retro.configured_directory()

    on_exit(fn ->
      Application.delete_env(:gateway, :lab)
      Retro.put_directory(original)
    end)

    # The two directories differ only in #sega.
    channels = original.channels
    {[sega], others} = Enum.split_with(channels, &(&1.id == "sega"))

    without = fn bits ->
      %{original | channels: Enum.map(channels, &if(&1.id == "sega", do: %{&1 | publicPermissions: bits}, else: &1))}
    end

    %{
      sega: sega,
      general: Enum.find(channels, &(&1.id == "general")),
      absent: %{original | channels: others},
      # Not visible at all, and visible without its history.
      hidden: [without.("0"), without.("1024"), without.("65536")]
    }
  end

  defp call(method, path, body \\ nil, token \\ @token) do
    conn = put_req_header(build_conn(), "content-type", "application/json")
    conn = if token, do: put_req_header(conn, "authorization", "Bearer " <> token), else: conn
    conn = dispatch(conn, @endpoint, method, path, body && Jason.encode!(body))
    {conn.status, conn.resp_headers, conn.resp_body}
  end

  defp requests(channel, message) do
    v1 = "/v1/channels/#{channel.id}"
    v10 = "/api/v10/channels/#{channel.discordId}/messages"
    edit = %{content: "Edited"}

    old =
      for {method, path, body} <- [
            {:get, v1 <> "/messages", nil},
            {:get, v1 <> "/live", nil},
            {:get, v1 <> "/live?seq=01", nil},
            {:post, v1 <> "/messages", @post},
            {:post, v1 <> "/messages", %{}},
            {:post, v1 <> "/messages", Map.put(@post, :replyTo, message.id)},
            {:patch, v1 <> "/messages/" <> message.id, edit},
            {:patch, v1 <> "/messages/sega-1", edit},
            {:delete, v1 <> "/messages/" <> message.id, nil}
          ],
          do: {method, path, body, 403, ~s({"error":"Forbidden"})}

    discord =
      for {method, path, body} <- [
            {:get, v10, nil},
            {:get, v10 <> "?limit=1", nil},
            {:get, v10 <> "?before=" <> message.wire, nil},
            {:post, v10, @discord_post},
            {:post, v10, %{}},
            {:patch, v10 <> "/" <> message.wire, edit},
            {:delete, v10 <> "/" <> message.wire, nil}
          ],
          do: {method, path, body, 403, @missing_access}

    [{:get, "/v1/public/live/" <> channel.id, nil, 404, ~s({"error":"Not Found"})} | old ++ discord]
  end

  defp write(channel, nonce) do
    path = "/api/v10/channels/#{channel.discordId}/messages"
    {200, _, body} = call(:post, path, %{@discord_post | nonce: nonce})
    message = Jason.decode!(body)
    %{id: message["intercord_id"], wire: message["id"]}
  end

  test "every route has one answer for a channel that cannot be opened", context do
    message = write(context.sega, "one")

    for {method, path, body, status, answer} <- requests(context.sega, message) do
      Retro.put_directory(context.absent)
      absent = call(method, path, body)
      assert {^status, _, ^answer} = absent, "#{method} #{path}"

      for directory <- context.hidden do
        Retro.put_directory(directory)
        assert call(method, path, body) == absent, "#{method} #{path}"
      end
    end
  end

  test "a write without the token learns nothing about its channel", context do
    message = write(context.sega, "one")
    writes = for {method, path, body, _, _} <- requests(context.sega, message), method != :get, do: {method, path, body}

    for directory <- [context.absent | context.hidden], {method, path, body} <- writes, token <- [nil, "wrong"] do
      Retro.put_directory(directory)
      assert {401, _, ~s({"error":"Unauthorized"})} = call(method, path, body, token)
    end
  end

  test "a message elsewhere and one that never existed are one answer", context do
    elsewhere = write(context.sega, "sega")
    write(context.general, "used")
    Retro.put_directory(hd(context.hidden))
    v1 = "/v1/channels/general/messages"
    v10 = "/api/v10/channels/#{context.general.discordId}/messages"

    # A nonce that was used for something else is a conflict before the reply counts.
    for {nonce, status} <- [{"used", 409}, {"new", 404}] do
      [found, missing] =
        for wire <- [elsewhere.wire, "1"] do
          reference = %{channel_id: context.general.discordId, message_id: wire}
          call(:post, v10, Map.put(%{@discord_post | nonce: nonce}, :message_reference, reference))
        end

      assert {^status, _, _} = found
      assert found == missing
      reply = fn id -> call(:post, v1, Map.put(%{@post | nonce: nonce}, :replyTo, id)) end
      assert {^status, _, _} = reply.(elsewhere.id)
      assert reply.(elsewhere.id) == reply.("guest-99")
    end

    for {base, found, missing} <- [{v1, elsewhere.id, "guest-99"}, {v10, elsewhere.wire, "1"}],
        {method, body} <- [{:patch, %{content: "Edited"}}, {:delete, nil}] do
      answer = call(method, base <> "/" <> found, body)
      assert {404, _, _} = answer
      assert answer == call(method, base <> "/" <> missing, body)
    end
  end

  test "an open live connection ends the same way for a hidden and a deleted channel", context do
    ping = {~s({"op":"ping"}), opcode: :text}
    original = Retro.configured_directory()

    for directory <- [context.absent | context.hidden] do
      Retro.put_directory(original)
      assert {:push, _, state} = LiveSocket.init({"sega", nil})
      LiveFeed.publish("sega", :create)
      assert_receive {:live, event}
      Retro.put_directory(directory)
      assert {:stop, :normal, 1008, ^state} = LiveSocket.handle_in(ping, state)
      assert {:stop, :normal, 1008, _} = LiveSocket.handle_info({:live, event}, state)
      assert {:stop, :normal, 1008, nil} = LiveSocket.init({"sega", nil})
    end
  end

  test "a channel that can be read but not written to still says so", context do
    announcements = Enum.find(Retro.configured_directory().channels, &(&1.id == "announcements"))
    assert {200, _, _} = call(:get, "/api/v10/channels/#{announcements.discordId}/messages")

    for {path, body} <- [
          {"/v1/channels/announcements/messages", @post},
          {"/api/v10/channels/#{announcements.discordId}/messages", @discord_post}
        ],
        do: assert({403, _, ~s({"error":"Forbidden"})} = call(:post, path, body))

    assert {200, _, _} = call(:get, "/v1/channels/#{context.general.id}/messages")
  end
end
