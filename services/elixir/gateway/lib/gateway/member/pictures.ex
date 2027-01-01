defmodule Intercord.Gateway.Member.Pictures do
  @moduledoc """
  The pictures of custom emoji and role icons, for active members, and the cleaning of uploads.

  The worker checks the session for every picture, so an ID or a hash that
  someone kept opens nothing. Unknown ones and those of another community get the
  same answer.
  """
  @behaviour Intercord.Gateway.MemberGateway

  import Plug.Conn, only: [put_resp_header: 3, send_resp: 3]
  import Intercord.Gateway.MemberGateway, only: [bearer: 1]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1]

  alias Intercord.Gateway.{CommunityIcon, MemberStore, Thumbnails}
  alias Intercord.Gateway.Member.Mentions

  # As in the worker.
  @max_bytes 262_144
  @max_encoded 4 * div(@max_bytes + 2, 3)

  @impl true
  def dispatch(conn, _, "GET", {:community, "/emojis/" <> id}) do
    with {:ok, session} <- bearer(conn),
         true <- snowflake?(id),
         :ok <- Mentions.available(MemberStore.expressions?(), true),
         {:ok, reply} <- MemberStore.request(%{op: "emoji_get", session: session, emoji: id}),
         {:ok, type, bytes} <- checked(reply) do
      show(conn, type, bytes)
    else
      # An ID that the worker cannot read is an unknown one.
      error when error in [false, {:error, 422}] -> {:error, 404}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  # A role keeps its ID when its icon changes, so the hash says which one is meant.
  def dispatch(conn, _, "GET", {:community, "/role-icons/" <> path}) do
    with {:ok, session} <- bearer(conn),
         [role, hash] <- String.split(path, "/"),
         true <- valid_id?(role) and CommunityIcon.hash?(hash),
         :ok <- Mentions.available(MemberStore.expressions?(), true),
         {:ok, %{"icon" => icon} = reply} when map_size(reply) == 1 <-
           MemberStore.request(%{op: "role_icon_get", session: session, role: role}) do
      case icon do
        %{"hash" => ^hash} ->
          with {:ok, type, bytes} <- checked(Map.delete(icon, "hash")),
               true <- CommunityIcon.hash(bytes) == hash,
               do: show(conn, type, bytes),
               else: (_ -> {:error, 503})

        # No icon, an emoji, or another picture by now.
        _ ->
          {:error, 404}
      end
    else
      {:error, _} = error -> error
      {:ok, _} -> {:error, 503}
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: []

  # Together these have to fit the 15 seconds that nginx waits. The worker needs up
  # to five of them after the thumbnail.
  @thumbnail_limits %{turn_ms: 2_000, accept_ms: 2_000, result_ms: 4_000}
  @thumbnail_ms 8_000

  @doc """
  What the thumbnail service makes of an upload. Ask the worker first whether the
  member may use it. `deadline` is for the whole request.

  Each member has one place in the service, whatever the pictures are for.
  """
  def clean(bytes, member, config, deadline, limits \\ %{}) do
    left = deadline - System.monotonic_time(:millisecond)

    # Without time for all three limits a good picture could look like a bad one.
    if Map.get(config, :media_socket) && left >= @thumbnail_ms do
      case Thumbnails.make(bytes, member, Map.merge(@thumbnail_limits, limits)) do
        {:error, :busy} -> {:error, 429}
        {:error, :unavailable} -> {:error, 503}
        # Refused, or no result although the service had it.
        {:error, _} -> {:error, 422}
        made -> made
      end
    else
      {:error, 503}
    end
  end

  defp show(conn, type, bytes) do
    {:reply,
     conn
     |> put_resp_header("content-type", type)
     |> put_resp_header("x-content-type-options", "nosniff")
     |> put_resp_header("content-security-policy", "default-src 'none'; sandbox")
     |> send_resp(200, bytes)}
  end

  # Only what the thumbnail service writes, whatever else the worker would keep.
  defp checked(%{"type" => type, "data" => data} = picture)
       when map_size(picture) == 2 and is_binary(data) and byte_size(data) <= @max_encoded do
    with {:ok, bytes} when byte_size(bytes) in 1..@max_bytes <- Base.decode64(data),
         {^type, width, height} when width in 1..512 and height in 1..512 <- Thumbnails.measure(bytes),
         do: {:ok, type, bytes}
  end

  defp checked(_), do: :error
end
