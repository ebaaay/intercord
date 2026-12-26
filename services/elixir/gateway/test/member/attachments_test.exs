defmodule Intercord.Gateway.Member.AttachmentsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  test "attachment routes pass the documented payload size through both boundaries" do
    token = random()
    session = sha(token)
    upload_data = String.duplicate("A", 300_000)
    attachment_id = "att-" <> String.duplicate("a", 64)

    upload =
      Task.async(fn ->
        post(
          auth(token),
          community() <> "/attachments",
          Jason.encode!(%{
            channel: "general",
            nonce: "large-upload",
            filename: "large.bin",
            contentType: "application/octet-stream",
            data: upload_data
          })
        )
      end)

    answer(
      %{
        "op" => "attachment_upload",
        "session" => session,
        "channel" => "general",
        "nonce" => "large-upload",
        "filename" => "large.bin",
        "contentType" => "application/octet-stream",
        "data" => upload_data
      },
      %{
        attachment: %{
          id: attachment_id,
          channelId: "general",
          filename: "large.bin",
          contentType: "application/octet-stream",
          size: 8_388_608,
          sha256: String.duplicate("b", 64),
          data: "aGVsbG8=",
          createdAt: "2026-01-02T03:04:05.000Z"
        },
        replay: false
      }
    )

    assert upload |> Task.await() |> json_response(200) |> Map.fetch!("attachment")

    download_data = String.duplicate("A", 1_100_000)

    download =
      Task.async(fn ->
        get(auth(token), community() <> "/attachments/" <> attachment_id)
      end)

    answer(
      %{"op" => "attachment_get", "session" => session, "attachment" => attachment_id},
      %{
        attachment: %{
          id: attachment_id,
          channelId: "general",
          filename: "large.bin",
          contentType: "application/octet-stream",
          size: 1_100_000,
          sha256: String.duplicate("c", 64),
          data: download_data,
          createdAt: "2026-01-02T03:04:05.000Z"
        }
      }
    )

    assert download
           |> Task.await()
           |> json_response(200)
           |> Map.fetch!("attachment")
           |> Map.fetch!("data") == download_data
  end
end
