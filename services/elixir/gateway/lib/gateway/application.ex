defmodule Intercord.Gateway.Application do
  use Application

  alias Intercord.Gateway.{Endpoint, LabStore, LiveFeed, MemberConfig, MemberStore, NoticeTurns, Retro}

  @impl true
  def start(_type, _args) do
    # As with the guest lab, a test runner with the HTTP server disabled
    # must not read an operator's real keys or launch its persistence worker.
    profile = if Application.fetch_env!(:gateway, Endpoint)[:server], do: MemberConfig.load!()

    children =
      case profile do
        nil ->
          Application.delete_env(:gateway, :membership)
          demo_children()

        config ->
          Application.put_env(:gateway, :membership, config)
          [
            {MemberStore, Map.take(config, [:origin, :community, :executable])},
            {Intercord.Gateway.VoiceLeases, []},
            {Intercord.Gateway.UploadSlots, []},
            NoticeTurns,
            LiveFeed,
            Endpoint,
            # Last, so that its end takes nothing else down.
            {Intercord.Gateway.Thumbnails,
             address: config.media_socket && {:local, config.media_socket}, port: 0}
          ]
      end

    # A store restart can straddle a durable write and its notification.
    # Start fresh stream epochs and disconnect existing sockets in that case.
    with {:ok, pid} <-
           Supervisor.start_link(children,
             strategy: :rest_for_one,
             name: Intercord.Gateway.Supervisor
           ) do
      open_socket(Application.fetch_env!(:gateway, Endpoint))
      {:ok, pid}
    end
  end

  # For the web server, whose user is in the group of the gateway's user. If the
  # endpoint fails later, the old socket is in its way, so the whole gateway ends
  # and starts again.
  defp open_socket(config) do
    case config[:server] && config[:http][:ip] do
      {:local, path} -> File.chmod!(path, 0o660)
      _ -> :ok
    end
  end

  defp demo_children do
    directory = Retro.load!(Application.get_env(:gateway, :retro_roles_path))
    Application.put_env(:gateway, :retro_directory, directory)

    stores =
      case Application.get_env(:gateway, :lab) do
        nil -> []
        lab -> [{LabStore, lab}]
      end

    stores ++ [NoticeTurns, LiveFeed, Endpoint]
  end
end
