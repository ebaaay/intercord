defmodule Intercord.Gateway.PublicController do
  use Phoenix.Controller, formats: [:json]

  alias Intercord.Gateway

  @retro_id Gateway.Retro.id()

  def health(conn, _params), do: json(conn, %{status: "ok"})

  def discovery(conn, _params) do
    document = Gateway.discovery(Gateway.Endpoint.url(), "retro", %{"retro" => @retro_id})

    conn
    |> put_resp_header("cache-control", "public, max-age=300")
    |> json(document)
  end

  def community(conn, %{"id" => @retro_id}) do
    json(conn, %{
      id: @retro_id,
      name: Gateway.Retro.name(),
      branding: Gateway.Retro.branding(),
      messageActions: %{version: 1},
      liveDelivery: %{version: 1, publicStream: 1},
      guildSnapshot: Gateway.DiscordGuild.metadata(Gateway.Retro.guild())
    })
  end

  def community(conn, _params) do
    conn |> put_status(:not_found) |> json(%{error: "Not Found"})
  end
end
