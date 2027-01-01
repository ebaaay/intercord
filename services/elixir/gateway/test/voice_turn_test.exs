defmodule Intercord.Gateway.VoiceTurnTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{MemberProof, VoiceSignal, VoiceTurn}

  # Windows has no owner-only file mode, so the gateway cannot accept a secret there.
  @no_file_modes match?({:win32, _}, :os.type()) && "needs POSIX file modes"

  @secret String.duplicate("0123456789abcdef", 4)
  @urls "turn:turn.example.org:3478?transport=udp,turns:turn.example.org:5349?transport=tcp"

  # The time by which leases are kept, and the time that coturn sees.
  @clocks {1_000_000, 1_000_000}

  setup do
    config = %VoiceTurn{urls: String.split(@urls, ","), secret: @secret}

    lease = %{
      scope: {"https://intercord.test", "community"},
      session: "session-digest",
      member: "m_member",
      channel: "voice",
      seat: "listen",
      issued_at: 1_000_000,
      expires_at: 1_060_000
    }

    %{config: config, lease: lease}
  end

  describe "issue/4" do
    test "makes the password coturn derives from the shared secret", %{
      config: config,
      lease: lease
    } do
      assert {:ok, turn} = VoiceTurn.issue(config, lease, VoiceTurn.new_relay_id(), @clocks)
      assert turn.urls == config.urls
      assert turn.credential == Base.encode64(:crypto.mac(:hmac, :sha, @secret, turn.username))
    end

    test "fits the ready message that carries it", %{config: config, lease: lease} do
      now = System.system_time(:millisecond)
      lease = %{lease | expires_at: now + 60_000}
      assert {:ok, turn} = VoiceTurn.issue(config, lease, VoiceTurn.new_relay_id())

      message = %{
        version: 1,
        seq: 1,
        type: "ready",
        expires_in_ms: 60_000,
        resumed: false, resume_token: Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false),
        turn: turn
      }

      assert {:ok, %{"type" => "ready"}} = VoiceSignal.decode(Jason.encode!(message), :gateway, 1)

      # The same check notices a field it does not know.
      message = put_in(message.turn[:member], lease.member)
      assert {:error, _} = VoiceSignal.decode(Jason.encode!(message), :gateway, 1)
    end

    test "names nothing but an expiry and the relay ID", %{config: config, lease: lease} do
      ids = for _ <- 1..50, do: VoiceTurn.new_relay_id()
      assert Enum.uniq(ids) == ids
      assert Enum.all?(ids, &(&1 =~ ~r/\A[A-Za-z0-9_-]{22}\z/))
      [id | _] = ids

      # Coturn counts by the ID, so a renewal keeps it and only the time moves.
      assert {:ok, %{username: name}} = VoiceTurn.issue(config, lease, id, @clocks)
      assert name == "1059:" <> id
      later = %{lease | expires_at: 1_090_000}
      assert {:ok, %{username: name}} = VoiceTurn.issue(config, later, id, {1_030_000, 1_030_000})
      assert name == "1089:" <> id

      # Nothing else about the seat shows.
      other = %{lease | member: "m_other", session: "other", channel: "lounge", seat: "publish"}
      assert VoiceTurn.issue(config, other, id, @clocks) == VoiceTurn.issue(config, lease, id, @clocks)
    end

    test "refuses anything that is not a relay ID", %{config: config, lease: lease} do
      id = VoiceTurn.new_relay_id()

      for bad <- [
            nil,
            "",
            lease.member,
            "m_" <> MemberProof.mint(),
            "155149108183695360",
            "1551491081836953601234",
            binary_part(id, 0, 21),
            id <> "A",
            id <> "==",
            id <> "\n",
            # Another spelling of the same bytes would count as somebody else.
            String.duplicate("A", 21) <> "B",
            String.duplicate(":", 22)
          ] do
        assert VoiceTurn.issue(config, lease, bad, @clocks) == {:error, :invalid}
      end
    end

    test "never outlives the lease, counting the whole second coturn still accepts", %{
      config: config,
      lease: lease
    } do
      id = VoiceTurn.new_relay_id()

      for expires_at <- [1_060_000, 1_060_001, 1_060_999] do
        lease = %{lease | expires_at: expires_at}
        assert {:ok, turn} = VoiceTurn.issue(config, lease, id, @clocks)
        assert turn.expires_in_ms == 60_000
        assert String.starts_with?(turn.username, "1059:")
      end

      assert {:ok, %{expires_in_ms: 300_000, username: "1299:" <> _}} =
               VoiceTurn.issue(config, %{lease | expires_at: 9_000_000}, id, @clocks)
    end

    test "keeps the remaining time when the system clock has jumped", %{
      config: config,
      lease: lease
    } do
      id = VoiceTurn.new_relay_id()

      # Ahead of the clock that leases use, and behind it.
      assert {:ok, %{username: "4659:" <> _, expires_in_ms: 59_500}} =
               VoiceTurn.issue(config, lease, id, {1_000_000, 4_600_500})

      assert {:ok, %{username: "459:" <> _, expires_in_ms: 60_000}} =
               VoiceTurn.issue(config, lease, id, {1_000_000, 400_000})
    end

    test "refuses an ended lease, an unknown seat and voice that is off", %{
      config: config,
      lease: lease
    } do
      id = VoiceTurn.new_relay_id()

      for {config, lease} <- [
            {config, %{lease | expires_at: 1_000_000}},
            {config, %{lease | expires_at: 999_999}},
            {config, %{lease | expires_at: 1_000_999}},
            {config, %{lease | expires_at: nil}},
            {config, %{lease | seat: "speak"}},
            {config, Map.delete(lease, :seat)},
            {config, nil},
            {nil, lease},
            {{:off, :unset}, lease},
            {%{urls: config.urls, secret: @secret}, lease}
          ] do
        assert VoiceTurn.issue(config, lease, id, @clocks) == {:error, :invalid}
      end
    end

    test "never prints the secret", %{config: config} do
      refute inspect(config) =~ @secret
    end
  end

  describe "load/1" do
    setup do
      dir = Path.join(System.tmp_dir!(), "voice-turn-#{System.unique_integer([:positive])}")
      File.mkdir_p!(dir)
      on_exit(fn -> File.rm_rf!(dir) end)
      %{dir: dir}
    end

    test "is off without settings and with only one of them", %{dir: dir} do
      assert VoiceTurn.load(env(nil, nil)) == {:off, :unset}
      assert VoiceTurn.load(env(@urls, nil)) == {:off, :invalid}
      assert VoiceTurn.load(env(nil, file(dir, @secret))) == {:off, :invalid}
    end

    @tag skip: @no_file_modes
    test "reads an owner-only secret with or without its final newline", %{dir: dir} do
      for text <- [@secret, @secret <> "\n"] do
        assert {:ok, config} = VoiceTurn.load(env(@urls, file(dir, text)))
        assert config == %VoiceTurn{urls: String.split(@urls, ","), secret: @secret}
      end
    end

    @tag skip: @no_file_modes
    test "stays off when another user could read or replace the secret", %{dir: dir} do
      for mode <- [0o600, 0o440, 0o404, 0o444, 0o644] do
        assert VoiceTurn.load(env(@urls, file(dir, @secret, mode))) == {:off, :invalid}
      end

      link = Path.join(dir, "link")
      File.ln_s!(file(dir, @secret), link)

      for path <- [link, dir, Path.join(dir, "missing"), "secret", ""] do
        assert VoiceTurn.load(env(@urls, path)) == {:off, :invalid}
      end
    end

    test "stays off when the secret is not 32 bytes of lowercase hex", %{dir: dir} do
      for text <- [
            "",
            "\n",
            binary_part(@secret, 0, 63),
            @secret <> "0",
            @secret <> "\n\n",
            @secret <> "\r\n",
            " " <> @secret,
            String.upcase(@secret),
            String.duplicate("0", 64)
          ] do
        assert VoiceTurn.load(env(@urls, file(dir, text))) == {:off, :invalid}
      end
    end

    @tag skip: @no_file_modes
    test "accepts only exact TURN URLs", %{dir: dir} do
      path = file(dir, @secret)

      for urls <- [
            "turn:turn.example.org:3478?transport=udp",
            "turn:192.0.2.1:3478?transport=tcp",
            "turns:turn.example.org:443?transport=tcp"
          ] do
        assert {:ok, %{urls: [^urls]}} = VoiceTurn.load(env(urls, path))
      end

      udp = "turn:turn.example.org:3478?transport=udp"

      for urls <- [
            "",
            ",",
            udp <> ",",
            udp <> "," <> udp,
            udp <> ", turn:turn.example.org:3478?transport=tcp",
            Enum.map_join(1..5, ",", &"turn:t#{&1}.example.org:3478?transport=udp"),
            "stun:turn.example.org:3478?transport=udp",
            "turn:turn.example.org",
            "turn:turn.example.org:3478",
            "turn:turn.example.org:0?transport=udp",
            "turn:turn.example.org:65536?transport=udp",
            "turn:turn.example.org:3478?transport=sctp",
            "turn:turn.example.org:3478?transport=udp\n",
            "turn:user@turn.example.org:3478?transport=udp",
            "turn:TURN.example.org:3478?transport=udp",
            "turn:-turn.example.org:3478?transport=udp",
            "turn:turn..org:3478?transport=udp",
            "turn:localhost:3478?transport=udp",
            "turn:192.0.2.256:3478?transport=udp",
            "turn:192.0.2:3478?transport=udp",
            "turns:192.0.2.1:5349?transport=tcp",
            "turns:turn.example.org:5349?transport=udp"
          ] do
        assert VoiceTurn.load(env(urls, path)) == {:off, :invalid}
      end
    end
  end

  defp env(urls, path) do
    &Map.get(%{"INTERCORD_TURN_URLS" => urls, "INTERCORD_TURN_SECRET_FILE" => path}, &1)
  end

  defp file(dir, text, mode \\ 0o400) do
    path = Path.join(dir, "secret-#{System.unique_integer([:positive])}")
    File.write!(path, text)
    File.chmod!(path, mode)
    path
  end
end
