//! `intercord-mongo --verify` against a real server: a community with a row in
//! every collection is sound, also while it is in use, and each kind of damage
//! to it is found.
use super::{two_communities::keep_proofs, *};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::Bson;
use std::{os::unix::fs::PermissionsExt, path::PathBuf, process::Output, sync::atomic};

const CONTENT: &str = "a private message";
/// The least that `--verify` needs.
const RIGHTS: &[&str] = &["find", "listCollections", "listIndexes"];

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

/// A community with a row in every collection, and with each way to change one.
/// Ann made it, Bob owns it now, Dan was kicked and Eve left.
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
    // directory for files.
    let mut without_files = command(fixture);
    without_files.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    let mut port = Port::spawn(without_files);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    send(proof(&ann, "early", Some(0)));
    let inline = attachment_upload("early", "general", "f0", "a.txt", "text/plain", "YQ==");
    let inline = send(inline)["attachment"]["id"].clone();
    drop(port);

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

    // The same file twice: once named by its content and once by its upload.
    let file = attachment_upload("bob", "general", "f1", "b.txt", "text/plain", "aGVsbG8=");
    let file = send(file)["attachment"]["id"].clone();
    let mut scoped = attachment_upload("cara", "general", "f1", "c.txt", "text/plain", "aGVsbG8=");
    scoped["scoped"] = json!(true);
    send(scoped);
    send(post("ann", CONTENT));
    for (seed, file) in [("bob", file), ("ann", inline)] {
        let mut with_file = post(seed, "");
        with_file["nonce"] = json!("with-file");
        with_file["attachments"] = json!([file]);
        send(with_file);
    }

    let thread = send(forum_post("ann", "help", "t1", "A bug", &["bug"], CONTENT));
    let thread = thread["thread"]["id"].as_str().unwrap().to_owned();
    send(forum_reply("bob", &thread, "r1", CONTENT));
    send(forum_reply("cara", &thread, "r2", CONTENT));
    send(forum_update("ann", &thread, "u1", Some(true), None, None));
    send(forum_update("ann", &thread, "u2", None, Some(true), None));
    send(forum_post_visibility(
        "bob",
        "help",
        "t2",
        "Private",
        &["bug"],
        CONTENT,
        "private",
    ));

    send(apply_timeout("ann", &dan, 1, 3600, "first"));
    send(apply_timeout("ann", &dan, 1, 7200, "second"));
    send(kick("ann", &dan, 1, "kick"));
    for seed in ["bob", "cara"] {
        send(json!({"op":"consent_ownership","session":hash(seed),"revision":0}));
    }
    send(
        json!({"op":"transfer_ownership","session":hash("ann"),"target":bob,
        "target_generation":1,"revision":0}),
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
        "m_a", "m_b", "m_c", "m_d", "m_e", CONTENT, "general", "Retro", ".txt", "0194",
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
    assert!(after != before, "{problem}: nothing changed");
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
    assert!(sound(&fixture).starts_with("Checked 4 rows and 0 attachment files."));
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

    // Every write is seen whole or not at all.
    let done = atomic::AtomicBool::new(false);
    let written = std::thread::scope(|scope| {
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
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn each_kind_of_damage_is_found() {
    let mut fixture = Fixture::create();
    drop(populate(&fixture));
    let db = fixture.database();
    sound(&fixture);

    // A row that the worker cannot read, and a collection that lost its rows.
    // Nothing else records proofs, consents or unused invites.
    for collection in collections().iter().map(|collection| collection.name) {
        let unreadable = format!("{collection}: rows that the worker cannot read: 1\n");
        spoil(&fixture, &db, collection, &unreadable, |rows| {
            rows[0].insert("extra", 1);
        });
        let unrecorded = ["proofs", "ownership_consents", "invites"];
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
            // one cannot be told apart.
            if unrecorded.contains(&collection) || found.unwrap().get_str("event") == Ok("roles") {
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
    for (collection, problem, field, value) in [
        (
            "policies",
            "audit: joins that are missing",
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
            // Two receipts for one message, with the second message unanswered.
            ("nonces", "seq") => spoil(&fixture, &db, collection, problem, |rows| {
                let (mut copy, last) = (rows[0].clone(), rows.len() - 1);
                let mut id = copy.get_document("_id").unwrap().clone();
                id.insert("nonce", "another");
                copy.insert("_id", id);
                rows[last] = copy;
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
    assert_eq!(blind.status.code(), Some(1));
    assert!(String::from_utf8(blind.stdout)
        .unwrap()
        .contains("were not checked"));

    // Collections and indexes.
    let mut id = key();
    id.insert("poll", "p1");
    let polls = db.collection::<Document>("polls");
    polls
        .insert_one(doc! {"_id":{"origin":"https://other.test"}})
        .run()
        .checked();
    sound(&fixture);
    polls.insert_one(doc! {"_id":id}).run().checked();
    damaged(&fixture, "other collections: collections with rows");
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
