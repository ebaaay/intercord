//! Forum write limits against the real worker and a real replica set.
use super::*;
use std::{sync::Barrier, thread, time::Duration};

const QUICK_SLOWMODE: Duration = Duration::from_secs(3);

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

fn join(port: &mut Port, id: &str, seed: &str) {
    assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
}

fn resume(port: &mut Port, id: &str, seed: &str) {
    assert_eq!(port.send(proof(id, seed, None))["active"], true);
}

/// Two forums without slowmode, two with a long one, one with a short one and
/// a text channel with a long one.
fn channels() -> Value {
    let tags = forum_tags(&[("bug", "Bug", false, false)]);
    let forum = |id: &str, position: i64, slowmode: u64| {
        json!({"id":id,"name":id,"type":"forum","parentId":null,"position":position,
            "topic":null,"slowmode":slowmode,"overwrites":[],
            "forum":{"guidelines":"Be kind.","tags":tags}})
    };
    json!([
        {"id":"general","name":"general","type":"text","parentId":null,
         "position":0,"topic":null,"slowmode":3600,"overwrites":[]},
        forum("open", 1, 0),
        forum("open-too", 2, 0),
        forum("slow", 3, 3600),
        forum("slow-too", 4, 3600),
        forum("quick", 5, QUICK_SLOWMODE.as_secs())
    ])
}

fn thread_post(seed: &str, channel: &str, nonce: &str) -> Value {
    forum_post(seed, channel, nonce, "A title", &[], "A starter")
}

fn accepted(port: &mut Port, request: Value) -> Value {
    let response = port.send(request);
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["replay"], false, "{response}");
    response
}

fn thread_id(response: &Value) -> String {
    response["thread"]["id"].as_str().unwrap().to_owned()
}

fn replayed(port: &mut Port, request: Value, original: &Value) {
    let mut expected = original.clone();
    expected["replay"] = json!(true);
    assert_eq!(port.send(request), expected);
}

/// Rows that only an accepted forum write may add.
fn rows(db: &Database) -> [u64; 5] {
    [
        "forum_threads",
        "forum_messages",
        "forum_nonces",
        "audit",
        "outbox",
    ]
    .map(|name| {
        db.collection::<Document>(name)
            .count_documents(doc! {})
            .run()
            .checked()
    })
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn burst_is_shared_by_posts_and_replies() {
    let fixture = Fixture::create();
    let (owner, writer, other) = (member('a'), member('b'), member('c'));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "owner");
    join(&mut port, &writer, "writer");
    join(&mut port, &other, "other");
    assert_eq!(
        port.send(replace_channels("owner", 0, channels())),
        json!({"ok":true,"revision":1})
    );

    // Four posts and six replies, in two threads, use up one allowance.
    let mut threads = Vec::new();
    for i in 0..4 {
        threads.push(accepted(
            &mut port,
            thread_post("writer", "open", &format!("post-{i}")),
        ));
    }
    let first = thread_id(&threads[0]);
    let mut last_reply = Value::Null;
    for i in 0..6 {
        last_reply = accepted(
            &mut port,
            forum_reply(
                "writer",
                &thread_id(&threads[i % 2]),
                &format!("reply-{i}"),
                "Again",
            ),
        );
    }
    let db = fixture.database();
    let before = (counter_next(&db), rows(&db));
    port.reject(thread_post("writer", "open", "post-over"), "rate_limited");
    port.reject(
        forum_reply("writer", &first, "reply-over", "Again"),
        "rate_limited",
    );

    // Exact retries keep returning their receipt, and a changed retry is still
    // a conflict. Nothing above or here leaves a row behind.
    replayed(
        &mut port,
        thread_post("writer", "open", "post-0"),
        &threads[0],
    );
    replayed(
        &mut port,
        forum_reply("writer", &thread_id(&threads[1]), "reply-5", "Again"),
        &last_reply,
    );
    port.reject(
        forum_reply("writer", &thread_id(&threads[1]), "reply-5", "Changed"),
        "conflict",
    );
    assert_eq!((counter_next(&db), rows(&db)), before);

    // Another member and another forum have their own allowance.
    accepted(&mut port, forum_reply("other", &first, "other-0", "Hello"));
    accepted(&mut port, thread_post("writer", "open-too", "elsewhere"));

    // A new worker with a new session does not reset it.
    drop(port);
    let mut port = Port::start(&fixture);
    resume(&mut port, &writer, "writer-again");
    port.reject(
        thread_post("writer-again", "open", "post-restart"),
        "rate_limited",
    );

    // Retries made while limited did not extend the ten seconds.
    thread::sleep(Duration::from_secs(10));
    accepted(&mut port, thread_post("writer-again", "open", "post-over"));

    // Retries and moderator updates never use the allowance, and the owner has
    // no exemption from the burst limit.
    resume(&mut port, &owner, "owner-again");
    for i in 0..12 {
        let pinned = forum_update(
            "owner-again",
            &first,
            &format!("pin-{i}"),
            Some(i % 2 == 0),
            None,
            None,
        );
        assert_eq!(port.send(pinned)["ok"], true);
    }
    for i in 0..10 {
        let request = thread_post("owner-again", "open", &format!("owner-{i}"));
        let response = accepted(&mut port, request.clone());
        replayed(&mut port, request, &response);
    }
    port.reject(
        thread_post("owner-again", "open", "owner-over"),
        "rate_limited",
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn slowmode_is_per_member_and_channel() {
    let fixture = Fixture::create();
    let ids = [member('a'), member('b'), member('c'), member('d')];
    let seeds = ["owner", "writer", "admin", "moderator"];
    let mut port = Port::start(&fixture);
    for (id, seed) in ids.iter().zip(seeds) {
        join(&mut port, id, seed);
    }
    assert_eq!(
        port.send(replace_channels("owner", 0, channels())),
        json!({"ok":true,"revision":1})
    );
    let overwrites = channels()
        .as_array()
        .unwrap()
        .iter()
        .map(|channel| json!({"id":channel["id"],"overwrites":[]}))
        .collect::<Vec<_>>();
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("owner"),"revision":1,
            "roles":[
                {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
                {"id":"admin","name":"Admin","position":2,"color":null,"hoist":false,"permissions":"8"},
                {"id":"moderator","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"1099511627776"}
            ],
            "assignments":[
                {"member":ids[2],"generation":1,"roleIds":["admin"]},
                {"member":ids[3],"generation":1,"roleIds":["moderator"]}
            ],
            "channels":overwrites
        })),
        json!({"ok":true,"revision":2})
    );

    // Refused for a second write of either kind, then accepted after the wait.
    let quick = accepted(&mut port, thread_post("writer", "quick", "quick-post"));
    port.reject(
        thread_post("writer", "quick", "quick-second"),
        "rate_limited",
    );
    let quick_reply = forum_reply("writer", &thread_id(&quick), "quick-reply", "Later");
    port.reject(quick_reply.clone(), "rate_limited");
    thread::sleep(QUICK_SLOWMODE);
    accepted(&mut port, quick_reply);
    port.reject(
        thread_post("writer", "quick", "quick-second"),
        "rate_limited",
    );
    thread::sleep(QUICK_SLOWMODE);
    accepted(&mut port, thread_post("writer", "quick", "quick-second"));

    // The same people are exempt as in a text channel with slowmode.
    let slow = accepted(&mut port, thread_post("writer", "slow", "slow-post"));
    let thread = thread_id(&slow);
    for (seed, exempt) in seeds.into_iter().zip([true, false, true, false]) {
        let mut text = post(seed, "First");
        text["nonce"] = json!("text-first");
        accepted(&mut port, text.clone());
        text["nonce"] = json!("text-second");
        let second = forum_reply(seed, &thread, "slow-second", "Second");
        if seed != "writer" {
            accepted(&mut port, forum_reply(seed, &thread, "slow-first", "First"));
        }
        if exempt {
            accepted(&mut port, text);
            accepted(&mut port, second);
            accepted(&mut port, thread_post(seed, "slow", "slow-third"));
        } else {
            port.reject(text, "rate_limited");
            port.reject(second, "rate_limited");
        }
    }

    // Another forum with slowmode is separate, and retries are free.
    accepted(
        &mut port,
        thread_post("writer", "slow-too", "slow-too-post"),
    );
    let db = fixture.database();
    let before = (counter_next(&db), rows(&db));
    replayed(&mut port, thread_post("writer", "slow", "slow-post"), &slow);
    assert_eq!((counter_next(&db), rows(&db)), before);

    // A crash of both processes, a new session and a rejoin all keep it.
    drop(port);
    let mut fixture = fixture;
    fixture.stop();
    fixture.start();
    fixture.database();
    let mut port = Port::start(&fixture);
    resume(&mut port, &ids[1], "restarted");
    port.reject(
        thread_post("restarted", "slow", "after-restart"),
        "rate_limited",
    );
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("restarted")}))["ok"],
        true
    );
    assert_eq!(
        port.send(proof(&ids[1], "rejoined", Some(2)))["revision"],
        3
    );
    port.reject(
        forum_reply("rejoined", &thread, "after-rejoin", "Again"),
        "rate_limited",
    );
    replayed(
        &mut port,
        thread_post("rejoined", "slow", "slow-post"),
        &slow,
    );

    // The lookup reads one index entry per event name, not the member's
    // history or the collection.
    let plan = fixture
        .database()
        .run_command(doc! {
            "explain": {
                "find": "audit",
                "filter": {
                    "_id.origin": ORIGIN, "_id.community": COMMUNITY, "channel": "slow",
                    "actor": &ids[0], "event": {"$in": ["forum_post_created", "forum_reply_created"]}
                },
                "sort": {"createdAt": -1},
                "limit": 1
            },
            "verbosity": "executionStats"
        })
        .run()
        .checked();
    let stats = plan.get_document("executionStats").unwrap();
    assert_eq!(stats.get_i32("nReturned"), Ok(1));
    assert!(stats.get_i32("totalKeysExamined").unwrap() <= 3, "{stats}");
    assert!(stats.get_i32("totalDocsExamined").unwrap() <= 2, "{stats}");
}

/// Send both requests at once, each through its own worker process.
fn race(ports: &mut [Port; 2], requests: [Value; 2]) {
    let barrier = Barrier::new(2);
    let answers = thread::scope(|scope| {
        let running = ports
            .iter_mut()
            .zip(requests)
            .map(|(port, request)| {
                let barrier = &barrier;
                scope.spawn(move || {
                    barrier.wait();
                    port.send(request)
                })
            })
            .collect::<Vec<_>>();
        running
            .into_iter()
            .map(|run| run.join().unwrap())
            .collect::<Vec<_>>()
    });
    let limited = json!({"ok":false,"error":"rate_limited"});
    assert!(
        answers.iter().filter(|answer| answer["ok"] == true).count() == 1
            && answers.iter().filter(|answer| **answer == limited).count() == 1,
        "{answers:?}"
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn concurrent_writes_cannot_both_pass() {
    let fixture = Fixture::create();
    let owner = member('a');
    let mut ports = [Port::start(&fixture), Port::start(&fixture)];
    join(&mut ports[0], &owner, "owner");
    assert_eq!(
        ports[0].send(replace_channels("owner", 0, channels())),
        json!({"ok":true,"revision":1})
    );
    let thread = thread_id(&accepted(
        &mut ports[0],
        thread_post("owner", "slow", "slow-thread"),
    ));
    let open = thread_id(&accepted(
        &mut ports[0],
        thread_post("owner", "open", "open-thread"),
    ));

    // Several members, because one pair can happen to run one after the other.
    for letter in 'b'..='g' {
        let id = member(letter);
        let seeds = [format!("{letter}-0"), format!("{letter}-1")];
        join(&mut ports[0], &id, &seeds[0]);
        resume(&mut ports[1], &id, &seeds[1]);

        race(
            &mut ports,
            [
                thread_post(&seeds[0], "slow", "race-post"),
                forum_reply(&seeds[1], &thread, "race-reply", "Me too"),
            ],
        );

        // Nine writes leave room for one.
        for i in 0..9 {
            accepted(
                &mut ports[i % 2],
                forum_reply(&seeds[i % 2], &open, &format!("fill-{i}"), "Fill"),
            );
        }
        race(
            &mut ports,
            [
                forum_reply(&seeds[0], &open, "last-0", "Last"),
                forum_reply(&seeds[1], &open, "last-1", "Last"),
            ],
        );
    }
}
