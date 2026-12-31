//! How many messages mention a member: in the read state, and for a notice.
use super::{
    consent_race::server_admin,
    mentions::{pinging, rights, role_id, rows, user},
    message_actions::{
        community, delete, edit, forget_limits, moderators, reply, say, sent, sign_in, ANN, BOB,
        OWNER,
    },
    message_reactions::backdate,
    neighbours::number,
    *,
};
use mongodb::bson::Bson;
use std::{thread, time::Instant};

const EVERYONE: u64 = 1 << 17;
const HIDDEN: &str = "1024";

fn state(seed: &str) -> Value {
    json!({"op":"read_state","session":hash(seed),"mentions":true})
}

fn mark(seed: &str, revision: i64, channel: &str, message: &str, unread: bool) -> Value {
    json!({"op":"mark_read","session":hash(seed),"revision":revision,"mentions":true,
        "marks":[{"channel":channel,"message":message,"unread":unread}]})
}

fn position(channel: &str, message: impl Into<Value>, mentions: i64) -> Value {
    json!({"channel":channel,"message":message.into(),"mentions":mentions})
}

fn readers(channel: &str, seeds: &[&str], from: &str, to: &str) -> Value {
    let sessions: Vec<_> = seeds.iter().map(|seed| hash(seed)).collect();
    json!({"op":"channel_readers","channel":channel,"sessions":sessions,
        "messages":{"from":from,"to":to}})
}

/// The answer to somebody who does not ask for mentions.
#[track_caller]
fn plain(port: &mut Port, mut request: Value, field: &str) -> Value {
    request.as_object_mut().unwrap().remove(field);
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    reply
}

/// The mentions after the position in "general", which must be the only one.
#[track_caller]
fn count(port: &mut Port, seed: &str) -> i64 {
    let reply = port.send(state(seed));
    let list = reply["positions"].as_array().unwrap();
    assert_eq!(list.len(), 1, "{reply}");
    assert_eq!(list[0]["channel"], "general");
    list[0]["mentions"].as_i64().unwrap()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn marks_and_changes_of_messages_move_the_number() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let right = rights("owner", 1, &[], 0, 0);
    assert_eq!(port.send(right)["ok"], true);
    let both = format!("@everyone {}", user(BOB));
    sent(&mut port, say("ann", "general", "p1", "text"));
    sent(&mut port, say("owner", "general", "p2", &both));
    sent(&mut port, say("bob", "general", "p3", &user(BOB)));
    sent(&mut port, say("ann", "general", "p4", &user(BOB)));
    sent(&mut port, say("owner", "other", "p5", "@everyone"));

    // On the first visit nothing is new.
    let first = port.send(state("bob"));
    assert_eq!(first, json!({"ok":true,"revision":0,"positions":[]}));
    // From then on a channel that was never opened counts from its beginning.
    let reply = port.send(mark("bob", 0, "general", "msg-1", false));
    let list = json!([
        position("general", "msg-1", 2),
        position("other", Value::Null, 1)
    ]);
    assert_eq!(reply["positions"], list);
    assert_eq!(port.send(state("bob"))["positions"], list);
    // Who does not ask gets the answer from before, without that channel.
    let old = json!({"ok":true,"revision":1,
        "positions":[{"channel":"general","message":"msg-1"}]});
    assert_eq!(plain(&mut port, state("bob"), "mentions"), old);
    let again = mark("bob", 1, "general", "msg-1", false);
    let reply = plain(&mut port, again, "mentions");
    assert_eq!(reply["positions"], old["positions"]);

    for (revision, message, unread, left) in [
        (1, "msg-2", false, 1),
        (2, "msg-4", false, 0),
        (3, "msg-2", true, 2),
        (4, "msg-4", true, 2),
    ] {
        let reply = port.send(mark("bob", revision, "general", message, unread));
        if message == "msg-4" && unread {
            assert_eq!(reply["positions"][0], position("general", "msg-3", 1));
        } else {
            assert_eq!(reply["positions"][0]["mentions"], left, "{message}");
        }
    }
    let reply = port.send(mark("bob", 5, "other", "msg-1", false));
    assert_eq!(reply["positions"][1], position("other", "msg-1", 0));
    let reply = port.send(mark("bob", 6, "general", "msg-1", true));
    assert_eq!(reply["positions"][0], position("general", Value::Null, 2));

    // An edit takes a mention away, and what it adds counts for nobody.
    backdate(&db);
    sent(&mut port, edit("ann", "general", "msg-4", "e1", "nobody"));
    sent(&mut port, edit("ann", "general", "msg-1", "e2", &user(BOB)));
    let reply = port.send(state("bob"));
    assert_eq!(reply["positions"][0]["mentions"], 1);
    // One that keeps it keeps the number.
    let kept = format!("{both} again");
    sent(&mut port, edit("owner", "general", "msg-2", "e3", &kept));
    assert_eq!(port.send(state("bob"))["positions"][0]["mentions"], 1);
    let notice = readers("general", &["ann", "bob", "owner"], "msg-1", "msg-4");
    assert_eq!(port.send(notice.clone())["mentions"], json!([1, 1, 0]));
    let gone = port.send(delete("owner", "general", "msg-2", "d1"));
    assert_eq!(gone["ok"], true, "{gone}");
    assert_eq!(port.send(state("bob"))["positions"][0]["mentions"], 0);
    assert_eq!(port.send(notice)["mentions"], json!([0, 0, 0]));

    for (mut request, field) in [(state("bob"), "mentions"), (state("bob"), "mention")] {
        request[field] = json!(1);
        port.reject(request, "invalid");
    }
}

/// The roles and rights of now decide, not those of the moment of the post.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_or_a_membership_takes_its_number_with_it() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let give = |revision, mods: &[&str], general: Value| {
        let mut request = rights("owner", revision, mods, EVERYONE, 0);
        request["channels"][0]["overwrites"] = general;
        request
    };
    assert_eq!(port.send(give(1, &[BOB], json!([])))["ok"], true);
    let role = format!("<@&{}>", role_id(&mut port, "mod"));
    sent(&mut port, say("owner", "general", "p1", "text"));
    sent(&mut port, say("owner", "general", "p2", &role));
    sent(&mut port, say("owner", "general", "p3", &user(BOB)));
    for seed in ["ann", "bob"] {
        port.send(mark(seed, 0, "general", "msg-1", false));
    }
    let notice = readers("general", &["ann", "bob", "nobody"], "msg-2", "msg-3");
    assert_eq!((count(&mut port, "ann"), count(&mut port, "bob")), (0, 2));
    assert_eq!(port.send(notice.clone())["mentions"], json!([0, 2, 0]));
    // Two targets of one message are one mention.
    let twice = format!("{role} {} @everyone", user(BOB));
    sent(&mut port, say("owner", "general", "p4", &twice));
    assert_eq!((count(&mut port, "ann"), count(&mut port, "bob")), (1, 3));

    assert_eq!(port.send(give(2, &[ANN], json!([])))["ok"], true);
    assert_eq!((count(&mut port, "ann"), count(&mut port, "bob")), (2, 2));
    assert_eq!(port.send(notice.clone())["mentions"], json!([1, 1, 0]));

    // A hidden channel is gone, with its number. Its position stays for later.
    let hide = json!([{"type":"member","id":BOB,"generation":1,"allow":"0","deny":HIDDEN}]);
    assert_eq!(port.send(give(3, &[ANN], hide))["ok"], true);
    assert_eq!(port.send(state("bob"))["positions"], json!([]));
    let reply = port.send(notice.clone());
    assert_eq!(
        reply,
        json!({"ok":true,"allowed":[true, false, false],"mentions":[1, 0, 0]})
    );
    assert_eq!(port.send(give(4, &[ANN], json!([])))["ok"], true);
    assert_eq!(count(&mut port, "bob"), 2);

    // Whoever comes back starts like on the first visit.
    let leave = json!({"op":"leave","session":hash("bob")});
    assert_eq!(port.send(leave)["ok"], true);
    assert_eq!(port.send(proof(BOB, "bob-2", Some(2)))["ok"], true);
    let first = port.send(state("bob-2"));
    assert_eq!(first, json!({"ok":true,"revision":0,"positions":[]}));
    let reply = port.send(mark("bob-2", 0, "general", "msg-4", false));
    assert_eq!(reply["positions"], json!([position("general", "msg-4", 0)]));
    let notice = readers("general", &["bob", "bob-2"], "msg-2", "msg-3");
    let answer = json!({"ok":true,"allowed":[false, true],"mentions":[0, 1]});
    assert_eq!(port.send(notice), answer);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_hidden_channel_changes_neither_a_number_nor_a_byte() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let mut hidden = moderators("owner", 1, &[], 0, json!([]));
    hidden["roles"][0]["permissions"] = json!((68_608 | EVERYONE).to_string());
    hidden["channels"][1]["overwrites"] =
        json!([{"type":"role","id":"everyone","allow":"0","deny":HIDDEN}]);
    sent(&mut port, say("owner", "general", "p1", "@everyone"));
    sent(&mut port, say("owner", "other", "p2", "text"));
    // Ann has read a message there before.
    for (revision, channel) in [(0, "general"), (1, "other")] {
        let reply = port.send(mark("ann", revision, channel, "msg-1", false));
        assert_eq!(reply["changed"], true, "{reply}");
    }
    assert_eq!(port.send(hidden)["ok"], true);
    let requests = [
        state("ann"),
        // It changes nothing, so that both answers can be the same.
        mark("ann", 2, "other", "msg-1", true),
        readers("other", &["ann", "bob"], "msg-1", "msg-9"),
        state("bob"),
    ];
    let look = |port: &mut Port| {
        let ask = |request: &Value| port.send_raw(request.to_string().as_bytes());
        let mut answers = Vec::new();
        let entries = fixture.profiled(|| answers = requests.iter().map(ask).collect());
        let entries = entries.iter().filter(|entry| {
            let ns = entry.get_str("ns").unwrap();
            entry.contains_key("keysExamined") && ns == "intercord.policies"
        });
        let keys: Vec<_> = entries.map(|entry| number(entry, "keysExamined")).collect();
        (answers, keys)
    };
    let mut looks = vec![look(&mut port)];
    let text = format!("@everyone {} {}", user(ANN), user(BOB));
    for n in 0..8 {
        sent(&mut port, say("owner", "other", &format!("h{n}"), &text));
        if n == 0 || n == 7 {
            looks.push(look(&mut port));
        }
    }
    println!(
        "keys: {:?}",
        looks.iter().map(|look| &look.1).collect::<Vec<_>>()
    );
    assert!(looks.iter().all(|look| look.0 == looks[0].0));
    // The scan stops at the first key behind each range, whatever follows it.
    assert_eq!(looks[1].1, looks[2].1, "the hidden mentions were read");
    // The owner sees them, so there was something to hide.
    let reply = port.send(readers("other", &["owner", "ann"], "msg-1", "msg-9"));
    assert_eq!(reply["allowed"], json!([true, false]));
    port.send(mark("owner", 0, "general", "msg-1", false));
    sent(&mut port, say("ann", "general", "p3", &user(OWNER)));
    assert_eq!(count(&mut port, "owner"), 1);
}

/// Rows that an older worker left behind. With the program of such a worker
/// they are what it really leaves.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn what_an_older_worker_changed_does_not_count() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("bob", "general", "p1", "text"));
    for (n, text) in ["one", "two"].into_iter().enumerate() {
        let text = format!("{} {text}", user(ANN));
        sent(&mut port, say("owner", "general", &format!("m{n}"), &text));
    }
    let answer = reply("owner", "general", "r1", &user(ANN), "msg-1");
    sent(&mut port, pinging(answer, true));
    for seed in ["ann", "bob"] {
        port.send(mark(seed, 0, "general", "msg-1", false));
    }
    assert_eq!((count(&mut port, "ann"), count(&mut port, "bob")), (3, 1));
    let kept = rows(&db);

    let binary = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_MENTIONS");
    println!("older worker: {}", binary.is_some());
    let mut old = binary.map(|binary| {
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        sign_in(&mut old, "-2");
        old
    });
    let (writer, seed) = match &mut old {
        Some(old) => (old, "owner-2"),
        None => (&mut port, "owner"),
    };
    forget_limits(&db);
    sent(writer, edit(seed, "general", "msg-2", "e1", "nobody"));
    sent(writer, edit(seed, "general", "msg-4", "e2", "nobody"));
    let gone = writer.send(delete(seed, "general", "msg-3", "d1"));
    assert_eq!(gone["ok"], true, "{gone}");
    if let Some(old) = &mut old {
        // The old request gets the old answer from both.
        let theirs = plain(old, state("ann-2"), "mentions");
        assert_eq!(plain(&mut port, state("ann"), "mentions"), theirs);
        old.reject(state("ann-2"), "invalid");
        let asked = readers("general", &["ann-2", "bob-2"], "msg-1", "msg-4");
        let theirs = plain(old, asked.clone(), "messages");
        old.reject(asked, "invalid");
        let asked = readers("general", &["ann", "bob"], "msg-1", "msg-4");
        assert_eq!(plain(&mut port, asked, "messages"), theirs);
    } else {
        let mentions = db.collection::<Document>("message_mentions");
        mentions.delete_many(doc! {}).run().checked();
        mentions.insert_many(&kept).run().checked();
    }
    assert_eq!(rows(&db), kept);
    // Only the reply still mentions its parent's author.
    assert_eq!((count(&mut port, "ann"), count(&mut port, "bob")), (0, 1));
    let notice = readers("general", &["ann", "bob"], "msg-1", "msg-4");
    assert_eq!(port.send(notice)["mentions"], json!([0, 1]));
}

fn channel(n: usize) -> String {
    match n {
        // It cannot be deleted.
        0 => "general".to_owned(),
        _ => format!("c{n}"),
    }
}

fn with_channels(fixture: &Fixture, count: usize) -> Port {
    let mut port = community(fixture);
    let channels: Vec<_> = (0..count)
        .map(|n| json!({"id":channel(n),"name":channel(n),"type":"text","position":n}))
        .collect();
    let made = port.send(replace_channels("owner", 1, json!(channels)));
    assert_eq!(made["ok"], true, "{made}");
    port
}

/// Messages that mention one target. Of a deleted one an older worker left the row.
struct Rows(Vec<Document>, Vec<Document>);

impl Rows {
    fn add(
        &mut self,
        channel: &str,
        seqs: impl Iterator<Item = i64>,
        (author, target): (&str, &str),
        live: bool,
    ) {
        let at = DateTime::from_millis(DateTime::now().timestamp_millis() - 60_000);
        for seq in seqs {
            let mut id = key();
            id.extend(doc! {"channel":channel, "seq":seq});
            self.0.push(if live {
                doc! {"_id":&id, "author":author, "content":"x", "createdAt":at,
                "messageId":seq.to_string(), "bucket":at.timestamp_millis() / 86_400_000}
            } else {
                doc! {"_id":&id, "deletedAt":at, "createdAt":at}
            });
            self.1
                .push(doc! {"_id":id, "author":author, "targets":[target]});
        }
    }

    fn store(self, db: &Database) {
        for (name, rows) in [("messages", self.0), ("message_mentions", self.1)] {
            let collection = db.collection::<Document>(name);
            collection.insert_many(rows).run().checked();
        }
    }
}

/// How many documents the server has read for queries.
fn scanned(admin: &Database) -> i64 {
    let status = admin.run_command(doc! {"serverStatus": 1}).run().checked();
    let metrics = status.get_document("metrics").unwrap();
    number(
        metrics.get_document("queryExecutor").unwrap(),
        "scannedObjects",
    )
}

/// A member who was away for long. Whatever is left behind, the answer comes
/// soon, says too little rather than too much, and others go on.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn many_unread_mentions_hold_up_nobody() {
    const CHANNELS: usize = 200;
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages by hand");
    let db = fixture.database();
    let admin = server_admin(&fixture);
    let mut port = with_channels(&fixture, CHANNELS);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p0", "text"));
    let first = port.send(mark("ann", 0, "general", "msg-1", false));
    assert_eq!(first["changed"], true, "{first}");

    let mut nonce = 0;
    for (step, live, expected) in [("100 live each", true, 10), ("300 left in front", false, 0)] {
        let mut rows = Rows(Vec::new(), Vec::new());
        let seqs = if live { 1_001..=1_100 } else { 1..=300 };
        for n in 1..CHANNELS {
            rows.add(&channel(n), seqs.clone(), (OWNER, ANN), live);
        }
        rows.store(&db);

        // Bob posts through the same worker after each answer, and through
        // another one meanwhile.
        let mut slowest = [0; 3];
        thread::scope(|scope| {
            let beside = scope.spawn(|| {
                let took = (0..4).map(|n| {
                    let started = Instant::now();
                    let name = format!("{live}{n}");
                    sent(&mut other, say("bob-2", "general", &name, "hello"));
                    started.elapsed().as_millis()
                });
                took.max().unwrap()
            });
            for _ in 0..4 {
                nonce += 1;
                let started = Instant::now();
                let reply = port.send(state("ann"));
                slowest[0] = slowest[0].max(started.elapsed().as_millis());
                let started = Instant::now();
                sent(
                    &mut port,
                    say("owner", "general", &format!("o{nonce}"), "hello"),
                );
                slowest[1] = slowest[1].max(started.elapsed().as_millis());
                let list = reply["positions"].as_array().unwrap();
                if list[0].get("mentions").is_none() {
                    // Not in time on this machine. Then no number is told.
                    assert_eq!(list.len(), 1, "{reply}");
                    continue;
                }
                assert_eq!(list[0], position("general", "msg-1", 0));
                let told = list[1..].iter().all(|entry| entry["mentions"] == expected);
                let listed = if expected > 0 { CHANNELS - 1 } else { 0 };
                assert!(told && list.len() == 1 + listed, "{reply}");
            }
            slowest[2] = beside.join().unwrap();
        });
        let [state_ms, after, beside] = slowest;
        println!(
            "{step}: read_state {state_ms} ms, a post after it {after} ms, beside it {beside} ms"
        );
        assert!(state_ms < 2_500, "{state_ms} ms");
        // The budget twice, for the rows and their messages, and little else.
        let before = scanned(&admin);
        let reply = port.send(state("ann"));
        let looked = scanned(&admin) - before;
        let finished = reply["positions"][0].get("mentions").is_some();
        println!("{looked} documents read");
        assert!(looked < 4_200 && (looked > 3_900 || !finished), "{looked}");
    }
    let marked = port.send(mark("ann", 1, "c1", "msg-1100", false));
    assert_eq!(marked["changed"], true, "{marked}");
}

/// What does not count makes no number smaller while the budget lasts.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn rows_that_do_not_count_hide_none_that_do() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut rows = Rows(Vec::new(), Vec::new());
    rows.add("general", 1..=300, (OWNER, ANN), false);
    rows.add("general", 301..=450, (ANN, ANN), true);
    rows.add("general", 451..=490, (OWNER, ANN), true);
    rows.add("other", 1..=150, (OWNER, ANN), false);
    rows.add("other", 151..=300, (OWNER, ANN), true);
    rows.store(&db);
    let reply = port.send(mark("ann", 0, "general", "msg-1", false));
    let list = json!([
        position("general", "msg-1", 40),
        position("other", Value::Null, 100)
    ]);
    assert_eq!(reply["positions"], list);
}

/// `maxTimeAlwaysTimeOut` ends exactly the queries that have a time limit.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_count_that_does_not_finish_leaves_the_rest_as_it_is() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    for n in 0..3 {
        sent(
            &mut port,
            say("owner", "general", &format!("p{n}"), &user(ANN)),
        );
    }
    port.send(mark("ann", 0, "general", "msg-1", false));
    assert_eq!(count(&mut port, "ann"), 2);

    fixture.fail_point("maxTimeAlwaysTimeOut", "alwaysOn", doc! {});
    let started = Instant::now();
    let reply = port.send(state("ann"));
    assert_eq!(reply, plain(&mut port, state("ann"), "mentions"));
    assert_eq!(reply["positions"][0]["message"], "msg-1");
    // The mark is saved, and the answer says so.
    let reply = port.send(mark("ann", 1, "general", "msg-2", false));
    assert_eq!(
        (&reply["changed"], &reply["revision"]),
        (&json!(true), &json!(2))
    );
    let position = json!([{"channel":"general","message":"msg-2"}]);
    assert_eq!(reply["positions"], position);
    assert!(
        started.elapsed().as_millis() < 3_000,
        "it does not try again"
    );
    fixture.fail_point("maxTimeAlwaysTimeOut", "off", doc! {});
    assert_eq!(count(&mut port, "ann"), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_notice_counts_only_its_newest_thousand() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut rows = Rows(Vec::new(), Vec::new());
    rows.add("general", 1..=50, (OWNER, ANN), true);
    rows.add("general", 51..=1_047, (OWNER, "everyone"), false);
    rows.add("general", 1_048..=1_050, (OWNER, BOB), true);
    rows.store(&db);
    let mut ask = |from: &str| {
        let reply = port.send(readers("general", &["ann", "bob"], from, "msg-1050"));
        reply["mentions"].clone()
    };
    assert_eq!(ask("msg-1"), json!([0, 3]));
    let mut request = readers("general", &["ann"], "msg-1", "msg-50");
    assert_eq!(port.send(request.clone())["mentions"], json!([50]));
    request["messages"] = Value::Null;
    port.reject(request, "invalid");
}

/// The query that the worker sent, as MongoDB explains it.
fn explained(db: &Database, entry: &Document) -> String {
    let sent = entry.get_document("command").unwrap();
    let parts = ["aggregate", "pipeline", "cursor"];
    let parts = parts.map(|part| (part.to_owned(), sent.get(part).unwrap().clone()));
    let asked: Document = parts.into_iter().collect();
    let plan = db.run_command(doc! {"explain":asked, "verbosity":"executionStats"});
    Bson::from(plan.run().checked())
        .into_relaxed_extjson()
        .to_string()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_hundred_channels_are_one_query_along_the_index() {
    const CHANNELS: usize = 200;
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages by hand");
    let db = fixture.database();
    let mut port = with_channels(&fixture, CHANNELS);
    // Channel n has n messages for Ann, and as many for somebody else. The last
    // has far more than anybody is told.
    let mut rows = Rows(Vec::new(), Vec::new());
    for n in 0..CHANNELS {
        let count = if n == CHANNELS - 1 {
            5_000
        } else {
            n as i64 % 8
        };
        for seq in 1..=2 * count {
            let target = if seq % 2 == 0 { ANN } else { BOB };
            rows.add(&channel(n), seq..=seq, (OWNER, target), true);
        }
    }
    let all = rows.1.len();
    rows.store(&db);
    let reply = port.send(mark("ann", 0, "c7", "msg-6", false));
    assert_eq!(reply["changed"], true, "{reply}");

    let ask = |port: &mut Port| {
        let mut reply = Value::Null;
        let entries = fixture.profiled(|| reply = port.send(state("ann")));
        let counts = entries.into_iter().filter(|entry| {
            let sent = entry.get_document("command").unwrap();
            sent.contains_key("aggregate") && sent.get_str("aggregate") == Ok("policies")
        });
        (reply, counts.collect::<Vec<_>>())
    };
    let (reply, entries) = ask(&mut port);
    let expected: Vec<_> = (0..CHANNELS)
        .filter_map(|n| match (n, n % 8) {
            (7, _) => Some(position("c7", "msg-6", 4)),
            (199, _) => Some(position("c199", Value::Null, 100)),
            (_, 0) => None,
            (_, count) => Some(position(&format!("c{n}"), Value::Null, count as i64)),
        })
        .collect();
    assert_eq!(reply["positions"], json!(expected));
    // One query for all channels, and one more for the last, which has the most.
    assert_eq!(entries.len(), 2);
    // MongoDB ends each of them if nobody waits any more.
    for entry in &entries {
        let limit = number(entry.get_document("command").unwrap(), "maxTimeMS");
        assert!((1..=1_000).contains(&limit), "{limit}");
    }
    let plan = explained(&db, &entries[0]);
    let read = number(&entries[0], "docsExamined");
    let took = number(&entries[0], "millis");
    println!("{read} of {all} mentions and their messages read, {took} ms");
    assert!(
        plan.contains("_id.origin_1__id.community_1_targets_1"),
        "{plan}"
    );
    assert!(!plan.contains("COLLSCAN"), "{plan}");
    assert!(plan.contains("\"collectionScans\":0"), "{plan}");
    assert!(read < 3_000, "{read}");

    // Before the upgrade a range of the keys does, and gives the same.
    let mentions = db.collection::<Document>("message_mentions");
    mentions.drop_indexes().run().checked();
    let (without, entries) = ask(&mut port);
    assert_eq!(without, reply);
    let plan = explained(&db, &entries[0]);
    assert!(!plan.contains("COLLSCAN"), "{plan}");
    assert!(plan.contains("\"collectionScans\":0"), "{plan}");
    let read = number(&entries[0], "docsExamined");
    let took = number(&entries[0], "millis");
    println!("without the index: {read} read, {took} ms");
    assert!(read < 3_000, "{read}");

    let notice = port.send(readers("c199", &["ann", "owner"], "msg-1", "msg-9000"));
    assert_eq!(notice["mentions"], json!([100, 0]));
    for (from, to) in [("msg-2", "msg-1"), ("msg-0", "msg-1"), ("1", "msg-1")] {
        port.reject(readers("c199", &["ann"], from, to), "invalid");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn gateway_mentions_over_http_and_live() {
    let fixture = Fixture::create();
    let member = |name: &str| format!("m_{}A", &hash(name)[..42]);
    let people = ["rv-owner", "rv-ann", "rv-bob"].map(member);
    let mut port = Port::start(&fixture);
    for (id, seed) in people.iter().zip(["owner", "ann", "bob"]) {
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
    let deny = json!([{"type":"role","id":"everyone","generation":null,"allow":"0","deny":HIDDEN}]);
    let mut first = rights("owner", 1, &[], 0, 0);
    first["channels"][1]["overwrites"] = deny.clone();
    let reply = port.send(first.clone());
    assert_eq!(reply["ok"], true, "{reply}");
    let tokens = ["gw-owner", "gw-ann", "gw-bob"].map(|name| format!("{}A", &hash(name)[..42]));
    let mut revoke = first;
    revoke["revision"] = json!(2);
    revoke["session"] = json!(hash(&tokens[0]));
    revoke["channels"][0]["overwrites"] = deny;
    let resume: Vec<_> = people
        .iter()
        .zip(&tokens)
        .map(|(id, token)| proof(id, token, None))
        .collect();
    let bob = user(&people[2]);
    let requests = json!({"resume":resume,"tokens":tokens,"revoke":revoke,"bob_member":people[2],
        "bob":bob.trim_matches(|c| "<@>".contains(c))});
    let file = fixture.dir.join("mentions.json");
    std::fs::write(&file, serde_json::to_vec(&requests).unwrap()).unwrap();
    let mut mix = std::process::Command::new("mix");
    fixture.configure(&mut mix);
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args([
            "run",
            "--no-start",
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/port/mentions_gateway.exs"
            ),
        ])
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(&file)
        .output()
        .unwrap();
    println!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.status.success());
}
