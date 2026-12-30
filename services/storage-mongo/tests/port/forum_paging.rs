//! Reading long forum threads, against the real worker and a real replica set.
use super::*;
use std::collections::BTreeSet;

const REPLIES: i64 = 205;

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

fn seq(message: &Value) -> i64 {
    let id = message["id"].as_str().unwrap();
    id.strip_prefix("fmsg-").unwrap().parse().unwrap()
}

fn page(port: &mut Port, seed: &str, thread: &str, before: Option<i64>) -> Value {
    let reply = port.send(forum_thread_page(seed, thread, before));
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["starter"]["content"], "Starter");
    reply
}

fn contents(messages: &[Value]) -> Vec<&str> {
    messages
        .iter()
        .map(|message| message["content"].as_str().unwrap())
        .collect()
}

/// Every reply, read back from the newest page. `between` runs after each page.
fn read_back(
    port: &mut Port,
    seed: &str,
    thread: &str,
    mut between: impl FnMut(&mut Port, usize),
) -> Vec<Value> {
    let mut all: Vec<Value> = Vec::new();
    let mut before = None;
    for turn in 0.. {
        let reply = page(port, seed, thread, before);
        let mut messages = reply["messages"].as_array().unwrap().clone();
        if let Some(before) = before {
            assert!(messages.iter().all(|message| seq(message) < before));
        }
        let next = reply["nextBefore"].as_i64();
        if next.is_some() {
            assert_eq!((messages.len(), next), (50, Some(seq(&messages[0]))));
        }
        messages.append(&mut all);
        all = messages;
        if next.is_none() {
            return all;
        }
        before = next;
        between(port, turn);
    }
    unreachable!()
}

/// Stores replies the way the worker does, without waiting for the write limit
/// twenty times. The first and last ones go through the worker itself.
pub fn seed_replies(db: &Database, thread: &str, author: &str, count: i64) {
    let first = counter_next(db) + 1;
    let now = DateTime::now();
    let rows = (0..count).map(|index| {
        let mut id = key();
        id.insert("thread", thread);
        id.insert("seq", first + index);
        doc! {"_id": id, "author": author, "content": format!("Reply {}", index + 2),
        "createdAt": now, "starter": false}
    });
    db.collection::<Document>("forum_messages")
        .insert_many(rows)
        .run()
        .checked();
    let last = first + count - 1;
    let mut id = key();
    id.insert("thread", thread);
    let updated = db
        .collection::<Document>("forum_threads")
        .update_one(
            doc! {"_id": id},
            doc! {"$set": {"activityOrder": last, "activityAt": now}, "$inc": {"revision": count}},
        )
        .run()
        .checked();
    assert_eq!(updated.modified_count, 1);
    db.collection::<Document>("chat_counters")
        .update_one(doc! {"_id": key()}, doc! {"$inc": {"next": count}})
        .run()
        .checked();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn every_reply_of_a_long_thread_is_readable() {
    let mut fixture = Fixture::create();
    fixture.skip_final_check("it adds and damages replies by hand");
    let ids = ['a', 'b', 'c', 'd'].map(member);
    let seeds = ["owner", "writer", "other", "gone"];
    let mut port = Port::start(&fixture);
    for (id, seed) in ids.iter().zip(seeds) {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    let tags = forum_tags(&[("bug", "Bug", false, false)]);
    assert_eq!(
        port.send(replace_channels("owner", 0, forum_channels("Hi.", tags)))["ok"],
        true
    );
    let open = |port: &mut Port, visibility: &str| {
        let nonce = test_nonce();
        let reply = port.send(forum_post_visibility(
            "writer",
            "help",
            &nonce,
            "Long",
            &[],
            "Starter",
            visibility,
        ));
        assert_eq!(reply["ok"], true, "{reply}");
        reply["thread"]["id"].as_str().unwrap().to_owned()
    };
    let say = |port: &mut Port, seed: &str, thread: &str, content: &str| {
        let reply = port.send(forum_reply(seed, thread, &test_nonce(), content));
        assert_eq!(reply["ok"], true, "{reply}");
    };

    // A thread with only its starter is one empty page.
    let thread = open(&mut port, "public");
    let neighbour = open(&mut port, "public");
    let secret = open(&mut port, "private");
    let empty = page(&mut port, "other", &thread, None);
    assert_eq!(empty["messages"], json!([]));
    assert_eq!(empty["nextBefore"], Value::Null);

    // 205 replies, with a neighbouring thread on both sides of their positions.
    let db = fixture.database();
    say(&mut port, "writer", &neighbour, "Elsewhere");
    say(&mut port, "writer", &thread, "Reply 1");
    seed_replies(&db, &thread, &ids[1], REPLIES - 2);
    say(&mut port, "writer", &thread, &format!("Reply {REPLIES}"));
    say(&mut port, "writer", &neighbour, "Elsewhere again");
    let expected: Vec<_> = (1..=REPLIES).map(|n| format!("Reply {n}")).collect();
    let all = read_back(&mut port, "other", &thread, |_, _| {});
    assert_eq!(contents(&all), expected);
    assert_eq!(
        page(&mut port, "other", &thread, None)["messages"][49],
        all[204]
    );

    // The old read stops after 200 messages, which is why pages exist.
    let old = port.send(forum_thread("other", &thread));
    assert_eq!(old["messages"].as_array().unwrap().len(), 200);
    assert_eq!(old["messages"][199]["content"], "Reply 199");

    // Replies that arrive while someone reads back move no page.
    let during = read_back(&mut port, "other", &thread, |port, turn| {
        say(port, "other", &thread, &format!("Late {turn}"));
    });
    assert_eq!(during, all);

    // Forwards again: every new reply is on the newest page, once and in order.
    let newest = page(&mut port, "other", &thread, None);
    let newest = newest["messages"].as_array().unwrap();
    let late: Vec<_> = contents(newest)
        .into_iter()
        .filter(|content| content.starts_with("Late"))
        .collect();
    assert_eq!(late, ["Late 0", "Late 1", "Late 2", "Late 3"]);
    let full = read_back(&mut port, "other", &thread, |_, _| {});
    assert_eq!(full[..205], all[..]);
    assert_eq!(full.len(), 209);
    assert_eq!(full.iter().map(seq).collect::<BTreeSet<_>>().len(), 209);

    // Exactly one page has no older one.
    seed_replies(&db, &neighbour, &ids[1], 48);
    let exact = page(&mut port, "other", &neighbour, None);
    assert_eq!(exact["messages"].as_array().unwrap().len(), 50);
    assert_eq!(exact["nextBefore"], Value::Null);

    // A position is not a permission: another member gets nothing from a
    // private thread with it, and a member who left gets nothing at all.
    seed_replies(&db, &secret, &ids[1], 60);
    let position = page(&mut port, "writer", &secret, None)["nextBefore"].as_i64();
    assert!(position.is_some());
    assert_eq!(
        page(&mut port, "writer", &secret, position)["messages"]
            .as_array()
            .unwrap()
            .len(),
        10
    );
    assert_eq!(page(&mut port, "owner", &secret, position)["ok"], true);
    for before in [None, position] {
        port.reject(forum_thread_page("other", &secret, before), "not_found");
    }

    // Nor is it one after the member lost the channel.
    let position = page(&mut port, "other", &thread, None)["nextBefore"].as_i64();
    assert!(position.is_some());
    let open_channels = || forum_channels("Hi.", forum_tags(&[("bug", "Bug", false, false)]));
    let mut closed = open_channels();
    closed[1]["overwrites"] =
        json!([{"type":"role","id":"everyone","generation":null,"allow":"0","deny":"65536"}]);
    assert_eq!(port.send(replace_channels("owner", 1, closed))["ok"], true);
    for before in [None, position] {
        port.reject(forum_thread_page("other", &thread, before), "not_found");
        page(&mut port, "owner", &thread, before);
    }
    assert_eq!(
        port.send(replace_channels("owner", 2, open_channels()))["ok"],
        true
    );

    assert_eq!(
        port.send(json!({"op":"leave","session":hash("gone")}))["ok"],
        true
    );
    port.reject(forum_thread_page("gone", &thread, None), "unauthorized");
    port.reject(forum_thread_page("other", "thread-999", None), "not_found");
    for bad in [json!(0), json!(-1), json!("5"), Value::Null] {
        let mut request = forum_thread_page("other", &thread, None);
        request["before"] = bad;
        port.reject(request, "invalid");
    }

    // The worker's own queries touch only the page they return, in this thread
    // of 209 replies and next to others. The starter is a read of its own.
    let position = page(&mut port, "other", &thread, None)["nextBefore"].as_i64();
    let reads = fixture.profiled_reads("forum_messages", || {
        page(&mut port, "other", &thread, None);
        page(&mut port, "other", &thread, position);
    });
    let mut examined: Vec<_> = reads
        .iter()
        .map(|read| {
            let count = |name: &str| {
                let value = read.get(name).unwrap();
                value
                    .as_i64()
                    .or_else(|| value.as_i32().map(i64::from))
                    .unwrap()
            };
            let (keys, docs, returned) = (
                count("keysExamined"),
                count("docsExamined"),
                count("nreturned"),
            );
            assert_eq!(docs, returned, "{keys} keys");
            assert!(keys <= returned + 1, "{keys} keys for {returned} rows");
            returned
        })
        .collect();
    examined.sort_unstable();
    assert_eq!(examined, [1, 1, 51, 51]);

    // A crash, a new worker and a new session continue from the same position.
    let first = page(&mut port, "other", &thread, None);
    let position = first["nextBefore"].as_i64();
    let second = page(&mut port, "other", &thread, position);
    drop(port);
    drop(db);
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&ids[2], "back", None))["active"], true);
    assert_eq!(page(&mut port, "back", &thread, position), second);
    assert_eq!(read_back(&mut port, "back", &thread, |_, _| {}), full);

    // A stored reply that claims to be the starter fails closed.
    let mut id = key();
    id.insert("thread", &thread);
    id.insert("seq", seq(&full[208]));
    db.collection::<Document>("forum_messages")
        .update_one(doc! {"_id": id}, doc! {"$set": {"starter": true}})
        .run()
        .checked();
    port.reject(forum_thread_page("back", &thread, None), "unavailable");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_thread_in_an_unavailable_channel_is_unknown() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (letter, seed) in [('a', "owner"), ('b', "writer"), ('c', "other")] {
        let joined = port.send(proof(&member(letter), seed, Some(0)));
        assert_eq!(joined["revision"], 1);
    }
    let channels = |deny: &str| {
        let mut channels = forum_channels("Hi.", forum_tags(&[("bug", "Bug", false, false)]));
        channels[1]["overwrites"] =
            json!([{"type":"role","id":"everyone","generation":null,"allow":"0","deny":deny}]);
        channels
    };
    let mut deleted = channels("0");
    deleted.as_array_mut().unwrap().pop();
    let mut revision = 0;
    let mut replace = |port: &mut Port, channels: Value| {
        let saved = port.send(replace_channels("owner", revision, channels));
        revision += 1;
        assert_eq!(saved, json!({"ok":true, "revision":revision}));
    };
    replace(&mut port, channels("0"));
    let (posted, replied) = (test_nonce(), test_nonce());
    let created = port.send(forum_post(
        "writer",
        "help",
        &posted,
        "Title",
        &[],
        "Starter",
    ));
    let thread = created["thread"]["id"].as_str().unwrap().to_owned();
    let reply = |thread: &str, nonce: &str| forum_reply("writer", thread, nonce, "Reply.");
    assert_eq!(port.send(reply(&thread, &replied))["ok"], true);
    let requests = |thread: &str| {
        let mut requests = vec![reply(thread, &replied), reply(thread, &test_nonce())];
        for seed in ["writer", "other"] {
            requests.extend([
                forum_thread(seed, thread),
                forum_thread_page(seed, thread, None),
                forum_thread_page(seed, thread, Some(1)),
                forum_update(seed, thread, &test_nonce(), Some(true), None, None),
            ]);
        }
        requests
    };

    // Whoever may read it learns why a write is refused.
    replace(&mut port, channels("2048"));
    assert_eq!(port.send(forum_thread("writer", &thread))["ok"], true);
    port.reject(reply(&thread, &test_nonce()), "denied");
    let update = forum_update("other", &thread, &test_nonce(), Some(true), None, None);
    port.reject(update, "denied");

    // Hidden, without its history, and deleted.
    for state in [channels("1024"), channels("65536"), deleted] {
        replace(&mut port, state);
        for id in [thread.as_str(), "thread-999"] {
            for request in requests(id) {
                port.reject(request, "not_found");
            }
        }
    }
}
