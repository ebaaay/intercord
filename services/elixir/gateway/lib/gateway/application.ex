defmodule Intercord.Gateway.Application do
  use Application

  alias Intercord.Gateway.{Endpoint, LabStore, LiveFeed, Retro}

  @impl true
  def start(_type, _args) do
    directory = Retro.load!(Application.get_env(:gateway, :retro_roles_path))
    Application.put_env(:gateway, :retro_directory, directory)

    stores =
      case Application.get_env(:gateway, :lab) do
        nil -> []
        lab -> [{LabStore, lab}]
      end

    # A store restart can straddle a durable write and its notification.
    # Start fresh stream epochs and disconnect existing sockets in that case.
    Supervisor.start_link(stores ++ [LiveFeed, Endpoint],
      strategy: :rest_for_one,
      name: Intercord.Gateway.Supervisor
    )
  end
end
