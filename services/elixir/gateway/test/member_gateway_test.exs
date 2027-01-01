defmodule Intercord.Gateway.MemberGatewayTest do
  use ExUnit.Case, async: false, parameterize: Intercord.Gateway.MemberCase.communities()
  use Intercord.Gateway.MemberCase

  alias Intercord.Gateway.{MemberConfig, MemberProof}

  @origin "https://intercord.test"
  @issuer "https://id.intercord.test"
  @messages "/v1/channels/general/messages"

  test "membership mode never falls back to public sample, guest writes or anonymous live" do
    for path <- [@messages, community() <> "/channels"] do
      conn = get(request(), path)
      assert json_response(conn, 401) == %{"error" => "Unauthorized"}
      assert get_resp_header(conn, "access-control-allow-origin") == []
      assert get_resp_header(conn, "cache-control") == ["no-store"]
    end

    assert get(request(), "/v1/channels/general/live").status == 404

    discord = get(request(), "/api/v10/channels/1/messages")
    assert json_response(discord, 401) == %{"message" => "401: Unauthorized", "code" => 0}
    assert get_resp_header(discord, "access-control-allow-origin") == []
    assert get_resp_header(discord, "cache-control") == ["no-store"]
    assert post(request(), @messages, "").status == 401

    payload = Jason.encode!(%{nonce: "anonymous-post", content: "Hello"})
    task = Task.async(fn -> post(request(), @messages, payload) end)
    conn = Task.await(task)
    assert json_response(conn, 401) == %{"error" => "Unauthorized"}
    assert get_resp_header(conn, "cache-control") == ["no-store"]
    refute_received {:"$gen_call", _, _}
  end

  test "the configured operator must match; a scope mismatch is not a healthy member service" do
    missing = request() |> delete_req_header("x-forwarded-proto")
    assert get(missing, community()).status == 404
    assert get(request(), "https://elsewhere.test" <> community()).status == 404

    id = id()

    assert %{"origin" => @origin, "communities" => %{"retro" => ^id}} =
             get(request(), "/.well-known/communities") |> json_response(200)

    health = Task.async(fn -> get(build_conn(), "/health") end)
    answer(%{"op" => "ping"}, %{origin: "https://other.test", communityId: id(), direct: true})
    assert Task.await(health).status == 503

    metadata = Task.async(fn -> get(request(), community()) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: false})

    answer(%{"op" => "settings"}, %{
      name: "Retro Games",
      branding: %{
        version: 1,
        description: "A community for classic games, hardware and high scores.",
        icon: nil
      }
    })

    assert Task.await(metadata) |> json_response(200) ==
             %{
               "id" => id(),
               "name" => "Retro Games",
               "branding" => %{
                 "version" => 1,
                 "description" => "A community for classic games, hardware and high scores."
               },
               "membership" => %{"version" => 1, "direct" => false},
               "signIn" => %{"version" => 1, "issuer" => "https://id.intercord.test"},
             "voiceChat" => %{"version" => 1, "transport" => "sfu", "encryption" => "dtls-srtp", "audioOnly" => true}
             }
  end

  test "signed login is one operation, explicit admission another; two identities keep authorship",
       %{private: key} do
    alice = "m_" <> random()
    bob = "m_" <> random()
    a = join(key, alice)
    b = join(key, bob)
    refute a == b

    first = send_message(alice, a, "hello from Alice", "msg-1")
    second = send_message(bob, b, "hello from Bob", "msg-2")
    history = %{members: [alice, bob], messages: [first, second]}

    for token <- [a, b] do
      command = %{"op" => "history", "channel" => "general", "session" => sha(token)}
      task = Task.async(fn -> get(auth(token), @messages) end)
      answer(command, history)
      assert Task.await(task) |> json_response(200) == [first, second]

      task = Task.async(fn -> get(auth(token), community() <> "/channels") end)

      answer(%{"op" => "channels", "session" => sha(token)}, %{
        revision: 0,
        channels: [
          %{
            id: "general",
            name: "general",
            type: "text",
            parentId: nil,
            position: 0,
            topic: nil,
            slowmode: 0
          }
        ]
      })

      answer(command, history)

      assert %{
               "catalogRevision" => 0,
               "channels" => [%{"id" => "general", "latestMessageId" => "msg-2"}],
               "members" => [%{"id" => ^alice}, %{"id" => ^bob}]
             } =
               Task.await(task) |> json_response(200)
    end

    for {path, op} <- [{"/membership/session", "revoke"}, {"/membership", "leave"}] do
      task = Task.async(fn -> delete(auth(a), community() <> path) end)
      answer(%{"op" => op, "session" => sha(a)}, %{})
      assert Task.await(task).status == 204
    end
  end

  test "a valid invite admits an eligible member when direct joining is disabled",
       %{private: key} do
    metadata_task = Task.async(fn -> get(request(), community()) end)
    answer(%{"op" => "ping"}, %{origin: @origin, communityId: id(), direct: false})

    answer(%{"op" => "settings"}, %{
      name: "Retro Games",
      branding: %{
        version: 1,
        description: "A community for classic games, hardware and high scores.",
        icon: nil
      }
    })

    assert %{"membership" => %{"direct" => false}} = json_response(Task.await(metadata_task), 200)

    member = "m_" <> random()
    invite = random()
    proof = issue(key, member)
    offer_task = Task.async(fn -> resume(proof.token) end)
    {offer_from, resume_command} = command()

    assert resume_command == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => proof.discord_id,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => resume_command["session"]
           }

    respond(offer_from, %{member: member, active: false, revision: 0})

    offered = json_response(Task.await(offer_task), 200)

    assert %{
             "state" => "inactive",
             "admission" => offer,
             "member_id" => ^member,
             "revision" => 0
           } = offered

    refute Map.has_key?(offered, "credential")

    body = Jason.encode!(%{admission: offer, revision: 0, invite: invite})
    join_task = Task.async(fn -> post(request(), community() <> "/membership/join", body) end)
    {join_from, join_command} = command()
    session = Map.fetch!(join_command, "session")

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "discord_id" => proof.discord_id,
             "invite" => sha(invite),
             "revision" => 0,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, "icp2", 0, proof.jti]),
             "session" => session
           }

    respond(join_from, active(member))
    grant(Task.await(join_task), member, session)
  end

  test "canonical Discord ID stays bound from resume through the signed offer into join",
       %{private: key} do
    member = "m_" <> random()
    canonical = "18446744073709551615"
    proof = issue(key, member, discord_id: canonical)
    task = Task.async(fn -> resume(proof.token) end)
    {from, command} = command()

    assert command == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => canonical,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => command["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})
    offer = json_response(Task.await(task), 200)["admission"]

    # The signed offer carries the same canonical ID. Changing it invalidates
    # the offer, and a client supplied ID cannot override the verified value.
    ["ica2", payload, signature] = String.split(offer, ".")
    assert length(String.split(offer, ".")) == 3

    [member_claim, old_id | rest] =
      payload |> Base.url_decode64!(padding: false) |> Jason.decode!()

    assert old_id == canonical
    assert length(rest) == 4
    tampered_payload = Jason.encode!([member_claim, "18446744073709551614" | rest]) |> encode()
    tampered = Enum.join(["ica2", tampered_payload, signature], ".")

    assert post(
             request(),
             community() <> "/membership/join",
             Jason.encode!(%{admission: tampered, revision: 0})
           ).status == 401

    # Re-labelling the canonical payload as a legacy offer fails closed.
    assert post(
             request(),
             community() <> "/membership/join",
             Jason.encode!(%{
               admission: Enum.join(["ica1", payload, signature], "."),
               revision: 0
             })
           ).status == 401

    assert post(
             request(),
             community() <> "/membership/join",
             Jason.encode!(%{admission: offer, revision: 0, discord_id: "1"})
           ).status == 422

    refute_received {:"$gen_call", _, _}

    task = Task.async(fn -> accept(offer, 0) end)
    {from, join_command} = command()
    session = join_command["session"]

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "discord_id" => canonical,
             "revision" => 0,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, "icp2", 0, proof.jti]),
             "session" => session
           }

    respond(from, active(member))
    grant(Task.await(task), member, session)
  end

  test "pre-#165 icp1 proofs keep unbound semantics and emit exact five-element ica1 offers", %{
    private: key,
    config: config
  } do
    member = "m_" <> random()
    proof = issue_legacy(key, member)
    task = Task.async(fn -> resume(proof.token) end)
    {from, resume_command} = command()

    assert resume_command == %{
             "op" => "resume",
             "member" => member,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, proof.jti]),
             "session" => resume_command["session"]
           }

    refute Map.has_key?(resume_command, "discord_id")
    respond(from, %{member: member, active: false, revision: 0})
    offered = Task.await(task) |> json_response(200)

    assert %{
             "state" => "inactive",
             "member_id" => ^member,
             "revision" => 0,
             "admission" => offer
           } = offered

    assert ["ica1", payload, mac] = String.split(offer, ".")

    assert [^member, jti, issued, expires, 0] =
             payload |> Base.url_decode64!(padding: false) |> Jason.decode!()

    assert jti == proof.jti
    assert issued == proof.issued
    assert expires == proof.expires
    assert byte_size(mac) == 43
    assert mac == encode(offer_mac(config, "ica1.", payload))
    refute mac == encode(offer_mac(config, "ica2.", payload))

    assert MemberProof.accept(config, offer, 0) ==
             {:ok,
              %{
                format: :icp1_unbound,
                member: member,
                jti: proof.jti,
                issued: proof.issued,
                expires: proof.expires
              }}

    # A five-element offer cannot be relabelled or cross-signed as ica2.
    assert MemberProof.accept(config, "ica2." <> payload <> "." <> mac, 0) == {:error, 401}

    assert MemberProof.accept(
             config,
             signed_offer(config, "ica2", "ica2.", [member, jti, issued, expires, 0]),
             0
           ) == {:error, 401}

    task = Task.async(fn -> accept(offer, 0) end)
    {from, join_command} = command()
    session = join_command["session"]

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, proof.jti]),
             "session" => session,
             "revision" => 0
           }

    refute Map.has_key?(join_command, "discord_id")
    respond(from, active(member))
    grant(Task.await(task), member, session)
  end

  test "PR-165-era icp1 proofs stay bound under the original domain and emit six-element ica1 offers",
       %{private: key, config: config} do
    member = "m_" <> random()
    canonical = "18446744073709551615"
    proof = issue_bound(key, member, discord_id: canonical)

    assert {:ok,
            %{
              format: :icp1_bound,
              member: ^member,
              discord_id: ^canonical,
              jti: jti,
              issued: issued,
              expires: expires,
              intent: "join"
            }} = MemberProof.verify(config, proof.token)

    # The nine-claim form is bound to the icp1. prefix and signature domain.
    ["icp1", payload, signature] = String.split(proof.token, ".")
    assert MemberProof.verify(config, "icp2." <> payload <> "." <> signature) == {:error, 401}

    ["icp2", canonical_payload, canonical_signature] =
      String.split(issue(key, member, discord_id: canonical).token, ".")

    assert MemberProof.verify(config, "icp1." <> canonical_payload <> "." <> canonical_signature) ==
             {:error, 401}

    task = Task.async(fn -> resume(proof.token) end)
    {from, resume_command} = command()

    assert resume_command == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => canonical,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, proof.jti]),
             "session" => resume_command["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})
    offered = Task.await(task) |> json_response(200)

    assert %{
             "state" => "inactive",
             "member_id" => ^member,
             "revision" => 0,
             "admission" => offer
           } = offered

    assert ["ica1", offer_payload, mac] = String.split(offer, ".")

    assert [^member, ^canonical, ^jti, ^issued, ^expires, 0] =
             offer_payload |> Base.url_decode64!(padding: false) |> Jason.decode!()

    assert byte_size(mac) == 43
    assert mac == encode(offer_mac(config, "ica1.", offer_payload))
    refute mac == encode(offer_mac(config, "ica2.", offer_payload))

    assert MemberProof.accept(config, offer, 0) ==
             {:ok,
              %{
                format: :icp1_bound,
                member: member,
                discord_id: canonical,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    # Prefixes and MAC domains are not interchangeable.
    assert MemberProof.accept(config, "ica2." <> offer_payload <> "." <> mac, 0) == {:error, 401}

    assert MemberProof.accept(
             config,
             "ica1." <>
               offer_payload <> "." <> encode(offer_mac(config, "ica2.", offer_payload)),
             0
           ) == {:error, 401}

    assert MemberProof.accept(
             config,
             signed_offer(config, "ica2", "ica1.", [member, canonical, jti, issued, expires, 0]),
             0
           ) == {:error, 401}

    task = Task.async(fn -> accept(offer, 0) end)
    {from, join_command} = command()
    session = join_command["session"]

    assert join_command == %{
             "op" => "join",
             "member" => member,
             "discord_id" => canonical,
             "expires" => proof.expires,
             "proof" => sha(["join", 0, proof.jti]),
             "session" => session,
             "revision" => 0
           }

    respond(from, active(member))
    grant(Task.await(task), member, session)
  end

  test "replaying a proof preserves the selected wire format and digest", %{private: key} do
    for proof <- [
          issue(key, "m_" <> random()),
          issue_bound(key, "m_" <> random()),
          issue_legacy(key, "m_" <> random())
        ] do
      member = proof.member

      expected =
        case proof.format do
          :icp2 -> sha(["resume", 0, "icp2", 0, proof.jti])
          format when format in [:icp1_bound, :icp1_unbound] -> sha(["resume", 0, proof.jti])
        end

      task = Task.async(fn -> resume(proof.token) end)
      {from, first} = command()
      assert first["member"] == member
      assert first["proof"] == expected

      if proof.format == :icp1_unbound do
        refute Map.has_key?(first, "discord_id")
      else
        assert first["discord_id"] == proof.discord_id
      end

      respond(from, %{ok: false, error: "denied"})
      assert Task.await(task).status == 403

      task = Task.async(fn -> resume(proof.token) end)
      {from, retry} = command()
      assert retry["proof"] == first["proof"]
      assert retry["member"] == member
      refute retry["session"] == first["session"]

      if proof.format == :icp1_unbound do
        refute Map.has_key?(retry, "discord_id")
      else
        assert retry["discord_id"] == first["discord_id"]
      end

      respond(from, %{ok: false, error: "denied"})
      assert Task.await(task).status == 403
    end
  end

  test "versioned offers retain exact layouts and separate MAC domains", %{config: config} do
    member = "m_" <> random()
    discord = "18446744073709551615"
    now = System.system_time(:millisecond)
    jti = random()
    issued = now - 20
    expires = now + 60_000

    unbound_proof = %{
      intent: "join",
      format: :icp1_unbound,
      member: member,
      jti: jti,
      issued: issued,
      expires: expires
    }

    bound_proof = %{
      intent: "join",
      format: :icp1_bound,
      member: member,
      discord_id: discord,
      jti: jti,
      issued: issued,
      expires: expires
    }

    canonical_proof = %{bound_proof | format: :icp2}

    unbound = MemberProof.offer(config, unbound_proof, 0)
    bound = MemberProof.offer(config, bound_proof, 0)
    canonical = MemberProof.offer(config, canonical_proof, 0)

    assert ["ica1", unbound_payload, unbound_mac] = String.split(unbound, ".")

    assert unbound_payload |> Base.url_decode64!(padding: false) |> Jason.decode!() ==
             [member, jti, issued, expires, 0]

    assert ["ica1", bound_payload, bound_mac] = String.split(bound, ".")

    assert bound_payload |> Base.url_decode64!(padding: false) |> Jason.decode!() ==
             [member, discord, jti, issued, expires, 0]

    assert ["ica2", canonical_payload, canonical_mac] = String.split(canonical, ".")

    assert canonical_payload |> Base.url_decode64!(padding: false) |> Jason.decode!() ==
             [member, discord, jti, issued, expires, 0]

    assert bound_payload == canonical_payload
    assert unbound_mac == encode(offer_mac(config, "ica1.", unbound_payload))
    assert bound_mac == encode(offer_mac(config, "ica1.", bound_payload))
    assert canonical_mac == encode(offer_mac(config, "ica2.", canonical_payload))
    refute bound_mac == canonical_mac

    assert byte_size(unbound_mac) == 43 and byte_size(bound_mac) == 43 and
             byte_size(canonical_mac) == 43

    assert MemberProof.accept(config, unbound, 0) ==
             {:ok,
              %{
                format: :icp1_unbound,
                member: member,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    assert MemberProof.accept(config, bound, 0) ==
             {:ok,
              %{
                format: :icp1_bound,
                member: member,
                discord_id: discord,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    assert MemberProof.accept(config, canonical, 0) ==
             {:ok,
              %{
                format: :icp2,
                member: member,
                discord_id: discord,
                jti: jti,
                issued: issued,
                expires: expires
              }}

    assert MemberProof.accept(config, unbound, 1) == {:error, 401}
    assert MemberProof.accept(config, bound, 1) == {:error, 401}
    assert MemberProof.accept(config, canonical, 1) == {:error, 401}

    noncanonical_payload = noncanonical(canonical_payload)

    noncanonical_payload_offer =
      "ica2." <>
        noncanonical_payload <>
        "." <> encode(offer_mac(config, "ica2.", noncanonical_payload))

    bad_offers = [
      # Exact array length and ordering per wire state.
      signed_offer(config, "ica1", "ica1.", [member, jti, issued, expires]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, issued, expires]),
      signed_offer(config, "ica1", "ica1.", [member, jti, issued, expires, 0, 1]),
      signed_offer(config, "ica1", "ica1.", [discord, member, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, issued, expires, 0, 1]),
      signed_offer(config, "ica2", "ica2.", [member, jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, issued, expires, 0, 1]),
      signed_offer(config, "ica2", "ica2.", [jti, member, discord, issued, expires, 0]),
      # MAC domains and wire prefixes are not interchangeable.
      signed_offer(config, "ica2", "ica1.", [member, discord, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica2.", [member, discord, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica2.", [member, jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica1.", [member, jti, issued, expires, 0]),
      signed_offer(config, "ica3", "ica3.", [member, discord, jti, issued, expires, 0]),
      "ica1." <> canonical_payload <> "." <> canonical_mac,
      "ica2." <> bound_payload <> "." <> bound_mac,
      "ica2." <> unbound_payload <> "." <> unbound_mac,
      "ica1." <> bound_payload <> "." <> encode(offer_mac(config, "ica2.", bound_payload)),
      # Value, lifetime and canonical-encoding checks.
      signed_offer(config, "ica1", "ica1.", [member, "0", jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, "01", jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, 1, jti, issued, expires, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, issued, issued + 120_001, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, now - 60_000, now - 1000, 0]),
      signed_offer(config, "ica1", "ica1.", [member, discord, jti, now + 20_000, now + 60_000, 0]),
      signed_offer(config, "ica2", "ica2.", [member, "0", jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, "01", jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, 1, jti, issued, expires, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, issued, issued + 120_001, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, now - 60_000, now - 1000, 0]),
      signed_offer(config, "ica2", "ica2.", [member, discord, jti, now + 20_000, now + 60_000, 0]),
      unbound <> "=",
      "ica1." <> unbound_payload <> "=." <> unbound_mac,
      "ica1." <> unbound_payload <> "." <> unbound_mac <> "=",
      bound <> "=",
      "ica1." <> bound_payload <> "=." <> bound_mac,
      "ica1." <> bound_payload <> "." <> bound_mac <> "=",
      canonical <> "=",
      "ica2." <> canonical_payload <> "=." <> canonical_mac,
      "ica2." <> canonical_payload <> "." <> canonical_mac <> "=",
      "ica2." <> canonical_payload <> "." <> noncanonical(canonical_mac),
      noncanonical_payload_offer,
      signed_offer_body(
        config,
        "ica1",
        "ica1.",
        " " <> Jason.encode!([member, jti, issued, expires, 0])
      ),
      signed_offer_body(
        config,
        "ica2",
        "ica2.",
        " " <> Jason.encode!([member, discord, jti, issued, expires, 0])
      ),
      "ica2." <> canonical_payload <> "." <> canonical_mac <> ".extra"
    ]

    for offer <- bad_offers do
      assert MemberProof.accept(config, offer, 0) == {:error, 401}
    end

    for invalid <- [
          %{canonical_proof | intent: "resume"},
          %{bound_proof | intent: "resume"},
          %{canonical_proof | discord_id: "01"},
          %{bound_proof | discord_id: "01"},
          Map.delete(canonical_proof, :discord_id),
          Map.delete(bound_proof, :discord_id),
          Map.delete(canonical_proof, :format),
          Map.delete(bound_proof, :format),
          Map.delete(unbound_proof, :format),
          %{bound_proof | format: :icp1_unbound},
          %{unbound_proof | format: :icp1_bound},
          %{unbound_proof | format: :icp2}
        ] do
      assert_raise ArgumentError, fn -> MemberProof.offer(config, invalid, 0) end
    end
  end

  test "canonical Discord ID validator accepts positive uint64 decimal strings only", %{
    config: config
  } do
    assert MemberProof.snowflake?("1")
    assert MemberProof.snowflake?("18446744073709551615")

    now = System.system_time(:millisecond)

    for bad <- [
          nil,
          true,
          1,
          [],
          %{},
          "",
          "0",
          "0810000000000000001",
          "-1",
          "+1",
          " 1",
          "1 ",
          "1a",
          "100000000000000000000",
          "18446744073709551616"
        ] do
      refute MemberProof.snowflake?(bad), "accepted invalid canonical Discord ID #{inspect(bad)}"

      for format <- [:icp1_bound, :icp2] do
        assert_raise ArgumentError, fn ->
          MemberProof.offer(
            config,
            %{
              intent: "join",
              format: format,
              member: "m_" <> random(),
              discord_id: bad,
              jti: random(),
              issued: now - 20,
              expires: now + 60_000
            },
            0
          )
        end
      end

      for {prefix, domain} <- [{"ica1", "ica1."}, {"ica2", "ica2."}] do
        offer =
          signed_offer(
            config,
            prefix,
            domain,
            ["m_" <> random(), bad, random(), now - 20, now + 60_000, 0]
          )

        assert MemberProof.accept(config, offer, 0) == {:error, 401},
               "accepted signed #{prefix} offer with invalid Discord ID #{inspect(bad)}"
      end
    end
  end

  test "revoking one session leaves the other member able to send and read", %{private: key} do
    alice = "m_" <> random()
    bob = "m_" <> random()
    a = join(key, alice)
    b = join(key, bob)
    alice_session = sha(a)
    bob_session = sha(b)
    first = send_message(alice, a, "hello from Alice", "msg-1")
    denied = %{ok: false, error: "unauthorized"}

    task = Task.async(fn -> delete(auth(a), community() <> "/membership/session") end)
    answer(%{"op" => "revoke", "session" => alice_session}, %{})
    assert Task.await(task).status == 204

    task = Task.async(fn -> get(auth(a), @messages) end)
    answer(%{"op" => "history", "channel" => "general", "session" => alice_session}, denied)
    assert Task.await(task) |> json_response(401) == %{"error" => "Unauthorized"}

    retry = Jason.encode!(%{nonce: "same", content: first["content"]})
    task = Task.async(fn -> post(auth(a), @messages, retry) end)
    answer(%{"op" => "auth", "session" => alice_session}, denied)
    assert Task.await(task) |> json_response(401) == %{"error" => "Unauthorized"}
    refute_received {:"$gen_call", _, _}

    second = send_message(bob, b, "still here from Bob", "msg-2")
    task = Task.async(fn -> get(auth(b), @messages) end)

    answer(%{"op" => "history", "channel" => "general", "session" => bob_session}, %{
      members: [alice, bob],
      messages: [first, second]
    })

    assert Task.await(task) |> json_response(200) == [first, second]
  end

  test "nonmember cannot enroll via resume, or turn an invalid session into a post", %{
    private: key
  } do
    member = "m_" <> random()
    proof = issue(key, member, intent: "resume")
    task = Task.async(fn -> resume(proof.token) end)
    {from, params} = command()

    assert params == %{
             "op" => "resume",
             "member" => member,
             "discord_id" => proof.discord_id,
             "expires" => proof.expires,
             "proof" => sha(["resume", 0, "icp2", 0, proof.jti]),
             "session" => params["session"]
           }

    respond(from, %{member: member, active: false, revision: 0})
    assert Task.await(task) |> json_response(403) == %{"error" => "Forbidden"}

    invalid = random()
    task = Task.async(fn -> post(auth(invalid), @messages, "not even JSON") end)
    answer(%{"op" => "auth", "session" => sha(invalid)}, %{ok: false, error: "unauthorized"})
    assert Task.await(task).status == 401

    for payload <- [
          Jason.encode!(%{content: "a", nonce: "same", authorId: member}),
          ~s({"content":"a","nonce":"a","nonce":"b"}),
          Jason.encode!(%{content: "a", nonce: "bad value"}),
          Jason.encode!(%{content: String.duplicate("a", 2001), nonce: "same"})
        ] do
      task = Task.async(fn -> post(auth(invalid), @messages, payload) end)
      answer(%{"op" => "auth", "session" => sha(invalid)}, active(member))
      assert Task.await(task).status in [400, 422]
    end

    refute_received {:"$gen_call", _, _}
  end

  test "only the pinned, intended, short-lived, host-local claims may reach storage", %{
    private: key,
    config: config
  } do
    {_, other} = :crypto.generate_key(:eddsa, :ed25519)
    member = "m_" <> random()
    now = System.system_time(:millisecond)
    canonical = proof_claims(member)
    legacy = legacy_claims(member)
    canonical_json = canonical |> Jason.OrderedObject.new() |> Jason.encode!()
    pinned = issue(key, member)
    [prefix, payload, signature] = String.split(pinned.token, ".")

    # Both icp1 layouts and canonical icp2 are valid when their exact claims,
    # prefix and signature domain agree.
    assert {:ok, %{format: :icp1_bound, discord_id: id}} =
             MemberProof.verify(config, sign(key, canonical, "icp1").token)

    assert id == canonical[:discord_id]

    assert {:ok, %{format: :icp1_unbound}} =
             MemberProof.verify(config, issue_legacy(key, member).token)

    assert {:ok, %{format: :icp2, discord_id: ^id}} =
             MemberProof.verify(config, pinned.token)

    for proof <- [
          issue(other, member).token,
          issue(key, member, iss: "https://other.test").token,
          issue(key, member, aud: "https://other.test").token,
          issue(key, member, community_id: "other").token,
          issue(key, member, discord_id: "0").token,
          issue(key, member, discord_id: "0810000000000000001").token,
          issue(key, member, discord_id: "-810000000000000001").token,
          issue(key, member, discord_id: "+810000000000000001").token,
          issue(key, member, discord_id: " 810000000000000001").token,
          issue(key, member, discord_id: "810000000000000001 ").token,
          issue(key, member, discord_id: "81000000000000000a").token,
          issue(key, member, discord_id: "100000000000000000000").token,
          issue(key, member, discord_id: "18446744073709551616").token,
          issue(key, member, discord_id: 810_000_000_000_000_001).token,
          issue(key, member, discord_id: nil).token,
          issue(key, member, discord_id: true).token,
          issue(key, member, discord_id: []).token,
          issue_bound(key, member, discord_id: "0").token,
          issue_bound(key, member, discord_id: "18446744073709551616").token,
          issue_bound(key, member, discord_id: nil).token,
          issue_bound(key, member, discord_id: 810_000_000_000_000_001).token,
          # The three wire states cannot borrow each other's prefix, layout or
          # ordering. The nine-claim icp1-bound form is valid only under icp1.
          sign(key, legacy, "icp2").token,
          sign(key, move(canonical, :discord_id, 4), "icp2").token,
          sign(key, move(canonical, :discord_id, 4), "icp1").token,
          sign(key, move(legacy, :sub, 2), "icp1").token,
          sign(key, proof_claims(member, omit: :discord_id), "icp2").token,
          sign(key, legacy_claims(member, omit: :jti), "icp1").token,
          sign(key, proof_claims(member, extra: "discard"), "icp2").token,
          sign(key, proof_claims(member, extra: "discard"), "icp1").token,
          sign(key, legacy_claims(member, extra: "discard"), "icp1").token,
          # Signature domains and wire prefixes are distinct.
          sign_domain(key, "icp2", "icp1", canonical),
          sign_domain(key, "icp1", "icp2", canonical),
          sign_domain(key, "icp1", "icp2", legacy),
          sign_domain(key, "icp3", "icp3", canonical),
          sign_domain(key, "icp0", "icp0", canonical),
          sign_domain(key, "ICP2", "ICP2", canonical),
          # Canonical JSON and exact base64url envelopes only.
          sign_raw(key, "icp2", encode(String.replace(canonical_json, ",", ", "))),
          sign_raw(
            key,
            "icp2",
            encode(
              String.replace(
                canonical_json,
                ~s("intent":"join"),
                ~s("intent":"resume","intent":"join")
              )
            )
          ),
          sign_raw(key, "icp2", encode(<<0xC3, 0x28>>)),
          sign_raw(key, "icp2", encode(~s({"not":"a proof"}))),
          sign_raw(key, "icp2", noncanonical(payload)),
          prefix <> "." <> payload <> "=." <> signature,
          prefix <> "." <> payload <> "." <> signature <> "=",
          prefix <> "." <> payload <> "." <> noncanonical(signature),
          prefix <> "." <> payload <> "." <> signature <> ".extra",
          prefix <> "." <> payload,
          # Per-target, lifetime and purpose constraints.
          issue(key, "guest").token,
          issue(key, member, exp: now - 10).token,
          issue(key, member, iat: now + 20_000).token,
          issue(key, member, exp: now + 200_000).token,
          issue(key, member, intent: "other").token
        ] do
      assert resume(proof) |> json_response(401) == %{"error" => "Unauthorized"}
    end

    assert resume(pinned.token <> "=").status == 401

    assert post(request(), community() <> "/membership/resume", ~s({"proof":1,"proof":2})).status ==
             400

    assert post(request(), community() <> "/membership/resume", String.duplicate("x", 262_145)).status ==
             413

    assert post(
             request(),
             community() <> "/membership/join",
             Jason.encode!(%{admission: pinned.token, revision: 0})
           ).status == 401

    refute_received {:"$gen_call", _, _}
  end

  test "a host whose clock is a little behind the sign-in service still accepts a new proof", %{
    private: key,
    config: config
  } do
    now = System.system_time(:millisecond)

    for proof <- [
          issue(key, "m_" <> random(), iat: now + 4_000),
          issue_bound(key, "m_" <> random(), iat: now + 4_000),
          issue_legacy(key, "m_" <> random(), iat: now + 4_000)
        ] do
      assert {:ok, verified} = MemberProof.verify(config, proof.token)
      # The offer made from it keeps the same times.
      assert {:ok, _} = MemberProof.accept(config, MemberProof.offer(config, verified, 0), 0)
    end

    late = issue(key, "m_" <> random(), iat: now + 60_000)
    assert MemberProof.verify(config, late.token) == {:error, 401}
  end

  test "invalidated and fresh grants cannot be confused or redirected", %{private: key} do
    member = "m_" <> random()
    proof = issue(key, member, intent: "resume")
    task = Task.async(fn -> resume(proof.token) end)
    {from, params} = command()
    assert params["member"] == member
    assert params["discord_id"] == proof.discord_id
    respond(from, active(member))
    token = grant(Task.await(task), member, params["session"])

    task = Task.async(fn -> resume(proof.token) end)
    {from, retry} = command()
    assert retry["proof"] == params["proof"]
    assert retry["discord_id"] == params["discord_id"]
    refute retry["session"] == params["session"]
    respond(from, %{ok: false, error: "denied"})
    assert Task.await(task).status == 403

    history = Task.async(fn -> get(auth(token), @messages) end)

    answer(%{"op" => "history", "channel" => "general", "session" => sha(token)}, %{
      ok: false,
      error: "denied"
    })

    assert Task.await(history).status == 403

    fresh = issue(key, member, intent: "resume")
    task = Task.async(fn -> resume(fresh.token) end)
    {from, _} = command()
    respond(from, active("m_" <> random()))
    assert Task.await(task).status == 503
  end

  @tag :tmp_dir
  test "partial, mixed guest or invalid profiles never fall back to the demo", %{tmp_dir: dir} do
    key = Path.join(dir, "key")
    public = Path.join(dir, "public")
    secret = :crypto.strong_rand_bytes(32)
    File.write!(key, secret)
    File.chmod!(key, 0o400)
    File.write!(public, :crypto.strong_rand_bytes(32))

    env = %{
      "INTERCORD_MEMBERSHIP" => "1",
      "INTERCORD_ORIGIN" => @origin,
      "INTERCORD_ID_ISSUER" => @issuer,
      "INTERCORD_COMMUNITY_ID" => id(),
      "INTERCORD_ID_PUBLIC_KEY_FILE" => public,
      "INTERCORD_MEMBER_KEY_FILE" => key,
      "INTERCORD_MEMBER_STORE" => __ENV__.file,
      "INTERCORD_MONGO_URI_FILE" => Path.join(dir, "private-uri")
    }

    assert MemberConfig.load!(fn _ -> nil end) == nil
    profile = MemberConfig.load!(&Map.get(env, &1))
    assert profile.key == secret
    assert profile.slug == "retro"
    assert profile.old_slugs == []
    refute inspect(profile) =~ inspect(secret)
    assert profile.media_socket == nil
    media = Map.put(env, "INTERCORD_MEDIA_SOCKET", "/run/intercord-media.sock")
    assert MemberConfig.load!(&Map.get(media, &1)).media_socket == "/run/intercord-media.sock"
    assert profile.unfurl_socket == nil
    unfurl = Map.put(env, "INTERCORD_UNFURL_SOCKET", "/run/intercord-unfurl.sock")
    assert MemberConfig.load!(&Map.get(unfurl, &1)).unfurl_socket == "/run/intercord-unfurl.sock"
    assert_raise RuntimeError, fn -> MemberConfig.load!(&Map.get(%{"INTERCORD_UNFURL_SOCKET" => "/run/x"}, &1)) end
    assert profile.sfu_socket == nil
    sfu = Map.put(env, "INTERCORD_SFU_SOCKET", "/run/intercord-sfu/control.sock")
    assert MemberConfig.load!(&Map.get(sfu, &1)).sfu_socket == "/run/intercord-sfu/control.sock"
    # Voice needs both services. Half of them, or a mistake, leaves it off.
    turn_file = Path.join(dir, "turn-secret")
    File.write!(turn_file, String.duplicate("a", 64))
    File.chmod!(turn_file, 0o400)
    turn = %{"INTERCORD_TURN_URLS" => "turn:turn.example.org:3478?transport=udp", "INTERCORD_TURN_SECRET_FILE" => turn_file}
    both = Map.merge(sfu, turn)
    half = [env, sfu, Map.merge(env, turn), Map.delete(both, "INTERCORD_TURN_URLS"), %{both | "INTERCORD_TURN_URLS" => "turn:wrong"}]

    for {settings, on?} <- [{both, true} | Enum.map(half, &{&1, false})] do
      profile = MemberConfig.load!(&Map.get(settings, &1))
      assert profile.voice_enabled == on?
      refute inspect(profile) =~ String.duplicate("a", 64)
      {children, log} = ExUnit.CaptureLog.with_log(fn -> Intercord.Gateway.Application.voice(profile) end)
      calls = for {module, _} <- children, do: module
      sfu? = is_map_key(settings, "INTERCORD_SFU_SOCKET")
      expected = if(sfu?, do: [Intercord.Gateway.VoiceSfu], else: []) ++ if(on?, do: [Intercord.Gateway.VoiceCalls], else: [])
      assert calls == expected
      assert log =~ "Voice is off" == (not on? and settings != env)
      refute log =~ "wrong"
    end

    # An incomplete deployment must not start the public demo.
    assert_raise RuntimeError, fn ->
      MemberConfig.load!(&Map.get(%{"INTERCORD_SFU_SOCKET" => "/run/sfu.sock"}, &1))
    end
    configured = Map.put(env, "INTERCORD_COMMUNITY_SLUG", "arcade")
    assert MemberConfig.load!(&Map.get(configured, &1)).slug == "arcade"
    renamed = configured |> Map.put("INTERCORD_COMMUNITY_OLD_SLUGS", "retro,previous")
    assert MemberConfig.load!(&Map.get(renamed, &1)).old_slugs == ["retro", "previous"]

    assert_raise RuntimeError, ~r/INTERCORD_COMMUNITY_SLUG/, fn ->
      invalid = Map.put(env, "INTERCORD_COMMUNITY_SLUG", "Arcade")
      MemberConfig.load!(&Map.get(invalid, &1))
    end

    File.chmod!(key, 0o644)
    assert_raise RuntimeError, fn -> MemberConfig.load!(&Map.get(env, &1)) end
    File.chmod!(key, 0o400)

    for changes <- [
          %{"INTERCORD_MEMBERSHIP" => nil},
          %{"INTERCORD_MEMBERSHIP" => "true"},
          %{"INTERCORD_LAB_TOKEN" => random()},
          %{"INTERCORD_ID_ISSUER" => @origin},
          %{"INTERCORD_MEMBER_STORE" => "untrusted"},
          %{"INTERCORD_ID_PUBLIC_KEY_FILE" => key},
          %{"INTERCORD_MEDIA_SOCKET" => ""},
          %{"INTERCORD_MEDIA_SOCKET" => "intercord-media.sock"},
          %{"INTERCORD_MEDIA_SOCKET" => "/" <> String.duplicate("a", 107)},
          %{"INTERCORD_UNFURL_SOCKET" => ""},
          %{"INTERCORD_UNFURL_SOCKET" => "intercord-unfurl.sock"},
          %{"INTERCORD_UNFURL_SOCKET" => "/" <> String.duplicate("a", 107)},
          %{"INTERCORD_SFU_SOCKET" => ""},
          %{"INTERCORD_SFU_SOCKET" => "control.sock"},
          %{"INTERCORD_SFU_SOCKET" => "/" <> String.duplicate("a", 107)},
          %{"INTERCORD_COMMUNITY_ID" => nil},
          %{"INTERCORD_COMMUNITY_ID" => "different"},
          %{"INTERCORD_COMMUNITY_ID" => String.upcase(id())},
          %{"INTERCORD_COMMUNITY_SLUG" => ""},
          %{"INTERCORD_COMMUNITY_SLUG" => "Arcade"},
          %{"INTERCORD_COMMUNITY_SLUG" => String.duplicate("a", 65)},
          %{"INTERCORD_COMMUNITY_SLUG" => "arcade/club"},
          %{"INTERCORD_COMMUNITY_OLD_SLUGS" => "retro"},
          %{"INTERCORD_COMMUNITY_OLD_SLUGS" => "previous,previous"},
          %{"INTERCORD_COMMUNITY_OLD_SLUGS" => "a,b,c,d,e,f"},
          %{"INTERCORD_COMMUNITY_OLD_SLUGS" => "Retro"}
        ] do
      config = Map.merge(env, changes)
      assert_raise RuntimeError, fn -> MemberConfig.load!(&Map.get(config, &1)) end
    end
  end

  defp issue_bound(key, member, overrides \\ []) do
    sign(key, proof_claims(member, overrides), "icp1")
  end

  defp issue_legacy(key, member, overrides \\ []) do
    sign(key, legacy_claims(member, overrides), "icp1")
  end

  defp legacy_claims(member, overrides \\ []) do
    now = System.system_time(:millisecond)

    claims = [
      iss: @issuer,
      aud: @origin,
      community_id: id(),
      sub: member,
      jti: random(),
      iat: now - 20,
      exp: now + 60_000,
      intent: "join"
    ]

    apply_overrides(claims, overrides)
  end

  defp move(claims, key, index) do
    {entry, rest} = List.keytake(claims, key, 0)
    List.insert_at(rest, index, entry)
  end

  defp sign_domain(key, wire_prefix, signed_prefix, claims) do
    payload = claims |> Jason.OrderedObject.new() |> Jason.encode!() |> encode()
    signature = :crypto.sign(:eddsa, :none, signed_prefix <> "." <> payload, [key, :ed25519])
    wire_prefix <> "." <> payload <> "." <> encode(signature)
  end

  defp sign_raw(key, prefix, payload, signed_prefix \\ nil) do
    signed_prefix = signed_prefix || prefix
    signature = :crypto.sign(:eddsa, :none, signed_prefix <> "." <> payload, [key, :ed25519])
    prefix <> "." <> payload <> "." <> encode(signature)
  end

  defp noncanonical(value) do
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    <<prefix::binary-size(byte_size(value) - 1), last>> = value
    {index, 1} = :binary.match(alphabet, <<last>>)
    prefix <> <<:binary.at(alphabet, Bitwise.bxor(index, 1))>>
  end

  defp offer_mac(config, domain, payload) do
    :crypto.mac(:hmac, :sha256, config.key, [
      domain,
      config.public,
      config.issuer,
      0,
      config.origin,
      0,
      config.community,
      0,
      payload
    ])
  end

  defp signed_offer(config, prefix, domain, fields) do
    signed_offer_body(config, prefix, domain, Jason.encode!(fields))
  end

  defp signed_offer_body(config, prefix, domain, body) do
    payload = encode(body)
    prefix <> "." <> payload <> "." <> encode(offer_mac(config, domain, payload))
  end
end
