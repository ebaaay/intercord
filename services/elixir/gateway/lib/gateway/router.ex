defmodule Intercord.Gateway.Router do
  use Phoenix.Router

  alias Intercord.Gateway.PublicController

  get("/health", PublicController, :health)
  get("/.well-known/communities", PublicController, :discovery)
  get("/v1/communities/:id", PublicController, :community)
end
