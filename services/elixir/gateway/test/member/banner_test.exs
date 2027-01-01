defmodule Intercord.Gateway.Member.BannerTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{CommunityIcon, LiveFeed, MemberStore, Thumbnails}

  @path "/api/v10/guilds/123"
  @sign_in String.duplicate("b", 64)
  @old String.duplicate("a", 32)
  @image "data:image/png;base64," <> Base.encode64("original")

  setup do
    :persistent_term.put({MemberStore, :banner}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :banner}) end)
    %{token: random()}
  end

  defp settings(banner \\ nil), do: %{revision: 1, name: "Retro", description: "Games", direct: true, banner: banner}

  defp start(token, body) do
    body = if is_binary(body), do: body, else: Jason.encode!(body)
    task = Task.async(fn -> dispatch(auth(token), @endpoint, "PATCH", @path, body) end)
    member = "m_" <> String.duplicate("b", 43)
    answer(%{"op" => "auth", "session" => sha(token)}, %{member: member, active: true, sign_in: @sign_in})
    task
  end

  # Until the worker has said whether the member may change the settings.
  defp asked(token, body, reply) do
    task = start(token, body)
    answer(%{"op" => "editable_settings", "session" => @sign_in, "guild" => "123"}, reply)
    task
  end

  defp changed(expected, reply) do
    {from, params} = command()
    assert {"gw-" <> _, params} = Map.pop!(params, "request_id")
    assert params == Map.merge(expected, %{"op" => "banner_set", "session" => @sign_in})
    respond(from, reply)
  end

  defp code(task, status), do: json_response(Task.await(task), status)["code"]

  defp told?(told) do
    :sys.get_state(LiveFeed)
    if told, do: assert_received({:live, %{kind: "update"}}), else: refute_received({:live, _})
  end

  defp saved do
    {type, width, height} = Thumbnails.measure(thumbnail())

    %{
      "source" => sha("original"),
      "image" => %{"type" => type, "width" => width, "height" => height, "data" => Base.encode64(thumbnail())}
    }
  end

  test "a banner is set with the cleaned picture only, and removed with null", %{token: token, config: config} do
    thumbnail_service(config)
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    hash = CommunityIcon.hash(thumbnail())
    shown = %{"id" => "123", "intercord_id" => id(), "name" => "Retro", "description" => "Games", "icon" => nil}

    task = asked(token, %{banner: @image}, settings())
    assert_receive {:media, ~s({"version":1,"side":512,"still":true}), "original"}, 2_000
    changed(Map.put(saved(), "from", nil), %{banner: hash, changed: true, retry: false})
    assert json_response(Task.await(task), 200) == Map.put(shown, "banner", hash)
    told?(true)

    none = %{"source" => nil, "image" => nil}
    task = asked(token, %{banner: nil}, settings(hash))
    changed(Map.put(none, "from", hash), %{banner: nil, changed: true, retry: false})
    assert json_response(Task.await(task), 200) == Map.put(shown, "banner", nil)
    told?(true)
    refute_received {:media, _, _}

    # Somebody else was faster. The last one wins.
    task = asked(token, %{banner: nil}, settings(hash))
    changed(Map.put(none, "from", hash), %{ok: false, error: "conflict"})
    answer(%{"op" => "editable_settings", "session" => @sign_in, "guild" => "123"}, settings(@old))
    changed(Map.put(none, "from", @old), %{banner: nil, changed: true, retry: false})
    assert Task.await(task).status == 200
    told?(true)
  end

  test "without the right nobody reads the body or looks at the picture", %{token: token, config: config} do
    thumbnail_service(config)
    assert code(asked(token, "x", %{ok: false, error: "denied"}), 403) == 50013
    assert code(asked(token, %{banner: @image}, %{ok: false, error: "not_found"}), 404) == 10004
    refute_received {:media, _, _}

    # The right can go while the picture is being made.
    task = asked(token, %{banner: @image}, settings())
    changed(Map.put(saved(), "from", nil), %{ok: false, error: "denied"})
    assert code(task, 403) == 50013
  end

  test "only the banner can be changed here", %{token: token, config: config} do
    thumbnail_service(config)
    large = "data:image/png;base64," <> Base.encode64(:binary.copy("x", 524_289))

    for bad <- [
          %{},
          %{name: "Arcade"},
          %{banner: nil, name: "Arcade"},
          %{banner: nil, reason: nil},
          %{banner: 5},
          %{banner: "https://elsewhere.test/a.png"},
          %{banner: "data:image/gif;base64,R0lGODlh"},
          %{banner: large},
          "[]"
        ],
        do: assert(code(asked(token, bad, settings()), 400) == 50035)

    assert code(asked(token, %{banner: String.duplicate("x", 720 * 1024)}, settings()), 413) == 40005
    refute_received {:media, _, _}

    # The largest one, and one that the service refuses.
    most = "data:image/png;base64," <> Base.encode64(:binary.copy("x", 524_288))
    task = asked(token, %{banner: most}, settings())
    {from, %{"op" => "banner_set"}} = command()
    respond(from, %{banner: @old, changed: true, retry: false})
    assert Task.await(task).status == 200
    Thumbnails.put_sides(false)
    assert code(asked(token, %{banner: @image}, settings()), 503) == 0
    refute_received {:"$gen_call", _, _}
  end

  test "a change needs a session and a worker that can", %{token: token} do
    body = Jason.encode!(%{banner: nil})
    assert dispatch(request(), @endpoint, "PATCH", @path, body).status == 401
    assert dispatch(auth(token), @endpoint, "PATCH", @path <> "?a=1", body).status == 400

    for {known, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put({MemberStore, :banner}, known)
      assert dispatch(auth(token), @endpoint, "PATCH", @path, body).status == status
      assert get(auth(token), community() <> "/banner/" <> @old).status == status
    end

    refute_received {:"$gen_call", _, _}
  end

  test "members get the banner by its hash", %{token: token} do
    {type, width, height} = Thumbnails.measure(thumbnail())
    hash = CommunityIcon.hash(thumbnail())
    banner = %{hash: hash, type: type, width: width, height: height, data: Base.encode64(thumbnail())}

    read = fn hash, reply ->
      task = Task.async(fn -> get(auth(token), community() <> "/banner/" <> hash) end)
      answer(%{"op" => "banner_get", "session" => sha(token)}, reply)
      Task.await(task)
    end

    response = read.(hash, %{banner: banner})
    assert {response.status, response.resp_body} == {200, thumbnail()}
    for {key, value} <- [{"content-type", type}, {"cache-control", "no-store"}, {"x-content-type-options", "nosniff"}],
        do: assert(get_resp_header(response, key) == [value])

    # An older one, none, and an answer that does not fit.
    assert read.(@old, %{banner: banner}).status == 404
    assert read.(hash, %{banner: nil}).status == 404
    assert read.(hash, %{ok: false, error: "unauthorized"}).status == 401
    assert read.(@old, %{banner: %{banner | hash: @old}}).status == 503
    assert read.(hash, %{banner: %{banner | width: width + 1}}).status == 503
    assert get(request(), community() <> "/banner/" <> hash).status == 401
    for path <- ["/banner", "/banner/x"], do: assert(get(auth(token), community() <> path).status == 404)
  end
end
