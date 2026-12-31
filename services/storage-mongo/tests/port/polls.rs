//! Polls: who may start one, what a page shows and what old workers leave.
use super::{
    message_actions::{
        community, delete, edit, forget_limits, moderators, named, page, repeated, row, say, sent,
        sign_in, BOB,
    },
    message_reactions::backdate,
    *,
};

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

fn rows(db: &Database, name: &str) -> Vec<Document> {
    let rows = db.collection::<Document>(name).find(doc! {}).run();
    rows.checked().map(Checked::checked).collect()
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

    roles(&mut port, 0, 0, json!([]));
    for channel in ["general", "nowhere"] {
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

    // A timed-out member sees the poll and starts none.
    assert_eq!(
        port.send(apply_timeout("owner", BOB, 1, 600, "t"))["ok"],
        true
    );
    port.reject(poll("bob", "general", "y", &["Yes"]), "denied");
    let page = seen(&mut port, "bob");
    assert_eq!(page["canPoll"], false);
    assert_eq!(page["messages"][0]["poll"]["voters"], 0);
    assert_eq!(rows(&db, "polls").len(), 4);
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
    let counter = counter_next(&db);
    let again = with(request.clone(), "session", json!(hash("ann-2")));
    let again = repeated(&mut other, again);
    assert_eq!(again["message"], made);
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
    let old = port.send(page("bob", "general"));
    assert!(!old.to_string().contains("oll\""), "{old}");
    let new = seen(&mut port, "bob");
    assert_eq!(new["messages"][0]["poll"], made["poll"]);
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

    // A deletion takes the poll along.
    let gone = delete("ann", "general", "msg-1", "d");
    assert_eq!(port.send(gone)["ok"], true);
    assert_eq!(rows(&db, "polls").len(), 9);
    port.reject(request, "not_found");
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
    }
    let binary = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_POLLS");
    println!("older worker: {}", binary.is_some());
    let kept = rows(&db, "polls");
    if let Some(binary) = binary {
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        assert!(old.send(json!({"op":"ping"})).get("messagePolls").is_none());
        sign_in(&mut old, "-3");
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
        // It edits a question and deletes a poll, and leaves the rest.
        sent(&mut old, edit("ann-3", "general", "msg-2", "e", "Changed"));
        sent(&mut old, say("bob-3", "general", "p2", "Still here"));
        let gone = old.send(delete("ann-3", "general", "msg-3", "d"));
        assert_eq!(gone["ok"], true, "{gone}");
    } else {
        let gone = port.send(delete("ann", "general", "msg-3", "d"));
        assert_eq!(gone["ok"], true, "{gone}");
        let polls = db.collection::<Document>("polls");
        polls.delete_many(doc! {}).run().checked();
        polls.insert_many(&kept).run().checked();
        let at = DateTime::now();
        let edited = doc! {"$set":{"content":"Changed","editedAt":at}};
        let messages = db.collection::<Document>("messages");
        messages
            .update_one(doc! {"_id.seq":2_i64}, edited)
            .run()
            .checked();
        fixture.skip_final_check("the edit has no receipt");
    }
    assert_eq!(rows(&db, "polls"), kept);
    // The poll keeps its question, and what is left of the other shows nothing.
    let page = seen(&mut port, "bob");
    assert_eq!(page["messages"][1]["content"], "Changed");
    assert_eq!(page["messages"][1]["poll"]["question"], "Which one?");
    assert_eq!(page.to_string().matches("\"poll\":").count(), 1);
    let report = command(&fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(report.stdout).unwrap();
    let note = "Note polls: polls that an older worker left when it deleted their message: 1";
    assert!(report.contains(note), "{report}");
}

/// A row that no worker writes is not shown.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_damaged_poll_shows_no_counts() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it damages rows by hand");
    let db = fixture.database();
    let (mut port, _other) = open(&fixture);
    sent(&mut port, poll("ann", "general", "q", &["a", "b"]));
    let polls = db.collection::<Document>("polls");
    let good = rows(&db, "polls");
    let ask = |port: &mut Port| {
        let asks = with(page("bob", "general"), "with", json!(["polls"]));
        port.reject(asks, "unavailable");
        // Whoever does not ask for polls reads on.
        assert_eq!(port.send(page("bob", "general"))["ok"], true);
    };
    for fields in [
        doc! {"counts":[1_i64]},
        doc! {"counts":[2_i64, 0_i64]},
        doc! {"counts":[1_i64, 1_i64]},
        doc! {"voters":2_i64},
        doc! {"question":""},
        doc! {"extra":1},
    ] {
        set(&db, fields);
        ask(&mut port);
        polls.replace_one(doc! {}, &good[0]).run().checked();
    }
    set(&db, doc! {"voters":2_i64});
    port.reject(edit("ann", "general", "msg-1", "e", "x"), "unavailable");
    backdate(&db);
    forget_limits(&db);
    assert_eq!(
        port.send(delete("ann", "general", "msg-1", "d"))["ok"],
        true
    );
}
