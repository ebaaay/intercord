defmodule Intercord.Gateway.Member.RoleIconsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{CommunityIcon, MemberStore}

  @png <<0x89, "PNG\r\n", 0x1A, "\n", 13::32, "IHDR", 2::32, 3::32, 8, 6, 0, 0, 0>>
  @hash :crypto.hash(:sha256, @png) |> Base.encode16(case: :lower) |> binary_part(0, 32)

  setup do
    :persistent_term.put({MemberStore, :expressions}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :expressions}) end)
    %{token: random()}
  end

  test "a picture needs a session, the role and the hash that the role has now", %{token: token} do
    path = community() <> "/role-icons/helper/"
    command = %{"op" => "role_icon_get", "session" => sha(token), "role" => "helper"}
    picture = %{hash: @hash, type: "image/png", data: Base.encode64(@png)}
    other = String.duplicate("0", 32)

    read = fn hash, reply ->
      task = Task.async(fn -> get(auth(token), path <> hash) end)
      answer(command, reply)
      Task.await(task)
    end

    assert CommunityIcon.hash(@png) == @hash
    response = read.(@hash, %{icon: picture})
    assert {response.status, response.resp_body} == {200, @png}

    for {key, value} <- [
          {"content-type", "image/png"},
          {"cache-control", "no-store"},
          {"x-content-type-options", "nosniff"},
          {"content-security-policy", "default-src 'none'; sandbox"}
        ],
        do: assert(get_resp_header(response, key) == [value])

    for {hash, icon} <- [{other, picture}, {@hash, nil}, {@hash, %{emoji: "🛡️"}}],
        do: assert(json_response(read.(hash, %{icon: icon}), 404) == %{"error" => "Not Found"})

    assert read.(@hash, %{ok: false, error: "unauthorized"}).status == 401

    for wrong <- [
          %{icon: %{picture | data: Base.encode64(@png <> "x")}},
          %{icon: %{picture | type: "image/jpeg"}},
          %{icon: picture, name: "x"}
        ],
        do: assert(read.(@hash, wrong).status == 503)

    assert get(request(), path <> @hash).status == 401

    for bad <- ["", "x", String.upcase(@hash), @hash <> "/1"],
        do: assert(get(auth(token), path <> bad).status == 404)

    for {known, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put({MemberStore, :expressions}, known)
      assert get(auth(token), path <> @hash).status == status
    end

    refute_received {:"$gen_call", _, _}
  end
end
