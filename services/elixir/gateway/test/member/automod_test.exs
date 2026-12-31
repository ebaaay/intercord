defmodule Intercord.Gateway.Member.AutoModTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  import ExUnit.CaptureLog
  alias Intercord.Gateway.{LiveFeed, UnreadFeed, WorkerLine}

  @origin "https://intercord.test"

  setup do
    %{token: random()}
  end

  defp path, do: community() <> "/automod"

  defp rule do
    %{
      "id" => "words",
      "name" => "Blocked words",
      "enabled" => true,
      "trigger_type" => 1,
      "keyword_filter" => ["*word"],
      "allow_list" => [],
      "exempt_roles" => [],
      "exempt_channels" => []
    }
  end

  defp fields(rules), do: %{"revision" => 4, "rules" => rules, "request_id" => "save-1"}

  defp rules_request(token, reply, input \\ nil) do
    task =
      Task.async(fn ->
        if input, do: put(auth(token), path(), input), else: get(auth(token), path())
      end)

    session = sha(token)
    if input, do: answer(%{"op" => "auth", "session" => session}, active("m_" <> random()))
    op = if input, do: "automod_save", else: "automod_rules"
    {from, params} = command()
    assert WorkerLine.place(params) == {:long, {:session, session}}
    request = %{"op" => op, "session" => session}
    assert params == if(input, do: Map.merge(Jason.decode!(input), request), else: request)
    respond(from, reply)
    Task.await(task)
  end

  test "requires authentication and lets the worker deny both commands", %{token: token} do
    assert get(request(), path()).status == 401
    assert put(request(), path(), "{}").status == 401
    assert get(auth(token), path() <> "?limit=1").status == 400
    denied = %{ok: false, error: "denied"}
    assert rules_request(token, denied).status == 403
    assert rules_request(token, denied, Jason.encode!(fields([]))).status == 403
    assert rules_request(token, %{ok: false, error: "invalid"}).status == 404

    assert rules_request(token, %{ok: false, error: "invalid"}, Jason.encode!(fields([]))).status ==
             422

    assert rules_request(token, %{ok: false, error: "blocked"}).status == 503
  end

  test "saves max-size rule lists and forwards the same ID for a retry", %{token: token} do
    term = String.duplicate("🛠", 60)
    ids = for n <- 1..50, do: String.pad_trailing(Integer.to_string(n), 128, "a")

    common =
      %{
        rule()
        | "id" => String.duplicate("m", 128),
          "name" => String.duplicate("한", 100),
          "exempt_channels" => ids,
          "exempt_roles" => Enum.take(ids, 20)
      }
      |> Map.put("custom_message", String.duplicate("한", 150))

    words =
      for n <- 1..6 do
        %{
          common
          | "id" => String.pad_trailing("words-#{n}", 128, "a"),
            "keyword_filter" => List.duplicate(term, 100),
            "allow_list" => List.duplicate(term, 100)
        }
      end

    mentions =
      Map.merge(common, %{
        "trigger_type" => 5,
        "keyword_filter" => [],
        "mention_total_limit" => 50
      })

    rules = words ++ [mentions]
    input = Jason.encode!(fields(rules))
    assert byte_size(input) in 347_849..(512 * 1024)

    assert json_response(rules_request(token, %{rules: rules, revision: 4}), 200)["rules"] ==
             rules

    for retry <- [false, true] do
      assert json_response(rules_request(token, %{revision: 5, retry: retry}, input), 200) ==
               %{"revision" => 5, "retry" => retry}
    end

    assert rules_request(token, %{ok: false, error: "conflict"}, input).status == 409
  end

  defp refuse_put(token, input, expected, auth_reply \\ %{active: true}) do
    task = Task.async(fn -> put(auth(token), path(), input) end)
    answer(%{"op" => "auth", "session" => sha(token)}, auth_reply)
    assert Task.await(task).status == expected
    refute_received {:"$gen_call", _, _}
  end

  test "checks the session before reading and limits member bodies to 512 KiB", %{token: token} do
    input = Jason.encode!(fields([]))
    oversized = String.pad_trailing(input, 512 * 1024 + 1)
    refuse_put(token, oversized, 401, %{ok: false, error: "unauthorized"})
    refuse_put(token, oversized, 413)
    refuse_put(token, "{", 400)
  end

  test "refuses malformed rules in both directions", %{token: token} do
    good = rule()

    mentions =
      Map.merge(good, %{"trigger_type" => 5, "keyword_filter" => [], "mention_total_limit" => 50})

    for bad <- [
          [Map.put(good, "unknown", true)],
          [Map.put(good, "custom_message", nil)],
          [%{good | "trigger_type" => 1.0}],
          [%{good | "keyword_filter" => ["*\u200B*"]}],
          [%{good | "keyword_filter" => [String.duplicate("a", 61)]}],
          [%{good | "exempt_roles" => ["everyone"]}],
          [good, good],
          [%{good | "trigger_type" => 5, "keyword_filter" => []}],
          for(n <- 1..7, do: %{good | "id" => "word-#{n}"}),
          [mentions, %{mentions | "id" => "mentions2"}],
          [%{mentions | "mention_total_limit" => 0}],
          [%{mentions | "mention_total_limit" => 51}],
          [%{good | "keyword_filter" => List.duplicate("word", 101)}],
          [%{good | "exempt_channels" => List.duplicate("channel", 51)}],
          [Map.put(good, "custom_message", String.duplicate("a", 151))],
          [%{good | "name" => "bad\nname"}]
        ] do
      assert rules_request(token, %{revision: 4, rules: bad}).status == 503
      refuse_put(token, Jason.encode!(fields(bad)), 422)
    end

    assert rules_request(token, %{revision: 0, rules: [good]}).status == 503
    refuse_put(token, Jason.encode!(Map.put(fields([]), "request_id", "bad/id")), 422)
    refuse_put(token, Jason.encode!(Map.put(fields([]), "extra", true)), 422)
    input = Jason.encode!(fields([]))

    for bad <- [
          %{revision: 4, retry: true},
          %{revision: 6, retry: false},
          %{revision: 5, retry: 1},
          %{revision: 5, retry: false, extra: true}
        ] do
      assert rules_request(token, bad, input).status == 503
    end
  end

  test "advertises only a supported worker capability" do
    for {capability, status, expected} <- [
          {%{}, 200, nil},
          {%{autoModeration: 1}, 200, %{"version" => 1}},
          {%{autoModeration: 2}, 503, nil}
        ] do
      task = Task.async(fn -> get(request(), community()) end)

      answer(
        %{"op" => "ping"},
        Map.merge(
          %{origin: "https://intercord.test", communityId: id(), direct: true},
          capability
        )
      )

      if status == 200,
        do: answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})

      assert json_response(Task.await(task), status)["autoModeration"] == expected
    end
  end

  test "every text write distinguishes a block from an unclear answer", %{token: token} do
    text = "this refused text must not be logged"
    fields = %{content: text, nonce: "try-1"}
    block = %{ok: false, error: "blocked"}
    envelope = %{"error" => "Unprocessable Entity", "code" => "automod"}
    {:ok, _, _} = LiveFeed.subscribe_catalog(@origin, id(), nil)
    start_supervised!(UnreadFeed)
    unread = :sys.get_state(UnreadFeed).number

    logs =
      capture_log(fn ->
        for {method, route, op, body} <- [
              {:post, "/channels/general/messages", "post", fields},
              {:patch, "/channels/general/messages/msg-1", "message_edit", fields},
              {:post, "/forums/help/threads", "forum_post",
               Map.merge(fields, %{title: text, tags: []})},
              {:post, "/threads/thread-1/messages", "forum_reply", fields}
            ],
            {reply, status, expected} <- [
              {block, 422, envelope},
              {Map.put(block, :message, "Be kind."), 422,
               Map.put(envelope, "message", "Be kind.")},
              {Map.put(block, :content, text), 503, %{"error" => "Service Unavailable"}},
              {Map.put(block, :message, nil), 503, %{"error" => "Service Unavailable"}},
              {Map.put(block, :message, String.duplicate("a", 151)), 503,
               %{"error" => "Service Unavailable"}},
              {Map.put(block, :message, "bad\nline"), 503, %{"error" => "Service Unavailable"}},
              {%{ok: false, error: "unavailable"}, 503, %{"error" => "Service Unavailable"}}
            ] do
          task =
            Task.async(fn ->
              dispatch(auth(token), @endpoint, method, community() <> route, Jason.encode!(body))
            end)

          answer(%{"op" => "auth", "session" => sha(token)}, active("m_" <> random()))
          {from, command} = command()
          assert %{"op" => ^op, "content" => ^text} = command
          respond(from, reply)
          assert json_response(Task.await(task), status) == expected
          :sys.get_state(LiveFeed)

          if status == 422 do
            refute_received {:message, _, _}
            refute_received {:live, _}
          else
            # Unclear text changes may have committed, so clear their invalidation.
            receive do
              {:message, _, _} -> :ok
            after
              0 -> :ok
            end
          end

          assert :sys.get_state(UnreadFeed).number == unread
        end
      end)

    refute logs =~ text
  end
end
