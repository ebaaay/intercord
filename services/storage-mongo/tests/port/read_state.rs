//! What a member has read, on two devices and two workers. Only the member
//! sees it, and marking never touches what a post needs.
use super::{
    consent_race::{consent_during, server_admin},
    two_communities::WORKER_RIGHTS,
    *,
};
use mongodb::sync::Client;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

const OWNER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const READER: &str = "m_ccccccccccccccccccccccccccccccccccccccccccc";

fn mark(channel: &str, message: &str) -> Value {
    json!({"channel":channel,"message":message,"unread":false})
}

fn unread(channel: &str, message: &str) -> Value {
    json!({"channel":channel,"message":message,"unread":true})
}

fn marks(seed: &str, revision: i64, marks: &[Value]) -> Value {
    json!({"op":"mark_read","session":hash(seed),"revision":revision,"marks":marks})
}

fn auth(seed: &str) -> Value {
    json!({"op":"auth","session":hash(seed)})
}

fn state(port: &mut Port, seed: &str) -> Value {
    port.send(json!({"op":"read_state","session":hash(seed)}))
}

/// A channel to message map, as `state` and `marks` return it.
fn positions(reply: &Value) -> Value {
    assert_eq!(reply["ok"], true, "{reply}");
    let list = reply["positions"].as_array().unwrap().iter();
    list.map(|entry| {
        (
            entry["channel"].as_str().unwrap().to_owned(),
            entry["message"].clone(),
        )
    })
    .collect::<serde_json::Map<_, _>>()
    .into()
}

fn text(id: &str, position: usize) -> Value {
    json!({"id":id,"name":id,"type":"text","parentId":null,"position":position,
        "topic":null,"slowmode":0,"overwrites":[]})
}

fn hidden(id: &str, position: usize) -> Value {
    let mut channel = text(id, position);
    channel["overwrites"] = json!([{"type":"role","id":"everyone","allow":"0","deny":"1024"}]);
    channel
}

fn say(port: &mut Port, seed: &str, channel: &str, count: usize) {
    for _ in 0..count {
        let mut request = post(seed, "hello");
        request["channel"] = json!(channel);
        request["nonce"] = json!(test_nonce());
        assert_eq!(port.send(request)["ok"], true);
    }
}

fn stored(db: &Database, member: &str) -> Option<Document> {
    db.collection::<Document>("read_states")
        .find_one(doc! {"_id":member_key(member)})
        .run()
        .checked()
}

/// An owner and a reader on two devices, one on each worker.
fn community(fixture: &Fixture) -> (Port, Port) {
    let mut left = Port::start(fixture);
    let mut right = Port::start(fixture);
    for (member, seed) in [(OWNER, "owner"), (READER, "phone")] {
        assert_eq!(left.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(right.send(proof(READER, "laptop", None))["active"], true);
    (left, right)
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_second_device_and_a_restart_show_the_same() {
    let mut fixture = Fixture::create();
    let (mut left, mut right) = community(&fixture);
    let catalog = json!([text("general", 0), text("news", 1), text("quiet", 2)]);
    let reply = left.send(replace_channels("owner", 0, catalog));
    assert_eq!(reply["ok"], true);
    say(&mut left, "owner", "general", 5);
    say(&mut left, "owner", "news", 3);
    assert_eq!(
        state(&mut left, "phone"),
        json!({"ok":true,"revision":0,"positions":[]})
    );

    let phone = left.send(auth("phone"))["sign_in"].clone();
    let reply = left.send(marks(
        "phone",
        0,
        &[mark("general", "msg-4"), mark("news", "msg-3")],
    ));
    assert_eq!(
        reply,
        json!({"ok":true,"member":READER,"sign_in":phone,"changed":true,"revision":1,"positions":[
            {"channel":"general","message":"msg-4"},{"channel":"news","message":"msg-3"}]})
    );
    let both = json!({"general":"msg-4","news":"msg-3"});
    assert_eq!(positions(&state(&mut right, "laptop")), both);

    // The other device is behind. Its mark changes nothing and writes nothing.
    let before = stored(&fixture.database(), READER);
    let reply = right.send(marks("laptop", 0, &[mark("general", "msg-2")]));
    assert_eq!(
        (&reply["changed"], &reply["revision"]),
        (&json!(false), &json!(1))
    );
    assert_eq!(positions(&reply), both);
    assert_eq!(stored(&fixture.database(), READER), before);

    // Unread is the one way back. A mark that the other device made before it
    // knew does not undo it, and one it makes afterwards does.
    let reply = left.send(marks(
        "phone",
        1,
        &[unread("general", "msg-3"), unread("news", "msg-1")],
    ));
    assert_eq!(reply["revision"], 2);
    let back = json!({"general":"msg-2","news":null});
    assert_eq!(positions(&reply), back);
    let reply = right.send(marks("laptop", 1, &[mark("general", "msg-5")]));
    assert_eq!(
        (&reply["changed"], positions(&reply)),
        (&json!(false), back)
    );
    let reply = right.send(marks("laptop", 2, &[mark("general", "msg-5")]));
    let latest = json!({"general":"msg-5","news":null});
    assert_eq!(
        (&reply["changed"], positions(&reply)),
        (&json!(true), latest.clone())
    );

    // The answer to "mark unread" got lost, and the member read on elsewhere
    // before the phone sent it again.
    let late = marks("phone", 3, &[unread("general", "msg-4")]);
    assert_eq!(left.send(late.clone())["revision"], 4);
    let on = marks("laptop", 4, &[mark("general", "msg-5")]);
    assert_eq!(right.send(on)["revision"], 5);
    let reply = left.send(late);
    assert_eq!(
        (&reply["changed"], positions(&reply)),
        (&json!(false), latest.clone())
    );

    // A crash of the database and new workers keep it, for this member only.
    drop((left, right));
    fixture.stop();
    fixture.start();
    fixture.database();
    let mut port = Port::start(&fixture);
    for (member, seed) in [(READER, "tablet"), (OWNER, "owner-2")] {
        assert_eq!(port.send(proof(member, seed, None))["active"], true);
    }
    let reply = state(&mut port, "tablet");
    assert_eq!((&reply["revision"], positions(&reply)), (&json!(5), latest));
    assert_eq!(positions(&state(&mut port, "owner-2")), json!({}));
}

/// An upgraded community has no such collection, and the worker's account may
/// have only the rights that the README lists.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_first_marks_create_the_collection() {
    const ROUNDS: usize = 30;
    let fixture = Fixture::create();
    fixture.skip_final_check("it keeps older copies of the collection");
    let db = fixture.database();
    let exists = || {
        let names = db.list_collection_names().run().checked();
        names.iter().any(|name| name == "read_states")
    };
    fixture.rename("read_states", "before");
    fixture.grant(Some(WORKER_RIGHTS));
    check(&fixture, true);
    let (mut left, mut right) = community(&fixture);
    say(&mut left, "owner", "general", 1);
    assert_eq!(right.send(proof(OWNER, "owner-2", None))["active"], true);
    assert_eq!(
        state(&mut left, "phone"),
        json!({"ok":true,"revision":0,"positions":[]})
    );
    assert!(!exists(), "reading creates nothing");

    // Two workers write the first rows at once: two members, and then two
    // devices of one member, whose marks may be one change.
    let one = [mark("general", "msg-1")];
    let read = json!({"general":"msg-1"});
    for round in 0..ROUNDS {
        let other = ["owner", "phone"][round % 2];
        let (first, second) = std::thread::scope(|scope| {
            let first = scope.spawn(|| left.send(marks(other, 0, &one)));
            let second = right.send(marks("laptop", 0, &one));
            (first.join().unwrap(), second)
        });
        assert_eq!(positions(&first), read, "{round}");
        assert_eq!(positions(&second), read, "{round}");
        let changes = [&first, &second].map(|reply| usize::from(reply["changed"] == true));
        assert_eq!(changes[0] + changes[1], 2, "{round}");
        assert_eq!(positions(&state(&mut left, "phone")), read);
        // Renaming needs more rights than the worker has.
        fixture.grant(None);
        fixture.rename("read_states", &format!("round-{round}"));
        fixture.grant(Some(WORKER_RIGHTS));
    }

    // Leaving works without it as well.
    assert!(!exists());
    let leave = json!({"op":"leave","session":hash("phone")});
    assert_eq!(left.send(leave), json!({"ok":true}));
    assert_eq!(stored(&db, READER).unwrap().get_i64("generation"), Ok(2));
    check(&fixture, true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn marks_name_only_stored_messages_in_visible_channels() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, _) = community(&fixture);
    let catalog = |secret: Value| {
        let mut channels =
            forum_channels("Read first.", forum_tags(&[("bug", "Bug", false, false)]));
        channels.as_array_mut().unwrap().push(secret);
        channels
    };
    for (revision, secret) in [(0, text("secret", 2)), (1, hidden("secret", 2))] {
        let reply = port.send(replace_channels("owner", revision, catalog(secret)));
        assert_eq!(reply["ok"], true);
        say(&mut port, "owner", "secret", 1);
        if revision == 0 {
            say(&mut port, "owner", "general", 2);
            let both = [mark("general", "msg-1"), mark("secret", "msg-1")];
            assert_eq!(port.send(marks("phone", 0, &both))["revision"], 1);
        }
    }

    // A hidden, a deleted and an unknown channel look the same, and so do a
    // forum and a message that does not exist.
    let general = json!({"general":"msg-1"});
    let phone = port.send(auth("phone"))["sign_in"].clone();
    assert_eq!(positions(&state(&mut port, "phone")), general);
    for request in [
        mark("secret", "msg-2"),
        unread("secret", "msg-1"),
        mark("nowhere", "msg-1"),
        mark("help", "msg-1"),
        mark("general", "msg-3"),
        mark("general", "msg-9223372036854775807"),
        unread("general", "msg-3"),
    ] {
        assert_eq!(
            port.send(marks("phone", 1, &[request])),
            json!({"ok":true,"member":READER,"sign_in":phone,"changed":false,"revision":1,
                "positions":[{"channel":"general","message":"msg-1"}]})
        );
    }
    // One bad mark does not stop the others.
    let mixed = [mark("secret", "msg-2"), mark("general", "msg-2")];
    let reply = port.send(marks("phone", 1, &mixed));
    assert_eq!(positions(&reply), json!({"general":"msg-2"}));

    // The position was kept while the channel was hidden, and goes with the
    // next mark once the channel is deleted.
    let row = stored(&db, READER).unwrap();
    assert!(row.get_document("channels").unwrap().contains_key("secret"));
    let shown = catalog(text("secret", 2));
    assert_eq!(port.send(replace_channels("owner", 2, shown))["ok"], true);
    assert_eq!(
        positions(&state(&mut port, "phone")),
        json!({"general":"msg-2","secret":"msg-1"})
    );
    let without = forum_channels("Read first.", forum_tags(&[("bug", "Bug", false, false)]));
    assert_eq!(port.send(replace_channels("owner", 3, without))["ok"], true);
    let last = [unread("general", "msg-2")];
    let reply = port.send(marks("phone", 2, &last));
    assert_eq!(positions(&reply), general);
    let row = stored(&db, READER).unwrap();
    let kept: Vec<_> = row.get_document("channels").unwrap().keys().collect();
    assert_eq!(kept, ["general"]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn announcement_marks_require_history_access() {
    let fixture = Fixture::create();
    let (mut port, _) = community(&fixture);
    let mut news = text("news", 1);
    news["type"] = json!("announcement");
    let catalog = |news: &Value| json!([text("general", 0), news]);
    assert_eq!(
        port.send(replace_channels("owner", 0, catalog(&news)))["ok"],
        true
    );
    say(&mut port, "owner", "news", 2);

    let reply = port.send(marks("phone", 0, &[mark("news", "msg-1")]));
    assert_eq!(positions(&reply), json!({"news":"msg-1"}));

    news["overwrites"] = json!([{"type":"role","id":"everyone","allow":"0","deny":"65536"}]);
    assert_eq!(
        port.send(replace_channels("owner", 1, catalog(&news)))["ok"],
        true
    );
    let reply = port.send(marks("phone", 1, &[mark("news", "msg-2")]));
    assert_eq!(reply["changed"], false, "{reply}");
    assert_eq!(positions(&reply), json!({}));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_late_read_does_not_undo_mark_unread_then_read() {
    let fixture = Fixture::create();
    let (mut left, mut right) = community(&fixture);
    say(&mut left, "owner", "general", 9);
    assert_eq!(
        left.send(marks("phone", 0, &[mark("general", "msg-5")]))["revision"],
        1
    );

    let late = marks("phone", 1, &[mark("general", "msg-9")]);
    assert_eq!(
        right.send(marks("laptop", 1, &[unread("general", "msg-3")]))["revision"],
        2
    );
    assert_eq!(
        positions(&right.send(marks("laptop", 2, &[mark("general", "msg-4")]))),
        json!({"general":"msg-4"})
    );
    let reply = left.send(late);
    assert_eq!(reply["changed"], false, "{reply}");
    assert_eq!(positions(&reply), json!({"general":"msg-4"}));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_deleted_message_still_advances_read_state() {
    let fixture = Fixture::create();
    let (mut owner, mut reader) = community(&fixture);
    say(&mut owner, "owner", "general", 2);
    let deleted = owner.send(super::message_actions::delete(
        "owner",
        "general",
        "msg-2",
        "read-state",
    ));
    assert_eq!(deleted["ok"], true, "{deleted}");

    let reply = reader.send(marks("laptop", 0, &[mark("general", "msg-2")]));
    assert_eq!(positions(&reply), json!({"general":"msg-2"}));
    assert_eq!(reply["positions"][0].as_object().unwrap().len(), 2);

    let reply = reader.send(marks("laptop", 1, &[mark("general", "msg-3")]));
    assert_eq!(reply["changed"], false);
    assert_eq!(positions(&reply), json!({"general":"msg-2"}));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_retry_after_a_lost_mark_reply_is_announced() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let (mut left, mut right) = community(&fixture);
    say(&mut left, "owner", "general", 2);
    let request = marks("phone", 0, &[mark("general", "msg-1")]);
    undecided(&fixture, &mut left, request.clone());
    let start = Instant::now();
    loop {
        if state(&mut right, "laptop")["revision"] == 1 {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "commit never appeared"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let reply = left.send(request);
    assert_eq!(reply["changed"], true, "{reply}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_in_command_retry_announces_a_mark_that_another_device_advanced() {
    let fixture = Fixture::create();
    let (mut left, right) = community(&fixture);
    let db = fixture.database();
    let right = Mutex::new(right);
    say(&mut left, "owner", "general", 2);

    let reply = super::deadlines::lose_answer(
        &fixture,
        &mut left,
        40_000,
        doc! {"failCommands": ["commitTransaction"], "errorCode": 251,
        "errorLabels": ["TransientTransactionError"]},
        doc! {"times": 1},
        marks("phone", 0, &[mark("general", "msg-1")]),
        || {
            if stored(&db, READER).is_none() {
                return false;
            }
            let newer = right
                .lock()
                .unwrap()
                .send(marks("laptop", 1, &[mark("general", "msg-2")]));
            assert_eq!(newer["revision"], 2, "{newer}");
            true
        },
    );
    assert_eq!(reply["changed"], true, "{reply}");
    assert_eq!(reply["revision"], 2);
    assert_eq!(positions(&reply), json!({"general":"msg-2"}));
    assert_eq!(stored(&db, READER).unwrap().get_i64("writes"), Ok(2));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_unclear_mark_does_not_change_another_members_repeat() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let (mut left, mut right) = community(&fixture);
    say(&mut left, "owner", "general", 2);
    assert_eq!(
        left.send(marks("owner", 0, &[mark("general", "msg-1")]))["changed"],
        true
    );

    let request = marks("phone", 0, &[mark("general", "msg-1")]);
    undecided(&fixture, &mut left, request);
    let start = Instant::now();
    loop {
        if state(&mut right, "laptop")["revision"] == 1 {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "commit never appeared"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let reply = left.send(marks("owner", 1, &[mark("general", "msg-1")]));
    assert_eq!(reply["changed"], false, "{reply}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_departed_member_leaves_no_positions() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let db = fixture.database();
    let admin = server_admin(&fixture);
    let (mut left, mut right) = community(&fixture);
    say(&mut left, "owner", "general", 2);
    let one = [mark("general", "msg-1")];
    assert_eq!(left.send(marks("phone", 0, &one))["revision"], 1);
    let audits = |db: &Database| {
        db.collection::<Document>("audit")
            .count_documents(doc! {})
            .run()
            .checked()
    };
    // Nobody else can find out what a member has read, also not from the audit
    // rows: the two joins are the only ones.
    assert_eq!(audits(&db), 2);

    let empty = |generation: i64| {
        let row = stored(&db, READER).unwrap();
        assert_eq!(row.get_i64("generation"), Ok(generation));
        assert_eq!(row.get_document("channels"), Ok(&doc! {}));
    };
    assert_eq!(
        left.send(json!({"op":"leave","session":hash("phone")})),
        json!({"ok":true})
    );
    empty(2);
    assert_eq!(left.send(proof(READER, "again", Some(2)))["revision"], 3);
    assert_eq!(positions(&state(&mut left, "again")), json!({}));

    // The kick has written everything and waits to commit. A mark by the
    // member must not slip in: it meets the kick and then finds no session.
    // This member has marked nothing since they came back.
    assert_eq!(right.send(proof(READER, "racing", None))["active"], true);
    let (kicked, marked, met) = consent_during(
        &admin,
        (&mut left, kick("owner", READER, 3, "kick")),
        (&mut right, marks("racing", 0, &one)),
    );
    assert_eq!(kicked["ok"], true, "{kicked}");
    assert_eq!(
        (marked, met),
        (
            json!({"ok":false,"error":"unauthorized","because":"kicked"}),
            true,
        )
    );
    empty(4);

    // The other way round, the mark is saved first and the kick removes it.
    assert_eq!(left.send(proof(READER, "third", Some(4)))["revision"], 5);
    assert_eq!(right.send(proof(READER, "fourth", None))["active"], true);
    let (marked, kicked, _) = consent_during(
        &admin,
        (&mut right, marks("fourth", 0, &one)),
        (&mut left, kick("owner", READER, 5, "kick-two")),
    );
    assert_eq!((&marked["ok"], &kicked["ok"]), (&json!(true), &json!(true)));
    empty(6);

    // A worker from before this version leaves the row alone. A later
    // membership must not find the old positions.
    let old = doc! {"$set":{"generation":5_i64,"revision":1_i64,
    "channels":{"general":{"read":2_i64,"at":1_i64,"unread":false}}}};
    db.collection::<Document>("read_states")
        .update_one(doc! {"_id":member_key(READER)}, old)
        .run()
        .checked();
    assert_eq!(left.send(proof(READER, "fifth", Some(6)))["revision"], 7);
    assert_eq!(positions(&state(&mut left, "fifth")), json!({}));
    let reply = left.send(marks("fifth", 0, &one));
    assert_eq!(positions(&reply), json!({"general":"msg-1"}));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn marks_do_not_wait_for_posts_and_have_their_own_limit() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut left, mut right) = community(&fixture);
    say(&mut left, "owner", "general", 2);
    let fence = || {
        db.collection::<Document>("chat_counters")
            .find_one(doc! {"_id":key()})
            .run()
            .checked()
            .unwrap()
    };
    let before = fence();

    // Someone holds the row that every post writes. A post cannot finish, and
    // marks from both devices do.
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let client = Client::with_uri_str(uri).checked();
    let mut session = client.start_session().run().checked();
    session.start_transaction().run().checked();
    client
        .database("intercord")
        .collection::<Document>("chat_counters")
        .update_one(doc! {"_id":key()}, doc! {"$inc":{"next":1_i64}})
        .session(&mut session)
        .run()
        .checked();
    std::thread::scope(|scope| {
        let waiting = scope.spawn(|| {
            let mut request = post("owner", "held up");
            request["nonce"] = json!("held");
            left.send(request)
        });
        let started = Instant::now();
        for (revision, message) in [(0, "msg-1"), (1, "msg-2")] {
            let reply = right.send(marks("laptop", revision, &[mark("general", message)]));
            assert_eq!(reply["changed"], true, "{reply}");
        }
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!waiting.is_finished(), "the post did not need the fence");
        session.abort_transaction().run().checked();
        assert_eq!(waiting.join().unwrap()["ok"], true);
    });
    let after = fence();
    assert_eq!(
        after.get_i64("next"),
        Ok(before.get_i64("next").unwrap() + 1)
    );
    assert_eq!(after.len(), before.len(), "marks left the fence alone");

    // Two devices on two workers share twenty changes in ten seconds. A
    // repeated mark is not a change.
    assert_eq!(left.send(proof(READER, "phone-2", None))["active"], true);
    db.collection::<Document>("read_states")
        .update_one(
            doc! {"_id":member_key(READER)},
            doc! {"$set":{"windowAt":DateTime::now(),"writes":0_i64}},
        )
        .run()
        .checked();
    let flip = |n: i64| {
        if n % 2 == 0 {
            unread("general", "msg-1")
        } else {
            mark("general", "msg-1")
        }
    };
    for n in 0..20 {
        let (port, seed) = if n % 3 == 0 {
            (&mut left, "phone-2")
        } else {
            (&mut right, "laptop")
        };
        let reply = port.send(marks(seed, n + 2, &[flip(n)]));
        assert_eq!(reply["changed"], true, "{n}: {reply}");
        let same = port.send(marks(seed, n + 3, &[flip(n)]));
        if n < 19 {
            assert_eq!(same["changed"], false, "{n}: {same}");
        }
    }
    left.reject(marks("phone-2", 22, &[flip(20)]), "rate_limited");
    right.reject(marks("laptop", 22, &[flip(20)]), "rate_limited");
    // Reading and posting go on, and other members are not affected.
    assert_eq!(state(&mut right, "laptop")["revision"], 22);
    say(&mut left, "phone-2", "general", 1);
    let reply = left.send(marks("owner", 0, &[mark("general", "msg-2")]));
    assert_eq!(reply["changed"], true);
}
