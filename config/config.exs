import Config

config :gateway, Intercord.Gateway.Endpoint,
  adapter: Bandit.PhoenixAdapter,
  render_errors: [formats: [json: Intercord.Gateway.ErrorJSON], layout: false],
  server: config_env() != :test

config :phoenix, :json_library, Jason
