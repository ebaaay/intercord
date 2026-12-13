defmodule Intercord.Gateway.Router do
  use Phoenix.Router

  alias Intercord.Gateway.{ChatController, PublicController}

  get("/health", PublicController, :health)
  get("/.well-known/communities", PublicController, :discovery)
  get("/v1/communities/:id", PublicController, :community)
  get("/v1/communities/:id/channels", ChatController, :channels)
  get("/v1/channels/:channel_id/messages", ChatController, :messages)
  get("/api/v10/channels/:channel_id/messages", ChatController, :discord_messages)
  get("/api/v10/guilds/:guild_id", ChatController, :discord_guild)
  post("/v1/channels/:channel_id/messages", ChatController, :create)
  patch("/v1/channels/:channel_id/messages/:message_id", ChatController, :update)
  delete("/v1/channels/:channel_id/messages/:message_id", ChatController, :delete)
end
