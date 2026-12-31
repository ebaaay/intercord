//! Polls: who may start, vote and end, what is counted, races and old workers.
use super::{
    automod::{save, words},
    message_actions::{
        community, delete, edit, forget_limits, ids, marker, moderators, named, page, page_since,
        repeated, row, say, sent, sign_in, ANN, BOB, OWNER,
    },
    message_reactions::{backdate, while_reading},
    *,
};
use std::thread;

const POLL: u64 = 1 << 49;
const SEND: u64 = 1 << 11;
const READ: u64 = 1 << 10 | 1 << 16;
const DAY: i64 = 24 * 3_600_000;

pub fn poll(seed: &str, channel: &str, nonce: &str, answers: &[&str]) -> Value {
    let answers: Vec<_> = answers.iter().map(|text| json!({"text":text})).collect();
    json!({"op":"poll_create","session":hash(seed),"channel":channel,"nonce":nonce,
        "question":"Which one?","answers":answers,"multiple":false,"hours":24})
}

pub fn poll_of(seed: &str, channel: &str, name: &str, question: &str, answers: &[&str]) -> Value {
    with(
        poll(seed, channel, &named(name), answers),
        "question",
        json!(question),
    )
}

pub fn vote(seed: &str, message: &str, answers: &[i32]) -> Value {
    json!({"op":"poll_vote","session":hash(seed),"channel":"general","message":message,
        "answers":answers})
}

pub fn end(seed: &str, message: &str) -> Value {
    json!({"op":"poll_end","session":hash(seed),"channel":"general","message":message})
}

fn with(mut request: Value, field: &str, to: Value) -> Value {
    request[field] = to;
    request
}

/// The page of "general" with its polls.
#[track_caller]
fn seen(port: &mut Port, seed: &str) -> Value {
    let seen = port.send(with(page(seed, "general"), "with", json!(["polls"])));
    assert_eq!(seen["ok"], true, "{seen}");
    seen
}

/// The counts of a poll, how many voted, and the member's own answers.
fn result(poll: &Value) -> (Vec<i64>, i64, Vec<i64>) {
    let answers = poll["answers"].as_array().unwrap();
    let count = |answer: &Value| answer["count"].as_i64().unwrap();
    let own = answers.iter().filter(|answer| answer["me"] == true);
    (
        answers.iter().map(count).collect(),
        poll["voters"].as_i64().unwrap(),
        own.map(|answer| answer["id"].as_i64().unwrap()).collect(),
    )
}

#[track_caller]
fn done(port: &mut Port, request: Value, changed: bool) -> Value {
    let reply = port.send(request.clone());
    assert_eq!(
        (&reply["ok"], &reply["changed"]),
        (&json!(true), &json!(changed)),
        "{request}: {reply}"
    );
    reply["poll"].clone()
}

fn rows(db: &Database, name: &str) -> Vec<Document> {
    let rows = db.collection::<Document>(name).find(doc! {}).run();
    rows.checked().map(Checked::checked).collect()
}

/// Give everyone their whole allowance of votes back.
fn rest(db: &Database) {
    let limits = db.collection::<Document>("reaction_limits");
    limits.delete_many(doc! {}).run().checked();
}

fn set(db: &Database, fields: Document) {
    let polls = db.collection::<Document>("polls");
    let changed = polls.update_one(doc! {}, doc! {"$set":fields});
    assert_eq!(changed.run().checked().matched_count, 1);
}

/// Everyone may start polls, and two workers serve the community.
fn open(fixture: &Fixture) -> (Port, Port) {
    let mut port = community(fixture);
    let mut roles = moderators("owner", 1, &[], 0, json!([]));
    roles["roles"][0]["permissions"] = json!((READ | SEND | POLL).to_string());
    assert_eq!(port.send(roles)["ok"], true);
    let mut other = Port::start(fixture);
    sign_in(&mut other, "-2");
    (port, other)
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_the_right_to_poll_starts_one() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut revision = 1;
    let mut roles = |port: &mut Port, everyone: u64, given: u64, rules: Value| {
        let mut request = moderators("owner", revision, &[BOB], given, rules);
        request["roles"][0]["permissions"] = json!(everyone.to_string());
        assert_eq!(port.send(request)["ok"], true);
        revision += 1;
    };
    let rule = |allow: u64, deny: u64| {
        json!([{"type":"role","id":"mod","generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()}])
    };
    for (n, (everyone, given, rules, may)) in [
        (READ | SEND, POLL, json!([]), true),
        (READ | SEND, 0, json!([]), false),
        (
            READ | SEND,
            !(POLL | 1 << 3) & ((1 << 53) - 1),
            json!([]),
            false,
        ),
        (READ, 1 << 3, json!([]), true),
        (READ | SEND, 0, rule(POLL, 0), true),
        (READ | SEND, POLL, rule(0, POLL), false),
        // A poll is a message, so it needs the right to send one too.
        (READ, POLL, json!([]), false),
        (1 << 10 | SEND, POLL, json!([]), false),
    ]
    .into_iter()
    .enumerate()
    {
        roles(&mut port, everyone, given, rules);
        let request = poll_of("bob", "general", &format!("q{n}"), "Which one?", &["Yes"]);
        let reply = port.send(request);
        assert_eq!(reply["ok"], may, "{n}: {reply}");
        assert!(may || reply["error"] == "denied", "{n}: {reply}");
        if everyone & READ == READ {
            assert_eq!(seen(&mut port, "bob")["canPoll"], may, "{n}");
        }
    }

    // Ann may only read, and votes. What she may not know is all the same to her.
    roles(&mut port, READ, POLL | SEND, json!([]));
    sent(&mut port, say("owner", "general", "p1", "text"));
    done(&mut port, vote("ann", "msg-1", &[1]), true);
    for message in ["msg-4", "msg-99"] {
        port.reject(vote("ann", message, &[1]), "not_found");
        port.reject(end("ann", message), "not_found");
    }
    port.reject(end("ann", "msg-1"), "denied");
    roles(&mut port, 0, 0, json!([]));
    for channel in ["general", "nowhere"] {
        for message in ["msg-1", "msg-4", "msg-99"] {
            for request in [vote("ann", message, &[2]), end("ann", message)] {
                port.reject(with(request, "channel", json!(channel)), "denied");
            }
        }
        port.reject(poll("ann", channel, "x", &["Yes"]), "denied");
    }

    // In an announcement channel, as for any message, and in no voice channel.
    roles(&mut port, READ | SEND, POLL, json!([]));
    let channels = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"other","name":"other","type":"announcement","position":1},
        {"id":"slow","name":"slow","type":"voice","position":2,"slowmode":0}
    ]);
    let changed = port.send(replace_channels("owner", revision, channels));
    assert_eq!(changed["ok"], true, "{changed}");
    port.reject(poll("bob", "other", "x", &["Yes"]), "denied");
    sent(&mut port, poll("owner", "other", "x", &["Yes"]));
    port.reject(poll("owner", "slow", "x", &["Yes"]), "denied");

    // A timed-out member sees the poll, and neither votes, ends nor starts one.
    assert_eq!(
        port.send(apply_timeout("owner", BOB, 1, 600, "t"))["ok"],
        true
    );
    for request in [
        vote("bob", "msg-1", &[1]),
        end("bob", "msg-1"),
        poll("bob", "general", "y", &["Yes"]),
    ] {
        port.reject(request, "denied");
    }
    let page = seen(&mut port, "bob");
    assert_eq!(page["canPoll"], false);
    assert_eq!(result(&page["messages"][0]["poll"]), (vec![1], 1, vec![]));
    assert_eq!(rows(&db, "poll_votes").len(), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_poll_is_a_message_that_is_posted_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    let good = poll("ann", "general", &named("q"), &["Yes", "No"]);
    for (field, value) in [
        ("question", json!("")),
        ("question", json!(" Which?")),
        ("question", json!("Which\none?")),
        ("question", json!("x".repeat(301))),
        ("question", json!("\u{200b}\u{3164}")),
        ("question", json!("Which\u{2028}one?")),
        ("answers", json!([])),
        ("answers", json!(vec![json!({"text":"x"}); 11])),
        ("answers", json!([{"text":""}])),
        ("answers", json!([{"text":"x".repeat(56)}])),
        ("answers", json!([{"text":"\u{202e}oN"}])),
        ("answers", json!([{"text":"x","emoji":"smile"}])),
        ("answers", json!([{"text":"x","emoji":null}])),
        ("answers", json!([{"text":"x","id":1}])),
        ("answers", json!(["x"])),
        ("multiple", json!(1)),
        ("hours", json!(0)),
        ("hours", json!(769)),
        ("hours", json!(1.5)),
        ("nonce", json!("")),
        ("channel", json!("gen eral")),
        ("content", json!("x")),
    ] {
        port.reject(with(good.clone(), field, value), "invalid");
    }
    assert!(rows(&db, "messages").is_empty() && rows(&db, "polls").is_empty());

    let mut request = good.clone();
    request["question"] = json!(format!(
        "<@{}> @everyone, {}?",
        canonical(BOB),
        "🟩".repeat(200)
    ));
    // The limit counts characters, not bytes.
    request["answers"][0]["text"] = json!("🟩".repeat(55));
    request["answers"][1]["emoji"] = json!("❤");
    let made = sent(&mut port, request.clone());
    assert_eq!(made["content"], request["question"]);
    let mut shown = made["poll"].clone();
    let ends = shown["endsAt"].take();
    assert_eq!(
        shown,
        json!({"question":request["question"],"multiple":false,"endsAt":null,"ended":false,
            "voters":0,"answers":[{"id":1,"text":request["answers"][0]["text"],"count":0,"me":false},
                {"id":2,"text":"No","emoji":"❤️","count":0,"me":false}]})
    );
    let time = |text: &Value| DateTime::parse_rfc3339_str(text.as_str().unwrap()).unwrap();
    let open = time(&ends).timestamp_millis() - time(&made["createdAt"]).timestamp_millis();
    assert_eq!(open, DAY);
    // The message is as any other, and its question notifies nobody.
    let stored = row(&db, "general", 1);
    let fields: Vec<_> = stored.keys().map(String::as_str).collect();
    let plain = [
        "_id",
        "author",
        "content",
        "createdAt",
        "messageId",
        "bucket",
    ];
    assert_eq!(fields, plain);
    assert!(rows(&db, "message_mentions").is_empty());

    // A repeat gets the poll as it is now and writes nothing.
    done(&mut port, vote("ann", "msg-1", &[2]), true);
    let counter = counter_next(&db);
    let again = with(request.clone(), "session", json!(hash("ann-2")));
    let again = repeated(&mut other, again);
    assert_eq!(result(&again["message"]["poll"]), (vec![0, 1], 1, vec![2]));
    let mut swapped = request["answers"].clone();
    swapped.as_array_mut().unwrap().reverse();
    for (field, value) in [
        ("answers", swapped),
        ("answers", good["answers"].clone()),
        ("question", json!("Another?")),
        ("multiple", json!(true)),
        ("hours", json!(25)),
    ] {
        port.reject(with(request.clone(), field, value), "conflict");
    }
    // Nor is a poll the message with its question.
    let text = request["question"].as_str().unwrap();
    port.reject(say("ann", "general", "q", text), "conflict");
    sent(&mut port, say("ann", "general", "p", "Which one?"));
    port.reject(poll("ann", "general", &named("p"), &["Yes"]), "conflict");
    assert_eq!(counter_next(&db), counter + 1);
    assert_eq!(rows(&db, "polls").len(), 1);

    // Only whoever asks learns that it is a poll.
    let since = marker(&db, "general", 1);
    let old = port.send(page_since("bob", "general", &since));
    assert!(!old.to_string().contains("oll\""), "{old}");
    done(&mut port, vote("bob", "msg-1", &[1]), true);
    let new = with(
        page_since("bob", "general", &since),
        "with",
        json!(["polls"]),
    );
    let new = port.send(new);
    assert_eq!(ids(&new["updated"]), ["msg-1"]);
    for list in ["updated", "messages"] {
        assert_eq!(result(&new[list][0]["poll"]), (vec![1, 1], 2, vec![1]));
    }
    assert!(new["messages"][1].get("poll").is_none());

    // Nobody edits it. Whoever is not its author learns only that.
    port.reject(edit("ann", "general", "msg-1", "e", "Changed"), "invalid");
    port.reject(edit("bob", "general", "msg-1", "e", "Changed"), "denied");
    sent(&mut port, edit("ann", "general", "msg-2", "e", "Changed"));
    // The limits of messages hold for polls.
    for n in 0..8 {
        sent(
            &mut port,
            poll("ann", "general", &format!("l{n}"), &["Yes"]),
        );
    }
    port.limited(poll("ann", "general", "l8", &["Yes"]));
    sent(&mut port, poll("bob", "slow", "s1", &["Yes"]));
    assert!(port.limited(poll("bob", "slow", "s2", &["Yes"])).1);

    // A deletion takes the poll and its votes along.
    let gone = delete("ann", "general", "msg-1", "d");
    assert_eq!(port.send(gone)["ok"], true);
    assert_eq!(rows(&db, "polls").len(), 9);
    assert!(rows(&db, "poll_votes").is_empty());
    for request in [vote("bob", "msg-1", &[]), end("ann", "msg-1"), request] {
        port.reject(request, "not_found");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_vote_is_the_whole_choice() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    let ten: Vec<_> = (1..=10).map(|n| format!("Answer {n}")).collect();
    let ten: Vec<_> = ten.iter().map(String::as_str).collect();
    sent(&mut port, poll("ann", "general", "q1", &ten));
    let several = with(
        poll("ann", "general", "q2", &["a", "b", "c"]),
        "multiple",
        json!(true),
    );
    sent(&mut port, several);

    // One answer of a single choice, and only those that there are.
    for bad in [&[1, 2][..], &[11], &[0], &[-1], &[1, 1]] {
        port.reject(vote("bob", "msg-1", bad), "invalid");
    }
    for bad in [&[4][..], &[1, 4], &[2, 2]] {
        port.reject(vote("bob", "msg-2", bad), "invalid");
    }
    let bad = with(vote("bob", "msg-1", &[]), "answers", json!(["1"]));
    port.reject(bad, "invalid");
    assert!(rows(&db, "poll_votes").is_empty());

    // The same vote again, through either worker, changes nothing.
    done(&mut port, vote("bob", "msg-1", &[]), false);
    let first = done(&mut port, vote("bob", "msg-1", &[10]), true);
    assert_eq!(result(&first).0[9], 1);
    let (counter, vote_row) = (counter_next(&db), rows(&db, "poll_votes"));
    assert_eq!(
        done(&mut other, vote("bob-2", "msg-1", &[10]), false),
        first
    );
    assert_eq!(
        (counter_next(&db), rows(&db, "poll_votes")),
        (counter, vote_row)
    );
    // Another one takes its place, and none at all takes it back.
    let moved = done(&mut other, vote("bob-2", "msg-1", &[1]), true);
    assert_eq!(result(&moved), ([&[1][..], &[0; 9]].concat(), 1, vec![1]));
    let back = done(&mut port, vote("bob", "msg-1", &[]), true);
    assert_eq!(result(&back), (vec![0; 10], 0, vec![]));
    assert!(rows(&db, "poll_votes").is_empty());

    // The order of several does not matter. Voters are people, not votes.
    done(&mut port, vote("bob", "msg-2", &[3, 1]), true);
    done(&mut port, vote("bob", "msg-2", &[1, 3]), false);
    let both = done(&mut port, vote("ann", "msg-2", &[2, 3]), true);
    assert_eq!(result(&both), (vec![1, 1, 2], 2, vec![2, 3]));
    let fewer = done(&mut port, vote("bob", "msg-2", &[1]), true);
    assert_eq!(result(&fewer), (vec![1, 1, 1], 2, vec![1]));

    // Votes and reactions share twenty changes, and what changes nothing is free.
    rest(&db);
    for n in 0..19 {
        done(&mut port, vote("bob", "msg-1", &[n % 2 + 1]), true);
        done(&mut port, vote("bob", "msg-1", &[n % 2 + 1]), false);
    }
    let react = json!({"op":"react","session":hash("owner"),"channel":"general",
        "message":"msg-1","emoji":"👍","reacted":true});
    assert_eq!(port.send(react.clone())["ok"], true);
    let joined = with(react, "session", json!(hash("bob")));
    assert_eq!(port.send(joined)["ok"], true);
    // Time gives some of it back, so set when the whole is there again.
    let full = DateTime::from_millis(DateTime::now().timestamp_millis() + 9_900);
    let limits = db.collection::<Document>("reaction_limits");
    let limited = doc! {"$set":{"until":full}};
    let updated = limits.update_one(doc! {"_id.member":BOB}, limited);
    assert_eq!(updated.run().checked().matched_count, 1);
    port.limited(vote("bob", "msg-1", &[5]));

    // It outlives both workers.
    drop((port, other));
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-3");
    let page = seen(&mut port, "ann-3");
    assert_eq!(result(&page["messages"][0]["poll"]).1, 1);
    assert_eq!(
        result(&page["messages"][1]["poll"]),
        (vec![1, 1, 1], 2, vec![2, 3])
    );
}

/// Ten members vote at once through two workers, change their minds and leave.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_counts_are_those_of_the_votes() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    let asked = poll("owner", "general", "q", &["a", "b", "c"]);
    sent(&mut port, with(asked, "multiple", json!(true)));
    let people: Vec<_> = ('a'..='j')
        .map(|c| (format!("m_{}A", c.to_string().repeat(42)), c))
        .collect();
    for (n, (member, seed)) in people.iter().enumerate() {
        let port = if n % 2 == 0 { &mut port } else { &mut other };
        let joined = port.send(proof(member, &format!("voter-{seed}"), Some(0)));
        assert_eq!(joined["revision"], 1, "{joined}");
    }
    let choice = |n: usize, round: usize| -> Vec<i32> {
        let chosen = (n * 3 + round * 5) % 8;
        (1..=3).filter(|id| chosen >> (id - 1) & 1 == 1).collect()
    };
    let agree = |port: &mut Port, round: Option<usize>| {
        let mut counts = vec![0; 3];
        let votes = rows(&db, "poll_votes");
        for vote in &votes {
            for id in vote.get_array("answers").unwrap() {
                counts[id.as_i32().unwrap() as usize - 1] += 1;
            }
        }
        let shown = result(&seen(port, "owner")["messages"][0]["poll"]);
        assert_eq!((shown.0, shown.1), (counts.clone(), votes.len() as i64));
        if let Some(round) = round {
            let mut asked = vec![0; 3];
            for id in (0..10).flat_map(|n| choice(n, round)) {
                asked[id as usize - 1] += 1;
            }
            assert_eq!(counts, asked, "round {round}");
        }
    };
    for round in 0..4 {
        thread::scope(|scope| {
            for (half, port) in [&mut port, &mut other].into_iter().enumerate() {
                let people = &people;
                scope.spawn(move || {
                    for n in (half..10).step_by(2) {
                        let seed = format!("voter-{}", people[n].1);
                        let reply = port.send(vote(&seed, "msg-1", &choice(n, round)));
                        assert_eq!(reply["ok"], true, "{reply}");
                    }
                });
            }
        });
        agree(&mut port, Some(round));
    }

    // Whoever leaves, is kicked or banned has voted all the same, as in Discord.
    let before = rows(&db, "poll_votes");
    let leave = json!({"op":"leave","session":hash("voter-a")});
    assert_eq!(port.send(leave)["ok"], true);
    assert_eq!(port.send(kick("owner", &people[1].0, 1, "k"))["ok"], true);
    let ban = json!({"op":"ban","session":hash("owner"),"target":people[2].0,"request_id":"b"});
    assert_eq!(port.send(ban)["ok"], true);
    for (seed, port) in [("voter-a", &mut port), ("voter-b", &mut other)] {
        let refused = port.send(vote(seed, "msg-1", &[1]));
        assert_eq!(refused["error"], "unauthorized", "{refused}");
    }
    assert_eq!(rows(&db, "poll_votes"), before);
    agree(&mut port, None);
    // Back again, they find their vote and change it.
    let back = port.send(proof(&people[0].0, "voter-a2", Some(2)));
    assert_eq!(back["active"], true, "{back}");
    done(&mut port, vote("voter-a2", "msg-1", &choice(0, 3)), false);
    done(
        &mut port,
        vote("voter-a2", "msg-1", &[]),
        !choice(0, 3).is_empty(),
    );
    agree(&mut port, None);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn no_vote_counts_after_the_end() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    sent(&mut port, poll("ann", "general", "q", &["a", "b"]));
    done(&mut port, vote("bob", "msg-1", &[1]), true);
    // Not even the owner of the community ends somebody else's.
    port.reject(end("owner", "msg-1"), "denied");
    port.reject(end("bob", "msg-1"), "denied");

    // The clock alone ends it. Nothing is written for that.
    let soon = DateTime::from_millis(DateTime::now().timestamp_millis() + DAY);
    set(&db, doc! {"endsAt":DateTime::now()});
    let before = (
        counter_next(&db),
        rows(&db, "polls"),
        rows(&db, "poll_votes"),
    );
    for (port, tag) in [(&mut port, ""), (&mut other, "-2")] {
        let [ann, bob] = ["ann", "bob"].map(|name| format!("{name}{tag}"));
        port.reject(vote(&bob, "msg-1", &[2]), "conflict");
        port.reject(vote(&bob, "msg-1", &[]), "conflict");
        port.reject(vote(&ann, "msg-1", &[1]), "conflict");
        // A repeat still learns that its vote counted.
        let same = done(port, vote(&bob, "msg-1", &[1]), false);
        assert_eq!(
            (&same["ended"], result(&same)),
            (&json!(true), (vec![1, 0], 1, vec![1]))
        );
        assert_eq!(done(port, end(&ann, "msg-1"), false)["ended"], true);
        assert_eq!(seen(port, &bob)["messages"][0]["poll"], same);
    }
    let after = (
        counter_next(&db),
        rows(&db, "polls"),
        rows(&db, "poll_votes"),
    );
    assert_eq!(before, after);

    // Two workers: a vote and the end at the same moment, in either order. The
    // first one waits after it has read the poll.
    set(&db, doc! {"endsAt":soon});
    let mut during = while_reading(&fixture, "polls", (&mut port, &mut other));
    let late = during(vote("owner", "msg-1", &[2]), end("ann-2", "msg-1"));
    assert_eq!(late, json!({"ok":false,"error":"conflict"}));
    drop(during);
    assert_eq!(rows(&db, "poll_votes").len(), 1);
    assert_eq!(
        done(&mut other, end("ann-2", "msg-1"), false)["ended"],
        true
    );
    let polls = db.collection::<Document>("polls");
    polls
        .update_one(doc! {}, doc! {"$unset":{"endedAt":""}})
        .run()
        .checked();
    let mut during = while_reading(&fixture, "polls", (&mut port, &mut other));
    let ended = during(end("ann", "msg-1"), vote("owner-2", "msg-1", &[2]));
    assert_eq!(ended["changed"], true, "{ended}");
    assert_eq!(result(&ended["poll"]).0, [1, 1]);
    drop(during);

    // At once, many times. Whatever was accepted is counted, and nothing else.
    for round in 0..12 {
        rest(&db);
        polls
            .update_one(doc! {}, doc! {"$unset":{"endedAt":""}})
            .run()
            .checked();
        let own = rows(&db, "poll_votes").len();
        let (voted, ended) = thread::scope(|scope| {
            let port = &mut port;
            let choice = [round % 2 + 1];
            let voted = scope.spawn(move || port.send(vote("ann", "msg-1", &choice)));
            let ended = other.send(end("ann-2", "msg-1"));
            (voted.join().unwrap(), ended)
        });
        assert_eq!(ended["changed"], true, "{ended}");
        let page = seen(&mut port, "ann");
        let (counts, voters, mine) = result(&page["messages"][0]["poll"]);
        assert_eq!(page["messages"][0]["poll"]["ended"], true);
        assert_eq!(counts.iter().sum::<i64>(), voters);
        assert_eq!(voters as usize, rows(&db, "poll_votes").len());
        if voted["ok"] == true {
            assert_eq!(mine, [i64::from(round % 2 + 1)]);
            // What the end answered is final.
            assert_eq!(result(&ended["poll"]).0, counts);
        } else {
            assert_eq!(voted["error"], "conflict", "{voted}");
            assert_eq!(voters as usize, own);
        }
    }
}

/// A message that goes or a right that is lost while a vote waits.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_waiting_vote_checks_again() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    for n in 1..=3 {
        sent(
            &mut port,
            poll("ann", "general", &format!("q{n}"), &["a", "b"]),
        );
    }
    let refused = |error: &str| json!({"ok":false,"error":error});
    let mut during = while_reading(&fixture, "polls", (&mut port, &mut other));
    let gone = delete("ann-2", "general", "msg-1", "d");
    assert_eq!(
        during(vote("bob", "msg-1", &[1]), gone),
        refused("not_found")
    );
    let hidden = json!([{"type":"role","id":"everyone","generation":null,"allow":"0",
        "deny":"1024"}]);
    let closed = moderators("owner-2", 2, &[], 0, hidden);
    assert_eq!(
        during(vote("bob", "msg-2", &[1]), closed),
        refused("denied")
    );
    let back = moderators("owner-2", 3, &[], 0, json!([]));
    assert_eq!(during(vote("owner", "msg-2", &[1]), back)["changed"], true);
    let muted = apply_timeout("owner-2", ANN, 1, 600, "t");
    assert_eq!(during(end("ann", "msg-2"), muted), refused("denied"));
    let kicked = kick("owner-2", BOB, 1, "k");
    assert_eq!(
        during(vote("bob", "msg-2", &[1]), kicked),
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    let banned = json!({"op":"ban","session":hash("owner-2"),"target":ANN,"request_id":"b"});
    assert_eq!(
        during(end("ann", "msg-3"), banned)["error"],
        // The timeout answers before the poll is read, so the ban comes after it.
        "denied"
    );
    drop(during);
    let votes = rows(&db, "poll_votes");
    assert_eq!(votes.len(), 1);
    let voter = votes[0].get_document("_id").unwrap().get_str("member");
    assert_eq!(voter, Ok(OWNER));
    assert!(rows(&db, "polls")
        .iter()
        .all(|row| !row.contains_key("endedAt")));
}

/// The commit happens, its answer is lost and the command runs again. It still
/// says that something changed, so that the channel is told.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_vote_and_an_end_with_a_lost_answer_happen_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, _other) = open(&fixture);
    sent(&mut port, poll("ann", "general", "q", &["a", "b"]));
    let log = || rows(&db, "message_changes").len();
    for (n, request) in [vote("ann", "msg-1", &[2]), end("ann", "msg-1")]
        .into_iter()
        .enumerate()
    {
        let later = doc! {
            "failCommands": ["commitTransaction"], "errorCode": 251,
            "errorLabels": ["TransientTransactionError"]
        };
        let reply = super::deadlines::lose_answer(
            &fixture,
            &mut port,
            40_000,
            later,
            doc! {"times":1},
            request.clone(),
            || log() == n + 1,
        );
        assert_eq!(
            (&reply["ok"], &reply["changed"]),
            (&json!(true), &json!(true)),
            "{reply}"
        );
        assert_eq!(result(&reply["poll"]), (vec![0, 1], 1, vec![2]));
        done(&mut port, request, false);
        assert_eq!(log(), n + 1);
    }
}

/// With the program of a worker from before polls, in the variable below, it is
/// what that worker really answers and leaves.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_worker_from_before_polls_serves_the_channel() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, _other) = open(&fixture);
    sent(&mut port, say("bob", "general", "p", "text"));
    for n in 0..2 {
        sent(
            &mut port,
            poll("ann", "general", &format!("q{n}"), &["a", "b"]),
        );
        done(
            &mut port,
            vote("bob", &format!("msg-{}", n + 2), &[1]),
            true,
        );
    }
    let binary = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_POLLS");
    println!("older worker: {}", binary.is_some());
    let kept = ["polls", "poll_votes"].map(|name| rows(&db, name));
    if let Some(binary) = binary {
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        assert!(old.send(json!({"op":"ping"})).get("messagePolls").is_none());
        sign_in(&mut old, "-3");
        old.reject(vote("bob-3", "msg-2", &[2]), "invalid");
        let asks = with(page("bob-3", "general"), "with", json!(["polls"]));
        old.reject(asks, "invalid");
        let mut same = |request: &dyn Fn(&str) -> Value| {
            let theirs = old.send(request("bob-3"));
            assert_eq!(theirs["ok"], true, "{theirs}");
            assert_eq!(theirs, port.send(request("bob")));
        };
        same(&history);
        same(&|seed| history_page(seed, None));
        same(&|seed| page(seed, "general"));
        same(&|seed| page_since(seed, "general", marker(&db, "general", 1)));
        // It edits a question and deletes a poll, and leaves the rest.
        sent(&mut old, edit("ann-3", "general", "msg-2", "e", "Changed"));
        sent(&mut old, say("bob-3", "general", "p2", "Still here"));
        let gone = old.send(delete("ann-3", "general", "msg-3", "d"));
        assert_eq!(gone["ok"], true, "{gone}");
    } else {
        let gone = port.send(delete("ann", "general", "msg-3", "d"));
        assert_eq!(gone["ok"], true, "{gone}");
        for (name, kept) in ["polls", "poll_votes"].into_iter().zip(&kept) {
            let rows = db.collection::<Document>(name);
            rows.delete_many(doc! {}).run().checked();
            rows.insert_many(kept).run().checked();
        }
        let at = DateTime::now();
        let edited = doc! {"$set":{"content":"Changed","editedAt":at}};
        let messages = db.collection::<Document>("messages");
        messages
            .update_one(doc! {"_id.seq":2_i64}, edited)
            .run()
            .checked();
        fixture.skip_final_check("the edit has no receipt");
    }
    assert_eq!(["polls", "poll_votes"].map(|name| rows(&db, name)), kept);
    // The poll keeps its question, and what is left of the other shows nothing.
    let page = seen(&mut port, "bob");
    assert_eq!(page["messages"][1]["content"], "Changed");
    let poll = &page["messages"][1]["poll"];
    assert_eq!(
        (&poll["question"], result(poll)),
        (&json!("Which one?"), (vec![1, 0], 1, vec![1]))
    );
    assert_eq!(page.to_string().matches("\"poll\":").count(), 1);
    port.reject(vote("bob", "msg-3", &[2]), "not_found");
    port.reject(end("ann", "msg-3"), "not_found");
    let report = command(&fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(report.stdout).unwrap();
    let note = "Note polls: polls that an older worker left when it deleted their message: 1";
    assert!(report.contains(note), "{report}");
}

/// A row that no worker writes is not shown, voted on or ended.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_damaged_poll_shows_no_counts() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it damages rows by hand");
    let db = fixture.database();
    let (mut port, _other) = open(&fixture);
    sent(&mut port, poll("ann", "general", "q", &["a", "b"]));
    done(&mut port, vote("bob", "msg-1", &[1]), true);
    let polls = db.collection::<Document>("polls");
    let votes = db.collection::<Document>("poll_votes");
    let (good, own) = (rows(&db, "polls"), rows(&db, "poll_votes"));
    let ask = |port: &mut Port| {
        let asks = with(page("bob", "general"), "with", json!(["polls"]));
        for request in [asks, vote("bob", "msg-1", &[2])] {
            port.reject(request, "unavailable");
        }
        // Whoever does not ask for polls reads on.
        assert_eq!(port.send(page("bob", "general"))["ok"], true);
    };
    for fields in [
        doc! {"counts":[1_i64]},
        doc! {"counts":[2_i64, 0_i64]},
        doc! {"counts":[1_i64, 1_i64]},
        doc! {"counts":[0_i64, 1_i64]},
        doc! {"voters":2_i64},
        doc! {"question":""},
        doc! {"extra":1},
    ] {
        set(&db, fields);
        ask(&mut port);
        polls.replace_one(doc! {}, &good[0]).run().checked();
    }
    for answers in [vec![3], vec![1, 2], vec![2], vec![]] {
        let changed = doc! {"$set":{"answers":answers}};
        votes.update_one(doc! {}, changed).run().checked();
        ask(&mut port);
        votes.replace_one(doc! {}, &own[0]).run().checked();
    }
    set(&db, doc! {"voters":2_i64});
    port.reject(end("ann", "msg-1"), "unavailable");
    port.reject(edit("ann", "general", "msg-1", "e", "x"), "unavailable");
    backdate(&db);
    forget_limits(&db);
    assert_eq!(
        port.send(delete("ann", "general", "msg-1", "d"))["ok"],
        true
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_deleted_poll_takes_only_its_own_votes() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, _) = open(&fixture);
    let voted = |port: &mut Port, seed: &str, channel: &str, message: &str| {
        done(
            port,
            with(vote(seed, message, &[1]), "channel", json!(channel)),
            true,
        );
    };
    for n in 1..=3 {
        let name = format!("n{n}");
        sent(&mut port, poll("ann", "general", &name, &["a", "b"]));
        for seed in ["ann", "bob"] {
            voted(&mut port, seed, "general", &format!("msg-{n}"));
        }
    }
    sent(&mut port, poll("ann", "other", "o", &["a", "b"]));
    voted(&mut port, "bob", "other", "msg-1");
    let gone = delete("ann", "general", "msg-2", "d");
    assert_eq!(port.send(gone)["ok"], true);
    let left = rows(&db, "poll_votes").into_iter().map(|row| {
        let key = row.get_document("_id").unwrap();
        let channel = key.get_str("channel").unwrap().to_owned();
        (channel, key.get_i64("seq").unwrap())
    });
    let mut left: Vec<_> = left.collect();
    left.sort();
    let kept = [
        ("general", 1),
        ("general", 1),
        ("general", 3),
        ("general", 3),
        ("other", 1),
    ];
    assert_eq!(left, kept.map(|(channel, seq)| (channel.to_owned(), seq)));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn member_polls_over_http() {
    let fixture = Fixture::create();
    let [owner, reader] =
        ["poll-owner", "poll-reader"].map(|name| format!("m_{}A", &hash(name)[..42]));
    let mut port = Port::start(&fixture);
    for (member, seed) in [(&owner, "owner"), (&reader, "bob")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let channels = ["general", "open", "staff"];
    let listed = channels
        .iter()
        .enumerate()
        .map(|(n, id)| json!({"id":id,"name":id,"type":"text","position":n}));
    assert_eq!(
        port.send(replace_channels("owner", 0, listed.collect()))["ok"],
        true
    );
    // Everyone may start polls in "open", and only the owner sees "staff".
    let rules = [(0, 0), (POLL, 0), (0, 1 << 10)];
    let mut roles = moderators("owner", 1, &[], 0, json!([]));
    let channels = channels.iter().zip(rules).map(|(id, (allow, deny))| {
        json!({"id":id,"overwrites":[{"type":"role","id":"everyone","generation":null,
            "allow":allow.to_string(),"deny":deny.to_string()}]})
    });
    roles["channels"] = channels.collect();
    assert_eq!(port.send(roles)["ok"], true);
    let rule = with(words(&["forbidden"]), "custom_message", json!("Not here."));
    assert_eq!(
        port.send(save("owner", 0, "rule", json!([rule])))["ok"],
        true
    );

    let tokens =
        ["gateway-poll-owner", "gateway-poll-bob"].map(|name| format!("{}A", &hash(name)[..42]));
    let requests = json!({
        "resume": [proof(&owner, &tokens[0], None), proof(&reader, &tokens[1], None)],
        "tokens": tokens,
    });
    let file = fixture.dir.join("polls.json");
    fs::write(&file, serde_json::to_vec(&requests).unwrap()).unwrap();
    let mut mix = std::process::Command::new("mix");
    fixture.configure(&mut mix);
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args([
            "run",
            "--no-start",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port/polls.exs"),
        ])
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(&file)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
