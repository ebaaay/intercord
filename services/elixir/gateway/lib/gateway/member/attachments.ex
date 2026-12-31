defmodule Intercord.Gateway.Member.Attachments do
  @moduledoc "Uploading and downloading private attachments, and their thumbnails."

  @behaviour Intercord.Gateway.MemberGateway

  import Plug.Conn, only: [put_resp_header: 3, send_resp: 3]
  alias Intercord.Gateway.{AttachmentThumbnails, MemberGateway, MemberStore, UploadSlots}
  alias Intercord.Gateway.Member.Fields
  import Intercord.Gateway.Member.Fields, only: [valid_id?: 1]
  import MemberGateway, only: [attachment_body: 1, bearer: 1]

  @max_attachment_bytes Fields.max_attachment_bytes()

  # Both questions to the worker. The thumbnail can take eight seconds more, and
  # nginx waits for 15.
  @thumbnail_access_ms 6_000

  @impl true
  def dispatch(conn, config, "GET", {:community, <<"/attachments/", attachment::binary-size(68), "/thumbnail">>}) do
    deadline = System.monotonic_time(:millisecond) + @thumbnail_access_ms

    # The same check as for a download, every time and before anything else. The
    # file is read for the sign-in, because the client may replace its bearer
    # between the two questions.
    with {:ok, session} <- bearer(conn),
         true <- valid_attachment_id?(attachment) and Map.get(config, :media_socket) != nil,
         {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}}
         when is_binary(member) and is_binary(sign_in) <-
           MemberStore.request(%{op: "auth", session: session}, deadline),
         {:ok, response} <-
           MemberStore.request(%{op: "attachment_get", session: sign_in, attachment: attachment}, deadline),
         true <- valid_attachment_response?(response),
         {:ok, {type, bytes}} <- AttachmentThumbnails.get(response["attachment"], member) do
      {:reply,
       conn
       |> put_resp_header("content-type", type)
       |> put_resp_header("x-content-type-options", "nosniff")
       |> put_resp_header("content-security-policy", "default-src 'none'; sandbox")
       |> send_resp(200, bytes)}
    else
      {:error, _} = error -> error
      false -> {:error, 404}
      _ -> {:error, 503}
    end
  end

  def dispatch(conn, _, "GET", {:community, "/attachments/" <> attachment}) do
    with true <- valid_attachment_id?(attachment),
         {:ok, session} <- bearer(conn),
         {:ok, response} <- MemberStore.request(%{op: "attachment_get", session: session, attachment: attachment}),
         true <- valid_attachment_response?(response) do
      {:ok, Map.drop(response, ["ok"])}
    else
      {:error, _} = error -> error
      _ -> {:error, 404}
    end
  end

  def dispatch(conn, _, "POST", {:community, "/attachments"}) do
    # All of this comes before the body, which can be large and slow. The bearer
    # counts as it was when the request arrived. The client may replace it
    # meanwhile, and a replaced one would end the sign-in. So the upload names the
    # sign-in, and the worker checks that it, the member and the rights still
    # hold. `MemberGateway` releases the slot.
    with {:ok, session} <- bearer(conn),
         :ok <- UploadSlots.take(session),
         {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}}
         when is_binary(sign_in) <- MemberStore.request(%{op: "auth", session: session}),
         :ok <- UploadSlots.admit(member),
         {:ok, fields} <- attachment_body(conn),
         {:ok, command} <- attachment_upload_command(fields, sign_in),
         {:ok, response} <- MemberStore.request(command),
         true <- valid_attachment_response?(response) do
      {:ok, Map.drop(response, ["ok", "replay"])}
    else
      {:error, _} = error -> error
      _ -> {:error, 503}
    end
  end

  def dispatch(_, _, _, _), do: {:error, 404}

  @impl true
  def query?(_, _), do: false

  @impl true
  def changes, do: [{"POST", {:community, "/attachments"}, :keeps_voice}]

  defp attachment_upload_command(fields, session) when is_map(fields) and map_size(fields) in [5, 6] do
    with %{"channel" => channel, "nonce" => nonce, "filename" => filename,
           "contentType" => content_type, "data" => data} <- fields,
         true <- valid_id?(channel) and valid_id?(nonce),
         true <- is_binary(filename) and String.length(filename) in 1..255,
         true <- is_binary(content_type) and String.length(content_type) in 1..128,
         true <- is_binary(data) and byte_size(data) in 4..11_184_812 and
                   Regex.match?(~r/\A[A-Za-z0-9+\/]*={0,2}\z/, data),
         true <- map_size(fields) == 5 or fields["scoped"] === true do
      command = %{op: "attachment_upload", session: session, channel: channel, nonce: nonce,
                  filename: filename, contentType: content_type, data: data}
      {:ok, if(fields["scoped"] === true, do: Map.put(command, :scoped, true), else: command)}
    else
      _ -> {:error, 422}
    end
  end

  defp attachment_upload_command(_, _), do: {:error, 422}

  defp valid_attachment_id?(id), do: Regex.match?(~r/\Aatt-[0-9a-f]{64}\z/, id)

  defp valid_attachment_response?(%{"attachment" => attachment} = response) do
    map_size(response) in [1, 2] and is_map(attachment) and
      is_binary(attachment["id"]) and valid_attachment_id?(attachment["id"]) and
      valid_id?(attachment["channelId"]) and is_binary(attachment["filename"]) and
      is_binary(attachment["contentType"]) and is_integer(attachment["size"]) and
      attachment["size"] in 1..@max_attachment_bytes and is_binary(attachment["sha256"]) and
      Regex.match?(~r/\A[0-9a-f]{64}\z/, attachment["sha256"]) and
      is_binary(attachment["data"]) and byte_size(attachment["data"]) <= 11_184_812
  end

  defp valid_attachment_response?(_), do: false
end
