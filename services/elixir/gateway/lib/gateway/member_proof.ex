defmodule Intercord.Gateway.MemberProof do
  @moduledoc """
  Verify a scoped Intercord ID assertion, or a host-signed offer for a later,
  explicit Join. Neither is a session. Storage must atomically spend the
  corresponding proof digest even when an authenticated operation is denied.
  """

  @keys ~w(iss aud community_id discord_id sub jti iat exp intent)
  @max_ms 120_000
  @max_discord_id 18_446_744_073_709_551_615
  @unauthorized {:error, 401}

  def verify(config, "icp1." <> body) when byte_size(body) in 1..8187 do
    with [payload, signature] <- String.split(body, ".", parts: 2),
         {:ok, <<sig::binary-size(64)>>} <- decode(signature),
         true <-
           :crypto.verify(:eddsa, :none, "icp1." <> payload, sig, [config.public, :ed25519]),
         {:ok, bytes} <- decode(payload),
         {:ok, %Jason.OrderedObject{values: pairs} = obj} <-
           Jason.decode(bytes, objects: :ordered_objects),
         true <- Enum.map(pairs, &elem(&1, 0)) == @keys and Jason.encode!(obj) == bytes,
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
         } <- Map.new(pairs),
         true <- iss == config.issuer and aud == config.origin and id == config.community,
         true <-
           snowflake?(discord_id) and member?(member) and token?(jti) and
             intent in ["join", "resume"],
         true <- live?(issued, expires) do
      {:ok,
       %{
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
  rescue
    ArgumentError -> @unauthorized
    ErlangError -> @unauthorized
  end

  def verify(_, _), do: @unauthorized

  # Bind the offer to *this* inactive revision, operator, identity pin, canonical
  # Discord identity and original lifetime. No need to retain the identity proof
  # or a second ledger.
  def offer(config, %{intent: "join"} = proof, revision) do
    body =
      Jason.encode!([
        proof.member,
        proof.discord_id,
        proof.jti,
        proof.issued,
        proof.expires,
        revision
      ])

    payload = encode(body)
    "ica1." <> payload <> "." <> encode(mac(config, payload))
  end

  def accept(config, "ica1." <> body, revision) when byte_size(body) in 1..1024 do
    with [payload, signature] <- String.split(body, ".", parts: 2),
         {:ok, <<sig::binary-size(32)>>} <- decode(signature),
         true <- Plug.Crypto.secure_compare(sig, mac(config, payload)),
         {:ok, bytes} <- decode(payload),
         {:ok, [member, discord_id, jti, issued, expires, ^revision]} <- Jason.decode(bytes),
         true <-
           snowflake?(discord_id) and member?(member) and token?(jti) and
             live?(issued, expires) do
      {:ok,
       %{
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

  def accept(_, _, _), do: @unauthorized

  defp mac(config, payload) do
    :crypto.mac(:hmac, :sha256, config.key, [
      "ica1.",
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
