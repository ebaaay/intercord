defmodule Intercord.Gateway.MemberConfig do
  @moduledoc "Operator-only profile for the single-community member gateway."

  alias Intercord.Gateway.MembershipAdmission

  @derive {Inspect, only: [:origin, :community, :issuer]}
  defstruct [:origin, :community, :issuer, :public, :key, :executable, :media_socket]

  @specific ~w(INTERCORD_COMMUNITY_ID INTERCORD_MEMBER_STORE INTERCORD_ID_ISSUER
    INTERCORD_MEMBER_KEY_FILE INTERCORD_ID_PUBLIC_KEY_FILE INTERCORD_MONGO_URI_FILE
    INTERCORD_ATTACHMENT_OBJECT_DIR INTERCORD_MEDIA_SOCKET)

  # An incomplete member deployment must not quietly start the public demo.
  def load!(env \\ &System.get_env/1) do
    case env.("INTERCORD_MEMBERSHIP") do
      "1" ->
        profile!(env)

      disabled when disabled in [nil, "0"] ->
        if Enum.any?(@specific, env), do: invalid!()
        nil

      _ ->
        invalid!()
    end
  end

  defp profile!(env) do
    origin = env.("INTERCORD_ORIGIN")
    community = env.("INTERCORD_COMMUNITY_ID")
    issuer = env.("INTERCORD_ID_ISSUER")
    executable = env.("INTERCORD_MEMBER_STORE")
    media_socket = env.("INTERCORD_MEDIA_SOCKET")

    with true <- community_id?(community),
         true <- MembershipAdmission.valid_scope?({origin, community}),
         true <- MembershipAdmission.valid_scope?({issuer, community}),
         true <- origin != issuer,
         true <- env.("INTERCORD_LAB_TOKEN") in [nil, ""],
         nil <- env.("INTERCORD_RETRO_ROLES_PATH"),
         true <- absolute?(executable) and File.regular?(executable),
         true <- absolute?(env.("INTERCORD_MONGO_URI_FILE")),
         true <- media_socket == nil or socket_path?(media_socket),
         {:ok, <<public::binary-size(32)>>} <- key(env.("INTERCORD_ID_PUBLIC_KEY_FILE")),
         {:ok, <<key::binary-size(32)>>} <- private_key(env.("INTERCORD_MEMBER_KEY_FILE")),
         true <- key != public and key != <<0::256>> and public != <<0::256>> do
      %__MODULE__{
        origin: origin,
        community: community,
        issuer: issuer,
        public: public,
        key: key,
        executable: executable,
        media_socket: media_socket
      }
    else
      _ -> invalid!()
    end
  end

  # The ID service signs proofs only for a lower-case UUID, so nobody could ever
  # sign in to another ID. The worker and the client accept this form too.
  @doc false
  def community_id?(id) when is_binary(id),
    do: Regex.match?(~r/\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/, id)

  def community_id?(_), do: false

  # Require an owner-only, read-only regular file. Never follow a symbolic
  # link to an unrelated readable file or accept an exposed admission key.
  defp private_key(path) do
    with true <- absolute?(path),
         {:ok, %{type: :regular, mode: mode}} <- File.lstat(path),
         true <- Bitwise.band(mode, 0o777) == 0o400 do
      key(path)
    end
  end

  defp key(path) do
    if absolute?(path) and File.regular?(path) do
      File.open(path, [:read, :binary], &IO.binread(&1, 33))
    end
  end

  # Linux allows 107 bytes. The service may start later than the gateway, so the
  # socket does not have to exist yet.
  defp socket_path?(path), do: absolute?(path) and byte_size(path) in 2..107

  defp absolute?(path), do: is_binary(path) and Path.type(path) == :absolute
  defp invalid!, do: raise("invalid or incomplete membership configuration")
end
