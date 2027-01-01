//! The word index for message search: rows that change with their message, and
//! the upgrade that fills it for a community from before it.
use super::message_actions::{
    community, delete, edit, repeated, reply, row as message, say, sent, ANN, BOB,
};
use super::upgrade::upgrade;
use super::*;
use mongodb::sync::Collection;

const SEARCH: &str = "message_search";
const RECOMMENDED: &str = "Run `intercord-mongo --upgrade`";
const WITHOUT: &str = "Note message_search: messages without their words, which --upgrade adds: ";
const LEFT: &str = "Note message_search: words without their message, which --upgrade removes: ";
const SLOW: &str = "Note message_search: an index that saves time is missing: 1";
const OPEN: &str = "Note message_search: the word index is not complete, run --upgrade: 1";

fn rows(db: &Database) -> Collection<Document> {
    db.collection(SEARCH)
}

fn id(channel: &str, seq: i64) -> Document {
    let mut id = key();
    id.insert("channel", channel);
    id.insert("seq", seq);
    id
}

fn found(db: &Database, channel: &str, seq: i64) -> Option<Document> {
    let rows = rows(db);
    rows.find_one(doc! {"_id":id(channel, seq)}).run().checked()
}

/// The row has exactly these words, and nothing else about the message.
#[track_caller]
fn indexed(db: &Database, channel: &str, seq: i64, author: &str, words: &[&str]) {
    let mut tokens = vec![format!("@{author}")];
    tokens.extend(words.iter().map(|word| (*word).to_owned()));
    let at = *message(db, channel, seq).get_datetime("createdAt").unwrap();
    let wanted = doc! {"_id":id(channel, seq), "at":at, "tokens":tokens};
    assert_eq!(found(db, channel, seq), Some(wanted));
}

fn all(db: &Database) -> Vec<Document> {
    let rows = rows(db).find(doc! {}).sort(doc! {"_id":1}).run().checked();
    rows.map(Checked::checked).collect()
}

/// What `--verify` says about the index. It never counts as damage.
#[track_caller]
fn notes(fixture: &Fixture) -> Vec<String> {
    let output = command(fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(output.stdout).unwrap();
    // 2 as long as other parts are not checked yet.
    assert!(matches!(output.status.code(), Some(0 | 2)), "{report}");
    assert!(!report.contains("PROBLEM"), "{report}");
    let lines = report.lines().filter(|line| line.contains(SEARCH));
    lines.map(str::to_owned).collect()
}

/// A community from before the index: neither the step nor the collection.
fn forget(db: &Database) {
    rows(db).drop().run().checked();
    let step = doc! {"_id.upgrade":"message-search"};
    let upgrades = db.collection::<Document>("upgrades");
    let gone = upgrades.delete_one(step).run().checked();
    assert_eq!(gone.deleted_count, 1);
}

/// Posts that are already stored with their receipts, but without their words.
fn seed(db: &Database, channel: &str, numbers: std::ops::RangeInclusive<i64>) {
    store(db, channel, numbers, |seq| format!("Old Canción {seq}"));
}

fn store(
    db: &Database,
    channel: &str,
    numbers: std::ops::RangeInclusive<i64>,
    text: impl Fn(i64) -> String,
) {
    let at = DateTime::from_millis(DateTime::now().timestamp_millis() - 3_600_000);
    let day = at.timestamp_millis().div_euclid(86_400_000);
    let (messages, nonces): (Vec<_>, Vec<_>) = numbers
        .map(|seq| {
            let content = text(seq);
            let mut nonce = key();
            nonce.extend(doc! {"channel":channel, "author":ANN, "nonce":format!("old-{seq}")});
            let hash = hex::encode(Sha256::digest(content.as_bytes()));
            (
                doc! {"_id":id(channel, seq), "author":ANN, "content":content, "createdAt":at,
                "messageId":seq.to_string(), "bucket":day},
                doc! {"_id":nonce, "seq":seq, "hash":hash, "messageId":seq.to_string(),
                "bucket":day},
            )
        })
        .unzip();
    let insert = |name: &str, rows: Vec<Document>| {
        let done = db.collection::<Document>(name).insert_many(rows).run();
        done.checked();
    };
    insert("messages", messages);
    insert("nonces", nonces);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_message_and_its_words_change_together() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let first = "¡Canción, CANCIÓN! ＡＢＣ 東京都 <@123>";
    sent(&mut port, say("ann", "general", "p1", first));
    let words = ["abc", "cancion", "京都", "東京"];
    indexed(&db, "general", 1, ANN, &words);
    repeated(&mut port, say("ann", "general", "p1", first));
    sent(&mut port, reply("bob", "general", "p2", "İyi", "msg-1"));
    indexed(&db, "general", 2, BOB, &["iyi"]);
    assert_eq!(all(&db).len(), 2);

    // Nothing of a refused write stays, whichever collection refuses it. The
    // receipt is the last row of each.
    let before = all(&db);
    for (at, commands) in [
        ("message_search", ["update", "delete"]),
        ("nonces", ["insert", "insert"]),
    ] {
        fixture.fail_commands(
            "alwaysOn",
            doc! {"failCommands":commands.to_vec(), "namespace":format!("intercord.{at}"),
            "errorCode":2},
        );
        for request in [
            say("ann", "general", "p3", "lost"),
            edit("ann", "general", "msg-1", "e1", "lost"),
            delete("ann", "general", "msg-1", "d1"),
        ] {
            port.reject(request, "unavailable");
        }
        fixture.fail_commands("off", doc! {});
        assert!(all(&db) == before, "{at}");
        assert_counts(&db, &[("messages", 2)]);
        assert_eq!(message(&db, "general", 1).get_str("content"), Ok(first));
    }

    // The words of the old text go with it, and those of a deleted one too.
    sent(&mut port, edit("ann", "general", "msg-1", "e1", "New text"));
    indexed(&db, "general", 1, ANN, &["new", "text"]);
    assert_eq!(
        port.send(delete("ann", "general", "msg-1", "d1"))["ok"],
        true
    );
    assert_eq!(found(&db, "general", 1), None);
    assert_eq!(all(&db), before[1..]);
    assert!(notes(&fixture).is_empty());
}

/// Every message has its row, and `--verify` has nothing to say.
#[track_caller]
fn complete(fixture: &Fixture, db: &Database, live: usize) {
    assert_eq!(notes(fixture), [""; 0]);
    assert_eq!(all(db).len(), live);
    check(fixture, true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_from_before_the_index_works_until_it_is_filled() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let port = community(&fixture);
    forget(&db);
    seed(&db, "general", 1..=10_000);
    set_counter(&db, COMMUNITY, 10_000);

    // Neither the check nor the worker asks for the upgrade first, and the
    // worker needs no new right to keep the rows of what is written now.
    assert!(advice(&fixture).contains(RECOMMENDED));
    assert_eq!(notes(&fixture), [&format!("{WITHOUT}10000"), OPEN]);
    fixture.grant(Some(super::two_communities::WORKER_RIGHTS));
    drop(port);
    let mut port = Port::start(&fixture);
    super::message_actions::sign_in(&mut port, "2");
    sent(&mut port, say("ann2", "general", "p1", "Before"));
    sent(&mut port, edit("ann2", "general", "msg-7", "e1", "Changed"));
    assert_eq!(
        port.send(delete("ann2", "general", "msg-8", "d1"))["ok"],
        true
    );
    fixture.grant(None);
    indexed(&db, "general", 10_001, ANN, &["before"]);
    indexed(&db, "general", 7, ANN, &["changed"]);
    assert_eq!(all(&db).len(), 2);
    let missing = format!("{WITHOUT}9998");
    assert_eq!(notes(&fixture), [SLOW, &missing, OPEN]);

    // It stops halfway. Everything goes on, and it is not called finished.
    fixture.fail_commands(
        doc! {"skip":3},
        doc! {"failCommands":["insert"], "namespace":"intercord.message_search", "errorCode":2},
    );
    let stopped = command(&fixture).arg("--upgrade").output().unwrap();
    fixture.fail_commands("off", doc! {});
    assert!(!stopped.status.success());
    let part = all(&db).len();
    assert!((3..10_000).contains(&part), "{part}");
    assert!(advice(&fixture).contains(RECOMMENDED));
    assert!(notes(&fixture).contains(&OPEN.to_owned()));
    sent(&mut port, edit("ann2", "general", "msg-9", "e2", "Halfway"));
    assert_eq!(
        port.send(delete("ann2", "general", "msg-10", "d2"))["ok"],
        true
    );

    // Another community in the same database is not its business.
    let mut other = id("general", 1);
    other.insert("community", "0194ad36-298f-7b7a-aee5-a860e50fef24");
    let other = doc! {"_id":other, "at":DateTime::now(), "tokens":["kept"]};
    rows(&db).insert_one(&other).run().checked();
    let began = std::time::Instant::now();
    upgrade(&fixture);
    println!("filled in {:?}", began.elapsed());
    let kept = rows(&db).delete_one(other).run().checked();
    assert_eq!(kept.deleted_count, 1);
    complete(&fixture, &db, 9_999);
    indexed(&db, "general", 1, ANN, &["1", "cancion", "old"]);
    indexed(&db, "general", 10_000, ANN, &["10000", "cancion", "old"]);
    indexed(&db, "general", 9, ANN, &["halfway"]);
    assert_eq!(found(&db, "general", 10), None);
    let indexes = rows(&db).list_index_names().run().checked();
    assert_eq!(indexes.len(), 2, "{indexes:?}");

    // Again, it changes nothing and leaves the counter alone.
    let (before, counter) = (all(&db), counter_next(&db));
    upgrade(&fixture);
    assert!(all(&db) == before);
    assert_eq!(counter_next(&db), counter);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_upgrade_repairs_what_an_older_worker_left() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    for n in 1..=4 {
        let text = format!("secret {n}");
        sent(&mut port, say("ann", "general", &format!("p{n}"), &text));
    }
    let before = all(&db);
    sent(&mut port, edit("ann", "general", "msg-1", "e1", "Edited"));
    assert_eq!(
        port.send(delete("ann", "general", "msg-2", "d1"))["ok"],
        true
    );
    // An older worker writes the same, except for the words.
    rows(&db).delete_many(doc! {}).run().checked();
    rows(&db).insert_many(&before[..3]).run().checked();
    let wrong = [format!("{WITHOUT}2"), format!("{LEFT}1")];
    let mut said = notes(&fixture);
    said.sort();
    assert_eq!(said, wrong);

    // This needs no more rights than the worker has.
    fixture.grant(Some(super::two_communities::WORKER_RIGHTS));
    upgrade(&fixture);
    fixture.grant(None);
    complete(&fixture, &db, 3);
    indexed(&db, "general", 1, ANN, &["edited"]);
    assert_eq!(found(&db, "general", 2), None);
    indexed(&db, "general", 4, ANN, &["4", "secret"]);
    // A lost collection comes back, also after the step has finished.
    let before = all(&db);
    rows(&db).drop().run().checked();
    assert!(advice(&fixture).contains(RECOMMENDED));
    upgrade(&fixture);
    complete(&fixture, &db, 3);
    assert!(all(&db) == before);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_message_that_changes_during_the_upgrade_keeps_the_right_words() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    // The upgrade has read the messages and waits before it writes their words.
    forget(&db);
    seed(&db, "general", 1..=20);
    set_counter(&db, COMMUNITY, 20);
    let change = |port: &mut Port, n: i64| {
        let (edited, deleted) = (format!("msg-{n}"), format!("msg-{}", n + 1));
        let nonce = |kind: &str| format!("{kind}{n}");
        sent(port, say("bob", "general", &nonce("p"), "During"));
        sent(port, edit("ann", "general", &edited, &nonce("e"), "During"));
        let gone = delete("ann", "general", &deleted, &nonce("d"));
        assert_eq!(port.send(gone)["ok"], true);
    };
    fixture.during("insert", || upgrade(&fixture), || change(&mut port, 1));
    complete(&fixture, &db, 20);
    indexed(&db, "general", 21, BOB, &["during"]);
    indexed(&db, "general", 1, ANN, &["during"]);
    assert_eq!(found(&db, "general", 2), None);

    // A deletion that found no words commits only after the upgrade has read.
    forget(&db);
    let gone = delete("ann", "general", "msg-3", "late");
    let reply = fixture.during("delete", || port.send(gone), || upgrade(&fixture));
    assert_eq!(reply["ok"], true, "{reply}");
    complete(&fixture, &db, 19);
    assert_eq!(found(&db, "general", 3), None);
}

/// A text of 2,000 characters without spaces, with a new word at each one.
fn long(seq: i64) -> String {
    let letters = (0..2_000).map(|n| 0x4e00 + ((seq * 7_919 + n * (n + 13)) % 20_000) as u32);
    letters.map(|n| char::from_u32(n).unwrap()).collect()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn long_texts_without_spaces_fit_into_a_small_cache() {
    // The test server has a cache of 0.25 GB, as in our host setup.
    let fixture = Fixture::create();
    let db = fixture.database();
    drop(community(&fixture));
    forget(&db);
    store(&db, "general", 1..=600, long);
    set_counter(&db, COMMUNITY, 600);
    upgrade(&fixture);
    complete(&fixture, &db, 600);
    let tokens = |row: &Document| row.get_array("tokens").unwrap().len();
    assert!(all(&db).iter().all(|row| tokens(row) > 1_800));

    // Rows without a message are as much work to remove.
    let left: Vec<_> = all(&db).split_off(100);
    for (name, field) in [("messages", "_id.seq"), ("nonces", "seq")] {
        let gone = doc! {"_id.channel":"general", field:{"$gt":100}};
        let rows = db.collection::<Document>(name);
        assert_eq!(rows.delete_many(gone).run().checked().deleted_count, 500);
    }
    assert_eq!(left.len(), 500);
    assert_eq!(notes(&fixture), [format!("{LEFT}500")]);
    upgrade(&fixture);
    complete(&fixture, &db, 100);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repair_that_stops_halfway_does_not_look_complete() {
    let fixture = Fixture::create();
    let db = fixture.database();
    drop(community(&fixture));
    seed(&db, "general", 1..=1_000);
    set_counter(&db, COMMUNITY, 1_000);
    upgrade(&fixture);
    let step = || {
        let steps = db.collection::<Document>("upgrades");
        let step = doc! {"_id.upgrade":"message-search"};
        steps.find_one(step).run().checked()
    };
    let finished = step();
    assert!(finished.is_some());
    // A run that finds nothing wrong leaves it alone.
    upgrade(&fixture);
    assert_eq!(step(), finished);

    // Many messages of an older worker, then a lost collection.
    for (lost, skip) in [(false, 2), (true, 0)] {
        if lost {
            rows(&db).drop().run().checked();
        } else {
            rows(&db).delete_many(doc! {}).run().checked();
        }
        fixture.fail_commands(
            doc! {"skip":skip},
            doc! {"failCommands":["insert"], "namespace":"intercord.message_search",
            "errorCode":2},
        );
        let stopped = command(&fixture).arg("--upgrade").output().unwrap();
        fixture.fail_commands("off", doc! {});
        assert!(!stopped.status.success());
        assert!(all(&db).len() < 1_000);
        assert_eq!(step(), None);
        assert!(advice(&fixture).contains(RECOMMENDED));
        assert!(notes(&fixture).contains(&OPEN.to_owned()));
        upgrade(&fixture);
        complete(&fixture, &db, 1_000);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_upgrade_finishes_in_a_busy_community() {
    use std::{
        sync::{
            atomic::{AtomicBool, Ordering},
            Mutex,
        },
        thread,
        time::{Duration, Instant},
    };
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    forget(&db);
    seed(&db, "general", 1..=5_000);
    set_counter(&db, COMMUNITY, 5_000);
    let stop = AtomicBool::new(false);
    // The busy members and Bob take turns. Only the upgrade may be in his way:
    // on a slow machine a write every 20 ms would always come between the read
    // and the write of a post, and it would run again until its time is over.
    let turn = Mutex::new(());
    let (took, writes) = thread::scope(|scope| {
        let busy = scope.spawn(|| {
            // Every write moves this counter. The limits of the worker would
            // not let so few members write this often.
            let counters = db.collection::<Document>("chat_counters");
            let mut writes = 0;
            while !stop.load(Ordering::Relaxed) {
                let one = doc! {"$inc":{"next":1_i64}};
                let mine = turn.lock().unwrap();
                counters.update_one(doc! {"_id":key()}, one).run().checked();
                drop(mine);
                writes += 1;
                thread::sleep(Duration::from_millis(20));
            }
            writes
        });
        let filling = scope.spawn(|| {
            let began = Instant::now();
            let output = command(&fixture).arg("--upgrade").output();
            stop.store(true, Ordering::Relaxed);
            assert!(output.unwrap().status.success());
            began.elapsed()
        });
        // Members notice nothing.
        for n in 0..8 {
            let text = say("bob", "general", &format!("p{n}"), "Busy");
            let _mine = turn.lock().unwrap();
            sent(&mut port, text);
        }
        (filling.join().unwrap(), busy.join().unwrap())
    });
    println!("filled in {took:?} beside {writes} writes");
    assert!(took < Duration::from_secs(60), "{took:?}");
    complete(&fixture, &db, 5_008);
}
