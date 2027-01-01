defmodule Intercord.Gateway.Member.Pictures do
  @moduledoc """
  The pictures of custom emoji, stickers, role icons, link cards and the banner, for active
  members, and the cleaning of uploads.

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
  alias Intercord.Gateway.Member.{ChannelMessages, Mentions}

  # As in the worker.
  @max_bytes 262_144

  @impl true
  def dispatch(conn, _, "GET", {:community, "/emojis/" <> id}),
    do: by_id(conn, id, MemberStore.expressions?(), %{op: "emoji_get", emoji: id}, {@max_bytes, 512})

  def dispatch(conn, _, "GET", {:community, "/stickers/" <> id}),
    do: by_id(conn, id, MemberStore.stickers?(), %{op: "sticker_get", sticker: id}, {524_288, 320})

  # As for a role: the hash says which one is meant.
  def dispatch(conn, _, "GET", {:community, "/banner/" <> hash}) do
    with {:ok, session} <- bearer(conn),
         true <- CommunityIcon.hash?(hash),
         :ok <- Mentions.available(MemberStore.banner?(), true),
         {:ok, %{"banner" => banner} = reply} when map_size(reply) == 1 <-
           MemberStore.request(%{op: "banner_get", session: session}) do
      case banner do
        %{"hash" => ^hash, "width" => width, "height" => height} ->
          with {:ok, type, bytes} <- checked(Map.drop(banner, ["hash", "width", "height"]), {1_100_000, 512}),
               true <- CommunityIcon.hash(bytes) == hash and {type, width, height} == Thumbnails.measure(bytes),
               do: show(conn, type, bytes),
               else: (_ -> {:error, 503})

        _ ->
          {:error, 404}
      end
    else
      {:error, _} = error -> error
      {:ok, _} -> {:error, 503}
      _ -> {:error, 404}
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
          with {:ok, type, bytes} <- checked(Map.delete(icon, "hash"), {@max_bytes, 512}),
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

  # For whoever can read the message now. It can have another card by the next
  # request, so the hash says which picture is meant.
  def dispatch(conn, _, "GET", {:community, "/card-pictures/" <> path}) do
    with {:ok, session} <- bearer(conn),
         [channel, message, hash] <- String.split(path, "/"),
         true <- valid_id?(channel) and ChannelMessages.message_id?(message) and CommunityIcon.hash?(hash),
         :ok <- Mentions.available(MemberStore.link_previews?(), true),
         command = %{op: "embed_picture", session: session, channel: channel, message: message, hash: hash},
         {:ok, reply} <- MemberStore.request(command) do
      with {:ok, type, bytes} <- checked(reply, {71_680, 128}),
           true <- CommunityIcon.hash(bytes) == hash,
           do: show(conn, type, bytes),
           else: (_ -> {:error, 503})
    else
      {:error, _} = error -> error
      _ -> {:error, 404}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  defp by_id(conn, id, offered, command, limits) do
    with {:ok, session} <- bearer(conn),
         true <- snowflake?(id),
         :ok <- Mentions.available(offered, true),
         {:ok, reply} <- MemberStore.request(Map.put(command, :session, session)),
         {:ok, type, bytes} <- checked(reply, limits) do
      show(conn, type, bytes)
    else
      # An ID that the worker cannot read is an unknown one.
      error when error in [false, {:error, 422}] -> {:error, 404}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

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
  defp checked(%{"type" => type, "data" => data} = picture, {most, side})
       when map_size(picture) == 2 and is_binary(data) and byte_size(data) <= 4 * div(most + 2, 3) do
    with {:ok, bytes} <- Base.decode64(data),
         true <- byte_size(bytes) in 1..most,
         {^type, width, height} when width in 1..side//1 and height in 1..side//1 <- Thumbnails.measure(bytes),
         do: {:ok, type, bytes},
         else: (_ -> :error)
  end

  defp checked(_, _), do: :error
end
