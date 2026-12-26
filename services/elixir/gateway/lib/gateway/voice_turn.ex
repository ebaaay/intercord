defmodule Intercord.Gateway.VoiceTurn do
  @moduledoc """
  Short-lived TURN credentials for one voice seat.

  Coturn runs with `use-auth-secret`: a user name starts with its expiry, and
  the password is an HMAC of that name under a secret both services hold. The
  rest of the name is random for every credential, so neither the TURN server
  nor its log learns which member, Discord account, session or room it serves.

  Coturn checks the expiry when a client opens a relay, not while it keeps one
  open. A credential is therefore never the control that ends a call. Removing
  the seat from the SFU is.
  """

  import Bitwise

  @derive {Inspect, only: [:urls]}
  @enforce_keys [:urls, :secret]
  defstruct [:urls, :secret]

  @max_lifetime 300_000
  @max_urls 4
  @url ~r/\A(turns?):([a-z0-9.-]{1,253}):([1-9][0-9]{0,4})\?transport=(udp|tcp)\z/
  @label ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/

  @doc """
  Reads the TURN settings. Anything but one complete, valid configuration
  leaves voice off. The reason separates a host without voice from a mistake,
  and never contains the setting itself.
  """
  def load(env \\ &System.get_env/1) do
    case {env.("INTERCORD_TURN_URLS"), env.("INTERCORD_TURN_SECRET_FILE")} do
      {nil, nil} ->
        {:off, :unset}

      {urls, path} ->
        with {:ok, urls} <- urls(urls), {:ok, secret} <- secret(path) do
          {:ok, %__MODULE__{urls: urls, secret: secret}}
        else
          _ -> {:off, :invalid}
        end
    end
  end

  @doc "Issues a credential that ends with the lease or after five minutes, whichever is first."
  def issue(config, lease, now \\ System.system_time(:millisecond))

  def issue(%__MODULE__{} = config, %{seat: seat, expires_at: expires_at}, now)
      when seat in ["listen", "publish"] and is_integer(expires_at) and is_integer(now) do
    # Coturn compares whole seconds and still accepts the second in the name.
    last_second = div(min(expires_at, now + @max_lifetime), 1_000) - 1
    ends_at = (last_second + 1) * 1_000

    if ends_at > now do
      id = Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)
      username = "#{last_second}:#{id}"

      {:ok,
       %{
         urls: config.urls,
         username: username,
         credential: Base.encode64(:crypto.mac(:hmac, :sha, config.secret, username)),
         expires_at: ends_at
       }}
    else
      {:error, :invalid}
    end
  end

  def issue(_, _, _), do: {:error, :invalid}

  defp urls(value) when is_binary(value) and byte_size(value) <= 2_048 do
    urls = String.split(value, ",")

    if length(urls) <= @max_urls and Enum.uniq(urls) == urls and Enum.all?(urls, &url?/1),
      do: {:ok, urls},
      else: :error
  end

  defp urls(_), do: :error

  # `turns` needs a name its certificate can match, and this host offers no DTLS.
  defp url?(url) do
    case Regex.run(@url, url, capture: :all_but_first) do
      ["turn", host, port, _] -> port?(port) and (name?(host) or ipv4?(host))
      ["turns", host, port, "tcp"] -> port?(port) and name?(host)
      _ -> false
    end
  end

  defp port?(port), do: String.to_integer(port) <= 65_535

  defp name?(host) do
    labels = String.split(host, ".")

    length(labels) > 1 and Enum.all?(labels, &Regex.match?(@label, &1)) and
      not Regex.match?(~r/\A[0-9]+\z/, List.last(labels))
  end

  defp ipv4?(host), do: match?({:ok, _}, :inet.parse_ipv4strict_address(String.to_charlist(host)))

  # The same rule as the member admission key: a regular file that only its
  # owner can read, never a symbolic link. The text itself is the shared key.
  defp secret(path) do
    with true <- is_binary(path) and Path.type(path) == :absolute,
         {:ok, %{type: :regular, mode: mode}} <- File.lstat(path),
         true <- band(mode, 0o777) == 0o400,
         {:ok, data} when is_binary(data) <- File.open(path, [:read, :binary], &IO.binread(&1, 66)),
         secret = String.trim_trailing(data, "\n"),
         true <- byte_size(data) - byte_size(secret) <= 1,
         true <- Regex.match?(~r/\A[0-9a-f]{64}\z/, secret),
         true <- secret != String.duplicate("0", 64) do
      {:ok, secret}
    else
      _ -> :error
    end
  end
end
