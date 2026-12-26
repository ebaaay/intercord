defmodule Intercord.Gateway.VoiceSignalTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.VoiceSignal

  test "accepts the bounded versioned control messages" do
    messages = [
      %{version: 1, type: "join", channel_id: "voice-1", seat: "listen"},
      %{version: 1, type: "offer", sdp: "v=0\\r\\n"},
      %{version: 1, type: "answer", sdp: "v=0\\r\\n"},
      %{version: 1, type: "candidate", candidate: "candidate:1 1 UDP 1 192.0.2.1 9 typ host", sdp_mid: "0", sdp_mline_index: 0},
      %{version: 1, type: "renew"},
      %{version: 1, type: "leave"},
      %{version: 1, type: "mute", muted: true},
      %{version: 1, type: "error", code: "lease_expired"}
    ]

    for message <- messages do
      assert {:ok, decoded} = VoiceSignal.decode(Jason.encode!(message))
      assert decoded == stringify_keys(message)
    end
  end

  test "rejects unknown fields and client authorization claims" do
    valid = %{version: 1, type: "join", channel_id: "voice-1", seat: "listen"}

    for invalid <- [
          Map.put(valid, :extra, true),
          Map.put(valid, :allowed, true),
          Map.put(valid, :grant, "opaque"),
          Map.put(valid, :token, "secret"),
          %{valid | channel_id: "../voice"},
          %{valid | seat: "admin"},
          %{valid | version: 2}
        ] do
      assert {:error, :invalid} = VoiceSignal.decode(Jason.encode!(invalid))
    end
  end

  test "bounds descriptions and candidates" do
    assert {:ok, _} = VoiceSignal.decode(Jason.encode!(%{version: 1, type: "offer", sdp: String.duplicate("x", 16_384)}))
    assert {:error, :invalid} = VoiceSignal.decode(Jason.encode!(%{version: 1, type: "offer", sdp: String.duplicate("x", 16_385)}))
    assert {:ok, _} = VoiceSignal.decode(Jason.encode!(%{version: 1, type: "candidate", candidate: String.duplicate("x", 4_096)}))
    assert {:error, :invalid} = VoiceSignal.decode(Jason.encode!(%{version: 1, type: "candidate", candidate: "https://example.invalid/ice"}))
    assert {:error, :invalid} = VoiceSignal.decode(Jason.encode!(%{version: 1, type: "candidate", candidate: "x", sdp_mline_index: 129}))
  end

  test "rejects duplicate keys and malformed JSON" do
    for invalid <- [
          ~s({"version":1,"version":1,"type":"leave"}),
          ~s({"version":1,"type":"leave","type":"join"}),
          ~s({"version":1,"type":"leave",}),
          ~s({"version":1,"type":"leave"} trailing),
          "not-json"
        ] do
      assert {:error, :invalid} = VoiceSignal.decode(invalid)
    end
  end

  defp stringify_keys(map), do: Map.new(map, fn {key, value} -> {Atom.to_string(key), value} end)
end
