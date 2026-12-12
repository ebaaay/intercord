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

config :gateway, Intercord.Gateway.Endpoint,
  url: [scheme: "https", host: host, port: 443],
  http: [ip: {127, 0, 0, 1}, port: port]
