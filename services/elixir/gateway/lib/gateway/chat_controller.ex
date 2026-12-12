defmodule Intercord.Gateway.ChatController do
  use Phoenix.Controller, formats: [:json]

  alias Intercord.Gateway.{LabStore, Retro}

  @retro_id Retro.id()
  @max_bytes 16_384

  def channels(conn, %{"id" => @retro_id}) do
    latest =
      if Application.get_env(:gateway, :lab), do: LabStore.latest_message_ids(), else: {:ok, %{}}

    case latest do
      {:ok, ids} ->
        conn |> put_resp_header("cache-control", "no-store") |> json(Retro.directory(ids))

      {:error, status} ->
        error(conn, status)
    end
  end

  def channels(conn, _params), do: error(conn, :not_found)

  def messages(conn, %{"channel_id" => channel}) do
    with {:ok, _} <- Retro.channel(channel),
         {:ok, recent} <- recent(channel) do
      history = Enum.take(Retro.messages(channel) ++ recent, -50)
      conn |> put_resp_header("cache-control", "no-store") |> json(history)
    else
      {:error, status} -> error(conn, status)
    end
  end

  defp recent(channel) do
    if Application.get_env(:gateway, :lab), do: LabStore.messages(channel), else: {:ok, []}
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
    with :ok <- authenticate(conn),
         {:ok, %{type: "text"}} <- Retro.channel(channel) do
      :ok
    else
      {:ok, _channel} -> {:error, :forbidden}
      {:error, _} = error -> error
    end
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
  defp payload(conn) do
    with [type] <- get_req_header(conn, "content-type"),
         {:ok, "application", "json", _} <- Plug.Conn.Utils.media_type(type) do
      case read_body(conn, length: @max_bytes, read_length: @max_bytes) do
        {:ok, data, conn} when byte_size(data) <= @max_bytes -> decode(conn, data)
        {:error, _} -> {:error, :bad_request}
        _ -> {:error, 413}
      end
    else
      _ -> {:error, :unsupported_media_type}
    end
  end

  defp decode(conn, data) do
    with {:ok, %{"content" => content} = fields} <- Jason.decode(data),
         true <- is_binary(content) and valid_fields?(conn.method, fields),
         true <- String.trim(content) != "" and length(String.to_charlist(content)) <= 2000,
         false <- Regex.match?(~r/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/, content) do
      {:ok, conn, fields}
    else
      {:error, _} -> {:error, :bad_request}
      _ -> {:error, 422}
    end
  end

  defp valid_fields?("PATCH", fields), do: map_size(fields) == 1

  defp valid_fields?("POST", fields) do
    valid_id?(fields["nonce"]) and
      (map_size(fields) == 2 or (map_size(fields) == 3 and valid_id?(fields["replyTo"])))
  end

  defp valid_id?(value),
    do: is_binary(value) and Regex.match?(~r/\A[A-Za-z0-9_-]{1,128}\z/, value)

  defp error(conn, status) do
    code = Plug.Conn.Status.code(status)
    conn |> put_status(code) |> json(%{error: Plug.Conn.Status.reason_phrase(code)})
  end
end
