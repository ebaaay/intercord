defmodule Intercord.Gateway.VoiceTurn do
  @moduledoc """
  Short-lived TURN credentials for one voice seat.

  Coturn runs with `use-auth-secret`: a user name starts with its expiry, and
  the password is an HMAC of that name under a secret both services hold. The
  rest of the name is a random relay ID, so neither the TURN server nor its log
  learns which member, Discord account, session or room it serves.

  Coturn counts open relays for each relay ID. The caller makes one ID for each
  member with `new_relay_id/0` and uses it for all of that member's seats and
  renewals. With a new ID each time, one member could take every relay.

  Coturn checks the expiry when a client opens a relay, not while it keeps one
  open. A credential is therefore never the control that ends a call. Removing
  the seat from the SFU is.
  """

  import Bitwise

  @derive {Inspect, only: [:urls]}
  @enforce_keys [:urls, :secret]
  defstruct [:urls, :secret]

  @max_lifetime 300_000
  @relay_id_bytes 16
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

  @doc """
  Makes a relay ID for one member. Keep it in memory only, and never build one
  from a member key, Discord ID or session: a name must not lead back to them.
  """
  def new_relay_id,
    do: Base.url_encode64(:crypto.strong_rand_bytes(@relay_id_bytes), padding: false)

  @doc """
  Issues a credential that ends with the lease or after five minutes, whichever
  is first. The result has the fields of `turn` in the `ready` message.

  `clocks` is the time by which leases are kept and the time that coturn sees.
  Erlang corrects its own clock slowly after the system clock jumps, so the two
  can differ. Only the remaining time is carried over from one to the other.
  """
  def issue(config, lease, relay_id, clocks \\ clocks())

  def issue(%__MODULE__{} = config, %{seat: seat, expires_at: expires_at}, relay_id, {now, os_now})
      when seat in ["listen", "publish", "send", "watch"] and is_integer(expires_at) and is_integer(now) and
             is_integer(os_now) do
    # Coturn compares whole seconds and still accepts the second in the name.
    last_second = div(os_now + min(expires_at - now, @max_lifetime), 1_000) - 1
    remaining = (last_second + 1) * 1_000 - os_now

    if remaining > 0 and relay_id?(relay_id) do
      username = "#{last_second}:#{relay_id}"

      {:ok,
       %{
         urls: config.urls,
         username: username,
         credential: Base.encode64(:crypto.mac(:hmac, :sha, config.secret, username)),
         expires_in_ms: remaining
       }}
    else
      {:error, :invalid}
    end
  end

  def issue(_, _, _, _), do: {:error, :invalid}

  defp clocks, do: {System.system_time(:millisecond), System.os_time(:millisecond)}

  # The exact shape of a new relay ID. No member key or Discord ID has it.
  defp relay_id?(id) when is_binary(id) do
    case Base.url_decode64(id, padding: false) do
      {:ok, bytes} when byte_size(bytes) == @relay_id_bytes ->
        Base.url_encode64(bytes, padding: false) == id

      _ ->
        false
    end
  end

  defp relay_id?(_), do: false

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
