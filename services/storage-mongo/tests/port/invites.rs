//! Invites from the command that makes them to the join that uses them.
use super::*;
use mongodb::bson::Bson;
use std::{
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const INVITER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MANAGER: &str = "m_ccccccccccccccccccccccccccccccccccccccccccc";
const PLAIN: &str = "m_ddddddddddddddddddddddddddddddddddddddddddd";
const SECOND: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";

fn newcomer(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

/// The gateway sends the digest of the code that it shows.
fn create(seed: &str, code: &str, uses: i32, request_id: &str) -> Value {
    json!({"op":"invite_create","session":hash(seed),"digest":hash(code),"max_age":3600,
        "max_uses":uses,"request_id":request_id})
}

fn list(seed: &str) -> Value {
    json!({"op":"invites","session":hash(seed)})
}

fn revoke(seed: &str, invite: &Value, request_id: &str) -> Value {
    json!({"op":"invite_revoke","session":hash(seed),"invite":invite,"request_id":request_id})
}

fn join(member: &str, seed: &str, generation: i64, code: &str) -> Value {
    let mut request = proof(member, seed, Some(generation));
    request["invite"] = json!(hash(code));
    request
}

fn made(port: &mut Port, seed: &str, code: &str, uses: i32, request_id: &str) -> Value {
    let reply = port.send(create(seed, code, uses, request_id));
    assert_eq!((&reply["ok"], &reply["code"]), (&json!(true), &json!(true)));
    reply["invite"]["id"].clone()
}

fn ids(reply: &Value) -> Vec<Value> {
    let invites = reply["invites"].as_array().unwrap();
    invites.iter().map(|invite| invite["id"].clone()).collect()
}

fn audits(fixture: &Fixture, event: &str) -> u64 {
    fixture
        .database()
        .collection::<Document>("audit")
        .count_documents(doc! {"event":event})
        .run()
        .checked()
}

fn close(fixture: &Fixture) {
    fixture
        .database()
        .collection::<Document>("policies")
        .update_one(doc! {"_id":key()}, doc! {"$set":{"direct":false}})
        .run()
        .checked();
}

/// A community that needs an invite, with an owner, a member who may invite,
/// one who may manage the community and one without either permission.
fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    let people = [
        (OWNER, "owner"),
        (INVITER, "inviter"),
        (MANAGER, "manager"),
        (PLAIN, "plain"),
    ];
    for (member, seed) in people {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let role = |id: &str, position: i32, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let roles = json!({"op":"replace_roles","session":hash("owner"),"revision":0,
        "roles":[role("everyone", 0, 68_608), role("inviter", 1, 1), role("manager", 2, 1 << 5)],
        "assignments":[
            {"member":INVITER,"generation":1,"roleIds":["inviter"]},
            {"member":MANAGER,"generation":1,"roleIds":["manager"]}],
        "channels":[{"id":"general","overwrites":[]}]});
    assert_eq!(port.send(roles)["ok"], true);
    close(fixture);
    port
}

/// One more worker. `Port::start` expects a community that is open to all.
fn another(fixture: &Fixture) -> Port {
    let mut port = Port::spawn(command(fixture));
    assert_eq!(port.send(json!({"op":"ping"}))["direct"], false);
    port
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn permissions_decide_who_makes_sees_and_revokes_invites() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let first = made(&mut port, "owner", "owner's code", 5, "one");
    let second = made(&mut port, "inviter", "inviter's code", 1, "two");
    port.reject(create("manager", "x", 1, "three"), "denied");
    port.reject(create("plain", "x", 1, "three"), "denied");

    // Managers see every invite, a creator only their own, others none.
    for seed in ["owner", "manager"] {
        let reply = port.send(list(seed));
        assert_eq!(reply["all"], true);
        assert_eq!(ids(&reply).len(), 2);
    }
    let own = port.send(list("inviter"));
    assert_eq!(
        (&own["all"], ids(&own)),
        (&json!(false), vec![second.clone()])
    );
    let invite = &own["invites"][0];
    assert_eq!(
        (&invite["inviter"], &invite["remaining"], &invite["maxUses"]),
        (&json!(INVITER), &json!(1), &json!(1))
    );
    port.reject(list("plain"), "denied");

    // Neither the list nor the database shows a code or its digest.
    let shown = port.send(list("owner")).to_string();
    for code in ["owner's code", "inviter's code"] {
        assert!(!shown.contains(code) && !shown.contains(&hash(code)));
    }

    port.reject(revoke("plain", &first, "r1"), "denied");
    port.reject(revoke("inviter", &first, "r1"), "not_found");
    assert_eq!(port.send(revoke("manager", &second, "r1"))["ok"], true);
    assert_eq!(port.send(revoke("owner", &first, "r2"))["retry"], false);
    port.reject(revoke("owner", &first, "r3"), "not_found");
    assert!(ids(&port.send(list("owner"))).is_empty());
    for (seed, code) in [("e", "owner's code"), ("f", "inviter's code")] {
        port.reject(join(&newcomer('e'), seed, 0, code), "denied");
    }
    assert_eq!(audits(&fixture, "invite_created"), 2);
    assert_eq!(audits(&fixture, "invite_revoked"), 2);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn exact_retries_survive_a_lost_reply_and_a_restart() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let invite = made(&mut port, "owner", "lost", 2, "one");

    // The worker restarts, and the owner never saw the first code.
    drop(port);
    let mut port = another(&fixture);
    for (member, seed) in [(OWNER, "again"), (INVITER, "inviter-again")] {
        assert_eq!(port.send(proof(member, seed, None))["active"], true);
    }
    let retry = port.send(create("again", "shown", 2, "one"));
    assert_eq!(
        (&retry["retry"], &retry["code"], &retry["invite"]["id"]),
        (&json!(true), &json!(true), &invite)
    );
    assert_eq!(
        ids(&port.send(list("again"))),
        std::slice::from_ref(&invite)
    );
    assert_eq!(audits(&fixture, "invite_created"), 1);
    port.reject(join(&newcomer('e'), "e1", 0, "lost"), "denied");
    assert_eq!(
        port.send(join(&newcomer('e'), "e2", 0, "shown"))["active"],
        true
    );

    // Someone used it, so the code did arrive. It must keep working.
    let late = port.send(create("again", "third", 2, "one"));
    assert_eq!(
        (&late["code"], &late["invite"]["remaining"]),
        (&json!(false), &json!(1))
    );
    port.reject(join(&newcomer('f'), "f1", 0, "third"), "denied");
    assert_eq!(
        port.send(join(&newcomer('f'), "f2", 0, "shown"))["active"],
        true
    );

    // The same request ID proves only the same request from the same member.
    for changed in [
        create("again", "x", 3, "one"),
        create("inviter-again", "x", 2, "one"),
    ] {
        port.reject(changed, "conflict");
    }

    let other = made(&mut port, "again", "other", 1, "two");
    assert_eq!(port.send(revoke("again", &other, "r1"))["retry"], false);
    assert_eq!(port.send(revoke("again", &other, "r1"))["retry"], true);
    port.reject(revoke("again", &invite, "r1"), "conflict");
    // A retry never brings a revoked or used invite back.
    for (code, uses, request) in [("back", 1, "two"), ("back", 2, "one")] {
        let gone = port.send(create("again", code, uses, request));
        assert_eq!(
            (&gone["code"], &gone["invite"]),
            (&json!(false), &json!(null))
        );
    }
    port.reject(join(&newcomer('g'), "g1", 0, "back"), "denied");
    assert_eq!(audits(&fixture, "invite_revoked"), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_people_cannot_share_the_last_use() {
    let fixture = Fixture::create();
    let mut first = start(&fixture);
    let mut second = another(&fixture);
    for round in 0..8 {
        let code = format!("code-{round}");
        made(&mut first, "owner", &code, 1, &format!("last-{round}"));
        let letters = ["ef", "gh", "ij", "kl", "mn", "op", "qr", "st"][round].as_bytes();
        let one = join(
            &newcomer(letters[0].into()),
            &format!("one-{round}"),
            0,
            &code,
        );
        let two = join(
            &newcomer(letters[1].into()),
            &format!("two-{round}"),
            0,
            &code,
        );
        let (one, two) = thread::scope(|scope| {
            let one = scope.spawn(|| first.send(one));
            let two = scope.spawn(|| second.send(two));
            (one.join().unwrap(), two.join().unwrap())
        });
        let mut answers = [&one, &two].map(|reply| {
            if reply["active"] == true {
                "joined"
            } else {
                reply["error"].as_str().unwrap()
            }
        });
        answers.sort_unstable();
        assert_eq!(answers, ["denied", "joined"], "round {round}");
    }
    assert!(ids(&first.send(list("owner"))).is_empty());
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_revoke_during_a_join_leaves_one_clear_result() {
    let fixture = Fixture::create();
    let mut first = start(&fixture);
    let mut second = another(&fixture);
    let mut joined = 0;
    for round in 0..10_u64 {
        let code = format!("code-{round}");
        let invite = made(&mut first, "owner", &code, 5, &format!("race-{round}"));
        let member = newcomer((b'e' + round as u8).into());
        let joining = join(&member, &format!("join-{round}"), 0, &code);
        let revoking = revoke("owner", &invite, &format!("revoke-{round}"));
        let (revoked, reply) = thread::scope(|scope| {
            let revoked = scope.spawn(|| {
                thread::sleep(Duration::from_millis(round));
                first.send(revoking)
            });
            let reply = scope.spawn(|| second.send(joining));
            (revoked.join().unwrap(), reply.join().unwrap())
        });
        assert_eq!(revoked["ok"], true);
        if reply["active"] == true {
            joined += 1;
        } else {
            assert_eq!(reply["error"], "denied");
        }
        // Whoever came first, the code is dead now.
        let late = join(&newcomer('z'), &format!("late-{round}"), 0, &code);
        second.reject(late, "denied");
    }
    let members = fixture.database().collection::<Document>("members");
    let active = members
        .count_documents(doc! {"active":true})
        .run()
        .checked();
    assert_eq!(active, 4 + joined);
}

/// The same race with a fixed order: MongoDB holds one of the two just before
/// its write to the invite, and the other commits in the meantime.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_join_and_a_revoke_that_overlap_both_see_the_first_one() {
    let fixture = Fixture::create();
    let mut first = start(&fixture);
    let mut second = another(&fixture);
    let hold = |command: &str| {
        fixture.fail_commands(
            doc! {"times": 1},
            doc! {
                "failCommands": [command], "namespace": "intercord.invites",
                "blockConnection": true, "blockTimeMS": 1_500
            },
        );
    };
    let mut overlap = |held: &str, code: &str, member: &str| {
        let invite = made(&mut first, "owner", code, 5, code);
        let joining = join(member, code, 0, code);
        let revoking = revoke("owner", &invite, code);
        hold(held);
        let started = Instant::now();
        let (joined, revoked) = thread::scope(|scope| {
            // The held command starts first and still waits when the other one
            // has finished.
            let pause = || thread::sleep(Duration::from_millis(500));
            if held == "update" {
                let joined = scope.spawn(|| second.send(joining));
                pause();
                let revoked = first.send(revoking);
                assert!(started.elapsed() < Duration::from_millis(1_400));
                (joined.join().unwrap(), revoked)
            } else {
                let revoked = scope.spawn(|| first.send(revoking));
                pause();
                let joined = second.send(joining);
                assert!(started.elapsed() < Duration::from_millis(1_400));
                (joined, revoked.join().unwrap())
            }
        });
        assert!(started.elapsed() >= Duration::from_millis(1_500));
        (joined, revoked)
    };

    // The revoke commits while the join is about to spend a use.
    let (joined, revoked) = overlap("update", "revoked-first", &newcomer('e'));
    assert_eq!(joined, json!({"ok":false,"error":"denied"}));
    assert_eq!(
        (&revoked["ok"], &revoked["retry"]),
        (&json!(true), &json!(false))
    );

    // The join commits while the revoke is about to delete the invite.
    let (joined, revoked) = overlap("delete", "joined-first", &newcomer('f'));
    assert_eq!(joined["active"], true);
    assert_eq!(
        (&revoked["ok"], &revoked["retry"]),
        (&json!(true), &json!(false))
    );

    let members = fixture.database().collection::<Document>("members");
    let active = members
        .count_documents(doc! {"active":true})
        .run()
        .checked();
    assert_eq!(active, 5);
    for code in ["revoked-first", "joined-first"] {
        let late = join(&newcomer('g'), &format!("late-{code}"), 0, code);
        second.reject(late, "denied");
    }
    assert_eq!(audits(&fixture, "invite_revoked"), 2);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_expired_invite_is_gone() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let invite = made(&mut port, "owner", "short", 5, "one");
    let rows = fixture.database().collection::<Document>("invites");
    let past = DateTime::now().timestamp_millis() - 1;
    rows.update_one(doc! {}, doc! {"$set":{"expires":past}})
        .run()
        .checked();
    port.reject(join(&newcomer('e'), "e", 0, "short"), "denied");
    assert!(ids(&port.send(list("owner"))).is_empty());
    port.reject(revoke("owner", &invite, "r1"), "not_found");
    // The next new invite clears the row away.
    made(&mut port, "owner", "fresh", 5, "two");
    assert_eq!(rows.count_documents(doc! {}).run().checked(), 1);
    assert_eq!(
        port.send(join(&newcomer('e'), "e2", 0, "fresh"))["active"],
        true
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_kick_ends_the_members_own_invites_but_not_the_one_they_used() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    made(&mut port, "inviter", "own", 5, "one");
    made(&mut port, "owner", "open", 5, "two");
    assert_eq!(port.send(kick("owner", INVITER, 1, "k1"))["ok"], true);
    port.reject(join(INVITER, "back", 2, "own"), "denied");
    assert_eq!(ids(&port.send(list("owner"))).len(), 1);
    // As in Discord, a valid invite from someone else still lets them in.
    assert_eq!(port.send(join(INVITER, "back2", 2, "open"))["revision"], 3);
    // The role is gone, so the permission is too.
    port.reject(create("back2", "x", 1, "three"), "denied");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn invites_are_limited_per_member_and_over_time() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes when invites expire by hand");
    let mut port = start(&fixture);
    let age = |event_age_ms: i64| {
        let then = DateTime::from_millis(DateTime::now().timestamp_millis() - event_age_ms);
        fixture
            .database()
            .collection::<Document>("audit")
            .update_many(
                doc! {"event":"invite_created"},
                doc! {"$set":{"createdAt":then}},
            )
            .run()
            .checked();
    };
    for number in 0..20 {
        if number == 10 {
            // The wait ends when the first of the ten is ten minutes old.
            let (wait, slowmode) = port.limited(create("owner", "x", 1, "too-fast"));
            assert!((500_000..=600_000).contains(&wait) && !slowmode, "{wait}");
            // Another member has their own allowance.
            made(&mut port, "inviter", "theirs", 1, "theirs");
            age(600_001);
        }
        made(
            &mut port,
            "owner",
            &format!("c{number}"),
            1,
            &format!("r{number}"),
        );
    }
    age(600_001);
    // Waiting does not help here, so the answer names no time.
    port.reject(create("owner", "x", 1, "too-many"), "too_many");
    // An exact retry is not a new invite.
    assert_eq!(port.send(create("owner", "c0", 1, "r0"))["retry"], true);
    let live = port.send(list("owner"));
    assert_eq!(ids(&live).len(), 21);
    let one = live["invites"]
        .as_array()
        .unwrap()
        .iter()
        .find(|invite| invite["inviter"] == OWNER)
        .unwrap()["id"]
        .clone();
    assert_eq!(port.send(revoke("owner", &one, "make-room"))["ok"], true);
    made(&mut port, "owner", "again", 1, "fits");

    for (field, value) in [
        ("max_age", json!(59)),
        ("max_age", json!(604_801)),
        ("max_uses", json!(0)),
        ("max_uses", json!(1_001)),
        ("request_id", json!("bad id")),
        ("digest", json!("short")),
    ] {
        let mut bad = create("owner", "x", 1, "bad");
        bad[field] = value;
        port.reject(bad, "invalid");
    }
    // The longest one is good for a join too.
    let mut longest = create("inviter", "longest", 1_000, "longest");
    longest["max_age"] = json!(604_800);
    assert_eq!(port.send(longest)["ok"], true);
    assert_eq!(
        port.send(join(&newcomer('e'), "e", 0, "longest"))["active"],
        true
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn invites_of_two_communities_stay_apart() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let output = fixture.init(SECOND, "Second");
    assert!(output.status.success());
    fixture
        .database()
        .collection::<Document>("policies")
        .update_one(
            doc! {"_id.community":SECOND},
            doc! {"$unset":{"owner_invite":""}},
        )
        .run()
        .checked();
    let mut cmd = command(&fixture);
    cmd.env("INTERCORD_COMMUNITY_ID", SECOND);
    let mut second = Port::spawn(cmd);
    assert_eq!(second.send(proof(PLAIN, "second", Some(0)))["revision"], 1);

    let here = made(&mut port, "owner", "here", 5, "same-id");
    let there = made(&mut second, "second", "there", 5, "same-id");
    assert_ne!(here, there);
    assert_eq!(ids(&port.send(list("owner"))), std::slice::from_ref(&here));
    assert_eq!(
        ids(&second.send(list("second"))),
        std::slice::from_ref(&there)
    );
    port.reject(revoke("owner", &there, "r1"), "not_found");
    second.reject(join(&newcomer('e'), "e1", 0, "here"), "denied");
    port.reject(join(&newcomer('e'), "e2", 0, "there"), "denied");
    assert_eq!(second.send(revoke("second", &there, "r1"))["ok"], true);
    assert_eq!(ids(&port.send(list("owner"))), [here]);
    assert_eq!(
        port.send(join(&newcomer('e'), "e3", 0, "here"))["active"],
        true
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_operators_own_invite_can_be_seen_and_revoked() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let digest = Binary {
        subtype: BinarySubtype::Generic,
        bytes: Sha256::digest(b"by hand").to_vec(),
    };
    let mut id = key();
    id.insert("digest", digest);
    let rows = fixture.database().collection::<Document>("invites");
    rows.insert_one(doc! {"_id":id,"revoked":false,"remaining":3_i32,
    "expires":DateTime::now().timestamp_millis() + 3_600_000})
        .run()
        .checked();
    let reply = port.send(list("manager"));
    let invite = reply["invites"][0].clone();
    assert_eq!(
        (&invite["inviter"], &invite["remaining"]),
        (&json!(null), &json!(3))
    );
    assert!(ids(&port.send(list("inviter"))).is_empty());
    assert_eq!(
        port.send(join(&newcomer('e'), "e", 0, "by hand"))["active"],
        true
    );
    assert_eq!(
        port.send(revoke("manager", &invite["id"], "r1"))["ok"],
        true
    );
    port.reject(join(&newcomer('f'), "f", 0, "by hand"), "denied");
}

/// Hold the next `command` on `collection` and run `middle` meanwhile.
pub(super) fn during(
    fixture: &Fixture,
    command: &str,
    collection: &str,
    port: &mut Port,
    request: Value,
    middle: impl FnOnce(),
) -> Value {
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands": [command], "namespace": format!("intercord.{collection}"),
        "blockConnection": true, "blockTimeMS": 3_000},
    );
    let started = Instant::now();
    let reply = thread::scope(|scope| {
        let task = scope.spawn(|| within(port, HELD_MS, request).0);
        thread::sleep(Duration::from_millis(800));
        middle();
        assert!(started.elapsed() < Duration::from_millis(2_900), "too late");
        task.join().unwrap()
    });
    assert!(
        started.elapsed() >= Duration::from_millis(3_000),
        "not held"
    );
    reply
}

fn permissions(port: &mut Port, seed: &str, inviter: u64, manager: u64) {
    let now = port.send(json!({"op":"roles","session":hash(seed)}));
    let mut roles = now["roles"].clone();
    for role in roles.as_array_mut().unwrap() {
        if role["id"] == "inviter" {
            role["permissions"] = json!(inviter.to_string());
        }
        if role["id"] == "manager" {
            role["permissions"] = json!(manager.to_string());
        }
    }
    let reply = port.send(json!({"op":"replace_roles","session":hash(seed),"revision":now["revision"],
        "roles":roles,"assignments":now["assignments"],"channels":[{"id":"general","overwrites":[]}]}));
    assert_eq!(reply["ok"], true, "{reply}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_kick_during_a_new_invite_stops_it() {
    let fixture = Fixture::create();
    let mut left = start(&fixture);
    let mut right = another(&fixture);
    assert_eq!(right.send(proof(OWNER, "o2", None))["active"], true);
    let reply = during(
        &fixture,
        "find",
        "invites",
        &mut left,
        create("inviter", "late", 5, "one"),
        || {
            assert_eq!(right.send(kick("o2", INVITER, 1, "k"))["ok"], true);
        },
    );
    assert_eq!(
        reply,
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    assert!(ids(&right.send(list("o2"))).is_empty());
    right.reject(join(INVITER, "back", 2, "late"), "denied");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_kick_during_a_repeat_stops_the_new_code() {
    let fixture = Fixture::create();
    let mut left = start(&fixture);
    let mut right = another(&fixture);
    assert_eq!(right.send(proof(OWNER, "o2", None))["active"], true);
    made(&mut left, "inviter", "first", 5, "one");
    let reply = during(
        &fixture,
        "delete",
        "invites",
        &mut left,
        create("inviter", "second", 5, "one"),
        || {
            assert_eq!(right.send(kick("o2", INVITER, 1, "k"))["ok"], true);
        },
    );
    assert_eq!(
        reply,
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    assert!(ids(&right.send(list("o2"))).is_empty());
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_lost_in_the_meantime_stops_the_change() {
    let fixture = Fixture::create();
    let mut left = start(&fixture);
    let mut right = another(&fixture);
    assert_eq!(right.send(proof(OWNER, "o2", None))["active"], true);
    let invite = made(&mut left, "owner", "kept", 5, "one");
    let reply = during(
        &fixture,
        "find",
        "invites",
        &mut left,
        create("inviter", "late", 5, "two"),
        || {
            permissions(&mut right, "o2", 0, 1 << 5);
        },
    );
    assert_eq!(
        reply,
        json!({"ok":false,"error":"denied"}),
        "create, role gone"
    );
    let reply = during(
        &fixture,
        "find",
        "invites",
        &mut left,
        revoke("manager", &invite, "r"),
        || {
            permissions(&mut right, "o2", 1, 0);
        },
    );
    assert_eq!(
        reply,
        json!({"ok":false,"error":"denied"}),
        "revoke, role gone"
    );
    let reply = during(
        &fixture,
        "find",
        "invites",
        &mut left,
        create("inviter", "late", 5, "two"),
        || {
            assert_eq!(
                right.send(apply_timeout("o2", INVITER, 1, 600, "t"))["ok"],
                true
            );
        },
    );
    assert_eq!(
        reply,
        json!({"ok":false,"error":"denied"}),
        "create, timed out"
    );
    assert_eq!(ids(&right.send(list("o2"))), [invite]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_workers_share_the_limits() {
    let fixture = Fixture::create();
    let mut left = start(&fixture);
    let mut right = another(&fixture);
    assert_eq!(right.send(proof(INVITER, "i2", None))["active"], true);
    for n in 0..9 {
        made(&mut left, "inviter", &format!("c{n}"), 1, &format!("r{n}"));
    }
    let reply = during(
        &fixture,
        "find",
        "invites",
        &mut left,
        create("inviter", "x", 1, "left"),
        || {
            made(&mut right, "i2", "y", 1, "right");
        },
    );
    assert!(rate_limited(&reply).is_some(), "{reply}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_community_limit_counts_rows_added_by_hand() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let rows = fixture.database().collection::<Document>("invites");
    let hand = |n: u32, expires: i64| {
        let mut id = key();
        id.insert(
            "digest",
            Binary {
                subtype: BinarySubtype::Generic,
                bytes: Sha256::digest(n.to_be_bytes()).to_vec(),
            },
        );
        rows.insert_one(doc! {"_id":id,"revoked":false,"remaining":3_i32,"expires":expires})
            .run()
            .checked();
    };
    let now = DateTime::now().timestamp_millis();
    hand(1000, now - 1);
    for n in 0..99 {
        hand(n, now + 3_600_000);
    }
    made(&mut port, "owner", "hundredth", 1, "one");
    port.reject(create("inviter", "x", 1, "two"), "too_many");
    assert_eq!(
        rows.count_documents(doc! {}).run().checked(),
        101,
        "an operator's old row stays"
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn receipts_name_one_exact_request() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let invite = made(&mut port, "inviter", "a", 5, "one");
    let mut longer = create("inviter", "b", 5, "one");
    longer["max_age"] = json!(3_601);
    port.reject(longer, "conflict");
    port.reject(create("owner", "b", 5, "one"), "conflict");
    assert_eq!(port.send(revoke("manager", &invite, "r"))["ok"], true);
    port.reject(revoke("owner", &invite, "r"), "conflict");
    made(&mut port, "owner", "open", 5, "open");
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("inviter")}))["ok"],
        true
    );
    assert_eq!(port.send(join(INVITER, "back", 2, "open"))["revision"], 3);
    permissions(&mut port, "owner", 1, 1 << 5);
    let now = port.send(json!({"op":"roles","session":hash("owner")}));
    let reply = port.send(json!({"op":"replace_roles","session":hash("owner"),"revision":now["revision"],"roles":now["roles"],
        "assignments":[{"member":INVITER,"generation":3,"roleIds":["inviter"]}],"channels":[{"id":"general","overwrites":[]}]}));
    assert_eq!(reply["ok"], true, "{reply}");
    port.reject(create("back", "a", 5, "one"), "conflict");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_member_of_two_communities_has_separate_invites() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    assert!(fixture.init(SECOND, "Second").status.success());
    let policies = fixture.database().collection::<Document>("policies");
    policies
        .update_one(
            doc! {"_id.community":SECOND},
            doc! {"$unset":{"owner_invite":""}},
        )
        .run()
        .checked();
    let mut cmd = command(&fixture);
    cmd.env("INTERCORD_COMMUNITY_ID", SECOND);
    let mut second = Port::spawn(cmd);
    // The inviter of the first community owns the second one.
    assert_eq!(second.send(proof(INVITER, "s", Some(0)))["revision"], 1);
    let there = made(&mut second, "s", "there", 5, "one");
    for n in 0..9 {
        made(&mut second, "s", &format!("t{n}"), 1, &format!("t{n}"));
    }
    second.reject(create("s", "x", 1, "x"), "rate_limited");
    made(&mut port, "inviter", "here", 5, "one");
    // One of the second community's invites expires. Only that one may clear it.
    let rows = fixture.database().collection::<Document>("invites");
    let past = DateTime::now().timestamp_millis() - 1;
    rows.update_one(
        doc! {"_id.community":SECOND,"maxUses":1},
        doc! {"$set":{"expires":past}},
    )
    .run()
    .checked();
    made(&mut port, "owner", "clean", 5, "two");
    assert_eq!(
        rows.count_documents(doc! {"_id.community":SECOND})
            .run()
            .checked(),
        10
    );
    assert_eq!(port.send(kick("owner", INVITER, 1, "k"))["ok"], true);
    assert_eq!(ids(&port.send(list("owner"))).len(), 1);
    let left = ids(&second.send(list("s")));
    assert_eq!(left.len(), 9);
    assert!(left.contains(&there));
}

/// Leaving before a kick must not be a way around it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn leaving_ends_the_members_own_invites_too() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    made(&mut port, "inviter", "own", 5, "one");
    let others = made(&mut port, "owner", "open", 5, "two");
    let leave = json!({"op":"leave","session":hash("inviter")});
    assert_eq!(port.send(leave)["ok"], true);
    port.reject(join(INVITER, "back", 2, "own"), "denied");
    assert_eq!(
        ids(&port.send(list("owner"))),
        std::slice::from_ref(&others)
    );
    assert_eq!(port.send(join(INVITER, "back2", 2, "open"))["revision"], 3);
}

/// The invite expires after the join has read it and before it is spent.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_invite_that_expires_during_a_join_is_not_spent() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes when an invite expires by hand");
    let mut port = start(&fixture);
    let mut other = another(&fixture);
    made(&mut port, "owner", "short", 5, "one");
    let rows = fixture.database().collection::<Document>("invites");
    let soon = DateTime::now().timestamp_millis() + 1_500;
    rows.update_one(doc! {}, doc! {"$set":{"expires":soon}})
        .run()
        .checked();
    let joining = join(&newcomer('e'), "e", 0, "short");
    let reply = during(&fixture, "update", "invites", &mut other, joining, || {
        assert!(DateTime::now().timestamp_millis() < soon, "read too late");
    });
    assert_eq!(reply, json!({"ok":false,"error":"denied"}));
    let row = rows.find_one(doc! {}).run().checked().unwrap();
    assert_eq!(row.get_i32("remaining"), Ok(5));
}

/// `mongosh` writes numbers as doubles unless told otherwise. Such a row admits
/// nobody, and the other invites must stay manageable.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_malformed_row_does_not_block_the_others() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds malformed rows by hand");
    let mut port = start(&fixture);
    let good = made(&mut port, "owner", "good", 5, "one");
    let rows = fixture.database().collection::<Document>("invites");
    let expires = DateTime::now().timestamp_millis() + 3_600_000;
    for (code, remaining, expires) in [
        ("double", Bson::Int32(3), Bson::Double(expires as f64)),
        ("both", Bson::Double(3.0), Bson::Double(expires as f64)),
    ] {
        let mut id = key();
        let digest = Sha256::digest(code.as_bytes()).to_vec();
        id.insert(
            "digest",
            Binary {
                subtype: BinarySubtype::Generic,
                bytes: digest,
            },
        );
        rows.insert_one(doc! {"_id":id,"revoked":false,"remaining":remaining,"expires":expires})
            .run()
            .checked();
        let reply = port.send(join(&newcomer('e'), code, 0, code));
        assert_eq!(reply["ok"], false, "{reply}");
    }
    assert_eq!(ids(&port.send(list("owner"))), std::slice::from_ref(&good));
    made(&mut port, "owner", "another", 5, "two");
    assert_eq!(port.send(revoke("owner", &good, "r"))["ok"], true);
    port.reject(join(&newcomer('e'), "e", 0, "good"), "denied");
}

/// An invite that admits someone must also be one that can be seen and revoked.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_join_refuses_an_edited_row_that_the_list_hides() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let id = made(&mut port, "owner", "edited", 5, "one");
    let rows = fixture.database().collection::<Document>("invites");
    let edit = |remaining: i32| {
        rows.update_one(doc! {}, doc! {"$set":{"remaining":remaining}})
            .run()
            .checked();
    };
    edit(50);
    assert!(ids(&port.send(list("owner"))).is_empty());
    port.reject(revoke("owner", &id, "r"), "not_found");
    port.reject(join(&newcomer('e'), "e", 0, "edited"), "unavailable");
    // Within the limit an edit works everywhere.
    edit(4);
    assert_eq!(ids(&port.send(list("owner"))), [id]);
    assert_eq!(
        port.send(join(&newcomer('e'), "again", 0, "edited"))["active"],
        true
    );
}

/// The last write of a departure fails. The member stays, so the invites that
/// they made must stay too.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn invites_end_only_together_with_the_membership() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let id = made(&mut port, "inviter", "code", 5, "one");
    for departure in [
        json!({"op":"leave","session":hash("inviter")}),
        kick("owner", INVITER, 1, "k"),
    ] {
        fixture.fail_commands(
            doc! {"times": 1},
            doc! {"failCommands": ["insert"], "namespace": "intercord.audit", "errorCode": 8000},
        );
        port.reject(departure, "unavailable");
        assert_eq!(ids(&port.send(list("inviter"))), std::slice::from_ref(&id));
    }
    assert_eq!(port.send(kick("owner", INVITER, 1, "k"))["ok"], true);
    assert!(ids(&port.send(list("owner"))).is_empty());
    port.reject(join(&newcomer('e'), "e", 0, "code"), "denied");
}
