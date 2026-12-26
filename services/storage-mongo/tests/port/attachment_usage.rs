//! The space of a member and of the community.
use super::attachment_permission::{accepted, file_id, join, member, post_with, resume, upload_to};
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};

fn limited(fixture: &Fixture, member: &str, community: &str) -> Port {
    let mut cmd = command(fixture);
    cmd.env("INTERCORD_ATTACHMENT_MEMBER_BYTES", member)
        .env("INTERCORD_ATTACHMENT_COMMUNITY_BYTES", community);
    Port::start_configured(cmd, 8_388_608, 4)
}

fn bytes(size: usize, fill: u8) -> String {
    STANDARD.encode(vec![fill; size])
}

fn full(port: &mut Port, request: Value, of: &str) {
    assert_eq!(
        port.send(request),
        json!({"ok":false,"error":"storage_full","of":of})
    );
}

/// The totals of the community and then of each member, in order.
fn totals(db: &Database) -> Vec<(Option<String>, i64)> {
    let mut found: Vec<_> = db
        .collection::<Document>("attachment_usage")
        .find(doc! {"_id.community": COMMUNITY})
        .run()
        .checked()
        .map(|row| {
            let row = row.checked();
            let id = row.get_document("_id").unwrap();
            let member = id.get_str("member").ok().map(str::to_owned);
            (member, row.get_i64("bytes").unwrap())
        })
        .collect();
    found.sort();
    found
}

/// What the rows say, counted anew.
fn stored(db: &Database) -> i64 {
    db.collection::<Document>("attachments")
        .find(doc! {"_id.community": COMMUNITY})
        .run()
        .checked()
        .map(|row| row.checked().get_i64("size").unwrap())
        .sum()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn uploads_stop_at_the_limit_and_go_on_when_there_is_room() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let objects = || fs::read_dir(fixture.dir.join("objects")).unwrap().count();
    let mut port = limited(&fixture, "100", "150");
    for (letter, seed) in [('a', "owner"), ('b', "author"), ('c', "other")] {
        join(&mut port, &member(letter), seed);
    }
    let first = upload_to("author", "general", "first", &bytes(60, 1));
    let file = file_id(&accepted(&mut port, first.clone()));
    // The last byte fits, one more does not, and a refusal leaves no trace.
    let too_big = upload_to("author", "general", "second", &bytes(41, 2));
    full(&mut port, too_big.clone(), "member");
    assert_eq!((objects(), stored(&db)), (1, 60));
    assert_counts(&db, &[("attachments", 1), ("attachment_nonces", 1)]);
    accepted(
        &mut port,
        upload_to("author", "general", "third", &bytes(40, 3)),
    );

    // A retry adds nothing, also at the limit. The same bytes of someone else
    // count for them, so nobody learns that the file was there.
    assert_eq!(accepted(&mut port, first.clone())["replay"], true);
    let copy = upload_to("other", "general", "copy", &bytes(40, 3));
    accepted(&mut port, copy.clone());
    assert_eq!(objects(), 2);
    full(
        &mut port,
        upload_to("other", "general", "more", &bytes(11, 4)),
        "community",
    );
    accepted(
        &mut port,
        upload_to("other", "general", "last", &bytes(10, 4)),
    );
    let expected = [
        (None, 150),
        (Some(member('b')), 100),
        (Some(member('c')), 50),
    ];
    assert_eq!(totals(&db), expected);
    assert_eq!(stored(&db), 150);

    // The limit holds after a restart, and for a second worker.
    drop(port);
    let mut port = limited(&fixture, "100", "150");
    resume(&mut port, &member('b'), "author-again");
    let again = upload_to("author-again", "general", "second", &bytes(41, 2));
    full(&mut port, again.clone(), "member");
    // Posting does not free anything. Neither does setting a file aside, whose
    // bytes are still there, and it can come back at the limit.
    accepted(&mut port, post_with("author-again", "general", "m1", &file));
    let attachments = db.collection::<Document>("attachments");
    let third = doc! {"nonce": "third"};
    let set = |change: Document| {
        attachments
            .update_one(third.clone(), change)
            .run()
            .checked();
    };
    let old = DateTime::from_millis(DateTime::now().timestamp_millis() - 25 * 3_600_000);
    set(doc! {"$set": {"createdAt": old}});
    assert_eq!(port.send(json!({"op":"clean_up"}))["setAside"], 1);
    full(&mut port, again.clone(), "member");
    accepted(
        &mut port,
        upload_to("author-again", "general", "third", &bytes(40, 3)),
    );
    assert_eq!(totals(&db), expected);
    set(doc! {"$set": {"createdAt": old}});
    assert_eq!(port.send(json!({"op":"clean_up"}))["setAside"], 1);
    set(doc! {"$set": {"removeAfter": DateTime::now()}});
    assert_eq!(port.send(json!({"op":"clean_up"}))["removed"], 1);
    assert_eq!(totals(&db)[..2], [(None, 110), (Some(member('b')), 60)]);
    assert_eq!(stored(&db), 110);
    accepted(
        &mut port,
        upload_to("author-again", "general", "fits", &bytes(40, 5)),
    );
    assert_eq!(stored(&db), 150);

    // Zero is no limit, and a limit below what is stored removes nothing.
    drop(port);
    let mut port = limited(&fixture, "0", "0");
    resume(&mut port, &member('b'), "author-third");
    accepted(
        &mut port,
        upload_to("author-third", "general", "wide", &bytes(500, 6)),
    );
    drop(port);
    let mut port = limited(&fixture, "1", "1");
    resume(&mut port, &member('b'), "author-fourth");
    accepted(&mut port, attachment_get("author-fourth", &file));
    full(
        &mut port,
        upload_to("author-fourth", "general", "no", "AA=="),
        "member",
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn uploads_at_once_do_not_pass_the_limit_together() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut ports = [limited(&fixture, "100", "0"), limited(&fixture, "100", "0")];
    join(&mut ports[0], &member('a'), "owner");
    join(&mut ports[0], &member('b'), "one");
    resume(&mut ports[1], &member('b'), "two");
    let mut sizes = 0;
    for round in 0..8_u8 {
        let barrier = std::sync::Barrier::new(2);
        let replies = std::thread::scope(|scope| {
            let running: Vec<_> = ports
                .iter_mut()
                .zip(["one", "two"])
                .map(|(port, seed)| {
                    let barrier = &barrier;
                    let data = bytes(30, round * 2 + u8::from(seed == "two"));
                    let request = upload_to(seed, "general", &format!("{seed}-{round}"), &data);
                    scope.spawn(move || {
                        barrier.wait();
                        port.send(request)
                    })
                })
                .collect();
            running
                .into_iter()
                .map(|run| run.join().unwrap())
                .collect::<Vec<_>>()
        });
        for reply in replies {
            if reply["ok"] == true {
                sizes += 30;
            } else {
                assert_eq!(reply["error"], "storage_full", "{reply}");
            }
        }
    }
    assert_eq!((sizes, stored(&db)), (90, 90));
    assert_eq!(totals(&db), [(None, 90), (Some(member('b')), 90)]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_upgrade_counts_what_is_stored() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    for (letter, seed) in [('a', "owner"), ('b', "author"), ('c', "other")] {
        join(&mut port, &member(letter), seed);
    }
    for (seed, size) in [("author", 7), ("author", 9), ("other", 20)] {
        let nonce = format!("n{size}");
        accepted(
            &mut port,
            upload_to(seed, "general", &nonce, &bytes(size, 1)),
        );
    }
    let expected = [(None, 36), (Some(member('b')), 16), (Some(member('c')), 20)];
    assert_eq!(totals(&db), expected);
    drop(port);

    // A community from before, and later one whose totals went wrong, with a
    // total for someone who has nothing.
    let usage = db.collection::<Document>("attachment_usage");
    let other = doc! {"_id": {"origin":ORIGIN,"community":"other"}, "bytes": 5_i64};
    usage.drop().run().checked();
    db.collection::<Document>("upgrades")
        .delete_one(doc! {"_id.upgrade":"attachment-usage"})
        .run()
        .checked();
    check(&fixture, false);
    for damaged in [false, true] {
        if damaged {
            usage
                .update_many(doc! {}, doc! {"$set": {"bytes": 1_i64}})
                .run()
                .checked();
            let mut nobody = key();
            nobody.insert("member", member('d'));
            usage
                .insert_many([doc! {"_id": nobody, "bytes": 99_i64}, other.clone()])
                .run()
                .checked();
        }
        assert!(command(&fixture)
            .arg("--upgrade")
            .output()
            .unwrap()
            .status
            .success());
        check(&fixture, true);
        assert_eq!(totals(&db)[..3], expected);
    }
    assert_eq!(totals(&db)[3], (Some(member('d')), 0));
    let left = usage
        .find_one(doc! {"_id.community": "other"})
        .run()
        .checked();
    assert_eq!(left, Some(other));
}

/// As after an upload by an older worker, which does not count.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_total_that_is_too_small_does_not_go_below_zero() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = limited(&fixture, "100", "150");
    join(&mut port, &member('a'), "owner");
    accepted(
        &mut port,
        upload_to("owner", "general", "first", &bytes(60, 1)),
    );
    db.collection::<Document>("attachment_usage")
        .update_many(doc! {}, doc! {"$set": {"bytes": 1_i64}})
        .run()
        .checked();
    db.collection::<Document>("attachments")
        .update_many(
            doc! {},
            doc! {"$set": {"revoked": true, "removeAfter": DateTime::now()}},
        )
        .run()
        .checked();
    assert_eq!(port.send(json!({"op":"clean_up"}))["removed"], 1);
    assert_eq!(totals(&db), [(None, 1), (Some(member('a')), 1)]);
    // A total below zero would refuse this as damaged.
    accepted(
        &mut port,
        upload_to("owner", "general", "second", &bytes(60, 2)),
    );
}
