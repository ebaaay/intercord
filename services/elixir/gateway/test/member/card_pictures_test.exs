defmodule Intercord.Gateway.Member.CardPicturesTest do
  use ExUnit.Case, async: false
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{CommunityIcon, MemberStore}

  @moduletag community: "7c9e6679-7425-40de-944b-e07fc1f90ae7"

  setup do
    key = {MemberStore, :link_previews}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    token = random()
    %{token: token, hash: CommunityIcon.hash(thumbnail())}
  end

  defp path(rest), do: community() <> "/card-pictures/" <> rest

  defp fetch(%{token: token, hash: hash}, reply) do
    task = Task.async(fn -> get(auth(token), path("general/msg-7/" <> hash)) end)
    command = %{"op" => "embed_picture", "session" => sha(token), "channel" => "general", "message" => "msg-7", "hash" => hash}
    answer(command, reply)
    Task.await(task)
  end

  test "the worker is asked for every picture, and nobody keeps one", context do
    picture = %{type: "image/png", data: Base.encode64(thumbnail())}

    for _ <- 1..2 do
      conn = fetch(context, picture)
      assert conn.status == 200 and conn.resp_body == thumbnail()
      assert get_resp_header(conn, "content-type") == ["image/png"]
      assert get_resp_header(conn, "x-content-type-options") == ["nosniff"]
      assert [cache] = get_resp_header(conn, "cache-control")
      assert cache =~ "no-store"
    end

    for {error, status} <- [{"denied", 403}, {"not_found", 404}, {"unauthorized", 401}, {"unavailable", 503}],
        do: assert(fetch(context, %{ok: false, error: error}).status == status)
  end

  test "another picture than the one that was named is not passed on", context do
    for reply <- [
          %{type: "image/png", data: Base.encode64(thumbnail() <> "x")},
          %{type: "image/jpeg", data: Base.encode64(thumbnail())},
          %{type: "image/svg+xml", data: Base.encode64("<svg/>")},
          %{type: "image/png", data: "?"},
          %{}
        ],
        do: assert(fetch(context, reply).status == 503)
  end

  test "a wrong name or a host without cards never reaches the worker", %{token: token, hash: hash} do
    for rest <- ["general/msg-7", "general/msg-0/" <> hash, "general/msg-7/" <> String.upcase(hash <> "a"), "general/msg-7/#{hash}/x", "a%20b/msg-7/" <> hash],
        do: assert(get(auth(token), path(rest)).status == 404)

    assert get(request(), path("general/msg-7/" <> hash)).status == 401

    for {worker, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put({MemberStore, :link_previews}, worker)
      assert get(auth(token), path("general/msg-7/" <> hash)).status == status
    end

    refute_received {:"$gen_call", _, _}
  end
end
