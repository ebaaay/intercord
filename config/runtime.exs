import Config

origin =
  if config_env() == :prod do
    System.fetch_env!("INTERCORD_ORIGIN")
  else
    System.get_env("INTERCORD_ORIGIN", "https://intercord.test")
  end

host = String.replace_prefix(origin, "https://", "")
label = ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/

unless origin == "https://" <> host and byte_size(host) <= 253 and
         Regex.match?(~r/\.[a-z][a-z0-9-]*\z/, host) and
         Enum.all?(String.split(host, "."), &Regex.match?(label, &1)) do
  raise "INTERCORD_ORIGIN must be a bare HTTPS origin such as https://chat.example"
end

port = System.get_env("PORT", "4000") |> String.to_integer()
unless port in 1..65_535, do: raise("PORT must be between 1 and 65535")

# Any user of the machine can take a free port and receive the sessions meant for
# the gateway. Nobody else can create a socket in a folder of the gateway's user.
http =
  case System.get_env("INTERCORD_GATEWAY_SOCKET") do
    nil -> [ip: {127, 0, 0, 1}, port: port]
    "/" <> _ = path -> [ip: {:local, path}, port: 0]
    _ -> raise "INTERCORD_GATEWAY_SOCKET must be an absolute path"
  end

config :gateway, Intercord.Gateway.Endpoint,
  url: [scheme: "https", host: host, port: 443],
  http: http

if config_env() != :test do
  config :gateway, :retro_roles_path, System.get_env("INTERCORD_RETRO_ROLES_PATH")
end

# The private Debian lab also runs a compiled prod build. Never enable its
# shared guest on a public domain, or open the operator's file during tests.
token = System.get_env("INTERCORD_LAB_TOKEN", "")

if config_env() != :test and String.ends_with?(host, ".test") and
     Regex.match?(~r/\A[A-Za-z0-9_-]{32,128}\z/, token) do
  config :gateway, :lab,
    origin: origin,
    token_hash: :crypto.hash(:sha256, token),
    path: Path.expand(System.get_env("INTERCORD_LAB_PATH", "~/.intercord/retro.dets"))
end
