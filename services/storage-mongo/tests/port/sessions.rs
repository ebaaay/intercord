//! Sign-in, sessions and restarts.
use super::*;

fn legacy_proof(member: &str, seed: &str, revision: Option<i64>) -> Value {
    let mut body = json!({"op":"resume","member":member,
        "proof":hash(&format!("proof.{seed}")),
        "expires":DateTime::now().timestamp_millis()+115_000,"session":hash(seed)});
    if let Some(generation) = revision {
        body["op"] = json!("join");
        body["revision"] = json!(generation);
    }
    body
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn canonical_discord_identity_binding() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds the owner and members by hand");
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let c = format!("m_{}", "c".repeat(43));
    let d = format!("m_{}", "d".repeat(43));
    let f = format!("m_{}", "f".repeat(43));
    let a_id = canonical(&a);
    let b_id = canonical(&b);
    let db = fixture.database();
    let members = db.collection::<Document>("members");
    let audit = db.collection::<Document>("audit");
    // The first admitted member becomes the scoped owner, and an owner cannot
    // leave until ownership is transferred. Seed an operator-backfilled owner
    // so departure below exercises an ordinary member.
    let owner = format!("m_{}", "e".repeat(43));
    db.collection::<Document>("ownership")
        .insert_one(doc! {
            "_id": key(), "member": owner, "generation": 1_i64, "revision": 0_i64
        })
        .run()
        .checked();
    let mut port = Port::start(&fixture);

    // Malformed or explicitly null canonical IDs are rejected by the wire
    // before any dispatch. Only an absent field selects the legacy command.
    let mut malformed = proof(&a, "malformed", None);
    malformed["discord_id"] = json!("01");
    port.reject(malformed, "invalid");
    let mut explicit_null = proof(&a, "null", None);
    explicit_null["discord_id"] = Value::Null;
    port.reject(explicit_null, "invalid");
    assert_eq!(members.count_documents(doc! {}).run().checked(), 0);

    // Legacy commands retain their original semantics: resume never inserts
    // a row, admission never invents a canonical ID and grants never require
    // a persisted canonical mapping.
    assert_eq!(
        port.send(legacy_proof(&f, "f-legacy-resume", None)),
        json!({"ok":true,"active":false,"member":f,"revision":0})
    );
    assert_eq!(members.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(
        port.send(legacy_proof(&f, "f-legacy-join", Some(0)))["revision"],
        1
    );
    let legacy_row = members
        .find_one(doc! {"_id": member_key(&f)})
        .run()
        .checked()
        .unwrap();
    assert!(legacy_row.get("discord_id").is_none());
    assert_eq!(legacy_row.get_bool("active"), Ok(true));
    assert_eq!(legacy_row.get_i64("generation"), Ok(1));
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("f-legacy-join")}))["ok"],
        true
    );
    let mut legacy_post = post("f-legacy-join", "legacy post");
    legacy_post["nonce"] = json!("legacy-nonce");
    assert_eq!(port.send(legacy_post)["ok"], true);

    // A later canonical resume atomically binds the legacy row while keeping
    // its active generation.
    let bound_resume = port.send(proof(&f, "f-bound-resume", None));
    assert_eq!(bound_resume["ok"], true);
    assert_eq!(bound_resume["active"], true);
    assert_eq!(bound_resume["member"], f);
    assert_eq!(bound_resume["revision"], 1);
    assert!(bound_resume["expires"].is_i64());
    let upgraded_legacy = members
        .find_one(doc! {"_id": member_key(&f)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(
        upgraded_legacy.get_str("discord_id"),
        Ok(canonical(&f).as_str())
    );
    assert_eq!(upgraded_legacy.get_i64("generation"), Ok(1));

    // Confirmed absence resumes without inserting a row.
    assert_eq!(
        port.send(proof(&a, "a-first", None)),
        json!({"ok":true,"active":false,"member":a,"revision":0})
    );
    assert_eq!(
        members
            .count_documents(doc! {"_id": member_key(&a)})
            .run()
            .checked(),
        0
    );

    // First admission binds the canonical ID to the host-local member key.
    assert_eq!(port.send(proof(&a, "a-join", Some(0)))["revision"], 1);
    let row = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(row.get_str("discord_id"), Ok(a_id.as_str()));
    assert_eq!(row.get_bool("active"), Ok(true));
    assert_eq!(row.get_i64("generation"), Ok(1));
    assert_eq!(
        audit
            .count_documents(doc! {"_id.member": member_key(&a)})
            .run()
            .checked(),
        1
    );

    // Exact retry verifies the same binding and writes no second audit row.
    assert_eq!(port.send(proof(&a, "a-retry", Some(0)))["revision"], 1);
    assert_eq!(
        audit
            .count_documents(doc! {"_id.member": member_key(&a)})
            .run()
            .checked(),
        1
    );

    // A different canonical ID for the same member is a conflict.
    port.reject(
        proof_with_discord(&a, "a-conflict", None, &b_id),
        "conflict",
    );
    port.reject(
        proof_with_discord(&a, "a-conflict-join", Some(0), &b_id),
        "conflict",
    );

    // A second scoped member cannot claim the first member's Discord ID.
    port.reject(
        proof_with_discord(&b, "b-duplicate", Some(0), &a_id),
        "conflict",
    );
    assert_eq!(
        members
            .count_documents(doc! {"_id": member_key(&b)})
            .run()
            .checked(),
        0
    );
    assert!(members
        .insert_one(doc! {
            "_id": member_key(&b), "active": false, "generation": 0_i64,
            "discord_id": &a_id
        })
        .run()
        .is_err());

    // Departure retains the one-to-one mapping, blocking another member from
    // claiming it while allowing the same verified identity to rejoin.
    let departed_reply = port.send(json!({"op":"leave","session":hash("a-join")}));
    assert_eq!(departed_reply["ok"], true, "leave reply: {departed_reply}");
    let departed = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(departed.get_bool("active"), Ok(false));
    assert_eq!(departed.get_i64("generation"), Ok(2));
    assert_eq!(departed.get_str("discord_id"), Ok(a_id.as_str()));
    port.reject(
        proof_with_discord(&b, "b-after-leave", Some(0), &a_id),
        "conflict",
    );
    assert_eq!(
        port.send(proof(&a, "a-after-leave", None)),
        json!({"ok":true,"active":false,"member":a,"revision":2})
    );
    assert_eq!(port.send(proof(&a, "a-rejoin", Some(2)))["revision"], 3);

    // A grant is not authority by itself: removing the persisted mapping
    // invalidates the next authorized operation.
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("a-rejoin")}))["ok"],
        true
    );
    members
        .update_one(
            doc! {"_id": member_key(&a)},
            doc! {"$unset": {"discord_id": ""}},
        )
        .run()
        .checked();
    port.reject(
        json!({"op":"auth","session":hash("a-rejoin")}),
        "unauthorized",
    );
    assert_eq!(port.send(proof(&a, "a-restore", None))["active"], true);
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&a)})
            .run()
            .checked()
            .unwrap()
            .get_str("discord_id"),
        Ok(a_id.as_str())
    );

    // A legacy command targeting an already-bound row keeps the mapping: a
    // legacy resume still returns the active revision and an exact legacy
    // join retry is idempotent without clearing discord_id.
    let legacy_resume = port.send(legacy_proof(&a, "a-legacy-resume", None));
    assert_eq!(legacy_resume["ok"], true);
    assert_eq!(legacy_resume["active"], true);
    assert_eq!(legacy_resume["member"], a);
    assert_eq!(legacy_resume["revision"], 3);
    assert!(legacy_resume["expires"].is_i64());
    assert_eq!(
        port.send(legacy_proof(&a, "a-legacy-retry", Some(2)))["revision"],
        3
    );
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&a)})
            .run()
            .checked()
            .unwrap()
            .get_str("discord_id"),
        Ok(a_id.as_str())
    );

    // A legacy rejoin of an already-bound inactive row also preserves the
    // mapping through the commit path rather than clearing or inventing one.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("a-restore")}))["ok"],
        true
    );
    let bound_departed = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(bound_departed.get_bool("active"), Ok(false));
    assert_eq!(bound_departed.get_i64("generation"), Ok(4));
    assert_eq!(bound_departed.get_str("discord_id"), Ok(a_id.as_str()));
    assert_eq!(
        port.send(legacy_proof(&a, "a-legacy-rejoin", Some(4)))["revision"],
        5
    );
    let legacy_rejoined = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(legacy_rejoined.get_bool("active"), Ok(true));
    assert_eq!(legacy_rejoined.get_str("discord_id"), Ok(a_id.as_str()));

    // Legacy inactive rows are upgraded atomically on resume, then retain the
    // mapping through the first bound admission.
    members
        .insert_one(doc! {
            "_id": member_key(&c), "active": false, "generation": 0_i64
        })
        .run()
        .checked();
    assert_eq!(
        port.send(proof(&c, "c-legacy-resume", None)),
        json!({"ok":true,"active":false,"member":c,"revision":0})
    );
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&c)})
            .run()
            .checked()
            .unwrap()
            .get_str("discord_id"),
        Ok(canonical(&c).as_str())
    );
    assert_eq!(
        port.send(proof(&c, "c-legacy-join", Some(0)))["revision"],
        1
    );

    // A legacy active row is upgraded by an exact join retry without adding a
    // second membership event.
    members
        .insert_one(doc! {
            "_id": member_key(&d), "active": true, "generation": 1_i64,
            "receipt": {"previous": 0_i64, "direct": true}
        })
        .run()
        .checked();
    assert_eq!(
        port.send(proof(&d, "d-legacy-retry", Some(0)))["revision"],
        1
    );
    let upgraded = members
        .find_one(doc! {"_id": member_key(&d)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(upgraded.get_str("discord_id"), Ok(canonical(&d).as_str()));
    assert_eq!(upgraded.get_i64("generation"), Ok(1));
    assert_eq!(
        audit
            .count_documents(doc! {"_id.member": member_key(&d)})
            .run()
            .checked(),
        0
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_members_and_restart() {
    let mut fixture = Fixture::create();
    fixture.skip_final_check("it removes the counter by hand");
    check(&fixture, true);
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let mut first = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    let join_a = proof(&a, "a", Some(0));
    let join_b = proof(&b, "b", Some(0));
    for member in [&a, &b] {
        let seed = format!("{member}.new");
        assert!(
            first.send(proof(member, &seed, None))
                == json!({"ok":true,"active":false,"member":member,"revision":0})
        );
        first.reject(history(&seed), "unauthorized");
    }
    assert!(first.send(join_a.clone())["revision"] == 1);
    assert!(second.send(join_b.clone())["revision"] == 1);
    second.reject(join_a.clone(), "denied");
    assert!(first.send(proof(&a, "a-retry", Some(0)))["revision"] == 1);
    let unused = proof(&a, "collision", None);
    let mut collision = unused.clone();
    collision["session"] = json!(hash("a"));
    first.reject(collision, "denied");
    first.reject(unused, "denied");

    // Same actor and nonce from two distinct authenticated processes.
    assert!(second.send(proof(&a, "another-a", None))["active"] == true);
    let (one, retry) = std::thread::scope(|s| {
        let first = s.spawn(|| first.send(post("a", "one 🟢")));
        let retry = second.send(post("another-a", "one 🟢"));
        (first.join().unwrap(), retry)
    });
    assert!(one["message"] == retry["message"]);
    assert!(matches!(
        (one["replay"].as_bool(), retry["replay"].as_bool()),
        (Some(true), Some(false)) | (Some(false), Some(true))
    ));

    let two = second.send(post("b", "two"));
    assert!(two["replay"] == false);
    assert!(one["message"]["authorId"] == a && two["message"]["authorId"] == b);
    assert!(one["message"]["id"] != two["message"]["id"]);
    first.reject(post("a", "changed"), "conflict");
    let expected = json!({"ok":true,"members":[a,b],"messages":[one["message"],two["message"]]});
    assert!(first.send(history("a")) == expected && second.send(history("b")) == expected);
    persisted(&fixture.database(), 2);

    drop(first);
    drop(second);
    fixture.stop();
    check(&fixture, false);
    fixture.start();
    persisted(&fixture.database(), 2);
    check(&fixture, true);
    let mut fresh = Port::start(&fixture);
    fresh.reject(history("a"), "unauthorized");
    fresh.reject(post("b", "two"), "unauthorized");
    fresh.reject(join_a, "denied");
    fresh.reject(join_b, "denied");
    for (member, seed) in [(&a, "newA"), (&b, "newB")] {
        let resume = fresh.send(proof(member, seed, None));
        assert!(resume["active"] == true && resume["member"] == *member && resume["revision"] == 1);
        assert!(fresh.send(history(seed)) == expected);
    }
    let replay = fresh.send(post("newA", "one 🟢"));
    assert!(replay["replay"] == true && replay["message"] == one["message"]);
    persisted(&fixture.database(), 2);

    let mut other = Port::start(&fixture);
    assert!(other.send(proof(&a, "other", None))["active"] == true);
    let transfer = json!({
        "op":"transfer_ownership",
        "session":hash("newA"),
        "target":b,
        "target_generation":1,
        "revision":0
    });
    fresh.reject(transfer.clone(), "denied");
    assert!(
        fresh.send(json!({
            "op":"consent_ownership", "session":hash("newB"), "revision":0
        }))["ok"]
            == true
    );
    let mut stale = transfer.clone();
    stale["revision"] = json!(1);
    fresh.reject(stale, "denied");
    fresh.reject(transfer.clone(), "denied");
    assert!(
        fresh.send(json!({
            "op":"consent_ownership", "session":hash("newB"), "revision":0
        }))["ok"]
            == true
    );
    assert!(fresh.send(transfer.clone())["ok"] == true);
    assert!(fresh.send(transfer.clone())["retry"] == true);
    let mut former_owner_retry = transfer.clone();
    former_owner_retry["session"] = json!(hash("other"));
    other.reject(former_owner_retry, "denied");
    assert!(fresh.send(json!({"op":"leave","session":hash("newA")}))["ok"] == true);
    other.reject(history("other"), "unauthorized");
    other.reject(post("other", "one 🟢"), "unauthorized");
    fresh.reject(proof(&a, "stale", Some(0)), "denied");
    assert!(fresh.send(proof(&a, "departed", None))["revision"] == 2);
    assert!(fresh.send(history("newB")) == expected);
    assert!(fresh.send(proof(&a, "rejoin", Some(2)))["revision"] == 3);
    assert!(fresh.send(json!({"op":"revoke","session":hash("rejoin")}))["ok"] == true);
    fresh.reject(history("rejoin"), "unauthorized");
    assert!(fresh.send(history("newB")) == expected);

    let mut request = post("newB", "still here");
    request["nonce"] = json!("after-revoke");
    let sent = fresh.send(request);
    assert!(sent["ok"] == true && sent["replay"] == false);
    assert!(sent["message"]["authorId"] == b && sent["message"]["content"] == "still here");

    fresh.reject(post("rejoin", "one 🟢"), "unauthorized");
    let mut after_revoke = expected;
    after_revoke["messages"]
        .as_array_mut()
        .unwrap()
        .push(sent["message"].clone());
    assert!(fresh.send(history("newB")) == after_revoke);

    let mut pending = post("newB", "after worker replacement");
    pending["nonce"] = json!("pending-b");
    let authorized = fresh.send(json!({"op":"auth","session":hash("newB")}));
    assert!(
        authorized["ok"] == true
            && authorized["active"] == true
            && authorized["member"] == b
            && authorized["revision"] == 1,
        "B auth before worker replacement"
    );

    // Keep MongoDB running and recreate the worker's process-local grants.
    drop(other);
    drop(fresh);
    let mut fresh = Port::start(&fixture);
    fresh.reject(history("rejoin"), "unauthorized");
    fresh.reject(post("rejoin", "one 🟢"), "unauthorized");
    fresh.reject(history("newB"), "unauthorized");

    assert!(
        fresh.send(pending.clone()) == json!({"ok":false,"error":"unauthorized"}),
        "B pending post after worker replacement"
    );

    let resume = fresh.send(proof(&b, "restartB", None));
    assert!(resume["ok"] == true, "B resume after worker replacement");
    assert!(resume["active"] == true && resume["member"] == b && resume["revision"] == 1);
    assert!(fresh.send(history("restartB")) == after_revoke);

    let mut authorized = fresh.send(json!({"op":"auth","session":hash("restartB")}));
    // Only `auth` also names the sign-in, for the gateway.
    let sign_in = authorized.as_object_mut().unwrap().remove("sign_in");
    assert!(sign_in.is_some_and(|id| id.as_str().is_some_and(|id| id.len() == 64)));
    assert!(authorized == resume, "B auth after resume");

    pending["session"] = json!(hash("restartB"));
    let posted = fresh.send(pending.clone());
    let message = &posted["message"];
    let id = &message["id"];
    assert!(
        posted["ok"] == true
            && posted["replay"] == false
            && message["authorId"] == b
            && message["content"] == pending["content"]
            && id.as_str().is_some_and(|s| !s.is_empty())
            && id != &one["message"]["id"]
            && id != &two["message"]["id"]
            && id != &sent["message"]["id"],
        "B first post after resume"
    );

    let retry = fresh.send(pending);
    assert!(
        retry["ok"] == true && retry["replay"] == true && &retry["message"] == message,
        "B exact retry after resume"
    );
    let mut recovered = after_revoke.clone();
    recovered["messages"]
        .as_array_mut()
        .expect("expected history array")
        .push(message.clone());
    assert!(
        fresh.send(history("restartB")) == recovered,
        "B final history after retry"
    );

    // A new author's budget is independent of both prior authors. An
    // identical retry is free even after all ten writes have committed.
    let c = format!("m_{}", "c".repeat(43));
    assert!(fresh.send(proof(&c, "rate", Some(0)))["active"] == true);
    let mut request = post("rate", "limited");
    for i in 0..10 {
        request["nonce"] = json!(format!("n{i}"));
        assert!(fresh.send(request.clone())["replay"] == false);
    }
    assert!(fresh.send(request)["replay"] == true);
    fresh.reject(post("rate", "limited"), "rate_limited");

    let db = fixture.database();
    db.collection::<Document>("policies")
        .update_one(doc! {"_id":key()}, doc! {"$set":{"direct":false}})
        .run()
        .checked();
    assert!(fresh.send(json!({"op":"ping"}))["direct"] == false);
    let d = format!("m_{}", "d".repeat(43));
    fresh.reject(proof(&d, "closed", Some(0)), "denied");
    db.collection::<Document>("chat_counters")
        .delete_one(doc! {"_id":key()})
        .run()
        .checked();
    fresh.reject(history("restartB"), "unavailable");
    fresh.reject(post("restartB", "two"), "unavailable");
    check(&fixture, false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn denied_operations_do_not_report_an_invalid_session() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&owner, "deny-owner", Some(0)))["revision"],
        1
    );
    assert_eq!(
        port.send(proof(&member, "deny-member", Some(0)))["revision"],
        1
    );

    port.reject(json!({"op":"leave","session":hash("deny-owner")}), "denied");
    port.reject(
        json!({"op":"consent_ownership","session":hash("deny-member"),"revision":7}),
        "denied",
    );
    for seed in ["deny-owner", "deny-member"] {
        assert_eq!(
            port.send(json!({"op":"auth","session":hash(seed)}))["active"],
            true
        );
    }
    assert_counts(
        &fixture.database(),
        &[("ownership_consents", 0), ("audit", 2)],
    );

    // A session that is no longer valid still answers unauthorized.
    let consent = |seed: &str| json!({"op":"consent_ownership","session":hash(seed),"revision":7});
    let mut other = Port::start(&fixture);
    assert_eq!(
        other.send(proof(&member, "deny-other", None))["active"],
        true
    );
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("deny-member")}))["ok"],
        true
    );
    other.reject(consent("deny-other"), "unauthorized");
    port.reject(consent("deny-unknown"), "unauthorized");
}
