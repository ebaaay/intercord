//! Every write of a community shares one row. Nobody may starve behind it, and
//! taking it early must not change the numbers in it.
use super::*;
use std::{
    sync::atomic::{AtomicBool, Ordering::Relaxed},
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TARGET: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const RUN: Duration = Duration::from_secs(3);
/// Without a fair turn, waits of several seconds were normal in these tests.
const LONGEST: Duration = Duration::from_secs(2);

/// Enough members that few reach the limit of ten posts in ten seconds.
fn posters() -> Vec<String> {
    ('c'..='z')
        .chain('A'..='Z')
        .map(|letter| format!("m_{}", letter.to_string().repeat(43)))
        .collect()
}

/// A community with two workers, on which the owner is signed in.
fn two_workers() -> (Fixture, Port, Port) {
    let fixture = Fixture::create();
    let mut first = Port::start(&fixture);
    for (member, seed) in [(OWNER, "owner"), (TARGET, "target")] {
        assert_eq!(first.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    for member in posters() {
        assert_eq!(first.send(proof(&member, &member, Some(0)))["revision"], 1);
    }
    let mut second = Port::start(&fixture);
    assert_eq!(second.send(proof(OWNER, "owner-2", None))["active"], true);
    (fixture, first, second)
}

fn numbers(fixture: &Fixture) -> (i64, i64) {
    let rows = fixture.database().collection::<Document>("chat_counters");
    let row = rows.find_one(doc! {"_id":key()}).run().checked().unwrap();
    assert!(row.len() <= 3, "{row:?}");
    (
        row.get_i64("next").unwrap(),
        row.get_i64("departures").unwrap_or(0),
    )
}

fn say(member: &str) -> Value {
    json!({"op":"post","session":hash(member),"channel":"general","nonce":test_nonce(),
        "content":"Hello"})
}

/// One worker posts without pause while the other one repeats `change`. Returns
/// how often each succeeded, and the longest wait of each.
fn against(
    first: &mut Port,
    second: &mut Port,
    mut change: impl FnMut(usize) -> Value + Send,
) -> [(usize, Duration); 2] {
    let done = AtomicBool::new(false);
    let started = Instant::now();
    thread::scope(|scope| {
        let members = posters();
        let done = &done;
        let posts = scope.spawn(move || {
            let (mut sent_by, mut count, mut longest) = (members.iter().cycle(), 0, Duration::ZERO);
            while !done.load(Relaxed) {
                let sent = Instant::now();
                let reply = first.send(say(sent_by.next().unwrap()));
                assert!(
                    reply["ok"] == true || reply["error"] == "rate_limited",
                    "{reply}"
                );
                longest = longest.max(sent.elapsed());
                count += usize::from(reply["ok"] == true);
            }
            (count, longest)
        });
        let (mut count, mut longest) = (0, Duration::ZERO);
        while started.elapsed() < RUN {
            let sent = Instant::now();
            let reply = second.send(change(count));
            assert_eq!(reply["ok"], true, "{reply}");
            longest = longest.max(sent.elapsed());
            count += 1;
        }
        done.store(true, Relaxed);
        [posts.join().unwrap(), (count, longest)]
    })
}

/// Both sides get their turn, and every success is counted exactly once.
fn both_go_on(change: impl FnMut(usize) -> Value + Send) {
    let (fixture, mut first, mut second) = two_workers();
    let [posts, changes] = against(&mut first, &mut second, change);
    println!("posts {posts:?}, changes {changes:?}");
    for (count, longest) in [posts, changes] {
        assert!(
            count >= 40 && longest < LONGEST,
            "posts {posts:?}, changes {changes:?}"
        );
    }
    assert_eq!(numbers(&fixture), (posts.0 as i64, changes.0 as i64));
    let stored = posts.0 as u64;
    assert_counts(
        &fixture.database(),
        &[("messages", stored), ("nonces", stored)],
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn posts_and_timeouts_without_pause_both_go_on() {
    both_go_on(|n| apply_timeout("owner-2", TARGET, 1, 60 + n as i64, &test_nonce()));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn posts_and_role_changes_without_pause_both_go_on() {
    // This role configuration lets only those with an overwrite post.
    let may_post = others_may_post();
    both_go_on(|n| role_replace("owner-2", n as i64, json!([]), may_post.clone()));
}

/// An overwrite for every poster except the target, who needs a role.
fn others_may_post() -> Value {
    posters()
        .iter()
        .map(|member| json!({"type":"member","id":member,"generation":1,"allow":"2048","deny":"0"}))
        .collect()
}

/// Several members post without pause on one worker. The owner stops one of them
/// on the other worker.
fn stops(what: &str, change: Value) {
    let (_fixture, mut first, mut second) = two_workers();
    let roles = json!([{"member":TARGET,"generation":1,"roleIds":["writer"]}]);
    let reply = second.send(role_replace("owner-2", 0, roles, others_may_post()));
    assert_eq!(reply["ok"], true, "{reply}");
    let done = AtomicBool::new(false);
    let (posts, answered, took) = thread::scope(|scope| {
        let done = &done;
        let posts = scope.spawn(move || {
            let mut posts = Vec::new();
            for member in posters().iter().cycle() {
                for (seed, target) in [("target", true), (member.as_str(), false)] {
                    let sent = Instant::now();
                    let reply = first.send(say(seed));
                    posts.push((sent, target, reply));
                }
                if done.load(Relaxed) {
                    return posts;
                }
            }
            unreachable!()
        });
        thread::sleep(Duration::from_millis(300));
        let sent = Instant::now();
        let reply = second.send(change);
        let answered = Instant::now();
        assert_eq!(reply["ok"], true, "{what}: {reply}");
        thread::sleep(Duration::from_millis(300));
        done.store(true, Relaxed);
        (posts.join().unwrap(), answered, answered - sent)
    });
    println!("{what} took {took:?} against {} posts", posts.len());
    assert!(took < LONGEST, "{what}: {took:?}");
    let count = |of_target: bool, after: bool, fits: &dyn Fn(&Value) -> bool| {
        posts
            .iter()
            .filter(|(sent, target, _)| *target == of_target && (*sent > answered) == after)
            .filter(|(_, _, reply)| fits(reply))
            .count()
    };
    let stored = |reply: &Value| reply["ok"] == true;
    // The limit of ten posts is not enough: they must have no right any more.
    let refused = |reply: &Value| {
        ["denied", "unauthorized"]
            .iter()
            .any(|e| reply["error"] == *e)
    };
    assert!(count(true, false, &stored) > 0, "{what}: never posted");
    assert!(count(true, true, &refused) > 0, "{what}: no post after it");
    assert_eq!(
        count(true, true, &|reply| !refused(reply)),
        0,
        "{what}: the target went on"
    );
    assert!(
        count(false, true, &stored) > 0,
        "{what}: the others were stopped too"
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn somebody_who_posts_without_pause_can_be_stopped() {
    stops("a kick", kick("owner-2", TARGET, 1, "k"));
    stops("a timeout", apply_timeout("owner-2", TARGET, 1, 600, "t"));
    stops(
        "a role change",
        role_replace("owner-2", 1, json!([]), others_may_post()),
    );
}

/// These take the row and then write nothing.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_refused_change_leaves_the_numbers_alone() {
    let (fixture, mut first, _second) = two_workers();
    let timeout = apply_timeout("owner", TARGET, 1, 60, "t");
    assert_eq!(first.send(timeout.clone())["retry"], false);
    assert_eq!(first.send(say(&posters()[0]))["ok"], true);
    assert_eq!(numbers(&fixture), (1, 1));

    assert_eq!(first.send(timeout)["retry"], true);
    first.reject(apply_timeout("owner", TARGET, 1, 61, "t"), "conflict");
    first.reject(apply_timeout("owner", TARGET, 9, 60, "u"), "conflict");
    first.reject(role_replace("owner", 5, json!([]), json!([])), "conflict");
    first.reject(kick("owner", TARGET, 9, "k"), "conflict");
    first.reject(json!({"op":"leave","session":hash("owner")}), "denied");
    first.reject(
        json!({"op":"transfer_ownership","session":hash("owner"),"target":TARGET,
            "target_generation":1,"revision":0}),
        "denied",
    );
    assert_eq!(numbers(&fixture), (1, 1));
    assert_eq!(first.send(say(&posters()[1]))["ok"], true);
    assert_eq!(numbers(&fixture), (2, 1));
}

/// Somebody without the right, somebody who repeats a request, and somebody who
/// is always refused. None of them may slow down those who post.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_thousand_requests_that_change_nothing_cost_the_posts_nothing() {
    let (fixture, mut first, mut second) = two_workers();
    let timeout = apply_timeout("owner-2", TARGET, 1, 60, "t");
    assert_eq!(second.send(timeout.clone())["retry"], false);
    let member = posters().remove(0);
    let mut again = proof(&member, "member-2", None);
    again["proof"] = json!(hash("a second proof"));
    assert_eq!(second.send(again)["active"], true);
    let requests = [
        (timeout, None),
        (
            apply_timeout("owner-2", TARGET, 1, 61, "t"),
            Some("conflict"),
        ),
        (
            apply_timeout("owner-2", TARGET, 9, 60, "u"),
            Some("conflict"),
        ),
        (kick("owner-2", TARGET, 9, "k"), Some("conflict")),
        (
            role_replace("owner-2", 5, json!([]), json!([])),
            Some("conflict"),
        ),
        (kick("member-2", TARGET, 1, "k"), Some("denied")),
        (
            apply_timeout("member-2", TARGET, 1, 60, "v"),
            Some("denied"),
        ),
        (
            json!({"op":"leave","session":hash("owner-2")}),
            Some("denied"),
        ),
    ];
    let before = conflicts(&fixture);
    let done = AtomicBool::new(false);
    let posts = thread::scope(|scope| {
        let done = &done;
        let posts = scope.spawn(move || {
            let mut stored = 0;
            for member in posters().iter().cycle() {
                stored += i64::from(first.send(say(member))["ok"] == true);
                if done.load(Relaxed) {
                    return stored;
                }
            }
            unreachable!()
        });
        for (request, expected) in requests.iter().cycle().take(1_000) {
            let reply = second.send(request.clone());
            assert_eq!(reply["error"].as_str(), *expected, "{request} {reply}");
        }
        done.store(true, Relaxed);
        posts.join().unwrap()
    });
    assert!(posts > 40, "{posts}");
    assert_eq!(conflicts(&fixture), before, "somebody had to wait");
    assert_eq!(numbers(&fixture), (posts, 1));
}

/// Write conflicts since the server started.
fn conflicts(fixture: &Fixture) -> i64 {
    let status = fixture.server_status();
    let metrics = status.get_document("metrics").unwrap();
    let operation = metrics.get_document("operation").unwrap();
    operation.get_i64("writeConflicts").unwrap()
}
