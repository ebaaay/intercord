//! Commands that the database answers too late, or never within their time.
use super::*;
use mongodb::bson::Bson;
use std::{
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MEMBER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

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

/// Kick the member and lose the answer, as `lose_answer` describes.
fn lost_commit(
    fixture: &Fixture,
    port: &mut Port,
    ms: u64,
    later: Document,
    mode: impl Into<Bson> + Send,
) -> Value {
    lose_answer(fixture, port, ms, later, mode, kick_member(), || {
        kicked(fixture)
    })
}

/// The next commit takes effect, but its answer says that the server is
/// shutting down. The driver looks for the server again for some seconds, and
/// `later` applies to the commits that it then repeats.
pub(super) fn lose_answer(
    fixture: &Fixture,
    port: &mut Port,
    ms: u64,
    later: Document,
    mode: impl Into<Bson> + Send,
    request: Value,
    committed: impl Fn() -> bool + Sync,
) -> Value {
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
            while !committed() {
                assert!(Instant::now() < deadline, "the first commit never came");
                thread::sleep(Duration::from_millis(20));
            }
            fixture.fail_commands(mode, later);
        });
        within(port, ms, request).0
    });
    fixture.fail_commands("off", doc! {});
    reply
}

fn refused(error: &str) -> Value {
    json!({"ok":false,"error":error})
}

/// The server would keep the open transaction for a minute, and with it the
/// row that every post changes.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_refused_commit_holds_up_no_other_worker() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let mut other = Port::start(&fixture);
    // The refusal comes in time, and after the deadline of the command.
    for (delay, ms) in [(0, 5_000), (1_500, 500)] {
        fixture.fail_commands(
            doc! {"times": 1},
            doc! {"failCommands": ["commitTransaction"], "errorCode": 8000,
            "blockConnection": delay > 0, "blockTimeMS": delay as i64},
        );
        let (lost, next) = (test_nonce(), test_nonce());
        let (reply, _) = within(&mut port, ms, message(&lost));
        assert_eq!(reply, refused("unknown"));
        thread::sleep(Duration::from_millis(delay + 500));
        let (reply, took) = within(&mut other, 5_000, message(&next));
        assert_eq!(reply["ok"], true, "{reply} after {took:?}");
        // Nothing of the first one is there, and a retry stores it once.
        assert_eq!(port.send(message(&lost))["replay"], false);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_slow_command_ends_at_its_deadline_and_never_commits() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let nonce = test_nonce();
    slow(&fixture, "find", 2_000);
    let (reply, took) = within(&mut port, 400, message(&nonce));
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
    let (reply, _) = within(&mut port, 4_000, message(&nonce));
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
    let nonce = test_nonce();
    slow(&fixture, "commitTransaction", 1_500);
    let (reply, took) = within(&mut port, 500, message(&nonce));
    assert_eq!(reply, refused("unknown"));
    assert!(took < Duration::from_millis(1_300), "took {took:?}");

    // This commit did happen. An exact repeat finds it.
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(2));
    assert_eq!(messages(&fixture), 1);
    let (reply, _) = within(&mut port, 4_000, message(&nonce));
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
    let nonce = test_nonce();
    fixture.fail_commands(
        "alwaysOn",
        doc! {
            "failCommands": ["find"], "namespace": "intercord.role_config", "errorCode": 112,
            "errorLabels": ["TransientTransactionError"]
        },
    );
    let (reply, took) = within(&mut port, 700, message(&nonce));
    assert_eq!(reply, refused("unavailable"));
    assert!((300..1_500).contains(&took.as_millis()), "took {took:?}");
    fixture.fail_commands("off", doc! {});
    let (reply, _) = within(&mut port, 4_000, message(&nonce));
    assert_eq!(reply["replay"], false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn stuck_commands_do_not_pile_up() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let nonce = test_nonce();
    slow(&fixture, "find", 3_000);
    for _ in 0..4 {
        let (reply, _) = within(&mut port, 100, message(&test_nonce()));
        assert_eq!(reply, refused("unavailable"));
    }
    // All four still wait for the server, so the fifth is refused at once.
    let (reply, took) = within(&mut port, 2_000, message(&nonce));
    assert_eq!(reply, refused("unavailable"));
    assert!(took < Duration::from_millis(100), "took {took:?}");
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(4));
    let (reply, _) = within(&mut port, 4_000, message(&nonce));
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
        let reply = lost_commit(&fixture, &mut port, 40_000, later, doc! {"times": 1_000});
        assert!(kicked(&fixture));
        assert_eq!(reply, refused("unknown"), "code {code}");
        assert_eq!(port.send(kick_member())["retry"], true);
    }
}

/// The kick is stored, and everything after its lost answer fails until the
/// deadline. The last error is harmless by itself, but must not be the answer.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn running_out_of_time_after_an_unclear_commit_is_unknown() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let later = doc! {
        "failCommands": ["commitTransaction", "find"], "errorCode": 251,
        "errorLabels": ["TransientTransactionError"]
    };
    let reply = lost_commit(&fixture, &mut port, 13_000, later, "alwaysOn");
    assert!(kicked(&fixture));
    assert_eq!(reply, refused("unknown"));
    assert_eq!(port.send(kick_member())["retry"], true);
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
    let reply = lost_commit(&fixture, &mut port, 40_000, later, doc! {"times": 1});
    assert_eq!(
        (&reply["ok"], &reply["retry"]),
        (&json!(true), &json!(true))
    );
    assert_eq!(reply["revision"], 2);
    assert_counts(&fixture.database(), &[("members", 2)]);
}

/// The same for a change to a channel. "Nothing changed" would be the only answer
/// that the gateway gets, and it would end no call and tell nobody.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_channel_change_found_after_an_unclear_commit_is_unknown() {
    let hide = json!({"op":"update_channel_permissions","session":hash("owner"),
        "channel":"voice","request_id":"hide-1","changes":[{"type":"role","id":"everyone",
            "from":{"allow":"0","deny":"0"},"to":{"allow":"0","deny":"1024"}}]});
    let delete = json!({"op":"delete_channel","session":hash("owner"),"channel":"voice",
        "name":"voice","request_id":"delete-1"});
    for request in [hide, delete] {
        let fixture = Fixture::create();
        let mut port = start(&fixture);
        open_voice(&mut port);
        let db = fixture.database();
        let revision = || {
            let rows = db.collection::<Document>("role_config");
            let row = rows.find_one(doc! {"_id": key()}).run().checked().unwrap();
            row.get_i64("revision").unwrap()
        };
        let before = revision();
        let later = doc! {
            "failCommands": ["commitTransaction"], "errorCode": 251,
            "errorLabels": ["TransientTransactionError"]
        };
        let once = doc! {"times": 1};
        let reply = lose_answer(
            &fixture,
            &mut port,
            40_000,
            later,
            once,
            request.clone(),
            || revision() > before,
        );
        assert_eq!(reply, refused("unknown"), "{}", request["op"]);
        assert_eq!(revision(), before + 1);
        // The client repeats its request and learns that it was saved.
        let repeat = port.send(request);
        assert_eq!(
            repeat,
            json!({"ok":true,"channel":"voice","retry":true,"changed":false,"voice":[]})
        );
        assert_eq!(revision(), before + 1);
    }
}

/// The transaction runs again after its first commit was saved, and then refuses
/// its own change: the revision is no longer the one that the request names, or
/// the actor has lost the right. No refusal may leave the worker then.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_refusal_after_an_unclear_commit_is_unknown() {
    let roles = json!({"op":"replace_roles","session":hash("owner"),"revision":2,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
            "permissions":"1024"}],
        "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
    let only_general = json!([{"id":"general","name":"general","type":"text","position":0}]);
    let transfer = json!({"op":"transfer_ownership","session":hash("owner"),"target":MEMBER,
        "target_generation":1,"revision":0});
    let leave = json!({"op":"leave","session":hash("member")});
    // With what an ordinary repeat is answered once the first one is known.
    for (request, repeat) in [
        (roles, "conflict"),
        (replace_channels("owner", 2, only_general), "conflict"),
        (transfer, "denied"),
        (leave, "unauthorized"),
    ] {
        let fixture = Fixture::create();
        let mut port = start(&fixture);
        open_voice(&mut port);
        let consent = json!({"op":"consent_ownership","session":hash("member"),"revision":0});
        assert_eq!(port.send(consent)["ok"], true);
        let db = fixture.database();
        let saved = || {
            let rows = db.collection::<Document>("audit");
            rows.count_documents(doc! {}).run().checked()
        };
        let before = saved();
        let later = doc! {
            "failCommands": ["commitTransaction"], "errorCode": 251,
            "errorLabels": ["TransientTransactionError"]
        };
        let once = doc! {"times": 1};
        let lost = request.clone();
        let op = request["op"].clone();
        let reply = lose_answer(&fixture, &mut port, 40_000, later, once, lost, || {
            saved() > before
        });
        assert_eq!(reply, refused("unknown"), "{op}");
        assert_eq!(saved(), before + 1, "{op}");
        // It may have taken a right away, so nobody gets a seat for now.
        port.reject(seat("owner"), "unavailable");
        // The doubt belongs to that one command.
        assert_eq!(port.send(request), refused(repeat), "{op}");
        assert_eq!(saved(), before + 1, "{op}");
    }
}

/// A refusal commits too, but it changes nothing. If the repeated commit gets its
/// answer, the refusal is certain, and nobody loses a seat for it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_refusal_whose_repeated_commit_is_answered_stays_a_refusal() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    open_voice(&mut port);
    let only_general = json!([{"id":"general","name":"general","type":"text","position":0}]);
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["commitTransaction"],
            "writeConcernError": {"code": 64, "errmsg": "waiting for replication timed out"}
        },
    );
    let reply = port.send(replace_channels("member", 2, only_general));
    fixture.fail_commands("off", doc! {});
    assert_eq!(reply, refused("denied"));
    assert_eq!(port.send(seat("owner"))["ok"], true);
}

/// The last write of the transaction is the slow one, so only the commit is
/// left when the server answers.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_command_whose_last_write_is_late_does_not_commit() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let nonce = test_nonce();
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["insert"], "namespace": "intercord.nonces",
            "blockConnection": true, "blockTimeMS": 1_500
        },
    );
    let (reply, took) = within(&mut port, 500, message(&nonce));
    assert_eq!(reply, refused("unavailable"));
    assert!(took < Duration::from_millis(1_300), "took {took:?}");
    thread::sleep(Duration::from_secs(3));
    assert_eq!(messages(&fixture), 0);
    let (reply, _) = within(&mut port, 4_000, message(&nonce));
    assert_eq!(reply["replay"], false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn signing_out_works_while_four_commands_are_stuck() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    slow(&fixture, "find", 2_000);
    for _ in 0..4 {
        assert_eq!(
            within(&mut port, 100, message(&test_nonce())).0,
            refused("unavailable")
        );
    }
    let sign_out = json!({"op":"revoke","session":hash("member")});
    // Refused from now on. That it is over can only be said once it is stored.
    let (reply, took) = within(&mut port, 1_000, sign_out);
    assert_eq!(reply, refused("unavailable"));
    assert!(took < Duration::from_millis(100), "took {took:?}");
    fixture.fail_commands("off", doc! {});
    thread::sleep(Duration::from_secs(5));
    port.reject(
        json!({"op":"auth","session":hash("member")}),
        "unauthorized",
    );
}

fn open_voice(port: &mut Port) {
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
}

fn seat(seed: &str) -> Value {
    json!({"op":"voice_admit","session":hash(seed),"channel":"voice","seat":"listen"})
}

/// The command has ended, but nobody learned whether its commit counted. The
/// server may still be working on it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn no_voice_seat_after_a_commit_without_a_known_result() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    open_voice(&mut port);
    assert_eq!(port.send(seat("owner"))["ok"], true);
    let later = doc! {"failCommands": ["commitTransaction"], "errorCode": 13};
    let reply = lost_commit(&fixture, &mut port, 40_000, later, doc! {"times": 1_000});
    assert_eq!(reply, refused("unknown"));
    port.reject(seat("owner"), "unavailable");
    // Only a seat has to wait for it.
    assert_eq!(port.send(kick_member())["retry"], true);
}

/// A post takes no right away. A lease lasts at most a minute, so refusing the
/// renewals for that long would end every call. A renewal asks the worker for
/// the seat again.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_post_without_a_known_result_blocks_no_seat() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    open_voice(&mut port);
    // Its commit is still open.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["commitTransaction"], "blockConnection": true,
            "blockTimeMS": 1_500
        },
    );
    let slow = message(&test_nonce());
    assert_eq!(within(&mut port, 300, slow).0, refused("unknown"));
    assert_eq!(within(&mut port, 1_000, seat("member")).0["ok"], true);
    thread::sleep(Duration::from_secs(2));
    assert_eq!(messages(&fixture), 1);

    // It has ended, and nobody learned the result.
    let later = doc! {"failCommands": ["commitTransaction"], "errorCode": 13};
    let lost = message(&test_nonce());
    let mode = doc! {"times": 1_000};
    let reply = lose_answer(&fixture, &mut port, 40_000, later, mode, lost, || {
        messages(&fixture) == 2
    });
    assert_eq!(reply, refused("unknown"));
    assert_eq!(port.send(seat("member"))["ok"], true);
}

/// `unavailable` says that nothing was changed, so nothing is open.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_kick_that_gave_up_before_its_commit_blocks_no_seat() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    open_voice(&mut port);
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {
            "failCommands": ["find"], "namespace": "intercord.role_config",
            "blockConnection": true, "blockTimeMS": 1_500
        },
    );
    assert_eq!(
        within(&mut port, 300, kick_member()).0,
        refused("unavailable")
    );
    // Now, and after the abandoned command has ended.
    assert_eq!(within(&mut port, 1_000, seat("member")).0["ok"], true);
    thread::sleep(Duration::from_secs(3));
    assert!(!kicked(&fixture));
    assert_eq!(port.send(seat("member"))["ok"], true);
}

/// A seat outlives the check that granted it. While the commit of a kick is
/// open, that check would still find an active member.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn no_voice_seat_while_a_kick_is_undecided() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    open_voice(&mut port);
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
    let review = json!({"op":"voice_review","seats":[{
        "member":format!("m_{}", "b".repeat(43)),"generation":1,"channel":"voice","seat":"listen"
    }]});
    assert_eq!(
        within(&mut port, 1_000, review.clone()).0,
        refused("unavailable")
    );
    // Commands whose answer does not outlive the check go on.
    let auth = json!({"op":"auth","session":hash("owner")});
    assert_eq!(within(&mut port, 1_000, auth).0["ok"], true);

    thread::sleep(Duration::from_millis(2_500));
    assert!(kicked(&fixture));
    port.reject(seat("member"), "unauthorized: kicked");
    assert_eq!(port.send(seat("owner"))["ok"], true);
    assert_eq!(port.send(review), json!({"ok":true,"allowed":[false]}));
}
