defmodule Intercord.Gateway.VoiceGrantTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.VoiceGrant

  setup do
    {public, private} = :crypto.generate_key(:eddsa, :ed25519)
    %{public: public, private: private}
  end

  test "issues an audience-bound signed grant and verifies it", %{public: public, private: private} do
    config = %{origin: "https://intercord.test", community: "community", key: private}
    member = "m_" <> Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
    lease = %{member: member, channel: "voice", seat: "publish", expires_at: 60_000}

    assert {:ok, response} = VoiceGrant.issue(config, lease, 1_000)
    assert response.version == 1
    assert response.channel_id == "voice"
    assert {:ok, fields} = VoiceGrant.verify(public, response.grant, 1_001)
    assert fields["audience"] == "intercord-sfu"
    assert fields["member"] == lease.member
    assert fields["expires_at"] == 60_000
  end

  test "rejects tampering, wrong keys and expiry", %{public: public, private: private} do
    config = %{origin: "https://intercord.test", community: "community", key: private}
    member = "m_" <> Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
    lease = %{member: member, channel: "voice", seat: "listen", expires_at: 60_000}
    assert {:ok, response} = VoiceGrant.issue(config, lease, 1_000)
    [prefix, rest] = String.split(response.grant, ".", parts: 2)
    <<first, tail::binary>> = rest
    tampered = prefix <> "." <> <<first + 1>> <> tail
    {other_public, _} = :crypto.generate_key(:eddsa, :ed25519)
    assert {:error, :invalid} = VoiceGrant.verify(public, tampered, 1_001)
    assert {:error, :invalid} = VoiceGrant.verify(other_public, response.grant, 1_001)
    assert {:error, :invalid} = VoiceGrant.verify(public, response.grant, 60_000)
  end
end
