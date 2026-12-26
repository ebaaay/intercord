//! Commands that the database answers too late, or never within their time.
use super::*;
use std::{
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn within(port: &mut Port, ms: u64, command: Value) -> (Value, Duration) {
    let started = Instant::now();
    let reply = port.send_bytes(format!(r#"{{"within_ms":{ms},"command":{command}}}"#).as_bytes());
    (reply, started.elapsed())
}

fn message(nonce: &str) -> Value {
    let mut request = post("owner", "Hello");
    request["nonce"] = json!(nonce);
    request
}

fn messages(fixture: &Fixture) -> u64 {
    let db = fixture.database();
    let rows = db.collection::<Document>("messages");
    rows.count_documents(doc! {}).run().checked()
}

/// Delay every matching command by this long.
fn slow(fixture: &Fixture, command: &str, ms: i64) {
    let mut data = doc! {
        "failCommands": [command], "blockConnection": true, "blockTimeMS": ms
    };
    if command == "find" {
        data.insert("namespace", "intercord.role_config");
    }
    fixture.fail_commands("alwaysOn", data);
}

fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    assert_eq!(port.send(proof(OWNER, "owner", Some(0)))["revision"], 1);
    port
}

fn refused(error: &str) -> Value {
    json!({"ok":false,"error":error})
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_slow_command_ends_at_its_deadline_and_never_commits() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "find", 2_000);
    let (reply, took) = within(&mut port, 400, message("late"));
    assert_eq!(reply, refused("unavailable"));
    assert!((400..1_200).contains(&took.as_millis()), "took {took:?}");

    // The next command does not wait for the slow one, and the session lives.
    let (reply, took) = within(
        &mut port,
        2_000,
        json!({"op":"auth","session":hash("owner")}),
    );
    assert_eq!(reply["ok"], true);
    assert!(took < Duration::from_millis(1_000), "took {took:?}");

    // The server lets the slow command go on. It must not commit any more.
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(3));
    assert_eq!(messages(&fixture), 0);
    let (reply, _) = within(&mut port, 4_000, message("late"));
    assert_eq!(
        (&reply["ok"], &reply["replay"]),
        (&json!(true), &json!(false))
    );
    assert_eq!(messages(&fixture), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_slow_commit_is_reported_as_unknown() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "commitTransaction", 1_500);
    let (reply, took) = within(&mut port, 500, message("slow"));
    assert_eq!(reply, refused("unknown"));
    assert!(took < Duration::from_millis(1_300), "took {took:?}");

    // This commit did happen. An exact repeat finds it.
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(2));
    assert_eq!(messages(&fixture), 1);
    let (reply, _) = within(&mut port, 4_000, message("slow"));
    assert_eq!(
        (&reply["ok"], &reply["replay"]),
        (&json!(true), &json!(true))
    );
    assert_eq!(messages(&fixture), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn retries_stop_at_the_deadline() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    fixture.fail_commands(
        "alwaysOn",
        doc! {
            "failCommands": ["find"], "namespace": "intercord.role_config", "errorCode": 112,
            "errorLabels": ["TransientTransactionError"]
        },
    );
    let (reply, took) = within(&mut port, 700, message("retried"));
    assert_eq!(reply, refused("unavailable"));
    assert!((300..1_500).contains(&took.as_millis()), "took {took:?}");
    fixture.fail_commands("off", doc! {});
    let (reply, _) = within(&mut port, 4_000, message("retried"));
    assert_eq!(reply["replay"], false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn stuck_commands_do_not_pile_up() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "find", 3_000);
    for nonce in ["one", "two", "three", "four"] {
        let (reply, _) = within(&mut port, 100, message(nonce));
        assert_eq!(reply, refused("unavailable"));
    }
    // All four still wait for the server, so the fifth is refused at once.
    let (reply, took) = within(&mut port, 2_000, message("five"));
    assert_eq!(reply, refused("unavailable"));
    assert!(took < Duration::from_millis(100), "took {took:?}");
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(4));
    let (reply, _) = within(&mut port, 4_000, message("five"));
    assert_eq!(reply["replay"], false);
    assert_eq!(messages(&fixture), 1);
}
