//! Threads that close by themselves, with real MongoDB transactions. The clock
//! cannot be moved here, so these tests make a thread older instead.
use super::message_actions::{ANN, BOB, OWNER};
use super::text_threads::{measured, ok, resume_owner, setup, start};
use super::*;
use std::time::Instant;

/// Four years, after which every date comes again.
const PAST_MS: i64 = 1_461 * 24 * 60 * 60 * 1_000;
const MANAGE: u64 = 1 << 34;

fn lasting(mut request: Value, minutes: i64) -> Value {
    request["auto_archive"] = json!(minutes);
    request
}

fn update(seed: &str, thread: &str, field: &str, value: impl Into<Value>) -> Value {
    let mut request = forum_update(seed, thread, &test_nonce(), None, None, None);
    request[field] = value.into();
    request
}

fn private(seed: &str) -> Value {
    let nonce = test_nonce();
    forum_post_visibility(seed, "general", &nonce, "Secret", &[], "Starter", "private")
}

#[track_caller]
fn opened(port: &mut Port, request: Value) -> String {
    let post = ok(port, request);
    post["thread"]["id"].as_str().unwrap().to_owned()
}

fn row(db: &Database, thread: &str) -> Document {
    let threads = db.collection::<Document>("forum_threads");
    let row = threads.find_one(doc! {"_id.thread":thread}).run().checked();
    row.unwrap()
}

/// When the thread closes, in milliseconds after its last message.
fn after_activity(db: &Database, thread: &str) -> i64 {
    let row = row(db, thread);
    let [end, last] = ["archivesAt", "activityAt"].map(|name| *row.get_datetime(name).unwrap());
    end.timestamp_millis() - last.timestamp_millis()
}

/// Move everything about a thread into the past, so that it is as sound as before.
pub(super) fn age(db: &Database, thread: &str) {
    let past = |names: &[&str]| -> Vec<Document> {
        let set = names.iter().map(|name| {
            let moved = doc! {"$subtract":[format!("${name}"), PAST_MS]};
            let there = doc! {"$eq":[{"$type":format!("${name}")}, "date"]};
            (
                (*name).to_owned(),
                mongodb::bson::Bson::from(doc! {"$cond":[there, moved, "$$REMOVE"]}),
            )
        });
        vec![doc! {"$set":set.collect::<Document>()}]
    };
    let of_thread = doc! {"_id.thread":thread, "_id.event":{"$regex":"^forum_"}};
    for (name, filter, fields) in [
        (
            "forum_threads",
            doc! {"_id.thread":thread},
            &["createdAt", "activityAt", "archivesAt"][..],
        ),
        ("forum_messages", doc! {"_id.thread":thread}, &["createdAt"]),
        ("audit", of_thread.clone(), &["archivesAt"]),
        ("outbox", of_thread, &["archivesAt"]),
    ] {
        let rows = db.collection::<Document>(name);
        rows.update_many(filter, past(fields)).run().checked();
    }
    let receipts = db.collection::<Document>("forum_nonces");
    let all: Vec<_> = receipts.find(doc! {}).run().checked().collect();
    for mut row in all.into_iter().map(Checked::checked) {
        let mut answer = row.get_str("response").unwrap().to_owned();
        if !answer.contains(&format!("\"{thread}\"")) {
            continue;
        }
        for year in 2000..2040 {
            for name in ["createdAt", "activityAt"] {
                let date = |year| format!("\"{name}\":\"{year}-");
                answer = answer.replace(&date(year), &date(year - 4));
            }
        }
        row.insert("response", answer);
        let id = doc! {"_id":row.get_document("_id").unwrap()};
        receipts.replace_one(id, row).run().checked();
    }
}

#[track_caller]
fn sound(fixture: &Fixture) {
    let output = command(fixture).arg("--verify").output().unwrap();
    let said = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{said}");
}

/// The open and the closed threads that somebody finds in the channel.
fn listed(port: &mut Port, seed: &str, visibility: &str) -> [Vec<String>; 2] {
    [false, true].map(|archived| {
        let mut request = forum_list(seed, "general");
        request["archived"] = json!(archived);
        request["visibility"] = json!(visibility);
        let page = ok(port, request);
        let threads = page["threads"].as_array().unwrap();
        assert!(threads.iter().all(|t| t["thread"]["archived"] == archived));
        thread_ids(&page)
    })
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_quiet_thread_closes_and_activity_opens_it() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let db = fixture.database();
    for (visibility, first) in [
        ("public", start("ann", "general", &test_nonce(), None)),
        ("private", private("ann")),
    ] {
        let post = ok(&mut port, first.clone());
        assert_eq!(post["thread"]["autoArchive"], 1_440);
        let id = post["thread"]["id"].as_str().unwrap();
        assert_eq!(after_activity(&db, id), 1_440 * 60_000);
        let found = |closed: bool| {
            let (some, none) = (vec![id.to_owned()], vec![]);
            if closed {
                [none, some]
            } else {
                [some, none]
            }
        };
        assert_eq!(listed(&mut port, "ann", visibility), found(false));

        // Reading does not write, and nothing else has to.
        age(&db, id);
        let quiet = row(&db, id);
        assert_eq!(quiet.get_bool("archived"), Ok(false));
        for seed in ["ann", "owner"] {
            assert_eq!(listed(&mut port, seed, visibility), found(true));
            for request in [forum_thread(seed, id), forum_thread_page(seed, id, None)] {
                assert_eq!(ok(&mut port, request)["thread"]["archived"], true);
            }
        }
        // The first answer stays what it was, whenever it is asked for.
        let again = ok(&mut port, first);
        assert_eq!(
            (&again["replay"], &again["thread"]["archived"]),
            (&json!(true), &json!(false))
        );
        port.reject(forum_reply("ann", id, &test_nonce(), " "), "invalid");
        assert_eq!(row(&db, id), quiet);
        sound(&fixture);

        // A reply opens it for another day.
        let reply = forum_reply("ann", id, &test_nonce(), "Back");
        assert_eq!(ok(&mut port, reply.clone())["thread"]["archived"], false);
        assert_eq!(after_activity(&db, id), 1_440 * 60_000);
        assert_eq!(listed(&mut port, "ann", visibility), found(false));

        // What is not activity leaves the time as it was: an unchanged state, the
        // same duration, a lock, and the same reply again.
        let before = *row(&db, id).get_datetime("archivesAt").unwrap();
        for (field, value) in [
            ("archived", json!(false)),
            ("auto_archive", json!(1_440)),
            ("locked", json!(true)),
            ("locked", json!(false)),
        ] {
            ok(&mut port, update("owner", id, field, value));
        }
        assert_eq!(ok(&mut port, reply)["replay"], true);
        assert_eq!(row(&db, id).get_datetime("archivesAt"), Ok(&before));
        // Another duration counts from now, not from the last message.
        let shorter = update("ann", id, "auto_archive", 60);
        let changed = ok(&mut port, shorter.clone());
        assert_eq!(changed["thread"]["autoArchive"], 60);
        let left = after_activity(&db, id);
        assert!((60 * 60_000 + 1..1_440 * 60_000).contains(&left), "{left}");
        sound(&fixture);

        // One that closed by itself and is locked then stays closed.
        age(&db, id);
        let locked = ok(&mut port, update("owner", id, "locked", true));
        assert_eq!(locked["thread"]["archived"], true);
        port.reject(forum_reply("ann", id, &test_nonce(), "Locked"), "denied");
        port.reject(update("ann", id, "archived", false), "denied");
        port.reject(update("ann", id, "auto_archive", 1_440), "denied");
        assert_eq!(ok(&mut port, shorter)["replay"], true);
        let longer = ok(&mut port, update("owner", id, "auto_archive", 10_080));
        assert_eq!(longer["thread"]["archived"], true);
        assert_eq!(listed(&mut port, "ann", visibility), found(true));
        // Opening it starts the time again.
        ok(&mut port, update("owner", id, "locked", false));
        age(&db, id);
        let open = ok(&mut port, update("ann", id, "archived", false));
        assert_eq!(open["thread"]["archived"], false);
        assert_eq!(listed(&mut port, "ann", visibility), found(false));
        let before = *row(&db, id).get_datetime("archivesAt").unwrap();
        ok(&mut port, update("ann", id, "archived", true));
        assert_eq!(row(&db, id).get_datetime("archivesAt"), Ok(&before));
        assert_eq!(listed(&mut port, "ann", visibility), found(true));
        sound(&fixture);
    }

    // The log tells what people did, not what time did.
    let log = json!({"op":"audit_log","session":hash("owner"),"limit":50,"action":111});
    let log = ok(&mut port, log);
    let entries = log["entries"].as_array().unwrap().iter().rev();
    let changes: Vec<_> = entries.map(|entry| entry["changes"].clone()).collect();
    let lock = |to: bool| json!([{"key":"locked","old":!to,"new":to}]);
    let minutes = |old, new| json!([{"key":"auto_archive_duration","old":old,"new":new}]);
    let archived = |to: bool| json!([{"key":"archived","old":!to,"new":to}]);
    let moderated = [
        lock(true),
        lock(false),
        lock(true),
        minutes(60, 10_080),
        lock(false),
    ];
    let mut public = moderated.to_vec();
    public.insert(2, minutes(1_440, 60));
    public.extend([archived(false), archived(true)]);
    assert_eq!(changes, [public, moderated.to_vec()].concat());
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn who_chooses_the_duration() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let mut channels = forum_channels("Help", forum_tags(&[("bug", "Bug", false, false)]));
    channels[0]["overwrites"] = json!([{"type":"member","id":BOB,"generation":1,
        "allow":MANAGE.to_string(),"deny":"0"}]);
    ok(&mut port, replace_channels("owner", 0, channels));
    let first = || start("ann", "general", &test_nonce(), None);
    for minutes in [0, -60, 61, 1_441, 20_160] {
        port.reject(lasting(first(), minutes), "invalid");
    }
    let id = opened(&mut port, lasting(first(), 4_320));
    assert_eq!(after_activity(&fixture.database(), &id), 4_320 * 60_000);
    port.reject(update("ann", &id, "auto_archive", 61), "invalid");
    let mut shorter = update("ann", &id, "auto_archive", 60);
    ok(&mut port, shorter.clone());
    shorter["auto_archive"] = json!(1_440);
    port.reject(shorter, "conflict");
    ok(&mut port, update("bob", &id, "auto_archive", 10_080));
    // The request with a duration is another one than that without.
    let same = first();
    ok(&mut port, same.clone());
    port.reject(lasting(same, 1_440), "conflict");

    let bobs = opened(&mut port, start("bob", "general", &test_nonce(), None));
    port.reject(update("ann", &bobs, "auto_archive", 60), "denied");
    let secret = opened(&mut port, lasting(private("bob"), 60));
    port.reject(update("ann", &secret, "auto_archive", 60), "not_found");

    // Forums keep their own rules, and their answers have no such field.
    let post = || forum_post("owner", "help", &test_nonce(), "Post", &[], "Starter");
    port.reject(lasting(post(), 60), "invalid");
    let post = ok(&mut port, post());
    assert!(post["thread"].get("autoArchive").is_none());
    let post = post["thread"]["id"].as_str().unwrap();
    port.reject(update("owner", post, "auto_archive", 60), "invalid");
    age(&fixture.database(), post);
    let found = ok(&mut port, forum_list("owner", "help"));
    assert_eq!(thread_ids(&found), [post]);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn closed_threads_leave_their_place_to_others() {
    let fixture = Fixture::create();
    fixture.skip_final_check("the many threads have no receipts");
    let mut port = setup(&fixture);
    let db = fixture.database();
    let threads = db.collection::<Document>("forum_threads");
    for (first, limit) in [
        (start("ann", "general", &test_nonce(), None), 1000),
        (private("ann"), 100),
    ] {
        let id = opened(&mut port, first.clone());
        let next = || {
            let mut next = first.clone();
            next["nonce"] = json!(test_nonce());
            next
        };
        age(&db, &id);
        let sample = row(&db, &id);
        let members = db.collection::<Document>("thread_members");
        let member = members.find_one(doc! {"_id.thread":&id}).run().checked();
        let name = |n: i64| format!("thread-{}", limit * 10 + n);
        let copies = (1..limit).map(|n| {
            let mut row = sample.clone();
            let key = row.get_document_mut("_id").unwrap();
            key.insert("thread", name(n));
            row
        });
        threads.insert_many(copies).run().checked();
        if let Some(member) = member {
            let copies = (1..limit).map(|n| {
                let mut row = member.clone();
                let key = row.get_document_mut("_id").unwrap();
                key.insert("thread", name(n));
                row
            });
            members.insert_many(copies).run().checked();
        }
        // All of them have closed, so there is room, also without the index.
        ok(&mut port, next());
        let later = DateTime::from_millis(DateTime::now().timestamp_millis() + 3_600_000);
        let some = doc! {"_id.thread":{"$in":(1..limit).map(name).collect::<Vec<_>>()}};
        threads
            .update_many(some, doc! {"$set":{"archivesAt":later}})
            .run()
            .checked();
        port.reject(next(), "too_many");
        // One that closed by itself needs a place to open again.
        let reply = forum_reply("ann", &id, &test_nonce(), "Back");
        port.reject(reply.clone(), "too_many");
        port.reject(update("ann", &id, "archived", false), "too_many");
        age(&db, &name(1));
        ok(&mut port, reply);
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn nothing_changes_before_the_operator_upgrades() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let db = fixture.database();
    let offered = |port: &mut Port| {
        let ping = ok(port, json!({"op":"ping"}));
        ping["textThreads"].get("autoArchive").cloned()
    };
    assert_eq!(offered(&mut port), Some(json!(1)));
    let steps = db.collection::<Document>("upgrades");
    let step = doc! {"_id.upgrade":"thread-auto-archive"};
    let done = steps.find_one_and_delete(step).run().checked();
    assert_eq!(done.unwrap().get_i32("oldestWorker"), Ok(1));
    let threads = db.collection::<Document>("forum_threads");
    threads.drop_indexes().run().checked();

    assert_eq!(offered(&mut port), None);
    let first = start("ann", "general", &test_nonce(), None);
    let post = ok(&mut port, first.clone());
    assert!(post["thread"].get("autoArchive").is_none());
    let id = post["thread"]["id"].as_str().unwrap();
    assert_eq!(row(&db, id).len(), 16);
    let asked = lasting(start("ann", "general", &test_nonce(), None), 60);
    port.reject(asked, "invalid");
    port.reject(update("ann", id, "auto_archive", 60), "invalid");

    // The worker from before this change, if there is one here.
    let old = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_ARCHIVE").map(|binary| {
        let mut cmd = std::process::Command::new(&binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        resume_owner(&mut old);
        ok(&mut old, forum_thread("owner", id));
        (binary, old)
    });
    super::upgrade::upgrade(&fixture);
    let mut closed = Vec::new();
    assert_eq!(threads.list_indexes().run().checked().count(), 4);
    let new = opened(&mut port, start("ann", "general", &test_nonce(), None));
    if let Some((binary, mut old)) = old {
        // It refuses what it cannot read, and everything else goes on.
        for request in [
            forum_thread("owner", &new),
            forum_reply("owner", &new, &test_nonce(), "Text"),
            forum_list("owner", "general"),
        ] {
            old.reject(request, "unavailable");
        }
        ok(&mut old, json!({"op":"ping"}));
        ok(&mut old, forum_thread("owner", id));
        let message = super::message_actions::say("owner", "general", &test_nonce(), "Text");
        ok(&mut old, message);
        ok(&mut old, start("owner", "general", &test_nonce(), None));
        for (flag, works) in [("--check", true), ("--upgrade", true), ("--verify", false)] {
            let mut cmd = std::process::Command::new(&binary);
            fixture.configure(&mut cmd);
            let output = cmd.arg(flag).output().unwrap();
            assert_eq!(output.status.success(), works, "{flag}");
        }
        drop(old);
        sound(&fixture);
        let made = ok(&mut port, forum_list("owner", "general"));
        let made = &thread_ids(&made)[0];
        ok(&mut port, update("owner", made, "archived", true));
        closed.push(made.clone());
    }

    // A thread from before stays open, however old, until somebody chooses.
    age(&db, id);
    ok(
        &mut port,
        forum_reply("ann", id, &test_nonce(), "Still here"),
    );
    age(&db, id);
    assert!(!row(&db, id).contains_key("archivesAt"));
    let both = [vec![new.clone(), id.to_owned()], closed.clone()];
    let mut found = listed(&mut port, "ann", "public");
    found[0].sort();
    let mut both = both;
    both[0].sort();
    assert_eq!(found, both);
    assert_eq!(ok(&mut port, first)["replay"], true);
    let chosen = ok(&mut port, update("ann", id, "auto_archive", 60));
    assert_eq!(chosen["thread"]["archived"], false);
    age(&db, id);
    closed.push(id.to_owned());
    let mut found = listed(&mut port, "ann", "public");
    found[1].sort();
    closed.sort();
    assert_eq!(found, [vec![new], closed]);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn backup_and_verify_agree_with_the_time() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let db = fixture.database();
    // The last event is the start, a reply, an update, and a reply after one.
    let threads: Vec<_> = (0..4)
        .map(|_| {
            let first = lasting(start("ann", "general", &test_nonce(), None), 60);
            opened(&mut port, first)
        })
        .collect();
    for id in [&threads[2], &threads[3]] {
        ok(&mut port, update("ann", id, "auto_archive", 4_320));
    }
    for id in [&threads[1], &threads[3]] {
        ok(&mut port, forum_reply("ann", id, &test_nonce(), "Text"));
    }
    drop(port);
    age(&db, &threads[0]);
    age(&db, &threads[2]);
    let target = super::backup::target(&fixture);
    let (backup, manifest) = super::backup::saved(&fixture, &target);
    assert_eq!(
        (&manifest["sound"], &manifest["worker"]),
        (&json!(true), &json!(2))
    );

    let place = Fixture::empty(&[]);
    let restored = super::restore::restore(&place, &backup).output().unwrap();
    let said = super::backup::said(&restored);
    assert!(restored.status.success(), "{said}");
    for id in &threads {
        assert_eq!(row(&place.database(), id), row(&db, id));
    }
    let mut port = Port::start(&place);
    ok(&mut port, proof(ANN, "ann-new", None));
    let of = |ids: [usize; 2]| ids.map(|n| threads[n].clone()).to_vec();
    assert_eq!(
        listed(&mut port, "ann-new", "public"),
        [of([3, 1]), of([2, 0])]
    );

    // One that somebody closes keeps its place among those that time has closed.
    let close = update("ann-new", &threads[0], "archived", true);
    assert_eq!(ok(&mut port, close)["thread"]["archived"], true);
    assert_eq!(listed(&mut port, "ann-new", "public")[1], of([2, 0]));

    let updated = |row: &Document| row.contains_key("archivesAt");
    let any = |_: &Document| true;
    let later = |row: &mut Document| {
        let at = row.get_datetime("archivesAt").unwrap().timestamp_millis();
        row.insert("archivesAt", DateTime::from_millis(at + 1));
    };
    let longer = |row: &mut Document| drop(row.insert("autoArchive", 10_080_i64));
    let without = |row: &mut Document| {
        row.remove("autoArchive");
        row.remove("archivesAt");
    };
    let thread = "forum_threads: threads that differ from their last update";
    let event = "outbox: forum writes that differ from the audit history";
    let started = |row: &Document| row.contains_key("autoArchive");
    type Matching<'a> = &'a dyn Fn(&Document) -> bool;
    type Damage<'a> = &'a dyn Fn(&mut Document);
    let cases: [(&str, &str, Matching, Damage); 9] = [
        ("forum_threads", thread, &any, &later),
        ("forum_threads", thread, &any, &longer),
        ("forum_threads", thread, &any, &without),
        ("audit", event, &updated, &later),
        ("audit", event, &started, &longer),
        ("outbox", event, &updated, &later),
        ("outbox", event, &started, &longer),
        (
            "forum_threads",
            "forum_threads: rows that the worker cannot read",
            &any,
            &|row| {
                row.insert("autoArchive", 61_i64);
            },
        ),
        (
            "forum_threads",
            "forum_threads: rows that the worker cannot read",
            &any,
            &|row| {
                row.remove("archivesAt");
            },
        ),
    ];
    for (name, problem, matching, change) in cases {
        super::verify::spoil_each(&fixture, &db, name, problem, matching, change);
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn time_shows_nothing_to_outsiders_and_breaks_no_page() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let db = fixture.database();
    let secret = opened(&mut port, private("ann"));
    let asked = |port: &mut Port, id: &str| {
        [false, true].map(|archived| {
            let mut list = forum_list("bob", "general");
            list["visibility"] = json!("private");
            list["archived"] = json!(archived);
            let requests = [
                list,
                forum_thread("bob", id),
                forum_thread_page("bob", id, None),
                forum_reply("bob", id, &test_nonce(), "Text"),
                update("bob", id, "archived", archived),
            ];
            requests.map(|request| port.send(request))
        })
    };
    let nothing = asked(&mut port, "thread-999999");
    assert_eq!(asked(&mut port, &secret), nothing);
    age(&db, &secret);
    assert_eq!(asked(&mut port, &secret), nothing);

    // Threads that close while somebody reads on are only missing.
    let ids: Vec<_> = (0..5)
        .map(|_| opened(&mut port, start("owner", "general", &test_nonce(), None)))
        .collect();
    let page = |archived, cursor| forum_list_archived("ann", "general", archived, Some(2), cursor);
    let first = ok(&mut port, page(false, None));
    assert_eq!(thread_ids(&first), [&*ids[4], &*ids[3]]);
    age(&db, &ids[3]);
    age(&db, &ids[1]);
    let next = ok(&mut port, page(false, first["nextCursor"].as_str()));
    assert_eq!(thread_ids(&next), [&*ids[2], &*ids[0]]);
    assert!(next["nextCursor"].is_null());
    let closed = ok(&mut port, page(true, None));
    assert_eq!(thread_ids(&closed), [&*ids[3], &*ids[1]]);
}

/// Pages, a start and a reply in a channel with 20,000 threads that closed by
/// themselves and `open` others, which had their last message before or after.
#[test]
#[ignore = "requires pinned MongoDB"]
fn many_closed_threads_do_not_slow_a_channel_down() {
    const CLOSED: i64 = 20_000;
    let fixture = Fixture::create();
    fixture.skip_final_check("the many threads have no receipts");
    let mut port = setup(&fixture);
    let db = fixture.database();
    let first = opened(&mut port, start("owner", "general", &test_nonce(), None));
    let sample = row(&db, &first);
    let threads = db.collection::<Document>("forum_threads");
    let messages = db.collection::<Document>("forum_messages");
    let starter = messages.find_one(doc! {}).run().checked().unwrap();
    let time = |millis: i64| DateTime::from_millis(DateTime::now().timestamp_millis() + millis);
    let fill = |numbers: Vec<i64>, end: DateTime| {
        for part in numbers.chunks(5_000) {
            let id = |n: &i64| format!("thread-{}", 2 * n);
            let rows = part.iter().map(|n| {
                let mut row = sample.clone();
                row.get_document_mut("_id").unwrap().insert("thread", id(n));
                row.extend(
                    doc! {"createdOrder":2*n, "starterSeq":2*n+1, "activityOrder":2*n+1,
                    "archivesAt":end},
                );
                row
            });
            threads.insert_many(rows).run().checked();
            let rows = part.iter().map(|n| {
                let mut row = starter.clone();
                let key = row.get_document_mut("_id").unwrap();
                key.extend(doc! {"thread":id(n), "seq":2*n+1});
                row
            });
            messages.insert_many(rows).run().checked();
        }
    };
    fill((1_001..=1_000 + CLOSED).collect(), time(-1));
    let id = |n: i64| format!("thread-{}", 2 * n);
    for (open, place) in [(3, 1), (990, 1), (60, 50_000), (990, 50_000)] {
        let some = doc! {"_id.thread":{"$ne":&first}, "archivesAt":{"$gt":time(0)}};
        threads.delete_many(some).run().checked();
        messages
            .delete_many(doc! {"$or":[{"_id.seq":{"$lt":2_000_i64}},
            {"_id.seq":{"$gt":100_000_i64}, "_id.thread":{"$ne":&first}}]})
            .run()
            .checked();
        fill((place..place + open).collect(), time(3_600_000));
        let newest_open: Vec<_> = (place..place + open).rev().map(id).collect();
        let newest_closed: Vec<_> = (1_001..=1_000 + CLOSED).rev().map(id).collect();
        for (sort, archived) in [
            ("latest", false),
            ("created", false),
            ("latest", true),
            ("created", true),
        ] {
            let mut expected = if archived {
                newest_closed.clone()
            } else {
                [vec![first.clone()], newest_open.clone()].concat()
            };
            let (mut cursor, mut most, mut slowest) = (None::<String>, 0, 0.0_f64);
            for _ in 0..3 {
                let mut request =
                    forum_list_archived("ann", "general", archived, Some(50), cursor.as_deref());
                request["sort"] = json!(sort);
                let mut page = Value::Null;
                let reads = fixture.profiled_reads("forum_threads", || {
                    page = ok(&mut port, request.clone());
                });
                let read = |name| reads.iter().map(|row| measured(row, name)).sum::<i64>();
                most = most.max(read("docsExamined").max(read("keysExamined")));
                let begun = Instant::now();
                ok(&mut port, request);
                slowest = slowest.max(begun.elapsed().as_secs_f64() * 1e3);
                let size = expected.len().min(50);
                assert_eq!(thread_ids(&page), expected[..size]);
                expected.drain(..size);
                cursor = page["nextCursor"].as_str().map(str::to_owned);
                if cursor.is_none() {
                    break;
                }
            }
            println!(
                "{CLOSED} closed, {open} open from {place}, {sort}, archived {archived}: \
                 at most {most} rows or keys, slowest page {slowest:.1} ms"
            );
            // A public channel has at most 1,000 open threads.
            assert!(most <= 2 * open + 200, "{most}");
        }
        let request = start("owner", "general", &test_nonce(), None);
        let mut made = String::new();
        let reads = fixture.profiled(|| made = opened(&mut port, request));
        let count = reads.iter().filter(|row| {
            row.get_str("ns") == Ok("intercord.forum_threads")
                && row
                    .get_document("command")
                    .is_ok_and(|c| c.contains_key("skip"))
        });
        let count: Vec<_> = count.map(|row| measured(row, "keysExamined")).collect();
        println!("a start looked at {count:?} keys to count the open threads");
        assert!(count.len() == 1 && count[0] <= open + 10, "{count:?}");
        threads
            .delete_one(doc! {"_id.thread":&made})
            .run()
            .checked();
    }
    assert_eq!(row(&db, &first).get_str("author"), Ok(OWNER));

    // The same for a member who is in 5,000 private ones of 21,000.
    let secret = doc! {"$set":{"visibility":"private", "invitable":true}};
    threads.update_many(doc! {}, secret).run().checked();
    let mine: Vec<_> = (0..CLOSED / 4).map(|n| 1_000 + CLOSED - 4 * n).collect();
    let open: Vec<_> = (0..3).map(|n| 50_660 - 330 * n).collect();
    let row = |n: &i64| {
        let mut key = sample.get_document("_id").unwrap().clone();
        key.remove("thread");
        key.extend(doc! {"member":ANN, "channel":"general", "thread":id(*n)});
        doc! {"_id":key, "generation":1_i64, "by":OWNER, "addedAt":time(0)}
    };
    let members = db.collection::<Document>("thread_members");
    let rows = mine.iter().chain(&open).map(row);
    members.insert_many(rows).run().checked();
    for (archived, expected) in [(false, &open), (true, &mine)] {
        let mut request = forum_list_archived("ann", "general", archived, Some(50), None);
        request["visibility"] = json!("private");
        let mut page = Value::Null;
        let reads = fixture.profiled_reads("forum_threads", || {
            page = ok(&mut port, request.clone());
        });
        let read = |name| reads.iter().map(|row| measured(row, name)).sum::<i64>();
        let (docs, keys) = (read("docsExamined"), read("keysExamined"));
        println!("a member of 5,003, archived {archived}: {docs} rows and {keys} keys");
        let ids: Vec<_> = expected.iter().take(50).map(|n| id(*n)).collect();
        assert_eq!(thread_ids(&page), ids);
        assert!(docs <= 1_100 && keys <= 2_500, "{docs} {keys}");
    }
}
