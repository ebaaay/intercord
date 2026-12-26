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
      generation: 3,
      session: MemberProof.digest(MemberProof.mint()),
      seat_id: Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false),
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

    assert {session, fields} = Map.pop!(fields, "session")
    assert MemberProof.token?(session)

    assert fields == %{
             "version" => 2,
             "audience" => "intercord-sfu",
             "origin" => config.origin,
             "community" => config.community,
             "member" => lease.member,
             "generation" => 3,
             "seat_id" => lease.seat_id,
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
    ["icvg2", payload, signature] = String.split(grant, ".")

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
          {public, "icvg2." <> raised <> "." <> signature},
          {public, "icvg2." <> payload <> "." <> flipped},
          {public, "icvg2." <> payload <> "." <> signature <> "="},
          {public, "icvg2." <> payload <> "." <> binary_part(signature, 0, 85)},
          {public, "icvg2." <> payload},
          {public, "icvg2.."},
          {public, payload <> "." <> signature},
          {public, "icp2." <> payload <> "." <> signature},
          {public, "icvg1." <> payload <> "." <> signature},
          {other, "icvg2." <> payload <> "." <> bare},
          {public, nil}
        ] do
      assert VoiceGrant.verify(key, token, 1_001) == {:error, :invalid}
    end
  end

  test "the session binding is stable, keyed and scoped", %{config: config, lease: lease} do
    binding = fn config, lease ->
      {:ok, %{grant: grant}} = VoiceGrant.issue(config, lease, 1_000)
      {:ok, fields} = VoiceGrant.verify(VoiceGrant.public_key(config), grant, 1_001)
      fields["session"]
    end

    session = binding.(config, lease)
    assert binding.(config, %{lease | seat: "publish", channel: "other"}) == session

    raw = Base.decode16!(lease.session, case: :lower)

    for known <- [lease.session, raw],
        value <- [known, :crypto.hash(:sha256, known)] do
      refute session in [value, Base.url_encode64(value, padding: false)]
    end

    for {config, lease} <- [
          {config, %{lease | session: MemberProof.digest(MemberProof.mint())}},
          {%{config | community: "other"}, lease},
          {%{config | origin: "https://other.test"}, lease},
          {%{config | key: :crypto.strong_rand_bytes(32)}, lease}
        ] do
      refute binding.(config, lease) == session
    end
  end

  test "refuses to issue without an exact generation, session and seat ID", %{
    config: config,
    lease: lease
  } do
    for {key, bad} <- [
          generation: 0,
          generation: 9_007_199_254_740_992,
          generation: 1.0,
          generation: nil,
          session: nil,
          session: String.upcase(lease.session),
          session: MemberProof.mint(),
          seat_id: nil,
          seat_id: "",
          seat_id: lease.seat_id <> "A",
          seat_id: MemberProof.mint()
        ] do
      assert VoiceGrant.issue(config, Map.put(lease, key, bad), 1_000) == {:error, :invalid}
    end
  end

  test "never issues for an empty origin or community", %{config: config, lease: lease} do
    for key <- [:origin, :community] do
      assert VoiceGrant.issue(%{config | key => ""}, lease, 1_000) == {:error, :invalid}
    end
  end

  test "rejects a signed payload with any second spelling", %{config: config, lease: lease} do
    {public, private} = :crypto.generate_key(:eddsa, :ed25519)
    {:ok, %{grant: grant}} = VoiceGrant.issue(config, lease, 1_000)
    ["icvg2", payload, _] = String.split(grant, ".")
    json = Base.url_decode64!(payload, padding: false)

    sign = fn json ->
      signed = "icvg2." <> Base.url_encode64(json, padding: false)
      signature = :crypto.sign(:eddsa, :none, signed, [private, :ed25519])
      signed <> "." <> Base.url_encode64(signature, padding: false)
    end

    assert {:ok, _} = VoiceGrant.verify(public, sign.(json), 1_001)
    "{" <> rest = json
    {seat, others} = json |> Jason.decode!() |> Map.pop!("seat")

    for spelling <- [
          # The last duplicate wins here. Another parser may take the first.
          ~s({"seat":"publish",) <> rest,
          "{ " <> rest,
          json <> "\n",
          String.replace(json, ~s("seat"), ~s("\\u0073eat")),
          String.replace(json, "https://", "https:\\/\\/"),
          String.trim_trailing(Jason.encode!(others), "}") <> ~s(,"seat":"#{seat}"})
        ] do
      assert spelling != json
      assert map_size(Jason.decode!(spelling)) == 12
      assert VoiceGrant.verify(public, sign.(spelling), 1_001) == {:error, :invalid}
    end

    for key <- ["origin", "community"] do
      empty = json |> Jason.decode!() |> Map.put(key, "") |> Jason.encode!()
      assert VoiceGrant.verify(public, sign.(empty), 1_001) == {:error, :invalid}
    end
  end

  test "rejects correctly signed claims that are not the exact format", %{
    config: config,
    lease: lease
  } do
    # A test key, so malformed claims carry a valid signature.
    {public, private} = :crypto.generate_key(:eddsa, :ed25519)
    {:ok, %{grant: grant}} = VoiceGrant.issue(config, lease, 1_000)
    ["icvg2", payload, _] = String.split(grant, ".")
    valid = payload |> Base.url_decode64!(padding: false) |> Jason.decode!()

    sign = fn claims ->
      signed = "icvg2." <> Base.url_encode64(Jason.encode!(claims), padding: false)
      signature = :crypto.sign(:eddsa, :none, signed, [private, :ed25519])
      signed <> "." <> Base.url_encode64(signature, padding: false)
    end

    assert {:ok, ^valid} = VoiceGrant.verify(public, sign.(valid), 1_001)

    changed =
      for {key, value} <- [
            {"version", 1},
            {"version", 2.0},
            {"audience", "other"},
            {"member", "guest"},
            {"generation", 0},
            {"generation", "3"},
            {"session", lease.session},
            {"session", nil},
            {"seat_id", ""},
            {"seat_id", 1},
            {"seat", "speak"},
            {"extra", true}
          ],
          do: Map.put(valid, key, value)

    missing = for key <- Map.keys(valid), do: Map.delete(valid, key)

    for claims <- changed ++ missing do
      assert VoiceGrant.verify(public, sign.(claims), 1_001) == {:error, :invalid}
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
