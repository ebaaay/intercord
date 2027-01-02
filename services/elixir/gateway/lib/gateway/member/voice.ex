defmodule Intercord.Gateway.Member.Voice do
  @moduledoc "The voice socket. `VoiceSocket` has everything after the upgrade."

  @behaviour Intercord.Gateway.MemberGateway

  alias Intercord.Gateway.{MemberGateway, MemberStore, VoiceSocket}

  # The bearer is checked here, so that the client learns from the status of the answer
  # when its sign-in is over. The join asks for the right to the channel.
  @impl true
  def dispatch(conn, config, "GET", {:community, "/voice/live"}) do
    with {:ok, session} <- MemberGateway.bearer(conn),
         {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}}
         when is_binary(member) and is_binary(sign_in) <- MemberStore.request(%{op: "auth", session: session}) do
      who = %{scope: {config.origin, config.community}, member: member, sign_in: sign_in, session: session}
      {:upgrade, conn, VoiceSocket, who, VoiceSocket.options()}
    else
      {:error, _} = error -> error
      _ -> {:error, 403}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: []
end
