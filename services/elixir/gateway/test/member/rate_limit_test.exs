defmodule Intercord.Gateway.Member.RateLimitTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  # Every route that creates a message: text channel, forum post, forum reply.
  defp writes do
    post = %{nonce: "n", title: "Title", tags: [], content: "Text"}

    [
      {"/v1/channels/general/messages", %{nonce: "n", content: "Text"}},
      {community() <> "/forums/help/threads", post},
      {community() <> "/threads/thread-1/messages", %{nonce: "n", content: "Text"}}
    ]
  end

  defp refused({path, body}, reply) do
    token = random()
    task = Task.async(fn -> post(auth(token), path, Jason.encode!(body)) end)
    answer(%{"op" => "auth", "session" => sha(token)}, active("m_" <> random()))
    {from, _} = command()
    respond(from, Map.merge(%{ok: false, error: "rate_limited"}, reply))
    Task.await(task)
  end

  test "a refused write carries the worker's wait in the body and, rounded up, the header" do
    for write <- writes(),
        {wait, slowmode, header} <- [
          {1, false, "1"},
          {1000, true, "1"},
          {1001, false, "2"},
          {21_600_000, true, "21600"}
        ] do
      conn = refused(write, %{retryAfterMs: wait, slowmode: slowmode})
      assert get_resp_header(conn, "retry-after") == [header]

      assert json_response(conn, 429) == %{
               "error" => "Too Many Requests",
               "retryAfterMs" => wait,
               "reason" => if(slowmode, do: "slowmode", else: "burst")
             }
    end
  end

  test "an old worker or an impossible wait is a plain 429" do
    for reply <- [
          %{},
          %{retryAfterMs: 5000},
          %{retryAfterMs: 0, slowmode: true},
          %{retryAfterMs: 21_600_001, slowmode: true},
          %{retryAfterMs: 5.5, slowmode: true},
          %{retryAfterMs: "5000", slowmode: true},
          %{retryAfterMs: 5000, slowmode: nil}
        ] do
      conn = refused(hd(writes()), reply)
      assert json_response(conn, 429) == %{"error" => "Too Many Requests"}
      assert get_resp_header(conn, "retry-after") == []
    end
  end
end
