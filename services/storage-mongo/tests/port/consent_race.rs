//! An ownership consent must not survive a timeout or departure it raced.
use super::*;
use mongodb::sync::Client;
use std::time::{Duration, Instant};

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn consent(seed: &str, revision: i64) -> Value {
    json!({"op":"consent_ownership","session":hash(seed),"revision":revision})
}

fn transfer(seed: &str, target: &str) -> Value {
    json!({"op":"transfer_ownership","session":hash(seed),
        "target":target,"target_generation":1,"revision":0})
}

fn consents(db: &Database, target: &str) -> u64 {
    db.collection::<Document>("ownership_consents")
        .count_documents(doc! {"_id": member_key(target)})
        .run()
        .checked()
}

/// How often the shared fence was written without a post.
fn departures(db: &Database) -> i64 {
    let row = db
        .collection::<Document>("chat_counters")
        .find_one(doc! {"_id": key()})
        .run()
        .checked()
        .unwrap();
    row.get("departures").map_or(0, |n| n.as_i64().unwrap())
}

/// The worker's own account may not pause commits or read server counters.
/// Sign in with the fixture's replica set key instead.
fn server_admin(fixture: &Fixture) -> Database {
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let key = fs::read_to_string(fixture.dir.join("key")).unwrap();
    let (_, host) = uri.split_once('@').unwrap();
    let (socket, _) = host.split_once('/').unwrap();
    Client::with_uri_str(format!(
        "mongodb://__system:{key}@{socket}/admin?authSource=local&directConnection=true"
    ))
    .checked()
    .database("admin")
}

fn aborted_transactions(admin: &Database) -> i64 {
    let status = admin.run_command(doc! {"serverStatus": 1}).run().checked();
    let transactions = status.get_document("transactions").unwrap();
    transactions.get_i64("totalAborted").unwrap()
}

/// Hold the next commit open, let `first` reach it, then send a consent.
/// Returns both replies and whether the consent met the open transaction.
fn consent_during(
    admin: &Database,
    (left, first): (&mut Port, Value),
    (right, consent): (&mut Port, Value),
) -> (Value, Value, bool) {
    let pause = admin
        .run_command(doc! {
            "configureFailPoint": "failCommand", "mode": {"times": 1},
            "data": {"failCommands": ["commitTransaction"],
                "blockConnection": true, "blockTimeMS": 3_000}
        })
        .run()
        .checked();
    let entered = pause.get("count").map_or(0, |n| {
        n.as_i64()
            .or_else(|| n.as_i32().map(i64::from))
            .expect("failpoint count")
    });
    std::thread::scope(|scope| {
        let holding = scope.spawn(|| left.send(first));
        // Every write of the first command is done and its commit is waiting.
        admin
            .run_command(doc! {"waitForFailPoint": "failCommand",
            "timesEntered": entered + 1, "maxTimeMS": 20_000})
            .run()
            .checked();
        let before = aborted_transactions(admin);
        let running = scope.spawn(|| right.send(consent));
        // Nothing else runs on this server, so an aborted transaction is the
        // consent meeting the open one.
        let mut met = false;
        while !met && !running.is_finished() && !holding.is_finished() {
            met = aborted_transactions(admin) > before;
            std::thread::sleep(Duration::from_millis(5));
        }
        (holding.join().unwrap(), running.join().unwrap(), met)
    })
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_consent_waits_for_a_timeout_or_departure() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let mut left = Port::start(&fixture);
    let mut right = Port::start(&fixture);
    let db = fixture.database();
    let admin = server_admin(&fixture);
    let [muted, kicked, gone, early] = ["muted", "kicked", "gone", "early"].map(member);
    assert_eq!(
        left.send(proof(&member("owner"), "owner", Some(0)))["revision"],
        1
    );
    for (id, name) in [
        (&muted, "muted"),
        (&kicked, "kicked"),
        (&gone, "gone"),
        (&early, "early"),
    ] {
        assert_eq!(left.send(proof(id, name, Some(0)))["revision"], 1);
        let resumed = right.send(proof(id, &format!("{name}-2"), None));
        assert_eq!(resumed["active"], true);
    }
    let refused = json!({"ok": false, "error": "unauthorized"});

    // There is no consent to delete yet, so only the fence can make these
    // transactions meet.
    let (timeout, reply, met) = consent_during(
        &admin,
        (
            &mut left,
            apply_timeout("owner", &muted, 1, 6, &test_nonce()),
        ),
        (&mut right, consent("muted-2", 0)),
    );
    assert_eq!(timeout["ok"], true, "{timeout}");
    let stored = consents(&db, &muted);
    let remaining = timeout["until"].as_i64().unwrap() - DateTime::now().timestamp_millis();
    std::thread::sleep(Duration::from_millis(remaining.max(0) as u64 + 100));
    // The timeout is over and nobody consented after it.
    let transferred = left.send(transfer("owner", &muted));
    assert_eq!(
        (reply, met, stored, transferred),
        (
            refused.clone(),
            true,
            0,
            json!({"ok": false, "error": "denied"})
        ),
        "consent reply, whether it met the timeout, consents stored, transfer after expiry"
    );

    for (first, id, seed) in [
        (
            kick("owner", &kicked, 1, &test_nonce()),
            &kicked,
            "kicked-2",
        ),
        (
            json!({"op":"leave","session":hash("gone")}),
            &gone,
            "gone-2",
        ),
    ] {
        let (departed, reply, met) =
            consent_during(&admin, (&mut left, first), (&mut right, consent(seed, 0)));
        assert_eq!(departed["ok"], true, "{seed}: {departed}");
        assert_eq!(
            (reply, met, consents(&db, id)),
            (refused.clone(), true, 0),
            "{seed}"
        );
    }

    // Repeating a stored consent does not wait, and does not save it either.
    assert_eq!(right.send(consent("early-2", 0))["ok"], true);
    let (timeout, reply, met) = consent_during(
        &admin,
        (
            &mut left,
            apply_timeout("owner", &early, 1, 60, &test_nonce()),
        ),
        (&mut right, consent("early-2", 0)),
    );
    assert_eq!(timeout["ok"], true, "{timeout}");
    assert_eq!(
        (reply["ok"].clone(), met, consents(&db, &early)),
        (json!(true), false, 0)
    );

    // A consent given after the timeout still works.
    assert_eq!(right.send(proof(&muted, "muted-3", None))["active"], true);
    assert_eq!(right.send(consent("muted-3", 0))["ok"], true);
    assert_eq!(left.send(transfer("owner", &muted))["revision"], 1);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_repeated_consent_writes_nothing() {
    let fixture = Fixture::create();
    let mut left = Port::start(&fixture);
    let mut right = Port::start(&fixture);
    let db = fixture.database();
    let target = member("target");
    for name in ["owner", "target"] {
        assert_eq!(
            left.send(proof(&member(name), name, Some(0)))["revision"],
            1
        );
    }
    assert_eq!(right.send(proof(&target, "target-2", None))["active"], true);
    let accepted = json!({"ok": true, "member": &target, "generation": 1, "revision": 0});
    let start = departures(&db);

    // A consent for another revision is refused before it can write, stored
    // or not. A member therefore has no second consent to alternate with.
    left.reject(consent("target", 1), "denied");
    assert_eq!((departures(&db), consents(&db, &target)), (start, 0));
    assert_eq!(left.send(consent("target", 0)), accepted);
    assert_eq!((departures(&db), consents(&db, &target)), (start + 1, 1));
    for _ in 0..20 {
        for (port, seed) in [(&mut left, "target"), (&mut right, "target-2")] {
            assert_eq!(port.send(consent(seed, 0)), accepted);
            port.reject(consent(seed, 1), "denied");
        }
    }
    assert_eq!((departures(&db), consents(&db, &target)), (start + 1, 1));

    // A repeat still needs a member who may act, and the stored consent is
    // still removed and still usable only once.
    let timeout = left.send(apply_timeout("owner", &target, 1, 1, &test_nonce()));
    assert_eq!(timeout["ok"], true, "{timeout}");
    right.reject(consent("target-2", 0), "unauthorized");
    assert_eq!((departures(&db), consents(&db, &target)), (start + 2, 0));
    std::thread::sleep(Duration::from_millis(1_300));
    assert_eq!(right.send(consent("target-2", 0)), accepted);
    assert_eq!((departures(&db), consents(&db, &target)), (start + 3, 1));
    assert_eq!(left.send(transfer("owner", &target))["revision"], 1);
    assert_eq!(consents(&db, &target), 0);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_consent_racing_a_timeout_never_outlives_it() {
    const ROUNDS: u64 = 150;
    let fixture = Fixture::create();
    let mut left = Port::start(&fixture);
    let mut right = Port::start(&fixture);
    let db = fixture.database();
    let target = member("target");
    for name in ["owner", "target"] {
        assert_eq!(
            left.send(proof(&member(name), name, Some(0)))["revision"],
            1
        );
    }
    assert_eq!(right.send(proof(&target, "target-2", None))["active"], true);

    // Only rounds in which both commands were running at once count as races.
    let (mut accepted, mut refused, mut survived) = (0, 0, Vec::new());
    for round in 0..ROUNDS {
        // Every third round repeats a consent that is already stored.
        let repeated = round % 3 == 2;
        if repeated {
            assert_eq!(right.send(consent("target-2", 0))["ok"], true);
        }
        // Sweep the start of each side over the length of one transaction, so
        // that some rounds overlap whatever the speed of the machine.
        let lead = Duration::from_micros(round / 2 % 25 * 400);
        let (first, second) = if round % 2 == 0 {
            (lead, Duration::ZERO)
        } else {
            (Duration::ZERO, lead)
        };
        let barrier = std::sync::Barrier::new(2);
        let ((timeout, began, ended), (consented, started, finished)) =
            std::thread::scope(|scope| {
                let running = scope.spawn(|| {
                    barrier.wait();
                    std::thread::sleep(first);
                    let started = Instant::now();
                    let reply = right.send(consent("target-2", 0));
                    (reply, started, Instant::now())
                });
                barrier.wait();
                std::thread::sleep(second);
                let began = Instant::now();
                let reply = left.send(apply_timeout("owner", &target, 1, 600, &test_nonce()));
                ((reply, began, Instant::now()), running.join().unwrap())
            });
        assert_eq!(timeout["ok"], true, "round {round}: {timeout}");
        let ok = consented["ok"] == true;
        assert!(
            ok || consented["error"] == "unauthorized",
            "round {round}: {consented}"
        );
        if !repeated && began < finished && started < ended {
            if ok {
                accepted += 1;
            } else {
                refused += 1;
            }
        }
        if consents(&db, &target) != 0 {
            survived.push(round);
        }
        // Start the next round without a timeout or a consent.
        for name in ["member_timeouts", "ownership_consents"] {
            db.collection::<Document>(name)
                .delete_many(doc! {})
                .run()
                .checked();
        }
    }
    println!("races: {accepted} consents accepted, {refused} refused");
    assert!(
        survived.is_empty(),
        "the consent outlived the timeout in {} of {ROUNDS} rounds: {survived:?}",
        survived.len()
    );
    assert!(
        accepted > 0 && refused > 0,
        "the races never went both ways: {accepted} accepted, {refused} refused"
    );
}
