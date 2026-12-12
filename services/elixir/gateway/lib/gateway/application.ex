defmodule Intercord.Gateway.Application do
  use Application

  @impl true
  def start(_type, _args) do
    Supervisor.start_link([Intercord.Gateway.Endpoint],
      strategy: :one_for_one,
      name: Intercord.Gateway.Supervisor
    )
  end
end
