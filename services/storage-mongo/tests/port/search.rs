//! Searching messages: what a member can learn from it, and that its pages
//! lose and repeat nothing.
use super::message_actions::{
    community, delete, edit, moderators, reply, say, sent, sign_in, ANN, BOB,
};
use super::upgrade::upgrade;
use super::*;
use mongodb::bson::Bson;
use std::collections::BTreeSet;

const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";

fn ask(seed: &str, fields: Value) -> Value {
    let mut body = json!({"op":"search","session":hash(seed)});
    let fields = fields.as_object().unwrap().clone();
    body.as_object_mut().unwrap().extend(fields);
    body
}

#[track_caller]
fn found(port: &mut Port, request: &Value) -> Value {
    let reply = port.send(request.clone());
    assert_eq!(reply["ok"], true, "{request}: {reply}");
    reply
}

/// The channel and ID of each hit.
fn places(reply: &Value) -> Vec<(String, String)> {
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let hits = reply["messages"].as_array().unwrap().iter();
    hits.map(|hit| (text(&hit["channel"]), text(&hit["id"])))
        .collect()
}

/// Every page of a search.
fn pages(port: &mut Port, mut request: Value) -> Vec<Value> {
    let mut pages = vec![found(port, &request)];
    while !pages.last().unwrap()["next"].is_null() {
        assert!(pages.len() < 200, "the pages do not end");
        request["before"] = pages.last().unwrap()["next"].clone();
        pages.push(found(port, &request));
    }
    pages
}

/// Stored messages with their receipts, numbered from `first`. Many have the
/// same time. `--upgrade` adds their words.
fn store(db: &Database, community: &str, channel: &str, first: i64, texts: &[String]) {
    let start = DateTime::now().timestamp_millis() - 3_600_000;
    let start = start - start % 86_400_000 + 1;
    let (messages, nonces): (Vec<_>, Vec<_>) = texts
        .iter()
        .zip(first..)
        .map(|(content, seq)| {
            let at = DateTime::from_millis(start + seq / 700);
            let day = start / 86_400_000;
            let scope = doc! {"origin":ORIGIN, "community":community, "channel":channel};
            let (mut id, mut nonce) = (scope.clone(), scope);
            id.insert("seq", seq);
            nonce.extend(doc! {"author":BOB, "nonce":format!("old-{seq}")});
            let hash = hex::encode(Sha256::digest(content.as_bytes()));
            (
                doc! {"_id":id, "author":BOB, "content":content, "createdAt":at,
                "messageId":seq.to_string(), "bucket":day},
                doc! {"_id":nonce, "seq":seq, "hash":hash, "messageId":seq.to_string(),
                "bucket":day},
            )
        })
        .unzip();
    // Every post moves it.
    let posts = doc! {"$inc":{"next":texts.len() as i64}};
    let counters = db.collection::<Document>("chat_counters");
    let counter = counters.update_one(doc! {"_id":{"origin":ORIGIN, "community":community}}, posts);
    assert_eq!(counter.run().checked().matched_count, 1);
    for (name, rows) in [("messages", messages), ("nonces", nonces)] {
        let rows = db.collection::<Document>(name).insert_many(rows).run();
        rows.checked();
    }
}

fn times(text: &str, count: usize) -> Vec<String> {
    vec![text.to_owned(); count]
}

/// Nobody but the owner sees `other`.
fn hide_other(port: &mut Port, seed: &str, revision: i64) {
    let mut roles = moderators(seed, revision, &[], 0, json!([]));
    roles["channels"][1]["overwrites"] =
        json!([{"type":"role","id":"everyone","allow":"0","deny":"1024"}]);
    assert_eq!(port.send(roles)["ok"], true);
}

/// Ask MongoDB how it runs this query of the worker: along one range of the
/// index for each channel, never sorting and never near the hidden one.
#[track_caller]
fn explained(db: &Database, entry: &Document, merged: bool) {
    let sent = entry.get_document("command").unwrap();
    // The rest of a long answer.
    if sent.contains_key("getMore") {
        return;
    }
    let parts = [
        "find",
        "filter",
        "sort",
        "projection",
        "limit",
        "aggregate",
        "pipeline",
        "cursor",
        "hint",
    ];
    let asked: Document = parts
        .iter()
        .filter_map(|part| Some(((*part).to_owned(), sent.get(part)?.clone())))
        .collect();
    let plan = db
        .run_command(doc! {"explain":asked, "verbosity":"queryPlanner"})
        .run()
        .checked();
    let plan = Bson::from(plan).into_relaxed_extjson().to_string();
    assert!(plan.contains("\"SORT_MERGE\"") || !merged, "{plan}");
    assert!(plan.contains("\"IXSCAN\""), "{plan}");
    assert!(!plan.contains("\"SORT\""), "{plan}");
    assert!(!plan.contains("other"), "{plan}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_hidden_channel_changes_no_byte_of_a_search() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    hide_other(&mut port, "owner", 1);
    store(&db, COMMUNITY, "general", 1, &times("apple pie", 40));
    store(&db, COMMUNITY, "general", 41, &times("apple", 1_100));
    store(&db, COMMUNITY, "slow", 1, &times("apple pie", 30));
    upgrade(&fixture);

    let first = [
        json!({"content":"apple"}),
        json!({"content":"apple pie"}),
        json!({"content":"pie","author":BOB}),
        json!({"author":BOB}),
        json!({"author":ANN}),
        json!({"content":"plum"}),
        json!({"content":"apple plum"}),
        json!({"content":"apple","channel":"slow"}),
        // Hidden and missing look the same.
        json!({"content":"apple","channel":"other"}),
        json!({"content":"apple","channel":"missing"}),
    ];
    // The second page of each, too.
    let mut requests = Vec::new();
    for fields in first {
        let request = ask("ann", fields);
        requests.push(request.clone());
        let next = port.send(request.clone())["next"].clone();
        if !next.is_null() {
            let mut second = request;
            second["before"] = next;
            requests.push(second);
        }
    }
    assert_eq!(requests.len(), 15);
    let look = |port: &mut Port| {
        let mut answers = Vec::new();
        for request in &requests {
            let bytes = request.to_string();
            let entries = fixture.profiled(|| {
                answers.push((port.send_raw(bytes.as_bytes()), Vec::new()));
            });
            for entry in entries {
                if entry.get_str("ns") != Ok("intercord.message_search") {
                    continue;
                }
                explained(&db, &entry, request["channel"] != "slow");
                let keys = entry.get("keysExamined").cloned();
                answers.last_mut().unwrap().1.push(keys);
            }
        }
        answers
    };
    let before = look(&mut port);
    let denied = &before[13].0;
    assert!(String::from_utf8_lossy(denied).contains("denied"));
    assert_eq!(*denied, before[14].0);

    // The same words, authors and times, and one word that is nowhere else.
    store(&db, COMMUNITY, "other", 1, &times("apple pie plum", 1_300));
    upgrade(&fixture);
    // Another community has a channel of the same name.
    for name in ["messages", "message_search"] {
        let rows = db.collection::<Document>(name);
        let copies = rows.find(doc! {"_id.channel":"other"}).run().checked();
        let copies = copies.map(|row| {
            let mut row = row.checked();
            let key = row.get_document_mut("_id").unwrap();
            key.insert("community", OTHER);
            key.insert("channel", "general");
            row
        });
        let copies: Vec<_> = copies.collect();
        rows.insert_many(copies).run().checked();
    }
    let after = look(&mut port);
    for ((request, before), after) in requests.iter().zip(&before).zip(&after) {
        assert!(before.0 == after.0, "{request}");
        assert_eq!(before.1, after.1, "keys read for {request}");
    }
    // Whoever may read it finds it.
    let plum = found(&mut port, &ask("owner", json!({"content":"plum"})));
    assert_eq!(plum["total"], 1_300);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_that_is_taken_away_ends_the_next_page() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    store(&db, COMMUNITY, "general", 1, &times("apple", 40));
    store(&db, COMMUNITY, "other", 1, &times("apple", 40));
    upgrade(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "2");

    let mut request = ask("ann", json!({"content":"apple"}));
    let first = found(&mut port, &request);
    assert_eq!(first["total"], 80);
    let channels = |reply: &Value| -> BTreeSet<_> {
        let places = places(reply).into_iter();
        places.map(|(channel, _)| channel).collect()
    };
    assert_eq!(channels(&first).len(), 2);

    // Another worker takes it away, and this one has kept nothing.
    hide_other(&mut other, "owner2", 1);
    request["before"] = first["next"].clone();
    for (port, seed) in [(&mut port, "ann"), (&mut other, "ann2")] {
        request["session"] = json!(hash(seed));
        let rest = pages(port, request.clone());
        let seen: Vec<_> = rest.iter().flat_map(places).collect();
        assert!(seen.iter().all(|(channel, _)| channel == "general"));
        assert_eq!(rest[0]["total"], seen.len());
        let shown = places(&first);
        let mine = shown.iter().filter(|(channel, _)| channel == "general");
        assert_eq!(seen.len() + mine.count(), 40);
        port.reject(
            ask(seed, json!({"content":"apple","channel":"other"})),
            "denied",
        );
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn pages_of_a_common_word_reach_the_end_and_show_each_hit_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    // Both words are too common to be told apart. The channels have the same
    // numbers at the same times.
    for channel in ["general", "other", "slow"] {
        store(&db, COMMUNITY, channel, 1, &times("Apple, pear!", 1));
        store(&db, COMMUNITY, channel, 2, &times("apple", 900));
        store(&db, COMMUNITY, channel, 902, &times("pear", 900));
    }
    upgrade(&fixture);

    let request = ask("ann", json!({"content":"apple"}));
    let all = pages(&mut port, request.clone());
    let seen: Vec<_> = all.iter().flat_map(places).collect();
    assert_eq!(seen.len(), 2_703);
    assert_eq!(seen.iter().collect::<BTreeSet<_>>().len(), seen.len());
    // The number is right as soon as the walk sees the end.
    assert_eq!(all[0]["atLeast"], true);
    // Three messages share each moment, and 2,000 rows end within one. MongoDB
    // promises no order among them, so the walk leaves that moment to the next.
    assert_eq!(all[0]["total"], 1_998);
    let mut left = 2_703;
    for page in &all {
        let total = page["total"].as_u64().unwrap();
        match page["atLeast"].as_bool().unwrap() {
            false => assert_eq!(total, left),
            // Without the last moment, and without what the page before had of its.
            true => assert!((1_995..=2_000).contains(&total) && total <= left),
        }
        left -= places(page).len() as u64;
    }
    assert_eq!(all.last().unwrap()["atLeast"], false);
    // From new to old.
    let times: Vec<_> = all
        .iter()
        .flat_map(|page| page["messages"].as_array().unwrap())
        .map(|hit| hit["createdAt"].as_str().unwrap())
        .collect();
    assert!(times.is_sorted_by(|a, b| a >= b));

    // Only the last three hold both, behind more rows than one request reads.
    let both = ask("ann", json!({"content":"pear apple"}));
    let mut all = Vec::new();
    let entries = fixture.profiled(|| all = pages(&mut port, both));
    assert_eq!(all.len(), 2);
    assert_eq!(
        (&all[0]["total"], &all[0]["atLeast"]),
        (&json!(0), &json!(true))
    );
    let found: Vec<_> = all.iter().flat_map(places).collect();
    let wanted = ["general", "other", "slow"].map(|channel| (channel.into(), "msg-1".into()));
    assert_eq!(found, wanted);
    for entry in entries {
        let read = entry.get("docsExamined").and_then(|read| match read {
            Bson::Int64(read) => Some(*read),
            Bson::Int32(read) => Some(i64::from(*read)),
            _ => None,
        });
        assert!(read.is_none_or(|read| read <= 2_003), "{read:?}");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn long_messages_use_bounded_batches_and_still_page_to_the_end() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let long = format!("apple {}", "漢字".repeat(997));
    store(&db, COMMUNITY, "general", 1, &times(&long, 2_000));
    upgrade(&fixture);

    let request = ask(
        "ann",
        json!({"content":"apple","author":BOB,"channel":"general"}),
    );
    let mut timings = Vec::new();
    for _ in 0..5 {
        let start = std::time::Instant::now();
        found(&mut port, &request);
        timings.push(start.elapsed().as_millis());
    }
    timings.sort_unstable();
    eprintln!(
        "2,000 long messages: median {} ms, worst {} ms",
        timings[2], timings[4]
    );

    let mut first = Value::Null;
    let reads = fixture.profiled_reads("messages", || first = found(&mut port, &request));
    let batches: Vec<_> = reads
        .iter()
        .filter_map(|read| {
            let command = read.get_document("command").ok()?;
            let filter = command.get_document("filter").ok()?;
            let id = filter.get_document("_id").ok()?;
            id.get_array("$in").ok().map(Vec::len)
        })
        .collect();
    assert_eq!(batches, [100, 100]);
    assert_eq!(first["total"], 200);
    assert_eq!(first["atLeast"], true);

    let all = pages(&mut port, request);
    let seen: Vec<_> = all.iter().flat_map(places).map(|(_, id)| id).collect();
    let expected: Vec<_> = (1..=2_000).rev().map(|id| format!("msg-{id}")).collect();
    assert_eq!(seen, expected);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn short_messages_after_long_ones_are_not_read_one_by_one() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let long = format!("apple {}", "漢字".repeat(997));
    store(&db, COMMUNITY, "general", 1, &times("apple", 1_802));
    store(&db, COMMUNITY, "general", 1_803, &times(&long, 198));
    upgrade(&fixture);

    let request = ask("ann", json!({"content":"apple"}));
    let mut first = Value::Null;
    let reads = fixture.profiled_reads("messages", || first = found(&mut port, &request));
    assert!(reads.len() <= 5, "{} reads", reads.len());
    assert_eq!(first["total"], 200);
    assert_eq!(first["atLeast"], true);
    let seen: usize = pages(&mut port, request)
        .iter()
        .map(|page| places(page).len())
        .sum();
    assert_eq!(seen, 2_000);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_hit_behind_a_whole_budget_of_changed_texts_is_found() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    store(&db, COMMUNITY, "general", 1, &times("apple", 300));
    upgrade(&fixture);

    // An older worker changed these texts and left their words behind.
    db.collection::<Document>("messages")
        .update_many(
            doc! {"_id.seq":{"$gt":1_i64}},
            doc! {"$set":{"content":"漢字".repeat(1_000)}},
        )
        .run()
        .checked();
    let all = pages(&mut port, ask("ann", json!({"content":"apple"})));
    assert_eq!(all[0]["messages"], json!([]));
    assert_eq!(all[0]["next"]["message"], "msg-101");
    let seen: Vec<_> = all.iter().flat_map(places).map(|(_, id)| id).collect();
    assert_eq!(seen, ["msg-1"]);
    fixture.skip_final_check("simulated obsolete search rows");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn stale_rows_do_not_name_a_deleted_message_when_a_live_cursor_exists() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    store(&db, COMMUNITY, "general", 1, &times("apple", 2_103));
    upgrade(&fixture);

    // An older worker left a run of over 2,000 stale index rows between hits.
    db.collection::<Document>("messages")
        .delete_many(doc! {"_id.seq":{"$gt":1_i64,"$lt":2_103_i64}})
        .run()
        .checked();
    let all = pages(&mut port, ask("ann", json!({"content":"apple"})));
    assert_eq!(all[0]["next"]["message"], "msg-2103");
    assert_eq!(all[1]["messages"], json!([]));
    assert_eq!(all[1]["atLeast"], true);
    assert!(!all[1]["next"].is_null());
    let seen: Vec<_> = all.iter().flat_map(places).map(|(_, id)| id).collect();
    assert_eq!(seen, ["msg-2103", "msg-1"]);
    assert_eq!(all.last().unwrap()["atLeast"], false);
    fixture.skip_final_check("simulated obsolete search rows");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_expired_search_does_not_load_another_batch() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    store(&db, COMMUNITY, "general", 1, &times("apple", 250));
    upgrade(&fixture);
    port.reject(
        ask("ann", json!({"content":"a b c d e f g h i j k"})),
        "search_too_many_words",
    );

    fixture.fail_commands(
        doc! {"times":1},
        doc! {"failCommands":["find"],"namespace":"intercord.messages",
        "blockConnection":true,"blockTimeMS":700},
    );
    let reads = fixture.profiled_reads("messages", || {
        let request = ask("ann", json!({"content":"apple"}));
        let (reply, _) = within(&mut port, 400, request);
        assert_eq!(reply["error"], "unavailable");
        std::thread::sleep(std::time::Duration::from_millis(850));
    });
    assert_eq!(reads.len(), 1, "only the already-started read can finish");
    fixture.fail_commands("off", doc! {});
    let reply = found(&mut port, &ask("ann", json!({"content":"apple"})));
    assert_eq!(reply["total"], 250);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_text_that_is_gone_is_never_found() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let rows = db.collection::<Document>("message_search");
    let all = || {
        let rows = rows.find(doc! {}).run().checked();
        rows.map(Checked::checked).collect::<Vec<_>>()
    };
    sent(&mut port, say("ann", "general", "p1", "Secret plan"));
    sent(&mut port, say("ann", "general", "p2", "Secret party"));
    sent(
        &mut port,
        reply("bob", "general", "p3", "What plan?", "msg-2"),
    );
    let old = all();
    let by = |fields: Value| ask("bob", fields);
    let hits = found(&mut port, &by(json!({"content":"SECRÉT"})));
    assert_eq!(hits["total"], 2);
    let page = port.send(super::message_actions::page("bob", "general"));
    let mut newest = page["messages"][1].clone();
    newest["channel"] = json!("general");
    assert_eq!(hits["messages"][0], newest);

    sent(
        &mut port,
        edit("ann", "general", "msg-1", "e1", "Open plan"),
    );
    assert_eq!(
        port.send(delete("ann", "general", "msg-2", "d1"))["ok"],
        true
    );
    // As an older worker leaves it: the words of the old texts.
    rows.delete_many(doc! {}).run().checked();
    rows.insert_many(&old).run().checked();
    let nothing = json!({"ok":true,"messages":[],"total":0,"atLeast":false,"next":null});
    for fields in [
        json!({"content":"secret"}),
        json!({"content":"party"}),
        json!({"content":"secret plan"}),
        json!({"content":"party","author":ANN}),
    ] {
        assert_eq!(port.send(by(fields)), nothing);
    }
    let plan = found(&mut port, &by(json!({"content":"plan"})));
    assert_eq!(plan["total"], 2);
    assert_eq!(plan["messages"][0]["parentDeleted"], true);
    assert_eq!(plan["messages"][1]["content"], "Open plan");
    assert!(!plan.to_string().contains("ecret"));

    // The host offers a search only once the index is complete.
    let offered = |port: &mut Port| {
        let ping = port.send(json!({"op":"ping"}));
        assert_eq!(ping["ok"], true, "{ping}");
        ping.get("messageSearch").cloned()
    };
    assert_eq!(offered(&mut port), Some(json!(1)));
    let step = doc! {"_id.upgrade":"message-search"};
    let steps = db.collection::<Document>("upgrades");
    steps.delete_one(step).run().checked();
    assert_eq!(offered(&mut port), None);
    port.reject(by(json!({"content":"plan"})), "unavailable");
    upgrade(&fixture);
    assert_eq!(offered(&mut port), Some(json!(1)));
    let open = found(&mut port, &by(json!({"content":"open"})));
    assert_eq!(open["total"], 1);
    rows.drop_indexes().run().checked();
    assert_eq!(offered(&mut port), None);
    port.reject(by(json!({"content":"plan"})), "unavailable");
    upgrade(&fixture);
}
