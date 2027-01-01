defmodule Intercord.Gateway.ThumbnailSides do
  @moduledoc """
  Finds out whether the thumbnail service can make a picture as small as asked.

  The gateway and the service can be updated on their own, and the service says
  nothing about its version. So this asks for a thumbnail of one pixel, until it
  gets one. `Thumbnails.sides?/0` has the answer.
  """
  use GenServer

  alias Intercord.Gateway.Thumbnails

  # A PNG of one pixel.
  @pixel Base.decode64!(
           "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg=="
         )
  # Nobody answered, and a service that cannot do it.
  @retry_ms 30_000
  @older_ms 5 * 60_000

  def start_link(socket), do: GenServer.start_link(__MODULE__, socket)

  @impl true
  def init(nil) do
    Thumbnails.put_sides(false)
    :ignore
  end

  def init(_) do
    Thumbnails.put_sides(false)
    {:ok, nil, {:continue, :ask}}
  end

  @impl true
  def handle_continue(:ask, state), do: {:noreply, ask(state)}

  @impl true
  def handle_info(:ask, state), do: {:noreply, ask(state)}

  defp ask(state) do
    case Thumbnails.make(@pixel, __MODULE__, %{side: 1}) do
      {:ok, _} -> Thumbnails.put_sides(true)
      {:error, reason} when reason in [:busy, :unavailable] -> Process.send_after(self(), :ask, @retry_ms)
      {:error, _} -> Process.send_after(self(), :ask, @older_ms)
    end

    state
  end
end
