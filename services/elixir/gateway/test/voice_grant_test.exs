defmodule Intercord.Gateway.VoiceGrantTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{MemberProof, VoiceGrant}

  setup do
    config = %{
      origin: "https://intercord.test",
      community: "community",
      key: :crypto.strong_rand_bytes(32)
    }

    lease = %{
      member: "m_" <> MemberProof.mint(),
      channel: "voice",
      seat: "listen",
      expires_at: 60_000
    }

    %{config: config, lease: lease, public: VoiceGrant.public_key(config)}
  end

  test "issues an audience-bound signed grant and verifies it", %{
    config: config,
    lease: lease,
    public: public
  } do
    assert {:ok, response} = VoiceGrant.issue(config, lease, 1_000)
    assert %{version: 1, channel_id: "voice", seat: "listen", expires_at: 60_000} = response

    assert {:ok, fields} = VoiceGrant.verify(public, response.grant, 1_001)

    assert fields == %{
             "version" => 1,
             "audience" => "intercord-sfu",
             "origin" => config.origin,
             "community" => config.community,
             "member" => lease.member,
             "channel_id" => "voice",
             "seat" => "listen",
             "issued_at" => 1_000,
             "expires_at" => 60_000
           }
  end

  test "rejects a changed claim, signature or domain", %{
    config: config,
    lease: lease,
    public: public
  } do
    assert {:ok, %{grant: grant}} = VoiceGrant.issue(config, lease, 1_000)
    assert {:ok, _} = VoiceGrant.verify(public, grant, 1_001)
    ["icvg1", payload, signature] = String.split(grant, ".")

    # The same claims with only the seat raised, under the original signature.
    raised =
      payload
      |> Base.url_decode64!(padding: false)
      |> String.replace(~s("listen"), ~s("publish"))
      |> Base.url_encode64(padding: false)

    assert raised != payload
    <<first, rest::binary>> = Base.url_decode64!(signature, padding: false)
    flipped = Base.url_encode64(<<Bitwise.bxor(first, 1), rest::binary>>, padding: false)

    # Signed by the right key, but without the versioned domain.
    seed = :crypto.strong_rand_bytes(32)
    {other, _} = :crypto.generate_key(:eddsa, :ed25519, seed)
    bare = :crypto.sign(:eddsa, :none, payload, [seed, :ed25519])
    bare = Base.url_encode64(bare, padding: false)

    for {key, token} <- [
          {public, "icvg1." <> raised <> "." <> signature},
          {public, "icvg1." <> payload <> "." <> flipped},
          {public, "icvg1." <> payload <> "." <> signature <> "="},
          {public, "icvg1." <> payload <> "." <> binary_part(signature, 0, 85)},
          {public, "icvg1." <> payload},
          {public, "icvg1.."},
          {public, payload <> "." <> signature},
          {public, "icp2." <> payload <> "." <> signature},
          {other, "icvg1." <> payload <> "." <> bare},
          {public, nil}
        ] do
      assert VoiceGrant.verify(key, token, 1_001) == {:error, :invalid}
    end
  end

  test "rejects a grant outside its lifetime and never outlives the lease", %{
    config: config,
    lease: lease,
    public: public
  } do
    assert {:ok, %{grant: grant}} = VoiceGrant.issue(config, lease, 1_000)
    assert {:ok, _} = VoiceGrant.verify(public, grant, 1_000)
    assert {:ok, _} = VoiceGrant.verify(public, grant, 59_999)
    assert VoiceGrant.verify(public, grant, 999) == {:error, :invalid}
    assert VoiceGrant.verify(public, grant, 60_000) == {:error, :invalid}

    assert VoiceGrant.issue(config, lease, 60_000) == {:error, :invalid}
    assert VoiceGrant.issue(config, %{lease | expires_at: 61_001}, 1_000) == {:error, :invalid}
  end

  test "each scope has its own key, separate from the admission key", %{
    config: config,
    lease: lease,
    public: public
  } do
    assert {:ok, %{grant: grant}} = VoiceGrant.issue(config, lease, 1_000)
    assert VoiceGrant.public_key(config) == public

    {admission, _} = :crypto.generate_key(:eddsa, :ed25519, config.key)
    assert VoiceGrant.verify(admission, grant, 1_001) == {:error, :invalid}

    for other <- [
          %{config | community: "other"},
          %{config | origin: "https://other.test"},
          %{config | key: :crypto.strong_rand_bytes(32)}
        ] do
      assert VoiceGrant.verify(VoiceGrant.public_key(other), grant, 1_001) == {:error, :invalid}
    end
  end
end
