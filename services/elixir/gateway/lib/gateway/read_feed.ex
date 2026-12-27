defmodule Intercord.Gateway.ReadFeed do
  @moduledoc """
  Tells the other devices of one member that their read state changed. It
  carries no channel and no message, and nobody else's socket hears of it. A
  missed notice costs time only: clients also read their state now and then.
  """

  alias Intercord.Gateway.MemberStore

  @type scope :: {origin :: String.t(), community :: String.t()}

  def child_spec(_), do: Registry.child_spec(keys: :duplicate, name: __MODULE__)

  @doc """
  Send the calling socket `{:reads, sign_in}` when a device of its member
  changes something. The worker names the member, never the client. `sign_in`
  is the ID that stays the same when a device renews its session.
  """
  @spec subscribe(scope, sign_in :: String.t()) :: :ok | {:error, :revoked | :temporary}
  def subscribe(scope, sign_in) do
    case MemberStore.request(%{op: "auth", session: sign_in}) do
      {:ok, %{"active" => true, "member" => member}} when is_binary(member) ->
        # A second request must not double every notice.
        if Registry.keys(__MODULE__, self()) == [],
          do: {:ok, _} = Registry.register(__MODULE__, {scope, member}, nil)

        :ok

      {:error, code} when code in [401, 403] ->
        {:error, :revoked}

      _ ->
        {:error, :temporary}
    end
  end

  @doc "`sign_in` is the device that made the change. Its own socket ignores the notice."
  @spec publish(scope, member :: String.t(), sign_in :: String.t()) :: :ok
  def publish(scope, member, sign_in) do
    Registry.dispatch(__MODULE__, {scope, member}, fn sockets ->
      for {pid, _} <- sockets, do: send(pid, {:reads, sign_in})
    end)
  end
end
