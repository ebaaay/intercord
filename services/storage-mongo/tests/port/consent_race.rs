//! An ownership consent must not survive a timeout or departure it raced.
use super::*;
use mongodb::sync::{Client, ClientSession};
use std::time::Duration;

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn consent(seed: &str) -> Value {
    json!({"op":"consent_ownership","session":hash(seed),"revision":0})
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

/// Send a consent while another writer's transaction is still open, then
/// commit that transaction. Returns the reply and whether it had to wait.
fn consent_during(
    client: &Client,
    port: &mut Port,
    seed: &str,
    write: impl Fn(&mut ClientSession, &Database),
) -> (Value, bool) {
    let db = client.database("intercord");
    let mut session = client.start_session().run().checked();
    session.start_transaction().run().checked();
    write(&mut session, &db);
    // Every timeout and departure also writes the shared fence.
    db.collection::<Document>("chat_counters")
        .update_one(doc! {"_id": key()}, doc! {"$inc": {"departures": 1_i64}})
        .session(&mut session)
        .run()
        .checked();
    std::thread::scope(|scope| {
        let running = scope.spawn(|| port.send(consent(seed)));
        std::thread::sleep(Duration::from_millis(500));
        let waited = !running.is_finished();
        session.commit_transaction().run().checked();
        (running.join().unwrap(), waited)
    })
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_consent_waits_for_a_timeout_or_departure() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let db = fixture.database();
    for name in ["owner", "muted", "gone"] {
        assert_eq!(
            port.send(proof(&member(name), name, Some(0)))["revision"],
            1
        );
    }
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let client = Client::with_uri_str(uri).checked();
    let refused = json!({"ok": false, "error": "unauthorized"});

    // The same writes as `apply_timeout`, held open. There is no consent to
    // delete yet, so only the fence can make the two transactions meet.
    let muted = member("muted");
    let until = DateTime::now().timestamp_millis() + 2_000;
    let (reply, waited) = consent_during(&client, &mut port, "muted", |session, db| {
        db.collection::<Document>("member_timeouts")
            .insert_one(doc! {"_id": member_key(&muted), "generation": 1_i64,
            "until": until, "revision": 0_i64, "requestId": test_nonce()})
            .session(session)
            .run()
            .checked();
    });
    let left = consents(&db, &muted);
    let remaining = until - DateTime::now().timestamp_millis();
    std::thread::sleep(Duration::from_millis(remaining.max(0) as u64 + 100));
    // The timeout is over and nobody consented after it.
    let transferred = port.send(transfer("owner", &muted));
    assert_eq!(
        (reply, waited, left, transferred),
        (
            refused.clone(),
            true,
            0,
            json!({"ok": false, "error": "denied"})
        ),
        "consent reply, whether it waited, consents left, transfer after expiry"
    );

    // The same for a departure.
    let gone = member("gone");
    let (reply, waited) = consent_during(&client, &mut port, "gone", |session, db| {
        let result = db
            .collection::<Document>("members")
            .replace_one(
                doc! {"_id": member_key(&gone), "active": true},
                doc! {"_id": member_key(&gone), "active": false, "generation": 2_i64,
                "discord_id": canonical(&gone)},
            )
            .session(session)
            .run()
            .checked();
        assert_eq!(result.modified_count, 1);
    });
    assert_eq!((reply, waited, consents(&db, &gone)), (refused, true, 0));

    // A consent given after the timeout still works.
    assert_eq!(port.send(proof(&muted, "muted-2", None))["active"], true);
    assert_eq!(port.send(consent("muted-2"))["ok"], true);
    assert_eq!(port.send(transfer("owner", &muted))["revision"], 1);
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

    let (mut accepted, mut survived) = (0, Vec::new());
    for round in 0..ROUNDS {
        // Sweep the start of each side over the length of one transaction, so
        // that some rounds overlap whatever the speed of the machine.
        let lead = Duration::from_micros(round / 2 % 25 * 400);
        let (first, second) = if round % 2 == 0 {
            (lead, Duration::ZERO)
        } else {
            (Duration::ZERO, lead)
        };
        let barrier = std::sync::Barrier::new(2);
        let (timeout, consented) = std::thread::scope(|scope| {
            let running = scope.spawn(|| {
                barrier.wait();
                std::thread::sleep(first);
                right.send(consent("target-2"))
            });
            barrier.wait();
            std::thread::sleep(second);
            let timeout = left.send(apply_timeout("owner", &target, 1, 600, &test_nonce()));
            (timeout, running.join().unwrap())
        });
        assert_eq!(timeout["ok"], true, "round {round}: {timeout}");
        if consented["ok"] == true {
            accepted += 1;
        } else {
            assert_eq!(consented["error"], "unauthorized", "round {round}");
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
    println!("{accepted} of {ROUNDS} consents were accepted");
    assert!(
        survived.is_empty(),
        "the consent outlived the timeout in {} of {ROUNDS} rounds: {survived:?}",
        survived.len()
    );
}
