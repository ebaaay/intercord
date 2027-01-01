defmodule Intercord.Gateway.ApplicationTest do
  use ExUnit.Case, async: true

  alias Intercord.Gateway.{Application, Endpoint, LinkPreviews, MemberConfig, Thumbnails, VoiceSfu}

  @config struct(MemberConfig, origin: "https://intercord.test", community: "one", executable: "/worker")

  # The optional services, which come after the endpoint, with their options.
  defp services(settings) do
    children = @config |> struct(settings) |> Application.member_children()
    [Endpoint | last] = Enum.drop_while(children, &(&1 != Endpoint))
    for {module, _} = child <- last, module in [VoiceSfu, Thumbnails, LinkPreviews], do: child
  end

  test "each service runs only with its own setting" do
    off = [address: nil, port: 0]
    assert services([]) == [{Thumbnails, off}, {LinkPreviews, off}]

    media = [address: {:local, "/media"}, port: 0]
    assert services(media_socket: "/media") == [{Thumbnails, media}, {LinkPreviews, off}]

    unfurl = [address: {:local, "/unfurl"}, port: 0]
    assert services(unfurl_socket: "/unfurl") == [{Thumbnails, off}, {LinkPreviews, unfurl}]

    sfu = [path: "/sfu", scope: {"https://intercord.test", "one"}]
    assert services(sfu_socket: "/sfu") == [{VoiceSfu, sfu}, {Thumbnails, off}, {LinkPreviews, off}]

    # The end of one also ends those after it. Thumbnails must not cost a call,
    # and link previews use them.
    all = [media_socket: "/media", unfurl_socket: "/unfurl", sfu_socket: "/sfu"]
    assert services(all) == [{VoiceSfu, sfu}, {Thumbnails, media}, {LinkPreviews, unfurl}]
  end
end
