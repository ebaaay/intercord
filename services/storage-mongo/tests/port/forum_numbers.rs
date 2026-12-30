//! Numbers of forum threads and replies, against the real worker and a real
//! replica set.
use super::forum_paging::seed_replies;
use super::*;
use std::thread;

const EPOCH: i64 = 1_420_070_400_000;
const LOW: i64 = (1 << 22) - 1;
/// Numbers from before are smaller than this.
const COUNTED: i64 = 1 << 53;

fn time(number: i64) -> i64 {
    (number >> 22) + EPOCH
}

fn now() -> i64 {
    DateTime::now().timestamp_millis()
}

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

fn join(port: &mut Port, members: &[(char, &str)], first: bool) {
    for (letter, seed) in members {
        let reply = port.send(proof(&member(*letter), seed, first.then_some(0)));
        assert_eq!(reply["active"], true, "{reply}");
    }
}

fn with_forum(port: &mut Port, owner: &str) {
    let tags = forum_tags(&[("bug", "Bug", false, false)]);
    let request = replace_channels(owner, 0, forum_channels("Read this.", tags));
    assert_eq!(port.send(request)["ok"], true);
}

fn sent(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["replay"], false, "{reply}");
    reply
}

fn opened(port: &mut Port, seed: &str, title: &str) -> (String, i64) {
    let request = forum_post(seed, "help", &test_nonce(), title, &[], title);
    let reply = sent(port, request);
    let created = number(&reply["thread"]["id"]);
    assert_eq!(number(&reply["starter"]["id"]), created + 1);
    (format!("thread-{created}"), created)
}

fn replied(port: &mut Port, seed: &str, thread: &str, content: &str) -> i64 {
    let request = forum_reply(seed, thread, &test_nonce(), content);
    number(&sent(port, request)["message"]["id"])
}

fn say(port: &mut Port, seed: &str) {
    let mut request = post(seed, "Text");
    request["nonce"] = json!(test_nonce());
    sent(port, request);
}

/// The channel's threads, read one at a time.
fn listed(port: &mut Port, seed: &str, sort: &str) -> Vec<String> {
    let (mut all, mut cursor) = (Vec::new(), None::<String>);
    loop {
        let request = forum_list_page(seed, "help", None, Some(sort), Some(1), cursor.as_deref());
        let page = port.send(request);
        all.append(&mut thread_ids(&page));
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            return all;
        }
    }
}

/// Every reply of a thread from the newest page back, oldest first.
fn replies(port: &mut Port, seed: &str, thread: &str) -> Vec<(i64, String)> {
    let (mut all, mut before) = (Vec::new(), None);
    loop {
        let page = port.send(forum_thread_page(seed, thread, before));
        let messages = page["messages"].as_array().unwrap().iter();
        let mut older: Vec<_> = messages
            .map(|reply| {
                let content = reply["content"].as_str().unwrap();
                (number(&reply["id"]), content.to_owned())
            })
            .collect();
        older.append(&mut all);
        all = older;
        before = page["nextBefore"].as_i64();
        if before.is_none() {
            assert!(all.is_sorted_by(|left, right| left.0 < right.0));
            return all;
        }
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn new_numbers_follow_older_ones_and_the_clock() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds replies by hand");
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    let people = [('a', "owner"), ('b', "writer")];
    join(&mut port, &people, true);
    with_forum(&mut port, "owner");

    // Two threads and a reply as an older worker stored them.
    let first = forum_post("writer", "help", &test_nonce(), "First", &["bug"], "First");
    let second = forum_post("writer", "help", &test_nonce(), "Second", &[], "Second");
    for (request, id) in [(&first, 1), (&second, 3)] {
        let created = number(&sent(&mut port, request.clone())["thread"]["id"]);
        renumber(&db, COMMUNITY, created, id);
        renumber(&db, COMMUNITY, created + 1, id + 1);
    }
    let answer = forum_reply("writer", "thread-1", &test_nonce(), "Old answer");
    let stored = number(&sent(&mut port, answer.clone())["message"]["id"]);
    renumber(&db, COMMUNITY, stored, 5);
    set_counter(&db, COMMUNITY, 5);
    seed_replies(&db, "thread-3", &member('b'), 49);
    assert_eq!(counter_next(&db), 54);

    // New numbers are the time of the write, also after a text message.
    let from = now();
    say(&mut port, "writer");
    let (third, created) = opened(&mut port, "writer", "Third");
    let mut numbers = vec![created];
    for content in ["One", "Two", "Three"] {
        say(&mut port, "writer");
        numbers.push(replied(&mut port, "writer", "thread-3", content));
    }
    numbers.push(replied(&mut port, "writer", "thread-1", "New answer"));
    let until = now();
    assert_eq!(counter_next(&db), numbers[4]);
    assert!(numbers.is_sorted_by(|left, right| left < right));
    assert!(numbers
        .iter()
        .all(|new| *new > COUNTED && (from..=until).contains(&time(*new))));

    let rows = db.collection::<Document>("forum_messages");
    let found = rows
        .find(doc! {"_id.seq": {"$gt": COUNTED}})
        .run()
        .checked();
    for row in found.map(Checked::checked) {
        let number = row.get_document("_id").unwrap().get_i64("seq").unwrap();
        let written = row.get_datetime("createdAt").unwrap();
        assert_eq!(time(number), written.timestamp_millis());
    }

    let check = |port: &mut Port, writer: &str| {
        // Exact retries of both kinds return the stored numbers.
        for (request, part, id) in [
            (&first, "thread", "thread-1"),
            (&second, "thread", "thread-3"),
            (&answer, "message", "fmsg-5"),
        ] {
            let mut request = request.clone();
            request["session"] = json!(hash(writer));
            let reply = port.send(request);
            assert_eq!(
                (&reply["replay"], &reply[part]["id"]),
                (&json!(true), &json!(id))
            );
        }
        assert_eq!(counter_next(&db), numbers[4]);

        // Both orders of the list, with every page border between two kinds.
        let (one, three) = ("thread-1".to_owned(), "thread-3".to_owned());
        let created = [third.clone(), three.clone(), one.clone()];
        assert_eq!(listed(port, writer, "created"), created);
        assert_eq!(listed(port, writer, "latest"), [one, three, third.clone()]);

        // One page holds both kinds, and a page can start at either.
        let short = replies(port, writer, "thread-1");
        let expected = [
            (5, "Old answer".to_owned()),
            (numbers[4], "New answer".to_owned()),
        ];
        assert_eq!(short, expected);
        let page = port.send(forum_thread_page(writer, "thread-1", Some(numbers[4])));
        assert_eq!(page["messages"].as_array().unwrap().len(), 1);
        assert_eq!(page["nextBefore"], Value::Null);
        let long = replies(port, writer, "thread-3");
        let found: Vec<_> = long.iter().map(|reply| reply.0).collect();
        let expected: Vec<_> = (6..=54).chain(numbers[1..4].iter().copied()).collect();
        assert_eq!(found, expected);
        let whole = port.send(forum_thread(writer, "thread-3"));
        assert_eq!(whole["messages"].as_array().unwrap().len(), 53);
    };
    check(&mut port, "writer");
    drop(port);
    let mut port = Port::start(&fixture);
    join(&mut port, &[('b', "writer-again")], false);
    check(&mut port, "writer-again");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_clock_that_is_behind_never_repeats_a_number() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    join(&mut port, &[('a', "owner"), ('b', "writer")], true);
    with_forum(&mut port, "owner");
    let (thread, _) = opened(&mut port, "writer", "Before");

    // The last number came from a clock one hour ahead.
    let ahead = ((now() + 3_600_000 - EPOCH) << 22) | LOW;
    set_counter(&db, COMMUNITY, ahead);
    let from = now();
    let mut numbers = vec![ahead];
    numbers.push(replied(&mut port, "writer", &thread, "One"));
    say(&mut port, "writer");
    let (later, created) = opened(&mut port, "writer", "After");
    numbers.push(created);
    numbers.push(replied(&mut port, "writer", &later, "Two"));
    numbers.push(replied(&mut port, "writer", &thread, "Three"));
    for pair in numbers.windows(2) {
        assert_eq!(time(pair[1]), time(pair[0]) + 1, "{numbers:?}");
    }
    let until = now();
    let rows = db.collection::<Document>("forum_messages");
    let found = rows.find(doc! {"_id.seq": {"$gt": ahead}}).run().checked();
    let written: Vec<_> = found
        .map(|row| {
            row.checked()
                .get_datetime("createdAt")
                .unwrap()
                .timestamp_millis()
        })
        .collect();
    assert_eq!(written.len(), 4);
    assert!(written.iter().all(|at| (from..=until).contains(at)));
    let both = [thread.clone(), later.clone()];
    assert_eq!(listed(&mut port, "writer", "latest"), both);
    let both = [later, thread.clone()];
    assert_eq!(listed(&mut port, "writer", "created"), both);
    let found: Vec<_> = replies(&mut port, "writer", &thread)
        .into_iter()
        .map(|reply| reply.0)
        .collect();
    assert_eq!(found, [numbers[1], numbers[4]]);

    // No number is left. The write is refused and stores nothing.
    set_counter(&db, COMMUNITY, i64::MAX - 1);
    let answer = forum_reply("writer", &thread, &test_nonce(), "Too late");
    port.reject(answer, "unavailable");
    let request = forum_post("writer", "help", &test_nonce(), "No", &[], "No");
    port.reject(request, "unavailable");
    assert_counts(&db, &[("forum_threads", 2), ("forum_messages", 5)]);
    assert_eq!(counter_next(&db), i64::MAX - 1);
    assert_eq!(replies(&mut port, "writer", &thread).len(), 2);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_workers_never_share_a_number() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let db = fixture.database();
    let mut ports = [Port::start(&fixture), Port::start(&fixture)];
    let people = [('a', "owner"), ('b', "bob"), ('c', "cara"), ('d', "dan")];
    join(&mut ports[0], &people, true);
    with_forum(&mut ports[0], "owner");
    let again = [('a', "owner-2"), ('c', "cara-2")];
    join(&mut ports[1], &again, false);
    let (thread, _) = opened(&mut ports[0], "dan", "Shared");

    // One worker's commit is held open while the other one writes.
    let [left, right] = &mut ports;
    let reply = |seed: &str| forum_reply(seed, &thread, &test_nonce(), "Answer");
    let (first, second, met) = while_committing(
        &server_admin(&fixture),
        (left, reply("owner")),
        (right, reply("owner-2")),
    );
    assert!(met, "the second write must meet the first");
    let [first, second] = [first, second].map(|reply| number(&reply["message"]["id"]));
    assert!(second > first);

    // Both write as fast as they can, in the same thread and in new ones.
    let numbers: Vec<Vec<i64>> = thread::scope(|scope| {
        let running = ports
            .iter_mut()
            .zip([["bob", "dan"], ["cara-2", "owner-2"]]);
        let running: Vec<_> = running
            .map(|(port, [one, two])| {
                let thread = &thread;
                scope.spawn(move || {
                    let mut numbers = Vec::new();
                    for _ in 0..8 {
                        numbers.push(replied(port, one, thread, "Answer"));
                        let (_, created) = opened(port, two, "New");
                        numbers.extend([created, created + 1]);
                    }
                    numbers
                })
            })
            .collect();
        running.into_iter().map(|run| run.join().unwrap()).collect()
    });
    for own in &numbers {
        assert!(own.is_sorted_by(|left, right| left < right));
    }
    let mut all = numbers.concat();
    all.sort_unstable();
    all.dedup();
    assert_eq!(all.len(), 48);
    assert_eq!(counter_next(&db), all[47]);
    let found = replies(&mut ports[0], "bob", &thread);
    assert_eq!(found.len(), 18);
    // The low bits are random.
    let steps = found
        .windows(2)
        .filter(|pair| pair[1].0 & LOW > pair[0].0 & LOW);
    assert!((1..17).contains(&steps.count()));
}
