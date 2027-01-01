defmodule Intercord.Gateway.Member.OnboardingTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{LiveFeed, MemberStore}

  @path "/api/v10/guilds/123/onboarding"
  @mine "/api/v10/guilds/123/onboarding-responses"
  @me "m_" <> String.duplicate("A", 43)

  setup do
    :persistent_term.put({MemberStore, :onboarding}, true)
    on_exit(fn -> :persistent_term.erase({MemberStore, :onboarding}) end)
    %{token: random()}
  end

  defp option(changes \\ %{}) do
    Map.merge(
      %{
        "id" => "11",
        "title" => "Games",
        "description" => nil,
        "channel_ids" => ["31"],
        "role_ids" => [],
        "emoji" => %{"id" => nil, "name" => "🎨", "animated" => false}
      },
      changes
    )
  end

  defp prompt(changes \\ %{}) do
    Map.merge(
      %{
        "id" => "10",
        "type" => 0,
        "title" => "What do you like?",
        "single_select" => false,
        "required" => true,
        "in_onboarding" => true,
        "options" => [option()]
      },
      changes
    )
  end

  defp questions(changes \\ %{}) do
    Map.merge(
      %{
        "guild_id" => "123",
        "mode" => 0,
        "enabled" => true,
        "intercord_revision" => 4,
        "prompts" => [prompt()],
        "default_channel_ids" => ["20", "21"]
      },
      changes
    )
  end

  defp wishes(changes \\ %{}) do
    Map.merge(
      %{
        "onboarding_responses" => ["11"],
        "added_channel_ids" => ["40"],
        "removed_channel_ids" => ["20"],
        "show_all_channels" => false,
        "revision" => 1,
        "onboarding_revision" => 4
      },
      changes
    )
  end

  defp mine(changes \\ %{}) do
    wishes()
    |> Map.merge(%{"guild_id" => "123", "intercord_id" => @me, "enabled" => true, "pending" => false})
    |> Map.merge(%{"channel_ids" => ["21", "31", "40"]})
    |> Map.merge(changes)
  end

  # As `PUT` takes it: without the emoji object, which Discord refuses there.
  defp new_option(changes \\ %{}), do: option() |> Map.delete("emoji") |> Map.merge(changes)
  defp asks(changes), do: %{prompts: [prompt(Map.merge(%{"options" => [new_option()]}, changes))]}
  defp offers(changes), do: asks(%{"options" => [new_option(changes)]})

  defp send_put(token, path, body),
    do: Task.async(fn -> dispatch(auth(token), @endpoint, "PUT", path, Jason.encode!(body)) end)

  defp told?(told) do
    :sys.get_state(LiveFeed)
    if told, do: assert_received({:live, %{kind: "update"}}), else: refute_received({:live, _})
  end

  test "a member reads the questions and their own answers", %{token: token} do
    for {path, op, field, value} <- [
          {@path, "onboarding", "onboarding", questions()},
          {@path, "onboarding", "onboarding", questions(%{"below_requirements" => false, "enabled" => false})},
          {@mine, "onboarding_mine", "responses", mine()},
          {@mine, "onboarding_mine", "responses", mine(%{"channel_ids" => nil, "enabled" => false})}
        ] do
      task = Task.async(fn -> get(auth(token), path) end)
      answer(%{"op" => op, "session" => sha(token), "guild" => "123"}, %{field => value})
      assert json_response(Task.await(task), 200) == value
    end
  end

  test "a save goes to the worker as it came, and everybody reads again", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)

    sent = %{
      "enabled" => true,
      "mode" => 0,
      "default_channel_ids" => ["20", "21"],
      "prompts" => [prompt(%{"id" => "0", "options" => [Map.delete(new_option(), "id")]})]
    }

    for {extra, seen} <- [{%{}, %{}}, {%{"intercord_revision" => 3}, %{"revision" => 3}}],
        {changed, retry} <- [{true, false}, {false, false}, {false, true}] do
      task = send_put(token, @path, Map.merge(sent, extra))
      {from, params} = command()
      assert {"gw-" <> _, params} = Map.pop!(params, "request_id")
      head = %{"op" => "onboarding_set", "session" => sha(token), "guild" => "123"}
      assert params == sent |> Map.merge(seen) |> Map.merge(head)
      respond(from, %{onboarding: questions(), changed: changed, retry: retry})
      assert json_response(Task.await(task), 200) == questions()
      told?(changed or retry)
    end
  end

  test "an answer stays between the member and the host", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)
    task = send_put(token, @mine, wishes())
    answer(Map.merge(wishes(), %{"op" => "onboarding_answer", "session" => sha(token), "guild" => "123"}), %{responses: mine()})
    assert json_response(Task.await(task), 200) == mine()
    told?(false)
  end

  test "refusals have Discord's form and codes", %{token: token, config: config} do
    {:ok, _, _} = LiveFeed.subscribe_catalog(config.origin, id(), nil)

    for {path, body, error, status, code} <- [
          {@path, %{enabled: true}, "denied", 403, 50013},
          {@path, %{enabled: true}, "not_found", 404, 10004},
          {@path, %{enabled: true}, "invalid", 400, 50035},
          {@path, %{enabled: true}, "conflict", 409, 0},
          {@path, %{enabled: true}, "below_requirements", 400, 350_000},
          {@path, %{prompts: []}, "below_requirements", 400, 350_001},
          {@path, %{enabled: true}, "unauthorized", 401, 0},
          {@path, %{enabled: true}, "unavailable", 503, 0},
          {@mine, wishes(), "not_found", 404, 10004},
          {@mine, wishes(), "invalid", 400, 50035},
          {@mine, wishes(), "conflict", 409, 0}
        ] do
      task = send_put(token, path, body)
      {from, _} = command()
      respond(from, %{ok: false, error: error})
      assert json_response(Task.await(task), status)["code"] == code, error
      told?(false)
    end

    task = send_put(token, @mine, wishes())
    {from, _} = command()
    respond(from, %{ok: false, error: "rate_limited", retryAfterMs: 1_500, slowmode: false})
    assert %{"retry_after" => 1.5} = json_response(Task.await(task), 429)

    # It may have been saved.
    task = send_put(token, @path, %{enabled: true})
    {from, _} = command()
    respond(from, %{ok: false, error: "unknown"})
    assert Task.await(task).status == 503
    told?(true)
  end

  test "a body with anything unknown or out of bounds never reaches the worker", %{token: token} do
    long = &String.duplicate("x", &1)
    many = &Enum.map(1..&1, fn n -> Integer.to_string(n) end)

    for body <- [
          %{other: 1},
          %{enabled: nil},
          %{enabled: "true"},
          %{mode: 1},
          %{mode: nil},
          %{intercord_revision: -1},
          %{intercord_revision: 1.0},
          %{revision: 1},
          %{request_id: "x"},
          %{default_channel_ids: nil},
          %{default_channel_ids: ["general"]},
          %{default_channel_ids: [20]},
          %{default_channel_ids: ["20", "20"]},
          %{default_channel_ids: many.(201)},
          %{prompts: nil},
          %{prompts: List.duplicate(prompt(%{"options" => [new_option()]}), 4)},
          asks(%{"other" => 1}),
          asks(%{"options" => []}),
          asks(%{"options" => List.duplicate(new_option(), 11)}),
          asks(%{"options" => nil}),
          asks(%{"title" => ""}),
          asks(%{"title" => long.(101)}),
          asks(%{"title" => "two\nlines"}),
          asks(%{"title" => nil}),
          asks(%{"type" => 2}),
          asks(%{"required" => nil}),
          asks(%{"id" => "x"}),
          asks(%{"id" => nil}),
          %{prompts: [prompt(%{"options" => [new_option()]}) |> Map.delete("single_select")]},
          offers(%{"other" => 1}),
          offers(%{"emoji" => nil}),
          offers(%{"title" => long.(51)}),
          offers(%{"description" => long.(101)}),
          offers(%{"description" => 1}),
          offers(%{"channel_ids" => []}),
          offers(%{"role_ids" => ["5"]}),
          offers(%{"role_ids" => nil}),
          offers(%{"emoji_id" => "x"}),
          offers(%{"emoji_name" => ""}),
          offers(%{"emoji_name" => 1}),
          offers(%{"emoji_animated" => 1}),
          []
        ] do
      assert put(auth(token), @path, Jason.encode!(body)).status == 400, inspect(body)
    end

    for {field, bad} <- [
          {"other", 1},
          {"onboarding_responses", nil},
          {"onboarding_responses", ["x"]},
          {"added_channel_ids", ["4", "4"]},
          {"removed_channel_ids", many.(201)},
          {"show_all_channels", nil},
          {"revision", "1"},
          {"onboarding_revision", -1}
        ] do
      assert put(auth(token), @mine, Jason.encode!(wishes(%{field => bad}))).status == 400, field
    end

    for field <- Map.keys(wishes()),
        do: assert(put(auth(token), @mine, Jason.encode!(Map.delete(wishes(), field))).status == 400)

    # The same key twice, other content and too much of it.
    assert put(auth(token), @path, ~s({"enabled":true,"enabled":false})).status == 400
    assert auth(token) |> put_req_header("content-type", "text/plain") |> put(@path, "{}") |> Map.fetch!(:status) == 400

    for {path, limit} <- [{@path, 192 * 1024}, {@mine, 16 * 1024}] do
      large = Jason.encode!(%{other: long.(limit)})
      assert json_response(put(auth(token), path, large), 413)["code"] == 40005
    end

    assert put(request(), @path, "{}").status == 401
    assert get(request(), @mine).status == 401
    assert get(auth(token), @path <> "?a=1").status == 400
    assert get(auth(token), "/api/v10/guilds/0/onboarding").status == 404
    assert get(auth(token), @path <> "/7").status == 404
    assert post(auth(token), @mine, "{}").status == 404
    refute_received {:"$gen_call", _, _}
  end

  test "what the worker must not say is no answer", %{token: token} do
    for {path, field, value} <- [
          {@path, "onboarding", questions(%{"guild_id" => "124"})},
          {@path, "onboarding", questions(%{"secret" => 1})},
          {@path, "onboarding", questions(%{"below_requirements" => nil})},
          {@path, "onboarding", questions(%{"default_channel_ids" => ["general"]})},
          {@path, "onboarding", questions(%{"prompts" => [prompt(), prompt()]})},
          {@path, "onboarding", questions(%{"prompts" => [prompt(%{"options" => [option(%{"role_ids" => ["5"]})]})]})},
          {@path, "onboarding", questions(%{"prompts" => [prompt(%{"options" => [option(%{"emoji" => nil})]})]})},
          {@mine, "responses", mine(%{"channel_ids" => ["general"]})},
          {@mine, "responses", mine(%{"enabled" => false})},
          {@mine, "responses", mine(%{"intercord_id" => "someone"})},
          {@mine, "responses", mine(%{"secret" => 1})}
        ] do
      task = Task.async(fn -> get(auth(token), path) end)
      {from, _} = command()
      respond(from, %{field => value})
      assert Task.await(task).status == 503, inspect(value)
    end
  end

  test "only a worker with onboarding is asked, and only its community says so", %{token: token} do
    ping = %{origin: "https://intercord.test", communityId: id(), direct: true, discordApi: %{version: 1, guildId: "123"}}

    for {ping, expected} <- [
          {ping, nil},
          {Map.put(ping, :onboarding, 1), %{"version" => 1}},
          {Map.put(ping, :onboarding, 2), nil},
          {ping |> Map.put(:onboarding, 1) |> Map.delete(:discordApi), nil}
        ] do
      task = Task.async(fn -> get(request(), community()) end)
      answer(%{"op" => "ping"}, ping)
      answer(%{"op" => "settings"}, %{name: "Retro", branding: %{version: 1}})
      assert json_response(Task.await(task), 200)["memberOnboarding"] == expected
    end

    for {available, status} <- [{false, 404}, {:unknown, 503}], path <- [@path, @mine] do
      :persistent_term.put({MemberStore, :onboarding}, available)
      assert get(auth(token), path).status == status
      assert put(auth(token), path, "{}").status == status
    end

    refute_received {:"$gen_call", _, _}
  end
end
