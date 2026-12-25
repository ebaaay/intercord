defmodule Intercord.Gateway.MemberHistoryTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{MemberHistory, Retro}

  @origin "https://intercord.test"
  @community Retro.id()
  @channel "general"
  @max 9_223_372_036_854_775_807
  @alphabet "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"

  setup do
    %{config: %{origin: @origin, community: @community, key: :crypto.strong_rand_bytes(32)}}
  end

  test "round-trips valid sequences in an opaque unpadded token", %{config: config} do
    for sequence <- [1, 2, 50, 4_294_967_296, @max] do
      token = MemberHistory.encode(sequence, config, @channel)
      assert byte_size(token) == 60
      assert Regex.match?(~r/\Amhc1\.[A-Za-z0-9_-]{11}\.[A-Za-z0-9_-]{43}\z/, token)
      refute token =~ "="
      assert MemberHistory.decode(token, config, @channel) == {:ok, sequence}
    end

    for sequence <- [0, -1, @max + 1, "1", nil] do
      assert_raise FunctionClauseError, fn ->
        MemberHistory.encode(sequence, config, @channel)
      end
    end
  end

  test "binds a cursor to its key, origin, community, channel and payload", %{config: config} do
    token = MemberHistory.encode(42, config, @channel)
    [_, payload, signature] = String.split(token, ".")

    for {changed, channel} <- [
          {%{config | key: :crypto.strong_rand_bytes(32)}, @channel},
          {%{config | origin: "https://other.test"}, @channel},
          {%{config | community: "other"}, @channel},
          {config, "other"},
          {config, ""}
        ] do
      assert MemberHistory.decode(token, changed, channel) == {:error, :bad_request}
    end

    assert MemberHistory.decode("mhc1.#{flip(payload)}.#{signature}", config, @channel) ==
             {:error, :bad_request}

    assert MemberHistory.decode("mhc1.#{payload}.#{flip(signature)}", config, @channel) ==
             {:error, :bad_request}
  end

  test "rejects zero, negative and out-of-range sequences even when correctly signed", %{
    config: config
  } do
    for sequence <- [0, -1] do
      assert MemberHistory.decode(sign(sequence, config, @channel), config, @channel) ==
               {:error, :bad_request}
    end

    assert MemberHistory.decode(sign(1, config, @channel), config, @channel) == {:ok, 1}
    assert MemberHistory.decode(sign(@max, config, @channel), config, @channel) == {:ok, @max}
  end

  test "requires the member-history domain rather than a bare payload MAC", %{config: config} do
    payload = <<7::signed-big-64>>
    bare = :crypto.mac(:hmac, :sha256, config.key, payload)
    token = "mhc1." <> encode(payload) <> "." <> encode(bare)
    assert MemberHistory.decode(token, config, @channel) == {:error, :bad_request}
  end

  test "rejects padding, non-canonical base64url, wrong lengths and malformed framing", %{
    config: config
  } do
    token = MemberHistory.encode(9, config, @channel)
    [_, payload, signature] = String.split(token, ".")

    invalid = [
      token <> "=",
      "mhc2." <> payload <> "." <> signature,
      "MHC1." <> payload <> "." <> signature,
      "mhc1." <> payload <> "." <> signature <> "A",
      "mhc1." <> payload <> "." <> signature <> "=",
      "mhc1." <> "A" <> payload <> "." <> signature,
      "mhc1." <> binary_part(payload, 0, byte_size(payload) - 1) <> "." <> signature,
      "mhc1." <> payload <> "." <> binary_part(signature, 0, byte_size(signature) - 1),
      "mhc1." <> non_url(payload) <> "." <> signature,
      "mhc1." <> payload <> "." <> non_url(signature),
      "mhc1." <> noncanonical(payload) <> "." <> signature,
      "mhc1." <> payload <> "." <> noncanonical(signature),
      "mhc1." <> payload,
      "mhc1.." <> signature,
      "mhc1." <> payload <> ".",
      "mhc1." <> String.duplicate("A", 11) <> "." <> String.duplicate("A", 43),
      "mhc1." <> String.duplicate("A", 150) <> "." <> signature,
      ""
    ]

    for invalid_token <- invalid do
      assert MemberHistory.decode(invalid_token, config, @channel) == {:error, :bad_request},
             invalid_token
    end

    for non_binary <- [nil, 1, :token, %{}, [], <<0>>] do
      assert MemberHistory.decode(non_binary, config, @channel) == {:error, :bad_request}
    end
  end

  test "requires limit=50 and accepts an optional cursor and attachment projection", %{config: config} do
    token = MemberHistory.encode(17, config, @channel)

    assert MemberHistory.query("limit=50", config, @channel) == {:ok, nil, false}
    assert MemberHistory.query("limit=50&cursor=#{token}", config, @channel) == {:ok, 17, false}
    assert MemberHistory.query("cursor=#{token}&limit=50", config, @channel) == {:ok, 17, false}
    assert MemberHistory.query("limit=50&attachments=1", config, @channel) == {:ok, nil, true}

    assert MemberHistory.query("cursor=#{token}&attachments=1&limit=50", config, @channel) ==
             {:ok, 17, true}

    for invalid <- [
          "",
          "limit=50&",
          "&limit=50",
          "limit=50&&",
          "limit=51",
          "limit=050",
          "limit=500",
          "limit=50.0",
          "limit=%35%30",
          "LIMIT=50",
          "limit=50&limit=50",
          "limit=50&limit=51",
          "limit=50&cursor=",
          "limit=50&cursor=bad",
          "cursor=#{token}",
          "limit=50&cursor=#{token}&cursor=#{token}",
          "limit=50&cursor=#{token}&limit=50",
          "limit=50&unknown=1",
          "attachments=1",
          "limit=50&attachments=0",
          "limit=50&attachments=1&attachments=1",
          "limit=50&cursor=#{token}&unknown=1",
          "limit=50&cursor=#{MemberHistory.encode(1, config, "other")}",
          "limit=500&cursor=#{token}",
          " limit=50",
          "limit=50 ",
          String.duplicate("limit=50&", 70)
        ] do
      assert MemberHistory.query(invalid, config, @channel) == {:error, :bad_request}, invalid
    end

    for non_binary <- [nil, 50, %{}, [], :limit] do
      assert MemberHistory.query(non_binary, config, @channel) == {:error, :bad_request}
    end

    assert MemberHistory.query("limit=50&" <> String.duplicate("x", 513), config, @channel) ==
             {:error, :bad_request}
  end

  defp encode(bytes), do: Base.url_encode64(bytes, padding: false)

  defp sign(sequence, config, channel) do
    payload = <<sequence::signed-big-64>>

    mac =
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

    "mhc1." <> encode(payload) <> "." <> encode(mac)
  end

  defp flip(encoded) do
    index = byte_size(encoded) - 2
    <<prefix::binary-size(^index), char, rest::binary>> = encoded
    replacement = if char == ?A, do: ?B, else: ?A
    <<prefix::binary, replacement, rest::binary>>
  end

  defp noncanonical(encoded) do
    index = byte_size(encoded) - 1
    <<prefix::binary-size(^index), last>> = encoded
    value = :binary.match(@alphabet, <<last>>) |> elem(0)
    assert rem(value, 4) == 0
    prefix <> binary_part(@alphabet, value + 1, 1)
  end

  defp non_url(encoded) do
    <<first, rest::binary>> = encoded
    replacement = if first == ?+, do: ?/, else: ?+
    <<replacement, rest::binary>>
  end
end
