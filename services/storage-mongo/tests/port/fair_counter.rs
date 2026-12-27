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
    both_go_on(|n| role_replace("owner-2", n as i64, json!([]), json!([])));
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
