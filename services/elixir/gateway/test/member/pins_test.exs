defmodule Intercord.Gateway.Member.PinsTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberStore, WorkerLine}

  @origin "https://intercord.test"
  @time "2026-01-02T03:04:05.000Z"

  setup do
    :persistent_term.put({MemberStore, :pins}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :pins}) end)
    token = random()
    %{token: token, session: sha(token), member: "m_" <> random()}
  end

  defp ping(fields \\ %{}) do
    Map.merge(
      %{origin: @origin, communityId: id(), direct: true, messageActions: 1, messagePins: 1},
      fields
    )
  end

  defp url(suffix), do: community() <> "/channels/general" <> suffix

  defp ask(context, method, suffix, params, response) do
    task =
      Task.async(fn -> dispatch(auth(context.token), @endpoint, method, url(suffix), nil) end)

    answer(Map.merge(%{"session" => context.session, "channel" => "general"}, params), response)
    Task.await(task)
  end

  defp message(member, id),
    do: %{"id" => id, "authorId" => member, "content" => "text", "createdAt" => @time}

  defp pin(member, n) do
    time = "2026-01-02T03:04:05.#{String.pad_leading(Integer.to_string(n), 3, "0")}Z"
    %{"pinnedAt" => time, "by" => member, "message" => message(member, "msg-#{n}")}
  end

  test "pin and unpin use the write lane and only confirmed or possibly committed changes publish",
       context do
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    session = context.session
    assert WorkerLine.place(%{op: "pin", session: session}) == {:short, {:session, session}}
    assert WorkerLine.place(%{op: "pins", session: session}) == {:read, {:session, session}}

    for {method, pinned} <- [put: true, delete: false] do
      command = %{"op" => "pin", "message" => "msg-5", "pinned" => pinned}
      write = &ask(context, method, "/pins/msg-5", command, &1)
      assert response(write.(%{changed: true}), 204) == ""
      assert_receive {:message, "general", "update"}
      assert response(write.(%{changed: false}), 204) == ""

      for {error, status} <- [
            unauthorized: 401,
            denied: 403,
            not_found: 404,
            conflict: 409,
            rate_limited: 429,
            unavailable: 503
          ] do
        assert write.(%{ok: false, error: error}).status == status
      end

      :sys.get_state(LiveFeed)
      refute_received {:message, _, _}

      for malformed <- [
            %{},
            %{changed: 1},
            %{changed: true, extra: true},
            %{ok: false, error: "unknown"}
          ] do
        assert write.(malformed).status == 503
        assert_receive {:message, "general", "update"}
      end

      limited = write.(%{ok: false, error: "rate_limited", retryAfterMs: 900, slowmode: false})
      assert get_resp_header(limited, "retry-after") == ["1"]
      assert json_response(limited, 429)["retryAfterMs"] == 900
    end
  end

  test "lists in pin order with a strict cursor and validates every pin",
       %{member: member} = context do
    newest = pin(member, 3)
    previous = pin(member, 2)
    first = &ask(context, :get, "/pins", %{"op" => "pins"}, &1)
    # A page can stop early on the worker's byte budget.
    assert json_response(first.(%{pins: [newest], more: true}), 200) == %{
             "pins" => [newest],
             "more" => true
           }

    before = newest["pinnedAt"]
    suffix = "/pins?before=" <> URI.encode_www_form(before)
    next = &ask(context, :get, suffix, %{"op" => "pins", "before" => before}, &1)
    assert json_response(next.(%{pins: [previous], more: false}), 200)["pins"] == [previous]
    assert next.(%{pins: [newest], more: false}).status == 503

    bad_rows = [
      Map.put(previous, "pinnedAt", "2026-02-30T00:00:00.000Z"),
      Map.put(previous, "by", "someone"),
      put_in(previous, ["message", "id"], "msg-9223372036854775808"),
      put_in(previous, ["message", "content"], nil),
      Map.put(previous, "extra", true)
    ]

    for reply <- [
          %{pins: [], more: true},
          %{pins: [], more: nil},
          %{pins: [], more: false, extra: 1},
          %{pins: %{}, more: false},
          %{pins: [previous, newest], more: false},
          %{pins: [newest, %{previous | "pinnedAt" => before}], more: false},
          %{pins: [newest, %{previous | "message" => newest["message"]}], more: false},
          %{pins: for(n <- 51..1//-1, do: pin(member, n)), more: false}
          | Enum.map(bad_rows, &%{pins: [&1], more: false})
        ] do
      assert first.(reply).status == 503, inspect(reply, limit: 6)
    end

    assert first.(%{ok: false, error: "denied"}).status == 403
  end

  test "old workers get no new commands and capability versions are exact", %{token: token} do
    old = Map.delete(ping(), :messagePins)

    for {fields, expected} <- [
          {old, nil},
          {ping(), %{"version" => 1}},
          {ping(%{messagePins: 1.0}), :invalid}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, fields)

      if expected == :invalid do
        assert Task.await(task).status == 503
      else
        answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
        assert json_response(Task.await(task), 200)["memberPins"] == expected
      end
    end

    for {available, status} <- [{false, 404}, {:unknown, 503}] do
      :persistent_term.put({MemberStore, :pins}, available)

      for {method, suffix} <- [
            get: "/pins",
            put: "/pins/msg-1",
            delete: "/pins/msg-1",
            get: "/messages?with=pins"
          ] do
        assert dispatch(auth(token), @endpoint, method, url(suffix), nil).status == status
      end
    end

    refute_received {:"$gen_call", _, _}
  end

  test "malformed requests and unsupported v10 routes stay off the worker", %{token: token} do
    for {method, path, body, status} <- [
          {:get, url("/pins?before=1969-01-01T00:00:00.000Z"), nil, 400},
          {:get, url("/pins?before=#{@time}&before=#{@time}"), nil, 400},
          {:get, url("/pins?limit=50"), nil, 400},
          {:put, url("/pins/msg-1"), "{}", 400},
          {:delete, url("/pins/msg-01"), nil, 404},
          {:delete, url("/pins/msg-1?before=#{@time}"), nil, 400},
          {:get, "/api/v10/channels/123456789012345678/messages/pins", nil, 404},
          {:put, "/api/v10/channels/123456789012345678/messages/pins/123456789012345679", nil,
           404}
        ] do
      assert dispatch(auth(token), @endpoint, method, path, body).status == status
    end

    assert get(request(), url("/pins")).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "unauthenticated bursts never ask for unscoped worker work" do
    malformed =
      Task.async_stream(1..32, fn n -> get(auth("invented-#{n}"), url("/pins")).status end)
      |> Enum.to_list()

    assert malformed == List.duplicate({:ok, 401}, 32)
    refute_received {:"$gen_call", _, _}

    # Well-formed unknown bearers are checked by the same authenticated
    # command that would list the pins. No work precedes the session check.
    tasks =
      for _ <- 1..16, token = random() do
        {sha(token), Task.async(fn -> get(auth(token), url("/pins")) end)}
      end

    pending = Map.new(tasks)

    for _ <- tasks, reduce: pending do
      remaining ->
        {from, %{"op" => "pins", "session" => session, "channel" => "general"}} = command()
        assert Map.has_key?(remaining, session)
        respond(from, %{ok: false, error: "unauthorized"})
        Map.delete(remaining, session)
    end

    for {_, task} <- tasks, do: assert(Task.await(task).status == 401)
    refute_received {:"$gen_call", _, _}
  end

  test "message pages keep the old bytes and combine requested pins and reactions",
       %{member: member} = context do
    plain = message(member, "msg-5")
    pin = Map.put(plain, "pinned", true)
    both = Map.put(pin, "reactions", [%{"emoji" => "👍", "count" => 1, "me" => false}])

    base = %{
      "authors" => [member],
      "messages" => [plain],
      "nextBefore" => nil,
      "canManage" => false,
      "change" => "0",
      "updated" => [],
      "deleted" => [],
      "reset" => false
    }

    op = %{"op" => "message_page"}
    old = ask(context, :get, "/messages", op, base)

    assert response(old, 200) ==
             Jason.encode!(base |> Map.delete("nextBefore") |> Map.put("nextCursor", nil))

    reply = Map.put(base, "canPin", true)

    for {query, extras} <- [
          {"pins,reactions", ["pins", "reactions"]},
          {"reactions%2Cpins", ["reactions", "pins"]}
        ] do
      response =
        ask(
          context,
          :get,
          "/messages?since=0&with=" <> query,
          Map.merge(op, %{"with" => extras, "since" => "0"}),
          %{reply | "messages" => [both], "updated" => [both]}
        )

      assert %{"canPin" => true, "messages" => [^both], "updated" => [^both]} =
               json_response(response, 200)
    end

    with_pins = &ask(context, :get, "/messages?with=pins", Map.put(op, "with", ["pins"]), &1)
    assert with_pins.(%{reply | "canPin" => false}).status == 200

    for malformed <- [
          base,
          %{reply | "canPin" => 1},
          %{reply | "messages" => [both]},
          %{reply | "messages" => [%{pin | "pinned" => false}]}
        ] do
      assert with_pins.(malformed).status == 503
    end

    assert ask(context, :get, "/messages", op, reply).status == 503

    assert ask(context, :get, "/messages", op, %{base | "messages" => [pin]}).status ==
             503

    for query <- ~w(pins,pins reactions,reactions pins,unknown pins&with=reactions ,pins) do
      assert get(auth(context.token), url("/messages?with=" <> query)).status == 400
    end

    refute_received {:"$gen_call", _, _}
  end
end
