//! Commands that the database answers too late, or never within their time.
use super::*;
use std::{
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MEMBER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TRANSFER_TARGET: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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
    for (member, seed) in [(OWNER, "owner"), (MEMBER, "member")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    port
}

fn kick_member() -> Value {
    kick("owner", MEMBER, 1, "kick-1")
}

fn kicked(fixture: &Fixture) -> bool {
    let db = fixture.database();
    let rows = db.collection::<Document>("members");
    let row = rows
        .find_one(doc! {"_id": member_key(MEMBER)})
        .run()
        .checked()
        .unwrap();
    !row.get_bool("active").unwrap()
}

/// The next commit takes effect, but its answer says that the server is
/// shutting down. The driver looks for the server again for some seconds, and
/// `later` applies to the commits that it then repeats.
fn lost_commit(fixture: &Fixture, port: &mut Port, later: Document, mode: Document) -> Value {
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["commitTransaction"],
            "writeConcernError": {"code": 91, "errmsg": "shutting down"}
        },
    );
    let reply = thread::scope(|scope| {
        scope.spawn(|| {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !kicked(fixture) {
                assert!(Instant::now() < deadline, "the first commit never came");
                thread::sleep(Duration::from_millis(20));
            }
            fixture.fail_commands(mode, later);
        });
        within(port, 40_000, kick_member()).0
    });
    fixture.fail_commands("off", doc! {});
    reply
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

/// The three mutations all use the same deadline fence. If MongoDB accepts
/// their commit after the caller has given up, the caller must hear `unknown`
/// and the durable row must be present exactly once.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn post_kick_and_transfer_commits_after_the_deadline_are_unknown_but_stored() {
    // A post is replayed by its nonce.
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "commitTransaction", 1_500);
    assert_eq!(
        within(&mut port, 500, message("boundary-post")).0,
        refused("unknown")
    );
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(2));
    assert_eq!(messages(&fixture), 1);
    assert_eq!(port.send(message("boundary-post"))["replay"], true);

    // A kick is replayed by its request ID.
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "commitTransaction", 1_500);
    assert_eq!(within(&mut port, 500, kick_member()).0, refused("unknown"));
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(2));
    assert!(kicked(&fixture));
    assert_eq!(port.send(kick_member())["retry"], true);

    // A transfer's durable receipt is committed with the ownership row.
    let fixture = Fixture::create();
    let mut port = super::transfers::start_for_deadline(&fixture);
    slow(&fixture, "commitTransaction", 1_500);
    let request =
        super::transfers::transfer_for_deadline("owner", TRANSFER_TARGET, 0, "boundary-transfer");
    assert_eq!(
        within(&mut port, 500, request.clone()).0,
        refused("unknown")
    );
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(2));
    let state = port.send(json!({"op":"ownership","session":hash("member")}));
    assert_eq!(state["owner"], TRANSFER_TARGET);
    assert_eq!(super::transfers::transfer_count(&fixture), 1);
    assert_eq!(port.send(request)["retry"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repeated_nonce_is_safe_while_the_first_worker_attempt_is_still_running() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "find", 1_000);
    let replies =
        port.send_pipelined(&[(300, message("same-nonce")), (4_000, message("same-nonce"))]);
    assert_eq!(replies[0], refused("unavailable"));
    assert_eq!(replies[1]["ok"], true);
    assert_eq!(replies[1]["replay"], false);
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(2));
    assert_eq!(messages(&fixture), 1);
    assert_eq!(port.send(message("same-nonce"))["replay"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn four_requests_on_one_worker_keep_their_own_nonce_after_late_answers() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "find", 3_000);
    let requests: Vec<_> = ["one", "two", "three", "four"]
        .into_iter()
        .map(|nonce| (100, message(nonce)))
        .collect();
    let replies = port.send_pipelined(&requests);
    assert!(replies.iter().all(|reply| *reply == refused("unavailable")));

    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(4));
    for nonce in ["one", "two", "three", "four"] {
        let reply = port.send(message(nonce));
        assert_eq!(reply["ok"], true, "nonce {nonce}");
        assert_eq!(reply["replay"], false, "nonce {nonce}");
    }
    assert_eq!(messages(&fixture), 4);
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

/// Any error to a repeated commit says nothing about the first one.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_failed_repeat_of_a_commit_is_unknown_not_unchanged() {
    for code in [13, 11_601] {
        let fixture = Fixture::create();
        let mut port = start(&fixture);
        let later = doc! {"failCommands": ["commitTransaction"], "errorCode": code};
        let reply = lost_commit(&fixture, &mut port, later, doc! {"times": 1_000});
        assert!(kicked(&fixture));
        assert_eq!(reply, refused("unknown"), "code {code}");
        assert_eq!(port.send(kick_member())["retry"], true);
    }
}

/// The driver's rules allow running the transaction again after an unclear
/// commit. The receipt then answers, and nothing happens twice.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_transaction_that_runs_again_after_an_unclear_commit_happens_once() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let later = doc! {
        "failCommands": ["commitTransaction"], "errorCode": 251,
        "errorLabels": ["TransientTransactionError"]
    };
    let reply = lost_commit(&fixture, &mut port, later, doc! {"times": 1});
    assert_eq!(
        (&reply["ok"], &reply["retry"]),
        (&json!(true), &json!(true))
    );
    assert_eq!(reply["revision"], 2);
    assert_counts(&fixture.database(), &[("members", 2)]);
}

/// The last write of the transaction is the slow one, so only the commit is
/// left when the server answers.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_command_whose_last_write_is_late_does_not_commit() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["insert"], "namespace": "intercord.nonces",
            "blockConnection": true, "blockTimeMS": 1_500
        },
    );
    let (reply, took) = within(&mut port, 500, message("late"));
    assert_eq!(reply, refused("unavailable"));
    assert!(took < Duration::from_millis(1_300), "took {took:?}");
    thread::sleep(Duration::from_secs(3));
    assert_eq!(messages(&fixture), 0);
    let (reply, _) = within(&mut port, 4_000, message("late"));
    assert_eq!(reply["replay"], false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn signing_out_works_while_four_commands_are_stuck() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "find", 2_000);
    for nonce in ["one", "two", "three", "four"] {
        assert_eq!(
            within(&mut port, 100, message(nonce)).0,
            refused("unavailable")
        );
    }
    let sign_out = json!({"op":"revoke","session":hash("member")});
    let (reply, took) = within(&mut port, 1_000, sign_out);
    assert_eq!(reply, json!({"ok":true}));
    assert!(took < Duration::from_millis(100), "took {took:?}");
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(3));
    port.reject(
        json!({"op":"auth","session":hash("member")}),
        "unauthorized",
    );
}

/// A seat outlives the check that granted it. While the commit of a kick is
/// open, that check would still find an active member.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn no_voice_seat_while_a_kick_is_undecided() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let channels = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"voice","name":"voice","type":"voice","position":1}
    ]);
    assert_eq!(
        port.send(replace_channels("owner", 0, channels))["ok"],
        true
    );
    let everyone = json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
            "permissions":(1_u64 << 10 | 1 << 20).to_string()}],
        "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
    assert_eq!(port.send(everyone)["ok"], true);
    let seat = |seed: &str| json!({"op":"voice_admit","session":hash(seed),"channel":"voice","seat":"listen"});
    assert_eq!(port.send(seat("member"))["ok"], true);

    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["commitTransaction"], "blockConnection": true,
            "blockTimeMS": 1_500
        },
    );
    assert_eq!(within(&mut port, 300, kick_member()).0, refused("unknown"));
    assert_eq!(
        within(&mut port, 1_000, seat("member")).0,
        refused("unavailable")
    );
    // Commands whose answer does not outlive the check go on.
    let auth = json!({"op":"auth","session":hash("owner")});
    assert_eq!(within(&mut port, 1_000, auth).0["ok"], true);

    thread::sleep(Duration::from_millis(2_500));
    assert!(kicked(&fixture));
    port.reject(seat("member"), "unauthorized");
    assert_eq!(port.send(seat("owner"))["ok"], true);
}
