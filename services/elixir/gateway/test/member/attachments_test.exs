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

  test "a malformed attachment from the worker reaches nobody" do
    id = "att-" <> String.duplicate("a", 64)

    valid = %{
      "id" => id,
      "channelId" => "general",
      "filename" => "memo.txt",
      "contentType" => "text/plain",
      "size" => 5,
      "sha256" => String.duplicate("b", 64),
      "data" => "aGVsbG8=",
      "createdAt" => "2026-01-02T03:04:05.000Z"
    }

    upload =
      Jason.encode!(%{
        channel: "general",
        nonce: "n",
        filename: "memo.txt",
        contentType: "text/plain",
        data: "aGVsbG8="
      })

    requests = [
      {fn -> get(auth(random()), community() <> "/attachments/" <> id) end, %{}, 404},
      {fn -> post(auth(random()), community() <> "/attachments", upload) end, %{replay: false}, 503}
    ]

    malformed = [
      "not a map",
      Map.delete(valid, "id"),
      %{valid | "id" => "att-short"},
      %{valid | "channelId" => ""},
      %{valid | "channelId" => "a b"},
      %{valid | "filename" => 1},
      %{valid | "contentType" => nil},
      %{valid | "size" => 0},
      %{valid | "size" => 8 * 1024 * 1024 + 1},
      %{valid | "size" => "5"},
      %{valid | "sha256" => String.duplicate("B", 64)},
      %{valid | "data" => nil}
    ]

    for {request, extra, refused} <- requests,
        {attachment, status} <- [{valid, 200} | Enum.map(malformed, &{&1, refused})] do
      task = Task.async(request)
      {from, _} = command()
      respond(from, Map.put(extra, :attachment, attachment))
      conn = Task.await(task)
      assert conn.status == status, inspect(attachment)
      if status == 200, do: assert(json_response(conn, 200) == %{"attachment" => valid})
    end
  end

  test "a full space is a 413 that says whose, and nothing else about it" do
    token = random()

    upload = fn reply ->
      body = %{
        channel: "general",
        nonce: "n",
        filename: "a.txt",
        contentType: "text/plain",
        data: "aGVsbG8="
      }

      task =
        Task.async(fn ->
          post(auth(token), community() <> "/attachments", Jason.encode!(body))
        end)

      {from, %{"op" => "attachment_upload"}} = command()
      respond(from, Map.put(reply, :ok, false))
      Task.await(task)
    end

    for whose <- ["member", "community"] do
      assert upload.(%{error: "storage_full", of: whose, used: 5}) |> json_response(413) ==
               %{"error" => "Request Entity Too Large", "reason" => whose <> "_storage"}
    end

    for odd <- [%{error: "storage_full"}, %{error: "storage_full", of: "secret"}] do
      assert upload.(odd) |> json_response(503) == %{"error" => "Service Unavailable"}
    end
  end
end
