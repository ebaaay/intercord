defmodule Intercord.Gateway.VoiceKickTest do
  # A kick, ban or timeout of somebody in a call. The test plays the worker, and mostly the SFU.
  use ExUnit.Case, async: false
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{Retro, VoiceLeases, VoiceReview, VoiceSfu}

  @moduletag community: Retro.id()

  setup %{config: config} do
    Application.put_env(:gateway, :membership, Map.put(config, :sfu_socket, "/run/sfu.sock"))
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

  # An SFU link that answers `settled` as it is told, with `nil` for never.
  defp sfu(answer) do
    test = self()

    start_supervised!(
      {Task,
       fn ->
         Process.register(self(), VoiceSfu)
         send(test, :linked)
         settle(test, answer)
       end},
      id: VoiceSfu,
      restart: :temporary
    )

    assert_receive :linked
  end

  defp settle(test, answer) do
    receive do
      {:"$gen_call", from, :settled} ->
        send(test, :settling)
        if answer, do: GenServer.reply(from, answer)
    end

    settle(test, answer)
  end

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

  defp ask(path, body, headers \\ [{"intercord-voice", "1"}]) do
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

  defp kick(target, headers \\ [{"intercord-voice", "1"}], changes \\ %{}) do
    [{path, body, reply} | _] = actions(target)
    ask(path, body, headers) |> saved(Map.merge(reply, changes))
  end

  defp timed(task) do
    began = System.monotonic_time(:millisecond)
    answer = Task.await(task, 8_000) |> json_response(200)
    {answer, System.monotonic_time(:millisecond) - began}
  end

  test "the member's seat ends at once, whatever the worker does, and the others are asked about", %{scope: scope, target: target} do
    sfu(:ok)

    for {path, body, reply} <- actions(target) do
      lease = seat(scope, target)
      other = seat(scope, "m_" <> random())
      {:ok, _, _} = VoiceLeases.subscribe(scope)
      {answer, took} = ask(path, body) |> saved(reply) |> timed()
      # Nobody has answered the review.
      assert took < 500
      refute Map.has_key?(answer, "voice")
      ended = lease.seat_id
      assert_received {:voice_cancel, %{target: :seats, reason: :authority, seats: [%{seat_id: ^ended}]}}
      refute live?(scope, lease)
      assert live?(scope, other)

      {from, %{"op" => "voice_review", "seats" => [asked]}} = command()
      assert asked["member"] == other.member
      respond(from, %{allowed: [true]})
      assert_received :settling
      :ok = VoiceLeases.cancel_authority(scope)
      assert_receive {:voice_cancel, %{target: :community}}
    end
  end

  test "a seat of a later membership stays, and a repeated request ends none by itself", %{scope: scope, target: target} do
    sfu(:ok)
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

  test "an SFU that hangs costs two seconds, and only who asks is told", %{scope: scope, target: target} do
    sfu(nil)

    for {headers, field} <- [{[{"intercord-voice", "1"}], "closing"}, {[], nil}, {[{"intercord-voice", "2"}], nil}] do
      lease = seat(scope, target)
      {answer, took} = kick(target, headers) |> timed()
      assert took in 1_900..2_900
      assert answer["voice"] == field
      assert Map.delete(answer, "voice") == %{"member_id" => target, "target_generation" => 3, "revision" => 4, "retry" => false}
      refute live?(scope, lease)
    end
  end

  test "a link that is gone is asked again until it is back", %{scope: scope, target: target} do
    seat(scope, target)
    {answer, took} = kick(target) |> timed()
    assert answer["voice"] == "closing" and took in 1_900..2_900

    # It was repeated because of that, and now the link answers.
    task = kick(target, [{"intercord-voice", "1"}], %{retry: true})
    Process.sleep(200)
    assert Task.yield(task, 0) == nil
    sfu(:ok)
    {answer, took} = timed(task)
    refute Map.has_key?(answer, "voice")
    assert took < 1_000
  end

  test "nobody waits for a member without a call, without an SFU or with voice off", %{config: config, scope: scope, target: target} do
    sfu(nil)
    {answer, took} = kick(target) |> timed()
    assert took < 500 and not is_map_key(answer, "voice")
    refute_received :settling

    for changes <- [%{sfu_socket: nil}, %{sfu_socket: "/run/sfu.sock", voice_enabled: false}] do
      seat(scope, target)
      Application.put_env(:gateway, :membership, Map.merge(config, changes))
      {answer, took} = kick(target) |> timed()
      assert took < 500 and not is_map_key(answer, "voice")
      refute_received :settling
    end
  end

  # The sign-in was about to end, so the second seat had a shorter time than the first.
  test "a kick still waits for the first of two seats after the second one has expired", %{scope: scope, target: target} do
    sfu(nil)
    session = random()
    now = System.system_time(:millisecond)

    for left <- [800_000, 50] do
      {:ok, reservation} = VoiceLeases.reserve(scope, session)
      fields = %{member: target, generation: 3, channel: "voice", seat: "listen", session_expires: now + left}
      {:ok, _} = VoiceLeases.admit(reservation, fields)
    end

    Process.sleep(100)
    {answer, _} = kick(target) |> timed()
    assert answer["voice"] == "closing"
  end

  test "other changes of rights never wait for the SFU", %{scope: scope, target: target} do
    sfu(nil)
    lease = seat(scope, target)
    body = %{target: target, target_generation: 3, revision: 1}
    task = ask("/ownership/transfer", body) |> saved(%{member: target, revision: 2, retry: false})
    {answer, took} = timed(task)
    assert took < 500 and not is_map_key(answer, "voice")
    assert live?(scope, lease)
    refute_received :settling
  end

  test "a lease process that hangs: the kick says so in time, and ends the seat later", %{scope: scope, target: target} do
    sfu(:ok)
    lease = seat(scope, target)
    server = Process.whereis(VoiceLeases)
    [{path, body, reply} | _] = actions(target)
    task = ask(path, body)
    {from, _} = command()
    :sys.suspend(server)

    try do
      respond(from, reply)
      {answer, took} = timed(task)
      # The SFU has not heard of it, so its answer proves nothing.
      assert answer["voice"] == "closing" and took in 1_900..2_900
      refute_received :settling
    after
      :sys.resume(server)
    end

    refute live?(scope, lease)
  end

  test "a gateway that stops during the wait has ended the seat and still answers", %{scope: scope, target: target} do
    sfu(nil)
    lease = seat(scope, target)
    task = kick(target)
    assert_receive :settling, 1_000
    refute live?(scope, lease)
    :ok = stop_supervised(VoiceSfu)
    :ok = stop_supervised(VoiceLeases)
    {answer, took} = timed(task)
    assert answer["voice"] == "closing" and took < 2_900
  end

  # The moderator may go away while the SFU is slow. That is not a lost change.
  test "the end of the moderator's request during the wait costs nobody else a call", %{scope: scope, target: target} do
    sfu(nil)
    other = seat(scope, "m_" <> random())
    lease = seat(scope, target)
    [{path, body, reply} | _] = actions(target)
    task = ask(path, body)
    {from, _} = command()
    watch = make_ref()
    # As the store answers while it watches the request.
    wire = reply |> Map.put(:ok, true) |> Jason.encode!() |> Jason.decode!()
    GenServer.reply(from, {:authority, watch, wire})
    assert_receive :settling, 1_000
    # It was told before the wait that the seats are seen to.
    assert_received {:"$gen_cast", {:authority_done, ^watch}}
    Process.unlink(task.pid)
    Process.exit(task.pid, :kill)
    refute live?(scope, lease)
    assert live?(scope, other)
  end

  test "a kick waits for the SFU if the lease process was replaced meanwhile", %{scope: scope, target: target} do
    assert {:closing, _} = VoiceReview.change(scope, process: spawn(fn -> :ok end), member: {target, 3})
    assert :ok = VoiceReview.change(scope, process: Process.whereis(VoiceLeases), member: {target, 3})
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
