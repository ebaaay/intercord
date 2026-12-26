defmodule Intercord.Gateway.Member.CommunityText do
  @moduledoc """
  Which community names, descriptions and icon addresses may be saved or sent.

  The worker and the client apply the same rules. The vectors in
  `packages/protocol/community-text-vectors.json` test all three. A client signs
  a member out when it cannot show the community's name.
  """

  @refused_by_clients ~r/[\p{Cc}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u

  # Shows nothing and has no use in a name.
  @hidden ~r/[\x{AD}\x{115F}\x{1160}\x{200B}\x{2060}-\x{206F}\x{3164}\x{FEFF}\x{FFA0}\x{FFF0}-\x{FFFB}\x{1BCA0}-\x{1BCA3}\x{1D173}-\x{1D17A}\x{E0000}-\x{E0FFF}]/u

  # Everything but the hidden ones and those that need a visible one beside them.
  @visible ~r/[^\p{Z}\p{Cc}\x{AD}\x{61C}\x{115F}\x{1160}\x{200B}\x{200E}\x{200F}\x{2060}-\x{206F}\x{3164}\x{FEFF}\x{FFA0}\x{FFF0}-\x{FFFB}\x{1BCA0}-\x{1BCA3}\x{1D173}-\x{1D17A}\x{E0000}-\x{E0FFF}\x{34F}\x{17B4}\x{17B5}\x{180B}-\x{180F}\x{200C}\x{200D}\x{2800}\x{FE00}-\x{FE0F}]/u

  # No punycode: what is valid in it differs between the clients.
  @icon ~r<\Ahttps://(?!(?:[^/?:]*\.)?xn--)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?(?::([1-9][0-9]{0,4}))?(?:[/?](?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*)?\z>

  def max_name, do: 100
  def max_description, do: 160

  @doc "Whether a new value may be saved. The limit counts UTF-16 code units."
  def displayable?(value, max) do
    text?(value) and value == String.trim(value) and
      div(byte_size(:unicode.characters_to_binary(value, :utf8, :utf16)), 2) <= max and
      not Regex.match?(@refused_by_clients, value) and not Regex.match?(@hidden, value) and
      Regex.match?(@visible, value)
  end

  @doc """
  Whether clients can show a value that is already stored. An operator may have
  written it, or an older version, so this is less strict than `displayable?/2`.
  """
  def showable?(value, max) do
    text?(value) and length(String.codepoints(String.trim(value))) <= max and
      not Regex.match?(@refused_by_clients, value) and Regex.match?(@visible, value)
  end

  @doc "Whether a value is an HTTPS address that every client reads the same way."
  def icon?(value) do
    text?(value) and byte_size(value) <= 2048 and
      case Regex.run(@icon, value) do
        [_, port] -> String.to_integer(port) <= 65_535
        [_] -> true
        nil -> false
      end
  end

  defp text?(value), do: is_binary(value) and String.valid?(value)
end
