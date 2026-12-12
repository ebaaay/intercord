defmodule Intercord.Gateway.Endpoint do
  use Phoenix.Endpoint, otp_app: :gateway

  plug(Intercord.Gateway.Router)
end
