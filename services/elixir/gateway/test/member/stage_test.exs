defmodule Intercord.Gateway.Member.StageTest do
  # Discord's voice state routes for a stage. The test plays the worker and the SFU link.
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{VoiceCallsCase, VoiceLeases, VoiceSfu}

  @guild "81"
  @channel "82"

  setup %{config: config} do
    test = self()

    # It answers `settled` as the test says, which plays everything else of the calls too.
    link = fn ->
      Process.register(self(), VoiceSfu)
      send(test, :linked)
      sfu(test)
    end

    start_supervised!({Task, link}, id: VoiceSfu, restart: :temporary)
    assert_receive :linked
    start_supervised!({Intercord.Gateway.VoiceCalls, VoiceCallsCase.options() |> Keyword.put(:config, config)})
    scope = {config.origin, config.community}
    {:ok, scope: scope, ann: person(scope, 3), ben: person(scope, 5)}
  end

  defp sfu(test) do
    receive do
      {:"$gen_call", from, :subscribe} -> GenServer.reply(from, {:ok, self()})
      {:"$gen_call", from, :settled} -> send(test, {:settling, from})
      _ -> :ok
    end

    sfu(test)
  end

  # Somebody in the stage.
  defp person(scope, generation) do
    person = %{member: "m_" <> random(), generation: generation, token: random(), scope: scope}
    Map.put(person, :lease, take_seat(person))
  end

  defp take_seat(person, fields \\ %{}) do
    {:ok, reservation} = VoiceLeases.reserve(person.scope, sha(person.token))
    seat = %{channel: "stage", seat: "listen", stage: true, session_expires: System.system_time(:millisecond) + 800_000}
    {:ok, lease} = VoiceLeases.admit(reservation, seat |> Map.merge(Map.take(person, [:member, :generation])) |> Map.merge(fields))
    lease
  end

  defp live?(%{scope: scope, token: token}), do: match?({:ok, _}, VoiceLeases.held(scope, token))
  defp path(user), do: "/api/v10/guilds/#{@guild}/voice-states/#{user}"
  defp send_patch(person, user, body), do: patch(auth(person.token), path(user), Jason.encode!(Map.put_new(body, :channel_id, @channel)))
  defp ask(person, user, body), do: Task.async(fn -> send_patch(person, user, body) end)
  defp who(person), do: %{"member" => person.member, "generation" => person.generation}

  # The worker says who they are, and has checked the right that is asked for.
  defp allow(person, seat, target \\ nil) do
    {from, asked} = command()
    user = if target, do: target.user
    assert asked == %{"op" => "stage_state", "session" => sha(person.token), "guild" => @guild, "channel" => @channel, "user" => user, "seat" => seat}
    respond(from, Map.merge(who(person), %{"channel" => "stage", "target" => if(target, do: who(target.person))}))
  end

  defp empty(task), do: assert(response(Task.await(task), 204) == "")

  defp do_step(person, body, seat), do: (task = ask(person, "@me", body); allow(person, seat); empty(task))
  defp decide(person, target, suppress), do: (task = ask(person, "7", %{suppress: suppress}); allow(person, "moderate", %{user: "7", person: target}); task)
  defp raise_hand(person), do: do_step(person, %{request_to_speak_timestamp: "2027-01-02T10:00:00.000Z"}, "ask")
  defp on_stage(scope), do: :sys.get_state(VoiceLeases).floor[{scope, "stage"}]

  # The answer of the worker about the one who invited and the one who accepts.
  defp review(ann, ben, allowed) do
    {from, asked} = command()
    seat = &Map.merge(who(&1), %{"channel" => "stage", "seat" => &2})
    assert asked == %{"op" => "voice_review", "seats" => [seat.(ann, "moderate"), seat.(ben, "speak")]}
    respond(from, %{allowed: allowed})
  end

  defp accepts(ann, ben, allowed \\ [true, true]) do
    task = ask(ben, "@me", %{suppress: false, request_to_speak_timestamp: nil})
    allow(ben, "listen")
    review(ann, ben, allowed)
    Task.await(task)
  end

  test "a hand, an invitation, and a permission only after the member has accepted", %{ann: ann, ben: ben, scope: scope} do
    raise_hand(ben)
    assert [{member, _}] = on_stage(scope).hands
    assert member == ben.member
    do_step(ben, %{request_to_speak_timestamp: nil}, "listen")
    assert on_stage(scope) == nil
    raise_hand(ben)
    ann |> decide(ben, false) |> empty()
    assert VoiceLeases.speaks_by(scope, "stage", sha(ben.token), ben.member) == nil
    assert response(accepts(ann, ben), 204) == ""
    assert VoiceLeases.speaks_by(scope, "stage", sha(ben.token), ben.member) == "speak"
    # None of it has ended a seat.
    assert live?(ann.lease) and live?(ben.lease)
  end

  test "nobody speaks by an invitation of somebody who has lost the right", %{ann: ann, ben: ben, scope: scope} do
    for allowed <- [[false, true], [true, false]] do
      ann |> decide(ben, false) |> empty()
      assert json_response(accepts(ann, ben, allowed), 403)["code"] == 50001
      assert VoiceLeases.speaks_by(scope, "stage", sha(ben.token), ben.member) == nil
      # It is not open any more.
      assert VoiceLeases.invited_by(scope, "stage", sha(ben.token), %{member: ben.member, generation: 5}) == nil
    end

    # One's own right is asked for instead, and without an invitation nothing else helps.
    for {answer, status, right} <- [{%{ok: false, error: "denied"}, 403, nil}, {nil, 204, "moderate"}] do
      task = ask(ben, "@me", %{suppress: false})
      allow(ben, "listen")

      if answer do
        {from, %{"seat" => "moderate"}} = command()
        respond(from, answer)
      else
        allow(ben, "moderate")
      end

      assert Task.await(task).status == status
      assert VoiceLeases.speaks_by(scope, "stage", sha(ben.token), ben.member) == right
    end
  end

  defp speaking(ann, ben) do
    ann |> decide(ben, false) |> empty()
    accepts(ann, ben)
    take_seat(ben, %{seat: "publish", right: "speak", takeover: true})
  end

  test "the moderator hears that it is done only after the SFU has confirmed it", %{ann: ann, ben: ben} do
    lease = speaking(ann, ben)
    task = decide(ann, ben, true)
    assert_receive {:settling, from}
    refute live?(lease)
    refute Task.yield(task, 100)
    GenServer.reply(from, :ok)
    empty(task)

    # One's own way back, and an SFU that says nothing.
    lease = (take_seat(ben); speaking(ann, ben))
    task = ask(ben, "@me", %{suppress: true})
    allow(ben, "listen")
    assert_receive {:settling, _}
    refute live?(lease)
    began = System.monotonic_time(:millisecond)
    assert json_response(Task.await(task), 200) == %{"voice" => "closing"}
    assert System.monotonic_time(:millisecond) - began in 1_500..2_900
    # Nobody spoke here, so nobody waits.
    take_seat(ben)
    ann |> decide(ben, true) |> empty()
    refute_received {:settling, _}
  end

  test "somebody in another channel or with another membership cannot be invited or sent back", %{ann: ann, ben: ben} do
    take_seat(ben, %{channel: "lounge"})
    for suppress <- [false, true], do: assert(ann |> decide(ben, suppress) |> Task.await() |> json_response(404) |> Map.fetch!("code") == 10065)
    take_seat(ben)
    for suppress <- [false, true], do: assert((ann |> decide(%{ben | generation: 7}, suppress) |> Task.await()).status == 404)
    assert (ann |> decide(ann, false) |> Task.await()).status == 404
  end

  test "a change of rights during the question asks again, and gives up after three times", %{ann: ann, ben: ben, scope: scope} do
    for {changes, status} <- [{1, 204}, {3, 503}] do
      task = ask(ann, "7", %{suppress: false})

      for turn <- 1..min(changes + 1, 3) do
        {from, %{"op" => "stage_state"}} = command()
        if turn <= changes, do: :sys.replace_state(VoiceLeases, &%{&1 | reservations: %{}})
        respond(from, Map.merge(who(ann), %{"channel" => "stage", "target" => who(ben)}))
      end

      assert Task.await(task).status == status
      assert (on_stage(scope) != nil) == (status == 204)
      :sys.replace_state(VoiceLeases, &%{&1 | floor: %{}})
    end
  end

  test "a refused or unreadable question changes nothing, and wrong requests ask nobody", %{ann: ann, ben: ben, scope: scope} do
    good = Map.merge(who(ann), %{"channel" => "stage", "target" => who(ben)})

    for {answer, status} <- [
          {%{ok: false, error: "denied"}, 403},
          {%{ok: false, error: "not_found"}, 404},
          {%{ok: false, error: "unauthorized"}, 401},
          {%{ok: false, error: "unavailable"}, 503},
          {%{good | "target" => nil}, 503},
          {%{good | "member" => "ann"}, 503},
          {%{good | "generation" => 0}, 503},
          {Map.put(good, "more", 1), 503}
        ] do
      task = ask(ann, "7", %{suppress: false})
      {from, _} = command()
      respond(from, answer)
      assert Task.await(task).status == status
      assert on_stage(scope) == nil and :sys.get_state(VoiceLeases).reservations == %{}
      :sys.replace_state(Intercord.Gateway.VoiceCalls, &%{&1 | budgets: %{}})
    end

    time = "2027-01-02T10:00:00.000Z"

    for {user, body} <- [
          {"@me", %{}},
          {"@me", %{suppress: 1}},
          {"@me", %{suppress: nil}},
          {"@me", %{suppress: false, request_to_speak_timestamp: time}},
          {"@me", %{request_to_speak_timestamp: "now"}},
          {"@me", %{request_to_speak_timestamp: 1}},
          {"@me", %{suppress: true, more: 1}},
          {"7", %{request_to_speak_timestamp: nil}},
          {"7", %{suppress: false, request_to_speak_timestamp: nil}},
          {"7", %{suppress: true, channel_id: "stage"}},
          {"7", %{suppress: true, channel_id: nil}}
        ],
        do: assert(send_patch(ann, user, body).status == 400, inspect(body))

    assert patch(auth(ann.token), path("7") <> "?a=1", ~s({"channel_id":"82","suppress":true})).status == 400
    assert patch(request(), path("7"), ~s({"channel_id":"82","suppress":true})).status == 401
    for user <- ["me", "07", "@them"], do: assert(send_patch(ann, user, %{suppress: true}).status == 404)
    assert get(auth(ann.token), path("@me")).status == 404
    Application.put_env(:gateway, :membership, %{Application.fetch_env!(:gateway, :membership) | voice_enabled: false})
    assert send_patch(ann, "7", %{suppress: true}).status == 404
    refute_received {:"$gen_call", _, _}
  end

  test "twenty steps at once, and then one each second", %{ann: ann} do
    for _ <- 1..20, do: (task = ask(ann, "@me", %{request_to_speak_timestamp: nil}); allow(ann, "listen"); empty(task))
    answer = send_patch(ann, "@me", %{request_to_speak_timestamp: nil})
    assert answer.status == 429 and get_resp_header(answer, "retry-after") == ["1"]
  end
end
