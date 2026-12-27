//! Ownership transfers whose reply was lost.
use super::*;
use std::{
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEXT: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER: &str = "m_ccccccccccccccccccccccccccccccccccccccccccc";

fn transfer(seed: &str, target: &str, revision: i64, request_id: &str) -> Value {
    json!({"op":"transfer_ownership","session":hash(seed),"target":target,
        "target_generation":1,"revision":revision,"request_id":request_id})
}

fn consent(port: &mut Port, seed: &str, revision: i64) {
    let reply =
        port.send(json!({"op":"consent_ownership","session":hash(seed),"revision":revision}));
    assert_eq!(reply["ok"], true);
}

fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for (member, seed) in [(OWNER, "owner"), (NEXT, "next"), (OTHER, "other")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    consent(&mut port, "next", 0);
    port
}

// Kept separate from the regular helpers so the deadline test can exercise
// the transfer boundary without duplicating its setup in another module.
pub(super) fn start_for_deadline(fixture: &Fixture) -> Port {
    start(fixture)
}

pub(super) fn transfer_for_deadline(
    seed: &str,
    target: &str,
    revision: i64,
    request_id: &str,
) -> Value {
    transfer(seed, target, revision, request_id)
}

pub(super) fn transfer_count(fixture: &Fixture) -> u64 {
    transfers(fixture)
}

fn transfers(fixture: &Fixture) -> u64 {
    fixture
        .database()
        .collection::<Document>("audit")
        .count_documents(doc! {"event":"ownership_transferred"})
        .run()
        .checked()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repeat_after_a_restart_returns_the_first_result() {
    let mut fixture = Fixture::create();
    let mut port = start(&fixture);
    let request = transfer("owner", NEXT, 0, "move-1");
    let answer = |retry: bool| json!({"ok":true,"member":NEXT,"revision":1,"retry":retry});
    assert_eq!(port.send(request.clone()), answer(false));
    assert_eq!(port.send(request), answer(true));

    // The worker and the database restart, and the owner signs in again.
    drop(port);
    fixture.stop();
    fixture.start();
    fixture.database(); // Waits until it accepts writes.
    let mut port = Port::start(&fixture);
    for (member, seed) in [
        (OWNER, "again"),
        (NEXT, "next-again"),
        (OTHER, "other-again"),
    ] {
        assert_eq!(port.send(proof(member, seed, None))["active"], true);
    }
    assert_eq!(
        port.send(transfer("again", NEXT, 0, "move-1")),
        answer(true)
    );
    assert_eq!(transfers(&fixture), 1);

    // Nobody else can use the receipt, and it proves only this one request.
    port.reject(transfer("other-again", NEXT, 0, "move-1"), "denied");
    for changed in [
        transfer("again", OTHER, 0, "move-1"),
        transfer("again", NEXT, 1, "move-1"),
        transfer("again", NEXT, 0, "move-2"),
    ] {
        port.reject(changed, "denied");
    }
    let mut generation = transfer("again", NEXT, 0, "move-1");
    generation["target_generation"] = json!(2);
    port.reject(generation, "denied");

    // The new owner cannot spend a used request ID on another transfer.
    consent(&mut port, "other-again", 1);
    port.reject(transfer("next-again", OTHER, 1, "move-1"), "conflict");
    let onward = port.send(transfer("next-again", OTHER, 1, "move-2"));
    assert_eq!(
        onward,
        json!({"ok":true,"member":OTHER,"revision":2,"retry":false})
    );
    // The first receipt still answers after a later transfer.
    assert_eq!(
        port.send(transfer("again", NEXT, 0, "move-1")),
        answer(true)
    );
    assert_eq!(transfers(&fixture), 2);

    // A new membership of the former owner has no claim to it.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("again")}))["ok"],
        true
    );
    assert_eq!(port.send(proof(OWNER, "rejoined", Some(2)))["revision"], 3);
    port.reject(transfer("rejoined", NEXT, 0, "move-1"), "denied");
}

/// The commit takes effect, but MongoDB's answer to it never arrives.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_transfer_with_a_lost_commit_reply_happens_once() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["commitTransaction"],
            "writeConcernError": {"code": 91, "errmsg": "shutting down"}
        },
    );
    // The driver takes the server for gone and needs about ten seconds to find
    // it again. The deadline comes first. By then the commit has been sent, so
    // the worker must not claim that nothing was changed.
    let request = transfer("owner", NEXT, 0, "move-1");
    let reply = port.send(request.clone());
    assert_eq!(reply, json!({"ok":false,"error":"unknown"}));
    assert_eq!(transfers(&fixture), 1);

    let started = Instant::now();
    let repeat = loop {
        let reply = port.send(request.clone());
        if reply["ok"] == true {
            break reply;
        }
        // Nothing else can go wrong while the server is being found.
        assert_eq!(reply["error"], "unavailable");
        assert!(started.elapsed() < Duration::from_secs(40), "never found");
        thread::sleep(Duration::from_millis(200));
    };
    assert_eq!(
        (&repeat["retry"], &repeat["revision"]),
        (&json!(true), &json!(1))
    );
    assert_eq!(transfers(&fixture), 1);
}

/// Two workers receive the same request at the same moment.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_same_transfer_at_once_happens_once() {
    let fixture = Fixture::create();
    let mut first = start(&fixture);
    let mut second = Port::start(&fixture);
    assert_eq!(second.send(proof(OWNER, "elsewhere", None))["active"], true);
    let (one, two) = thread::scope(|scope| {
        let one = scope.spawn(|| first.send(transfer("owner", NEXT, 0, "move-1")));
        let two = scope.spawn(|| {
            thread::sleep(Duration::from_millis(1));
            second.send(transfer("elsewhere", NEXT, 0, "move-1"))
        });
        (one.join().unwrap(), two.join().unwrap())
    });
    assert_eq!((&one["ok"], &two["ok"]), (&json!(true), &json!(true)));
    assert_ne!(one["retry"], two["retry"]);
    assert_eq!(transfers(&fixture), 1);
}

/// The first attempt does all its writes and then fails to commit. A receipt
/// that was not part of it would now report a transfer that never happened.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_receipt_exists_only_together_with_its_transfer() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["commitTransaction"], "errorCode": 251,
            "errorLabels": ["TransientTransactionError"]
        },
    );
    let reply = port.send(transfer("owner", NEXT, 0, "move-1"));
    assert_eq!(
        reply,
        json!({"ok":true,"member":NEXT,"revision":1,"retry":false})
    );
    let state = port.send(json!({"op":"ownership","session":hash("next")}));
    assert_eq!(state["owner"], NEXT);
    assert_eq!(transfers(&fixture), 1);
}
