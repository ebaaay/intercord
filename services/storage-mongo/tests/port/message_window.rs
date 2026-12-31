//! A page around one message, and reading on from it towards both ends.
use super::{
    directory,
    invites::during,
    message_actions::{
        community, delete, edit, forget_limits, ids, moderators, page, reply, say, sent, sign_in,
        ANN, BOB,
    },
    polls::{poll, vote},
    *,
};

fn window(seed: &str, from: Value, limit: i64) -> Value {
    json!({"op":"message_window","session":hash(seed),"channel":"general","from":from,"limit":limit})
}

fn around(seq: i64, limit: i64) -> Value {
    window("bob", json!({"around":format!("msg-{seq}")}), limit)
}

fn after(seq: i64, limit: i64) -> Value {
    window("bob", json!({"after":seq}), limit)
}

fn before(seq: i64) -> Value {
    let mut request = page("bob", "general");
    request["before"] = json!(seq);
    request
}

/// Messages 1 to `count` in "general", without those in `gone`.
fn fill(fixture: &Fixture, count: i64, gone: impl Fn(i64) -> bool) {
    fixture.skip_final_check("it adds messages by hand");
    let now = DateTime::now().timestamp_millis();
    let rows = (1..=count).map(|seq| {
        let mut id = key();
        id.insert("channel", "general");
        id.insert("seq", seq);
        let at = DateTime::from_millis(now - 100_000_000 + seq);
        if gone(seq) {
            return doc! {"_id":id, "deletedAt":at, "createdAt":at};
        }
        doc! {"_id":id, "author":ANN, "content":format!("text {seq}"), "createdAt":at}
    });
    let messages = fixture.database().collection::<Document>("messages");
    messages.insert_many(rows).run().checked();
}

fn numbers(reply: &Value) -> Vec<i64> {
    ids(&reply["messages"])
        .iter()
        .map(|id| id[4..].parse().unwrap())
        .collect()
}

fn rows(reply: &Value) -> Vec<Value> {
    reply["messages"].as_array().unwrap().clone()
}

/// The whole channel, read with the pages that existed before.
fn plain(port: &mut Port) -> Vec<Value> {
    let mut reply = port.send(page("bob", "general"));
    let mut all = rows(&reply);
    while let Some(next) = reply["nextBefore"].as_i64() {
        reply = port.send(before(next));
        all.splice(0..0, rows(&reply));
    }
    all
}

/// Read on from a page around a message until both ends. `between` runs before
/// each further page.
fn walk(port: &mut Port, start: &Value, limit: i64, mut between: impl FnMut()) -> Vec<Value> {
    assert_eq!(start["ok"], true, "{start}");
    let mut all = rows(start);
    let (mut older, mut newer) = (start["nextBefore"].as_i64(), start["nextAfter"].as_i64());
    while older.is_some() || newer.is_some() {
        if let Some(next) = older {
            between();
            let reply = port.send(before(next));
            assert!(reply.get("nextAfter").is_none());
            older = reply["nextBefore"].as_i64();
            all.splice(0..0, rows(&reply));
        }
        if let Some(next) = newer {
            between();
            let reply = port.send(after(next, limit));
            assert!(reply.get("nextBefore").is_none());
            assert!(rows(&reply).len() <= limit as usize);
            newer = reply["nextAfter"].as_i64();
            all.extend(rows(&reply));
        }
    }
    all
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn windows_and_both_walks_equal_the_plain_pages() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    fill(&fixture, 130, |seq| seq % 7 == 0 || (60..75).contains(&seq));
    let all = plain(&mut port);
    let every: Vec<i64> = (1..=130)
        .filter(|seq| seq % 7 != 0 && !(60..75).contains(seq))
        .collect();
    assert_eq!(numbers(&json!({"messages":all})), every);
    for center in [1, 2, 20, 59, 75, 100, 129, 130] {
        let at = every.iter().position(|seq| *seq == center).unwrap();
        for limit in [1, 2, 3, 10, 49, 50] {
            let reply = port.send(around(center, limit));
            let found = numbers(&reply);
            let first = every.iter().position(|seq| *seq == found[0]).unwrap();
            let end = first + found.len();
            let (left, right) = (at - first, end - 1 - at);
            let case = format!("around {center}, limit {limit}: {found:?}");
            assert_eq!(rows(&reply), all[first..end], "{case}");
            assert_eq!(found.len() as i64, limit, "{case}");
            assert!((first..end).contains(&at), "{case}");
            let (older, newer) = (first > 0, end < every.len());
            assert_eq!(reply["nextBefore"], json!(older.then_some(found[0])));
            assert_eq!(reply["nextAfter"], json!(newer.then(|| every[end - 1])));
            // Only an end of the channel moves the message out of the middle.
            if older && newer {
                assert!(left == right || left == right + 1, "{case}");
            }
            if limit != 1 {
                assert_eq!(walk(&mut port, &reply, limit, || ()), all, "{case}");
            }
        }
    }
    // A cursor may belong to a message that was deleted since.
    assert_eq!(numbers(&port.send(after(63, 3))), [75, 76, 78]);
    let end = port.send(after(130, 50));
    assert_eq!(
        (&end["messages"], &end["nextAfter"]),
        (&json!([]), &Value::Null)
    );
    assert!(rows(&port.send(after(i64::MAX, 50))).is_empty());

    // A channel smaller than the page is all there.
    sent(&mut port, say("ann", "other", "o1", "one"));
    sent(&mut port, say("ann", "other", "o2", "two"));
    let mut small = around(1, 50);
    small["channel"] = json!("other");
    let small = port.send(small);
    assert_eq!(numbers(&small), [1, 2]);
    assert_eq!(
        (&small["nextBefore"], &small["nextAfter"]),
        (&Value::Null, &Value::Null)
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_window_shows_the_same_extras_and_changes_as_a_page() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    for n in 1..=4 {
        sent(&mut port, say("ann", "general", &format!("p{n}"), "text"));
    }
    sent(&mut port, reply("bob", "general", "r1", "answer", "msg-2"));
    let mut named = reply("bob", "general", "r2", "named", "msg-3");
    named["mentionAuthor"] = json!(true);
    sent(&mut port, named);
    sent(&mut port, edit("ann", "general", "msg-1", "e1", "edited"));
    assert_eq!(
        port.send(delete("ann", "general", "msg-2", "d1"))["ok"],
        true
    );
    let react = json!({"op":"react","session":hash("bob"),"channel":"general",
        "message":"msg-3","emoji":"👍","reacted":true});
    assert_eq!(port.send(react)["ok"], true);
    let pin = json!({"op":"pin","session":hash("owner"),"channel":"general",
        "message":"msg-4","pinned":true});
    assert_eq!(port.send(pin)["ok"], true);

    let asked = sent(
        &mut port,
        poll("owner", "general", &test_nonce(), &["Yes", "No"]),
    );
    assert_eq!(asked["id"], "msg-7");
    assert_eq!(port.send(vote("bob", "msg-7", &[1]))["ok"], true);

    let extras = json!({"with":["reactions","pins","mentions","polls"], "since":"0"});
    for fields in [json!({}), json!({"since":"0"}), extras] {
        let ask = |mut request: Value| {
            let fields = fields.as_object().unwrap().clone();
            request.as_object_mut().unwrap().extend(fields);
            request
        };
        let mut expected = port.send(ask(page("bob", "general")));
        expected["nextAfter"] = Value::Null;
        let polls = fields.get("with").is_some();
        assert_eq!(expected["messages"][5].get("poll").is_some(), polls);
        assert_eq!(expected.get("canPoll").is_some(), polls);
        assert_eq!(port.send(ask(around(3, 50))), expected);
        expected.as_object_mut().unwrap().remove("nextBefore");
        let later = port.send(ask(after(1, 50)));
        let first = expected["messages"].as_array_mut().unwrap().remove(0);
        assert_eq!(first["id"], "msg-1");
        assert_eq!(rows(&later).len(), 5);
        assert_eq!(later, expected);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_message_that_cannot_be_shown_has_one_answer() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "one"));
    sent(&mut port, say("ann", "general", "p2", "two"));
    for n in 1..=4 {
        sent(
            &mut port,
            say("bob", "other", &format!("o{n}"), "elsewhere"),
        );
    }
    assert_eq!(
        port.send(delete("ann", "general", "msg-2", "d1"))["ok"],
        true
    );
    // Deleted, only in another channel, and never there. Not even a moderator
    // or the author learns which.
    for seq in [2, 4, 5, i64::MAX] {
        for seed in ["owner", "ann", "bob"] {
            let mut request = around(seq, 50);
            request["session"] = json!(hash(seed));
            request["since"] = json!("0");
            port.reject(request, "not_found");
        }
    }

    for (field, bad) in [
        ("limit", json!(0)),
        ("limit", json!(51)),
        ("limit", json!(-1)),
        ("limit", json!("5")),
        ("limit", Value::Null),
        ("from", json!({})),
        ("from", Value::Null),
        ("from", json!("msg-1")),
        ("from", json!({"around":"msg-1","after":1})),
        ("from", json!({"around":1})),
        ("from", json!({"around":"msg-0"})),
        ("from", json!({"around":"msg-01"})),
        ("from", json!({"around":"msg-9223372036854775808"})),
        ("from", json!({"after":0})),
        ("from", json!({"after":-1})),
        ("from", json!({"after":"msg-1"})),
        ("from", json!({"before":5})),
        ("before", json!(5)),
        ("since", Value::Null),
        ("with", json!([])),
        ("with", json!(["files"])),
        ("channel", json!("gen eral")),
    ] {
        let mut request = around(1, 50);
        request[field] = bad;
        port.reject(request, "invalid");
    }

    // A hidden channel and one that does not exist answer the same, whatever the
    // message.
    let mut hide = moderators("owner", 1, &[BOB], 1 << 13, json!([]));
    hide["channels"][1]["overwrites"] = json!([{"type":"role","id":"everyone",
        "generation":null,"allow":"0","deny":(1 << 10).to_string()}]);
    let mut there = around(1, 50);
    there["channel"] = json!("other");
    assert_eq!(numbers(&port.send(there)), [1, 2, 3, 4]);
    assert_eq!(port.send(hide)["ok"], true);
    for channel in ["other", "missing"] {
        for request in [around(1, 50), around(99, 50), after(1, 50)] {
            let mut request = request;
            request["channel"] = json!(channel);
            port.reject(request, "denied");
        }
    }
    let mut stranger = around(1, 50);
    stranger["session"] = json!(hash("nobody"));
    port.reject(stranger, "unauthorized");
}

/// Whatever others post and delete between two pages, a message that stays is
/// there once, and nothing is there twice.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn walks_miss_and_repeat_nothing_while_others_write() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    fill(&fixture, 200, |_| false);
    let start = port.send(around(100, 10));
    assert_eq!(numbers(&start), (95..=104).collect::<Vec<_>>());
    // The messages that the cursors name, others that the reader already has,
    // and some that it has yet to read.
    let mut doomed = vec![95, 104, 45, 105, 1, 200, 115, 46, 114, 150, 94, 124].into_iter();
    let (mut gone, mut posted, mut step) = (vec![], vec![], 0);
    let seen = walk(&mut port, &start, 10, || {
        forget_limits(&db);
        for seq in doomed.by_ref().take(2) {
            let request = delete(
                "ann-2",
                "general",
                &format!("msg-{seq}"),
                &format!("w{seq}"),
            );
            assert_eq!(other.send(request)["ok"], true);
            gone.push(seq);
        }
        step += 1;
        if step <= 8 {
            let post = say("bob-2", "general", &format!("new{step}"), "new");
            posted.push(sent(&mut other, post)["id"].clone());
        }
    });
    assert_eq!((gone.len(), posted.len()), (12, 8));
    let seen = numbers(&json!({"messages":seen}));
    assert!(seen.windows(2).all(|pair| pair[0] < pair[1]), "{seen:?}");
    let stayed: Vec<i64> = (1..=208).filter(|seq| !gone.contains(seq)).collect();
    let kept: Vec<i64> = seen
        .iter()
        .copied()
        .filter(|seq| !gone.contains(seq))
        .collect();
    assert_eq!(kept, stayed);
    // Deleted before the reader came there.
    for seq in [105, 1, 200, 150] {
        assert!(!seen.contains(&seq), "msg-{seq}");
    }
}

/// The message, its two sides and the changes are read one after another. They
/// still show one moment.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_window_is_one_snapshot() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    for n in 1..=5 {
        sent(&mut port, say("ann", "general", &format!("p{n}"), "text"));
    }
    let mut request = around(3, 3);
    request["since"] = json!("0");
    let expected = port.send(request.clone());
    assert_eq!(numbers(&expected), [2, 3, 4]);
    let held = request.clone();
    let during = during(&fixture, "find", "messages", &mut port, held, || {
        for seq in [2, 3, 4] {
            let gone = delete(
                "ann-2",
                "general",
                &format!("msg-{seq}"),
                &format!("s{seq}"),
            );
            assert_eq!(other.send(gone)["ok"], true);
        }
    });
    assert_eq!(during, expected);
    port.reject(request, "not_found");
}

/// A page that is too large loses messages on both sides alike, and the walks go
/// on from there without a gap.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_shortened_window_keeps_the_middle_and_the_walks_lose_nothing() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let gone = |seq: i64| seq % 11 == 0;
    fill(&fixture, 130, gone);
    // The longest text, four files and 255 mentions make each about 26 KB.
    let files: Vec<_> = (0..4)
        .map(|n| {
            doc! {"id":format!("att-{n:064}"), "filename":"🟩".repeat(255),
            "contentType":"🟩".repeat(128), "size":1_i64, "sha256":"f".repeat(64)}
        })
        .collect();
    let long = doc! {"$set":{"content":"🟩".repeat(2_000), "attachments":files}};
    let messages = db.collection::<Document>("messages");
    let live = doc! {"author":{"$exists":true}};
    messages.update_many(live, long).run().checked();
    directory::fill(&db, 252);
    let members = db.collection::<Document>("members").find(doc! {}).run();
    let members: Vec<String> = members
        .checked()
        .map(|row| {
            let row = row.checked();
            let id = row.get_document("_id").unwrap();
            id.get_str("member").unwrap().to_owned()
        })
        .collect();
    let rows = (1..=130).filter(|seq| !gone(*seq)).map(|seq| {
        let mut id = key();
        id.insert("channel", "general");
        id.insert("seq", seq);
        doc! {"_id":id, "author":ANN, "targets":&members}
    });
    let mentions = db.collection::<Document>("message_mentions");
    mentions.insert_many(rows).run().checked();

    let with = |mut request: Value| {
        request["with"] = json!(["mentions"]);
        request
    };
    let every: Vec<i64> = (1..=130).filter(|seq| !gone(*seq)).collect();
    let start = port.send(with(around(61, 50)));
    let mut all = numbers(&start);
    assert!((20..50).contains(&all.len()), "{all:?}");
    let at = all.iter().position(|seq| *seq == 61).unwrap();
    assert!((0..=1).contains(&(at as i64 - (all.len() - 1 - at) as i64)));
    let (mut older, mut newer) = (start["nextBefore"].as_i64(), start["nextAfter"].as_i64());
    assert_eq!((older, newer), (all.first().copied(), all.last().copied()));
    while let Some(next) = older {
        let reply = port.send(with(before(next)));
        all.splice(0..0, numbers(&reply));
        older = reply["nextBefore"].as_i64();
    }
    while let Some(next) = newer {
        let reply = port.send(with(after(next, 50)));
        let found = numbers(&reply);
        assert!(found.len() < 50);
        newer = reply["nextAfter"].as_i64();
        all.extend(found);
    }
    assert_eq!(all, every);
}

/// With the index, a page reads no more than its limit needs. Without it the
/// answers are the same and nothing is sorted.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_window_reads_no_more_than_its_limit() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    // A thousand deleted ones next to the message, on both sides.
    fill(&fixture, 6_000, |seq| {
        seq != 3_000 && (2_000..4_000).contains(&seq)
    });
    let messages = fixture.database().collection::<Document>("messages");
    let requests = [around(3_000, 50), around(1, 50), after(1_500, 50)];
    let answers = requests.clone().map(|request| port.send(request));
    let found = numbers(&answers[0]);
    let expected: Vec<i64> = (1_975..2_000).chain([3_000]).chain(4_000..4_024).collect();
    assert_eq!(found, expected);
    let reads = fixture.profiled_reads("messages", || {
        for (request, answer) in requests.iter().zip(&answers) {
            assert_eq!(&port.send(request.clone()), answer);
        }
    });
    assert!(reads.len() >= 7);
    for read in &reads {
        assert!(!read.contains_key("hasSortStage"), "{read}");
        for name in ["keysExamined", "docsExamined"] {
            let count = read.get(name).unwrap();
            let count = count.as_i64().or(count.as_i32().map(i64::from)).unwrap();
            assert!(count <= 120, "{read}");
        }
    }

    let live = "_id.origin_1__id.community_1__id.channel_1__id.seq_-1";
    messages.drop_index(live).run().checked();
    assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);
    // The channel ends where the next one begins.
    sent(&mut port, say("ann", "other", "o1", "elsewhere"));
    let end = port.send(after(5_990, 50));
    assert_eq!(numbers(&end), (5_991..=6_000).collect::<Vec<_>>());
    assert_eq!(end["nextAfter"], Value::Null);
    let reads = fixture.profiled_reads("messages", || {
        for (request, answer) in requests.iter().zip(&answers) {
            assert_eq!(&port.send(request.clone()), answer);
        }
    });
    assert!(reads.len() >= 7);
    for read in &reads {
        assert!(!read.contains_key("hasSortStage"), "{read}");
    }
}
