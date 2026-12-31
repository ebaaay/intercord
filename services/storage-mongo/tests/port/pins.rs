//! Pinned messages: rights, limit, races, pages and what a page of messages says.
use super::{
    message_actions::{
        community, delete, edit, forget_limits, ids, marker, moderators, page, page_since, reply,
        row, say, sent, sign_in, ANN, BOB, OWNER,
    },
    message_reactions::{backdate, while_reading},
    *,
};
use std::thread;

const PIN: u64 = 1 << 51;
const MANAGE: u64 = 1 << 13;
const READ: u64 = 1 << 10 | 1 << 16;

fn pin(seed: &str, message: &str, pinned: bool) -> Value {
    json!({"op":"pin","session":hash(seed),"channel":"general","message":message,"pinned":pinned})
}

fn within(channel: &str, mut request: Value) -> Value {
    request["channel"] = json!(channel);
    request
}

fn pins(seed: &str) -> Value {
    json!({"op":"pins","session":hash(seed),"channel":"general"})
}

fn before(seed: &str, time: &Value) -> Value {
    let mut request = pins(seed);
    request["before"] = time.clone();
    request
}

fn with(mut request: Value, extras: &[&str]) -> Value {
    request["with"] = json!(extras);
    request
}

#[track_caller]
fn done(port: &mut Port, request: Value, changed: bool) {
    assert_eq!(port.send(request), json!({"ok":true,"changed":changed}));
}

/// The pinned messages that a member gets, the last one first.
#[track_caller]
fn listed(port: &mut Port, seed: &str) -> Vec<String> {
    let reply = port.send(pins(seed));
    assert_eq!(reply["ok"], true, "{reply}");
    let pins = reply["pins"].as_array().unwrap().iter();
    pins.map(|pin| pin["message"]["id"].as_str().unwrap().to_owned())
        .collect()
}

fn stored(db: &Database, name: &str, filter: Document) -> u64 {
    let rows = db.collection::<Document>(name);
    rows.count_documents(filter).run().checked()
}

fn id(message: &Value) -> i64 {
    let id = message["id"].as_str().unwrap();
    id.strip_prefix("msg-").unwrap().parse().unwrap()
}

fn logged(db: &Database) -> (u64, u64) {
    let of = |action: i32| stored(db, "audit_log", doc! {"action":action});
    (of(74), of(75))
}

fn two_workers(fixture: &Fixture) -> (Port, Port) {
    let port = community(fixture);
    let mut other = Port::start(fixture);
    sign_in(&mut other, "-2");
    (port, other)
}

/// Write this many messages, past the limit on fast ones.
fn write(port: &mut Port, db: &Database, count: usize) {
    for n in 0..count {
        if n % 10 == 0 {
            backdate(db);
        }
        let mut request = say("ann", "general", "", "text");
        request["nonce"] = json!(test_nonce());
        sent(port, request);
    }
}

fn pin_all(port: &mut Port, db: &Database, numbers: std::ops::RangeInclusive<usize>) {
    for n in numbers {
        if n % 10 == 0 {
            forget_limits(db);
        }
        done(port, pin("owner", &format!("msg-{n}"), true), true);
    }
    forget_limits(db);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_the_right_to_pin_pins_and_every_reader_sees_it() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    sent(&mut port, say("ann", "other", "o1", "text"));
    // Nobody but the owner has it before a role gives it.
    port.reject(pin("ann", "msg-1", true), "denied");

    let mut revision = 1;
    let mut roles = |port: &mut Port, everyone: u64, given: u64, rules: Value| {
        let mut request = moderators("owner", revision, &[BOB], given, rules);
        request["roles"][0]["permissions"] = json!(everyone.to_string());
        assert_eq!(port.send(request)["ok"], true);
        revision += 1;
    };
    let rule = |allow: u64, deny: u64| {
        json!([{"type":"role","id":"mod","generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()}])
    };
    for (everyone, given, rules, may) in [
        (READ, PIN, json!([]), true),
        // Not even a member who may delete the message.
        (READ, MANAGE, json!([]), false),
        (READ, !(PIN | 1 << 3) & ((1 << 53) - 1), json!([]), false),
        (READ, 1 << 3, json!([]), true),
        (READ, 0, rule(PIN, 0), true),
        (READ, PIN, rule(0, PIN), false),
        // Without reading the channel, or its history, there is nothing to pin.
        (0, PIN, json!([]), false),
        (1 << 10, PIN, json!([]), false),
        (1 << 16, PIN, json!([]), false),
    ] {
        roles(&mut port, everyone, given, rules);
        let what = format!("{everyone} {given}");
        for pinned in [true, false] {
            let reply = port.send(pin("bob", "msg-1", pinned));
            assert_eq!(reply["ok"], may, "{what}: {reply}");
            assert!(may || reply["error"] == "denied", "{what}: {reply}");
        }
        port.reject(pin("ann", "msg-1", true), "denied");
        if everyone == READ {
            let seen = port.send(with(page("bob", "general"), &["pins"]));
            assert_eq!(seen["canPin"], may, "{what}");
        }
        forget_limits(&db);
    }

    // A channel that is hidden, gone or of another kind answers alike, whatever
    // the message, and so does the list.
    roles(&mut port, 0, 0, json!([]));
    for channel in ["general", "nowhere"] {
        for message in ["msg-1", "msg-99"] {
            port.reject(within(channel, pin("ann", message, true)), "denied");
        }
        port.reject(within(channel, pins("ann")), "denied");
    }

    // An announcement channel needs no other right.
    roles(&mut port, READ, PIN, json!([]));
    let channels = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"other","name":"other","type":"announcement","position":1},
        {"id":"slow","name":"slow","type":"voice","position":2,
            "slowmode":0}
    ]);
    let changed = port.send(replace_channels("owner", revision, channels));
    assert_eq!(changed["ok"], true, "{changed}");
    done(&mut port, within("other", pin("bob", "msg-1", true)), true);
    port.reject(within("slow", pin("owner", "msg-1", true)), "denied");
    port.reject(within("slow", pins("owner")), "denied");

    // A timed-out member reads the list and changes nothing.
    done(&mut port, pin("bob", "msg-1", true), true);
    assert_eq!(
        port.send(apply_timeout("owner", BOB, 1, 600, "t"))["ok"],
        true
    );
    for pinned in [true, false] {
        port.reject(pin("bob", "msg-1", pinned), "denied");
    }
    assert_eq!(listed(&mut port, "bob"), ["msg-1"]);
    let seen = port.send(with(page("bob", "general"), &["pins"]));
    assert_eq!(seen["canPin"], false);

    for bad in [
        pin("owner", "msg-01", true),
        pin("owner", "msg-0", true),
        within("gen eral", pin("owner", "msg-1", true)),
        within("gen eral", pins("owner")),
        before("owner", &json!("2026-12-31T00:00:00Z")),
        before("owner", &json!(1)),
        before("owner", &Value::Null),
    ] {
        port.reject(bad, "invalid");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_pin_is_there_once_and_follows_its_message() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = two_workers(&fixture);
    write(&mut port, &db, 3);
    sent(&mut port, reply("bob", "general", "p4", "answer", "msg-3"));
    assert_eq!(
        port.send(pins("bob")),
        json!({"ok":true,"pins":[],"more":false})
    );
    done(&mut port, pin("owner", "msg-1", false), false);
    for message in ["msg-9", "msg-9223372036854775807"] {
        port.reject(pin("owner", message, true), "not_found");
    }

    // The same request again, also through the other worker, writes nothing.
    let counter = counter_next(&db);
    done(&mut port, pin("owner", "msg-2", true), true);
    done(&mut other, pin("owner-2", "msg-2", true), false);
    done(&mut port, pin("owner", "msg-2", true), false);
    assert_eq!(counter_next(&db), counter + 1);
    assert_eq!(logged(&db), (1, 0));
    assert_eq!(stored(&db, "message_changes", doc! {}), 1);
    let entry = json!({"op":"audit_log","session":hash("owner"),"limit":1});
    let mut entry = port.send(entry)["entries"][0].take();
    entry.as_object_mut().unwrap().remove("id");
    assert_eq!(
        entry,
        json!({"action":74,"actor":OWNER,"target":ANN,"channel":"general",
            "changes":[{"key":"message_id","new":"msg-2"}]})
    );

    // The last pinned comes first, not the newest message, also when the clock of
    // the worker before was ahead.
    let ahead = DateTime::from_millis(DateTime::now().timestamp_millis() + 60_000);
    db.collection::<Document>("message_pins")
        .update_one(doc! {}, doc! {"$set":{"at":ahead}})
        .run()
        .checked();
    done(&mut other, pin("owner-2", "msg-4", true), true);
    done(&mut port, pin("owner", "msg-1", true), true);
    let seen = other.send(pins("bob-2"));
    let list = seen["pins"].as_array().unwrap();
    let plain = port.send(page("bob", "general"))["messages"].clone();
    for (pin, number) in list.iter().zip([1, 4, 2]) {
        assert_eq!(pin["by"], OWNER);
        assert_eq!(pin["message"], plain[number - 1]);
    }
    assert_eq!((list.len(), &seen["more"]), (3, &json!(false)));
    // Each page goes on where the one before ended.
    let next = other.send(before("bob-2", &list[0]["pinnedAt"]));
    assert_eq!(next["pins"], json!(list[1..]));
    let next = other.send(before("bob-2", &list[2]["pinnedAt"]));
    assert_eq!(next["pins"], json!([]));

    // Whoever watches the channel learns of it, and only who asks is told what.
    let since = marker(&db, "general", 1);
    let old = port.send(page_since("bob", "general", &since));
    assert_eq!(ids(&old["updated"]), ["msg-1", "msg-4"]);
    assert!(!old.to_string().contains("inned") && old.get("canPin").is_none());
    let both = with(page_since("bob", "general", &since), &["pins", "reactions"]);
    let seen = port.send(both);
    assert_eq!(seen["canPin"], false);
    let marked = |list: &Value| -> Vec<bool> {
        let messages = list.as_array().unwrap().iter();
        messages.map(|message| message["pinned"] == true).collect()
    };
    assert_eq!(marked(&seen["messages"]), [true, true, false, true]);
    assert_eq!(marked(&seen["updated"]), [true, true]);
    assert!(seen["messages"][2].get("pinned").is_none());
    for bad in [&["pins", "pins"][..], &["pin"], &[]] {
        port.reject(with(page("bob", "general"), bad), "invalid");
    }

    // An edit leaves the pin where it is and shows in the list.
    let edited = sent(&mut port, edit("ann", "general", "msg-2", "e1", "changed"));
    assert_eq!(listed(&mut port, "bob"), ["msg-1", "msg-4", "msg-2"]);
    assert_eq!(port.send(pins("bob"))["pins"][2]["message"], edited);
    // A deletion takes the pin along, and no entry says that it was unpinned.
    let gone = delete("ann", "general", "msg-1", "d1");
    assert_eq!(port.send(gone)["ok"], true);
    assert_eq!(listed(&mut port, "bob"), ["msg-4", "msg-2"]);
    for pinned in [true, false] {
        port.reject(pin("owner", "msg-1", pinned), "not_found");
    }
    let gone = delete("ann", "general", "msg-3", "d2");
    assert_eq!(port.send(gone)["ok"], true);
    let answer = &port.send(pins("bob"))["pins"][0]["message"];
    assert_eq!(answer["parentDeleted"], true);

    done(&mut port, pin("owner", "msg-2", false), true);
    done(&mut port, pin("owner", "msg-2", false), false);
    assert_eq!(logged(&db), (3, 1));
    assert_eq!(stored(&db, "message_pins", doc! {}), 1);
    // Ten changes of messages in ten seconds, together with edits. These are
    // the fifth to the tenth. What changes nothing is free.
    for n in 0..6 {
        done(&mut port, pin("owner", "msg-2", n % 2 == 0), true);
        done(&mut port, pin("owner", "msg-2", n % 2 == 0), false);
    }
    port.limited(pin("owner", "msg-2", true));
    port.reject(edit("owner", "general", "msg-4", "e2", "x"), "denied");
    sent(&mut port, say("owner", "general", "p5", "text"));
    port.limited(edit("owner", "general", "msg-5", "e3", "x"));

    // It outlives the worker.
    drop((port, other));
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-3");
    assert_eq!(listed(&mut port, "bob-3"), ["msg-4"]);
}

/// 250 pins, the last places from two sides, and what an older worker left.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_channel_has_at_most_250_pins() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = two_workers(&fixture);
    write(&mut port, &db, 253);
    pin_all(&mut port, &db, 1..=249);
    // One place is left for two.
    let (first, second) = thread::scope(|scope| {
        let port = &mut port;
        let first = scope.spawn(move || port.send(pin("owner", "msg-250", true)));
        let second = other.send(pin("owner-2", "msg-251", true));
        (first.join().unwrap(), second)
    });
    let mut replies = [first, second];
    replies.sort_by_key(|reply| reply["ok"] == false);
    assert_eq!(
        replies,
        [
            json!({"ok":true,"changed":true}),
            json!({"ok":false,"error":"conflict"})
        ]
    );
    assert_eq!(stored(&db, "message_pins", doc! {}), 250);
    port.reject(pin("owner", "msg-252", true), "conflict");
    // The other channels have places of their own.
    sent(&mut port, say("ann", "other", "o1", "text"));
    done(
        &mut port,
        within("other", pin("owner", "msg-1", true)),
        true,
    );

    // Five pages show each of them once, the last pinned first. Reading one costs
    // the rows of the pins and the messages of a page.
    let (mut found, mut request) = (Vec::new(), pins("bob"));
    loop {
        let mut seen = Value::Null;
        let entries = fixture.profiled(|| seen = port.send(request.clone()));
        let cost = |name: &str| -> i64 {
            let ns = format!("intercord.{name}");
            let of = entries
                .iter()
                .filter(|entry| entry.get_str("ns") == Ok(&ns));
            of.map(|entry| {
                assert!(!entry.get_str("planSummary").unwrap().contains("COLLSCAN"));
                super::neighbours::number(entry, "docsExamined")
            })
            .sum()
        };
        assert_eq!(cost("message_pins"), 250);
        assert!(cost("messages") <= 51, "{}", cost("messages"));
        let page = seen["pins"].as_array().unwrap();
        assert_eq!(page.len(), 50);
        found.extend(page.iter().map(|pin| id(&pin["message"])));
        if seen["more"] == false {
            break;
        }
        request = before("bob", &page[49]["pinnedAt"]);
    }
    assert_eq!(found.len(), 250);
    assert!(found[1..].iter().rev().copied().eq(1..=249));

    // One more cannot come from a worker.
    let rows = db.collection::<Document>("message_pins");
    let mut more = rows
        .find_one(doc! {"_id.channel":"general"})
        .run()
        .checked();
    let more = more.as_mut().unwrap();
    more.get_document_mut("_id").unwrap().insert("seq", 252_i64);
    more.insert("at", DateTime::now());
    rows.insert_one(&*more).run().checked();
    let report = command(&fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(report.stdout).unwrap();
    assert!(report.contains("PROBLEM message_pins: channels with more than 250 pins: 1"));
    let more = doc! {"_id":more.get("_id")};
    assert_eq!(rows.delete_one(more).run().checked().deleted_count, 1);

    // An older worker deletes two pinned messages and leaves the rows. They are
    // not shown, and at the limit they make room.
    for seq in [249, 248] {
        let own = row(&db, "general", seq);
        let kept = rows.find_one(doc! {"_id":own.get("_id")}).run().checked();
        let gone = delete("ann", "general", &format!("msg-{seq}"), &format!("d{seq}"));
        assert_eq!(port.send(gone)["ok"], true);
        rows.insert_one(kept.unwrap()).run().checked();
    }
    let seen = port.send(pins("bob"));
    let first = seen["pins"].as_array().unwrap();
    assert_eq!((first.len(), &seen["more"]), (50, &json!(true)));
    assert_eq!(first[1]["message"]["id"], "msg-247");
    done(&mut port, pin("owner", "msg-252", true), true);
    assert_eq!(
        stored(&db, "message_pins", doc! {"_id.channel":"general"}),
        249
    );
    done(&mut port, pin("owner", "msg-253", true), true);
    let last = if found[0] == 250 {
        "msg-251"
    } else {
        "msg-250"
    };
    port.reject(pin("owner", last, true), "conflict");
}

/// A message that goes, a right that is lost, or the same pin from two sides.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_waiting_pin_checks_again() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = two_workers(&fixture);
    write(&mut port, &db, 3);
    let given = |revision, mods: &[&str]| moderators("owner-2", revision, mods, PIN, json!([]));
    assert_eq!(other.send(given(1, &[ANN, BOB]))["ok"], true);
    let mut during = while_reading(&fixture, "message_pins", (&mut port, &mut other));
    let refused = |error: &str| json!({"ok":false,"error":error});
    // `delete` reads this collection only to remove a row, which is no `find`.
    let gone = delete("ann-2", "general", "msg-1", "d1");
    assert_eq!(
        during(pin("bob", "msg-1", true), gone),
        refused("not_found")
    );
    assert_eq!(stored(&db, "message_pins", doc! {}), 0);
    let hidden = json!([{"type":"role","id":"everyone","generation":null,"allow":"0",
        "deny":"1024"}]);
    let closed = moderators("owner-2", 2, &[ANN, BOB], PIN, hidden);
    assert_eq!(during(pin("bob", "msg-2", true), closed), refused("denied"));
    let back = during(pin("owner", "msg-3", true), given(3, &[ANN, BOB]));
    assert_eq!(back["changed"], true);
    let taken = given(4, &[ANN]);
    assert_eq!(during(pin("bob", "msg-2", true), taken), refused("denied"));
    let back = during(pin("owner", "msg-2", true), given(5, &[ANN, BOB]));
    assert_eq!(back["changed"], true);
    let muted = apply_timeout("owner-2", ANN, 1, 600, "t");
    assert_eq!(during(pin("ann", "msg-3", false), muted), refused("denied"));
    let kicked = kick("owner-2", BOB, 1, "k");
    assert_eq!(
        during(pin("bob", "msg-3", false), kicked),
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    assert_eq!(logged(&db), (2, 0));
    drop(during);
    assert_eq!(listed(&mut other, "owner-2"), ["msg-2", "msg-3"]);
}

/// The first pin commits, loses its answer and has to run again. It still says
/// that something changed, so that the channel is told, and is logged once.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_pin_with_a_lost_commit_answer_happens_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    for (pinned, entries) in [(true, (1, 0)), (false, (1, 1))] {
        let later = doc! {
            "failCommands": ["commitTransaction"], "errorCode": 251,
            "errorLabels": ["TransientTransactionError"]
        };
        let request = pin("owner", "msg-1", pinned);
        let reply = super::deadlines::lose_answer(
            &fixture,
            &mut port,
            40_000,
            later,
            doc! {"times":1},
            request.clone(),
            || logged(&db) == entries,
        );
        assert_eq!(reply, json!({"ok":true,"changed":true}));
        done(&mut port, request, false);
        assert_eq!(logged(&db), entries);
        assert_eq!(stored(&db, "message_pins", doc! {}), u64::from(pinned));
    }
}

/// The pins of a deleted channel stay with its messages, out of reach, and a
/// backup without a pin that was taken away has lost nothing.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn pins_go_with_their_channel_and_into_a_backup() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let made = json!({"op":"create_channel","session":hash("owner"),"name":"news","type":"text",
        "parent":null,"request_id":"c1"});
    let news = port.send(made)["channel"].as_str().unwrap().to_owned();
    sent(&mut port, say("ann", &news, "n1", "text"));
    sent(&mut port, say("ann", "general", "p1", "text"));
    done(&mut port, within(&news, pin("owner", "msg-1", true)), true);
    done(&mut port, pin("owner", "msg-1", true), true);
    let gone = json!({"op":"delete_channel","session":hash("owner"),"channel":news,"name":"news",
        "request_id":"c2"});
    assert_eq!(port.send(gone)["ok"], true);
    port.reject(within(&news, pins("owner")), "denied");
    port.reject(within(&news, pin("owner", "msg-1", false)), "denied");

    let target = super::backup::target(&fixture);
    let (first, _) = super::backup::saved(&fixture, &target);
    assert_eq!(super::backup::rows(&first, "message_pins").len(), 2);
    done(&mut port, pin("owner", "msg-1", false), true);
    let (second, _) = super::backup::saved(&fixture, &target);
    assert_eq!(super::backup::rows(&second, "message_pins").len(), 1);
    super::backup::judged(&[&second, &first], 0, "No problems found.");
}

/// Entries of the audit log go after 45 days. If the clocks of two workers
/// differed, a later one can go before an earlier one. What is left then says
/// nothing about a pin.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn entries_that_are_about_to_expire_prove_nothing() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes the audit log by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    for pinned in [true, false, true] {
        done(&mut port, pin("owner", "msg-1", pinned), true);
    }
    let log = db.collection::<Document>("audit_log");
    // Both times that it was pinned are gone, and it is pinned.
    log.delete_many(doc! {"action":74}).run().checked();
    let report = |code: i32, says: &str| {
        let output = command(&fixture).arg("--verify").output().unwrap();
        let said = String::from_utf8(output.stdout).unwrap();
        assert_eq!(output.status.code(), Some(code), "{said}");
        assert!(said.contains(says), "{says}: {said}");
    };
    report(1, "PROBLEM message_pins: pins that were taken away: 1");
    // The entry that is left is from the last day of its 45.
    let day = 86_400_000;
    let old = DateTime::now().timestamp_millis() - 44 * day - day / 2;
    let left = log.find_one_and_delete(doc! {"action":75}).run().checked();
    let mut left = left.unwrap();
    left.insert("createdAt", DateTime::from_millis(old));
    // Its ID holds the time too, since 2015.
    let entry = (old - 1_420_070_400_000) << 22;
    let id = left.get_document_mut("_id").unwrap();
    id.insert("entry", entry);
    log.insert_one(left).run().checked();
    done(&mut port, pin("owner", "msg-1", false), true);
    done(&mut port, pin("owner", "msg-1", true), true);
    report(0, "No problems found.");
}

/// If a clock was wrong by more than a day, the last entry of a message can
/// expire before an earlier one. The times of its changes then go back. If they
/// do not, a pin was lost, or a row of one came back.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_wrong_clock_is_told_from_a_loss() {
    const LOST: &str = "message_pins: pins that are missing";
    const BACK: &str = "message_pins: pins that were taken away";
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes the audit log by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    for name in ["p1", "p2"] {
        sent(&mut port, say("ann", "general", name, "text"));
    }
    for (message, pinned) in [
        ("msg-1", true),
        ("msg-1", false),
        ("msg-2", true),
        ("msg-2", false),
        ("msg-2", true),
    ] {
        done(&mut port, pin("owner", message, pinned), true);
    }
    // Only the first entry of msg-1 is left, and the second of msg-2.
    let log = db.collection::<Document>("audit_log");
    for (gone, count) in [
        (doc! {"action":75, "changes.old":"msg-1"}, 1),
        (doc! {"action":74, "changes.new":"msg-2"}, 2),
    ] {
        assert_eq!(log.delete_many(gone).run().checked().deleted_count, count);
    }
    let report = |code: i32, says: [String; 2]| {
        let output = command(&fixture).arg("--verify").output().unwrap();
        let said = String::from_utf8(output.stdout).unwrap();
        assert_eq!(output.status.code(), Some(code), "{said}");
        for line in says {
            assert!(said.lines().any(|found| found == line), "{line}: {said}");
        }
    };
    let problem = |what: &str| format!("PROBLEM {what}: 1");
    let note = |what: &str| format!("Note {what}, or a clock was wrong: 1");
    report(1, [problem(LOST), problem(BACK)]);

    let changes = db.collection::<Document>("message_changes");
    let shift = |numbers: &[i64], hours: i64| {
        for number in numbers {
            let row = doc! {"_id.channel":"general", "_id.change":number};
            let later = doc! {"$add":["$createdAt", hours * 3_600_000]};
            let set = vec![doc! {"$set":{"createdAt":later}}];
            let done = changes.update_one(row, set).run().checked();
            assert_eq!(done.modified_count, 1);
        }
    };
    // Less than a day cannot make a later entry expire first.
    shift(&[1, 4], 12);
    report(1, [problem(LOST), problem(BACK)]);
    shift(&[1, 4], -12);
    let target = super::backup::target(&fixture);
    // It was ahead for the entries that are left, or behind for the others.
    for (numbers, hours) in [(&[1, 4][..], 48), (&[2, 3, 5][..], -48)] {
        shift(numbers, hours);
        report(0, [note(LOST), note(BACK)]);
        let (backup, _) = super::backup::saved(&fixture, &target);
        let place = Fixture::empty(&[]);
        let output = super::restore::restore(&place, &backup).output().unwrap();
        let said = super::backup::said(&output);
        assert_eq!(output.status.code(), Some(0), "{said}");
        shift(numbers, -hours);
    }
    // A wrong clock at one message says nothing about another.
    shift(&[1], 48);
    report(1, [note(LOST), problem(BACK)]);
}

/// A row that no worker writes closes the list and the pages that ask for
/// pins, instead of showing something wrong.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn damaged_pins_are_not_shown() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it damages a row by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    done(&mut port, pin("owner", "msg-1", true), true);
    db.collection::<Document>("message_pins")
        .update_one(doc! {}, doc! {"$set":{"by":"somebody"}})
        .run()
        .checked();
    for request in [
        pins("bob"),
        pin("owner", "msg-1", false),
        with(page("bob", "general"), &["pins"]),
    ] {
        port.reject(request, "unavailable");
    }
    assert_eq!(port.send(page("bob", "general"))["ok"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn member_pins_over_http() {
    let fixture = Fixture::create();
    let member = |name: &str| format!("m_{}A", &hash(name)[..42]);
    let writer = member("pins-writer");
    let reader = member("pins-reader");
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (member("pins-owner").as_str(), "owner"),
        (&writer, "bob"),
        (&reader, "ann"),
    ] {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    let channels = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"other","name":"other","type":"text","position":1},
        {"id":"slow","name":"slow","type":"text","position":2}
    ]);
    assert_eq!(
        port.send(replace_channels("owner", 0, channels))["ok"],
        true
    );
    let db = fixture.database();
    for n in 1..=51 {
        if n % 10 == 1 {
            backdate(&db);
        }
        sent(
            &mut port,
            say(
                "ann",
                "general",
                &format!("pin-{n}"),
                "Pinned fixture message",
            ),
        );
    }
    pin_all(&mut port, &db, 1..=50);
    assert_eq!(
        port.send(moderators("owner", 1, &[&writer], PIN, json!([])))["ok"],
        true
    );

    let tokens = ["gateway-bob", "gateway-ann"].map(|name| format!("{}A", &hash(name)[..42]));
    let requests = json!({
        "resume": [proof(&writer, &tokens[0], None), proof(&reader, &tokens[1], None)],
        "tokens": tokens,
    });
    let file = fixture.dir.join("pins.json");
    fs::write(&file, serde_json::to_vec(&requests).unwrap()).unwrap();
    let mut mix = std::process::Command::new("mix");
    fixture.configure(&mut mix);
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args([
            "run",
            "--no-start",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port/pins.exs"),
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
    assert_eq!(logged(&db), (51, 1));
}
