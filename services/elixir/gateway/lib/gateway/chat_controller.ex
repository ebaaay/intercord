defmodule Intercord.Gateway.ChatController do
  use Phoenix.Controller, formats: [:json]

  alias Intercord.Gateway.{DiscordGuild, DiscordHistory, LabStore, LiveSocket, RequestBody, Retro}

  @retro_id Retro.id()
  @max_bytes 16_384

  def channels(conn, %{"id" => @retro_id}), do: directory(conn, &Function.identity/1)
  def channels(conn, _params), do: error(conn, :not_found)

  def discord_guild(conn, %{"guild_id" => id}) do
    guild = Retro.guild()

    if id == guild.id do
      directory(conn, &DiscordGuild.snapshot(guild, &1))
    else
      error(conn, :not_found)
    end
  end

  defp directory(conn, project) do
    latest =
      if Application.get_env(:gateway, :lab), do: LabStore.latest_message_ids(), else: {:ok, %{}}

    case latest do
      {:ok, ids} ->
        conn
        |> put_resp_header("cache-control", "no-store")
        |> json(project.(Retro.directory(ids)))

      {:error, status} ->
        error(conn, status)
    end
  end

  def messages(conn, %{"channel_id" => channel}) do
    with {:ok, fixtures, recent, _ids} <- history(channel) do
      history = Enum.take(fixtures ++ recent, -50)
      conn |> put_resp_header("cache-control", "no-store") |> json(history)
    else
      {:error, status} -> error(conn, status)
    end
  end

  def live(conn, %{"channel_id" => channel}) do
    with :ok <- Retro.authorize(channel, :history),
         {:ok, cursor} <- LiveSocket.cursor(conn.query_string) do
      conn
      |> WebSockAdapter.upgrade(LiveSocket, {channel, cursor},
        timeout: 45_000,
        max_frame_size: 256
      )
      |> halt()
    else
      {:error, status} -> error(conn, status)
    end
  rescue
    WebSockAdapter.UpgradeError -> error(conn, :bad_request)
  end

  def discord_messages(conn, %{"channel_id" => id}) do
    directory = Retro.configured_directory()

    with {:ok, {limit, before}} <- history_query(conn.query_string),
         {:ok, channel} <- Retro.channel(id, :discordId),
         {:ok, fixtures, recent, ids} <- history(channel.id, before) do
      page = DiscordHistory.page(channel, directory.members, fixtures, recent, ids, limit, before)
      conn |> put_resp_header("cache-control", "no-store") |> json(page)
    else
      {:error, status} -> error(conn, status)
    end
  end

  # Inspect raw fields so repeated parameters cannot overwrite each other.
  defp history_query(""), do: {:ok, {50, nil}}

  defp history_query(query) do
    case String.split(query, "&", parts: 3) do
      ["limit=" <> limit] -> history_options(limit, nil)
      ["before=" <> before] -> history_options("50", before)
      ["limit=" <> limit, "before=" <> before] -> history_options(limit, before)
      ["before=" <> before, "limit=" <> limit] -> history_options(limit, before)
      _ -> {:error, :bad_request}
    end
  end

  defp history_options(limit, before) do
    with true <- limit =~ ~r/\A(?:[1-9]|[1-4][0-9]|50)\z/,
         true <- is_nil(before) or before =~ ~r/\A[1-9][0-9]{0,19}\z/,
         cursor = before && String.to_integer(before),
         true <- is_nil(cursor) or cursor <= 18_446_744_073_709_551_615 do
      {:ok, {String.to_integer(limit), cursor}}
    else
      false -> {:error, :bad_request}
    end
  end

  defp history(channel, before \\ nil) do
    with :ok <- Retro.authorize(channel, :history),
         {:ok, recent, ids} <- recent(channel, before) do
      {:ok, Retro.messages(channel), recent, ids}
    end
  end

  defp recent(channel, before) do
    if Application.get_env(:gateway, :lab),
      do: LabStore.messages(channel, before),
      else: {:ok, [], %{}}
  end

  def discord_write(conn, %{"channel_id" => id}) do
    directory = Retro.configured_directory()

    with :ok <- authenticate(conn),
         {:ok, channel} <- Retro.channel(id, :discordId),
         :ok <- Retro.authorize(channel.id, :send),
         {:ok, conn, target, action} <- discord_action(conn, id),
         fixtures = DiscordHistory.fixture_ids(channel, Retro.messages(channel.id)),
         {:ok, row, ids} <- LabStore.discord_write(channel.id, fixtures, target, action) do
      if action == :delete do
        send_resp(conn, :no_content, "")
      else
        [message] = DiscordHistory.project([row], channel, directory.members, fixtures, ids)
        json(conn, message)
      end
    else
      {:error, status} -> error(conn, status)
    end
  end

  defp discord_action(%{method: "DELETE"} = conn, _channel) do
    {:ok, conn, conn.path_params["message_id"], :delete}
  end

  defp discord_action(%{method: "PATCH"} = conn, _channel) do
    with {:ok, conn, fields} <- payload(conn) do
      {:ok, conn, conn.path_params["message_id"], {:edit, fields["content"]}}
    end
  end

  defp discord_action(%{method: "POST"} = conn, channel) do
    with {:ok, conn, fields} <- payload(conn, :discord_post) do
      action = {:post, fields["nonce"], fields["content"]}

      case fields do
        %{"message_reference" => %{"channel_id" => room, "message_id" => id} = ref}
        when map_size(ref) == 2 and map_size(fields) == 4 and is_binary(id) ->
          cond do
            not is_binary(room) or not Regex.match?(~r/\A[1-9][0-9]{0,19}\z/, id) -> {:error, 422}
            room != channel -> {:error, :not_found}
            true -> {:ok, conn, id, action}
          end

        %{} when map_size(fields) == 3 ->
          {:ok, conn, nil, action}

        _ ->
          {:error, 422}
      end
    end
  end

  def create(conn, %{"channel_id" => channel}) do
    with :ok <- authorize(conn, channel),
         {:ok, conn, fields} <- payload(conn),
         {:ok, message} <-
           LabStore.post(channel, fields["nonce"], fields["content"], fields["replyTo"]) do
      json(conn, message)
    else
      {:error, status} -> error(conn, status)
    end
  end

  def update(conn, %{"channel_id" => channel, "message_id" => id}) do
    with :ok <- authorize(conn, channel),
         {:ok, conn, fields} <- payload(conn),
         {:ok, message} <- LabStore.edit(channel, id, fields["content"]) do
      json(conn, message)
    else
      {:error, status} -> error(conn, status)
    end
  end

  def delete(conn, %{"channel_id" => channel, "message_id" => id}) do
    with :ok <- authorize(conn, channel),
         {:ok, result} <- LabStore.delete(channel, id) do
      json(conn, result)
    else
      {:error, status} -> error(conn, status)
    end
  end

  defp authorize(conn, channel) do
    with :ok <- authenticate(conn), do: Retro.authorize(channel, :send)
  end

  defp authenticate(conn) do
    with lab when is_list(lab) <- Application.get_env(:gateway, :lab),
         ["Bearer " <> token] <- get_req_header(conn, "authorization"),
         true <- Plug.Crypto.secure_compare(lab[:token_hash], :crypto.hash(:sha256, token)) do
      :ok
    else
      _ -> {:error, :unauthorized}
    end
  end

  # Only decode the bounded JSON body after authorization. Neither query
  # parameters nor the body can override the route or the guest identity.
  defp payload(conn), do: payload(conn, conn.method)

  defp payload(conn, operation) do
    with [type] <- get_req_header(conn, "content-type"),
         {:ok, "application", "json", _} <- Plug.Conn.Utils.media_type(type) do
      case RequestBody.read(conn, @max_bytes) do
        {:ok, data} -> decode(conn, data, operation)
        :error -> {:error, :bad_request}
        :too_large -> {:error, 413}
      end
    else
      _ -> {:error, :unsupported_media_type}
    end
  end

  defp decode(conn, data, operation) do
    with {:ok, %{"content" => content} = fields} <- Jason.decode(data),
         true <- is_binary(content) and valid_fields?(operation, fields),
         true <- String.trim(content) != "" and length(String.to_charlist(content)) <= 2000,
         false <- Regex.match?(~r/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, content) do
      {:ok, RequestBody.finish(conn), fields}
    else
      {:error, _} -> {:error, :bad_request}
      _ -> {:error, 422}
    end
  end

  defp valid_fields?("PATCH", fields), do: map_size(fields) == 1

  defp valid_fields?(:discord_post, fields),
    do: fields["enforce_nonce"] == true and valid_id?(fields["nonce"])

  defp valid_fields?("POST", fields) do
    valid_id?(fields["nonce"]) and
      (map_size(fields) == 2 or (map_size(fields) == 3 and valid_id?(fields["replyTo"])))
  end

  defp valid_id?(value),
    do: is_binary(value) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, value)

  # A channel that guests cannot open, whether or not it exists.
  defp error(%{path_info: ["api", "v10" | _]} = conn, :unavailable_channel) do
    conn
    |> RequestBody.finish()
    |> put_status(:forbidden)
    |> json(%{message: "Missing Access", code: 50_001})
  end

  defp error(conn, :unavailable_channel), do: error(conn, :forbidden)

  defp error(conn, status) do
    code = Plug.Conn.Status.code(status)

    conn
    |> RequestBody.finish()
    |> put_status(code)
    |> json(%{error: Plug.Conn.Status.reason_phrase(code)})
  end
end
