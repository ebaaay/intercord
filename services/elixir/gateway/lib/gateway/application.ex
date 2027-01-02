defmodule Intercord.Gateway.Application do
  use Application
  require Logger

  alias Intercord.Gateway.{Endpoint, LabStore, LiveFeed, LiveFrames, MemberConfig, MemberStore, NoticeTurns, ReadFeed, Retro, UnreadFeed, WebSocketFile}

  @impl true
  def start(_type, _args) do
    Intercord.Gateway.CrashLog.install()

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
          member_children(config)
      end

    # A store restart can straddle a durable write and its notification.
    # Start fresh stream epochs and disconnect existing sockets in that case.
    endpoint = Application.fetch_env!(:gateway, Endpoint)
    :ok = WebSocketFile.check!(endpoint)

    # If the endpoint fails later, its old socket is in the way. Then the whole
    # gateway ends, and its supervisor starts it with an empty folder.
    with {:ok, pid} <-
           Supervisor.start_link(children,
             strategy: :rest_for_one,
             name: Intercord.Gateway.Supervisor
           ) do
      :ok = WebSocketFile.open!(endpoint)
      {:ok, pid}
    end
  end

  @doc false
  def member_children(config) do
    [
      {MemberStore, Map.take(config, [:origin, :community, :executable])},
      {Intercord.Gateway.VoiceLeases, []},
      ReadFeed,
      {Intercord.Gateway.UploadSlots, []},
      {Intercord.Gateway.SearchLimit, []},
      Intercord.Gateway.BotAccess,
      Intercord.Gateway.BotSessions,
      Intercord.Gateway.CommunityIcon,
      NoticeTurns,
      UnreadFeed,
      Intercord.Gateway.ThreadFeed,
      LiveFrames,
      LiveFeed,
      Endpoint
    ] ++ voice(config) ++ [
      # Last, so that their end takes nothing above down. LinkPreviews uses
      # Thumbnails and starts again with it.
      {Intercord.Gateway.Thumbnails,
       address: config.media_socket && {:local, config.media_socket}, port: 0},
      {Intercord.Gateway.LinkPreviews,
       address: config.unfurl_socket && {:local, config.unfurl_socket}, port: 0},
      {Intercord.Gateway.AttachmentThumbnails, []},
      {Intercord.Gateway.LinkCards, Map.take(config, [:origin, :community])},
      {Intercord.Gateway.ThumbnailSides, config.media_socket}
    ]
  end

  # Its end takes down the thumbnails and link previews only. If they came first,
  # their end would cost every seat in a call.
  # If the lease process or the connection to the SFU ends, the calls start again after
  # them. Without a whole configuration voice stays off and everything else works.
  @doc false
  def voice(%{voice_enabled: true, turn: {:ok, turn}} = config),
    do: voice_sfu(config) ++ [{Intercord.Gateway.VoiceCalls, config: Map.take(config, [:origin, :community, :key]), turn: turn}]

  def voice(config) do
    unless config.sfu_socket == nil and config.turn == {:off, :unset},
      do: Logger.warning("Voice is off. It needs INTERCORD_SFU_SOCKET and valid INTERCORD_TURN settings")

    voice_sfu(config)
  end

  defp voice_sfu(%{sfu_socket: nil}), do: []

  defp voice_sfu(config),
    do: [{Intercord.Gateway.VoiceSfu, path: config.sfu_socket, scope: {config.origin, config.community}}]

  defp demo_children do
    directory = Retro.load!(Application.get_env(:gateway, :retro_roles_path))
    Retro.put_directory(directory)

    stores =
      case Application.get_env(:gateway, :lab) do
        nil -> []
        lab -> [{LabStore, lab}]
      end

    stores ++ [NoticeTurns, Intercord.Gateway.PublicLiveSlots, LiveFrames, LiveFeed, Endpoint]
  end
end
