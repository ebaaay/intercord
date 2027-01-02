defmodule Intercord.Gateway.Member.BotPostTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase
  import Intercord.Gateway.BotCase

  alias Intercord.Gateway.{BotAccess, LiveFeed}

  @path "/api/v10/channels/88/messages"

  setup :bots

  setup %{bot: bot} do
    :ets.insert(BotAccess, {{:known, bot.session}, bot.member, System.monotonic_time(:millisecond) + 60_000})
    BotAccess.learn(bot, %{}, %{"88" => "general"})
    :ok
  end

  # What discord.js sends for a plain answer.
  defp body(changes \\ %{}) do
    Map.merge(%{content: "Hi", tts: false, nonce: "n-1", enforce_nonce: true, allowed_mentions: nil, message_reference: %{message_id: id(1), fail_if_not_exists: true}}, changes)
  end

  defp send_it(bot, body) do
    reset(bot)
    post(as(bot), @path, Jason.encode!(body))
  end

  # The command that the worker gets, and the answer of the route.
  defp sent(bot, body, reply \\ nil) do
    reply = reply || %{message: row(2, %{"author" => user(bot.id, bot.member, "Dice", true)}), replay: false}
    task = Task.async(fn -> send_it(bot, body) end)
    command = reply({"discord_post", reply})
    {command, Task.await(task)}
  end

  defp refused(error), do: Map.merge(%{ok: false}, error)

  test "the body of a library becomes one command, and the nonce comes back", %{bot: bot} do
    {command, conn} = sent(bot, body())

    assert command == %{"op" => "discord_post", "session" => bot.session, "channel" => "88", "content" => "Hi", "nonce" => "n-1",
                        "replyTo" => id(1), "mentionAuthor" => true}

    shown = json_response(conn, 200)
    assert %{"id" => id, "nonce" => "n-1", "author" => %{"bot" => true}} = shown
    assert id == id(2)
    refute conn.resp_body =~ "intercord_"
    {command, conn} = sent(bot, %{content: "Hi", nonce: 12, enforce_nonce: true})
    assert command["nonce"] == "12" and not is_map_key(command, "replyTo")
    assert json_response(conn, 200)["nonce"] == 12
  end

  test "a nonce counts only with enforce_nonce", %{bot: bot} do
    nonces =
      for body <- [%{content: "Hi", nonce: "same"}, %{content: "Hi", nonce: "same", enforce_nonce: false}, %{content: "Hi"}, %{content: "Hi", enforce_nonce: true}] do
        {command, conn} = sent(bot, body)
        assert conn.status == 200
        command["nonce"]
      end

    assert length(Enum.uniq(nonces)) == 4 and "same" not in nonces
    assert Enum.all?(nonces, &(String.length(&1) in 20..25))
  end

  test "who is notified follows allowed_mentions as in Discord, and never more people than it says", %{bot: bot} do
    for {allowed, author} <- [{nil, true}, {%{parse: []}, false}, {%{parse: ["users"]}, false}, {%{replied_user: true}, true}, {%{replied_user: false}, false}] do
      {command, _} = sent(bot, body(%{allowed_mentions: allowed}))
      assert command["mentionAuthor"] == author
    end

    for allowed <- [nil, %{parse: ["users"]}, %{users: ["5", "6"]}] do
      {command, _} = sent(bot, body(%{content: "<@5> <@!6>", allowed_mentions: allowed}))
      assert command["content"] == "<@5> <@!6>"
    end

    for allowed <- [%{parse: []}, %{users: ["5"]}, %{parse: ["roles", "everyone"]}] do
      assert %{"code" => 50_035, "errors" => %{"allowed_mentions" => _}} = bot |> send_it(body(%{content: "<@5> <@!6>", allowed_mentions: allowed})) |> json_response(400)
    end

    nothing_asked()
  end

  test "what this host cannot do is refused by name and stores nothing", %{bot: bot} do
    reference = %{message_id: id(1)}

    for {field, value} <- [
          embeds: [%{title: "x"}], components: [%{type: 1}], attachments: [%{id: "0"}], sticker_ids: ["1"], poll: %{question: %{text: "?"}},
          tts: true, flags: 64, flags: "4", username: "Somebody", content: String.duplicate("a", 2001), content: 5, nonce: String.duplicate("n", 26),
          nonce: "", nonce: "a\nb", nonce: 1.5, enforce_nonce: 1, allowed_mentions: [], allowed_mentions: %{parse: ["all"]},
          allowed_mentions: %{users: ["x"]}, allowed_mentions: %{replied_user: 1},
          allowed_mentions: %{parse: ["users"], users: ["5"]}, allowed_mentions: %{parse: ["roles"], roles: ["5"]}, message_reference: "1", message_reference: %{},
          message_reference: Map.put(reference, :type, 1), message_reference: Map.put(reference, :channel_id, "89"),
          message_reference: Map.put(reference, :guild_id, "78"), message_reference: Map.put(reference, :fail_if_not_exists, 1)
        ] do
      answer = bot |> send_it(body(%{field => value})) |> json_response(400)
      assert %{"message" => "Invalid Form Body", "code" => 50_035, "errors" => errors} = answer
      assert Map.keys(errors) == [Atom.to_string(field)]
    end

    for content <- ["", nil, "  "], do: assert(json_response(send_it(bot, body(%{content: content})), 400)["code"] == 50_006)
    form = as(bot) |> put_req_header("content-type", "multipart/form-data; boundary=x") |> post(@path, "--x--")
    assert json_response(form, 400)["code"] == 50_035
    reset(bot)
    assert json_response(post(as(bot), @path, ~s({"content":"a","content":"b"})), 400)["code"] == 50_035
    reset(bot)
    assert json_response(post(as(bot), @path, Jason.encode!(%{content: "a", x: String.duplicate("a", 66_000)})), 413)["code"] == 40_005
    nothing_asked()
    {_, conn} = sent(bot, %{content: "a", embeds: [], components: [], attachments: [], sticker_ids: [], poll: nil, flags: 4})
    assert conn.status == 200
  end

  test "each refusal of the worker has Discord's status and code", %{bot: bot} do
    for {reply, status, code} <- [
          {%{error: "denied"}, 403, 50_013}, {%{error: "not_found"}, 404, 10_008}, {%{error: "invalid"}, 400, 50_035},
          {%{error: "blocked"}, 400, 200_000}, {%{error: "unavailable"}, 503, 0}, {%{error: "unknown"}, 503, 0}, {%{error: "unauthorized"}, 401, 0}
        ] do
      {_, conn} = sent(bot, body(), refused(reply))
      assert json_response(conn, status)["code"] == code
    end
  end

  test "a wait is told in both forms, and slowmode by its code", %{bot: bot} do
    {_, conn} = sent(bot, body(), refused(%{error: "rate_limited", retryAfterMs: 2_500, slowmode: false}))
    assert json_response(conn, 429) == %{"message" => "You are being rate limited.", "retry_after" => 2.5, "global" => false}
    assert get_resp_header(conn, "retry-after") == ["3"]
    {_, conn} = sent(bot, body(), refused(%{error: "rate_limited", retryAfterMs: 60_000, slowmode: true}))
    assert json_response(conn, 429)["code"] == 20_016
    {_, conn} = sent(bot, body(), refused(%{error: "blocked", message: "Not here"}))
    assert json_response(conn, 400)["message"] == "Not here"
  end

  test "a channel that it does not see gets the answer of one that does not exist", %{bot: bot} do
    task = Task.async(fn -> post(as(bot), "/api/v10/channels/99/messages", Jason.encode!(body())) end)
    reply({"discord_post", refused(%{error: "denied"})})
    assert json_response(Task.await(task), 404) == %{"message" => "Unknown Channel", "code" => 10_003}
  end

  test "a missing question stops the answer, unless the library says otherwise", %{bot: bot} do
    {_, conn} = sent(bot, body(), refused(%{error: "invalid"}))
    assert %{"errors" => %{"message_reference" => _}} = json_response(conn, 400)
    alone = body(%{message_reference: %{message_id: id(1), fail_if_not_exists: false}})
    task = Task.async(fn -> send_it(bot, alone) end)
    assert reply({"discord_post", refused(%{error: "invalid"})})["replyTo"] == id(1)
    second = reply({"discord_post", %{message: row(2, %{"author" => user(bot.id, bot.member, "Dice", true)}), replay: false}})
    assert second["nonce"] == "n-1" and not is_map_key(second, "replyTo") and not is_map_key(second, "mentionAuthor")
    assert Task.await(task).status == 200
  end

  test "an answer about another channel or without its fields is not passed on", %{bot: bot} do
    for reply <- [%{message: row(2, %{"channel_id" => "89"}), replay: false}, %{message: row(2)}, %{message: row(2), replay: 1}, %{message: Map.delete(row(2), "author"), replay: false}] do
      {_, conn} = sent(bot, body(), reply)
      assert conn.status == 503
    end
  end

  test "a person who signed in with the digest of a token posts nothing as that bot", %{bot: bot} do
    task = Task.async(fn -> send_it(bot, body()) end)
    reply(person())
    assert Task.await(task).status == 401
    nothing_asked()

    # In the moment between the question and the post.
    other = bot(1)
    task = Task.async(fn -> post(as(other), @path, Jason.encode!(body())) end)
    reply(signed(other))
    reply({"discord_post", %{message: row(2), replay: false}})
    assert Task.await(task).status == 401
    assert post(as(other), @path, Jason.encode!(body())).status == 401
    nothing_asked()
  end

  test "a worker that knows allowed_mentions gets them as they are", %{bot: bot} do
    key = {Intercord.Gateway.MemberStore, :allowed_mentions}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    allowed = %{"parse" => ["roles"], "users" => ["5"], "replied_user" => false}

    for body <- [body(%{content: "<@6>", allowed_mentions: allowed}), %{content: "<@6>", allowed_mentions: allowed}] do
      {command, conn} = sent(bot, body)
      assert conn.status == 200
      assert command["allowed_mentions"] == allowed and not is_map_key(command, "mentionAuthor")
    end

    # The worker's refusal then means only the question, so the lists are checked before.
    for allowed <- [%{parse: ["all"]}, %{parse: ["users"], users: ["5"]}],
        do: assert(%{"errors" => %{"allowed_mentions" => _}} = json_response(send_it(bot, body(%{allowed_mentions: allowed})), 400))
  end

  test "an ID that comes as a number is the same as its text, to the last digit", %{bot: bot} do
    key = {Intercord.Gateway.MemberStore, :allowed_mentions}
    :persistent_term.put(key, true)
    on_exit(fn -> :persistent_term.erase(key) end)
    # Above 2^53 a program with numbers as in JavaScript would change the last digits.
    numbers = [5, 9_007_199_254_740_993, 1_588_825_430_147_747_249]
    allowed = %{users: numbers ++ ["6"], roles: [9_007_199_254_740_995], replied_user: true}
    reference = %{message_id: 1_588_825_430_147_747_249, channel_id: 88, guild_id: 77}
    {command, conn} = sent(bot, body(%{content: "<@5>", allowed_mentions: allowed, message_reference: reference}))
    assert conn.status == 200
    assert command["replyTo"] == "1588825430147747249"
    assert command["allowed_mentions"] == %{"users" => ["5", "9007199254740993", "1588825430147747249", "6"], "roles" => ["9007199254740995"], "replied_user" => true}

    # An older worker gets no list, so the names in the text are compared here.
    :persistent_term.put(key, false)
    {command, _} = sent(bot, body(%{content: "<@9007199254740993>", allowed_mentions: %{users: [9_007_199_254_740_993]}}))
    assert command["mentionAuthor"] == false
    assert send_it(bot, body(%{content: "<@9007199254740993>", allowed_mentions: %{users: [9_007_199_254_740_992]}})).status == 400

    for id <- [0, -5, 5.0, 18_446_744_073_709_551_616, true, [5]] do
      for {field, value} <- [allowed_mentions: %{users: [id]}, allowed_mentions: %{roles: [id]}, message_reference: %{message_id: id}],
          do: assert({id, field, is_map_key(json_response(send_it(bot, body(%{field => value})), 400)["errors"] || %{}, Atom.to_string(field))} == {id, field, true})
    end

    assert send_it(bot, body(%{message_reference: %{message_id: 5, channel_id: 89}})).status == 400
    assert send_it(bot, body(%{allowed_mentions: %{users: [Integer.pow(10, 3_000)]}})).status == 400
    nothing_asked()
  end

  test "others hear of a new message and of an unclear one, not of a repeat or a refusal", %{bot: bot, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, config.community, nil)
    sent(bot, body())
    assert_receive {:message, "general", "create"}
    sent(bot, body(), refused(%{error: "unknown"}))
    assert_receive {:message, "general", "create"}
    sent(bot, body(), %{message: row(2, %{"author" => user(bot.id, bot.member, "Dice", true)}), replay: true})
    sent(bot, body(), refused(%{error: "denied"}))
    sent(bot, body(), refused(%{error: "unavailable"}))
    :sys.get_state(LiveFeed)
    refute_received {:message, _, _}
  end

  test "a bot that has not read its channels yet does so after its first post", %{bot: bot, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, config.community, nil)
    BotAccess.learn(bot, %{}, %{})
    {_, conn} = sent(bot, body())
    assert conn.status == 200
    reply(guild(bot))
    assert_receive {:message, "general", "create"}, 2_000
  end
end
