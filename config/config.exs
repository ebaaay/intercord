import Config

config :gateway, Intercord.Gateway.Endpoint,
  adapter: Bandit.PhoenixAdapter,
  # Phoenix would log the raw reason, with its values. The web server logs the error.
  render_errors: [formats: [json: Intercord.Gateway.ErrorJSON], layout: false, log: false],
  server: config_env() != :test

config :phoenix, :json_library, Jason
