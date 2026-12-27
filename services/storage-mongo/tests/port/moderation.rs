//! Timeouts and kicks.
use super::*;

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_member_timeouts() {
    let mut fixture = Fixture::create();
    check(&fixture, true);
    let member = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let a = member('a');
    let b = member('b');
    let c = member('c');
    let d = member('d');
    let e = member('e');
    let g = member('g');
    let h = member('h');
    let mut port = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    for (id, seed) in [
        (&a, "a"),
        (&b, "b"),
        (&c, "c"),
        (&d, "d"),
        (&e, "e"),
        (&g, "g"),
    ] {
        let joined = port.send(proof(id, seed, Some(0)));
        assert_eq!(joined["ok"], true, "join {seed}: {joined}");
        assert_eq!(joined["active"], true);
        assert_eq!(joined["revision"], 1);
    }
    // Hold a second worker's live grant for the eventual target so the test
    // can prove durable stale-grant rejection after another worker applies.
    assert_eq!(second.send(proof(&d, "d-second", None))["active"], true);

    let db = fixture.database();
    let timeouts_col = db.collection::<Document>("member_timeouts");
    let consents = db.collection::<Document>("ownership_consents");
    let audit = db.collection::<Document>("audit");
    let receipt_count = || {
        audit
            .count_documents(doc! {"_id.event": "timeout_applied"})
            .run()
            .checked()
    };
    assert_eq!(timeouts_col.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(receipt_count(), 0);

    // Malformed or ambiguous wire input is rejected before any mutation.
    let mut malformed = vec![
        apply_timeout("a", "guest", 1, 60, "bad"),
        apply_timeout("a", &format!("m_{}", "a".repeat(42)), 1, 60, "bad"),
        apply_timeout("a", &d, 0, 60, "bad"),
        apply_timeout("a", &d, -1, 60, "bad"),
        apply_timeout("a", &d, 9_007_199_254_740_992, 60, "bad"),
        apply_timeout("a", &d, 1, 0, "bad"),
        apply_timeout("a", &d, 1, -1, "bad"),
        apply_timeout("a", &d, 1, 2_419_201, "bad"),
        apply_timeout("a", &d, 1, 60, ""),
        apply_timeout("a", &d, 1, 60, &"x".repeat(129)),
        apply_timeout("a", &d, 1, 60, "bad id"),
        apply_timeout("a", &d, 1, 60, "bad/id"),
    ];
    for field in [
        "target",
        "target_generation",
        "duration_seconds",
        "request_id",
        "session",
    ] {
        let mut request = apply_timeout("a", &d, 1, 60, "bad");
        request.as_object_mut().unwrap().remove(field);
        malformed.push(request);
    }
    for (field, value) in [
        ("target", json!(1)),
        ("target_generation", json!("1")),
        ("duration_seconds", json!(true)),
        ("request_id", json!(1)),
        ("session", json!("A".repeat(64))),
    ] {
        let mut request = apply_timeout("a", &d, 1, 60, "bad");
        request[field] = value;
        malformed.push(request);
    }
    let mut extra = apply_timeout("a", &d, 1, 60, "bad");
    extra["extra"] = json!(true);
    malformed.push(extra);
    for request in malformed {
        port.reject(request, "invalid");
    }
    let duplicate = format!(
        r#"{{"op":"apply_timeout","session":"{}","target":"{}","target_generation":1,"duration_seconds":60,"request_id":"dup-1","request_id":"dup-2"}}"#,
        hash("a"),
        d
    );
    assert_eq!(
        port.send_bytes(duplicate.as_bytes()),
        json!({"ok": false, "error": "invalid"})
    );
    assert_eq!(timeouts_col.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(receipt_count(), 0);

    // Discord MANAGE_ROLES is bit 28; MODERATE_MEMBERS is bit 40. A role name
    // alone grants nothing, and bit 28 must not authorize timeout operations.
    let roles = json!([
        {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
        {"id":"named-mod","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"0"},
        {"id":"manage-roles","name":"Manage roles","position":2,"color":null,"hoist":false,"permissions":"268435456"},
        {"id":"mod","name":"Timeout moderator","position":3,"color":null,"hoist":false,"permissions":"1099511627776"},
        {"id":"admin","name":"Administrator","position":4,"color":null,"hoist":false,"permissions":"8"}
    ]);
    let named_assignments = json!([{
        "member":&b,"generation":1,"roleIds":["named-mod","manage-roles"]
    }]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":0,
            "roles":&roles,"assignments":named_assignments,
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 1})
    );
    port.reject(apply_timeout("b", &d, 1, 60, "deny-named-role"), "denied");
    port.reject(apply_timeout("b", &d, 1, 60, "deny-manage-roles"), "denied");
    port.reject(apply_timeout("e", &d, 1, 60, "deny-ordinary"), "denied");

    let assignments = json!([
        {"member":&b,"generation":1,"roleIds":["mod"]},
        {"member":&c,"generation":1,"roleIds":["admin"]}
    ]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":1,
            "roles":&roles,"assignments":assignments,
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 2})
    );
    port.reject(apply_timeout("c", &c, 1, 60, "deny-self-admin"), "denied");
    port.reject(apply_timeout("c", &a, 1, 60, "deny-admin-owner"), "denied");
    port.reject(apply_timeout("a", &a, 1, 60, "deny-self-owner"), "denied");
    let absent = member('z');
    port.reject(apply_timeout("a", &absent, 1, 60, "deny-absent"), "denied");
    port.reject(apply_timeout("a", &d, 2, 60, "deny-stale-gen"), "conflict");
    assert_eq!(timeouts_col.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(receipt_count(), 0);

    // Pending ownership consent must not survive the timeout that follows it.
    assert_eq!(
        port.send(json!({
            "op":"consent_ownership","session":hash("d"),"revision":0
        })),
        json!({"ok":true,"member":&d,"generation":1,"revision":0})
    );
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        1
    );

    // Exact-generation moderator bit applies the timeout and every local
    // session for the target is retired immediately.
    let before = DateTime::now().timestamp_millis();
    let applied = port.send(apply_timeout("b", &d, 1, 60, "req-1"));
    let after = DateTime::now().timestamp_millis();
    assert_eq!(applied["ok"], true, "apply: {applied}");
    assert_eq!(applied["member"], d);
    assert_eq!(applied["generation"], 1);
    assert_eq!(applied["revision"], 0);
    assert_eq!(applied["retry"], false);
    let until = applied["until"].as_i64().unwrap();
    assert!(
        until >= before + 60_000 && until <= after + 60_000,
        "until {until} outside [{}, {}]",
        before + 60_000,
        after + 60_000
    );
    let row = timeouts_col
        .find_one(doc! {"_id": member_key(&d)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(row.len(), 5);
    assert_eq!(row.get_i64("generation"), Ok(1));
    assert_eq!(row.get_i64("until"), Ok(until));
    assert_eq!(row.get_i64("revision"), Ok(0));
    assert_eq!(row.get_str("requestId"), Ok("req-1"));
    let receipt = audit
        .find_one(doc! {
            "_id": {"origin": ORIGIN, "community": COMMUNITY,
                    "event": "timeout_applied", "request": "req-1"}
        })
        .run()
        .checked()
        .unwrap();
    assert_eq!(receipt.len(), 9);
    assert_eq!(receipt.get_str("actor"), Ok(b.as_str()));
    assert_eq!(receipt.get_i64("actorGeneration"), Ok(1));
    assert_eq!(receipt.get_str("target"), Ok(d.as_str()));
    assert_eq!(receipt.get_i64("targetGeneration"), Ok(1));
    assert_eq!(receipt.get_i64("durationSeconds"), Ok(60));
    assert_eq!(receipt.get_i64("until"), Ok(until));
    assert_eq!(receipt.get_i64("revision"), Ok(0));
    assert_eq!(receipt_count(), 1);
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        0,
        "applying a timeout must invalidate pending ownership consent"
    );

    port.reject(json!({"op":"auth","session":hash("d")}), "unauthorized");
    port.reject(post("d", "blocked locally"), "unauthorized");
    port.reject(json!({"op":"leave","session":hash("d")}), "unauthorized");
    port.reject(history("d"), "unauthorized");
    port.reject(json!({"op":"channels","session":hash("d")}), "unauthorized");
    port.reject(
        json!({"op":"ownership","session":hash("d")}),
        "unauthorized",
    );
    port.reject(
        json!({"op":"consent_ownership","session":hash("d"),"revision":0}),
        "unauthorized",
    );
    port.reject(observe_timeouts("d"), "unauthorized");
    port.reject(proof(&d, "d-join-retry", Some(0)), "denied");
    assert_eq!(
        consents.count_documents(doc! {}).run().checked(),
        0,
        "a timed out target cannot create ownership consent"
    );
    second.reject(
        json!({"op":"auth","session":hash("d-second")}),
        "unauthorized",
    );
    second.reject(post("d-second", "blocked elsewhere"), "unauthorized");
    second.reject(history("d-second"), "unauthorized");
    second.reject(
        json!({"op":"ownership","session":hash("d-second")}),
        "unauthorized",
    );
    second.reject(
        json!({"op":"consent_ownership","session":hash("d-second"),"revision":0}),
        "unauthorized",
    );
    assert_eq!(
        consents.count_documents(doc! {}).run().checked(),
        0,
        "a live grant on another worker cannot consent during a timeout"
    );

    // Transfers to an actively timed-out target are denied without consuming
    // a consent row, and malformed target timeout state fails closed.
    let transfer_to_d = json!({
        "op":"transfer_ownership","session":hash("a"),
        "target":&d,"target_generation":1,"revision":0
    });
    port.reject(transfer_to_d.clone(), "denied");
    consents
        .insert_one(doc! {"_id": member_key(&d), "generation": 1_i64, "revision": 0_i64})
        .run()
        .checked();
    port.reject(transfer_to_d.clone(), "denied");
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        1,
        "denied transfer must not consume a consent row"
    );
    timeouts_col
        .update_one(doc! {"_id": member_key(&d)}, doc! {"$set": {"extra": true}})
        .run()
        .checked();
    port.reject(transfer_to_d.clone(), "unavailable");
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        1,
        "malformed timeout state must fail closed before consuming consent"
    );
    timeouts_col
        .update_one(doc! {"_id": member_key(&d)}, doc! {"$unset": {"extra": ""}})
        .run()
        .checked();
    consents
        .delete_one(doc! {"_id": member_key(&d)})
        .run()
        .checked();

    assert_eq!(
        port.send(json!({"op":"auth","session":hash("b")}))["active"],
        true
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("e")}))["active"],
        true
    );

    // Exact retry is write-free. Reusing the same request ID with a changed
    // field conflicts. Reapplying for the same generation advances revision.
    let retried = port.send(apply_timeout("b", &d, 1, 60, "req-1"));
    assert_eq!(
        retried,
        json!({"ok": true, "member": &d, "generation": 1, "until": until,
               "revision": 0, "retry": true})
    );
    assert_eq!(receipt_count(), 1);
    for changed in [
        apply_timeout("b", &d, 1, 61, "req-1"),
        apply_timeout("b", &e, 1, 60, "req-1"),
        apply_timeout("b", &d, 2, 60, "req-1"),
        apply_timeout("c", &d, 1, 60, "req-1"),
    ] {
        port.reject(changed, "conflict");
    }
    assert_eq!(receipt_count(), 1);
    let second_apply = port.send(apply_timeout("b", &d, 1, 60, "req-2"));
    assert_eq!(second_apply["ok"], true);
    assert_eq!(second_apply["revision"], 1);
    assert_eq!(second_apply["retry"], false);
    let until2 = second_apply["until"].as_i64().unwrap();
    assert!(until2 >= until);
    assert_eq!(receipt_count(), 2);
    let row = timeouts_col
        .find_one(doc! {"_id": member_key(&d)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(row.get_i64("until"), Ok(until2));
    assert_eq!(row.get_i64("revision"), Ok(1));
    assert_eq!(row.get_str("requestId"), Ok("req-2"));
    let original = port.send(apply_timeout("b", &d, 1, 60, "req-1"));
    assert_eq!(original["until"], until);
    assert_eq!(original["revision"], 0);
    assert_eq!(original["retry"], true);
    assert_eq!(receipt_count(), 2);

    // Worker restart loses grants but keeps the timeout and audit receipt.
    drop(port);
    drop(second);
    let mut port = Port::start(&fixture);
    port.reject(proof(&d, "d-restart", None), "denied");
    port.reject(proof(&d, "d-join-retry-restart", Some(0)), "denied");
    assert_eq!(port.send(proof(&a, "a-restart", None))["active"], true);
    assert_eq!(port.send(proof(&b, "b-restart", None))["active"], true);
    assert_eq!(port.send(proof(&c, "c-restart", None))["active"], true);
    assert_eq!(port.send(proof(&e, "e-restart", None))["active"], true);
    let retry_restarted = port.send(apply_timeout("b-restart", &d, 1, 60, "req-1"));
    assert_eq!(
        retry_restarted,
        json!({"ok": true, "member": &d, "generation": 1, "until": until,
               "revision": 0, "retry": true})
    );
    assert_eq!(receipt_count(), 2);

    let observation = port.send(observe_timeouts("a-restart"));
    assert_eq!(observation["ok"], true, "observation: {observation}");
    assert_eq!(
        observation["members"],
        json!([
            {"member": &a, "generation": 1},
            {"member": &b, "generation": 1},
            {"member": &c, "generation": 1},
            {"member": &d, "generation": 1},
            {"member": &e, "generation": 1},
            {"member": &g, "generation": 1}
        ])
    );
    assert_eq!(
        observation["timeouts"],
        json!([{"member": &d, "generation": 1, "until": until2, "revision": 1}])
    );
    assert_eq!(port.send(observe_timeouts("b-restart"))["ok"], true);
    assert_eq!(port.send(observe_timeouts("c-restart"))["ok"], true);
    port.reject(observe_timeouts("e-restart"), "denied");

    // Expiry hides the entry and lets the same generation act again. Pending
    // consent is invalidated by the timeout, so a transfer remains denied
    // after expiry until the target consents again.
    assert_eq!(
        port.send(json!({
            "op":"consent_ownership","session":hash("e-restart"),"revision":0
        })),
        json!({"ok":true,"member":&e,"generation":1,"revision":0})
    );
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&e)})
            .run()
            .checked(),
        1
    );
    let short = port.send(apply_timeout("c-restart", &e, 1, 1, "req-short-e"));
    assert_eq!(short["ok"], true);
    assert_eq!(short["retry"], false);
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&e)})
            .run()
            .checked(),
        0,
        "timeout must remove the target's pending ownership consent"
    );
    let transfer_to_e = json!({
        "op":"transfer_ownership","session":hash("a-restart"),
        "target":&e,"target_generation":1,"revision":0
    });
    port.reject(transfer_to_e.clone(), "denied");
    port.reject(
        json!({"op":"auth","session":hash("e-restart")}),
        "unauthorized",
    );
    port.reject(post("e-restart", "blocked during timeout"), "unauthorized");
    let during = port.send(observe_timeouts("a-restart"));
    assert!(during["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["member"].as_str() == Some(e.as_str())));
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&e, "e-after-expiry", None))["active"], true);
    let mut e_post = post("e-after-expiry", "allowed after expiry");
    e_post["nonce"] = json!("e-after-expiry");
    assert_eq!(port.send(e_post)["replay"], false);
    let after_expiry = port.send(observe_timeouts("a-restart"));
    assert!(after_expiry["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry["member"].as_str() != Some(e.as_str())));
    port.reject(transfer_to_e, "denied");
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&e)})
            .run()
            .checked(),
        0,
        "expired timeout must not restore the invalidated consent"
    );

    // Replaying an older long timeout receipt after a later shorter override
    // has expired must not retire the current generation's valid local grant.
    let long_e = port.send(apply_timeout("c-restart", &e, 1, 60, "req-long-e"));
    assert_eq!(long_e["ok"], true);
    assert_eq!(long_e["retry"], false);
    assert_eq!(long_e["revision"], 1);
    let long_until = long_e["until"].as_i64().unwrap();
    let short_again = port.send(apply_timeout("c-restart", &e, 1, 1, "req-short-2-e"));
    assert_eq!(short_again["ok"], true);
    assert_eq!(short_again["retry"], false);
    assert_eq!(short_again["revision"], 2);
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&e, "e-replay-valid", None))["active"], true);
    let replayed_long = port.send(apply_timeout("c-restart", &e, 1, 60, "req-long-e"));
    assert_eq!(replayed_long["retry"], true);
    assert_eq!(replayed_long["revision"], 1);
    assert_eq!(replayed_long["until"], long_until);
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("e-replay-valid")}))["active"],
        true
    );
    let mut e_replay_post = post("e-replay-valid", "valid after stale receipt replay");
    e_replay_post["nonce"] = json!("e-replay-valid");
    assert_eq!(port.send(e_replay_post)["replay"], false);

    // An unexpired row binds the next generation too, and an expired one does
    // not. Leaving needs an expired timeout, so date the row forward by hand.
    let g_short = port.send(apply_timeout("a-restart", &g, 1, 1, "req-short-g"));
    assert_eq!(g_short["revision"], 0);
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&g, "g-after-expiry", None))["active"], true);
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("g-after-expiry")}))["ok"],
        true
    );
    let g_row = db
        .collection::<Document>("members")
        .find_one(doc! {"_id": member_key(&g)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(g_row.get_bool("active"), Ok(false));
    assert_eq!(g_row.get_i64("generation"), Ok(2));
    port.reject(
        apply_timeout("a-restart", &g, 2, 60, "deny-inactive"),
        "conflict",
    );
    let set_g_until = |until: i64| {
        timeouts_col
            .update_one(
                doc! {"_id": member_key(&g)},
                doc! {"$set": {"until": until}},
            )
            .run()
            .checked();
    };
    let g_until = DateTime::now().timestamp_millis() + 60_000_i64;
    set_g_until(g_until);
    let rejoined = port.send(proof(&g, "g-rejoined", Some(2)));
    assert_eq!(rejoined["revision"], 3);
    assert_eq!(rejoined["active"], true);
    let mut g_post = post("g-rejoined", "allowed once the older timeout expired");
    g_post["nonce"] = json!("g-rejoined");
    port.reject(g_post.clone(), "unauthorized");
    port.reject(proof(&g, "g-resume-refused", None), "denied");
    assert!(port.send(observe_timeouts("a-restart"))["timeouts"]
        .as_array()
        .unwrap()
        .contains(&json!({"member": &g, "generation": 3, "until": g_until, "revision": 0})));
    set_g_until(g_short["until"].as_i64().unwrap());
    assert_eq!(port.send(g_post)["replay"], false);
    let stale = port.send(observe_timeouts("a-restart"));
    assert!(stale["members"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["member"].as_str() == Some(g.as_str()) && entry["generation"] == 3));
    assert!(stale["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry["member"].as_str() != Some(g.as_str())));

    // An exact retry for a stale generation is idempotent but must not retire
    // a newer-generation session, even when its receipt looks active.
    let stale_until = DateTime::now().timestamp_millis() + 60_000_i64;
    audit
        .update_one(
            doc! {
                "_id": {
                    "origin": ORIGIN,
                    "community": COMMUNITY,
                    "event": "timeout_applied",
                    "request": "req-short-g"
                }
            },
            doc! {"$set": {"until": stale_until}},
        )
        .run()
        .checked();
    // The worker retires sessions only while the row is active, so replay it
    // then. Expire the row again before checking the newer session.
    set_g_until(stale_until);
    let stale_retry = port.send(apply_timeout("a-restart", &g, 1, 1, "req-short-g"));
    assert_eq!(stale_retry["ok"], true, "stale retry: {stale_retry}");
    assert_eq!(stale_retry["retry"], true);
    assert_eq!(stale_retry["until"], stale_until);
    set_g_until(g_short["until"].as_i64().unwrap());
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("g-rejoined")}))["active"],
        true
    );
    let mut g_after_retry = post("g-rejoined", "newer generation survives stale retry");
    g_after_retry["nonce"] = json!("g-after-stale-retry");
    assert_eq!(port.send(g_after_retry)["replay"], false);

    // A malformed retained row fails closed even when it is for a stale
    // generation, for direct auth, posts, resume and observation.
    timeouts_col
        .update_one(doc! {"_id": member_key(&g)}, doc! {"$set": {"extra": true}})
        .run()
        .checked();
    port.reject(
        json!({"op":"auth","session":hash("g-rejoined")}),
        "unavailable",
    );
    let mut g_bad_post = post("g-rejoined", "malformed state");
    g_bad_post["nonce"] = json!("g-malformed");
    port.reject(g_bad_post, "unavailable");
    port.reject(observe_timeouts("a-restart"), "unavailable");
    port.reject(proof(&g, "g-malformed-resume", None), "unavailable");
    timeouts_col
        .update_one(doc! {"_id": member_key(&g)}, doc! {"$unset": {"extra": ""}})
        .run()
        .checked();
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("g-rejoined")}))["active"],
        true
    );

    // Crash and restart the real mongod while workers are down. The timeout,
    // receipt and exact retry remain durable.
    drop(port);
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    let timeouts_col = db.collection::<Document>("member_timeouts");
    let audit = db.collection::<Document>("audit");
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&a, "a-crash", None))["active"], true);
    assert_eq!(port.send(proof(&b, "b-crash", None))["active"], true);
    port.reject(proof(&d, "d-crash", None), "denied");
    let crashed = port.send(observe_timeouts("a-crash"));
    assert_eq!(
        crashed["timeouts"],
        json!([{"member": &d, "generation": 1, "until": until2, "revision": 1}])
    );
    let retry_crash = port.send(apply_timeout("b-crash", &d, 1, 60, "req-1"));
    assert_eq!(retry_crash["until"], until);
    assert_eq!(retry_crash["revision"], 0);
    assert_eq!(retry_crash["retry"], true);
    let receipts_before_race = audit
        .count_documents(doc! {"_id.event": "timeout_applied"})
        .run()
        .checked();
    assert_eq!(receipts_before_race, 6);

    // Two workers racing the same request commit one row and one receipt;
    // the losing attempt reads the receipt and returns the exact retry.
    assert_eq!(port.send(proof(&h, "h-join", Some(0)))["revision"], 1);
    assert_eq!(port.send(proof(&c, "c-left", None))["active"], true);
    let mut right = Port::start(&fixture);
    assert_eq!(right.send(proof(&c, "c-right", None))["active"], true);
    let left_request = apply_timeout("c-left", &h, 1, 60, "req-concurrent");
    let right_request = apply_timeout("c-right", &h, 1, 60, "req-concurrent");
    let (left_reply, right_reply) = std::thread::scope(|scope| {
        let left_task = scope.spawn(|| port.send(left_request));
        let right_reply = right.send(right_request);
        (left_task.join().unwrap(), right_reply)
    });
    assert_eq!(left_reply["ok"], true, "left: {left_reply}");
    assert_eq!(right_reply["ok"], true, "right: {right_reply}");
    let retries = [
        left_reply["retry"].as_bool().unwrap(),
        right_reply["retry"].as_bool().unwrap(),
    ];
    assert!(
        matches!(retries, [false, true] | [true, false]),
        "concurrent retries: {retries:?}"
    );
    assert_eq!(left_reply["until"], right_reply["until"]);
    assert_eq!(left_reply["revision"], right_reply["revision"]);
    assert_eq!(
        timeouts_col
            .count_documents(doc! {"_id.member": &h})
            .run()
            .checked(),
        1
    );
    assert_eq!(
        audit
            .count_documents(doc! {"_id.event": "timeout_applied", "_id.request": "req-concurrent"})
            .run()
            .checked(),
        1
    );
    assert_eq!(
        audit
            .count_documents(doc! {"_id.event": "timeout_applied"})
            .run()
            .checked(),
        7
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("c-left")}))["active"],
        true
    );
    assert_eq!(
        right.send(json!({"op":"auth","session":hash("c-right")}))["active"],
        true
    );
    port.reject(
        json!({"op":"auth","session":hash("h-join")}),
        "unauthorized",
    );
    let right_observation = right.send(observe_timeouts("c-right"));
    assert!(right_observation["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["member"].as_str() == Some(h.as_str())));

    // Revoking the moderator role takes effect in the next transaction for
    // both timeout application and observation, even with an existing grant.
    let revoked_assignments = json!([{"member":&c,"generation":1,"roleIds":["admin"]}]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a-crash"),"revision":2,
            "roles":&roles,"assignments":revoked_assignments,
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 3})
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("b-crash")}))["active"],
        true
    );
    let e_before = timeouts_col
        .find_one(doc! {"_id": member_key(&e)})
        .run()
        .checked()
        .unwrap();
    port.reject(
        apply_timeout("b-crash", &e, 1, 60, "denied-after-revoke"),
        "denied",
    );
    port.reject(observe_timeouts("b-crash"), "denied");
    let e_after = timeouts_col
        .find_one(doc! {"_id": member_key(&e)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(e_before, e_after);
    assert_eq!(
        audit
            .count_documents(doc! {
                "_id.event": "timeout_applied", "_id.request": "denied-after-revoke"
            })
            .run()
            .checked(),
        0
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_member_kicks() {
    let fixture = Fixture::create();
    let member = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let [a, b, c, d, e, f, g, h] = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(member);
    let mut port = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    for (id, seed) in [
        (&a, "a"),
        (&b, "b"),
        (&c, "c"),
        (&d, "d"),
        (&e, "e"),
        (&f, "f"),
        (&g, "g"),
        (&h, "h"),
    ] {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(second.send(proof(&d, "d-second", None))["active"], true);

    let db = fixture.database();
    let members = db.collection::<Document>("members");
    let audit = db.collection::<Document>("audit");
    let consents = db.collection::<Document>("ownership_consents");
    let timeouts_col = db.collection::<Document>("member_timeouts");
    // Receipts and departure rows are counted together: one of each per kick.
    let audited = || {
        let count = |filter| audit.count_documents(filter).run().checked();
        (
            count(doc! {"_id.event": "member_kicked"}),
            count(doc! {"event": "kicked"}),
            count(doc! {"event": "left"}),
        )
    };
    let kicked = |target: &str, revision: i64, retry: bool| {
        json!({"ok": true, "member": target, "generation": revision - 1,
               "revision": revision, "retry": retry})
    };

    // Malformed or ambiguous wire input is rejected before any mutation.
    let mut malformed = vec![
        kick("a", "guest", 1, "bad"),
        kick("a", &d, 0, "bad"),
        kick("a", &d, -1, "bad"),
        kick("a", &d, 9_007_199_254_740_992, "bad"),
        kick("a", &d, 1, ""),
        kick("a", &d, 1, &"x".repeat(129)),
        kick("a", &d, 1, "bad/id"),
    ];
    let mut extra = kick("a", &d, 1, "bad");
    extra["duration_seconds"] = json!(60);
    malformed.push(extra);
    for request in malformed {
        port.reject(request, "invalid");
    }
    let duplicate =
        kick("a", &d, 1, "dup-1")
            .to_string()
            .replacen('{', r#"{"request_id":"dup-2","#, 1);
    assert_eq!(
        port.send_bytes(duplicate.as_bytes()),
        json!({"ok": false, "error": "invalid"})
    );

    // KICK_MEMBERS from @everyone leaves the actor at position zero.
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68610"}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 1})
    );
    port.reject(kick("b", &d, 1, "deny-everyone"), "denied");

    let roles = json!([
        {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
        {"id":"helper","name":"Helper","position":1,"color":null,"hoist":false,"permissions":"0"},
        {"id":"mod","name":"Timeout moderator","position":2,"color":null,"hoist":false,"permissions":"1099511627776"},
        {"id":"kicker","name":"Kicker","position":3,"color":null,"hoist":false,"permissions":"2"},
        {"id":"admin","name":"Administrator","position":4,"color":null,"hoist":false,"permissions":"8"},
        {"id":"top","name":"Top","position":5,"color":null,"hoist":false,"permissions":"0"}
    ]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":1,"roles":&roles,
            "assignments":[
                {"member":&b,"generation":1,"roleIds":["kicker"]},
                {"member":&c,"generation":1,"roleIds":["admin"]},
                {"member":&d,"generation":1,"roleIds":["helper"]},
                {"member":&e,"generation":1,"roleIds":["mod"]},
                {"member":&f,"generation":1,"roleIds":["kicker"]},
                {"member":&g,"generation":1,"roleIds":["top"]}
            ],
            "channels":[{"id":"general","overwrites":[
                {"type":"role","id":"helper","generation":null,"allow":"2048","deny":"0"},
                {"type":"member","id":&d,"generation":1,"allow":"2048","deny":"0"}
            ]}]
        })),
        json!({"ok": true, "revision": 2})
    );
    for (actor, target, reason) in [
        ("h", &d, "ordinary"),
        ("e", &d, "moderate-members"),
        ("b", &f, "equal-position"),
        ("b", &c, "higher-position"),
        ("c", &g, "administrator-hierarchy"),
        ("b", &b, "self"),
        ("a", &a, "self-owner"),
        ("c", &a, "owner"),
        ("a", &member('z'), "absent"),
    ] {
        port.reject(kick(actor, target, 1, reason), "denied");
    }
    port.reject(kick("a", &d, 2, "stale-generation"), "conflict");
    assert_eq!(audited(), (0, 0, 0));

    // A kick strips roles, overwrites and consent with the membership.
    assert_eq!(
        port.send(json!({"op":"consent_ownership","session":hash("d"),"revision":0}))["ok"],
        true
    );
    assert_eq!(port.send(kick("b", &d, 1, "req-1")), kicked(&d, 2, false));
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&d)})
            .run()
            .checked()
            .unwrap(),
        doc! {"_id": member_key(&d), "active": false, "generation": 2_i64,
        "discord_id": canonical(&d)}
    );
    assert_eq!(
        audit
            .find_one(doc! {"_id": {"member": member_key(&d), "generation": 2_i64}})
            .run()
            .checked()
            .unwrap()
            .get_str("event"),
        Ok("kicked")
    );
    let receipt_id = doc! {"origin": ORIGIN, "community": COMMUNITY,
    "event": "member_kicked", "request": "req-1"};
    assert_eq!(
        audit
            .find_one(doc! {"_id": &receipt_id})
            .run()
            .checked()
            .unwrap(),
        doc! {"_id": &receipt_id, "event": "member_kicked", "actor": &b,
        "actorGeneration": 1_i64, "target": &d, "targetGeneration": 1_i64,
        "revision": 2_i64}
    );
    assert_eq!(audited(), (1, 1, 0));
    assert_eq!(consents.count_documents(doc! {}).run().checked(), 0);
    let config = port.send(json!({"op":"roles","session":hash("a")}));
    assert_eq!(config["revision"], 3);
    let assignments = config["assignments"].as_array().unwrap();
    assert_eq!(assignments.len(), 5);
    assert!(assignments.iter().all(|entry| entry["member"] != d));
    let overwrites = config["channels"][0]["overwrites"].as_array().unwrap();
    assert_eq!(overwrites.len(), 1);
    assert_eq!(overwrites[0]["id"], "helper");

    // Every worker rejects the old sessions, and says why.
    port.reject(
        json!({"op":"auth","session":hash("d")}),
        "unauthorized: kicked",
    );
    second.reject(
        post("d-second", "blocked elsewhere"),
        "unauthorized: kicked",
    );
    second.reject(
        json!({"op":"auth","session":hash("d-second")}),
        "unauthorized: kicked",
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("b")}))["active"],
        true
    );

    // Exact retries write nothing. Changed intent and spent generations conflict.
    assert_eq!(port.send(kick("b", &d, 1, "req-1")), kicked(&d, 2, true));
    for changed in [
        kick("b", &e, 1, "req-1"),
        kick("b", &d, 2, "req-1"),
        kick("c", &d, 1, "req-1"),
        kick("b", &d, 1, "inactive"),
        kick("b", &d, 2, "inactive"),
    ] {
        port.reject(changed, "conflict");
    }

    // A kick is not a ban, and an old retry leaves the new generation alone.
    let rejoined = port.send(proof(&d, "d-rejoined", Some(2)));
    assert_eq!(rejoined["active"], true);
    assert_eq!(rejoined["revision"], 3);
    assert_eq!(port.send(kick("b", &d, 1, "req-1")), kicked(&d, 2, true));
    port.reject(kick("b", &d, 1, "old-generation"), "conflict");
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("d-rejoined")}))["revision"],
        3
    );
    assert_eq!(audited(), (1, 1, 0));

    // A timed-out member can be kicked and may rejoin, but the timeout stays
    // and is listed for the new generation.
    let applied = port.send(apply_timeout("c", &h, 1, 60, "timeout-h"));
    assert_eq!(applied["ok"], true);
    assert_eq!(port.send(kick("b", &h, 1, "req-h")), kicked(&h, 2, false));
    let timeout = timeouts_col
        .find_one(doc! {"_id": member_key(&h)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(timeout.get_i64("generation"), Ok(1));
    let observed = port.send(observe_timeouts("c"));
    assert_eq!(observed["timeouts"], json!([]));
    assert!(observed["members"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry["member"] != h));
    assert_eq!(port.send(proof(&h, "h-rejoined", Some(2)))["revision"], 3);
    port.reject(post("h-rejoined", "still timed out"), "unauthorized");
    let observed = port.send(observe_timeouts("c"));
    assert_eq!(
        observed["timeouts"],
        json!([{"member": &h, "generation": 3, "until": applied["until"], "revision": 0}])
    );
    assert!(observed["members"]
        .as_array()
        .unwrap()
        .contains(&json!({"member": &h, "generation": 3})));

    // Receipts survive worker restarts, and racing workers commit once.
    drop(port);
    drop(second);
    let mut port = Port::start(&fixture);
    let mut right = Port::start(&fixture);
    for (id, seed) in [(&a, "a2"), (&b, "b2"), (&c, "c2"), (&f, "f2")] {
        assert_eq!(port.send(proof(id, seed, None))["active"], true);
    }
    assert_eq!(right.send(proof(&c, "c-right", None))["active"], true);
    assert_eq!(port.send(kick("b2", &d, 1, "req-1")), kicked(&d, 2, true));
    let left_request = kick("c2", &e, 1, "req-race");
    let right_request = kick("c-right", &e, 1, "req-race");
    let (left_reply, right_reply) = std::thread::scope(|scope| {
        let left_task = scope.spawn(|| port.send(left_request));
        let right_reply = right.send(right_request);
        (left_task.join().unwrap(), right_reply)
    });
    let retry = left_reply["retry"].as_bool().unwrap();
    assert_eq!(left_reply, kicked(&e, 2, retry));
    assert_eq!(right_reply, kicked(&e, 2, !retry));
    assert_eq!(audited(), (3, 3, 0));

    // Losing the role denies even an exact retry. The owner needs no role.
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a2"),"revision":4,"roles":&roles,
            "assignments":[{"member":&g,"generation":1,"roleIds":["top"]}],
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 5})
    );
    port.reject(kick("b2", &d, 1, "req-1"), "denied");
    assert_eq!(port.send(kick("a2", &g, 1, "req-g")), kicked(&g, 2, false));
    assert_eq!(audited(), (4, 4, 0));

    // Voluntary departures keep their own audit event.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("f2")})),
        json!({"ok": true})
    );
    assert_eq!(audited(), (4, 4, 1));
}

/// Every way a timed-out member could act or read, on a session that belongs to
/// their current generation. The gateway admits voice through `auth` and
/// `channels`, so refusing both refuses the seat.
fn assert_timed_out(port: &mut Port, seed: &str, thread: &str, attachment: &str) {
    let mut message = post(seed, "blocked");
    message["nonce"] = json!(test_nonce());
    for request in [
        message,
        forum_post(seed, "help", &test_nonce(), "Blocked", &[], "blocked"),
        forum_reply(seed, thread, &test_nonce(), "blocked"),
        attachment_upload(
            seed,
            "general",
            &test_nonce(),
            "blocked.txt",
            "text/plain",
            "aGVsbG8=",
        ),
        attachment_get(seed, attachment),
        json!({"op":"auth","session":hash(seed)}),
        json!({"op":"channels","session":hash(seed)}),
        json!({"op":"ownership","session":hash(seed)}),
        json!({"op":"consent_ownership","session":hash(seed),"revision":0}),
        json!({"op":"leave","session":hash(seed)}),
        history(seed),
        observe_timeouts(seed),
    ] {
        let reply = port.send(request.clone());
        assert_eq!(
            reply,
            json!({"ok": false, "error": "unauthorized"}),
            "{} for {seed}",
            request["op"]
        );
    }
}

fn assert_can_participate(port: &mut Port, seed: &str, thread: &str) -> String {
    let mut message = post(seed, "allowed");
    message["nonce"] = json!(test_nonce());
    assert_eq!(port.send(message)["replay"], false);
    let reply = port.send(forum_reply(seed, thread, &test_nonce(), "allowed"));
    assert_eq!(reply["ok"], true, "reply: {reply}");
    let directory = port.send(json!({"op":"channels","session":hash(seed)}));
    let voice = directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "voice")
        .unwrap();
    assert_eq!(voice["canConnect"], true);
    // Digits are valid base64. Attachment IDs hash the content, so vary it.
    let nonce = test_nonce();
    let data = format!("{:0>8}", nonce.rsplit('-').next().unwrap());
    let upload = port.send(attachment_upload(
        seed,
        "general",
        &nonce,
        "hello.txt",
        "text/plain",
        &data,
    ));
    assert_eq!(upload["ok"], true, "upload: {upload}");
    upload["attachment"]["id"].as_str().unwrap().to_owned()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn timeouts_survive_kick_and_rejoin() {
    let fixture = Fixture::create();
    let member = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let [owner, moderator, kicker, target, brief] = ['a', 'b', 'c', 'd', 'e'].map(member);
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "owner"),
        (&moderator, "moderator"),
        (&kicker, "kicker"),
        (&target, "target"),
        (&brief, "brief"),
    ] {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    let db = fixture.database();
    let timeouts_col = db.collection::<Document>("member_timeouts");
    let stored = |member: &str| {
        timeouts_col
            .find_one(doc! {"_id": member_key(member)})
            .run()
            .checked()
            .unwrap()
    };

    let roles = json!([
        {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
         "permissions":(68_608_u64 | 1 << 15 | 1 << 20).to_string()},
        {"id":"moderator","name":"Moderator","position":1,"color":null,"hoist":false,
         "permissions":(1_u64 << 40).to_string()},
        {"id":"kicker","name":"Kicker","position":2,"color":null,"hoist":false,"permissions":"2"},
        {"id":"admin","name":"Administrator","position":3,"color":null,"hoist":false,"permissions":"8"}
    ]);
    let staff = [
        json!({"member":&moderator,"generation":1,"roleIds":["moderator"]}),
        json!({"member":&kicker,"generation":1,"roleIds":["kicker"]}),
    ];
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("owner"),"revision":0,"roles":&roles,
            "assignments":&staff,"channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 1})
    );
    let mut channels = forum_channels(
        "Read before posting.",
        forum_tags(&[("bug", "Bug", false, false)]),
    );
    channels.as_array_mut().unwrap().push(json!({
        "id":"voice","name":"Voice","type":"voice","parentId":null,
        "position":2,"topic":null,"slowmode":0,"overwrites":[]
    }));
    assert_eq!(
        port.send(replace_channels("owner", 1, channels)),
        json!({"ok": true, "revision": 2})
    );
    let opened = port.send(forum_post(
        "owner",
        "help",
        &test_nonce(),
        "Help",
        &[],
        "Ask here",
    ));
    let thread = opened["thread"]["id"].as_str().unwrap().to_owned();
    let attachment = assert_can_participate(&mut port, "target", &thread);
    let written = || {
        ["messages", "forum_threads", "forum_messages", "attachments"].map(|name| {
            db.collection::<Document>(name)
                .count_documents(doc! {})
                .run()
                .checked()
        })
    };
    let before = written();

    // Leaving is refused while timed out, so a kick is the only way out.
    let applied = port.send(apply_timeout("moderator", &target, 1, 600, "timeout"));
    assert_eq!(applied["ok"], true, "apply: {applied}");
    let until = applied["until"].as_i64().unwrap();
    assert_timed_out(&mut port, "target", &thread, &attachment);

    // Kicked by a member who may not touch timeouts, then a direct rejoin.
    let listed = |generation: i64, revision: i64, until: i64| {
        json!([{"member": &target, "generation": generation,
                "until": until, "revision": revision}])
    };
    assert_eq!(
        port.send(kick("kicker", &target, 1, "kick-1"))["revision"],
        2
    );
    assert_eq!(
        port.send(observe_timeouts("moderator"))["timeouts"],
        json!([])
    );
    port.reject(
        apply_timeout("moderator", &target, 2, 1, "while-out"),
        "conflict",
    );
    let rejoined = port.send(proof(&target, "direct", Some(2)));
    assert_eq!(rejoined["active"], true, "rejoin: {rejoined}");
    assert_eq!(rejoined["revision"], 3);
    assert_timed_out(&mut port, "direct", &thread, &attachment);
    port.reject(proof(&target, "direct-resume", None), "denied");
    port.reject(proof(&target, "direct-replay", Some(2)), "denied");
    // Only the timeout may deny this transfer, so give the member a consent.
    let consents = db.collection::<Document>("ownership_consents");
    consents
        .insert_one(doc! {"_id": member_key(&target), "generation": 3_i64, "revision": 0_i64})
        .run()
        .checked();
    port.reject(
        json!({"op":"transfer_ownership","session":hash("owner"),
            "target":&target,"target_generation":3,"revision":0}),
        "denied",
    );
    let kept = consents
        .delete_one(doc! {"_id": member_key(&target)})
        .run()
        .checked();
    assert_eq!(
        kept.deleted_count, 1,
        "a denied transfer must keep the consent"
    );
    assert_eq!(
        port.send(observe_timeouts("moderator"))["timeouts"],
        listed(3, 0, until)
    );
    port.reject(
        apply_timeout("kicker", &target, 3, 1, "kicker-lift"),
        "denied",
    );

    // A second kick and an invite do not shake it off either.
    assert_eq!(
        port.send(kick("kicker", &target, 3, "kick-2"))["revision"],
        4
    );
    let policies = db.collection::<Document>("policies");
    let allow_direct = |direct: bool| {
        policies
            .update_one(doc! {"_id": key()}, doc! {"$set": {"direct": direct}})
            .run()
            .checked();
    };
    allow_direct(false);
    let mut invite_id = key();
    invite_id.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes: hex::decode(hash("invite")).unwrap(),
        },
    );
    db.collection::<Document>("invites")
        .insert_one(
            doc! {"_id": invite_id, "remaining": 1_i32, "revoked": false,
            "expires": DateTime::now().timestamp_millis() + 3_600_000},
        )
        .run()
        .checked();
    let mut invited = proof(&target, "invited", Some(4));
    invited["invite"] = json!(hash("invite"));
    assert_eq!(port.send(invited)["revision"], 5);
    allow_direct(true);
    assert_timed_out(&mut port, "invited", &thread, &attachment);

    // An administrator is exempt while they hold the role, as in Discord. The
    // timeout applies again as soon as they lose it.
    let config = port.send(json!({"op":"roles","session":hash("owner")}));
    let mut assignments = staff.to_vec();
    assignments.push(json!({"member":&target,"generation":5,"roleIds":["admin"]}));
    let promoted = port.send(json!({
        "op":"replace_roles","session":hash("owner"),"revision":config["revision"],
        "roles":&roles,"assignments":assignments,
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(promoted["ok"], true, "promote: {promoted}");
    assert_eq!(port.send(history("invited"))["ok"], true);
    let demoted = port.send(json!({
        "op":"replace_roles","session":hash("owner"),"revision":promoted["revision"],
        "roles":&roles,"assignments":&staff,
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(demoted["ok"], true, "demote: {demoted}");
    assert_timed_out(&mut port, "invited", &thread, &attachment);

    // A new worker reads the same durable row, for old and new generations.
    drop(port);
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "owner-2"),
        (&moderator, "moderator-2"),
        (&kicker, "kicker-2"),
    ] {
        assert_eq!(port.send(proof(id, seed, None))["active"], true);
    }
    port.reject(proof(&target, "restarted", None), "denied");
    assert_eq!(
        port.send(observe_timeouts("moderator-2"))["timeouts"],
        listed(5, 0, until)
    );
    assert_eq!(
        port.send(kick("owner-2", &target, 5, "kick-3"))["revision"],
        6
    );
    assert_eq!(
        port.send(proof(&target, "restarted-join", Some(6)))["revision"],
        7
    );
    assert_timed_out(&mut port, "restarted-join", &thread, &attachment);
    assert_eq!(written(), before, "a refused request wrote something");
    let row = stored(&target);
    assert_eq!(row.get_i64("until"), Ok(until));
    assert_eq!(row.get_str("requestId"), Ok("timeout"));

    // A moderator changes it for the new generation only, then lifts it by
    // replacing it with the shortest one. The old request cannot restore it.
    port.reject(
        apply_timeout("moderator-2", &target, 1, 1, "old-generation"),
        "conflict",
    );
    let changed = port.send(apply_timeout("moderator-2", &target, 7, 300, "shorten"));
    assert_eq!(changed["revision"], 1, "change: {changed}");
    let shortened = changed["until"].as_i64().unwrap();
    assert!(shortened < until);
    assert_eq!(
        port.send(observe_timeouts("moderator-2"))["timeouts"],
        listed(7, 1, shortened)
    );
    port.reject(proof(&target, "shortened", None), "denied");
    let lifted = port.send(apply_timeout("moderator-2", &target, 7, 1, "lift"));
    assert_eq!(lifted["revision"], 2, "lift: {lifted}");
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(
        port.send(apply_timeout("moderator-2", &target, 7, 300, "shorten"))["retry"],
        true
    );
    assert_eq!(port.send(proof(&target, "lifted", None))["revision"], 7);
    assert_can_participate(&mut port, "lifted", &thread);
    assert_eq!(
        port.send(observe_timeouts("moderator-2"))["timeouts"],
        json!([])
    );

    // An expired timeout does not come back with a new generation.
    assert_eq!(
        port.send(kick("kicker-2", &target, 7, "kick-4"))["revision"],
        8
    );
    assert_eq!(
        port.send(proof(&target, "after-lift", Some(8)))["revision"],
        9
    );
    assert_can_participate(&mut port, "after-lift", &thread);

    // Left alone, a carried-over timeout ends at its original expiry.
    let applied = port.send(apply_timeout("moderator-2", &brief, 1, 5, "brief"));
    let until = applied["until"].as_i64().unwrap();
    assert_eq!(
        port.send(kick("kicker-2", &brief, 1, "kick-brief"))["revision"],
        2
    );
    assert_eq!(
        port.send(proof(&brief, "brief-rejoined", Some(2)))["revision"],
        3
    );
    assert_timed_out(&mut port, "brief-rejoined", &thread, &attachment);
    let remaining = until - DateTime::now().timestamp_millis();
    assert!(remaining > 0, "the refusals must precede the expiry");
    std::thread::sleep(std::time::Duration::from_millis(remaining as u64 + 50));
    assert_can_participate(&mut port, "brief-rejoined", &thread);
    assert_eq!(stored(&brief).get_i64("until"), Ok(until));
}
