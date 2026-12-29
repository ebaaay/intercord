//! `intercord-mongo --verify` against a real server: a community with a row in
//! every collection is sound, also while it is in use, and each kind of damage
//! to it is found.
use super::{
    message_actions::{delete, edit, reply, say},
    two_communities::keep_proofs,
    *,
};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::{Bson, RawDocumentBuf};
use std::{os::unix::fs::PermissionsExt, path::PathBuf, process::Output, sync::atomic};

const CONTENT: &str = "a private message";
/// The least that `--verify` needs.
const RIGHTS: &[&str] = &["find", "listCollections", "listIndexes"];

const DESCRIPTION: &str = "A community for classic games, hardware and high scores.";

/// Give an upload the ID that workers from before files had their own did.
fn name_by_content(db: &Database, file: &Value) -> Value {
    let file = file.as_str().unwrap();
    let uploads = db.collection::<Document>("attachments");
    let mut row = uploads
        .find_one_and_delete(doc! {"_id.attachment":file})
        .run()
        .checked()
        .unwrap();
    let old = format!("att-{}", row.get_str("sha256").unwrap());
    row.get_document_mut("_id")
        .unwrap()
        .insert("attachment", &old);
    uploads.insert_one(row).run().checked();
    let receipts = db.collection::<Document>("attachment_nonces");
    let renamed = receipts
        .update_one(doc! {"attachment":file}, doc! {"$set":{"attachment":&old}})
        .run()
        .checked();
    assert_eq!(renamed.modified_count, 1);
    old.into()
}

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

/// A community with a row in every collection, and with each way to change one.
/// Ann made it, Bob owns it now, Dan was kicked and Eve left. Frank is banned,
/// after his timeout was removed. Gus was banned and may join again.
pub fn populate(fixture: &Fixture) -> Port {
    let db = fixture.database();
    let [ann, bob, cara, dan, eve] = ['a', 'b', 'c', 'd', 'e'].map(member);
    let mut invite = key();
    let digest = Sha256::digest(b"an invite").to_vec();
    invite.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes: digest,
        },
    );
    db.collection::<Document>("invites")
        .insert_one(doc! {"_id":invite,"revoked":false,"remaining":2_i32,
        "expires":DateTime::now().timestamp_millis() + 3_600_000})
        .run()
        .checked();

    // The first upload is stored in the database, because this worker has no
    // directory for files. Its ID is as old as that.
    let mut without_files = command(fixture);
    without_files.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    let mut port = Port::spawn(without_files);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    send(proof(&ann, "early", Some(0)));
    let inline = attachment_upload(
        "early",
        "general",
        &test_nonce(),
        "a.txt",
        "text/plain",
        "YQ==",
    );
    let inline = send(inline)["attachment"]["id"].clone();
    let inline = name_by_content(&db, &inline);
    drop(port);
    // An upload in a channel where nobody has posted yet.
    sound(fixture);

    let mut port = Port::start(fixture);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    send(proof(&ann, "ann", None));
    for (id, seed) in [(&bob, "bob"), (&dan, "dan"), (&eve, "eve")] {
        send(proof(id, seed, Some(0)));
    }
    let mut join = proof(&cara, "cara", Some(0));
    join["invite"] = json!(hash("an invite"));
    send(join);
    // Eve leaves, joins again and leaves.
    send(json!({"op":"leave","session":hash("eve")}));
    send(proof(&eve, "eve-2", Some(2)));
    send(json!({"op":"leave","session":hash("eve-2")}));

    let tags = || forum_tags(&[("bug", "Bug", false, false)]);
    let mut catalog = forum_channels("Read first.", tags());
    catalog.as_array_mut().unwrap().push(json!({
        "id":"old","name":"old","type":"text","parentId":null,"position":2,
        "topic":null,"slowmode":0,"overwrites":[]}));
    send(replace_channels("ann", 0, catalog));
    let mut old = post("bob", CONTENT);
    old["channel"] = json!("old");
    send(old);
    send(replace_channels(
        "ann",
        1,
        forum_channels("Read first.", tags()),
    ));
    send(role_replace(
        "ann",
        2,
        json!([{"member":bob,"generation":1,"roleIds":["writer"]},
               {"member":dan,"generation":1,"roleIds":["writer"]},
               {"member":cara,"generation":1,"roleIds":["writer"]}]),
        json!([]),
    ));

    // The same file twice.
    let file = attachment_upload(
        "bob",
        "general",
        &test_nonce(),
        "b.txt",
        "text/plain",
        "aGVsbG8=",
    );
    let file = send(file)["attachment"]["id"].clone();
    let mut scoped = attachment_upload(
        "cara",
        "general",
        &test_nonce(),
        "c.txt",
        "text/plain",
        "aGVsbG8=",
    );
    scoped["scoped"] = json!(true);
    send(scoped);
    send(post("ann", CONTENT));
    for (seed, file) in [("bob", file), ("ann", inline)] {
        let mut with_file = post(seed, "");
        with_file["nonce"] = json!(test_nonce());
        with_file["attachments"] = json!([file]);
        send(with_file);
    }

    let thread = send(forum_post(
        "ann",
        "help",
        &test_nonce(),
        "A bug",
        &["bug"],
        CONTENT,
    ));
    let thread = thread["thread"]["id"].as_str().unwrap().to_owned();
    send(forum_reply("bob", &thread, &test_nonce(), CONTENT));
    send(forum_reply("cara", &thread, &test_nonce(), CONTENT));
    send(forum_update(
        "ann",
        &thread,
        &test_nonce(),
        Some(true),
        None,
        None,
    ));
    send(forum_update(
        "ann",
        &thread,
        &test_nonce(),
        None,
        Some(true),
        None,
    ));
    send(forum_post_visibility(
        "bob",
        "help",
        &test_nonce(),
        "Private",
        &["bug"],
        CONTENT,
        "private",
    ));

    // One channel is deleted. In the other one, messages are answered, edited
    // and deleted, by their author and by the owner.
    let create = |name: &str| {
        json!({"op":"create_channel","session":hash("ann"),"name":name,"type":"text",
        "parent":null,"request_id":name})
    };
    let gone = send(create("gone"))["channel"].clone();
    send(
        json!({"op":"delete_channel","session":hash("ann"),"channel":gone,"name":"gone",
        "request_id":"delete-gone"}),
    );
    let news = send(create("news"))["channel"].as_str().unwrap().to_owned();
    send(say("bob", &news, "v1", CONTENT));
    send(reply("cara", &news, "v2", CONTENT, "msg-1"));
    send(edit("bob", &news, "msg-1", "v3", "an edited message"));
    let draft = attachment_upload(
        "bob",
        &news,
        &test_nonce(),
        "d.txt",
        "text/plain",
        "aGVsbG8=",
    );
    let mut with_file = say("bob", &news, "v4", "");
    with_file["attachments"] = json!([send(draft)["attachment"]["id"]]);
    send(with_file);
    send(delete("bob", &news, "msg-3", "v5"));
    send(say("cara", &news, "v6", CONTENT));
    send(delete("ann", &news, "msg-4", "v7"));
    send(
        json!({"op":"mark_read","session":hash("bob"),"revision":0,"marks":[
        {"channel":news,"message":"msg-2","unread":false},
        {"channel":"general","message":"msg-1","unread":true}]}),
    );
    for (revision, from, to) in [(0, "Games", "Arcade"), (1, "Arcade", "Games")] {
        send(
            json!({"op":"update_settings","session":hash("ann"),"revision":revision,
            "from":{"name":format!("Retro {from}"),"description":DESCRIPTION,"direct":true},
            "name":format!("Retro {to}"),"description":DESCRIPTION,"direct":true,"request_id":to}),
        );
    }

    // One invite that works, and one that was revoked.
    for request in ["keep", "drop"] {
        send(
            json!({"op":"invite_create","session":hash("ann"),"digest":hash(request),
            "max_age":3600,"max_uses":2,"request_id":request}),
        );
    }
    let revoked = db.collection::<Document>("audit");
    let revoked = revoked
        .find_one(doc! {"event":"invite_created","_id.request":"drop"})
        .run()
        .checked()
        .unwrap();
    send(
        json!({"op":"invite_revoke","session":hash("ann"),"invite":revoked.get_str("invite").unwrap(),
        "request_id":"revoke"}),
    );

    send(apply_timeout("ann", &dan, 1, 3600, "first"));
    send(apply_timeout("ann", &dan, 1, 7200, "second"));
    send(kick("ann", &dan, 1, "kick"));
    let [frank, gus] = ['f', 'g'].map(member);
    for (id, seed) in [(&frank, "frank"), (&gus, "gus")] {
        send(proof(id, seed, Some(0)));
    }
    send(apply_timeout("ann", &frank, 1, 3600, "third"));
    send(
        json!({"op":"remove_timeout","session":hash("ann"),"target":frank,"target_generation":1,
        "request_id":"calm"}),
    );
    let ban = |op: &str, target: &str, request: &str| json!({"op":op,"session":hash("ann"),"target":target,"reason":"spam","request_id":request});
    send(ban("ban", &frank, "ban-1"));
    send(ban("ban", &gus, "ban-2"));
    send(ban("unban", &gus, "unban"));
    for seed in ["bob", "cara"] {
        send(json!({"op":"consent_ownership","session":hash(seed),"revision":0}));
    }
    send(
        json!({"op":"transfer_ownership","session":hash("ann"),"target":bob,
        "target_generation":1,"revision":0,"request_id":"handover"}),
    );
    keep_proofs(&db);
    port
}

fn verify(fixture: &Fixture) -> Output {
    command(fixture).arg("--verify").output().unwrap()
}

#[track_caller]
fn sound(fixture: &Fixture) -> String {
    let output = verify(fixture);
    let report = String::from_utf8(output.stdout).unwrap();
    let errors = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(0), "{report}{errors}");
    assert!(report.ends_with("No problems found.\n") && errors.is_empty());
    report
}

/// The check finds this problem, and prints nothing about whose data it is.
#[track_caller]
fn damaged(fixture: &Fixture, problem: &str) {
    let output = verify(fixture);
    let report = String::from_utf8(output.stdout).unwrap();
    assert!(output.stderr.is_empty());
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected {problem}\n{report}"
    );
    assert!(
        report.contains(&format!("PROBLEM {problem}")),
        "expected {problem}\n{report}"
    );
    assert!(!report.contains("No problems"));
    for private in [
        "m_a", "m_b", "m_c", "m_d", "m_e", "m_f", "m_g", "spam", CONTENT, "general", "news",
        "Retro", ".txt", "0194",
    ] {
        assert!(!report.contains(private), "{report}");
    }
}

/// The check could not say anything.
#[track_caller]
fn unchecked(output: Output, reason: &str) {
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let errors = String::from_utf8(output.stderr).unwrap();
    assert!(errors.contains(reason), "{errors}");
    assert!(errors.ends_with("\nThe community was not checked.\n"));
}

/// Change some rows, look for the problem, and put every row back.
#[track_caller]
fn spoil(
    fixture: &Fixture,
    db: &Database,
    name: &str,
    problem: &str,
    change: impl Fn(&mut Vec<Document>),
) {
    let rows = db.collection::<Document>(name);
    let read = || {
        rows.find(doc! {})
            .sort(doc! {"_id":1})
            .run()
            .checked()
            .map(|r| r.checked())
    };
    let before: Vec<_> = read().collect();
    let mut after = before.clone();
    change(&mut after);
    // Documents are equal in any order of their fields, but their text is not.
    let changed = format!("{after:?}") != format!("{before:?}");
    assert!(changed, "{problem}: nothing changed");
    let store = |list: &Vec<Document>| {
        rows.delete_many(doc! {}).run().checked();
        if !list.is_empty() {
            rows.insert_many(list).run().checked();
        }
    };
    store(&after);
    damaged(fixture, problem);
    store(&before);
}

/// The same for each matching row on its own.
#[track_caller]
fn spoil_each(
    fixture: &Fixture,
    db: &Database,
    name: &str,
    problem: &str,
    matching: impl Fn(&Document) -> bool,
    change: impl Fn(&mut Document),
) {
    let rows = db.collection::<Document>(name);
    let rows = rows.find(doc! {}).sort(doc! {"_id":1}).run().checked();
    let rows = rows.map(|row| row.checked()).enumerate();
    let places: Vec<_> = rows.filter(|(_, row)| matching(row)).collect();
    assert!(!places.is_empty(), "{problem}: no row matches");
    for (place, _) in places {
        spoil(fixture, db, name, problem, |rows| change(&mut rows[place]));
    }
}

fn files(fixture: &Fixture) -> Vec<PathBuf> {
    let mut files: Vec<_> = fs::read_dir(fixture.dir.join("objects"))
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect();
    files.sort();
    files
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_in_use_is_sound() {
    let fixture = Fixture::empty(&[]);
    unchecked(verify(&fixture), "This community does not exist.");
    assert!(fixture.open(COMMUNITY, "Retro Games"));
    // Nobody has joined yet.
    assert!(sound(&fixture).starts_with("Checked 5 rows and 0 attachment files."));
    let mut port = populate(&fixture);
    let db = fixture.database();
    for collection in collections() {
        assert!(
            db.collection::<Document>(collection.name)
                .find_one(doc! {})
                .run()
                .checked()
                .is_some(),
            "no row in {}",
            collection.name
        );
    }

    // It reads and writes nothing else, and needs only the right to read.
    let before = init::contents(&db);
    let objects: Vec<_> = files(&fixture)
        .iter()
        .map(|f| fs::read(f).unwrap())
        .collect();
    fixture.grant(Some(RIGHTS));
    let report = sound(&fixture);
    assert!(report.contains("and 1 attachment files."), "{report}");
    fixture.grant(None);
    assert!(init::contents(&db) == before);
    assert!(
        objects
            == files(&fixture)
                .iter()
                .map(|f| fs::read(f).unwrap())
                .collect::<Vec<_>>()
    );

    // Another community in the same database is not part of it.
    let other = "0194ad36-298f-7b7a-aee5-a860e50fef99";
    assert!(fixture.open(other, "Other"));
    db.collection::<Document>("policies")
        .update_one(doc! {"_id.community":other}, doc! {"$set":{"joins":"x"}})
        .run()
        .checked();
    assert_eq!(sound(&fixture), report);

    // Every write is seen whole or not at all, also beside two workers.
    let done = atomic::AtomicBool::new(false);
    let mut other = Port::start(&fixture);
    assert_eq!(other.send(proof(&member('c'), "cara-2", None))["ok"], true);
    let written = std::thread::scope(|scope| {
        scope.spawn(|| {
            while !done.load(atomic::Ordering::Relaxed) {
                let mut message = post("cara-2", CONTENT);
                message["nonce"] = json!(test_nonce());
                let reply = other.send(message);
                assert!(reply["ok"] == true || reply["error"] == "rate_limited");
                let Some(id) = reply["message"]["id"].as_str() else {
                    continue;
                };
                for (round, change) in [
                    edit("cara-2", "general", id, "", "an edited message"),
                    json!({"op":"mark_read","session":hash("cara-2"),"revision":0,
                        "marks":[{"channel":"general","message":id,"unread":false}]}),
                    delete("cara-2", "general", id, ""),
                ]
                .into_iter()
                .enumerate()
                {
                    let mut change = change;
                    if round != 1 {
                        change["nonce"] = json!(test_nonce());
                    }
                    let reply = other.send(change);
                    assert!(
                        reply["ok"] == true || reply["error"] == "rate_limited",
                        "{reply}"
                    );
                }
            }
        });
        let writer = scope.spawn(|| {
            let (mut written, mut generation) = (0, 4);
            while !done.load(atomic::Ordering::Relaxed) {
                let seed = test_nonce();
                let thread = forum_post("bob", "help", &seed, "New", &["bug"], CONTENT);
                // Joining and leaving has no limit, unlike posting.
                written += u32::from(port.send(thread)["ok"] == true);
                assert_eq!(
                    port.send(proof(&member('e'), &seed, Some(generation)))["ok"],
                    true
                );
                assert_eq!(
                    port.send(json!({"op":"leave","session":hash(&seed)}))["ok"],
                    true
                );
                generation += 2;
            }
            written
        });
        for _ in 0..15 {
            sound(&fixture);
        }
        done.store(true, atomic::Ordering::Relaxed);
        writer.join().unwrap()
    });
    assert!(written > 0);
    sound(&fixture);
    drop(other);

    // Forum numbers may also be as large as Discord's IDs, with gaps.
    let counter = db.collection::<Document>("chat_counters");
    let large = doc! {"$set":{"next":1_500_000_000_000_000_000_i64}};
    let changed = counter.update_one(doc! {"_id":key()}, large).run();
    assert_eq!(changed.checked().modified_count, 1);
    let mut port = Port::start(&fixture);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    // Neither has used up a limit above.
    send(proof(&member('c'), "cara-3", None));
    send(proof(&member('b'), "bob-3", None));
    let new = forum_post("cara-3", "help", &test_nonce(), "Later", &["bug"], CONTENT);
    let thread = send(new)["thread"]["id"].as_str().unwrap().to_owned();
    assert_eq!(thread, "thread-1500000000000000001");
    send(forum_reply("cara-3", &thread, &test_nonce(), CONTENT));
    let mut message = post("bob-3", CONTENT);
    message["nonce"] = json!(test_nonce());
    send(message);
    sound(&fixture);

    // The counter no longer counts, so only its number tells that a message is
    // gone together with its receipt.
    let lose = |name: &str, field: &str| {
        let rows = db.collection::<Document>(name);
        let place = doc! {"_id.channel":"general", field:2_i64};
        let found = rows.find(place.clone()).run().checked();
        let found: Vec<_> = found.map(Checked::checked).collect();
        assert_eq!(found.len(), 1);
        rows.delete_many(place).run().checked();
        found
    };
    let (message, receipt) = (lose("messages", "_id.seq"), lose("nonces", "seq"));
    damaged(
        &fixture,
        "messages: channels with a gap between messages: 1",
    );
    for (name, rows) in [("messages", message), ("nonces", receipt)] {
        db.collection::<Document>(name)
            .insert_many(rows)
            .run()
            .checked();
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn each_kind_of_damage_is_found() {
    let mut fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    drop(populate(&fixture));
    let db = fixture.database();
    sound(&fixture);

    // A row that the worker cannot read, and a collection that lost its rows.
    // Nothing else records proofs, consents or unused invites.
    for collection in collections().iter().map(|collection| collection.name) {
        // Later versions may add fields to a finished upgrade. See below.
        if collection == "upgrades" {
            continue;
        }
        let unreadable = format!("{collection}: rows that the worker cannot read: 1\n");
        spoil(&fixture, &db, collection, &unreadable, |rows| {
            rows[0].insert("extra", 1);
        });
        let unrecorded = [
            "invites",
            "message_limits",
            "ownership_consents",
            "proofs",
            "read_states",
        ];
        if !unrecorded.contains(&collection) {
            spoil(&fixture, &db, collection, "", |rows| rows.clear());
        }
        // The same for one row, whichever it is.
        let count = db
            .collection::<Document>(collection)
            .count_documents(doc! {})
            .run()
            .checked();
        let rows = db.collection::<Document>(collection);
        for row in 0..count {
            let found = rows
                .find_one(doc! {})
                .sort(doc! {"_id":1})
                .skip(row)
                .run()
                .checked();
            // A departure can change the roles without an audit row, so a lost
            // one cannot be told apart. An invite that is gone was also used up
            // or expired, if nothing says that it was revoked.
            let found = found.unwrap();
            // A transfer may have no receipt, and an upload in the database can
            // be older than upload receipts.
            let inline = format!("att-{}", hash("a"));
            if unrecorded.contains(&collection)
                || found.get_str("event") == Ok("roles")
                || found.get_str("event") == Ok("ownership_transfer_receipt")
                || found.get_str("event") == Ok("invite_revoked")
                || found.get_str("event") == Ok("settings_changed")
                || found.get_str("event") == Ok("channel_changed")
                // A file that was withdrawn is in no message.
                || found.get_bool("revoked") == Ok(true)
                || found.get_str("attachment") == Ok(&inline)
            {
                continue;
            }
            spoil(&fixture, &db, collection, "", |rows| {
                rows.remove(row as usize);
            });
        }
    }

    let set = |field: &'static str, value: Bson| {
        move |rows: &mut Vec<Document>| {
            rows[0].insert(field, value.clone());
        }
    };
    let ann = member('a');
    let in_general =
        |row: &Document| row.get_document("_id").unwrap().get_str("channel") == Ok("general");
    for (collection, problem, field, value) in [
        (
            "policies",
            "audit: joins or bans that are missing",
            "joins",
            99_i64.into(),
        ),
        (
            "policies",
            "policies: a join count lower",
            "joins",
            1_i64.into(),
        ),
        (
            "chat_counters",
            "chat_counters: a counter lower",
            "next",
            3_i64.into(),
        ),
        (
            "chat_counters",
            "messages: messages or forum writes",
            "next",
            99_i64.into(),
        ),
        (
            "ownership",
            "ownership: an owner who is not the last",
            "member",
            ann.into(),
        ),
        (
            "ownership",
            "ownership: an owner who is not an active",
            "generation",
            2_i64.into(),
        ),
        (
            "ownership",
            "ownership: an owner older",
            "revision",
            0_i64.into(),
        ),
        (
            "ownership",
            "audit: ownership transfers",
            "revision",
            2_i64.into(),
        ),
        (
            "ownership_consents",
            "ownership_consents: consents newer",
            "revision",
            9_i64.into(),
        ),
        (
            "ownership_consents",
            "ownership_consents: consents of someone",
            "generation",
            3_i64.into(),
        ),
        (
            "role_config",
            "role_config: a revision older",
            "revision",
            1_i64.into(),
        ),
        (
            "role_config",
            "role_config: roles or channels",
            "roles",
            Bson::Array(vec![]),
        ),
        (
            "member_timeouts",
            "member_timeouts: timeouts that differ",
            "until",
            9_i64.into(),
        ),
        (
            "messages",
            "messages: messages that differ",
            "content",
            "changed".into(),
        ),
        (
            "messages",
            "messages: rows that the worker",
            "bucket",
            1_i64.into(),
        ),
        (
            "nonces",
            "messages: messages that differ",
            "hash",
            hash("x").into(),
        ),
        (
            "nonces",
            "nonces: messages with two receipts",
            "seq",
            0_i64.into(),
        ),
        (
            "forum_threads",
            "forum_threads: threads with replies",
            "revision",
            9_i64.into(),
        ),
        (
            "forum_threads",
            "forum_threads: threads in an unknown",
            "channel",
            "gone".into(),
        ),
        (
            "attachments",
            "attachments: files whose content",
            "data",
            "Yg==".into(),
        ),
        (
            "attachment_nonces",
            "attachments: uploads that differ",
            "hash",
            hash("x").into(),
        ),
        (
            "audit",
            "audit: events that this version",
            "event",
            "new".into(),
        ),
        (
            "outbox",
            "outbox: events that this version",
            "type",
            "new".into(),
        ),
        (
            "outbox",
            "outbox: forum writes that differ",
            "actor",
            member('c').into(),
        ),
    ] {
        match (collection, field) {
            // The inline upload, whichever place it has.
            ("attachments", _) => spoil(&fixture, &db, collection, problem, |rows| {
                let row = rows
                    .iter_mut()
                    .find(|row| row.contains_key("data"))
                    .unwrap();
                row.insert(field, value.clone());
            }),
            // Two receipts for one message.
            ("nonces", "seq") => spoil(&fixture, &db, collection, problem, |rows| {
                let mut copy = rows.iter().find(|row| in_general(row)).unwrap().clone();
                let mut id = copy.get_document("_id").unwrap().clone();
                id.insert("nonce", "another");
                copy.insert("_id", id);
                rows.push(copy);
            }),
            // Messages there were never edited or deleted.
            ("messages" | "nonces", _) => spoil(&fixture, &db, collection, problem, |rows| {
                let row = rows.iter_mut().find(|row| in_general(row)).unwrap();
                row.insert(field, value.clone());
            }),
            _ => spoil(&fixture, &db, collection, problem, set(field, value)),
        }
    }
    // Rows of someone or something that is gone.
    spoil(&fixture, &db, "members", "members: members older", |rows| {
        let eve = rows
            .iter_mut()
            .find(|row| row.get_i64("generation") == Ok(4))
            .unwrap();
        eve.insert("generation", 2_i64);
    });
    spoil(
        &fixture,
        &db,
        "members",
        "members: members whose last",
        |rows| {
            let eve = rows
                .iter_mut()
                .find(|row| row.get_i64("generation") == Ok(4))
                .unwrap();
            eve.insert("active", true);
            eve.insert("receipt", doc! {"previous":3_i64,"direct":true});
        },
    );
    spoil(
        &fixture,
        &db,
        "members",
        "messages: messages of an unknown",
        |rows| {
            rows.retain(|row| {
                row.get_document("_id").unwrap().get_str("member") != Ok(&member('b'))
            });
        },
    );
    spoil(
        &fixture,
        &db,
        "channel_tombstones",
        "messages: messages in an unknown",
        Vec::clear,
    );
    spoil(
        &fixture,
        &db,
        "channel_tombstones",
        "channel_tombstones: removed channels",
        |rows| {
            let mut id = key();
            id.insert("channel", "general");
            rows.push(doc! {"_id":id,"revision":1_i64});
        },
    );
    spoil(
        &fixture,
        &db,
        "forum_messages",
        "forum_messages: replies",
        |rows| {
            rows.retain(|row| row.get_bool("starter") == Ok(true));
        },
    );
    spoil(
        &fixture,
        &db,
        "forum_messages",
        "forum_messages: messages that differ",
        |rows| {
            rows[0].insert("author", member('c'));
        },
    );

    // What upgrades did. The worker refuses to start as well.
    let upgrades = db.collection::<Document>("upgrades");
    let finished = upgrades.find_one(doc! {}).run().checked().unwrap();
    let change = |row: Option<Document>| {
        upgrades.delete_many(doc! {}).run().checked();
        if let Some(row) = row {
            upgrades.insert_one(row).run().checked();
        }
        verify(&fixture)
    };
    let output = change(None);
    assert_eq!(output.status.code(), Some(2));
    let report = String::from_utf8(output.stdout).unwrap();
    assert!(
        report.contains("NOT CHECKED upgrades: what --upgrade changes")
            && !report.contains("PROBLEM"),
        "{report}"
    );
    let mut newer = finished.clone();
    newer.insert("oldestWorker", 99);
    unchecked(change(Some(newer)), "A newer version has upgraded");
    let mut broken = finished.clone();
    broken.insert("oldestWorker", "1");
    assert_eq!(change(Some(broken)).status.code(), Some(1));
    damaged(&fixture, "upgrades: rows that the worker cannot read: 1");
    let mut later = finished.clone();
    later.insert("note", "new");
    assert_eq!(change(Some(later)).status.code(), Some(0));
    change(Some(finished));

    // Files.
    let [file] = &files(&fixture)[..] else {
        panic!("expected one file");
    };
    let bytes = fs::read(file).unwrap();
    let mode = |mode| fs::set_permissions(file, fs::Permissions::from_mode(mode)).unwrap();
    fs::remove_file(file).unwrap();
    damaged(&fixture, "attachments: files that are missing: 1");
    for content in [&b"hellp"[..], b"hell", b""] {
        fs::write(file, content).unwrap();
        mode(0o600);
        damaged(
            &fixture,
            "attachments: files that are damaged or not private: 1",
        );
    }
    fs::write(file, &bytes).unwrap();
    mode(0o644);
    damaged(
        &fixture,
        "attachments: files that are damaged or not private: 1",
    );
    mode(0o600);
    let stray = file.with_file_name(
        file.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .replace("-2", "-3"),
    );
    fs::write(&stray, "stray").unwrap();
    assert!(sound(&fixture).contains("Note attachments: files without an upload"));
    fs::remove_file(stray).unwrap();
    let mut blind = command(&fixture);
    blind
        .env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR")
        .arg("--verify");
    let blind = blind.output().unwrap();
    assert_eq!(blind.status.code(), Some(2));
    let report = String::from_utf8(blind.stdout).unwrap();
    assert!(
        report.contains("NOT CHECKED attachments: files, because") && !report.contains("PROBLEM"),
        "{report}"
    );
    assert!(String::from_utf8(blind.stderr)
        .unwrap()
        .contains("not checked completely"));

    // Collections and indexes.
    let mut id = key();
    id.insert("poll", "p1");
    let polls = db.collection::<Document>("polls");
    polls
        .insert_many([
            doc! {"_id":{"origin":"https://other.test","community":COMMUNITY,"poll":"p1"}},
            doc! {"_id":{"scope":{"origin":ORIGIN,"community":"other"},"poll":"p1"}},
        ])
        .run()
        .checked();
    sound(&fixture);
    // It can also name its community in another way, or not in its key.
    for row in [
        doc! {"_id":id},
        doc! {"_id":{"poll":"p1","of":key()}},
        doc! {"_id":"p1"},
        doc! {"community":COMMUNITY},
    ] {
        let added = polls.insert_one(row).run().checked().inserted_id;
        damaged(&fixture, "other collections: collections that this version");
        polls.delete_one(doc! {"_id":added}).run().checked();
    }
    polls.drop().run().checked();
    fixture.rename("invites", "kept");
    damaged(&fixture, "invites: the collection is missing");
    fixture.rename("kept", "invites");
    let indexes = |name: &str| {
        let rows = db.collection::<Document>(name);
        let names = rows.list_index_names().run().checked();
        rows.drop_index(names.last().unwrap()).run().checked();
    };
    indexes("messages");
    assert!(sound(&fixture).contains("Note messages: an index that saves time is missing: 1"));
    indexes("audit");
    damaged(&fixture, "audit: a needed index is missing or wrong: 1");

    // Nothing to say.
    let mut cmd = command(&fixture);
    unchecked(
        cmd.args(["--verify", "now"]).output().unwrap(),
        "takes no arguments",
    );
    let unknown = command(&fixture).arg("--verfy").output().unwrap();
    assert_eq!(unknown.status.code(), Some(2));
    assert!(unknown.stdout.is_empty());
    let errors = String::from_utf8(unknown.stderr).unwrap();
    assert!(errors.starts_with("Unknown command.\nUsage: "), "{errors}");
    // MongoDB forgot the moment that the check reads, between two collections.
    fixture.fail_commands(
        doc! {"skip":5},
        doc! {"failCommands":["find"],"errorCode":239},
    );
    unchecked(
        verify(&fixture),
        "minSnapshotHistoryWindowInSeconds: 600 })",
    );
    fixture.fail_commands("off", doc! {});
    let mut cmd = command(&fixture);
    cmd.env("INTERCORD_ORIGIN", "http://intercord.test")
        .arg("--verify");
    unchecked(cmd.output().unwrap(), "INTERCORD_ORIGIN");
    fixture.grant(Some(&["listCollections", "listIndexes"]));
    unchecked(verify(&fixture), "lacks a right");
    fixture.grant(None);
    fixture.stop();
    unchecked(verify(&fixture), "The community was not checked.");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn changed_details_are_found() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let db = fixture.database();
    let each = |name: &str,
                problem: &str,
                matching: &dyn Fn(&Document) -> bool,
                change: &dyn Fn(&mut Document)| {
        spoil_each(&fixture, &db, name, problem, matching, change);
    };
    let all = |_: &Document| true;
    let set = |field: &'static str, value: Bson| {
        move |row: &mut Document| {
            row.insert(field, value.clone());
        }
    };
    let set_key = |field: &'static str, value: &str| {
        let value = value.to_owned();
        move |row: &mut Document| {
            let key = row.get_document_mut("_id").unwrap();
            key.insert(field, value.clone());
        }
    };
    let flip = |field: &'static str| {
        move |row: &mut Document| {
            let value = row.get_bool(field).unwrap();
            row.insert(field, !value);
        }
    };
    let later = |field: &'static str| {
        move |row: &mut Document| {
            let time = row.get_datetime(field).unwrap().timestamp_millis();
            row.insert(field, DateTime::from_millis(time + 1));
        }
    };
    let event = |name: &'static str| {
        move |row: &Document| row.get_str("event").or(row.get_str("type")) == Ok(name)
    };
    let operation = |name: &'static str| {
        move |row: &Document| row.get_document("_id").unwrap().get_str("operation") == Ok(name)
    };

    // The fields of a key have one order. The first two name the community.
    for collection in [
        "attachment_nonces",
        "audit",
        "forum_messages",
        "forum_nonces",
        "message_changes",
        "message_limits",
        "messages",
        "nonces",
        "outbox",
    ] {
        let problem = format!("{collection}: rows that the worker cannot read: 1");
        let long = |row: &Document| row.get_document("_id").unwrap().len() > 3;
        each(collection, &problem, &long, &|row| {
            let key = row.get_document("_id").unwrap().clone();
            let mut fields: Vec<_> = key.into_iter().collect();
            fields[2..].reverse();
            row.insert("_id", Document::from_iter(fields));
        });
    }

    // Forum text, and threads. Bob's thread is private.
    let text = "forum_messages: messages that differ from their receipt";
    each("forum_messages", text, &all, &set("content", "x".into()));
    each("forum_messages", text, &all, &later("createdAt"));
    let thread = "forum_threads: threads that differ from their receipts";
    each("forum_threads", thread, &all, &set("title", "x".into()));
    each(
        "forum_threads",
        thread,
        &all,
        &set("tags", Bson::Array(vec![])),
    );
    each("forum_threads", thread, &all, &|row| {
        let private = row.get_str("visibility") == Ok("private");
        row.insert("visibility", if private { "public" } else { "private" });
    });
    for field in ["pinned", "locked", "archived"] {
        let problem = "forum_threads: threads that differ from their last update";
        each("forum_threads", problem, &all, &flip(field));
        let updated = event("forum_thread_updated");
        for name in ["audit", "outbox"] {
            let problem = "outbox: forum writes that differ from the audit history";
            each(name, problem, &updated, &flip(field));
        }
    }
    let activity = "forum_threads: threads with replies or updates missing";
    each("forum_threads", activity, &all, &later("activityAt"));

    // Forum receipts, audit rows and outbox rows.
    let request = "forum_nonces: receipts that differ from their request";
    each(
        "forum_nonces",
        request,
        &all,
        &set("hash", hash("x").into()),
    );
    let unreadable = "forum_nonces: rows that the worker cannot read";
    each(
        "forum_nonces",
        unreadable,
        &all,
        &set_key("target", "thread-9"),
    );
    let update = "forum_nonces: updates that differ from their receipt";
    for (name, problem) in [
        ("post", unreadable),
        ("reply", unreadable),
        ("update", update),
    ] {
        let author = set_key("author", &member('e'));
        each("forum_nonces", problem, &operation(name), &author);
    }
    for (name, problem) in [
        ("post", "forum_nonces: forum writes with two receipts"),
        ("reply", "forum_nonces: forum writes with two receipts"),
        ("update", update),
    ] {
        spoil(&fixture, &db, "forum_nonces", problem, |rows| {
            let mut copy = rows
                .iter()
                .find(|row| operation(name)(row))
                .unwrap()
                .clone();
            set_key("nonce", "another")(&mut copy);
            rows.push(copy);
        });
    }
    for name in ["audit", "outbox"] {
        for event in [
            event("forum_post_created"),
            event("forum_reply_created"),
            event("forum_thread_updated"),
        ] {
            let problem = format!("{name}: forum writes that differ from their thread");
            each(name, &problem, &event, &set("channel", "general".into()));
            each(name, &problem, &event, &|row| {
                let private = row.get_str("visibility") == Ok("private");
                row.insert("visibility", if private { "public" } else { "private" });
            });
        }
    }
    let unreadable = "outbox: rows that the worker cannot read";
    for name in ["forum_post_created", "forum_reply_created"] {
        each(
            "outbox",
            unreadable,
            &event(name),
            &set("order", 99_i64.into()),
        );
    }
    let reply = event("forum_reply_created");
    each(
        "outbox",
        unreadable,
        &reply,
        &set("messageId", "fmsg-99".into()),
    );

    // Uploads: two in files, one of them with an ID of its own.
    let whole = |row: &Document| row.contains_key("filename");
    let posted = |row: &Document| whole(row) && row.get_str("filename") != Ok("c.txt");
    let shown = "attachments: uploads that differ from their message";
    each("attachments", shown, &posted, &set("filename", "x".into()));
    each(
        "attachments",
        shown,
        &posted,
        &set("author", member('c').into()),
    );
    let author = "attachments: uploads of an unknown member";
    each(
        "attachments",
        author,
        &whole,
        &set("author", member('z').into()),
    );
    let channel = "attachments: uploads in an unknown channel";
    each(
        "attachments",
        channel,
        &whole,
        &set("channel", "gone".into()),
    );
    let receipt = "attachments: uploads that differ from their receipt";
    each(
        "attachments",
        receipt,
        &whole,
        &set("contentType", "text/html".into()),
    );
    each(
        "attachments",
        receipt,
        &whole,
        &set("nonce", "another".into()),
    );
    each(
        "attachment_nonces",
        receipt,
        &all,
        &set("hash", hash("x").into()),
    );
    each(
        "attachment_nonces",
        receipt,
        &all,
        &set_key("nonce", "another"),
    );
    let own = |row: &Document| row.get_str("filename") == Ok("c.txt");
    let uploads = db.collection::<Document>("attachments");
    let kept = uploads.find_one(doc! {"filename":"c.txt"}).run().checked();
    let kept = kept.unwrap();
    let id = kept.get_document("_id").unwrap().clone();
    let (old, new) = (
        id.get_str("attachment").unwrap().to_owned(),
        format!("att-{}", hash("x")),
    );
    assert!(own(&kept));
    let mut moved = kept.clone();
    set_key("attachment", &new)(&mut moved);
    uploads.insert_one(&moved).run().checked();
    uploads.delete_one(doc! {"_id":&id}).run().checked();
    each(
        "attachment_nonces",
        receipt,
        &|row| row.get_str("attachment") == Ok(&old),
        &set("attachment", new.clone().into()),
    );
    let moved = moved.get_document("_id").unwrap();
    uploads.delete_one(doc! {"_id":moved}).run().checked();
    uploads.insert_one(&kept).run().checked();

    // Messages, members and moderation.
    let differs = "messages: messages that differ from their receipt";
    let described = |row: &Document| row.contains_key("hash") && row.contains_key("bucket");
    each("nonces", differs, &described, &set("bucket", 1_i64.into()));
    let live = |row: &Document| row.contains_key("author");
    each("messages", differs, &live, &|row| {
        row.insert("createdAt", DateTime::from_millis(86_400_000));
        row.insert("bucket", 1_i64);
    });
    changed_messages(&fixture, &db);
    let missing = "audit: timeouts that are missing";
    each("audit", missing, &|row| row.contains_key("until"), &|row| {
        let revision = row.get_i64("revision").unwrap();
        row.insert("revision", revision + 5);
    });
    spoil(&fixture, &db, "audit", missing, |rows| {
        rows.retain(|row| !row.contains_key("until") || row.get_i64("revision") != Ok(0));
    });
    let transfer = event("ownership_transfer_receipt");
    let differs = "audit: transfer receipts that differ from their transfer";
    each(
        "audit",
        differs,
        &transfer,
        &set("targetGeneration", 2_i64.into()),
    );
    each(
        "audit",
        differs,
        &transfer,
        &set("expectedRevision", 1_i64.into()),
    );
    each(
        "audit",
        differs,
        &transfer,
        &set("actor", member('c').into()),
    );
    spoil(
        &fixture,
        &db,
        "audit",
        "audit: ownership transfers with two",
        |rows| {
            let mut copy = rows.iter().find(|row| transfer(row)).unwrap().clone();
            set_key("request", "another")(&mut copy);
            rows.push(copy);
        },
    );
    let made = |row: &Document| row.contains_key("maxUses");
    let differs = "invites: invites that differ from the audit history";
    each("invites", differs, &made, &set("maxUses", 9_i32.into()));
    each(
        "invites",
        differs,
        &made,
        &set("inviter", member('b').into()),
    );
    each("invites", differs, &made, &set("expires", 9_i64.into()));
    let created = event("invite_created");
    each("invites", differs, &made, &later("createdAt"));
    let ended = event("invite_revoked");
    let unreadable = "audit: rows that the worker cannot read: 1";
    for (field, value) in [
        ("invite", Bson::from("x")),
        ("actor", "x".into()),
        ("actorGeneration", 0_i64.into()),
        ("maxAge", 1_i64.into()),
        ("maxUses", 0_i32.into()),
    ] {
        each("audit", unreadable, &created, &set(field, value));
    }
    for (field, value) in [("invite", "x"), ("actor", "x"), ("inviter", "x")] {
        each("audit", unreadable, &ended, &set(field, value.into()));
    }
    let posted = event("forum_post_created");
    each("audit", unreadable, &posted, &set("starterId", "x".into()));
    let unmade = "audit: new invites that are missing";
    spoil(&fixture, &db, "audit", unmade, |rows| {
        rows.retain(|row| !created(row))
    });
    // An invite from before it was revoked, and one whose maker has left.
    let back = "invites: invites that were revoked or replaced";
    let revoked = db.collection::<Document>("audit");
    let revoked = revoked.find_one(doc! {"event":"invite_revoked"}).run();
    let revoked = revoked
        .checked()
        .unwrap()
        .get_str("invite")
        .unwrap()
        .to_owned();
    each("invites", back, &made, &set("id", revoked.into()));
    let gone = "invites: invites of someone who has left";
    let kept = |row: &Document| {
        created(row) && row.get_document("_id").unwrap().get_str("request") == Ok("keep")
    };
    each("audit", gone, &kept, &set("actorGeneration", 9_i64.into()));
    let differs = "bans: bans that differ from their receipt";
    each("bans", differs, &all, &set("actor", member('c').into()));
    each("bans", differs, &all, &set("reason", "other".into()));
    let other = "bans: bans with another Discord ID than the member";
    each("bans", other, &all, &set("discord_id", "1".into()));
    let frank =
        |row: &Document| row.get_document("_id").unwrap().get_str("member") == Ok(&member('f'));
    let active = "bans: bans of someone who is a member";
    each("members", active, &frank, &|row| {
        row.insert("active", true);
        row.insert("receipt", doc! {"previous":1_i64,"direct":true});
    });
    let lifted = event("member_unbanned");
    spoil(
        &fixture,
        &db,
        "audit",
        "bans: bans that are missing",
        |rows| {
            rows.retain(|row| !lifted(row));
        },
    );
    let departure = "audit: bans without their departure";
    each(
        "audit",
        departure,
        &event("banned"),
        &set("event", "left".into()),
    );
    let removed = event("timeout_removed");
    each("audit", missing, &removed, &set("revision", 7_i64.into()));
    let longer = "member_timeouts: timeouts that differ from their receipt";
    each("member_timeouts", longer, &frank, &|row| {
        let until = row.get_i64("until").unwrap();
        row.insert("until", until + 7_200_000);
    });
    let kicked = event("kicked");
    let departure = "audit: kicks without their departure";
    each("audit", departure, &kicked, &set("event", "left".into()));
    let revision = "role_config: a revision older than a removed channel";
    each(
        "channel_tombstones",
        revision,
        &all,
        &set("revision", 99_i64.into()),
    );
    let dan = member('d');
    spoil(
        &fixture,
        &db,
        "members",
        "members: members who are missing",
        |rows| {
            rows.retain(|row| row.get_document("_id").unwrap().get_str("member") != Ok(&dan));
        },
    );

    // Text that is not UTF-8 in one row does not hide what else is wrong.
    for (collection, field) in [("community_settings", "name"), ("messages", "content")] {
        let rows = db.collection::<Document>(collection);
        let kept = rows.find_one(doc! {}).run().checked().unwrap();
        let mut broken = kept.clone();
        broken.insert(field, "cut here");
        let mut bytes = mongodb::bson::to_vec(&broken).unwrap();
        let place = bytes.windows(8).position(|part| part == b"cut here");
        bytes[place.unwrap() + 7] = 0xc3;
        rows.delete_one(doc! {"_id":kept.get("_id")})
            .run()
            .checked();
        db.collection::<RawDocumentBuf>(collection)
            .insert_one(RawDocumentBuf::from_bytes(bytes).unwrap())
            .run()
            .checked();
        let problem = format!("{collection}: rows that the worker cannot read: 1");
        damaged(&fixture, &problem);
        let missing = "outbox: forum writes that are missing";
        spoil(&fixture, &db, "outbox", missing, Vec::clear);
        spoil(&fixture, &db, "outbox", &problem, Vec::clear);
        rows.delete_one(doc! {"_id":kept.get("_id")})
            .run()
            .checked();
        rows.insert_one(&kept).run().checked();
    }

    // Neither does a file that cannot be opened, or a missing setting.
    let [file] = &files(&fixture)[..] else {
        panic!("expected one file");
    };
    let mode = |mode| fs::set_permissions(file, fs::Permissions::from_mode(mode)).unwrap();
    mode(0o000);
    let closed = "attachments: files that cannot be opened or read: 1";
    damaged(&fixture, closed);
    spoil(&fixture, &db, "outbox", closed, Vec::clear);
    mode(0o600);
    let blind = || {
        let mut blind = command(&fixture);
        blind.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
        blind.arg("--verify").output().unwrap()
    };
    fixture.rename("outbox", "kept");
    let both = blind();
    assert_eq!(both.status.code(), Some(1));
    let report = String::from_utf8(both.stdout).unwrap();
    assert!(report.contains("PROBLEM outbox: the collection is missing"));
    assert!(report.contains("NOT CHECKED attachments"));
    fixture.rename("kept", "outbox");
    sound(&fixture);
}

/// Edits, deletions, files that they withdraw and what members have read.
fn changed_messages(fixture: &Fixture, db: &Database) {
    let gone = |row: &Document| row.contains_key("deletedAt");
    let edited = |row: &Document| row.contains_key("editedAt");
    let kind = |name: &'static str| move |row: &Document| row.get_str("kind") == Ok(name);

    // A later version may keep the time at which a deleted message was written.
    // Its receipt knows the day.
    let messages = db.collection::<Document>("messages");
    let time = |millis: i64| {
        let time = doc! {"$set":{"createdAt":DateTime::from_millis(millis)}};
        let changed = messages.update_many(doc! {"deletedAt":{"$exists":true}}, time);
        assert_eq!(changed.run().checked().matched_count, 2);
    };
    let days = |by: i64| DateTime::now().timestamp_millis() + by * 86_400_000;
    let kept = messages.find_one(doc! {"deletedAt":{"$exists":true}});
    let kept = kept.run().checked().unwrap();
    let day = db.collection::<Document>("nonces");
    let day = day
        .find_one(
            doc! {"_id.channel":kept.get_document("_id").unwrap().get_str("channel").unwrap(),
            "bucket":{"$exists":true}},
        )
        .run()
        .checked()
        .unwrap();
    time(day.get_i64("bucket").unwrap() * 86_400_000);
    sound(fixture);
    time(days(-3));
    damaged(
        fixture,
        "messages: messages that differ from their receipt: 2",
    );
    let unknown = doc! {"$unset":{"createdAt":""}};
    messages
        .update_many(doc! {"deletedAt":{"$exists":true}}, unknown)
        .run()
        .checked();
    sound(fixture);

    let text = "messages: messages that differ from their last edit: 1";
    spoil_each(fixture, db, "messages", text, edited, |row| {
        row.insert("content", "another text");
    });
    spoil_each(fixture, db, "nonces", text, kind("edit"), |row| {
        row.insert("hash", hash("x"));
    });
    // An older copy of a message that was deleted since.
    let back = "messages: deleted messages that exist again";
    spoil_each(fixture, db, "messages", back, gone, |row| {
        let id = row.get("_id").cloned();
        *row = doc! {"_id":id,"author":member('c'),"content":CONTENT,"createdAt":DateTime::now()};
    });
    // The first message of a channel that has more.
    let gap = "messages: channels with a gap between messages: 1";
    spoil(fixture, db, "messages", gap, |rows| {
        rows.remove(0);
    });
    let deletion = "nonces: deletions without a receipt: 1";
    spoil(fixture, db, "nonces", deletion, |rows| {
        let place = rows.iter().position(kind("delete")).unwrap();
        rows.remove(place);
    });
    // The hash of a deleted text would confirm a guess at it.
    let still = "nonces: receipts that still describe a deleted message: 1";
    let bare = |row: &Document| !row.contains_key("kind") && !row.contains_key("hash");
    spoil_each(fixture, db, "nonces", still, bare, |row| {
        row.insert("hash", hash("x"));
    });
    let moderator = "audit: deletions by a moderator that are missing or differ: 1";
    let deleted = |row: &Document| row.get_str("event") == Ok("message_deleted");
    for field in ["actor", "target"] {
        spoil_each(fixture, db, "audit", moderator, deleted, |row| {
            row.insert(field, member('e'));
        });
    }
    let log = "message_changes: channels with a gap between changes: 1";
    spoil(fixture, db, "message_changes", log, |rows| {
        rows.remove(0);
    });
    let log = "message_changes: deletions that are missing or not the last";
    spoil_each(fixture, db, "message_changes", log, kind("delete"), |row| {
        row.insert("kind", "update");
    });

    // Files that a deletion withdrew, and who may open the others.
    let withdrawn = |row: &Document| row.get_bool("revoked") == Ok(true);
    let receipt = "attachment_nonces: receipts of withdrawn files: 1";
    let uploads = db.collection::<Document>("attachments");
    let file = uploads.find_one(doc! {"revoked":true}).run().checked();
    let file = file.unwrap().get_document("_id").unwrap().clone();
    let file = file.get_str("attachment").unwrap().to_owned();
    spoil(fixture, db, "attachment_nonces", receipt, |rows| {
        rows[0].insert("attachment", &file);
    });
    spoil_each(
        fixture,
        db,
        "attachments",
        "attachments: rows that the worker cannot read: 1",
        withdrawn,
        |row| {
            row.insert("filename", 1);
        },
    );
    let state = |name: &'static str| move |row: &Document| row.get_str("state") == Ok(name);
    let open = "attachments: open files that no message shows: 1";
    spoil_each(fixture, db, "attachments", open, state("pending"), |row| {
        row.insert("state", "attached");
    });
    // As an older worker leaves them, until the next --upgrade.
    let attached = doc! {"state":"attached"};
    let closed = uploads.update_many(attached, doc! {"$unset":{"state":""}});
    assert_eq!(closed.run().checked().modified_count, 2);
    let note = "Note attachments: files that only their uploader can open until --upgrade runs";
    assert!(sound(fixture).contains(note));
    super::upgrade::upgrade(fixture);
    assert!(!sound(fixture).contains(note));

    let bob =
        |row: &Document| row.get_document("_id").unwrap().get_str("member") == Ok(&member('b'));
    let unwritten = "messages: messages that were read and are missing: 1";
    spoil_each(fixture, db, "read_states", unwritten, bob, |row| {
        let channels = row.get_document_mut("channels").unwrap();
        let general = channels.get_document_mut("general").unwrap();
        general.insert("read", 99_i64);
    });
    let older = "members: members older than what they have read: 1";
    spoil_each(fixture, db, "read_states", older, bob, |row| {
        row.insert("generation", 9_i64);
    });
    let left = "read_states: what someone read who has left";
    let others = |row: &Document| !bob(row);
    spoil_each(fixture, db, "read_states", left, others, |row| {
        row.insert("revision", 1_i64);
    });

    // Saved settings and channels.
    let older = "community_settings: settings older than the audit history: 1";
    spoil(fixture, db, "community_settings", older, |rows| {
        rows[0].insert("revision", 0_i64);
    });
    let settings = db.collection::<Document>("community_settings");
    let name = |name: &str| {
        let named = settings.update_one(doc! {}, doc! {"$set":{"name":name}});
        assert_eq!(named.run().checked().modified_count, 1);
    };
    name("By hand");
    assert!(sound(fixture).contains("Note community_settings: values that differ from the last"));
    name("Re\u{202e}tro");
    assert!(sound(fixture).contains("Note community_settings: values that clients cannot show"));
    name("Retro Games");
    assert!(!sound(fixture).contains("community_settings"));
    spoil(
        fixture,
        db,
        "role_config",
        "role_config: channels that are missing: 1",
        |rows| {
            let channels = rows[0].get_array_mut("channels").unwrap();
            channels.pop();
        },
    );
    spoil(
        fixture,
        db,
        "channel_tombstones",
        "channel_tombstones: removed channels that are missing: 1",
        Vec::clear,
    );
}

/// Earlier workers stored less. The worker still accepts that, so it is no
/// damage, but the same shape elsewhere is.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn older_data_is_not_damage() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    let db = fixture.database();
    let [ann, bob] = ['a', 'b'].map(member);
    let mut without_files = command(&fixture);
    without_files.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    let mut port = Port::spawn(without_files);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    };
    send(proof(&ann, "ann", Some(0)));
    send(proof(&bob, "bob", Some(0)));

    // Before #161, a removed channel left nothing behind.
    let channel = |id: &str, position: i64| {
        json!({"id":id,"name":id,"type":"text","parentId":null,"position":position,
        "topic":null,"slowmode":0,"overwrites":[]})
    };
    let in_old = |nonce: &str| {
        let mut message = post("ann", CONTENT);
        message["channel"] = json!("old");
        message["nonce"] = json!(nonce);
        message
    };
    let catalog = json!([channel("general", 0), channel("old", 1)]);
    send(replace_channels("ann", 0, catalog.clone()));
    send(in_old("first"));
    send(replace_channels("ann", 1, json!([channel("general", 0)])));
    let removed = db.collection::<Document>("channel_tombstones");
    removed.delete_many(doc! {}).run().checked();
    let channel_note = "Note messages: older data, removed channels without a record of it: 1";
    assert!(sound(&fixture).contains(channel_note));

    // Before #173, an upload had no receipt. It was in the database, under the
    // SHA-256 of its content.
    let mut upload = |data: &str| {
        let upload =
            attachment_upload("ann", "general", &test_nonce(), "a.txt", "text/plain", data);
        let reply = port.send(upload);
        assert_eq!(reply["ok"], true, "{reply}");
        reply["attachment"]["id"].clone()
    };
    let receipts = db.collection::<Document>("attachment_nonces");
    let forget = |file: &Value| {
        let lost = receipts.delete_one(doc! {"attachment":file.as_str().unwrap()});
        assert_eq!(lost.run().checked().deleted_count, 1);
    };
    let old = ["YQ==", "Yg==", "Yw=="].map(|data| name_by_content(&db, &upload(data)));
    forget(&old[1]);
    forget(&old[2]);
    let upload_note = "Note attachments: older data, uploads without a receipt: ";
    let report = sound(&fixture);
    // The first one has a receipt, because a worker from #173 to #265 added it
    // when it saw the same request again. The later ones are no newer for that.
    assert!(report.contains(&format!("{upload_note}2")) && report.contains(channel_note));
    // Every upload with an ID of its own has one, and so has each later upload.
    let own = upload("ZA==");
    assert!(sound(&fixture).contains(&format!("{upload_note}2")));
    let late = name_by_content(&db, &upload("ZQ=="));
    sound(&fixture);
    let kept = receipts.find(doc! {}).run().checked();
    let kept: Vec<_> = kept.map(Checked::checked).collect();
    for file in [&own, &late] {
        forget(file);
        damaged(&fixture, "attachment_nonces: uploads without a receipt: 1");
        receipts.delete_many(doc! {}).run().checked();
        receipts.insert_many(&kept).run().checked();
    }
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    };

    // Before #207, timeouts started again from zero when a member came back.
    send(apply_timeout("ann", &bob, 1, 3600, "one"));
    send(kick("ann", &bob, 1, "kick"));
    send(proof(&bob, "bob-2", Some(2)));
    send(apply_timeout("ann", &bob, 3, 3600, "two"));
    let restart = |revision: i64| {
        for (name, filter) in [
            (
                "audit",
                doc! {"event":"timeout_applied","targetGeneration":3_i64},
            ),
            ("member_timeouts", doc! {}),
        ] {
            db.collection::<Document>(name)
                .update_one(filter, doc! {"$set":{"revision":revision}})
                .run()
                .checked();
        }
    };
    assert!(!sound(&fixture).contains("timeouts numbered"));
    restart(0);
    let timeout_note =
        "Note member_timeouts: older data, timeouts numbered from zero after joining again: 1";
    assert!(sound(&fixture).contains(timeout_note));
    restart(2);
    damaged(&fixture, "audit: timeouts that are missing: 1");
    restart(1);

    // Uploads are newer than the record of a removed channel, so a message that
    // was posted after one cannot be that old.
    send(replace_channels("ann", 2, catalog));
    send(in_old("second"));
    sound(&fixture);
    send(replace_channels("ann", 3, json!([channel("general", 0)])));
    sound(&fixture);
    removed.delete_many(doc! {}).run().checked();
    damaged(&fixture, "messages: messages in an unknown channel: 2");
}
