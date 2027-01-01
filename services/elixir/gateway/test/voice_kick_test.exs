defmodule Intercord.Gateway.VoiceKickTest do
  # A kick, ban or timeout of somebody in a call. The test plays the worker.
  use ExUnit.Case, async: false
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{Retro, VoiceLeases, VoiceReview}

  @moduletag community: Retro.id()

  setup %{config: config} do
    target = "m_" <> random()
    %{scope: {config.origin, config.community}, target: target}
  end

  defp seat(scope, member, generation \\ 3) do
    {:ok, reservation} = VoiceLeases.reserve(scope, random())
    expires = System.system_time(:millisecond) + 800_000
    fields = %{member: member, generation: generation, channel: "voice", seat: "publish", session_expires: expires}
    {:ok, lease} = VoiceLeases.admit(reservation, fields)
    lease
  end

  defp live?(scope, lease), do: match?({:ok, _}, VoiceLeases.held(scope, lease.token))

  defp actions(target) do
    until = System.system_time(:millisecond) + 60_000

    [
      {"/moderation/kicks", %{target: target, target_generation: 3, request_id: "k"},
       %{member: target, generation: 3, revision: 4, retry: false}},
      {"/moderation/timeouts", %{target: target, target_generation: 3, duration_seconds: 60, request_id: "t"},
       %{member: target, generation: 3, until: until, revision: 1, retry: false}},
      {"/bans", %{target: target, request_id: "b"}, %{member: target, retry: false}}
    ]
  end

  defp ask(path, body, headers \\ []) do
    Task.async(fn ->
      conn = Enum.reduce(headers, auth(random()), fn {name, value}, conn -> put_req_header(conn, name, value) end)
      post(conn, community() <> path, Jason.encode!(body))
    end)
  end

  defp saved(task, reply) do
    {from, _} = command()
    respond(from, reply)
    task
  end

  defp kick(target, headers \\ [], changes \\ %{}) do
    [{path, body, reply} | _] = actions(target)
    ask(path, body, headers) |> saved(Map.merge(reply, changes))
  end

  defp timed(task) do
    began = System.monotonic_time(:millisecond)
    answer = Task.await(task, 8_000) |> json_response(200)
    {answer, System.monotonic_time(:millisecond) - began}
  end

  test "the member's seat ends at once, whatever the worker does, and the others are asked about", %{scope: scope, target: target} do
    for {path, body, reply} <- actions(target) do
      lease = seat(scope, target)
      other = seat(scope, "m_" <> random())
      {:ok, _, _} = VoiceLeases.subscribe(scope)
      {answer, took} = ask(path, body) |> saved(reply) |> timed()
      # Nobody has answered the review.
      assert took < 500
      assert answer["member_id"] == target
      ended = lease.seat_id
      assert_received {:voice_cancel, %{target: :seats, reason: :authority, seats: [%{seat_id: ^ended}]}}
      refute live?(scope, lease)
      assert live?(scope, other)

      {from, %{"op" => "voice_review", "seats" => [asked]}} = command()
      assert asked["member"] == other.member
      respond(from, %{allowed: [true]})
      :ok = VoiceLeases.cancel_authority(scope)
      assert_receive {:voice_cancel, %{target: :community}}
    end
  end

  test "a seat of a later membership stays, and a repeated request ends none by itself", %{scope: scope, target: target} do
    back = seat(scope, target, 5)
    kick(target) |> timed()
    answer_review(true)
    assert live?(scope, back)

    for {path, body, reply} <- actions(target) do
      ask(path, body) |> saved(%{reply | retry: true}) |> timed()
      answer_review(true)
      assert live?(scope, back)
    end

    # The worker decides about it, as for everybody.
    kick(target, [], %{retry: true}) |> timed()
    answer_review(false)
    until(fn -> not live?(scope, back) end)
  end

  defp answer_review(allowed) do
    {from, %{"op" => "voice_review", "seats" => [_]}} = command()
    respond(from, %{allowed: [allowed]})
  end

  test "a lease process that hangs: the kick answers in time, and ends the seat later", %{scope: scope, target: target} do
    lease = seat(scope, target)
    server = Process.whereis(VoiceLeases)
    [{path, body, reply} | _] = actions(target)
    task = ask(path, body)
    {from, _} = command()
    :sys.suspend(server)

    try do
      respond(from, reply)
      {_, took} = timed(task)
      assert took in 1_900..2_900
    after
      :sys.resume(server)
    end

    refute live?(scope, lease)
  end

  test "joins and kicks at the same time leave no seat of the kicked member", %{scope: scope, target: target} do
    for _ <- 1..200 do
      {:ok, reservation} = VoiceLeases.reserve(scope, random())
      server = Process.whereis(VoiceLeases)
      expires = System.system_time(:millisecond) + 800_000
      fields = %{member: target, generation: 3, channel: "voice", seat: "listen", session_expires: expires}
      join = Task.async(fn -> VoiceLeases.admit(reservation, fields) end)
      end_it = Task.async(fn -> VoiceReview.change(scope, process: server, member: {target, 3}) end)
      joined = Task.await(join)
      Task.await(end_it)
      assert {:ok, %{seats: []}, _} = VoiceLeases.subscribe(scope)
      assert match?({:ok, _}, joined) or joined == {:error, :revoked}
    end
  end

  defp until(done?) do
    unless done?.() do
      Process.sleep(1)
      until(done?)
    end
  end
end
