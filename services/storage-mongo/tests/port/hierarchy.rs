//! Kicks and timeouts follow one rule, checked from current rows.
use super::*;
use mongodb::sync::Client;
use std::time::Duration;

const ROLES: [(&str, u16, u64); 6] = [
    ("everyone", 0, 68_608),
    ("helper", 1, 0),
    // KICK_MEMBERS and MODERATE_MEMBERS, so one actor can try both actions.
    ("staff", 2, 1 << 1 | 1 << 40),
    ("senior", 3, 0),
    ("admin", 4, 1 << 3),
    ("top", 5, 0),
];

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

/// Replace every assignment. Members are named by their session seed.
fn assign(port: &mut Port, owner: &str, assignments: &[(&str, i64, &[&str])]) {
    let current = port.send(json!({"op":"roles","session":hash(owner)}));
    let roles = ROLES
        .iter()
        .map(|(id, position, permissions)| {
            json!({"id":id,"name":if *id == "everyone" { "@everyone" } else { id },
                "position":position,"color":null,"hoist":false,
                "permissions":permissions.to_string()})
        })
        .collect::<Vec<_>>();
    let assignments = assignments
        .iter()
        .map(|(name, generation, held)| {
            json!({"member":member(name),"generation":generation,"roleIds":held})
        })
        .collect::<Vec<_>>();
    let reply = port.send(json!({
        "op":"replace_roles","session":hash(owner),"revision":current["revision"],
        "roles":roles,"assignments":assignments,
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(reply["ok"], true, "{reply}");
}

fn join(port: &mut Port, names: &[&str]) {
    for name in names {
        let reply = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(reply["revision"], 1, "{name}: {reply}");
    }
}

/// Timeout rows, timeout receipts and kick receipts.
fn written(db: &Database) -> (u64, u64, u64) {
    let audit = db.collection::<Document>("audit");
    let receipts = |event| {
        audit
            .count_documents(doc! {"_id.event": event})
            .run()
            .checked()
    };
    (
        db.collection::<Document>("member_timeouts")
            .count_documents(doc! {})
            .run()
            .checked(),
        receipts("timeout_applied"),
        receipts("member_kicked"),
    )
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn kicks_and_timeouts_require_a_higher_role() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let db = fixture.database();
    join(
        &mut port,
        &[
            "owner", "staff", "peer", "mixed", "admin", "top", "badges", "helper", "plain",
            "chief", "deputy",
        ],
    );
    assign(
        &mut port,
        "owner",
        &[
            ("staff", 1, &["staff"]),
            ("peer", 1, &["helper", "staff"]),
            // The permission comes from a lower role than the rank does.
            ("mixed", 1, &["staff", "senior"]),
            ("admin", 1, &["admin"]),
            ("top", 1, &["top"]),
            ("badges", 1, &["helper", "top"]),
            ("helper", 1, &["helper"]),
            ("chief", 1, &["staff", "top"]),
            ("deputy", 1, &["helper", "admin"]),
        ],
    );

    for (actor, target, reason) in [
        ("staff", "admin", "a higher role"),
        ("staff", "peer", "an equal highest role"),
        (
            "peer",
            "staff",
            "an equal highest role, the other way round",
        ),
        ("staff", "mixed", "a higher role next to an equal one"),
        ("staff", "badges", "a higher role next to a lower one"),
        (
            "admin",
            "top",
            "ADMINISTRATOR does not bypass the hierarchy",
        ),
        ("staff", "owner", "the owner"),
        ("admin", "owner", "the owner"),
        ("staff", "staff", "self"),
        ("owner", "owner", "the owner on themselves"),
        ("helper", "plain", "a higher role without the permission"),
    ] {
        let id = member(target);
        for (action, request) in [
            ("timeout", apply_timeout(actor, &id, 1, 60, &test_nonce())),
            ("kick", kick(actor, &id, 1, &test_nonce())),
        ] {
            assert_eq!(
                port.send(request),
                json!({"ok": false, "error": "denied"}),
                "{action} by {actor} on {target}: {reason}"
            );
        }
    }
    assert_eq!(written(&db), (0, 0, 0));

    // The same comparison allows both actions against a lower rank.
    for (index, (actor, target)) in [
        ("staff", "helper"),
        ("staff", "plain"),
        ("mixed", "peer"),
        ("admin", "mixed"),
        ("owner", "top"),
    ]
    .into_iter()
    .enumerate()
    {
        let id = member(target);
        let applied = port.send(apply_timeout(actor, &id, 1, 60, &test_nonce()));
        assert_eq!(applied["ok"], true, "{actor} on {target}: {applied}");
        let kicked = port.send(kick(actor, &id, 1, &test_nonce()));
        assert_eq!(kicked["ok"], true, "{actor} on {target}: {kicked}");
        let done = index as u64 + 1;
        assert_eq!(written(&db), (done, done, done));
    }

    // Nobody can time out an administrator, whatever their rank. A kick
    // follows the rank alone.
    let before = written(&db);
    for (index, (actor, target)) in [("chief", "admin"), ("owner", "deputy")]
        .into_iter()
        .enumerate()
    {
        let id = member(target);
        for name in ["chief", "owner"] {
            port.reject(apply_timeout(name, &id, 1, 60, &test_nonce()), "denied");
        }
        let kicked = port.send(kick(actor, &id, 1, &test_nonce()));
        assert_eq!(kicked["ok"], true, "{actor} on {target}: {kicked}");
        let kicks = before.2 + index as u64 + 1;
        assert_eq!(written(&db), (before.0, before.1, kicks));
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_running_timeout_has_no_effect_on_an_administrator() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    join(&mut port, &["owner", "staff", "peer", "target"]);
    let target = member("target");
    assert_eq!(
        second.send(proof(&target, "target-2", None))["active"],
        true
    );
    let staff: (&str, i64, &[&str]) = ("staff", 1, &["staff", "top"]);
    let peer: (&str, i64, &[&str]) = ("peer", 1, &["staff", "admin"]);
    assign(&mut port, "owner", &[staff]);
    let request = test_nonce();
    let applied = port.send(apply_timeout("staff", &target, 1, 600, &request));
    assert_eq!(applied["ok"], true, "{applied}");
    second.reject(history("target-2"), "unauthorized");
    port.reject(proof(&target, "too-early", None), "denied");

    // The role frees them at once, on an old session and on a new one.
    assign(
        &mut port,
        "owner",
        &[staff, peer, ("target", 1, &["admin"])],
    );
    let mut message = post("target-2", "allowed as an administrator");
    message["nonce"] = json!(test_nonce());
    assert_eq!(second.send(message)["ok"], true);
    assert_eq!(port.send(proof(&target, "target-3", None))["active"], true);

    // The timeout keeps running and stays listed, and nobody can extend it. A
    // retry of the original returns its receipt and ends no session.
    let listed = json!([{"member": &target, "generation": 1,
        "until": applied["until"], "revision": 0}]);
    for actor in ["owner", "staff"] {
        assert_eq!(port.send(observe_timeouts(actor))["timeouts"], listed);
        port.reject(
            apply_timeout(actor, &target, 1, 900, &test_nonce()),
            "denied",
        );
    }
    let mut retried = applied.clone();
    retried["retry"] = json!(true);
    assert_eq!(
        port.send(apply_timeout("staff", &target, 1, 600, &request)),
        retried
    );
    assert_eq!(port.send(history("target-3"))["ok"], true);

    // Immunity does not lock the timeout in: whoever outranks the member can
    // shorten it, which ends no session either. An equal rank cannot.
    port.reject(
        apply_timeout("peer", &target, 1, 300, &test_nonce()),
        "denied",
    );
    let shorter = port.send(apply_timeout("staff", &target, 1, 300, &test_nonce()));
    assert_eq!(shorter["revision"], 1, "{shorter}");
    assert!(shorter["until"].as_i64() < applied["until"].as_i64());
    assert_eq!(port.send(history("target-3"))["ok"], true);

    // Ownership does not go to someone with a running timeout. They cannot
    // consent to it either, or that consent would count after the timeout.
    let consent = json!({"op":"consent_ownership","session":hash("target-3"),"revision":0});
    let transfer = json!({"op":"transfer_ownership","session":hash("owner"),
        "target":&target,"target_generation":1,"revision":0});
    let consents = fixture
        .database()
        .collection::<Document>("ownership_consents");
    let stored = || consents.count_documents(doc! {}).run().checked();
    port.reject(consent.clone(), "denied");
    assert_eq!(stored(), 0);
    // Not even by repeating a stored one. No command leaves this row behind.
    consents
        .insert_one(doc! {"_id": member_key(&target), "generation": 1_i64, "revision": 0_i64})
        .run()
        .checked();
    port.reject(consent.clone(), "denied");
    port.reject(transfer.clone(), "denied");
    assert_eq!(stored(), 1);
    consents.delete_many(doc! {}).run().checked();
    assert_eq!(port.send(history("target-3"))["ok"], true);

    // Without the role it applies again until it expires or is ended.
    assign(&mut port, "owner", &[staff, ("target", 1, &["senior"])]);
    port.reject(history("target-3"), "unauthorized");
    second.reject(history("target-2"), "unauthorized");
    port.reject(proof(&target, "too-late", None), "denied");

    // An administrator's timeout can be ended for good. After that there is
    // nothing left to shorten, so every timeout is refused again.
    assign(&mut port, "owner", &[staff, ("target", 1, &["admin"])]);
    let ended = port.send(apply_timeout("staff", &target, 1, 1, &test_nonce()));
    assert_eq!(ended["revision"], 2, "{ended}");
    std::thread::sleep(Duration::from_millis(1_300));
    for actor in ["owner", "staff"] {
        for seconds in [1, 60] {
            port.reject(
                apply_timeout(actor, &target, 1, seconds, &test_nonce()),
                "denied",
            );
        }
    }
    assign(&mut port, "owner", &[staff]);
    assert_eq!(port.send(proof(&target, "target-4", None))["active"], true);

    // Nothing from before the end of the timeout counts as consent.
    port.reject(transfer.clone(), "denied");
    let mut consent = consent;
    consent["session"] = json!(hash("target-4"));
    assert_eq!(port.send(consent)["ok"], true);
    assert_eq!(port.send(transfer)["revision"], 1);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_running_timeout_is_changed_only_from_above() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let db = fixture.database();
    join(&mut port, &["owner", "staff", "admin", "peer", "plain"]);
    assign(
        &mut port,
        "owner",
        &[
            ("staff", 1, &["staff"]),
            ("admin", 1, &["admin"]),
            ("peer", 1, &["staff"]),
        ],
    );
    let peer = member("peer");
    let applied = port.send(apply_timeout("admin", &peer, 1, 600, &test_nonce()));
    assert_eq!(applied["ok"], true, "{applied}");
    let row = || {
        db.collection::<Document>("member_timeouts")
            .find_one(doc! {"_id": member_key(&peer)})
            .run()
            .checked()
            .unwrap()
    };
    let before = row();

    // An equal rank can neither end, shorten nor extend it.
    for seconds in [1, 60, 2_419_200] {
        port.reject(
            apply_timeout("staff", &peer, 1, seconds, &test_nonce()),
            "denied",
        );
    }
    assert_eq!(row(), before);
    assert_eq!(written(&db), (1, 1, 0));

    // Every moderator sees the same list, including a timeout they cannot
    // change. Hiding it would show this member as free.
    let listed = port.send(observe_timeouts("staff"));
    assert_eq!(
        listed["timeouts"],
        json!([{"member": &peer, "generation": 1, "until": applied["until"], "revision": 0}])
    );
    assert!(listed["members"]
        .as_array()
        .unwrap()
        .contains(&json!({"member": &peer, "generation": 1})));
    assert_eq!(listed, port.send(observe_timeouts("owner")));
    port.reject(observe_timeouts("plain"), "denied");

    // A higher role shortens it and the owner ends it.
    let shorter = port.send(apply_timeout("admin", &peer, 1, 300, &test_nonce()));
    assert_eq!(shorter["revision"], 1, "{shorter}");
    let ended = port.send(apply_timeout("owner", &peer, 1, 1, &test_nonce()));
    assert_eq!(ended["revision"], 2, "{ended}");
    std::thread::sleep(Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&peer, "peer-back", None))["active"], true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_role_change_applies_to_the_next_kick_or_timeout() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    let db = fixture.database();
    join(&mut port, &["owner", "staff", "target"]);
    // This worker holds a grant from before every role change below.
    let staff = member("staff");
    let target = member("target");
    assert_eq!(second.send(proof(&staff, "staff-2", None))["active"], true);

    type Held<'a> = &'a [&'a str];
    let changes: [(Held, Held, Held, Held); 5] = [
        // The target was promoted, to an equal and to a higher role.
        (&["staff"], &["helper"], &["staff"], &["staff"]),
        (&["staff"], &["helper"], &["staff"], &["top"]),
        // Only the actor changed: demoted to an equal rank, to a lower rank,
        // and left without the permission.
        (
            &["staff", "top"],
            &["senior"],
            &["staff", "senior"],
            &["senior"],
        ),
        (&["staff", "top"], &["senior"], &["staff"], &["senior"]),
        (&["staff", "top"], &["senior"], &["top"], &["senior"]),
    ];
    for (staff_before, target_before, held_by_staff, held_by_target) in changes {
        assign(
            &mut port,
            "owner",
            &[("staff", 1, staff_before), ("target", 1, target_before)],
        );
        assert_eq!(
            second.send(json!({"op":"auth","session":hash("staff-2")}))["active"],
            true
        );
        assign(
            &mut port,
            "owner",
            &[("staff", 1, held_by_staff), ("target", 1, held_by_target)],
        );
        second.reject(
            apply_timeout("staff-2", &target, 1, 60, &test_nonce()),
            "denied",
        );
        second.reject(kick("staff-2", &target, 1, &test_nonce()), "denied");
    }
    assert_eq!(written(&db), (0, 0, 0));

    // Now commit the change while the action is running. The test holds a
    // role change open, so the action reads the old roles, meets the shared
    // fence, and must decide again from the new ones.
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let client = Client::with_uri_str(uri).checked();
    let raw = client.database("intercord");
    let changes: [(&str, Held, &str, &str); 5] = [
        ("timeout", &["staff"], "target", "top"),
        ("kick", &["staff"], "target", "top"),
        // Rank still allows this one, but the target became an administrator.
        ("timeout", &["staff", "top"], "target", "admin"),
        // The actor lost the role that put them above the target.
        ("timeout", &["staff"], "staff", "helper"),
        ("kick", &["staff"], "staff", "helper"),
    ];
    for (action, staff_roles, who, role) in changes {
        assign(
            &mut port,
            "owner",
            &[("staff", 1, staff_roles), ("target", 1, &["helper"])],
        );
        let mut session = client.start_session().run().checked();
        session.start_transaction().run().checked();
        raw.collection::<Document>("chat_counters")
            .update_one(doc! {"_id": key()}, doc! {"$inc": {"departures": 1_i64}})
            .session(&mut session)
            .run()
            .checked();
        let changed = raw
            .collection::<Document>("role_config")
            .update_one(
                doc! {"_id": key(), "assignments.member": member(who)},
                doc! {"$set": {"assignments.$.roleIds": [role]}, "$inc": {"revision": 1_i64}},
            )
            .session(&mut session)
            .run()
            .checked();
        assert_eq!(changed.modified_count, 1);
        let request = match action {
            "timeout" => apply_timeout("staff-2", &target, 1, 60, &test_nonce()),
            _ => kick("staff-2", &target, 1, &test_nonce()),
        };
        let reply = std::thread::scope(|scope| {
            let running = scope.spawn(|| second.send(request));
            std::thread::sleep(Duration::from_millis(500));
            let waited = !running.is_finished();
            session.commit_transaction().run().checked();
            let reply = running.join().unwrap();
            assert!(waited, "{action} did not wait for the role change: {reply}");
            reply
        });
        assert_eq!(
            reply,
            json!({"ok": false, "error": "denied"}),
            "{action} used the roles from before {who} got {role}"
        );
    }
    assert_eq!(written(&db), (0, 0, 0));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn exact_retries_keep_their_receipt_after_ranks_change() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let db = fixture.database();
    join(&mut port, &["owner", "staff", "muted", "removed"]);
    assign(
        &mut port,
        "owner",
        &[
            ("staff", 1, &["staff"]),
            ("muted", 1, &["helper"]),
            ("removed", 1, &["helper"]),
        ],
    );
    let muted = member("muted");
    let removed = member("removed");
    let (timeout_id, kick_id) = (test_nonce(), test_nonce());
    let timeout = |seed: &str| apply_timeout(seed, &muted, 1, 1, &timeout_id);
    let removal = |seed: &str| kick(seed, &removed, 1, &kick_id);
    let mut applied = port.send(timeout("staff"));
    assert_eq!(applied["retry"], false, "{applied}");
    let mut kicked = port.send(removal("staff"));
    assert_eq!(kicked["retry"], false, "{kicked}");
    applied["retry"] = json!(true);
    kicked["retry"] = json!(true);
    assert_eq!(
        port.send(proof(&removed, "removed-back", Some(2)))["revision"],
        3
    );

    // Both targets now stand above the actor.
    assign(
        &mut port,
        "owner",
        &[
            ("staff", 1, &["staff"]),
            ("muted", 1, &["top"]),
            ("removed", 3, &["top"]),
        ],
    );
    let check = |port: &mut Port, seed: &str| {
        assert_eq!(port.send(timeout(seed)), applied);
        assert_eq!(port.send(removal(seed)), kicked);
        // Only the exact request is a retry. Changed intent conflicts, and a
        // new request is judged by the current ranks.
        port.reject(apply_timeout(seed, &muted, 1, 2, &timeout_id), "conflict");
        port.reject(kick(seed, &muted, 1, &kick_id), "conflict");
        port.reject(apply_timeout(seed, &muted, 1, 1, &test_nonce()), "denied");
        port.reject(kick(seed, &muted, 1, &test_nonce()), "denied");
        port.reject(kick(seed, &removed, 3, &test_nonce()), "denied");
        assert_eq!(written(&db), (1, 1, 1));
    };
    check(&mut port, "staff");
    drop(port);
    let mut port = Port::start(&fixture);
    for name in ["owner", "staff"] {
        let seed = format!("{name}-2");
        assert_eq!(port.send(proof(&member(name), &seed, None))["active"], true);
    }
    check(&mut port, "staff-2");

    // A target who has since become the owner is the highest rank of all.
    std::thread::sleep(Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&muted, "muted-2", None))["active"], true);
    let consent =
        port.send(json!({"op":"consent_ownership","session":hash("muted-2"),"revision":0}));
    assert_eq!(consent["ok"], true, "{consent}");
    let transfer = port.send(json!({"op":"transfer_ownership","session":hash("owner-2"),
        "target":&muted,"target_generation":1,"revision":0}));
    assert_eq!(transfer["ok"], true, "{transfer}");
    check(&mut port, "staff-2");

    // Without the permission itself there is no retry either.
    // An owner may not drop their own assignment, so keep it.
    assign(
        &mut port,
        "muted-2",
        &[("staff", 1, &["senior"]), ("muted", 1, &["top"])],
    );
    port.reject(timeout("staff-2"), "denied");
    port.reject(removal("staff-2"), "denied");
    assert_eq!(written(&db), (1, 1, 1));
}
