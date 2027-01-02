//! Reactions: rights, counts, limits, races and what a page shows of them.
use super::{
    message_actions::{
        community, delete, edit, forget_limits, marker, moderators, named, page, page_since, say,
        sent, sign_in, ANN, BOB, OWNER,
    },
    *,
};
use std::{collections::BTreeMap, thread};

const THUMB: &str = "👍";
const HEART: &str = "❤️";
const REACT: u64 = 1 << 6;
const MANAGE: u64 = 1 << 13;

fn react(seed: &str, message: &str, emoji: &str, reacted: bool) -> Value {
    json!({"op":"react","session":hash(seed),"channel":"general","message":message,
        "emoji":emoji,"reacted":reacted})
}

fn remove(seed: &str, message: &str, name: &str, emoji: Option<&str>, who: Option<&str>) -> Value {
    let mut body = json!({"op":"reactions_remove","session":hash(seed),"channel":"general",
        "message":message,"nonce":named(name)});
    if let Some(emoji) = emoji {
        body["emoji"] = json!(emoji);
    }
    if let Some(member) = who {
        body["member"] = json!(member);
    }
    body
}

fn reactors(seed: &str, message: &str, emoji: &str, after: Option<&str>) -> Value {
    let mut body = json!({"op":"reactors","session":hash(seed),"channel":"general",
        "message":message,"emoji":emoji});
    if let Some(after) = after {
        body["after"] = json!(after);
    }
    body
}

fn with_reactions(mut request: Value) -> Value {
    request["with"] = json!(["reactions"]);
    request
}

/// The reactions of the first message in the newest page, as `seed` sees them.
fn shown(port: &mut Port, seed: &str) -> Value {
    let seen = port.send(with_reactions(page(seed, "general")));
    assert_eq!(seen["ok"], true, "{seen}");
    seen["messages"][0]["reactions"].clone()
}

fn seen(emoji: &str, count: i64, me: bool) -> Value {
    json!({"emoji":emoji,"count":count,"me":me})
}

#[track_caller]
fn changes(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["changed"], true, "{reply}");
    reply["reactions"].clone()
}

#[track_caller]
fn keeps(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["changed"], false, "{reply}");
    reply["reactions"].clone()
}

/// Give everyone their whole allowance back.
fn rest(db: &Database) {
    db.collection::<Document>("reaction_limits")
        .delete_many(doc! {})
        .run()
        .checked();
}

fn rows(db: &Database, name: &str) -> Vec<Document> {
    let rows = db.collection::<Document>(name).find(doc! {}).run();
    rows.checked().map(Checked::checked).collect()
}

/// The counts stored for each message agree with the members' own rows.
#[track_caller]
fn counts_agree(db: &Database) {
    let mut stored = BTreeMap::new();
    let mut counted = BTreeMap::new();
    for row in rows(db, "message_reactions") {
        let id = row.get_document("_id").unwrap();
        let message = format!(
            "{} {}",
            id.get_str("channel").unwrap(),
            id.get_i64("seq").unwrap()
        );
        let summary = id.get_str("member").unwrap().is_empty();
        for entry in row.get_array("emojis").unwrap() {
            let entry = entry.as_document().unwrap();
            let emoji = (message.clone(), entry.get_str("emoji").unwrap().to_owned());
            if summary {
                stored.insert(emoji, entry.get_i64("count").unwrap());
            } else {
                *counted.entry(emoji).or_insert(0) += 1;
            }
        }
    }
    assert_eq!(stored, counted);
}

/// The first transaction commits, loses its answer and then has to run again.
/// The first request must prompt a live notice. A separate repeat stays quiet.
fn checks_notice_after_lost_commit(reacted: bool, moderator: bool) {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    if !reacted {
        changes(&mut port, react("ann", "msg-1", THUMB, true));
    }
    let request = if moderator {
        remove("owner", "msg-1", "lost", Some(THUMB), Some(ANN))
    } else {
        react("ann", "msg-1", THUMB, reacted)
    };
    let history = db.collection::<Document>("message_changes");
    let count = || history.count_documents(doc! {}).run().checked();
    let before = count();
    let counter = counter_next(&db);
    let later = doc! {
        "failCommands": ["commitTransaction"], "errorCode": 251,
        "errorLabels": ["TransientTransactionError"]
    };
    let reply = super::deadlines::lose_answer(
        &fixture,
        &mut port,
        40_000,
        later,
        doc! {"times":1},
        request.clone(),
        || count() > before,
    );
    let expected = if reacted {
        json!([seen(THUMB, 1, true)])
    } else {
        json!([])
    };
    assert_eq!(
        reply,
        json!({"ok":true,"changed":true,"reactions":expected})
    );
    assert_eq!(keeps(&mut port, request), expected);
    assert_eq!(count(), before + 1);
    assert_eq!(counter_next(&db), counter + 1);
    let audit = db.collection::<Document>("audit");
    assert_eq!(
        audit
            .count_documents(doc! {"event":"reactions_removed"})
            .run()
            .checked(),
        u64::from(moderator)
    );
    counts_agree(&db);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_add_with_a_lost_commit_answer_still_notifies() {
    checks_notice_after_lost_commit(true, false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_own_removal_with_a_lost_commit_answer_still_notifies() {
    checks_notice_after_lost_commit(false, false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_moderator_removal_with_a_lost_commit_answer_still_notifies() {
    checks_notice_after_lost_commit(false, true);
}

/// Everyone may also start reactions.
fn open(port: &mut Port) {
    let mut request = moderators("owner", 1, &[BOB], MANAGE, json!([]));
    request["roles"][0]["permissions"] = json!((68_608 | REACT).to_string());
    assert_eq!(port.send(request)["ok"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn members_see_the_same_counts_and_their_own_reactions() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "text"));
    let before = port.send(page("bob", "general"));

    // A new community lets every member start one.
    let first = changes(&mut port, react("ann", "msg-1", THUMB, true));
    assert_eq!(first, json!([seen(THUMB, 1, true)]));
    let second = changes(&mut other, react("bob-2", "msg-1", THUMB, true));
    assert_eq!(second, json!([seen(THUMB, 2, true)]));
    // A heart without its variation selector is the same heart.
    changes(&mut port, react("bob", "msg-1", "\u{2764}", true));
    let joined = changes(&mut port, react("ann", "msg-1", HEART, true));
    assert_eq!(joined, json!([seen(THUMB, 2, true), seen(HEART, 2, true)]));
    assert_eq!(
        shown(&mut other, "owner-2"),
        json!([seen(THUMB, 2, false), seen(HEART, 2, false)])
    );

    // It is there already. Nothing is written, however often it is asked for.
    let (log, limits) = (
        rows(&db, "message_changes").len(),
        rows(&db, "reaction_limits"),
    );
    let fence = counter_next(&db);
    keeps(&mut port, react("ann", "msg-1", "\u{2764}", true));
    keeps(&mut other, react("ann-2", "msg-1", THUMB, true));
    keeps(&mut port, react("owner", "msg-1", THUMB, false));
    keeps(&mut port, react("owner", "msg-1", "🎉", false));
    assert_eq!(rows(&db, "message_changes").len(), log);
    assert_eq!(rows(&db, "reaction_limits"), limits);
    assert_eq!(counter_next(&db), fence);
    // Each change moves the counter that role changes and kicks move as well,
    // so that two of them at once conflict and one checks again.
    changes(&mut port, react("owner", "msg-1", THUMB, true));
    assert_eq!(counter_next(&db), fence + 1);
    changes(&mut port, react("owner", "msg-1", THUMB, false));
    assert_eq!(counter_next(&db), fence + 2);

    // The last one takes the emoji away. Used again, it comes last.
    changes(&mut port, react("ann", "msg-1", THUMB, false));
    let left = changes(&mut other, react("bob-2", "msg-1", THUMB, false));
    assert_eq!(left, json!([seen(HEART, 2, true)]));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    let expected = json!([seen(HEART, 2, true), seen(THUMB, 1, true)]);
    assert_eq!(shown(&mut port, "ann"), expected);
    counts_agree(&db);

    // Who it was, also after they left.
    let who = |port: &mut Port, seed: &str| port.send(reactors(seed, "msg-1", HEART, None));
    let both = json!({"ok":true,"members":[ANN, BOB],"more":false});
    assert_eq!(who(&mut port, "owner"), both);
    assert_eq!(port.send(kick("owner", BOB, 1, "k"))["ok"], true);
    port.reject(react("bob", "msg-1", HEART, false), "unauthorized: kicked");
    assert_eq!(who(&mut port, "ann"), both);
    let after = port.send(reactors("ann", "msg-1", HEART, Some(ANN)));
    assert_eq!(after["members"], json!([BOB]));
    let none = port.send(reactors("ann", "msg-1", "🎉", None));
    assert_eq!(none, json!({"ok":true,"members":[],"more":false}));

    // All of it is still there after a restart.
    drop(port);
    let mut port = Port::start(&fixture);
    sign_in_two(&mut port);
    assert_eq!(shown(&mut port, "ann-3"), expected);

    // An older gateway asks for nothing new and gets nothing new.
    let mut plain = port.send(page("ann-3", "general"));
    plain["change"] = before["change"].clone();
    assert_eq!(plain["messages"], before["messages"]);
    let old = port.send(history_page("ann-3", None));
    assert!(old["messages"][0].get("reactions").is_none());

    for bad in [
        react("ann-3", "msg-1", "a", true),
        react("ann-3", "msg-1", "", true),
        react("ann-3", "msg-1", "👍👍", true),
        react("ann-3", "msg-0", THUMB, true),
        reactors("ann-3", "msg-1", "x", None),
        reactors("ann-3", "msg-1", THUMB, Some("bob")),
        remove("owner-3", "msg-1", "n", None, Some(ANN)),
        remove("owner-3", "msg-1", "n", Some(THUMB), Some("ann")),
        remove("owner-3", "msg-1", "", Some(THUMB), None),
    ] {
        port.reject(bad, "invalid");
    }
    for with in [
        json!([]),
        json!(["pin"]),
        json!(["reactions", "reactions"]),
        json!(null),
    ] {
        let mut request = page("ann-3", "general");
        request["with"] = with;
        port.reject(request, "invalid");
    }
}

fn sign_in_two(port: &mut Port) {
    for (member, seed) in [(OWNER, "owner-3"), (ANN, "ann-3")] {
        assert_eq!(port.send(proof(member, seed, None))["active"], true);
    }
}

/// The rights as Discord has them, read again for every request.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn starting_joining_and_moderating_need_different_rights() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "text"));

    // Nobody but the owner may start one. Everyone may join, and leave again.
    let request = moderators("owner", 1, &[], 0, json!([]));
    assert_eq!(port.send(request)["ok"], true);
    port.reject(react("ann", "msg-1", THUMB, true), "denied");
    other.reject(react("bob-2", "msg-1", THUMB, true), "denied");
    assert!(rows(&db, "message_reactions").is_empty());
    changes(&mut port, react("owner", "msg-1", THUMB, true));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    changes(&mut port, react("ann", "msg-1", THUMB, false));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    changes(&mut port, react("owner", "msg-1", THUMB, false));
    // Ann's own is the last one now. Without it, she cannot bring it back.
    changes(&mut port, react("ann", "msg-1", THUMB, false));
    port.reject(react("ann", "msg-1", THUMB, true), "denied");

    // A role gives the right, a channel takes it away, and the other worker
    // knows at once.
    let request = moderators("owner", 2, &[ANN], REACT, json!([]));
    assert_eq!(port.send(request)["ok"], true);
    changes(&mut other, react("ann-2", "msg-1", THUMB, true));
    let rule = |allow: u64, deny: u64| {
        json!([{"type":"role","id":"everyone","generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()}])
    };
    let taken = json!([{"type":"role","id":"mod","generation":null,"allow":"0",
        "deny":REACT.to_string()}]);
    let request = moderators("owner", 3, &[ANN], REACT, taken);
    assert_eq!(port.send(request)["ok"], true);
    other.reject(react("ann-2", "msg-1", HEART, true), "denied");
    changes(&mut other, react("bob-2", "msg-1", THUMB, true));

    // Only MANAGE_MESSAGES removes the reactions of others.
    let one = remove("ann", "msg-1", "r1", Some(THUMB), Some(BOB));
    port.reject(one.clone(), "denied");
    port.reject(remove("ann", "msg-1", "r1", Some(THUMB), None), "denied");
    port.reject(remove("ann", "msg-1", "r1", None, None), "denied");
    let request = moderators("owner", 4, &[ANN], MANAGE, json!([]));
    assert_eq!(port.send(request)["ok"], true);
    changes(&mut port, one);

    // A hidden channel answers like one that does not exist, whether the
    // message exists or not.
    let history = 1 << 16;
    for (revision, hidden) in [(5, history), (6, 1 << 10)] {
        let request = moderators("owner", revision, &[BOB], MANAGE, rule(0, hidden));
        assert_eq!(port.send(request)["ok"], true);
        for seed in ["ann", "bob"] {
            for message in ["msg-1", "msg-9"] {
                for request in [
                    react(seed, message, THUMB, true),
                    react(seed, message, THUMB, false),
                    remove(seed, message, "h1", None, None),
                    reactors(seed, message, THUMB, None),
                    with_reactions(page(seed, "general")),
                ] {
                    let mut missing = request.clone();
                    missing["channel"] = json!("nowhere");
                    let answer = port.send(request);
                    assert_eq!(answer, json!({"ok":false,"error":"denied"}));
                    assert_eq!(answer, port.send(missing));
                }
            }
        }
    }
    // Reading is enough where nobody may write.
    let request = moderators("owner", 7, &[BOB], MANAGE, rule(0, 1 << 11));
    assert_eq!(port.send(request)["ok"], true);
    port.reject(say("ann", "general", "p2", "text"), "denied");
    changes(&mut port, react("ann", "msg-1", THUMB, false));

    // A deleted message and one that never was are the same.
    assert_eq!(
        port.send(delete("ann", "general", "msg-1", "d1"))["ok"],
        true
    );
    for message in ["msg-1", "msg-2"] {
        for request in [
            react("ann", message, THUMB, true),
            react("ann", message, THUMB, false),
            remove("bob", message, "x1", None, None),
            reactors("ann", message, THUMB, None),
        ] {
            port.reject(request, "not_found");
        }
    }

    // The other worker sees the timeout before the missing message.
    assert_eq!(
        port.send(apply_timeout("owner", ANN, 1, 60, "t"))["ok"],
        true
    );
    other.reject(react("ann-2", "msg-1", THUMB, true), "denied");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_timed_out_member_can_remove_their_own_reaction_but_not_add_one() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    open(&mut port);
    sent(&mut port, say("ann", "general", "p1", "text"));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    changes(&mut port, react("owner", "msg-1", HEART, true));
    assert_eq!(
        port.send(apply_timeout("owner", ANN, 1, 60, "timeout"))["ok"],
        true
    );

    port.reject(react("ann", "msg-1", HEART, true), "denied");
    let remaining = changes(&mut port, react("ann", "msg-1", THUMB, false));
    assert_eq!(remaining, json!([seen(HEART, 1, false)]));
    assert_eq!(shown(&mut port, "ann"), remaining);
}

/// Send a request to the first worker, which has read the rights and the message
/// and now waits to read this collection, and meanwhile another to the second.
pub fn while_reading<'a>(
    fixture: &'a Fixture,
    collection: &'a str,
    (port, other): (&'a mut Port, &'a mut Port),
) -> impl FnMut(Value, Value) -> Value + 'a {
    move |request, meanwhile| {
        fixture.fail_commands(
            doc! {"times":1},
            doc! {"failCommands":["find"], "namespace":format!("intercord.{collection}"),
            "blockConnection":true, "blockTimeMS":1_500},
        );
        let started = std::time::Instant::now();
        thread::scope(|scope| {
            let held = scope.spawn(|| port.send(request));
            thread::sleep(std::time::Duration::from_millis(500));
            let reply = other.send(meanwhile);
            assert_eq!(reply["ok"], true, "{reply}");
            assert!(started.elapsed().as_millis() < 1_400, "too late to matter");
            held.join().unwrap()
        })
    }
}

/// A right that is lost, or a message that goes, while a reaction waits.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_waiting_reaction_checks_again() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    open(&mut port);
    for n in 1..=3 {
        sent(&mut port, say("ann", "general", &format!("p{n}"), "text"));
    }
    let ports = (&mut port, &mut other);
    let mut during = while_reading(&fixture, "message_reactions", ports);
    let refused = |error: &str| json!({"ok":false,"error":error});

    // The author deletes the message.
    let gone = delete("ann-2", "general", "msg-1", "d1");
    assert_eq!(
        during(react("bob", "msg-1", THUMB, true), gone),
        refused("not_found")
    );
    assert!(rows(&db, "message_reactions").is_empty());

    // The channel is closed.
    let hidden = json!([{"type":"role","id":"everyone","generation":null,"allow":"0",
        "deny":"1024"}]);
    let closed = moderators("owner-2", 2, &[], 0, hidden);
    assert_eq!(
        during(react("bob", "msg-2", THUMB, true), closed),
        refused("denied")
    );
    assert!(rows(&db, "message_reactions").is_empty());

    // The right to start one is taken away.
    let closed = moderators("owner-2", 3, &[], 0, json!([]));
    assert_eq!(
        during(react("owner", "msg-2", HEART, true), closed)["ok"],
        true
    );
    let request = moderators("owner-2", 4, &[BOB], REACT, json!([]));
    let taken = moderators("owner-2", 5, &[BOB], 0, json!([]));
    assert_eq!(
        during(react("owner", "msg-3", HEART, true), request)["ok"],
        true
    );
    assert_eq!(
        during(react("bob", "msg-2", THUMB, true), taken),
        refused("denied")
    );

    // The member is removed.
    let kicked = kick("owner-2", BOB, 1, "k");
    assert_eq!(
        during(react("bob", "msg-2", HEART, true), kicked),
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    let banned = json!({"op":"ban","session":hash("owner-2"),"target":ANN,"request_id":"b"});
    assert_eq!(
        during(react("ann", "msg-2", HEART, true), banned),
        json!({"ok":false,"error":"unauthorized","because":"banned"})
    );
    counts_agree(&db);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_message_has_at_most_twenty_emoji() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "text"));
    let emoji: Vec<_> = ('🍇'..='🍞').map(String::from).collect();
    for emoji in &emoji[..19] {
        changes(&mut port, react("ann", "msg-1", emoji, true));
    }

    // Two workers race for the last place, each round with other emoji.
    for round in 0..6 {
        rest(&db);
        let (a, b) = (&emoji[19 + round % 2], &emoji[20 + round % 2]);
        let (first, second) = thread::scope(|scope| {
            let (port, other) = (&mut port, &mut other);
            let first = scope.spawn(move || port.send(react("ann", "msg-1", a, true)));
            let second = other.send(react("bob-2", "msg-1", b, true));
            (first.join().unwrap(), second)
        });
        let full = json!({"ok":false,"error":"conflict"});
        assert_eq!(
            [&first, &second]
                .into_iter()
                .filter(|reply| **reply == full)
                .count(),
            1,
            "{first} {second}"
        );
        assert_eq!(shown(&mut port, "owner").as_array().unwrap().len(), 20);
        counts_agree(&db);
        let (seed, used) = if first == full {
            ("bob", b)
        } else {
            ("ann", a)
        };
        changes(&mut port, react(seed, "msg-1", used, false));
    }

    // Joining an emoji and leaving it still work when it is full.
    rest(&db);
    changes(&mut port, react("ann", "msg-1", &emoji[19], true));
    changes(&mut port, react("bob", "msg-1", &emoji[0], true));
    port.reject(react("bob", "msg-1", &emoji[20], true), "conflict");
    changes(&mut port, react("ann", "msg-1", &emoji[19], false));
    changes(&mut port, react("bob", "msg-1", &emoji[20], true));
}

/// Two workers change the same message all the time.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn many_changes_at_once_are_all_counted() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it drops the log of changes");
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    open(&mut port);
    sent(&mut port, say("ann", "general", "p1", "text"));
    sent(&mut port, say("ann", "general", "p2", "text"));

    // MongoDB creates the collections with the first rows, also when two
    // workers write those at once.
    for round in 0..3 {
        for name in ["message_reactions", "reaction_limits", "message_changes"] {
            db.collection::<Document>(name).drop().run().checked();
        }
        check(&fixture, true);
        if round == 0 {
            super::upgrade::upgrade(&fixture);
            check(&fixture, true);
        }
        assert_eq!(shown(&mut port, "ann"), Value::Null);
        thread::scope(|scope| {
            let port = &mut port;
            scope.spawn(move || changes(port, react("ann", "msg-1", THUMB, true)));
            changes(&mut other, react("bob-2", "msg-1", THUMB, true));
        });
        let both = json!([seen(THUMB, 2, true)]);
        assert_eq!(shown(&mut port, "ann"), both, "round {round}");
    }

    let made = |port: &mut Port, seeds: [&str; 2], step: usize| {
        let mut made = 0;
        for n in 0..16 {
            // The same member through both workers, and others beside them.
            let seed = seeds[n % 2];
            let emoji = [THUMB, HEART, "🎉"][(n * step) % 3];
            let message = ["msg-1", "msg-2"][n / 2 % 2];
            let reply = port.send(react(seed, message, emoji, n % 5 != step));
            assert_eq!(reply["ok"], true, "{reply}");
            made += usize::from(reply["changed"] == true);
        }
        made
    };
    let before = rows(&db, "message_changes").len();
    let (first, second) = thread::scope(|scope| {
        let port = &mut port;
        let first = scope.spawn(move || made(port, ["ann", "bob"], 1));
        let second = made(&mut other, ["ann-2", "owner-2"], 2);
        (first.join().unwrap(), second)
    });
    counts_agree(&db);
    // Everything that changed something is in the log, once and in order.
    let numbers = rows(&db, "message_changes").len();
    assert_eq!(numbers, before + first + second);
    let latest = port.send(page("ann", "general"))["change"].clone();
    assert_eq!(latest, marker(&db, "general", numbers as i64));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_deleted_message_takes_its_reactions_along() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it deletes a message by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    // Eleven, so that one number begins with another.
    for n in 1..=11 {
        if n == 6 {
            backdate(&db);
        }
        sent(&mut port, say("ann", "general", &format!("p{n}"), "text"));
    }
    sent(&mut port, say("ann", "other", "o1", "text"));
    for message in ["msg-1", "msg-2", "msg-10", "msg-11"] {
        for seed in ["ann", "bob", "owner"] {
            changes(&mut port, react(seed, message, THUMB, true));
        }
    }
    let mut elsewhere = react("bob", "msg-1", THUMB, true);
    elsewhere["channel"] = json!("other");
    changes(&mut port, elsewhere);
    assert_eq!(rows(&db, "message_reactions").len(), 4 * 4 + 2);

    // The author's deletion and a moderator's.
    for (seed, seq, left) in [("ann", 1, 3), ("owner", 10, 2)] {
        let request = delete(seed, "general", &format!("msg-{seq}"), "d1");
        assert_eq!(port.send(request)["ok"], true);
        let kept = rows(&db, "message_reactions");
        assert_eq!(kept.len(), left * 4 + 2);
        for row in kept {
            let id = row.get_document("_id").unwrap();
            assert!(id.get_str("channel") == Ok("other") || id.get_i64("seq") != Ok(seq));
        }
    }
    counts_agree(&db);
    // A repeat of an old request does not bring anything back.
    port.reject(react("bob", "msg-1", THUMB, true), "not_found");
    port.reject(react("bob", "msg-10", THUMB, false), "not_found");
    assert_eq!(rows(&db, "message_reactions").len(), 2 * 4 + 2);

    // A worker from before reactions leaves the rows. Nobody sees them.
    let mut id = key();
    id.insert("channel", "general");
    id.insert("seq", 11_i64);
    db.collection::<Document>("messages")
        .replace_one(doc! {"_id":&id}, doc! {"deletedAt":DateTime::now()})
        .run()
        .checked();
    port.reject(reactors("bob", "msg-11", THUMB, None), "not_found");
    let page = port.send(with_reactions(page("bob", "general")));
    assert_eq!(page["ok"], true);
    assert_eq!(
        page["messages"].as_array().unwrap().last().unwrap()["id"],
        "msg-9"
    );
}

/// Move all posts out of the burst limit. Just after midnight that is the day
/// before, which the message and its receipt also name.
pub fn backdate(db: &Database) {
    let at = DateTime::now().timestamp_millis() - 60_000;
    let day = doc! {"$set":{"bucket":at.div_euclid(86_400_000)}};
    let named = doc! {"bucket":{"$exists":true}};
    let created = doc! {"$set":{"createdAt":DateTime::from_millis(at)}};
    for (rows, which, change) in [
        ("messages", doc! {}, created),
        ("messages", named.clone(), day.clone()),
        ("nonces", named, day),
    ] {
        db.collection::<Document>(rows)
            .update_many(which, change)
            .run()
            .checked();
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repeat_of_an_empty_removal_leaves_later_reactions() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    let empty = remove("owner", "msg-1", "empty", Some(THUMB), Some(ANN));
    assert_eq!(keeps(&mut port, empty.clone()), json!([]));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    let log = rows(&db, "message_changes");
    let fence = counter_next(&db);
    let spending = rows(&db, "reaction_limits");

    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    let mut retry = empty;
    retry["session"] = json!(hash("owner-2"));
    assert_eq!(keeps(&mut other, retry), json!([seen(THUMB, 1, false)]));
    other.reject(remove("owner-2", "msg-1", "empty", None, None), "conflict");
    assert_eq!(rows(&db, "message_changes"), log);
    assert_eq!(rows(&db, "reaction_limits"), spending);
    assert_eq!(counter_next(&db), fence);
    assert!(rows(&db, "audit")
        .iter()
        .all(|row| row.get_str("event") != Ok("reactions_removed")));
    counts_agree(&db);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn moderators_remove_reactions_once_and_on_record() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    open(&mut port);
    sent(&mut port, say("ann", "general", "p1", "text"));
    sent(&mut port, say("bob", "general", "p2", "text"));
    for (seed, emoji) in [
        ("owner", THUMB),
        ("ann", THUMB),
        ("bob", THUMB),
        ("ann", HEART),
        ("bob", HEART),
        ("ann", "🎉"),
    ] {
        changes(&mut port, react(seed, "msg-1", emoji, true));
    }
    let audit = || {
        let mut rows = rows(&db, "audit");
        rows.retain(|row| row.get_str("event") == Ok("reactions_removed"));
        rows
    };

    // One member's. The answer shows the moderator's own reactions.
    let one = remove("bob", "msg-1", "r1", Some("\u{2764}"), Some(ANN));
    let left = changes(&mut port, one.clone());
    let expected = json!([
        seen(THUMB, 3, true),
        seen(HEART, 1, true),
        seen("🎉", 1, false)
    ]);
    assert_eq!(left, expected);
    assert_eq!(audit().len(), 1);
    let row = &audit()[0];
    assert_eq!(row.len(), 9);
    for (name, value) in [
        ("actor", BOB),
        ("target", ANN),
        ("channel", "general"),
        ("emoji", HEART),
    ] {
        assert_eq!(row.get_str(name), Ok(value));
    }
    assert_eq!(row.get_i64("seq"), Ok(1));
    assert_eq!(row.get_i64("actorGeneration"), Ok(1));

    // A late copy of the request changes nothing, also when Ann has reacted
    // again, and on the other worker.
    changes(&mut port, react("ann", "msg-1", HEART, true));
    let mut late = one.clone();
    late["session"] = json!(hash("bob-2"));
    let now = keeps(&mut other, late);
    assert_eq!(now[1], seen(HEART, 2, true));
    // The nonce belongs to this one request.
    for request in [
        remove("bob", "msg-1", "r1", Some(HEART), None),
        remove("bob", "msg-1", "r1", Some(HEART), Some(OWNER)),
        remove("bob", "msg-1", "r1", None, None),
        remove("bob", "msg-2", "r1", Some(HEART), Some(ANN)),
        delete("bob", "general", "msg-1", "r1"),
        edit("bob", "general", "msg-2", "r1", "text"),
        say("bob", "general", "r1", "text"),
        remove("bob", "msg-1", "p2", None, None),
    ] {
        port.reject(request, "conflict");
    }
    // Nothing to remove. Only the receipts and their write fence are recorded.
    let fence = counter_next(&db);
    let log = rows(&db, "message_changes");
    for request in [
        remove("bob", "msg-1", "r2", Some("🎉"), Some(OWNER)),
        remove("bob", "msg-1", "r2-emoji", Some("🍇"), None),
        remove("bob", "msg-2", "r2-all", None, None),
    ] {
        keeps(&mut port, request);
    }
    assert_eq!((counter_next(&db), audit().len()), (fence + 3, 1));
    assert_eq!(rows(&db, "message_changes"), log);

    // One emoji, from those who have others too and those who have not.
    let left = changes(
        &mut other,
        remove("bob-2", "msg-1", "r3", Some(THUMB), None),
    );
    assert_eq!(left, json!([seen(HEART, 2, true), seen("🎉", 1, false)]));
    counts_agree(&db);
    let who = port.send(reactors("ann", "msg-1", THUMB, None));
    assert_eq!(who["members"], json!([]));
    // The owner's row had nothing else.
    assert_eq!(rows(&db, "message_reactions").len(), 3);

    // All of them. The owner needs no role.
    let all = remove("owner", "msg-1", "r4", None, None);
    assert_eq!(changes(&mut port, all.clone()), json!([]));
    assert!(rows(&db, "message_reactions").is_empty());
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    assert_eq!(keeps(&mut port, all), json!([seen(THUMB, 1, false)]));
    let recorded = audit();
    assert_eq!(recorded.len(), 3);
    let whole = recorded.iter().find(|row| !row.contains_key("emoji"));
    assert_eq!(whole.unwrap().get_str("actor"), Ok(OWNER));
    assert!(!whole.unwrap().contains_key("target"));

    // Two moderators at once: one of them did it.
    for round in 0..4 {
        rest(&db);
        keeps(&mut port, react("ann", "msg-1", THUMB, true));
        let nonce = format!("both-{round}");
        let request = |seed| remove(seed, "msg-1", &nonce, Some(THUMB), Some(ANN));
        let before = audit().len();
        let (first, second) = thread::scope(|scope| {
            let port = &mut port;
            let first = request("bob");
            let first = scope.spawn(move || port.send(first));
            let second = other.send(request("owner-2"));
            (first.join().unwrap(), second)
        });
        assert_ne!(first["changed"], second["changed"], "{first} {second}");
        assert_eq!(audit().len(), before + 1);
        changes(&mut port, react("ann", "msg-1", THUMB, true));
    }
}

/// A burst of twenty, then two a second, whatever the message or channel.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn reactions_have_a_limit_of_their_own() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "text"));
    sent(&mut port, say("ann", "other", "p1", "text"));
    changes(&mut port, react("bob", "msg-1", HEART, true));
    // The allowance is used up, and comes back in five seconds from now.
    let mut id = key();
    id.insert("member", ANN);
    let until = |ahead: i64| {
        let until = DateTime::from_millis(DateTime::now().timestamp_millis() + ahead);
        db.collection::<Document>("reaction_limits")
            .replace_one(doc! {"_id":&id}, doc! {"_id":&id, "until":until})
            .upsert(true)
            .run()
            .checked();
    };
    until(9_900);
    let mut elsewhere = react("ann-2", "msg-1", THUMB, true);
    elsewhere["channel"] = json!("other");
    for (port, request) in [
        (&mut port, react("ann", "msg-1", THUMB, true)),
        (&mut other, elsewhere.clone()),
    ] {
        let (wait, slowmode) = port.limited(request);
        assert!((1..=500).contains(&wait) && !slowmode);
    }
    // A refused one leaves nothing behind, and a repeated one needs nothing.
    assert_eq!(rows(&db, "message_reactions").len(), 2);
    keeps(&mut port, react("ann", "msg-1", THUMB, false));
    // Others, and other kinds of writes, have their own.
    changes(&mut port, react("bob", "msg-1", THUMB, true));
    sent(&mut port, say("ann", "general", "p2", "text"));
    sent(&mut port, edit("ann", "general", "msg-1", "e1", "text"));
    // It comes back by itself, and a clock far ahead does not lock anyone out.
    thread::sleep(std::time::Duration::from_millis(600));
    changes(&mut other, elsewhere);
    until(36_000_000);
    for n in 0..20 {
        changes(&mut port, react("ann", "msg-1", HEART, n % 2 == 0));
    }
    // Moderators have the same one.
    until(9_900);
    let request = moderators("owner", 1, &[ANN], MANAGE, json!([]));
    assert_eq!(port.send(request)["ok"], true);
    port.limited(remove("ann", "msg-1", "r1", None, None));
    until(0);
    changes(&mut port, remove("ann", "msg-1", "r1", None, None));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn who_reacted_comes_in_pages() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds reactions by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    let people: Vec<_> = (0..250).map(|n| format!("m_{n:043}")).collect();
    let at = DateTime::now();
    let row = |member: &str, emojis: Vec<Document>| {
        let mut id = key();
        id.extend(doc! {"channel":"general", "seq":1_i64, "member":member});
        doc! {"_id":id, "emojis":emojis}
    };
    // Every fifth has only the heart.
    let mut all: Vec<_> = people
        .iter()
        .enumerate()
        .map(|(n, member)| {
            let mut emojis = vec![doc! {"emoji":HEART, "at":at}];
            if n % 5 != 0 {
                emojis.push(doc! {"emoji":THUMB, "at":at});
            }
            row(member, emojis)
        })
        .collect();
    all.push(row(
        "",
        vec![
            doc! {"emoji":HEART, "count":250_i64},
            doc! {"emoji":THUMB, "count":200_i64},
        ],
    ));
    let reactions = db.collection::<Document>("message_reactions");
    reactions.insert_many(all).run().checked();
    counts_agree(&db);

    for (emoji, expected) in [
        (HEART, people.clone()),
        (
            THUMB,
            (0..250)
                .filter(|n| n % 5 != 0)
                .map(|n| people[n].clone())
                .collect(),
        ),
    ] {
        let mut found: Vec<String> = vec![];
        loop {
            let after = found.last().cloned();
            let page = port.send(reactors("ann", "msg-1", emoji, after.as_deref()));
            let members = page["members"].as_array().unwrap();
            found.extend(members.iter().map(|id| id.as_str().unwrap().to_owned()));
            assert_eq!(page["more"], found.len() < expected.len());
            if page["more"] == false {
                break;
            }
            assert_eq!(members.len(), 100);
        }
        assert_eq!(found, expected);
    }

    // One emoji of all of them, and a page beside it.
    changes(&mut port, remove("owner", "msg-1", "r1", Some(HEART), None));
    counts_agree(&db);
    assert_eq!(shown(&mut port, "ann"), json!([seen(THUMB, 200, false)]));
    assert_eq!(rows(&db, "message_reactions").len(), 201);
}

#[test]
#[ignore = "requires pinned mongod and a compiled Phoenix gateway"]
fn a_full_reaction_page_can_be_read_through_the_gateway() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages and reactions by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let filename = "🟩".repeat(255);
    let kind = "🟩".repeat(128);
    let content = "🟩".repeat(2000);
    for n in 0..50 {
        backdate(&db);
        forget_limits(&db);
        let files: Vec<_> = (0..4)
            .map(|file| {
                let uploaded = port.send(attachment_upload(
                    "bob",
                    "general",
                    &format!("file-{n}-{file}"),
                    &filename,
                    &kind,
                    "YQ==",
                ));
                assert_eq!(uploaded["ok"], true, "{uploaded}");
                uploaded["attachment"]["id"].clone()
            })
            .collect();
        let mut post = say("bob", "general", &format!("page-{n}"), &content);
        post["attachments"] = json!(files);
        sent(&mut port, post);
    }

    let tones = ['🏻', '🏼', '🏽', '🏾', '🏿'];
    let emoji: Vec<_> = (0..20)
        .map(|n| format!("👩{}‍❤️‍💋‍👨{}", tones[n / 5], tones[n % 5]))
        .collect();
    assert!(emoji.iter().all(|name| name.len() == 35));
    for n in 1..=50 {
        rest(&db);
        for name in &emoji {
            changes(&mut port, react("bob", &format!("msg-{n}"), name, true));
        }
    }
    let before = port.send(page("bob", "general"))["change"].clone();
    let mut since = Value::Null;
    for n in 1..=17 {
        forget_limits(&db);
        sent(
            &mut port,
            edit(
                "bob",
                "general",
                &format!("msg-{n}"),
                &format!("edit-{n}"),
                &content,
            ),
        );
        if n == 2 {
            since = port.send(page("bob", "general"))["change"].clone();
        }
    }

    // Plain updates still fit under 256 KiB. With reactions they do not.
    let plain = page_since("ann", "general", before.as_str().unwrap());
    let reply = port.send(plain.clone());
    assert_eq!(reply["reset"], false);
    assert_eq!(reply["updated"].as_array().unwrap().len(), 17);
    let reply = port.send(with_reactions(plain));
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["reset"], true);
    assert_eq!(reply["updated"], json!([]));
    assert_eq!(reply["deleted"], json!([]));

    let bearer = |seed: &str| format!("{}A", &hash(seed)[..42]);
    let tokens = [bearer("gateway-bob"), bearer("gateway-ann")];
    let requests = json!({
        "resume": [proof(BOB, &tokens[0], None), proof(ANN, &tokens[1], None)],
        "tokens":tokens, "since":since, "emoji":emoji
    });
    let file = fixture.dir.join("reaction-pages.json");
    fs::write(&file, serde_json::to_vec(&requests).unwrap()).unwrap();
    let mut mix = std::process::Command::new("mix");
    fixture.configure(&mut mix);
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args([
            "run",
            "--no-start",
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/port/message_reactions.exs"
            ),
        ])
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(&file)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

/// The log of changes, which edits and deletions share.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_popular_message_does_not_end_everyones_place() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages and changes by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let now = DateTime::now().timestamp_millis();
    let id = |name: &str, number: i64| {
        let mut id = key();
        id.insert("channel", "general");
        id.insert(name, number);
        id
    };
    let messages = (1_i64..=160).map(|seq| {
        doc! {"_id":id("seq", seq),"author":ANN,"content":"text",
        "createdAt":DateTime::from_millis(now - 1_000_000 + seq)}
    });
    db.collection::<Document>("messages")
        .insert_many(messages)
        .run()
        .checked();
    changes(&mut port, react("ann", "msg-7", THUMB, true));
    let changed = db.collection::<Document>("message_changes");
    let add = |numbers: std::ops::RangeInclusive<i64>, seq: fn(i64) -> i64| {
        let rows = numbers.map(|change| {
            doc! {"_id":id("change", change),"seq":seq(change),"kind":"update",
            "mark":mongodb::bson::oid::ObjectId::new(),"createdAt":DateTime::now()}
        });
        changed.insert_many(rows).run().checked();
    };
    let mut asked = |change: i64, with: Value| {
        let mut request = page_since("ann", "general", marker(&db, "general", change));
        if !with.is_null() {
            request["with"] = with;
        }
        port.send(request)
    };
    // A thousand reactions to one message in an older page are one change.
    add(2..=1_001, |_| 7);
    assert_eq!(asked(1, json!(["pins"]))["reset"], false);
    assert_eq!(asked(1, Value::Null)["reset"], true);
    let mut since = |change: i64| asked(change, json!(["reactions"]));
    let one = since(1);
    assert_eq!(
        (&one["reset"], &one["deleted"]),
        (&json!(false), &json!([]))
    );
    assert_eq!(one["updated"].as_array().unwrap().len(), 1);
    assert_eq!(
        one["updated"][0]["reactions"],
        json!([seen(THUMB, 1, true)])
    );
    // One more is too long a way.
    add(1_002..=1_002, |_| 7);
    assert_eq!(since(1)["reset"], true);
    assert_eq!(since(2)["reset"], false);
    // A hundred messages are found one by one, and one more is too many.
    add(1_003..=1_103, |change| change - 1_002);
    let hundred = since(1_003);
    assert_eq!(hundred["reset"], false);
    assert_eq!(hundred["updated"].as_array().unwrap().len(), 100);
    let more = since(1_002);
    assert_eq!(more["reset"], true);
    assert_eq!(more["updated"], json!([]));
}

/// One page is one moment, counts and own reactions included.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_page_and_its_reactions_are_one_snapshot() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "one"));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    let request = with_reactions(page_since("bob", "general", "0"));
    let before = port.send(request.clone());
    fixture.fail_commands(
        doc! {"times":1},
        doc! {"failCommands":["find"], "namespace":"intercord.message_reactions",
        "blockConnection":true, "blockTimeMS":1_500},
    );
    let started = std::time::Instant::now();
    let during = thread::scope(|scope| {
        let (port, request) = (&mut port, request.clone());
        let held = scope.spawn(move || port.send(request));
        thread::sleep(std::time::Duration::from_millis(500));
        let edited = other.send(edit("ann-2", "general", "msg-1", "e1", "after"));
        assert_eq!(edited["ok"], true);
        assert!(started.elapsed().as_millis() < 1_400, "too late to matter");
        held.join().unwrap()
    });
    assert!(started.elapsed().as_millis() >= 1_500, "nothing waited");
    assert_eq!(during, before);
    changes(&mut other, react("bob-2", "msg-1", THUMB, true));
    let after = port.send(request);
    assert_eq!(after["messages"], after["updated"]);
    assert_eq!(after["messages"][0]["content"], "after");
    assert_eq!(
        after["messages"][0]["reactions"],
        json!([seen(THUMB, 2, true)])
    );
}

/// Rows that this worker cannot have written close the channel, instead of
/// showing something wrong. They do not trouble a gateway that does not ask.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn damaged_reactions_are_not_shown() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    let reactions = db.collection::<Document>("message_reactions");
    let mut id = key();
    id.extend(doc! {"channel":"general", "seq":1_i64, "member":""});
    let mut mine = id.clone();
    mine.insert("member", ANN);
    let at = DateTime::now();
    let entry = |count: i64| doc! {"emoji":THUMB, "count":count};
    for (id, bad) in [
        (&id, doc! {"emojis":[]}),
        (&id, doc! {"emojis":[entry(0)]}),
        (&id, doc! {"emojis":[entry(1), entry(1)]}),
        (&id, doc! {"emojis":[entry(1)], "extra":1}),
        (&id, doc! {"emojis":[{"emoji":HEART, "count":1_i64}]}),
        (&mine, doc! {"emojis":[{"emoji":THUMB}]}),
        (&mine, doc! {"emojis":[{"emoji":HEART, "at":at}]}),
    ] {
        let good = reactions.find_one(doc! {"_id":id}).run().checked().unwrap();
        reactions.replace_one(doc! {"_id":id}, bad).run().checked();
        port.reject(with_reactions(page("ann", "general")), "unavailable");
        assert_eq!(port.send(page("ann", "general"))["ok"], true);
        reactions.replace_one(doc! {"_id":id}, good).run().checked();
    }
    // An emoji from a newer table is shown as it is.
    let newer = "\u{1fae8}\u{200d}\u{1f7e5}";
    for (id, entry) in [
        (&id, doc! {"emoji":newer, "count":1_i64}),
        (&mine, doc! {"emoji":newer, "at":at}),
    ] {
        reactions
            .replace_one(doc! {"_id":id}, doc! {"emojis":[entry]})
            .run()
            .checked();
    }
    assert_eq!(shown(&mut port, "ann"), json!([seen(newer, 1, true)]));
    changes(&mut port, react("ann", "msg-1", THUMB, true));
    changes(&mut port, remove("owner", "msg-1", "r1", None, None));
    forget_limits(&db);
}
