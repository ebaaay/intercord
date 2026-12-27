//! Forum write limits against the real worker and a real replica set.
use super::*;
use mongodb::{options::IndexOptions, IndexModel};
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
    let post_nonces = [(); 4].map(|()| test_nonce());
    let reply_nonces = [(); 6].map(|()| test_nonce());
    let refused_post = test_nonce();
    let threads = post_nonces
        .each_ref()
        .map(|nonce| accepted(&mut port, thread_post("writer", "open", nonce)));
    let first = thread_id(&threads[0]);
    let mut last_reply = Value::Null;
    for (i, nonce) in reply_nonces.iter().enumerate() {
        last_reply = accepted(
            &mut port,
            forum_reply("writer", &thread_id(&threads[i % 2]), nonce, "Again"),
        );
    }
    let db = fixture.database();
    let before = (counter_next(&db), rows(&db));
    port.reject(thread_post("writer", "open", &refused_post), "rate_limited");
    port.reject(
        forum_reply("writer", &first, &test_nonce(), "Again"),
        "rate_limited",
    );

    // Exact retries keep returning their receipt, and a changed retry is still
    // a conflict. Nothing above or here leaves a row behind.
    replayed(
        &mut port,
        thread_post("writer", "open", &post_nonces[0]),
        &threads[0],
    );
    replayed(
        &mut port,
        forum_reply("writer", &thread_id(&threads[1]), &reply_nonces[5], "Again"),
        &last_reply,
    );
    port.reject(
        forum_reply(
            "writer",
            &thread_id(&threads[1]),
            &reply_nonces[5],
            "Changed",
        ),
        "conflict",
    );
    assert_eq!((counter_next(&db), rows(&db)), before);

    // Another member and another forum have their own allowance.
    accepted(
        &mut port,
        forum_reply("other", &first, &test_nonce(), "Hello"),
    );
    accepted(&mut port, thread_post("writer", "open-too", &test_nonce()));

    // A new worker with a new session does not reset it.
    drop(port);
    let mut port = Port::start(&fixture);
    resume(&mut port, &writer, "writer-again");
    port.reject(
        thread_post("writer-again", "open", &test_nonce()),
        "rate_limited",
    );

    // Retries made while limited did not extend the ten seconds.
    thread::sleep(Duration::from_secs(10));
    accepted(
        &mut port,
        thread_post("writer-again", "open", &refused_post),
    );

    // Retries and moderator updates never use the allowance, and the owner has
    // no exemption from the burst limit.
    resume(&mut port, &owner, "owner-again");
    for i in 0..12 {
        let pinned = forum_update(
            "owner-again",
            &first,
            &test_nonce(),
            Some(i % 2 == 0),
            None,
            None,
        );
        assert_eq!(port.send(pinned)["ok"], true);
    }
    for _ in 0..10 {
        let request = thread_post("owner-again", "open", &test_nonce());
        let response = accepted(&mut port, request.clone());
        replayed(&mut port, request, &response);
    }
    port.reject(
        thread_post("owner-again", "open", &test_nonce()),
        "rate_limited",
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn slowmode_is_per_member_and_channel() {
    let fixture = Fixture::create();
    let ids = [
        member('a'),
        member('b'),
        member('c'),
        member('d'),
        member('e'),
    ];
    let seeds = ["owner", "writer", "admin", "moderator", "skipper"];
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
                {"id":"skipper","name":"Skipper","position":3,"color":null,"hoist":false,"permissions":"4503599627370496"},
                {"id":"moderator","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"1099511635984"}
            ],
            "assignments":[
                {"member":ids[2],"generation":1,"roleIds":["admin"]},
                {"member":ids[3],"generation":1,"roleIds":["moderator"]},
                {"member":ids[4],"generation":1,"roleIds":["skipper"]}
            ],
            "channels":overwrites
        })),
        json!({"ok":true,"revision":2})
    );

    // Refused for a second write of either kind, then accepted after the wait.
    let second_post = test_nonce();
    let quick = accepted(&mut port, thread_post("writer", "quick", &test_nonce()));
    port.reject(thread_post("writer", "quick", &second_post), "rate_limited");
    let quick_reply = forum_reply("writer", &thread_id(&quick), &test_nonce(), "Later");
    port.reject(quick_reply.clone(), "rate_limited");
    thread::sleep(QUICK_SLOWMODE);
    accepted(&mut port, quick_reply);
    port.reject(thread_post("writer", "quick", &second_post), "rate_limited");
    thread::sleep(QUICK_SLOWMODE);
    accepted(&mut port, thread_post("writer", "quick", &second_post));

    // The same people are exempt as in a text channel with slowmode.
    let slow_post = test_nonce();
    let slow = accepted(&mut port, thread_post("writer", "slow", &slow_post));
    let thread = thread_id(&slow);
    for (seed, exempt) in seeds.into_iter().zip([true, false, true, false, true]) {
        let mut text = post(seed, "First");
        text["nonce"] = json!(test_nonce());
        accepted(&mut port, text.clone());
        text["nonce"] = json!(test_nonce());
        let second = forum_reply(seed, &thread, &test_nonce(), "Second");
        if seed != "writer" {
            accepted(
                &mut port,
                forum_reply(seed, &thread, &test_nonce(), "First"),
            );
        }
        if exempt {
            accepted(&mut port, text);
            accepted(&mut port, second);
            accepted(&mut port, thread_post(seed, "slow", &test_nonce()));
        } else {
            port.reject(text, "rate_limited");
            port.reject(second, "rate_limited");
        }
    }

    // Another forum with slowmode is separate, and retries are free.
    accepted(&mut port, thread_post("writer", "slow-too", &test_nonce()));
    let db = fixture.database();
    let before = (counter_next(&db), rows(&db));
    replayed(&mut port, thread_post("writer", "slow", &slow_post), &slow);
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
        thread_post("restarted", "slow", &test_nonce()),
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
        forum_reply("rejoined", &thread, &test_nonce(), "Again"),
        "rate_limited",
    );
    replayed(
        &mut port,
        thread_post("rejoined", "slow", &slow_post),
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
    assert!(
        answers.iter().filter(|answer| answer["ok"] == true).count() == 1
            && answers
                .iter()
                .filter(|answer| rate_limited(answer).is_some())
                .count()
                == 1,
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
        thread_post("owner", "slow", &test_nonce()),
    ));
    let open = thread_id(&accepted(
        &mut ports[0],
        thread_post("owner", "open", &test_nonce()),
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
                thread_post(&seeds[0], "slow", &test_nonce()),
                forum_reply(&seeds[1], &thread, &test_nonce(), "Me too"),
            ],
        );

        // Nine writes leave room for one.
        for i in 0..9 {
            accepted(
                &mut ports[i % 2],
                forum_reply(&seeds[i % 2], &open, &test_nonce(), "Fill"),
            );
        }
        race(
            &mut ports,
            [
                forum_reply(&seeds[0], &open, &test_nonce(), "Last"),
                forum_reply(&seeds[1], &open, &test_nonce(), "Last"),
            ],
        );
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn readiness_requires_the_audit_index() {
    let fixture = Fixture::create();
    let keys = doc! {
        "_id.origin":1,"_id.community":1,"channel":1,"actor":1,"event":1,"createdAt":-1
    };
    let audit = fixture.database().collection::<Document>("audit");
    let create = |options: IndexOptions| {
        audit
            .create_index(
                IndexModel::builder()
                    .keys(keys.clone())
                    .options(options)
                    .build(),
            )
            .run()
            .checked()
            .index_name
    };
    let default = "_id.origin_1__id.community_1_channel_1_actor_1_event_1_createdAt_-1";
    check(&fixture, true);
    let mut port = Port::start(&fixture);

    // Neither `--check`, a running worker's ping nor a new worker accepts a
    // database without the index.
    audit.drop_index(default).run().checked();
    check(&fixture, false);
    port.reject(json!({"op":"ping"}), "unavailable");
    let mut started = command(&fixture)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    assert!(!started.wait().unwrap().success());

    // The right keys do not help if the index cannot serve every forum write.
    for options in [
        IndexOptions::builder()
            .partial_filter_expression(doc! {"channel":"help"})
            .build(),
        IndexOptions::builder().sparse(true).build(),
        IndexOptions::builder().hidden(true).build(),
        IndexOptions::builder().unique(true).build(),
    ] {
        let name = create(options);
        check(&fixture, false);
        audit.drop_index(name).run().checked();
    }

    // The documented command, under any name, restores readiness.
    create(
        IndexOptions::builder()
            .name("forum_limits".to_owned())
            .build(),
    );
    check(&fixture, true);
    assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn threads_ahead_of_the_clock_do_not_extend_limits() {
    let fixture = Fixture::create();
    let (owner, writer) = (member('a'), member('b'));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "owner");
    join(&mut port, &writer, "writer");
    assert_eq!(
        port.send(replace_channels("owner", 0, channels())),
        json!({"ok":true,"revision":1})
    );
    let threads = ["quick", "open"].map(|channel| {
        thread_id(&accepted(
            &mut port,
            thread_post("owner", channel, &test_nonce()),
        ))
    });

    // Both threads were last active on a host whose clock ran an hour ahead.
    let db = fixture.database();
    let ahead = DateTime::from_millis(DateTime::now().timestamp_millis() + 3_600_000);
    for thread in &threads {
        let updated = db
            .collection::<Document>("forum_threads")
            .update_one(
                doc! {"_id.thread": thread},
                doc! {"$set": {"activityAt": ahead}},
            )
            .run()
            .checked();
        assert_eq!(updated.modified_count, 1);
    }

    // One reply uses up slowmode and ten use up the burst limit, as usual.
    accepted(
        &mut port,
        forum_reply("writer", &threads[0], &test_nonce(), "Slow"),
    );
    for _ in 0..10 {
        accepted(
            &mut port,
            forum_reply("writer", &threads[1], &test_nonce(), "Fast"),
        );
    }
    for channel in ["quick", "open"] {
        port.reject(
            thread_post("writer", channel, &test_nonce()),
            "rate_limited",
        );
    }

    // The thread, its messages and events stay in order. Only the audit rows,
    // which the limits read, hold the real time.
    let replies = |name: &str, filter: Document| {
        db.collection::<Document>(name)
            .count_documents(filter)
            .run()
            .checked()
    };
    let now = DateTime::now();
    for (name, filter) in [
        ("forum_messages", doc! {"author":&writer,"createdAt":ahead}),
        ("outbox", doc! {"actor":&writer,"createdAt":ahead}),
        (
            "audit",
            doc! {"actor":&writer,"event":"forum_reply_created","createdAt":{"$lte":now}},
        ),
    ] {
        assert_eq!(replies(name, filter), 11, "{name}");
    }
    assert_eq!(
        replies("forum_threads", doc! {"activityAt": ahead}),
        threads.len() as u64
    );

    // Ten real seconds are enough for both limits.
    thread::sleep(Duration::from_secs(10));
    for thread in &threads {
        accepted(
            &mut port,
            forum_reply("writer", thread, &test_nonce(), "Later"),
        );
    }
}
