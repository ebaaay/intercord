defmodule Intercord.Gateway.Member.Icon do
  @moduledoc "Authenticated picture changes and public reads of the current picture."
  @behaviour Intercord.Gateway.MemberGateway

  import Plug.Conn
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1]
  import Intercord.Gateway.MemberGateway, only: [bearer: 1, icon_body: 1]

  alias Intercord.Gateway.{
    CommunityIcon,
    LiveFeed,
    MemberStore,
    Thumbnails,
    UploadSlots
  }

  # The whole answer must fit the 15 seconds that nginx waits. The worker needs
  # up to five of them after the thumbnail.
  @thumbnail_limits %{turn_ms: 2_000, accept_ms: 2_000, result_ms: 4_000, priority: :high}
  @thumbnail_ms 8_000

  @impl true
  def dispatch(conn, _, "GET", {:community, "/icon/" <> hash}) do
    # While the worker restarts, the picture from memory is still the current one.
    with true <- CommunityIcon.hash?(hash) and MemberStore.community_icon?() != false,
         {:ok, {type, bytes}} <- CommunityIcon.get(hash) do
      tag = ~s("#{hash}")

      conn =
        conn
        |> put_resp_header("cache-control", "public, no-cache")
        |> put_resp_header("etag", tag)
        |> put_resp_header("content-type", type)
        |> put_resp_header("x-content-type-options", "nosniff")
        |> put_resp_header("content-security-policy", "default-src 'none'; sandbox")

      condition = conn |> get_req_header("if-none-match") |> Enum.join(",") |> String.trim()
      tags = condition |> String.split(",") |> Enum.map(&String.trim/1)
      unchanged = condition == "*" or Enum.any?(tags, &(&1 in [tag, "W/" <> tag]))
      {:reply, if(unchanged, do: send_resp(conn, 304, ""), else: send_resp(conn, 200, bytes))}
    else
      false -> {:error, 404}
      error -> error
    end
  end

  def dispatch(conn, config, "PUT", {:community, "/settings/icon"}) do
    deadline = now() + 14_000

    with {:ok, bearer} <- bearer(conn),
         true <- MemberStore.community_icon?(),
         :ok <- UploadSlots.take(bearer),
         {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}}
         when is_binary(member) and is_binary(sign_in) <-
           MemberStore.request(%{op: "auth", session: bearer}, deadline),
         :ok <- UploadSlots.admit(member),
         {:ok, _} <- MemberStore.request(%{op: "editable_settings", session: sign_in}, deadline),
         {:ok, fields} <- icon_body(conn),
         {:ok, from, id, data} <- fields(fields),
         {:ok, source, image, picture} <- thumbnail(data, member, config, deadline) do
      command = %{
        op: "icon_set",
        session: sign_in,
        request_id: id,
        from: from,
        source: source,
        image: image
      }

      result = CommunityIcon.set(command, picture, deadline)

      if result == {:error, 503} or match?({:ok, %{"changed" => true, "retry" => false}}, result),
        do: LiveFeed.publish_catalog(config.origin, config.community)

      result
    else
      false -> {:error, 404}
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"PUT", {:community, "/settings/icon"}, :keeps_voice}]

  defp fields(%{"from" => from, "request_id" => id, "data" => data} = fields)
       when map_size(fields) == 3 do
    if (is_nil(from) or CommunityIcon.hash?(from)) and valid_id?(id) and
         (is_nil(data) or is_binary(data)),
       do: {:ok, from, id, data},
       else: {:error, 422}
  end

  defp fields(_), do: {:error, 422}

  defp thumbnail(nil, _, _, _), do: {:ok, nil, nil, nil}

  defp thumbnail(data, member, config, deadline) do
    with {:ok, bytes} when byte_size(bytes) > 0 <- Base.decode64(data),
         true <- Base.encode64(bytes) == data,
         :ok <- available(config, deadline) do
      case Thumbnails.make(bytes, member, @thumbnail_limits) do
        {:ok, %{type: type, width: width, height: height, bytes: output}} ->
          image = %{type: type, width: width, height: height, data: Base.encode64(output)}
          {:ok, CommunityIcon.digest(bytes), image, {CommunityIcon.hash(output), type, output}}

        {:error, :busy} ->
          {:error, 429}

        {:error, :unavailable} ->
          {:error, 503}

        # Refused, or no result although the service had it.
        {:error, _} ->
          {:error, 422}
      end
    else
      {:error, _} = error -> error
      _ -> {:error, 422}
    end
  end

  # Without time for all three limits a good picture could look like a bad one.
  defp available(config, deadline) do
    if Map.get(config, :media_socket) && deadline - now() >= @thumbnail_ms,
      do: :ok,
      else: {:error, 503}
  end

  defp now, do: System.monotonic_time(:millisecond)
end
