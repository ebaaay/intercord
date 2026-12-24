defmodule Intercord.Gateway.MemberProof do
  @moduledoc """
  Verify a scoped Intercord ID assertion, or a host-signed offer for a later,
  explicit Join. Neither is a session. Storage must atomically spend the
  corresponding proof digest even when an authenticated operation is denied.

  Proofs and offers are explicit wire versions. `icp1` and `ica1` retain the
  pre-canonical-identity format: they have no Discord ID and keep legacy
  admission semantics. `icp2` and `ica2` carry a verified canonical Discord
  user ID. Signatures, offer MACs, claim layouts and replay digests are all
  domain-separated by version.
  """

  @legacy_keys ~w(iss aud community_id sub jti iat exp intent)
  @canonical_keys ~w(iss aud community_id discord_id sub jti iat exp intent)
  @max_ms 120_000
  @max_discord_id 18_446_744_073_709_551_615
  @unauthorized {:error, 401}

  def verify(config, proof) when is_binary(proof) do
    case proof do
      "icp1." <> body when byte_size(body) in 1..8187 -> verify_legacy(config, body)
      "icp2." <> body when byte_size(body) in 1..8187 -> verify_canonical(config, body)
      _ -> @unauthorized
    end
  rescue
    ArgumentError -> @unauthorized
    ErlangError -> @unauthorized
  end

  def verify(_, _), do: @unauthorized

  # Preserve the exact pre-canonical claim order and signature domain. A
  # legacy proof never invents a canonical Discord ID.
  defp verify_legacy(config, body) do
    with {:ok, claims} <- signed_claims(config, "icp1.", @legacy_keys, body),
         %{
           "iss" => iss,
           "aud" => aud,
           "community_id" => id,
           "sub" => member,
           "jti" => jti,
           "iat" => issued,
           "exp" => expires,
           "intent" => intent
         } <- claims,
         true <- iss == config.issuer and aud == config.origin and id == config.community,
         true <- member?(member) and token?(jti) and intent in ["join", "resume"],
         true <- live?(issued, expires) do
      {:ok,
       %{
         version: 1,
         member: member,
         jti: jti,
         issued: issued,
         expires: expires,
         intent: intent
       }}
    else
      _ -> @unauthorized
    end
  end

  # Canonical proofs add the verified Discord ID while retaining the exact
  # ordered claim layout and the `icp2.` signature domain.
  defp verify_canonical(config, body) do
    with {:ok, claims} <- signed_claims(config, "icp2.", @canonical_keys, body),
         %{
           "iss" => iss,
           "aud" => aud,
           "community_id" => id,
           "discord_id" => discord_id,
           "sub" => member,
           "jti" => jti,
           "iat" => issued,
           "exp" => expires,
           "intent" => intent
         } <- claims,
         true <- iss == config.issuer and aud == config.origin and id == config.community,
         true <-
           snowflake?(discord_id) and member?(member) and token?(jti) and
             intent in ["join", "resume"],
         true <- live?(issued, expires) do
      {:ok,
       %{
         version: 2,
         member: member,
         discord_id: discord_id,
         jti: jti,
         issued: issued,
         expires: expires,
         intent: intent
       }}
    else
      _ -> @unauthorized
    end
  end

  defp signed_claims(config, prefix, keys, body) do
    with [payload, signature] <- String.split(body, ".", parts: 2),
         {:ok, <<sig::binary-size(64)>>} <- decode(signature),
         true <-
           :crypto.verify(:eddsa, :none, prefix <> payload, sig, [config.public, :ed25519]),
         {:ok, bytes} <- decode(payload),
         {:ok, %Jason.OrderedObject{values: pairs} = obj} <-
           Jason.decode(bytes, objects: :ordered_objects),
         true <- Enum.map(pairs, &elem(&1, 0)) == keys and Jason.encode!(obj) == bytes do
      {:ok, Map.new(pairs)}
    else
      _ -> :error
    end
  end

  # Bind the offer to *this* inactive revision, operator, identity pin,
  # selected proof version and original lifetime. Legacy `ica1` offers retain
  # the exact five-element layout and `ica1.` MAC domain. Canonical `ica2`
  # offers include the verified Discord ID as the second element and use a
  # separate `ica2.` MAC domain.
  def offer(config, %{intent: "join", version: 1} = proof, revision) do
    body = Jason.encode!([proof.member, proof.jti, proof.issued, proof.expires, revision])
    payload = encode(body)
    "ica1." <> payload <> "." <> encode(mac(config, "ica1.", payload))
  end

  def offer(config, %{intent: "join", version: 2, discord_id: discord_id} = proof, revision)
      when is_binary(discord_id) do
    if snowflake?(discord_id) do
      body =
        Jason.encode!([
          proof.member,
          discord_id,
          proof.jti,
          proof.issued,
          proof.expires,
          revision
        ])

      payload = encode(body)
      "ica2." <> payload <> "." <> encode(mac(config, "ica2.", payload))
    else
      raise ArgumentError, "cannot emit ica2 with an invalid canonical Discord ID"
    end
  end

  def offer(_, _, _), do: raise(ArgumentError, "cannot emit an offer for an invalid proof")

  def accept(config, offer, revision) when is_binary(offer) do
    case offer do
      "ica1." <> body when byte_size(body) in 1..1024 -> accept_legacy(config, body, revision)
      "ica2." <> body when byte_size(body) in 1..1024 -> accept_canonical(config, body, revision)
      _ -> @unauthorized
    end
  rescue
    ArgumentError -> @unauthorized
    ErlangError -> @unauthorized
  end

  def accept(_, _, _), do: @unauthorized

  defp accept_legacy(config, body, revision) do
    with [payload, signature] <- String.split(body, ".", parts: 2),
         {:ok, <<sig::binary-size(32)>>} <- decode(signature),
         true <- Plug.Crypto.secure_compare(sig, mac(config, "ica1.", payload)),
         {:ok, fields} <- offer_fields(payload),
         [member, jti, issued, expires, ^revision] <- fields,
         true <- member?(member) and token?(jti) and live?(issued, expires) do
      {:ok,
       %{
         version: 1,
         member: member,
         jti: jti,
         issued: issued,
         expires: expires
       }}
    else
      _ -> @unauthorized
    end
  end

  defp accept_canonical(config, body, revision) do
    with [payload, signature] <- String.split(body, ".", parts: 2),
         {:ok, <<sig::binary-size(32)>>} <- decode(signature),
         true <- Plug.Crypto.secure_compare(sig, mac(config, "ica2.", payload)),
         {:ok, fields} <- offer_fields(payload),
         [member, discord_id, jti, issued, expires, ^revision] <- fields,
         true <-
           snowflake?(discord_id) and member?(member) and token?(jti) and
             live?(issued, expires) do
      {:ok,
       %{
         version: 2,
         member: member,
         discord_id: discord_id,
         jti: jti,
         issued: issued,
         expires: expires
       }}
    else
      _ -> @unauthorized
    end
  end

  defp offer_fields(payload) do
    with {:ok, bytes} <- decode(payload),
         {:ok, fields} <- Jason.decode(bytes),
         true <- Jason.encode!(fields) == bytes do
      {:ok, fields}
    else
      _ -> :error
    end
  end

  defp mac(config, domain, payload) do
    :crypto.mac(:hmac, :sha256, config.key, [
      domain,
      config.public,
      config.issuer,
      0,
      config.origin,
      0,
      config.community,
      0,
      payload
    ])
  end

  defp live?(issued, expires) do
    now = System.system_time(:millisecond)

    is_integer(issued) and is_integer(expires) and issued <= now and now < expires and
      (expires - issued) in 1..@max_ms
  end

  def member?("m_" <> id), do: token?(id)
  def member?(_), do: false

  def token?(value) when is_binary(value) and byte_size(value) == 43,
    do: match?({:ok, <<_::256>>}, decode(value))

  def token?(_), do: false

  def snowflake?(value) when is_binary(value) and byte_size(value) in 1..20 do
    Regex.match?(~r/\A[1-9][0-9]{0,19}\z/, value) and
      String.to_integer(value) <= @max_discord_id
  end

  def snowflake?(_), do: false

  def mint, do: encode(:crypto.strong_rand_bytes(32))
  def digest(value), do: Base.encode16(:crypto.hash(:sha256, value), case: :lower)
  defp encode(bytes), do: Base.url_encode64(bytes, padding: false)

  defp decode(value) do
    with {:ok, bytes} <- Base.url_decode64(value, padding: false),
         true <- encode(bytes) == value do
      {:ok, bytes}
    else
      _ -> :error
    end
  end
end
