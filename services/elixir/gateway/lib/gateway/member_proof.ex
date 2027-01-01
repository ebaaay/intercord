defmodule Intercord.Gateway.MemberProof do
  @moduledoc """
  Verify a scoped Intercord ID assertion, or a host-signed offer for a later,
  explicit Join. Neither is a session. Storage must atomically spend the
  corresponding proof digest even when an authenticated operation is denied.

  Three explicit wire states are accepted during the migration window:

    * pre-#165 `icp1` proofs have eight ordered claims without `discord_id`
      and emit five-element `ica1` offers; they keep legacy unbound semantics;
    * #165-era `icp1` proofs have nine ordered claims including `discord_id`
      and emit six-element `ica1` offers; both retain the `icp1.`/`ica1.`
      domains;
    * canonical `icp2` proofs have the same nine ordered claims under the
      `icp2.` domain and emit six-element `ica2` offers under `ica2.`.

  Claim/array order, lengths, and signature/MAC domains are part of the wire
  contract. A verifier must not coerce one layout into another.
  """

  alias Intercord.Gateway.Member.Profile

  @legacy_keys ~w(iss aud community_id sub jti iat exp intent)
  @bound_keys ~w(iss aud community_id discord_id sub jti iat exp intent)
  @profile_keys ~w(iss aud community_id discord_id sub jti username global_name avatar)
  @max_ms 120_000
  # A new proof arrives within a moment, so a host whose clock is a little behind
  # the sign-in service would refuse all of them.
  @skew_ms 5_000
  @max_discord_id 18_446_744_073_709_551_615
  @unauthorized {:error, 401}

  def verify(config, proof) when is_binary(proof) do
    case proof do
      "icp1." <> body when byte_size(body) in 1..8187 -> verify_icp1(config, body)
      "icp2." <> body when byte_size(body) in 1..8187 -> verify_icp2(config, body)
      _ -> @unauthorized
    end
  rescue
    ArgumentError -> @unauthorized
    ErlangError -> @unauthorized
  end

  def verify(_, _), do: @unauthorized

  @doc """
  The profile statement of the sign-in service, as the fields that it names. It
  counts only for the account, member and proof ID that it names, so it needs no
  times of its own: the proof or offer has them.
  """
  def profile(config, "ipr1." <> body, %{discord_id: discord_id, member: member, jti: jti})
      when byte_size(body) in 1..2043 do
    %{issuer: issuer, origin: origin, community: community} = config

    with {:ok, pairs, claims} <- signed_claims(config, "ipr1.", body),
         true <- Enum.map(pairs, &elem(&1, 0)) == @profile_keys,
         %{
           "iss" => ^issuer,
           "aud" => ^origin,
           "community_id" => ^community,
           "discord_id" => ^discord_id,
           "sub" => ^member,
           "jti" => ^jti
         } <- claims,
         fields = claims |> Map.take(Profile.fields()) |> Map.reject(&is_nil(elem(&1, 1))),
         true <- Profile.fit?(fields) do
      {:ok, fields}
    else
      _ -> :error
    end
  rescue
    ArgumentError -> :error
    ErlangError -> :error
  end

  def profile(_, _, _), do: :error

  # `icp1` has two exact ordered layouts. The eight-claim form is the
  # pre-#165 unbound proof; the nine-claim form is the #165-era bound proof.
  # Both retain the original `icp1.` signature domain.
  defp verify_icp1(config, body) do
    with {:ok, pairs, claims} <- signed_claims(config, "icp1.", body) do
      case Enum.map(pairs, &elem(&1, 0)) do
        @legacy_keys -> validate_claims(config, claims, :icp1_unbound)
        @bound_keys -> validate_claims(config, claims, :icp1_bound)
        _ -> @unauthorized
      end
    else
      _ -> @unauthorized
    end
  end

  # Canonical proofs retain the exact nine-claim order and use the distinct
  # `icp2.` signature domain.
  defp verify_icp2(config, body) do
    with {:ok, pairs, claims} <- signed_claims(config, "icp2.", body),
         true <- Enum.map(pairs, &elem(&1, 0)) == @bound_keys do
      validate_claims(config, claims, :icp2)
    else
      _ -> @unauthorized
    end
  end

  defp validate_claims(
         config,
         %{
           "iss" => iss,
           "aud" => aud,
           "community_id" => id,
           "sub" => member,
           "jti" => jti,
           "iat" => issued,
           "exp" => expires,
           "intent" => intent
         } = claims,
         format
       ) do
    discord_id = Map.get(claims, "discord_id")

    with true <- iss == config.issuer and aud == config.origin and id == config.community,
         true <- member?(member) and token?(jti) and intent in ["join", "resume"],
         true <- live?(issued, expires),
         :ok <- validate_discord(format, discord_id) do
      proof = %{
        format: format,
        member: member,
        jti: jti,
        issued: issued,
        expires: expires,
        intent: intent
      }

      if format == :icp1_unbound,
        do: {:ok, proof},
        else: {:ok, Map.put(proof, :discord_id, discord_id)}
    else
      _ -> @unauthorized
    end
  end

  defp validate_claims(_, _, _), do: @unauthorized

  defp validate_discord(:icp1_unbound, nil), do: :ok

  defp validate_discord(format, discord_id) when format in [:icp1_bound, :icp2] do
    if snowflake?(discord_id), do: :ok, else: :error
  end

  defp validate_discord(_, _), do: :error

  defp signed_claims(config, prefix, body) do
    with [payload, signature] <- String.split(body, ".", parts: 2),
         {:ok, <<sig::binary-size(64)>>} <- decode(signature),
         true <-
           :crypto.verify(:eddsa, :none, prefix <> payload, sig, [config.public, :ed25519]),
         {:ok, bytes} <- decode(payload),
         {:ok, %Jason.OrderedObject{values: pairs} = obj} <-
           Jason.decode(bytes, objects: :ordered_objects),
         true <- Jason.encode!(obj) == bytes do
      {:ok, pairs, Map.new(pairs)}
    else
      _ -> :error
    end
  end

  # Bind the offer to *this* inactive revision, operator, identity pin,
  # selected proof format and original lifetime. The two old `ica1` layouts
  # retain the exact `ica1.` MAC domain and their five- or six-element order.
  # Canonical offers use six elements under the separate `ica2.` MAC domain.
  def offer(config, %{intent: "join", format: :icp1_unbound} = proof, revision)
      when not is_map_key(proof, :discord_id) do
    body = Jason.encode!([proof.member, proof.jti, proof.issued, proof.expires, revision])
    payload = encode(body)
    "ica1." <> payload <> "." <> encode(mac(config, "ica1.", payload))
  end

  def offer(config, %{intent: "join", format: :icp1_bound} = proof, revision),
    do: emit_bound_offer(config, "ica1", "ica1.", proof, revision)

  def offer(config, %{intent: "join", format: :icp2} = proof, revision),
    do: emit_bound_offer(config, "ica2", "ica2.", proof, revision)

  def offer(_, _, _), do: raise(ArgumentError, "cannot emit an offer for an invalid proof")

  defp emit_bound_offer(config, prefix, domain, %{discord_id: discord_id} = proof, revision)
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
      prefix <> "." <> payload <> "." <> encode(mac(config, domain, payload))
    else
      raise ArgumentError, "cannot emit #{prefix} with an invalid canonical Discord ID"
    end
  end

  defp emit_bound_offer(_, prefix, _, _, _),
    do: raise(ArgumentError, "cannot emit #{prefix} with an invalid canonical Discord ID")

  def accept(config, offer, revision) when is_binary(offer) do
    case offer do
      "ica1." <> body when byte_size(body) in 1..1024 -> accept_ica1(config, body, revision)
      "ica2." <> body when byte_size(body) in 1..1024 -> accept_ica2(config, body, revision)
      _ -> @unauthorized
    end
  rescue
    ArgumentError -> @unauthorized
    ErlangError -> @unauthorized
  end

  def accept(_, _, _), do: @unauthorized

  defp accept_ica1(config, body, revision) do
    with [payload, signature] <- String.split(body, ".", parts: 2),
         {:ok, <<sig::binary-size(32)>>} <- decode(signature),
         true <- Plug.Crypto.secure_compare(sig, mac(config, "ica1.", payload)),
         {:ok, fields} <- offer_fields(payload) do
      case fields do
        [member, jti, issued, expires, ^revision] ->
          if member?(member) and token?(jti) and live?(issued, expires) do
            {:ok,
             %{
               format: :icp1_unbound,
               member: member,
               jti: jti,
               issued: issued,
               expires: expires
             }}
          else
            @unauthorized
          end

        [member, discord_id, jti, issued, expires, ^revision] ->
          if snowflake?(discord_id) and member?(member) and token?(jti) and
               live?(issued, expires) do
            {:ok,
             %{
               format: :icp1_bound,
               member: member,
               discord_id: discord_id,
               jti: jti,
               issued: issued,
               expires: expires
             }}
          else
            @unauthorized
          end

        _ ->
          @unauthorized
      end
    else
      _ -> @unauthorized
    end
  end

  defp accept_ica2(config, body, revision) do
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
         format: :icp2,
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

    is_integer(issued) and is_integer(expires) and issued <= now + @skew_ms and now < expires and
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
