defmodule Intercord.Gateway.Application do
  use Application

  alias Intercord.Gateway.{Endpoint, LabStore, Retro}

  @impl true
  def start(_type, _args) do
    directory = Retro.load!(Application.get_env(:gateway, :retro_roles_path))
    Application.put_env(:gateway, :retro_directory, directory)

    stores =
      case Application.get_env(:gateway, :lab) do
        nil -> []
        lab -> [{LabStore, lab}]
      end

    Supervisor.start_link(stores ++ [Endpoint],
      strategy: :one_for_one,
      name: Intercord.Gateway.Supervisor
    )
  end
end
