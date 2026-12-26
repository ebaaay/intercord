defmodule Intercord.Gateway.VoiceGrant do
  @moduledoc """
  Short-lived, audience-bound grants that a future SFU can verify.

  The operator's admission key already authenticates join offers and history
  cursors with HMAC, so it never signs a grant. Each community scope derives
  its own Ed25519 seed from that key instead. An SFU is configured with
  `public_key/1` only. A grant carries no bearer session or lease token.
  """

  alias Intercord.Gateway.MemberProof

  @max_lifetime 60_000
  @prefix "icvg1."
  @seed_domain "intercord-voice-grant-v1"

  @doc "The key an SFU pins to verify grants for this origin and community."
  def public_key(config) do
    {public, _} = :crypto.generate_key(:eddsa, :ed25519, seed(config))
    public
  end

  def issue(config, lease, now \\ System.system_time(:millisecond)) do
    with true <- valid_config?(config),
         true <- valid_lease?(lease),
         true <- is_integer(now) and (lease.expires_at - now) in 1..@max_lifetime do
      signed = @prefix <> encode(payload(config, lease, now))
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
         [payload, signature] <- split(token),
         {:ok, <<signature::binary-size(64)>>} <- decode(signature),
         true <-
           :crypto.verify(:eddsa, :none, @prefix <> payload, signature, [public, :ed25519]),
         {:ok, json} <- decode(payload),
         {:ok, fields} <- Jason.decode(json),
         true <- valid_fields?(fields, now) do
      {:ok, fields}
    else
      _ -> {:error, :invalid}
    end
  end

  defp seed(config) do
    :crypto.mac(:hmac, :sha256, config.key, [
      @seed_domain,
      0,
      config.origin,
      0,
      config.community
    ])
  end

  defp payload(config, lease, now) do
    Jason.encode!(%{
      "version" => 1,
      "audience" => "intercord-sfu",
      "origin" => config.origin,
      "community" => config.community,
      "member" => lease.member,
      "channel_id" => lease.channel,
      "seat" => lease.seat,
      "issued_at" => now,
      "expires_at" => lease.expires_at
    })
  end

  defp valid_config?(config) do
    is_map(config) and is_binary(config.origin) and is_binary(config.community) and
      is_binary(config.key) and byte_size(config.key) == 32
  end

  defp valid_lease?(lease) do
    is_map(lease) and MemberProof.member?(lease.member) and valid_channel?(lease.channel) and
      lease.seat in ["listen", "publish"] and is_integer(lease.expires_at)
  end

  defp valid_fields?(fields, now) when is_map(fields) and map_size(fields) == 9 do
    fields["version"] == 1 and fields["audience"] == "intercord-sfu" and
      is_binary(fields["origin"]) and is_binary(fields["community"]) and
      MemberProof.member?(fields["member"]) and valid_channel?(fields["channel_id"]) and
      fields["seat"] in ["listen", "publish"] and is_integer(fields["issued_at"]) and
      is_integer(fields["expires_at"]) and fields["issued_at"] <= now and
      now < fields["expires_at"] and
      (fields["expires_at"] - fields["issued_at"]) in 1..@max_lifetime
  end

  defp valid_fields?(_, _), do: false

  defp valid_channel?(id), do: is_binary(id) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, id)

  defp split(@prefix <> token) when byte_size(token) <= 8_192,
    do: String.split(token, ".", parts: 2)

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
