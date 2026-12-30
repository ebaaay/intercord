defmodule Intercord.Gateway.Member.ProfileTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.MemberProof

  @picture "0123456789abcdef0123456789abcdef"
  @profile %{"username" => "ann.smith", "global_name" => "Ann", "avatar" => @picture}
  @nothing String.duplicate("A", 16)

  setup do
    capable(true)
    on_exit(fn -> :persistent_term.erase({Intercord.Gateway.MemberStore, :profiles}) end)
  end

  defp capable(value),
    do: :persistent_term.put({Intercord.Gateway.MemberStore, :profiles}, value)

  defp member, do: "m_" <> random()

  defp url(bytes), do: Base.url_encode64(bytes, padding: false)

  # The statement of the sign-in service beside this proof.
  defp statement(key, proof, overrides \\ [], prefix \\ "ipr1") do
    claims =
      apply_overrides(
        [
          iss: "https://id.intercord.test",
          aud: "https://intercord.test",
          community_id: id(),
          discord_id: proof.discord_id,
          sub: proof.member,
          jti: proof.jti,
          username: "ann.smith",
          global_name: "Ann",
          avatar: @picture
        ],
        overrides
      )

    payload = claims |> Jason.OrderedObject.new() |> Jason.encode!() |> url()
    signature = :crypto.sign(:eddsa, :none, prefix <> "." <> payload, [key, :ed25519])
    prefix <> "." <> payload <> "." <> url(signature)
  end

  defp resume_with(token, statement) do
    Task.async(fn ->
      request()
      |> put_req_header("intercord-profile", statement)
      |> post(community() <> "/membership/resume", Jason.encode!(%{proof: token}))
    end)
  end

  # What the worker was asked for a resume with this header. The member is not
  # one yet, so the answer is an offer to join.
  defp resumed(token, statement) do
    task = resume_with(token, statement)
    {from, params} = command()
    respond(from, %{member: params["member"], active: false, revision: 0})
    {params, Task.await(task) |> json_response(200)}
  end

  test "a resume and the join that follows it carry the profile to the worker", %{private: key} do
    proof = issue(key, member())
    statement = statement(key, proof)
    {params, %{"admission" => offer}} = resumed(proof.token, statement)
    assert params["profile"] == @profile

    task =
      Task.async(fn ->
        request()
        |> put_req_header("intercord-profile", statement)
        |> post(
          community() <> "/membership/join",
          Jason.encode!(%{admission: offer, revision: 0})
        )
      end)

    {from, params} = command()
    assert params["op"] == "join" and params["profile"] == @profile
    respond(from, active(proof.member))
    assert %{"credential" => _} = Task.await(task) |> json_response(200)
  end

  test "a field without a value is left out", %{private: key} do
    proof = issue(key, member())
    statement = statement(key, proof, global_name: nil, avatar: nil)
    assert {%{"profile" => profile}, _} = resumed(proof.token, statement)
    assert profile == %{"username" => "ann.smith"}
  end

  test "a statement that is not about this proof says nothing, and sign-in goes on",
       %{private: key} do
    {_, other_key} = :crypto.generate_key(:eddsa, :ed25519)

    bad = [
      fn proof -> statement(other_key, proof) end,
      fn proof -> statement(key, proof, jti: random()) end,
      fn proof -> statement(key, proof, discord_id: "7") end,
      fn proof -> statement(key, proof, sub: member()) end,
      fn proof -> statement(key, proof, aud: "https://other.test") end,
      fn proof -> statement(key, proof, iss: "https://other.test") end,
      fn proof -> statement(key, proof, community_id: random()) end,
      fn proof -> statement(key, proof, [], "icp2") end,
      fn proof -> statement(key, proof, [{:email, "ann@example.test"}]) end,
      fn proof -> statement(key, proof, [{:omit, :avatar}]) end,
      fn proof -> statement(key, proof, global_name: "Ann\u202E") end,
      fn proof -> statement(key, proof, global_name: "Ann\nAdmin") end,
      fn proof -> statement(key, proof, global_name: String.duplicate("x", 33)) end,
      fn proof -> statement(key, proof, global_name: "\u00A0\u3000") end,
      fn proof -> statement(key, proof, global_name: "\u2800") end,
      fn proof -> statement(key, proof, global_name: "\u200B\u3164\u{E0001}") end,
      fn proof -> statement(key, proof, global_name: 5) end,
      fn proof -> statement(key, proof, username: "Ann Smith") end,
      fn proof -> statement(key, proof, avatar: "../../" <> binary_part(@picture, 6, 26)) end,
      fn proof -> statement(key, proof, avatar: @picture <> "\n") end,
      fn proof -> statement(key, proof) <> "x" end,
      fn _ -> "ipr1." end,
      # What a client says by itself counts for nothing.
      fn _ -> ~s({"global_name":"Mallory"}) end
    ]

    for {make, index} <- Enum.with_index(bad) do
      proof = issue(key, member())
      {params, reply} = resumed(proof.token, make.(proof))
      refute Map.has_key?(params, "profile"), "statement #{index}"
      assert reply["state"] == "inactive"
    end
  end

  test "nothing of a profile is logged", %{private: key} do
    proof = issue(key, member())
    statement = statement(key, proof, global_name: "Secret Name", username: "secret.user")

    log =
      ExUnit.CaptureLog.capture_log([level: :debug], fn ->
        resumed(proof.token, statement)
        resumed(issue(key, member()).token, statement <> "x")
        directory(%{"global_name" => "Secret Name", "email" => "secret@example.test"}, true)
      end)

    refute log =~ "Secret Name"
    refute log =~ "secret.user"
    refute log =~ statement
  end

  test "a statement is no proof", %{private: key} do
    proof = issue(key, member())
    task = Task.async(fn -> resume(statement(key, proof)) end)
    assert Task.await(task).status == 401
    refute_received {:"$gen_call", _, _}
  end

  test "a worker from before is sent no profile", %{private: key} do
    capable(false)
    proof = issue(key, member())
    {params, _} = resumed(proof.token, statement(key, proof))
    refute Map.has_key?(params, "profile")
  end

  # The signed bytes come from the sign-in service, which writes them with
  # JavaScript. Both must write quotes, slashes and emoji the same way.
  test "a statement as the sign-in service writes it" do
    config = %{
      public: Base.url_decode64!("6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw", padding: false),
      issuer: "https://id.intercord.test",
      origin: "https://intercord.test",
      community: "0194ad36-298f-7b7a-aee5-a860e50fef23"
    }

    proof = %{
      discord_id: "810000000000000001",
      member: "m_" <> String.duplicate("a", 43),
      jti: Base.url_encode64(:binary.copy(<<1>>, 32), padding: false)
    }

    statement =
      "ipr1.eyJpc3MiOiJodHRwczovL2lkLmludGVyY29yZC50ZXN0IiwiYXVkIjoiaHR0cHM6Ly9pbnRlcmNvcmQudGVzdCIsImN" <>
        "vbW11bml0eV9pZCI6IjAxOTRhZDM2LTI5OGYtN2I3YS1hZWU1LWE4NjBlNTBmZWYyMyIsImRpc2NvcmRfaWQiOiI4MTAwMDA" <>
        "wMDAwMDAwMDAwMDEiLCJzdWIiOiJtX2FhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWEiLCJqdGk" <>
        "iOiJBUUVCQVFFQkFRRUJBUUVCQVFFQkFRRUJBUUVCQVFFQkFRRUJBUUVCQVFFIiwidXNlcm5hbWUiOiJhbm4uc21pdGhfOSI" <>
        "sImdsb2JhbF9uYW1lIjoiQSBcImJcIiBcXGMvIDxkPibDqSDwn5Go4oCN8J-RqeKAjfCfkaciLCJhdmF0YXIiOm51bGx9.0c" <>
        "_Hz8qfaSO8UFKC_YQzJdcG8Z-kXz8Ss7XYI1mlnHMHtHjtkn4oJMGMW8G7wx32x_7rxj9hhrsudud19J03Bg"

    assert MemberProof.profile(config, statement, proof) ==
             {:ok,
              %{
                "global_name" => "A \"b\" \\c/ <d>&é \u{1F468}\u200D\u{1F469}\u200D\u{1F467}",
                "username" => "ann.smith_9"
              }}
  end

  # A directory with one member, who has these extra fields.
  defp directory(extra, asked) do
    session = random()
    owner = member()
    index = owner |> binary_part(2, 1) |> index()

    head = %{
      "owner" => owner,
      "can" =>
        Map.new(
          ~w(manageCommunity manageRoles manageChannels editChannels managePermissions moderate kick ban),
          &{&1, false}
        ),
      "roles" => [
        %{
          "id" => "everyone",
          "name" => "@everyone",
          "position" => 0,
          "color" => nil,
          "hoist" => false
        }
      ],
      "channels" => []
    }

    digests =
      Enum.map_join(0..65, fn n ->
        if n in [0, 1, index + 2], do: String.duplicate("b", 16), else: @nothing
      end)

    task = Task.async(fn -> get(auth(session), community() <> "/directory") end)

    command = %{"op" => "directory", "session" => sha(session)}
    command = if asked, do: Map.put(command, "profiles", true), else: command

    answer(command, %{
      version: 1,
      digests: digests,
      head: head,
      latest: %{},
      buckets: [
        %{index: index, members: [Map.merge(%{"id" => owner, "roleIds" => []}, extra)]}
      ]
    })

    Task.await(task)
  end

  defp index(letter) do
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    |> :binary.match(letter)
    |> elem(0)
  end

  test "the directory passes profiles on, and only fitting ones" do
    reply = directory(@profile, true) |> json_response(200)
    assert [%{"members" => [member]}] = reply["buckets"]
    assert Map.take(member, ~w(username global_name avatar)) == @profile

    for extra <- [
          %{"global_name" => "Ann\u2066"},
          %{"global_name" => nil},
          %{"username" => "a"},
          %{"avatar" => "https://example.test/a.png"},
          %{"email" => "ann@example.test"}
        ] do
      assert directory(extra, true).status == 503, inspect(extra)
    end
  end

  test "only a worker that says so keeps profiles", %{config: config} do
    alias Intercord.Gateway.{MemberStore, WorkerLine}

    state = %{
      port: :worker,
      current: %{from: :connect, timer: make_ref(), max_reply: 1024, names: [], began: 0},
      origin: config.origin,
      community: config.community,
      line: WorkerLine.new(),
      deadlines: false,
      told: nil
    }

    ping = %{ok: true, origin: config.origin, communityId: config.community, direct: true}

    for {reply, kept} <- [
          {Map.put(ping, :profiles, 1), true},
          {ping, false},
          {Map.put(ping, :profiles, true), false}
        ] do
      capable(not kept)

      {:noreply, _} =
        MemberStore.handle_info({:worker, {:data, Jason.encode!(reply)}}, state)

      assert MemberStore.profiles?() == kept
    end
  end

  test "a worker from before is not asked for profiles" do
    capable(false)
    assert directory(%{}, false).status == 200
    # Nor accepted from it.
    assert directory(@profile, false).status == 503
  end
end
