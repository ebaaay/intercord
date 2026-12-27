//! Ending a timeout, and the reason a moderator may give for each action.
use super::*;
use std::time::Duration;

const ROLES: [(&str, u16, u64); 4] = [
    ("everyone", 0, 68_608),
    ("staff", 1, 1 << 1 | 1 << 40),
    ("admin", 2, 1 << 3),
    ("kicker", 3, 1 << 1),
];

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn remove_timeout(seed: &str, target: &str, generation: i64, request_id: &str) -> Value {
    json!({"op":"remove_timeout","session":hash(seed),"target":target,
        "target_generation":generation,"request_id":request_id})
}

fn because(mut request: Value, reason: &str) -> Value {
    request["reason"] = json!(reason);
    request
}

fn assign(port: &mut Port, assignments: &[(&str, i64, &str)]) {
    let current = port.send(json!({"op":"roles","session":hash("owner")}));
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
        .map(|(name, generation, role)| {
            json!({"member":member(name),"generation":generation,"roleIds":[role]})
        })
        .collect::<Vec<_>>();
    let reply = port.send(json!({
        "op":"replace_roles","session":hash("owner"),"revision":current["revision"],
        "roles":roles,"assignments":assignments,
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(reply["ok"], true, "{reply}");
}

fn start(fixture: &Fixture, names: &[&str]) -> Port {
    let mut port = Port::start(fixture);
    for name in names {
        let joined = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(joined["revision"], 1, "{name}: {joined}");
    }
    port
}

fn receipt(db: &Database, event: &str, request_id: &str) -> Option<Document> {
    let mut id = key();
    id.insert("event", event);
    id.insert("request", request_id);
    db.collection::<Document>("audit")
        .find_one(doc! {"_id": id})
        .run()
        .checked()
}

fn stored_timeout(db: &Database, target: &str) -> Document {
    db.collection::<Document>("member_timeouts")
        .find_one(doc! {"_id": member_key(target)})
        .run()
        .checked()
        .unwrap()
}

fn denied() -> Value {
    json!({"ok": false, "error": "denied"})
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_moderator_ends_a_timeout_at_once() {
    let fixture = Fixture::create();
    let names = [
        "owner", "staff", "peer", "kicker", "plain", "target", "admin", "boss",
    ];
    let mut port = start(&fixture, &names);
    let mut second = Port::start(&fixture);
    let db = fixture.database();
    let [target, peer, admin, owner] = ["target", "peer", "admin", "owner"].map(member);
    assign(
        &mut port,
        &[
            ("staff", 1, "staff"),
            ("peer", 1, "staff"),
            ("kicker", 1, "kicker"),
        ],
    );
    assert_eq!(
        second.send(proof(&target, "target-2", None))["active"],
        true
    );

    // Nothing is running yet.
    port.reject(remove_timeout("staff", &target, 1, "early"), "conflict");
    let applied = port.send(apply_timeout("staff", &target, 1, 600, &test_nonce()));
    assert_eq!(applied["ok"], true, "{applied}");
    second.reject(history("target-2"), "unauthorized");

    // Who may not end it: the member, someone without the permission, and a
    // kicker of a higher rank. An old generation or a stranger is not a target.
    port.reject(remove_timeout("target", &target, 1, "self"), "unauthorized");
    for actor in ["plain", "kicker"] {
        port.reject(remove_timeout(actor, &target, 1, "deny"), "denied");
    }
    port.reject(
        remove_timeout("staff", &target, 2, "generation"),
        "conflict",
    );
    port.reject(
        remove_timeout("staff", &member("nobody"), 1, "absent"),
        "denied",
    );
    port.reject(remove_timeout("staff", &owner, 1, "owner"), "denied");
    assert_eq!(
        stored_timeout(&db, &target).get_i64("until").ok(),
        applied["until"].as_i64()
    );

    let ended = port.send(because(
        remove_timeout("staff", &target, 1, "end"),
        "appealed",
    ));
    let answer =
        |retry: bool| json!({"ok":true,"member":&target,"generation":1,"revision":1,"retry":retry});
    assert_eq!(ended, answer(false));
    // The old session on the other worker works again without waiting.
    assert_eq!(second.send(history("target-2"))["ok"], true);
    assert_eq!(port.send(observe_timeouts("staff"))["timeouts"], json!([]));
    let row = stored_timeout(&db, &target);
    assert!(row.get_i64("until").unwrap() < applied["until"].as_i64().unwrap());
    assert_eq!(row.get_i64("revision"), Ok(1));
    let audit = receipt(&db, "timeout_removed", "end").unwrap();
    assert_eq!(audit.len(), 8);
    assert_eq!(audit.get_str("actor"), Ok(member("staff").as_str()));
    assert_eq!(audit.get_str("reason"), Ok("appealed"));

    // An exact retry repeats the answer, also on another worker, and leaves a
    // newer timeout alone. Changed intent conflicts, and so does a new request.
    port.reject(remove_timeout("staff", &target, 1, "again"), "conflict");
    let newer = port.send(apply_timeout("staff", &target, 1, 600, &test_nonce()));
    assert_eq!(newer["revision"], 2, "{newer}");
    assert_eq!(
        second.send(proof(&member("staff"), "staff-2", None))["active"],
        true
    );
    for (port, seed) in [(&mut port, "staff"), (&mut second, "staff-2")] {
        let exact = because(remove_timeout(seed, &target, 1, "end"), "appealed");
        assert_eq!(port.send(exact), answer(true));
        port.reject(remove_timeout(seed, &target, 1, "end"), "conflict");
        port.reject(
            because(remove_timeout(seed, &target, 1, "end"), "other"),
            "conflict",
        );
        port.reject(
            because(remove_timeout(seed, &peer, 1, "end"), "appealed"),
            "conflict",
        );
    }
    second.reject(history("target-2"), "unauthorized");

    // Rank decides as it does for a timeout. An administrator cannot be timed
    // out, but whoever outranks them can end one that is already running.
    let on_peer = port.send(apply_timeout("owner", &peer, 1, 600, &test_nonce()));
    assert_eq!(on_peer["ok"], true, "{on_peer}");
    port.reject(remove_timeout("staff", &peer, 1, "equal"), "denied");
    let on_admin = port.send(apply_timeout("owner", &admin, 1, 600, &test_nonce()));
    assert_eq!(on_admin["ok"], true, "{on_admin}");
    assign(
        &mut port,
        &[
            ("staff", 1, "staff"),
            ("admin", 1, "admin"),
            ("boss", 1, "admin"),
        ],
    );
    for actor in ["staff", "boss"] {
        port.reject(remove_timeout(actor, &admin, 1, "rank"), "denied");
    }
    let ended = port.send(remove_timeout("owner", &admin, 1, "admin"));
    assert_eq!(ended["revision"], 1, "{ended}");
    // It does not come back when they lose the role.
    assign(&mut port, &[("staff", 1, "staff")]);
    assert_eq!(port.send(proof(&admin, "admin-2", None))["active"], true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_timeout_is_removed_once_when_two_moderators_try() {
    const ROUNDS: usize = 40;
    let fixture = Fixture::create();
    let mut left = start(&fixture, &["owner", "target"]);
    let mut right = Port::start(&fixture);
    let db = fixture.database();
    let target = member("target");
    assert_eq!(
        right.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    for round in 0..ROUNDS {
        let applied = left.send(apply_timeout("owner", &target, 1, 600, &test_nonce()));
        let revision = applied["revision"].as_i64().unwrap();
        // The same request twice, or two different ones.
        let same = round % 2 == 0;
        let (one, two) = (format!("{round}-a"), format!("{round}-b"));
        let barrier = std::sync::Barrier::new(2);
        let (first, second) = std::thread::scope(|scope| {
            let running = scope.spawn(|| {
                barrier.wait();
                left.send(remove_timeout("owner", &target, 1, &one))
            });
            barrier.wait();
            let second = right.send(remove_timeout(
                "owner-2",
                &target,
                1,
                if same { &one } else { &two },
            ));
            (running.join().unwrap(), second)
        });
        let accepted = [&first, &second]
            .into_iter()
            .filter(|reply| reply["ok"] == true)
            .collect::<Vec<_>>();
        assert_eq!(accepted.len(), if same { 2 } else { 1 }, "{first} {second}");
        assert!(accepted
            .iter()
            .all(|reply| reply["revision"] == revision + 1));
        let written = accepted.iter().filter(|reply| reply["retry"] == false);
        assert_eq!(written.count(), 1, "{first} {second}");
        assert_eq!(
            stored_timeout(&db, &target).get_i64("revision"),
            Ok(revision + 1)
        );
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_reason_is_stored_with_a_kick_and_a_timeout() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "muted", "removed", "plain"]);
    let db = fixture.database();
    let [muted, removed, plain] = ["muted", "removed", "plain"].map(member);
    let timeout = |seed: &str| apply_timeout(seed, &muted, 1, 1, "a");
    let removal = |seed: &str| kick(seed, &removed, 1, "a");

    // A refused request leaves nothing behind.
    for request in [
        because(apply_timeout("plain", &muted, 1, 60, "no"), "spam"),
        because(kick("plain", &removed, 1, "no"), "spam"),
    ] {
        assert_eq!(port.send(request), denied());
    }
    assert_eq!(receipt(&db, "timeout_applied", "no"), None);
    assert_eq!(receipt(&db, "member_kicked", "no"), None);

    for (event, request, fields) in [
        ("timeout_applied", timeout("owner"), 10),
        ("member_kicked", removal("owner"), 8),
    ] {
        let mut answer = port.send(because(request.clone(), "Spam in #general 🙃"));
        assert_eq!(answer["retry"], false, "{answer}");
        // The reason is for the audit record. The answer does not repeat it.
        assert!(answer.get("reason").is_none());
        let row = receipt(&db, event, "a").unwrap();
        assert_eq!(row.len(), fields);
        assert_eq!(row.get_str("reason"), Ok("Spam in #general 🙃"));
        answer["retry"] = json!(true);
        assert_eq!(
            port.send(because(request.clone(), "Spam in #general 🙃")),
            answer
        );
        port.reject(request.clone(), "conflict");
        port.reject(because(request, "Spam"), "conflict");
    }

    // Without a reason the row is as before, and one appearing later conflicts.
    std::thread::sleep(Duration::from_millis(1_100));
    let bare = port.send(kick("owner", &plain, 1, "b"));
    assert_eq!(bare["ok"], true, "{bare}");
    assert_eq!(receipt(&db, "member_kicked", "b").unwrap().len(), 7);
    port.reject(because(kick("owner", &plain, 1, "b"), "late"), "conflict");
    assert_eq!(port.send(kick("owner", &plain, 1, "b"))["retry"], true);

    // Receipts outlive the worker.
    drop(port);
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    for request in [timeout("owner-2"), removal("owner-2")] {
        port.reject(request.clone(), "conflict");
        assert_eq!(
            port.send(because(request, "Spam in #general 🙃"))["retry"],
            true
        );
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_removal_waits_for_a_role_change_that_is_being_saved() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let mut left = start(&fixture, &["owner", "staff", "target"]);
    let mut right = Port::start(&fixture);
    let admin = server_admin(&fixture);
    let target = member("target");
    assign(&mut left, &[("staff", 1, "staff")]);
    assert_eq!(
        right.send(proof(&member("staff"), "staff-2", None))["active"],
        true
    );
    let applied = left.send(apply_timeout("owner", &target, 1, 600, &test_nonce()));
    assert_eq!(applied["ok"], true, "{applied}");

    // The moderator loses the role in the commit that the removal runs into.
    let demote = json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
            "permissions":"68608"}],
        "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
    let (demoted, reply, met) = while_committing(
        &admin,
        (&mut left, demote),
        (&mut right, remove_timeout("staff-2", &target, 1, "late")),
    );
    assert_eq!(demoted["ok"], true, "{demoted}");
    assert_eq!((reply, met), (denied(), true));
    assert_eq!(
        left.send(observe_timeouts("owner"))["timeouts"][0]["until"],
        applied["until"]
    );
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_removal_finds_a_timeout_whose_commit_is_still_open() {
    let fixture = Fixture::create();
    let mut left = start(&fixture, &["owner", "same", "other"]);
    let mut right = Port::start(&fixture);
    let db = fixture.database();
    assert_eq!(
        right.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    for (name, seed) in [("same", "owner"), ("other", "owner-2")] {
        let target = member(name);
        let applied = apply_timeout("owner", &target, 1, 600, name);
        undecided(&fixture, &mut left, applied);
        // The moderator changes their mind at once, here or on another worker.
        let port = if name == "same" {
            &mut left
        } else {
            &mut right
        };
        let (reply, _) = within(
            port,
            5_000,
            remove_timeout(seed, &target, 1, &format!("undo-{name}")),
        );
        assert_eq!(reply["ok"], true, "{name}: {reply}");
        let until = stored_timeout(&db, &target).get_i64("until").unwrap();
        assert!(until <= DateTime::now().timestamp_millis(), "{name}");
    }
}
