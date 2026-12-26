//! The wait that a refused write reports, against the real worker and database.
use super::*;
use std::{
    thread,
    time::{Duration, Instant},
};

const SLOWMODE: i64 = 4_000;
/// Longer than a stalled test machine, shorter than any wait checked here.
const SLACK: i64 = 1_500;

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

fn say(seed: &str, channel: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":channel,"nonce":test_nonce(),
        "content":"Hello"})
}

fn open(seed: &str, channel: &str) -> Value {
    forum_post(seed, channel, &test_nonce(), "Title", &[], "Starter")
}

/// The wait must be what is left of `length` since `written`, a moment between
/// sending the counted write and getting its answer.
fn check(port: &mut Port, request: Value, sent: Instant, answered: Instant, length: i64) -> i64 {
    let asked = Instant::now();
    let (wait, slowmode) = port.limited(request);
    let least = length - i64::try_from(sent.elapsed().as_millis()).unwrap() - 2;
    let most = length - i64::try_from((asked - answered).as_millis()).unwrap() + 2;
    assert!((least..=most).contains(&wait), "{least} {wait} {most}");
    assert_eq!(slowmode, length == SLOWMODE);
    wait
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn refused_writes_report_the_wait_that_is_left() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let seeds = ["owner", "writer", "admin"];
    let ids = ['a', 'b', 'c'].map(member);
    for (id, seed) in ids.iter().zip(seeds) {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    let tags = forum_tags(&[("bug", "Bug", false, false)]);
    let channel = |id: &str, kind: &str, position: i64, slowmode: i64| {
        let mut channel = json!({"id":id,"name":id,"type":kind,"parentId":null,
            "position":position,"topic":null,"slowmode":slowmode,"overwrites":[]});
        if kind == "forum" {
            channel["forum"] = json!({"guidelines":"Hi.","tags":tags});
        }
        channel
    };
    let seconds = SLOWMODE / 1_000;
    let channels = json!([
        channel("general", "text", 0, 0),
        channel("slow", "text", 1, seconds),
        channel("help", "forum", 2, 0),
        channel("slow-help", "forum", 3, seconds)
    ]);
    assert_eq!(
        port.send(replace_channels("owner", 0, channels))["ok"],
        true
    );
    let overwrites: Vec<_> = ["general", "slow", "help", "slow-help"]
        .map(|id| json!({"id":id,"overwrites":[]}))
        .into();
    let roles = json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
             "permissions":"68608"},
            {"id":"admin","name":"Admin","position":1,"color":null,"hoist":false,
             "permissions":"8"}],
        "assignments":[{"member":ids[2],"generation":1,"roleIds":["admin"]}],
        "channels":overwrites});
    assert_eq!(port.send(roles)["ok"], true);

    type Request = fn(&str, &str) -> Value;
    for (slow, quick, request) in [
        ("slow", "general", say as Request),
        ("slow-help", "help", open as Request),
    ] {
        // Slowmode: the wait shrinks, and the write passes once it is over.
        let sent = Instant::now();
        assert_eq!(port.send(request("writer", slow))["ok"], true);
        let answered = Instant::now();
        check(&mut port, request("writer", slow), sent, answered, SLOWMODE);
        thread::sleep(Duration::from_millis(1_000));
        // A worker restart and a new session change nothing.
        drop(port);
        port = Port::start(&fixture);
        for (id, seed) in ids.iter().zip(seeds) {
            let again = proof(id, seed, None);
            let mut again = again;
            again["proof"] = json!(hash(&test_nonce()));
            assert_eq!(port.send(again)["active"], true);
        }
        let retry = request("writer", slow);
        let wait = check(&mut port, retry.clone(), sent, answered, SLOWMODE);
        thread::sleep(Duration::from_millis(u64::try_from(wait).unwrap() + 1));
        assert_eq!(port.send(retry)["ok"], true);

        // The owner and administrators have no slowmode to wait for.
        for seed in ["owner", "admin"] {
            for _ in 0..2 {
                assert_eq!(port.send(request(seed, slow))["ok"], true);
            }
        }

        // Burst: the wait runs from the first of the ten writes, for everyone.
        for seed in ["writer", "owner"] {
            let sent = Instant::now();
            assert_eq!(port.send(request(seed, quick))["ok"], true);
            let answered = Instant::now();
            thread::sleep(Duration::from_millis(500));
            for _ in 0..9 {
                assert_eq!(port.send(request(seed, quick))["ok"], true);
            }
            let wait = check(&mut port, request(seed, quick), sent, answered, 10_000);
            assert!(wait <= 9_500 && wait > SLACK, "{wait}");
            if seed == "writer" {
                let retry = request(seed, quick);
                thread::sleep(Duration::from_millis(u64::try_from(wait).unwrap() + 1));
                assert_eq!(port.send(retry)["ok"], true);
            }
        }
    }
}
