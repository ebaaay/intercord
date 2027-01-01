defmodule Intercord.Gateway.Member.Fields do
  @moduledoc "Checks and limits that more than one member feature file needs."

  @max_reason 512
  @hidden_text ~r/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u

  # The same rule as `moderation.rs` in services/storage. Both are tested with
  # services/storage/fixtures/moderation-reasons.json.
  @breaks_text ~r/[\p{Cc}\x{061C}\x{200E}\x{200F}\x{2028}-\x{202E}\x{2066}-\x{2069}]/u
  @visible Regex.compile!(
             "[^\\x{20}\\x{A0}\\x{AD}\\x{34F}\\x{115F}\\x{1160}\\x{1680}\\x{17B4}\\x{17B5}" <>
               "\\x{180B}-\\x{180F}\\x{2000}-\\x{200D}\\x{202F}\\x{205F}-\\x{206F}\\x{2800}" <>
               "\\x{3000}\\x{3164}\\x{FE00}-\\x{FE0F}\\x{FEFF}\\x{FFA0}\\x{E0000}-\\x{E0FFF}]",
             "u"
           )

  def max_revision, do: 9_007_199_254_740_991
  def max_sequence, do: 9_223_372_036_854_775_807
  def max_attachment_bytes, do: 8 * 1024 * 1024
  def max_message_attachments, do: 4

  # Stored text can include surrounding spaces or characters no longer allowed
  # in a new name. Keep the original text so an editor can name what it saw.
  def valid_stored_text?(value, max) when is_binary(value),
    do: length(String.to_charlist(String.trim(value))) in 1..max and not Regex.match?(@hidden_text, value)

  def valid_stored_text?(_, _), do: false

  def valid_id?(value),
    do:
      is_binary(value) and byte_size(value) in 1..128 and
        Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value)

  def valid_thread_id?("thread-" <> number),
    do: Regex.match?(~r/\A[1-9][0-9]{0,18}\z/, number) and String.to_integer(number) <= max_sequence()

  def valid_thread_id?(_), do: false

  def valid_content?(content) do
    is_binary(content) and String.trim(content) != "" and
      length(String.to_charlist(content)) <= 2000 and
      not Regex.match?(~r/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, content)
  end

  # One line of 1 to 512 characters, with something to see in it.
  def valid_reason?(reason) do
    is_binary(reason) and String.valid?(reason) and byte_size(reason) <= 4 * @max_reason and
      length(String.to_charlist(reason)) <= @max_reason and
      not Regex.match?(@breaks_text, reason) and Regex.match?(@visible, reason)
  end

  def strictly_increasing?([]), do: true
  def strictly_increasing?([_]), do: true

  def strictly_increasing?([left, right | rest]),
    do: left < right and strictly_increasing?([right | rest])
end
