defmodule Intercord.Gateway.Member.Fields do
  @moduledoc "Checks and limits that more than one member feature file needs."

  def max_revision, do: 9_007_199_254_740_991
  def max_sequence, do: 9_223_372_036_854_775_807
  def max_attachment_bytes, do: 8 * 1024 * 1024
  def max_message_attachments, do: 4

  def valid_id?(value),
    do: is_binary(value) and byte_size(value) in 1..128 and Regex.match?(~r/\A[A-Za-z0-9_-]+\z/, value)

  def valid_content?(content) do
    is_binary(content) and String.trim(content) != "" and
      length(String.to_charlist(content)) <= 2000 and
      not Regex.match?(~r/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, content)
  end

  def strictly_increasing?([]), do: true
  def strictly_increasing?([_]), do: true

  def strictly_increasing?([left, right | rest]),
    do: left < right and strictly_increasing?([right | rest])
end
