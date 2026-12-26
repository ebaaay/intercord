defmodule Intercord.Gateway.VoiceGrant do
  @moduledoc """
  Short-lived, audience-bound grants that a future SFU can verify.

  Grants are signed with the gateway's Ed25519 private key. They contain no
  bearer session and are separate from the member admission lease.
  """

  alias Intercord.Gateway.MemberProof

  @max_lifetime 60_000
  @prefix "icvg1."

  def issue(config, lease, now \\ System.system_time(:millisecond)) do
    with true <- valid_config?(config),
         true <- valid_lease?(lease),
         true <- is_integer(now) and lease.expires_at > now and lease.expires_at - now <= @max_lifetime,
         {:ok, payload} <- payload(config, lease, now),
         encoded = Base.url_encode64(payload, padding: false),
         signature = :crypto.sign(:eddsa, :none, encoded, [config.key, :ed25519]) do
      token = @prefix <> encoded <> "." <> Base.url_encode64(signature, padding: false)
      {:ok, %{version: 1, grant: token, channel_id: lease.channel, seat: lease.seat, expires_at: lease.expires_at}}
    else
      _ -> {:error, :invalid}
    end
  end

  def verify(public, token, now \\ System.system_time(:millisecond)) do
    with true <- is_binary(public) and byte_size(public) == 32,
         [encoded, signature] <- split(token),
         {:ok, payload} <- decode(encoded),
         {:ok, fields} <- Jason.decode(payload),
         true <- valid_fields?(fields, now),
         true <- :crypto.verify(:eddsa, :none, encoded, signature, [public, :ed25519]) do
      {:ok, fields}
    else
      _ -> {:error, :invalid}
    end
  end

  defp payload(config, lease, now) do
    Jason.encode(%{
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
    is_map(lease) and MemberProof.member?(lease.member) and
      is_binary(lease.channel) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, lease.channel) and
      lease.seat in ["listen", "publish"] and is_integer(lease.expires_at)
  end

  defp valid_fields?(fields, now) when is_map(fields) and map_size(fields) == 9 do
    fields["version"] == 1 and fields["audience"] == "intercord-sfu" and
      is_binary(fields["origin"]) and is_binary(fields["community"]) and
      MemberProof.member?(fields["member"]) and
      is_binary(fields["channel_id"]) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, fields["channel_id"]) and
      fields["seat"] in ["listen", "publish"] and is_integer(fields["issued_at"]) and
      is_integer(fields["expires_at"]) and fields["issued_at"] <= now and
      now < fields["expires_at"] and fields["expires_at"] - fields["issued_at"] in 1..@max_lifetime
  end

  defp valid_fields?(_, _), do: false

  defp split(@prefix <> token) do
    case String.split(token, ".", parts: 2) do
      [encoded, signature] when encoded != "" and signature != "" -> [encoded, signature]
      _ -> :error
    end
  end

  defp split(_), do: :error

  defp decode(value) when is_binary(value) and byte_size(value) <= 8_192,
    do: Base.url_decode64(value, padding: false)

  defp decode(_), do: :error
end
