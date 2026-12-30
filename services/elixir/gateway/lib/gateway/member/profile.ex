defmodule Intercord.Gateway.Member.Profile do
  @moduledoc """
  The display name, user name and picture ID that a community may keep. All of
  it is text from outside, and none of it says who somebody is: the Discord user
  ID does. The worker and the client apply the same limits.
  """

  alias Intercord.Gateway.{MemberProof, MemberStore}

  @fields ~w(username global_name avatar)
  @hidden ~r/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\x{061C}\x{200E}\x{200F}\x{202A}-\x{202E}\x{2066}-\x{2069}]/u
  # Characters that show nothing: what is left of white space, U+2800 (the empty
  # Braille pattern) and Unicode's default ignorables. The worker takes the same
  # set, so that nothing passes here which it then refuses.
  @blank ~r/\A[\p{Zs}\x{AD}\x{34F}\x{115F}\x{1160}\x{17B4}\x{17B5}\x{180B}-\x{180F}\x{200B}-\x{200F}\x{2060}-\x{206F}\x{2800}\x{3164}\x{FE00}-\x{FE0F}\x{FEFF}\x{FFA0}\x{FFF0}-\x{FFF8}\x{1BCA0}-\x{1BCA3}\x{1D173}-\x{1D17A}\x{E0000}-\x{E0FFF}]*\z/u

  def fields, do: @fields

  @doc "Whether the profile fields that a map has all fit. It may hold other fields."
  def fit?(map), do: Enum.all?(@fields, &(not Map.has_key?(map, &1) or fits?(&1, map[&1])))

  defp fits?("global_name", value) when is_binary(value),
    do:
      String.valid?(value) and length(String.to_charlist(value)) <= 32 and
        not Regex.match?(@hidden, value) and not Regex.match?(@blank, value)

  defp fits?("username", value) when is_binary(value),
    do: Regex.match?(~r/\A[a-z0-9_.]{2,32}\z/, value)

  # Only Discord's ID of a picture, never an address or a file.
  defp fits?("avatar", value) when is_binary(value),
    do: Regex.match?(~r/\A(a_)?[0-9a-f]{32}\z/, value)

  defp fits?(_, _), do: false

  @doc """
  The field for the worker: what the request's statement says about the person
  of this proof. Nothing without a statement that belongs to the proof, or with
  a worker from before. The sign-in itself goes on either way.
  """
  def of(conn, config, proof) do
    with true <- MemberStore.profiles?(),
         [statement] <- Plug.Conn.get_req_header(conn, "intercord-profile"),
         {:ok, profile} <- MemberProof.profile(config, statement, proof) do
      %{profile: profile}
    else
      _ -> %{}
    end
  end
end
