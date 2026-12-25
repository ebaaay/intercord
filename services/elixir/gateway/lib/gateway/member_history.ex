defmodule Intercord.Gateway.MemberHistory do
  @moduledoc "Strict v1 member-history query parsing and signed opaque cursors."

  @max_sequence 9_223_372_036_854_775_807
  @query_limit 512
  @token ~r/\Amhc1\.([A-Za-z0-9_-]{11})\.([A-Za-z0-9_-]{43})\z/

  def max_sequence, do: @max_sequence

  def query(query, config, channel) when is_binary(query) and byte_size(query) <= @query_limit do
    case query |> String.split("&") |> Enum.sort() do
      ["limit=50"] ->
        {:ok, nil, false}

      ["cursor=" <> token, "limit=50"] ->
        with {:ok, before} <- decode(token, config, channel), do: {:ok, before, false}

      ["attachments=1", "limit=50"] ->
        {:ok, nil, true}

      ["attachments=1", "cursor=" <> token, "limit=50"] ->
        with {:ok, before} <- decode(token, config, channel), do: {:ok, before, true}

      _ ->
        {:error, :bad_request}
    end
  end

  def query(_, _, _), do: {:error, :bad_request}

  def encode(sequence, config, channel)
      when is_integer(sequence) and sequence in 1..@max_sequence do
    payload = <<sequence::signed-big-64>>

    "mhc1." <>
      Base.url_encode64(payload, padding: false) <>
      "." <> Base.url_encode64(mac(config, channel, payload), padding: false)
  end

  def decode(token, config, channel) when is_binary(token) and byte_size(token) <= 128 do
    with [_, encoded_payload, encoded_mac] <- Regex.run(@token, token),
         {:ok, payload} <- Base.url_decode64(encoded_payload, padding: false),
         true <- byte_size(payload) == 8,
         true <- Base.url_encode64(payload, padding: false) == encoded_payload,
         <<sequence::signed-big-64>> <- payload,
         true <- sequence in 1..@max_sequence,
         {:ok, signature} <- Base.url_decode64(encoded_mac, padding: false),
         true <- byte_size(signature) == 32,
         true <- Base.url_encode64(signature, padding: false) == encoded_mac,
         true <- Plug.Crypto.secure_compare(signature, mac(config, channel, payload)) do
      {:ok, sequence}
    else
      _ -> {:error, :bad_request}
    end
  end

  def decode(_, _, _), do: {:error, :bad_request}

  defp mac(config, channel, payload) do
    :crypto.mac(:hmac, :sha256, config.key, [
      "member-history-v1",
      0,
      config.origin,
      0,
      config.community,
      0,
      channel,
      0,
      payload
    ])
  end
end
