defmodule Intercord.Gateway.VoiceGrant do
  @moduledoc """
  Short-lived, audience-bound grants that a future SFU can verify.

  The operator's admission key already authenticates join offers and history
  cursors with HMAC, so it never signs a grant. Each community scope derives
  its own Ed25519 seed from that key instead. An SFU is configured with
  `public_key/1` only. A grant carries no bearer session or lease token.

  A grant names the exact membership `generation` the worker authorized, the
  `session` that asked and the `seat_id` of the lease. `session` is a keyed
  digest of the gateway's own session digest. It tells an SFU that two seats
  share a session, but nobody without the admission key can match it to a
  bearer or its digest, and the gateway accepts it nowhere. An SFU opens at
  most one transport per `seat_id` and cancels by the same ID.

  The signature covers the ASCII bytes `icvg2.<payload>`, where the payload is
  unpadded base64url of one JSON object with sorted keys and no whitespace.

  A lease with a `source` is for one camera or screen. Its grant starts with
  `icvg3.`, names the source and has the seat `send` or `watch`. Neither kind of
  grant verifies as the other.
  """

  alias Intercord.Gateway.MemberProof

  @max_lifetime 60_000
  @max_generation 9_007_199_254_740_991
  @prefix "icvg2."
  @picture_prefix "icvg3."
  @seed_domain "intercord-voice-grant-v1"
  @session_domain "intercord-voice-session-v1"

  @doc "The key an SFU pins to verify grants for this origin and community."
  def public_key(config) do
    {public, _} = :crypto.generate_key(:eddsa, :ed25519, seed(config))
    public
  end

  @doc """
  `now` becomes `issued_at`. Read the clock before looking the lease up, so a
  grant for a seat that has since ended is never dated after its cancellation.
  """
  def issue(config, lease, now \\ System.system_time(:millisecond)) do
    with true <- valid_config?(config),
         true <- valid_lease?(lease),
         true <- is_integer(now) and (lease.expires_at - now) in 1..@max_lifetime do
      prefix = if is_map_key(lease, :source), do: @picture_prefix, else: @prefix
      signed = prefix <> encode(payload(config, lease, now))
      signature = :crypto.sign(:eddsa, :none, signed, [seed(config), :ed25519])

      {:ok,
       %{
         version: 1,
         grant: signed <> "." <> encode(signature),
         channel_id: lease.channel,
         seat: lease.seat,
         expires_at: lease.expires_at
       }}
    else
      _ -> {:error, :invalid}
    end
  end

  # Authenticate the exact encoded bytes before parsing anything inside them.
  def verify(public, token, now \\ System.system_time(:millisecond)) do
    with true <- is_binary(public) and byte_size(public) == 32,
         {prefix, [payload, signature]} <- split(token),
         {:ok, <<signature::binary-size(64)>>} <- decode(signature),
         true <-
           :crypto.verify(:eddsa, :none, prefix <> payload, signature, [public, :ed25519]),
         {:ok, json} <- decode(payload),
         {:ok, fields} <- Jason.decode(json),
         true <- valid_kind?(prefix, fields) and valid_fields?(fields, now),
         # One spelling only. Duplicate keys, whitespace and escapes would let
         # another JSON parser read different claims.
         true <- Jason.encode!(fields) == json do
      {:ok, fields}
    else
      _ -> {:error, :invalid}
    end
  end

  defp seed(config), do: derive(config, @seed_domain, [])

  defp session(config, digest), do: encode(derive(config, @session_domain, [0, digest]))

  defp derive(config, domain, suffix) do
    :crypto.mac(:hmac, :sha256, config.key, [
      domain,
      0,
      config.origin,
      0,
      config.community,
      suffix
    ])
  end

  defp payload(config, lease, now) do
    kind = if is_map_key(lease, :source), do: %{"version" => 3, "source" => lease.source}, else: %{"version" => 2}

    Jason.encode!(Map.merge(kind, %{
      "audience" => "intercord-sfu",
      "origin" => config.origin,
      "community" => config.community,
      "member" => lease.member,
      "generation" => lease.generation,
      "session" => session(config, lease.session),
      "seat_id" => lease.seat_id,
      "channel_id" => lease.channel,
      "seat" => lease.seat,
      "issued_at" => now,
      "expires_at" => lease.expires_at
    }))
  end

  defp valid_config?(config) do
    is_map(config) and valid_name?(config.origin) and valid_name?(config.community) and
      is_binary(config.key) and byte_size(config.key) == 32
  end

  defp valid_lease?(lease) do
    is_map(lease) and MemberProof.member?(lease.member) and
      valid_generation?(lease.generation) and is_binary(lease.session) and
      Regex.match?(~r/\A[0-9a-f]{64}\z/, lease.session) and valid_seat_id?(lease.seat_id) and
      valid_channel?(lease.channel) and valid_seat?(lease) and is_integer(lease.expires_at)
  end

  defp valid_seat?(%{source: source, seat: seat}),
    do: source in ["camera", "screen"] and seat in ["send", "watch"]

  defp valid_seat?(%{seat: seat}), do: seat in ["listen", "publish"]

  # Everything in which the two formats differ.
  defp valid_kind?(@prefix, %{"version" => 2, "seat" => seat} = fields),
    do: map_size(fields) == 12 and seat in ["listen", "publish"]

  defp valid_kind?(@picture_prefix, %{"version" => 3, "seat" => seat, "source" => source} = fields),
    do: map_size(fields) == 13 and seat in ["send", "watch"] and source in ["camera", "screen"]

  defp valid_kind?(_, _), do: false

  defp valid_fields?(fields, now) do
    fields["audience"] == "intercord-sfu" and
      valid_name?(fields["origin"]) and valid_name?(fields["community"]) and
      MemberProof.member?(fields["member"]) and valid_generation?(fields["generation"]) and
      MemberProof.token?(fields["session"]) and valid_seat_id?(fields["seat_id"]) and
      valid_channel?(fields["channel_id"]) and is_integer(fields["issued_at"]) and
      is_integer(fields["expires_at"]) and fields["issued_at"] <= now and
      now < fields["expires_at"] and
      (fields["expires_at"] - fields["issued_at"]) in 1..@max_lifetime
  end

  defp valid_name?(value), do: is_binary(value) and value != ""

  defp valid_generation?(value), do: is_integer(value) and value in 1..@max_generation

  defp valid_seat_id?(id) when is_binary(id) and byte_size(id) == 22,
    do: match?({:ok, <<_::128>>}, decode(id))

  defp valid_seat_id?(_), do: false

  defp valid_channel?(id), do: is_binary(id) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, id)

  defp split(<<prefix::binary-size(6), token::binary>>)
       when prefix in [@prefix, @picture_prefix] and byte_size(token) <= 8_192,
       do: {prefix, String.split(token, ".", parts: 2)}

  defp split(_), do: :error

  defp encode(bytes), do: Base.url_encode64(bytes, padding: false)

  # Reject alternate spellings of the same bytes.
  defp decode(value) do
    with {:ok, bytes} <- Base.url_decode64(value, padding: false),
         true <- encode(bytes) == value do
      {:ok, bytes}
    else
      _ -> :error
    end
  end
end
