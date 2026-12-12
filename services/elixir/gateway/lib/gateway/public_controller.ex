defmodule Intercord.Gateway.PublicController do
  use Phoenix.Controller, formats: [:json]

  alias Intercord.Gateway

  @retro_id "0194ad36-298f-7b7a-aee5-a860e50fef23"

  def health(conn, _params), do: json(conn, %{status: "ok"})

  def discovery(conn, _params) do
    document = Gateway.discovery(Gateway.Endpoint.url(), "retro", %{"retro" => @retro_id})

    conn
    |> put_resp_header("cache-control", "public, max-age=300")
    |> json(document)
  end

  def community(conn, %{"id" => @retro_id}) do
    json(conn, %{id: @retro_id, name: "Retro Games"})
  end

  def community(conn, _params) do
    conn |> put_status(:not_found) |> json(%{error: "Not Found"})
  end
end
