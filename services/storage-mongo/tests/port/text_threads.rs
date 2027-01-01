//! Public text threads through the worker, with real MongoDB transactions.
use super::message_actions::{delete, say, ANN, BOB, OWNER};
use super::*;

const READ: u64 = (1 << 10) | (1 << 16);
const SEND: u64 = 1 << 11;
const MANAGE: u64 = 1 << 34;
const CREATE: u64 = 1 << 35;
const REPLY: u64 = 1 << 38;

pub(super) fn start(seed: &str, channel: &str, nonce: &str, source: Option<&str>) -> Value {
    let mut request = forum_post(seed, channel, nonce, "Title", &[], "Starter");
    if let Some(source) = source {
        request["source"] = json!(source);
    }
    request
}

#[track_caller]
pub(super) fn ok(port: &mut Port, request: Value) -> Value {
    let answer = port.send(request);
    assert_eq!(answer["ok"], true, "{answer}");
    answer
}

pub(super) fn setup(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for (seed, member) in [("owner", OWNER), ("ann", ANN), ("bob", BOB)] {
        ok(&mut port, proof(member, seed, Some(0)));
    }
    port
}

pub(super) fn resume_owner(port: &mut Port) {
    let mut request = proof(OWNER, &test_nonce(), None);
    request["session"] = json!(hash("owner"));
    ok(port, request);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn rights_and_lifecycle() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let mut channels = forum_channels("Help", forum_tags(&[("bug", "Bug", false, false)]));
    let rights = [
        ("public", "text", READ | CREATE | REPLY),
        ("news", "announcement", READ | CREATE | REPLY),
        ("create", "text", READ | CREATE),
        ("reply", "text", READ | REPLY),
        ("send", "text", READ | SEND),
        ("hidden", "text", CREATE | REPLY),
    ];
    for (channel, kind, bits) in rights {
        let list = channels.as_array_mut().unwrap();
        let deny = (READ | SEND | CREATE | REPLY | 1 << 36) & !bits;
        list.push(json!({"id":channel,"type":kind,"name":channel,"position":list.len(),
            "overwrites":[{"type":"role","id":"everyone","allow":bits.to_string(),"deny":deny.to_string()}]}));
    }
    channels[2]["overwrites"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "type":"member","id":BOB,"generation":1,"allow":MANAGE.to_string(),"deny":"0"
        }));
    ok(&mut port, replace_channels("owner", 0, channels));

    let mut news = None;
    for (channel, _, bits) in rights {
        let read = bits & READ == READ;
        let reply = read && bits & REPLY != 0;
        let create = reply && bits & CREATE != 0;
        ok(&mut port, say("owner", channel, channel, "Original"));
        let source = start("ann", channel, &test_nonce(), Some("msg-1"));
        let thread = if create {
            let post = ok(&mut port, source);
            assert_eq!(post["thread"]["sourceId"], "msg-1");
            post
        } else {
            port.reject(source, "denied");
            ok(
                &mut port,
                start("owner", channel, &test_nonce(), Some("msg-1")),
            )
        };
        let thread = thread["thread"]["id"].as_str().unwrap();
        if channel == "news" {
            news = Some(thread.to_owned());
        }
        let answer = forum_reply("ann", thread, &test_nonce(), "Answer");
        if reply {
            ok(&mut port, answer);
        } else {
            port.reject(answer, if !read { "not_found" } else { "denied" });
        }
    }
    let news = news.unwrap();
    port.reject(start("ann", "news", &test_nonce(), None), "invalid");
    port.reject(
        start("owner", "help", &test_nonce(), Some("msg-1")),
        "invalid",
    );
    let private = |channel| {
        let nonce = test_nonce();
        forum_post_visibility("ann", channel, &nonce, "Private", &[], "Body", "private")
    };
    port.reject(private("public"), "denied");
    assert_eq!(
        port.send(forum_list("ann", "hidden")),
        port.send(forum_list("ann", "missing"))
    );

    let plain = ok(&mut port, start("ann", "public", &test_nonce(), None));
    assert!(plain["thread"].get("sourceId").is_none());
    let id = plain["thread"]["id"].as_str().unwrap();
    let archive = |seed| forum_update(seed, id, &test_nonce(), None, None, Some(true));
    let lock = |seed| forum_update(seed, id, &test_nonce(), None, Some(true), Some(true));
    port.reject(
        forum_update("bob", &news, &test_nonce(), None, None, Some(true)),
        "denied",
    );
    port.reject(lock("ann"), "denied");
    port.reject(
        forum_update("owner", id, &test_nonce(), Some(false), None, None),
        "invalid",
    );
    ok(&mut port, archive("ann"));
    let archived = ok(
        &mut port,
        forum_list_archived("ann", "public", true, None, None),
    );
    assert_eq!(thread_ids(&archived), [id]);
    let response = ok(&mut port, forum_reply("ann", id, &test_nonce(), "Reopens"));
    assert_eq!(response["thread"]["archived"], false);
    ok(&mut port, lock("bob"));
    port.reject(archive("ann"), "denied");
    port.reject(forum_reply("ann", id, &test_nonce(), "Locked"), "denied");

    ok(&mut port, apply_timeout("owner", ANN, 1, 60, "timeout"));
    ok(&mut port, forum_thread("ann", &news));
    port.reject(
        forum_reply("ann", &news, &test_nonce(), "Timed out"),
        "denied",
    );
    ok(
        &mut port,
        json!({"op":"delete_channel","session":hash("owner"),
        "channel":"news","name":"news","request_id":"remove-news"}),
    );
    port.reject(forum_thread("owner", &news), "not_found");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn source_replay_and_races() {
    let fixture = Fixture::create();
    let mut first = setup(&fixture);
    let mut second = Port::start(&fixture);
    resume_owner(&mut second);
    for nonce in ["first", "second"] {
        ok(&mut first, say("owner", "general", nonce, "Original"));
    }
    let admin = server_admin(&fixture);
    let mut race = |left, right| {
        let (written, late, met) =
            while_committing(&admin, (&mut first, left), (&mut second, right));
        assert!(met && written["ok"] == true, "{written} {late}");
        (written, late)
    };
    let source = |id| start("owner", "general", &test_nonce(), Some(id));
    let post = source("msg-1");
    let (made, duplicate) = race(post.clone(), source("msg-1"));
    assert_eq!(duplicate["error"], "conflict");
    let id = made["thread"]["id"].as_str().unwrap();
    let (_, late) = race(
        delete("owner", "general", "msg-2", "delete-first"),
        source("msg-2"),
    );
    assert_eq!(late["error"], "not_found");
    let update = |locked| forum_update("owner", id, &test_nonce(), None, locked, Some(true));
    let answer = || forum_reply("owner", id, &test_nonce(), "Reopens");
    let reply = answer();
    let (_, reopened) = race(update(None), reply.clone());
    assert_eq!(reopened["thread"]["archived"], false);
    let verified = command(&fixture).arg("--verify").output().unwrap();
    assert!(
        verified.status.success(),
        "{}",
        String::from_utf8_lossy(&verified.stdout)
    );
    let lock = update(Some(true));
    let (_, denied) = race(lock.clone(), answer());
    assert_eq!(denied["error"], "denied");

    ok(
        &mut first,
        delete("owner", "general", "msg-1", "delete-after"),
    );
    drop((first, second));
    let mut port = Port::start(&fixture);
    resume_owner(&mut port);
    let mut replay = made.clone();
    replay["replay"] = json!(true);
    assert_eq!(port.send(post.clone()), replay);
    replay = reopened;
    replay["replay"] = json!(true);
    assert_eq!(port.send(reply), replay);
    assert_eq!(port.send(lock)["replay"], true);
    let mut changed = post;
    changed["source"] = json!("msg-2");
    port.reject(changed, "conflict");
    assert_eq!(
        ok(&mut port, forum_thread_page("owner", id, None))["thread"]["sourceId"],
        "msg-1"
    );
    assert_counts(
        &fixture.database(),
        &[("forum_threads", 1), ("thread_sources", 1)],
    );

    if let Some(binary) = std::env::var_os("INTERCORD_TEST_OLD_WORKER") {
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        assert!(ok(&mut old, json!({"op":"ping"}))
            .get("textThreads")
            .is_none());
        resume_owner(&mut old);
        old.reject(forum_thread("owner", id), "unavailable");
        let channels = forum_channels("Help", forum_tags(&[("bug", "Bug", false, false)]));
        ok(&mut port, replace_channels("owner", 0, channels));
        ok(
            &mut port,
            forum_post("owner", "help", &test_nonce(), "Forum", &[], "Starter"),
        );
        let command = serde_json::to_vec(&forum_list("owner", "help")).unwrap();
        assert_eq!(old.send_raw(&command), port.send_raw(&command));
        ok(
            &mut old,
            say("owner", "general", "old-worker", "Still available"),
        );
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_page_shows_the_thread_of_each_message() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let channels = json!([
        {"id":"general","type":"text","position":0},
        {"id":"news","type":"announcement","name":"news","position":1},
        {"id":"staff","type":"text","name":"staff","position":2,
            "overwrites":[{"type":"role","id":"everyone","allow":"0","deny":READ.to_string()}]}
    ]);
    ok(&mut port, replace_channels("owner", 0, channels));
    for (channel, text) in [
        ("general", "One"),
        ("general", "Two"),
        ("news", "News"),
        ("staff", "Secret"),
    ] {
        ok(&mut port, say("owner", channel, &test_nonce(), text));
    }
    let page = |channel: &str, since: Option<&Value>| {
        let mut request = json!({"op":"message_page","session":hash("bob"),"channel":channel,
            "with":["threads"]});
        if let Some(since) = since {
            request["since"] = since.clone();
        }
        request
    };
    for channel in ["general", "news"] {
        let before = ok(&mut port, page(channel, None));
        assert!(!before.to_string().contains("\"thread\""));
        let first = before["messages"][0]["id"].as_str().unwrap();
        let post = ok(&mut port, start("ann", channel, &test_nonce(), Some(first)));
        // Whoever shows the message already learns of it, and only if they ask.
        let after = ok(&mut port, page(channel, Some(&before["change"])));
        for message in [&after["messages"][0], &after["updated"][0]] {
            assert_eq!(message["thread"], post["thread"], "{after}");
        }
        assert_eq!(after["updated"].as_array().unwrap().len(), 1);
        let mut plain = page(channel, Some(&before["change"]));
        plain.as_object_mut().unwrap().remove("with");
        let plain = ok(&mut port, plain);
        assert_eq!(plain["updated"][0]["id"], first);
        assert!(!plain.to_string().contains("\"thread\""));

        let id = post["thread"]["id"].as_str().unwrap();
        let close = forum_update("ann", id, &test_nonce(), None, None, Some(true));
        ok(&mut port, close);
        let closed = ok(&mut port, page(channel, None));
        assert_eq!(closed["messages"][0]["thread"]["archived"], true);
        port.reject(
            start("owner", channel, &test_nonce(), Some(first)),
            "conflict",
        );
    }

    // A private thread has no message, so it changes nothing for anybody else.
    let before = ok(&mut port, page("general", None));
    let mut private = start("ann", "general", &test_nonce(), Some("msg-2"));
    private["visibility"] = json!("private");
    port.reject(private.clone(), "invalid");
    private.as_object_mut().unwrap().remove("source");
    ok(&mut port, private);
    assert_eq!(ok(&mut port, page("general", None)), before);

    // A hidden channel answers like one that does not exist, for each message.
    for channel in ["staff", "nowhere"] {
        for message in ["msg-1", "msg-99"] {
            let request = start("ann", channel, &test_nonce(), Some(message));
            port.reject(request, "denied");
        }
    }

    // The thread outlives its message, which takes its place in the page with it.
    let general = ok(&mut port, page("general", None));
    let (one, two) = (&general["messages"][0], &general["messages"][1]);
    for message in [one, two] {
        let id = message["id"].as_str().unwrap();
        ok(&mut port, delete("owner", "general", id, &test_nonce()));
        let again = start("ann", "general", &test_nonce(), Some(id));
        let why = if message == one {
            "conflict"
        } else {
            "not_found"
        };
        port.reject(again, why);
    }
    let thread = one["thread"]["id"].as_str().unwrap();
    ok(&mut port, forum_thread("bob", thread));
    let after = ok(&mut port, page("general", Some(&general["change"])));
    assert!(!after.to_string().contains("\"thread\""));
    assert_eq!(after["deleted"], json!([one["id"], two["id"]]));

    // One that has closed by itself is shown so, without a change of the message.
    let said = ok(&mut port, say("bob", "general", &test_nonce(), "Three"));
    let id = said["message"]["id"].as_str().unwrap();
    let quiet = ok(&mut port, start("bob", "general", &test_nonce(), Some(id)));
    let quiet = quiet["thread"]["id"].as_str().unwrap();
    super::thread_archive::age(&fixture.database(), quiet);
    let closed = ok(&mut port, page("general", None));
    let shown = &closed["messages"].as_array().unwrap()[0]["thread"];
    assert_eq!(
        (&shown["id"], &shown["archived"]),
        (&json!(quiet), &json!(true))
    );
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_list_page_reads_at_most_100_rows() {
    let fixture = Fixture::create();
    fixture.skip_final_check("the unrelated threads are fixture rows without receipts");
    let mut port = setup(&fixture);
    let db = fixture.database();
    let threads = db.collection::<Document>("forum_threads");
    let mut expected = Vec::new();
    for _ in 0..3 {
        let post = ok(&mut port, start("owner", "general", &test_nonce(), None));
        expected.insert(0, post["thread"]["id"].as_str().unwrap().to_owned());
    }
    let sample = threads.find_one(doc! {}).run().checked().unwrap();
    threads
        .insert_many((1..=5000).map(|id| {
            let mut row = sample.clone();
            row.insert("channel", "elsewhere");
            row.get_document_mut("_id")
                .unwrap()
                .insert("thread", format!("thread-{id}"));
            row
        }))
        .run()
        .checked();

    let mut cursor = None;
    for _ in 0..2 {
        let reads = fixture.profiled(|| {
            let page = ok(
                &mut port,
                forum_list_page("owner", "general", None, None, Some(2), cursor.as_deref()),
            );
            assert_eq!(thread_ids(&page), expected[..expected.len().min(2)]);
            cursor = page["nextCursor"].as_str().map(str::to_owned);
        });
        expected.drain(..expected.len().min(2));
        let queries: Vec<_> = reads
            .iter()
            .filter(|row| {
                matches!(
                    row.get_str("ns"),
                    Ok("intercord.forum_threads" | "intercord.forum_messages")
                )
            })
            .collect();
        assert_eq!(queries.len(), 2, "{queries:?}");
        for row in queries {
            let (docs, keys) = (measured(row, "docsExamined"), measured(row, "keysExamined"));
            println!(
                "{} examined {docs} documents and {keys} keys",
                row.get_str("ns").unwrap()
            );
            assert!(docs <= 100 && keys <= 100, "{row}");
            if row.get_str("ns") == Ok("intercord.forum_threads") {
                let cmd = row.get_document("command").unwrap();
                let find = doc! {"find":"forum_threads", "filter":cmd.get("filter").unwrap(),
                "sort":cmd.get("sort").unwrap(), "limit":cmd.get("limit").unwrap()};
                let plan = db
                    .run_command(doc! {"explain": find, "verbosity":"executionStats"})
                    .run()
                    .checked();
                let stats = plan.get_document("executionStats").unwrap();
                assert!(measured(stats, "totalDocsExamined") <= 100, "{stats}");
            }
        }
    }
    assert!(cursor.is_none());
    let messages = db.collection::<Document>("forum_messages");
    let starter = messages.find_one(doc! {}).run().checked().unwrap();
    for n in (1_i64..=205).map(|n| 10_000 + 2 * n) {
        let id = format!("thread-{n}");
        let mut thread = sample.clone();
        thread
            .get_document_mut("_id")
            .unwrap()
            .insert("thread", &id);
        thread.extend(
            doc! {"createdOrder":n, "activityOrder":n+1, "starterSeq":n+1, "archived":true},
        );
        threads.insert_one(thread).run().checked();
        let mut message = starter.clone();
        message
            .get_document_mut("_id")
            .unwrap()
            .extend(doc! {"thread":id, "seq":n+1});
        message.insert("author", sample.get_str("author").unwrap());
        message.insert("createdAt", sample.get_datetime("createdAt").unwrap());
        messages.insert_one(message).run().checked();
    }
    for sort in ["created", "latest"] {
        let mut found = Vec::new();
        loop {
            let mut request =
                forum_list_archived("ann", "general", true, Some(50), cursor.as_deref());
            request["sort"] = json!(sort);
            let page = ok(&mut port, request);
            found.extend(thread_ids(&page));
            cursor = page["nextCursor"].as_str().map(str::to_owned);
            if cursor.is_none() || found.len() > 205 {
                break;
            }
        }
        assert_eq!(
            found,
            (1..=205)
                .rev()
                .map(|n| format!("thread-{}", 10_000 + 2 * n))
                .collect::<Vec<_>>()
        );
    }
    threads.drop_indexes().run().checked();
    assert_eq!(
        thread_ids(&ok(&mut port, forum_list("owner", "general"))).len(),
        3
    );
    db.collection::<Document>("upgrades")
        .delete_one(doc! {"_id.upgrade":"text-threads"})
        .run()
        .checked();
    super::upgrade::upgrade(&fixture);
    assert_eq!(threads.list_indexes().run().checked().count(), 4);
}

pub(super) fn measured(row: &Document, name: &str) -> i64 {
    row.get_i64(name)
        .or_else(|_| row.get_i32(name).map(i64::from))
        .unwrap()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn authors_have_separate_start_and_message_change_limits() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let opened = ok(&mut port, start("ann", "general", &test_nonce(), None));
    for _ in 1..10 {
        ok(&mut port, start("ann", "general", &test_nonce(), None));
    }
    port.limited(start("ann", "general", &test_nonce(), None));
    let id = opened["thread"]["id"].as_str().unwrap();
    let change = |archived| forum_update("ann", id, &test_nonce(), None, None, Some(archived));
    for archived in [true, false].into_iter().cycle().take(8) {
        ok(&mut port, change(archived));
    }
    // An unchanged state also costs one write, but a replay does not.
    let noop = change(false);
    ok(&mut port, noop.clone());
    let source = ok(&mut port, say("ann", "general", "edit-source", "Original"));
    let source = source["message"]["id"].as_str().unwrap();
    ok(
        &mut port,
        super::message_actions::edit("ann", "general", source, "edit-source-once", "Edited"),
    );
    for archived in [false, true] {
        let (wait, slowmode) = port.limited(change(archived));
        assert!((1..=10_000).contains(&wait) && !slowmode);
    }
    assert_eq!(port.send(noop)["replay"], true);
    assert_counts(&fixture.database(), &[("forum_nonces", 19), ("outbox", 19)]);
    // Whoever may manage threads has no such limit.
    for archived in [true, false].into_iter().cycle().take(11) {
        let change = forum_update("owner", id, &test_nonce(), None, None, Some(archived));
        ok(&mut port, change);
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn changing_channel_kind_hides_the_other_threads() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let forum = forum_channels("Help", forum_tags(&[("bug", "Bug", false, false)]));
    let mut text = forum.clone();
    text[1]["type"] = json!("text");
    text[1]["forum"] = Value::Null;
    let mut initial = text.clone();
    initial[1].as_object_mut().unwrap().remove("forum");
    ok(&mut port, replace_channels("owner", 0, initial));
    let t = ok(&mut port, start("ann", "help", &test_nonce(), None));
    let t = t["thread"]["id"].as_str().unwrap();
    ok(&mut port, replace_channels("owner", 1, forum.clone()));
    let f = ok(
        &mut port,
        forum_post("ann", "help", &test_nonce(), "Forum", &[], "Starter"),
    );
    let f = f["thread"]["id"].as_str().unwrap();

    // A pre-slice worker can see the 16-field text row in this forum list.
    if let Some(binary) = std::env::var_os("INTERCORD_TEST_OLD_WORKER") {
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        resume_owner(&mut old);
        old.reject(forum_list("owner", "help"), "unavailable");
    }
    for (revision, catalog, shown, hidden) in [(2, text, t, f), (3, forum, f, t)] {
        assert_eq!(
            thread_ids(&ok(&mut port, forum_list("ann", "help"))),
            [hidden]
        );
        port.reject(forum_thread("ann", shown), "not_found");
        ok(&mut port, replace_channels("owner", revision, catalog));
        ok(&mut port, forum_thread("ann", shown));
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn open_thread_cap_includes_both_ways_to_reopen() {
    let fixture = Fixture::create();
    fixture.skip_final_check("synthetic open threads have no receipts");
    let mut port = setup(&fixture);
    let mut channels = forum_channels("Help", forum_tags(&[("bug", "Bug", false, false)]));
    channels
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"other","type":"text","position":2}));
    ok(&mut port, replace_channels("owner", 0, channels));
    let post = ok(&mut port, start("ann", "general", &test_nonce(), None));
    let id = post["thread"]["id"].as_str().unwrap();
    let update =
        |thread, archived| forum_update("ann", thread, &test_nonce(), None, None, Some(archived));
    ok(&mut port, update(id, true));
    let db = fixture.database();
    let threads = db.collection::<Document>("forum_threads");
    let sample = threads.find_one(doc! {}).run().checked().unwrap();
    threads
        .insert_many((1..=999).map(|n| {
            let mut row = sample.clone();
            row.insert("archived", false);
            row.get_document_mut("_id")
                .unwrap()
                .insert("thread", format!("thread-{n}"));
            row
        }))
        .run()
        .checked();
    let last = ok(&mut port, start("ann", "general", &test_nonce(), None));
    port.reject(start("ann", "general", &test_nonce(), None), "too_many");
    port.reject(update(id, false), "too_many");
    let reply = forum_reply("bob", id, &test_nonce(), "Reopen");
    port.reject(reply.clone(), "too_many");
    ok(&mut port, start("ann", "other", &test_nonce(), None));
    ok(
        &mut port,
        update(last["thread"]["id"].as_str().unwrap(), true),
    );
    assert_eq!(ok(&mut port, reply)["thread"]["archived"], false);
}
