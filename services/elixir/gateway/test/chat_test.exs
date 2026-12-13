defmodule Intercord.Gateway.ChatTest do
  use ExUnit.Case, async: false

  import Phoenix.ConnTest
  import Plug.Conn
  import ExUnit.CaptureLog

  alias Intercord.Gateway.{LabStore, Retro}

  @endpoint Intercord.Gateway.Endpoint
  @token String.duplicate("a", 64)
  @path "/v1/channels/general/messages"
  @directory "/v1/communities/#{Retro.id()}/channels"
  @body %{nonce: "retry-1", content: "  New high score! 🎮\n"}

  defp lab(%{tmp_dir: tmp} = context) do
    opts = [
      origin: "https://intercord.test",
      token_hash: :crypto.hash(:sha256, @token),
      path: Path.join(tmp, "chat.dets"),
      limit: Map.get(context, :limit, 10)
    ]

    start_supervised!({LabStore, opts})
    Application.put_env(:gateway, :lab, opts)
    on_exit(fn -> Application.delete_env(:gateway, :lab) end)
    %{opts: opts}
  end

  defp client(token \\ @token) do
    build_conn()
    |> put_req_header("authorization", "Bearer " <> token)
    |> put_req_header("content-type", "application/json; charset=utf-8")
  end

  defp send_message(body, path \\ @path), do: post(client(), path, Jason.encode!(body))
  defp history(path \\ @path), do: get(build_conn(), path) |> json_response(200)

  defp latest do
    doc = get(build_conn(), @directory) |> json_response(200)
    Enum.find(doc["channels"], &(&1["id"] == "general"))["latestMessageId"]
  end

  test "public directory and sample conversations agree on channels and authors" do
    directory = get(build_conn(), @directory)
    assert get_resp_header(directory, "access-control-allow-origin") == ["*"]
    assert %{"channels" => channels, "members" => members} = json_response(directory, 200)
    assert Enum.find(channels, &(&1["id"] == "announcements"))["type"] == "announcement"
    assert Enum.find(members, &(&1["id"] == "guest"))["name"] == "Lab guest"

    for member <- members do
      assert member["color"] =~ ~r/^#[a-fA-F0-9]{6}$/
    end

    for channel <- channels do
      assert channel["type"] in ["text", "announcement"]
      assert channel["category"] != "" and channel["topic"] != ""
      messages = history("/v1/channels/#{channel["id"]}/messages")
      assert length(messages) in 1..50
      assert channel["latestMessageId"] == List.last(messages)["id"]
      assert Enum.sort_by(messages, & &1["createdAt"]) == messages

      for message <- messages do
        assert Enum.any?(members, &(&1["id"] == message["authorId"]))
        assert {:ok, _, 0} = DateTime.from_iso8601(message["createdAt"])
      end
    end

    assert json_response(get(build_conn(), "/v1/communities/retro/channels"), 404)
    assert json_response(get(build_conn(), "/v1/channels/unknown/messages"), 404)
  end

  test "sends are disabled by default even with a well-formed bearer token" do
    assert json_response(send_message(@body), 401)
  end

  describe "configured private lab" do
    @describetag :tmp_dir
    setup :lab

    test "public directory advances only the posted channel and exposes only the message ID" do
      before = json_response(get(build_conn(), @directory), 200)
      sent = json_response(send_message(@body), 200)
      directory = get(build_conn(), @directory)

      assert get_resp_header(directory, "cache-control") == ["no-store"]
      refute directory.resp_body =~ @token
      refute directory.resp_body =~ @body.nonce
      refute directory.resp_body =~ "New high score!"
      assert sent["id"] == List.last(history())["id"]

      general = Enum.find(before["channels"], &(&1["id"] == "general"))
      refute general["latestMessageId"] == sent["id"]

      path = ["channels", Access.filter(&(&1 == general)), "latestMessageId"]
      expected = put_in(before, path, sent["id"])

      assert json_response(directory, 200) == expected
    end

    test "checks authentication and channel before accepting writes" do
      assert json_response(post(build_conn(), @path), 401)
      assert json_response(post(client("wrong"), @path, Jason.encode!(@body)), 401)
      assert json_response(send_message(@body, "/v1/channels/announcements/messages"), 403)
      assert json_response(send_message(@body, "/v1/channels/unknown/messages"), 404)
      refute Enum.any?(history(), &(&1["authorId"] == "guest"))
    end

    test "enforces public and guest permissions on every route", %{tmp_dir: tmp} do
      original = Application.fetch_env!(:gateway, :retro_directory)
      on_exit(fn -> Application.put_env(:gateway, :retro_directory, original) end)
      sent = json_response(send_message(@body), 200)
      target = @path <> "/" <> sent["id"]
      path = Path.join(tmp, "roles.json")
      grant = %{type: "member", id: "guest", allow: "68608", deny: "0"}

      for {type, id, bit} <- [
            {"role", "everyone", "1024"},
            {"role", "everyone", "65536"},
            {"member", "guest", "1024"},
            {"member", "guest", "65536"},
            {"member", "guest", "2048"}
          ] do
        deny = %{type: type, id: id, allow: "0", deny: bit}
        general = if type == "role", do: [deny, grant], else: [deny]
        config = %{permissionOverwrites: %{general: general, announcements: [grant]}}
        File.write!(path, Jason.encode!(config))
        Application.put_env(:gateway, :retro_directory, Retro.load!(path))

        if type == "role" do
          assert json_response(get(build_conn(), @path), 403)
          refute latest()
          directory = json_response(get(build_conn(), @directory), 200)
          refute Enum.any?(directory["channels"], &(&1["id"] == "general"))
        else
          assert latest() == sent["id"]
          assert List.last(history()) == sent
        end

        assert json_response(send_message(@body), 403)
        assert json_response(patch(client(), target, Jason.encode!(%{content: "edit"})), 403)
        assert json_response(delete(client(), target), 403)
        assert json_response(send_message(@body, "/v1/channels/announcements/messages"), 403)
      end
    end

    test "requires bounded JSON, rejects author and route overrides and ignores query input" do
      assert json_response(post(client(), @path, "{"), 400)
      assert json_response(post(client(), @path, String.duplicate("x", 16_385)), 413)

      text = put_req_header(client(), "content-type", "text/plain")
      assert json_response(post(text, @path, Jason.encode!(@body)), 415)

      for body <- [
            %{},
            %{content: "hi"},
            %{nonce: "ok"},
            %{@body | nonce: nil},
            %{@body | nonce: "bad nonce"},
            %{@body | nonce: String.duplicate("x", 129)},
            %{@body | content: 123},
            %{@body | content: " \t\n"},
            %{@body | content: "abc\0"},
            %{@body | content: String.duplicate("😀", 2001)},
            Map.put(@body, :replyTo, nil),
            Map.put(@body, :replyTo, 1),
            Map.put(@body, :replyTo, "invalid/id"),
            Map.put(@body, :authorId, "mina"),
            Map.put(@body, :channel_id, "general")
          ] do
        assert json_response(send_message(body, @path <> "?content=test&nonce=test"), 422)
      end

      assert json_response(send_message(%{@body | content: String.duplicate("😀", 2000)}), 200)
    end

    test "only authenticated guests can change guest posts in that text channel" do
      sent = json_response(send_message(@body), 200)
      path = @path <> "/" <> sent["id"]
      edit = Jason.encode!(%{content: "replacement"})

      assert json_response(patch(client("bad"), path, edit), 401)
      assert json_response(delete(build_conn(), path), 401)
      assert json_response(patch(client(), @path <> "/general-1", edit), 403)
      assert json_response(delete(client(), @path <> "/general-1"), 403)
      assert json_response(delete(client(), "/v1/channels/announcements/messages/guest-1"), 403)
      assert json_response(patch(client(), "/v1/channels/sega/messages/guest-1", edit), 404)
      assert json_response(delete(client(), "/v1/channels/sega/messages/guest-1"), 404)
      assert json_response(patch(client(), path, Jason.encode!(%{content: "  "})), 422)
      assert json_response(patch(client(), path, Jason.encode!(@body)), 422)
      assert List.last(history()) == sent
    end

    test "existing three-field lab rows remain readable, editable and replayable", %{opts: opts} do
      original = %{
        id: "guest-12",
        content: @body.content,
        authorId: "guest",
        createdAt: "2026-01-01T12:00:00.000Z"
      }

      key = {opts[:origin], "general", @body.nonce}
      :ok = :dets.insert(LabStore, {key, 12, original})
      :ok = :dets.sync(LabStore)
      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert latest() == original.id
      assert json_response(send_message(@body), 200) == List.last(history())
      path = @path <> "/" <> original.id
      updated = patch(client(), path, Jason.encode!(%{content: "edited"})) |> json_response(200)
      assert json_response(send_message(@body), 200) == updated
    end

    test "replies require a live target in the same channel and bind the nonce to it" do
      assert json_response(send_message(Map.put(@body, :replyTo, "sega-1")), 404)
      assert json_response(send_message(Map.put(@body, :replyTo, "missing")), 404)

      payload = Map.put(@body, :replyTo, "general-1")
      sent = json_response(send_message(payload), 200)
      assert sent["replyTo"] == "general-1"
      assert json_response(send_message(%{payload | replyTo: "general-2"}), 409)
      assert json_response(send_message(@body), 409)
      reply = %{payload | replyTo: sent["id"], nonce: "second"}
      assert json_response(send_message(reply, "/v1/channels/sega/messages"), 404)
      response = json_response(send_message(reply), 200)
      assert response["replyTo"] == sent["id"]
      assert List.last(history()) == response

      assert json_response(delete(client(), @path <> "/" <> sent["id"]), 200)
      assert json_response(send_message(reply), 200) == response
      assert json_response(send_message(%{reply | nonce: "third"}), 404)
      assert latest() == response["id"]
    end

    test "edits and tombstones survive restarts without resetting the original nonce", %{
      opts: opts
    } do
      initial = latest()
      body = Map.put(@body, :replyTo, initial)
      sent = json_response(send_message(body), 200)
      path = @path <> "/" <> sent["id"]
      edit = Jason.encode!(%{content: "new version"})
      edited = json_response(patch(client(), path, edit), 200)
      assert {:ok, _, 0} = DateTime.from_iso8601(edited["editedAt"])
      assert Map.delete(edited, "editedAt") == %{sent | "content" => "new version"}

      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert List.last(history()) == edited
      assert latest() == sent["id"]
      assert json_response(send_message(body), 200) == edited
      assert json_response(send_message(%{body | content: "new version"}), 409)
      assert json_response(delete(client(), path), 200) == %{"id" => sent["id"]}
      assert latest() == initial

      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert latest() == initial
      assert json_response(send_message(body), 410)
      assert json_response(send_message(%{body | content: "another version"}), 409)
      assert json_response(patch(client(), path, edit), 404)
      assert json_response(delete(client(), path), 404)
      refute Enum.any?(history(), &(&1["authorId"] == "guest"))
      refute json_response(send_message(%{body | nonce: "fresh"}), 200)["id"] == sent["id"]
    end

    test "only one concurrent send commits and a changed retry conflicts" do
      replies =
        1..12
        |> Task.async_stream(fn _ -> send_message(@body) |> json_response(200) end)
        |> Enum.uniq()

      assert [{:ok, result}] = replies
      assert result["authorId"] == "guest"
      assert result["content"] == @body.content
      assert {:ok, _, 0} = DateTime.from_iso8601(result["createdAt"])
      assert Enum.filter(history(), &(&1["authorId"] == "guest")) == [result]
      assert json_response(send_message(%{@body | content: "changed"}), 409)

      other = "/v1/channels/nintendo/messages"
      assert json_response(send_message(@body, other), 200)["id"] != result["id"]
    end

    @tag limit: 60
    test "restores ordered recent history and older nonces after a restart", %{opts: opts} do
      messages =
        for i <- 1..52 do
          send_message(%{@body | nonce: "n#{i}"}) |> json_response(200)
        end

      assert history() == Enum.drop(messages, 2)
      stop_supervised!(LabStore)
      start_supervised!({LabStore, opts})
      assert history() == Enum.drop(messages, 2)
      assert json_response(send_message(%{@body | nonce: "n1"}), 200) == hd(messages)
      assert json_response(send_message(%{@body | nonce: "n1", content: "changed"}), 409)
      last = List.last(messages)
      assert json_response(delete(client(), @path <> "/" <> last["id"]), 200)
      assert history() == Enum.slice(messages, 1, 50)
      assert latest() == Enum.at(messages, -2)["id"]
      refute json_response(send_message(@body), 200)["id"] in Enum.map(messages, & &1["id"])

      stop_supervised!(LabStore)
      start_supervised!({LabStore, Keyword.put(opts, :origin, "https://other.test")})
      refute Enum.any?(history(), &(&1["authorId"] == "guest"))
    end

    @tag limit: 1
    test "the shared send limit applies across channels but allows retries" do
      message = json_response(send_message(@body), 200)
      assert json_response(send_message(@body, "/v1/channels/nintendo/messages"), 429)
      path = @path <> "/" <> message["id"]
      assert json_response(patch(client(), path, Jason.encode!(%{content: "changed"})), 429)
      assert json_response(delete(client(), path), 429)
      assert json_response(send_message(@body), 200) == message
    end

    test "does not log the token or message body or enable cross-origin posts" do
      log =
        capture_log(fn ->
          sent = send_message(@body)
          assert json_response(sent, 200)
          assert get_resp_header(sent, "access-control-allow-origin") == []
        end)

      refute log =~ @token
      refute log =~ "New high score!"
    end
  end
end
