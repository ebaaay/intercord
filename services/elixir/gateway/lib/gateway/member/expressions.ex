defmodule Intercord.Gateway.Member.Expressions do
  @moduledoc """
  What changes of emoji, stickers, role icons and the banner have in common.

  There is one thumbnail process for everybody. So the worker says first whether
  the member may make the change, and only then is a picture read and cleaned. The
  worker checks the same again when it stores the result.
  """

  alias Intercord.Gateway.{LiveFeed, MemberStore, Thumbnails, UploadSlots}
  alias Intercord.Gateway.Member.{Mentions, Pictures}
  import Intercord.Gateway.MemberGateway, only: [announce_change: 2, bearer: 1, body: 2, expression_body: 1, banner_body: 1]
  import Intercord.Gateway.MemberProof, only: [snowflake?: 1]

  # As Discord, for the file of an emoji or a role icon.
  @max_upload 262_144
  @max_fields 4_096
  # Sharp at the sizes that clients show, and never more than 70 KB.
  @side 128
  # nginx waits for 15 seconds.
  @change_ms 14_000

  @doc "The sign-in and the member of a change, and until when it has to be done."
  def member(conn, guild, offered \\ MemberStore.expressions?()) do
    deadline = now() + @change_ms

    with {:ok, session} <- access(conn, guild, offered), do: auth(session, deadline)
  end

  @doc "As `member/3`, for a request that can have a picture. Its place ends with the request."
  def uploader(conn, guild, offered \\ MemberStore.expressions?()) do
    deadline = now() + @change_ms

    with {:ok, session} <- access(conn, guild, offered),
         :ok <- UploadSlots.take(session),
         {:ok, change} <- auth(session, deadline),
         :ok <- UploadSlots.admit(change.member),
         do: {:ok, change}
  end

  @doc "The checks that need no worker. `offered` is what the worker said about the feature."
  def access(conn, guild, offered \\ MemberStore.expressions?()) do
    with true <- snowflake?(guild) || {:error, 404},
         {:ok, session} <- bearer(conn),
         true <- conn.query_string == "" || {:error, 400},
         :ok <- Mentions.available(offered, true),
         do: {:ok, session}
  end

  # The sign-in stays the same if the client replaces its bearer meanwhile.
  defp auth(session, deadline) do
    case MemberStore.request(%{op: "auth", session: session}, deadline) do
      {:ok, %{"active" => true, "member" => member, "sign_in" => sign_in}}
      when is_binary(member) and is_binary(sign_in) ->
        {:ok, %{session: sign_in, member: member, deadline: deadline}}

      {:error, _} = error ->
        error

      _ ->
        {:error, 503}
    end
  end

  @doc "The fields of a JSON body. Discord answers 400 to whatever is wrong with them."
  def body(conn), do: conn |> expression_body() |> fields()

  @doc "As `body/1`, for a request without a picture, which takes no upload place."
  def small_body(conn, most \\ @max_fields), do: conn |> body(most) |> fields()

  @doc "As `body/1`, for the picture of a banner."
  def large_body(conn), do: conn |> banner_body() |> fields()

  defp fields({:error, code}) when code in [415, 422], do: {:error, 400}
  defp fields(result), do: result

  @doc """
  The cleaned picture of Discord's `data:` text, as the worker takes it, and the
  SHA-256 of the upload. Nothing else of the upload is kept.
  """
  def picture(data, change, config, {most, side} \\ {@max_upload, @side}) do
    with {:ok, bytes} <- upload(data, most), do: file(bytes, change, config, {most, side})
  end

  @doc "As `picture/4`, for an upload that came as a file."
  def file(bytes, change, config, {most, side}) do
    with true <- byte_size(bytes) in 1..most || {:error, 400},
         {:ok, %{type: type, bytes: output} = made} <- clean(bytes, change, config, side) do
      {:ok,
       %{
         type: type,
         width: made.width,
         height: made.height,
         data: Base.encode64(output),
         source: digest(bytes)
       }}
    else
      # Refused, or no result although the service had it.
      {:error, 422} -> {:error, 400}
      error -> error
    end
  end

  defp clean(bytes, change, config, side) do
    if Thumbnails.sides?(),
      do: Pictures.clean(bytes, change.member, config, change.deadline, %{side: side}),
      else: {:error, 503}
  end

  # The type in the text decides nothing: the service looks at the content.
  defp upload("data:image/" <> rest, most) do
    with [type, data] when type in ~w(png jpeg jpg webp) <- String.split(rest, ";base64,", parts: 2),
         true <- byte_size(data) in 1..(4 * div(most + 2, 3)),
         {:ok, bytes} <- Base.decode64(data),
         true <- byte_size(bytes) in 1..most,
         true <- Base.encode64(bytes) == data do
      {:ok, bytes}
    else
      _ -> {:error, 400}
    end
  end

  defp upload(_, _), do: {:error, 400}

  @doc "Send a change to the worker. Tell the other members if it changed something or may have."
  def change(command, change, config) do
    id = Base.url_encode64(:crypto.strong_rand_bytes(16), padding: false)
    command = Map.merge(command, %{session: change.session, request_id: "gw-" <> id})

    case MemberStore.request(command, change.deadline) do
      {:ok, %{"changed" => changed, "retry" => false} = reply} when is_boolean(changed) ->
        if changed, do: LiveFeed.publish_catalog(config.origin, config.community)
        {:ok, reply}

      {:error, 403} ->
        {:error, :missing_permissions}

      {:error, 422} ->
        {:error, 400}

      {:error, _} = error ->
        announce_change(error, config)

      _ ->
        announce_change({:error, 503}, config)
    end
  end

  defp digest(bytes), do: Base.encode16(:crypto.hash(:sha256, bytes), case: :lower)
  defp now, do: System.monotonic_time(:millisecond)
end
