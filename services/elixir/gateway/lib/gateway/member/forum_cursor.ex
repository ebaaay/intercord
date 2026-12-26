defmodule Intercord.Gateway.Member.ForumCursor do
  @moduledoc """
  Strict query parsing and signed opaque cursors for the pages of one thread.
  A cursor is bound to the origin, community, thread and member. It marks a
  position and grants nothing: the worker checks access again for every page.
  """

  alias Intercord.Gateway.Member.Fields

  @max_sequence Fields.max_sequence()
  @query_limit 256
  @token ~r/\Aftc1\.([A-Za-z0-9_-]{11})\.([A-Za-z0-9_-]{43})\z/

  @doc "The cursor in the query, still unchecked, or nil for the newest page."
  def query(query) when is_binary(query) and byte_size(query) <= @query_limit do
    case query |> String.split("&") |> Enum.sort() do
      ["limit=50"] -> {:ok, nil}
      ["cursor=" <> token, "limit=50"] -> {:ok, token}
      _ -> {:error, 400}
    end
  end

  def query(_), do: {:error, 400}

  def encode(sequence, config, thread, member)
      when is_integer(sequence) and sequence in 1..@max_sequence do
    payload = <<sequence::signed-big-64>>

    "ftc1." <>
      Base.url_encode64(payload, padding: false) <>
      "." <> Base.url_encode64(mac(config, thread, member, payload), padding: false)
  end

  def decode(nil, _, _, _), do: {:ok, nil}

  def decode(token, config, thread, member) do
    with [_, encoded_payload, encoded_mac] <- Regex.run(@token, token),
         {:ok, <<sequence::signed-big-64>> = payload} <-
           Base.url_decode64(encoded_payload, padding: false),
         true <- sequence in 1..@max_sequence,
         {:ok, signature} <- Base.url_decode64(encoded_mac, padding: false),
         true <- Plug.Crypto.secure_compare(signature, mac(config, thread, member, payload)),
         # Only one spelling of a cursor is valid.
         true <- token == encode(sequence, config, thread, member) do
      {:ok, sequence}
    else
      _ -> {:error, 400}
    end
  end

  defp mac(config, thread, member, payload) do
    :crypto.mac(:hmac, :sha256, config.key, [
      "forum-thread-v1",
      0,
      config.origin,
      0,
      config.community,
      0,
      thread,
      0,
      member,
      0,
      payload
    ])
  end
end
