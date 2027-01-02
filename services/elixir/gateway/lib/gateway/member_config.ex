defmodule Intercord.Gateway.MemberConfig do
  @moduledoc "Operator-only profile for the single-community member gateway."

  alias Intercord.Gateway.{MembershipAdmission, VoiceTurn}

  @derive {Inspect, only: [:origin, :community, :slug, :old_slugs, :issuer]}
  defstruct [
    :origin,
    :community,
    :slug,
    :old_slugs,
    :issuer,
    :public,
    :key,
    :executable,
    :media_socket,
    :unfurl_socket,
    :sfu_socket,
    # What `VoiceTurn.load/1` says.
    turn: {:off, :unset},
    # Members can call each other only if the operator has set up both services.
    voice_enabled: false
  ]

  @legacy_slug "retro"

  @specific ~w(INTERCORD_COMMUNITY_ID INTERCORD_MEMBER_STORE INTERCORD_ID_ISSUER
    INTERCORD_MEMBER_KEY_FILE INTERCORD_ID_PUBLIC_KEY_FILE INTERCORD_MONGO_URI_FILE
    INTERCORD_COMMUNITY_SLUG INTERCORD_COMMUNITY_OLD_SLUGS
    INTERCORD_ATTACHMENT_OBJECT_DIR INTERCORD_MEDIA_SOCKET INTERCORD_UNFURL_SOCKET
    INTERCORD_SFU_SOCKET)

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
    # Host setup writes the neutral default. A missing value is an old host,
    # whose saved /retro addresses must continue to work after an upgrade.
    slug = env.("INTERCORD_COMMUNITY_SLUG") || @legacy_slug
    old_slugs = env.("INTERCORD_COMMUNITY_OLD_SLUGS") || ""
    issuer = env.("INTERCORD_ID_ISSUER")
    executable = env.("INTERCORD_MEMBER_STORE")
    media_socket = env.("INTERCORD_MEDIA_SOCKET")
    unfurl_socket = env.("INTERCORD_UNFURL_SOCKET")
    sfu_socket = env.("INTERCORD_SFU_SOCKET")

    unless slug?(slug),
      do:
        raise(
          "INTERCORD_COMMUNITY_SLUG must contain 1 to 64 lowercase ASCII letters, numbers or hyphens"
        )

    unless old_slugs?(old_slugs, slug),
      do:
        raise(
          "INTERCORD_COMMUNITY_OLD_SLUGS must contain at most 5 distinct lowercase ASCII slugs"
        )

    with true <- community_id?(community),
         true <- MembershipAdmission.valid_scope?({origin, community}),
         true <- MembershipAdmission.valid_scope?({issuer, community}),
         true <- origin != issuer,
         true <- env.("INTERCORD_LAB_TOKEN") in [nil, ""],
         nil <- env.("INTERCORD_RETRO_ROLES_PATH"),
         true <- absolute?(executable) and File.regular?(executable),
         true <- absolute?(env.("INTERCORD_MONGO_URI_FILE")),
         true <- media_socket == nil or socket_path?(media_socket),
         true <- unfurl_socket == nil or socket_path?(unfurl_socket),
         true <- sfu_socket == nil or socket_path?(sfu_socket),
         {:ok, <<public::binary-size(32)>>} <- key(env.("INTERCORD_ID_PUBLIC_KEY_FILE")),
         {:ok, <<key::binary-size(32)>>} <- private_key(env.("INTERCORD_MEMBER_KEY_FILE")),
         true <- key != public and key != <<0::256>> and public != <<0::256>> do
      turn = VoiceTurn.load(env)

      %__MODULE__{
        origin: origin,
        community: community,
        slug: slug,
        old_slugs: parse_old_slugs(old_slugs),
        issuer: issuer,
        public: public,
        key: key,
        executable: executable,
        media_socket: media_socket,
        unfurl_socket: unfurl_socket,
        sfu_socket: sfu_socket,
        turn: turn,
        voice_enabled: sfu_socket != nil and match?({:ok, _}, turn)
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

  @doc "Whether a configured discovery slug is a bounded lowercase ASCII name."
  def slug?(slug) when is_binary(slug),
    do: Regex.match?(~r/\A[a-z0-9-]{1,64}\z/, slug)

  def slug?(_), do: false

  def old_slugs?(value, slug) when is_binary(value) and is_binary(slug) do
    slugs = String.split(value, ",", trim: false)

    value == "" or
      (length(slugs) in 1..5 and Enum.all?(slugs, &slug?/1) and
         length(Enum.uniq(slugs)) == length(slugs) and slug not in slugs)
  end

  def old_slugs?(_, _), do: false

  defp parse_old_slugs(""), do: []
  defp parse_old_slugs(value), do: String.split(value, ",", trim: false)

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
