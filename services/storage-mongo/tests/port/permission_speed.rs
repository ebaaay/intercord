//! How fast members can post, and how long a change of rights takes meanwhile.
//! `the_cost_of_a_permission` prints its numbers with `--nocapture`.
use super::*;
use mongodb::bson::Bson;
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, Ordering::Relaxed},
    thread,
    time::{Duration, Instant},
};

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const WITH_ROLES: usize = 100;
const CHANNELS: usize = 50;
const POSTERS: usize = 60;
const RUN: Duration = Duration::from_secs(6);

/// `INTERCORD_SPEED_MEMBERS` tries a larger community.
fn members() -> usize {
    std::env::var("INTERCORD_SPEED_MEMBERS").map_or(256, |count| count.parse().unwrap())
}

fn name(n: usize) -> String {
    let digest = hex::encode(Sha256::digest(format!("member {n}").as_bytes()));
    format!("m_{}", &digest[..43])
}

fn channel_name(n: usize) -> String {
    match n {
        0 => "general".to_owned(),
        n => format!("channel-{n}"),
    }
}

/// The owner joins. The others are written directly, which is faster and
/// leaves the same rows.
fn fill(fixture: &Fixture, port: &mut Port) {
    assert_eq!(port.send(proof(OWNER, "owner", Some(0)))["active"], true);
    let rows = (0..members() - 1).map(|n| {
        doc! {"_id":member_key(&name(n)),"active":true,"generation":1_i64,
        "receipt":{"previous":0_i64,"direct":true},"discord_id":canonical(&name(n))}
    });
    fixture
        .database()
        .collection::<Document>("members")
        .insert_many(rows)
        .run()
        .checked();
    let channels = (0..CHANNELS)
        .map(|n| {
            json!({"id":channel_name(n),"name":channel_name(n),"type":"text","parentId":null,
            "position":n,"topic":null,"slowmode":0,"permissionsMode":"custom","overwrites":[]})
        })
        .collect::<Vec<_>>();
    let reply = port.send(replace_channels("owner", 0, json!(channels)));
    assert_eq!(reply["revision"], 1, "{reply}");
}

/// Every member with a role has three. Each channel has five role overwrites
/// and two member overwrites. `turn` changes one role, so that every version
/// differs from the last.
fn roles(revision: i64, assigned: usize, turn: i64) -> Value {
    let mut roles = vec![
        json!({"id":"everyone","name":"@everyone","position":0,"color":null,
        "hoist":false,"permissions":"68608"}),
    ];
    roles.extend((1..=20).map(|n| {
        json!({"id":format!("role-{n}"),"name":format!("Role {n} {}", if n == 1 { turn } else { 0 }),
            "position":n,"color":"#336699","hoist":false,"permissions":"68608"})
    }));
    let assignments = (0..assigned)
        .map(|n| {
            let held = [n % 20 + 1, (n + 7) % 20 + 1, (n + 13) % 20 + 1];
            json!({"member":name(n),"generation":1,
                "roleIds":held.map(|role| format!("role-{role}"))})
        })
        .collect::<Vec<_>>();
    let channels = (0..CHANNELS)
        .map(|n| {
            let mut overwrites = (0..5)
                .map(|m| {
                    json!({"type":"role","id":format!("role-{}", (n + m) % 20 + 1),
                    "generation":null,"allow":"2048","deny":"0"})
                })
                .collect::<Vec<_>>();
            if assigned > 0 {
                overwrites.extend((0..2).map(|m| {
                    json!({"type":"member","id":name((n + m) % assigned),"generation":1,
                        "allow":"2048","deny":"0"})
                }));
            }
            json!({"id":channel_name(n),"overwrites":overwrites})
        })
        .collect::<Vec<_>>();
    json!({"op":"replace_roles","session":hash("owner"),"revision":revision,"roles":roles,
        "assignments":assignments,"channels":channels})
}

/// Half of those who post hold roles.
fn poster(n: usize) -> usize {
    if n.is_multiple_of(2) {
        n / 2
    } else {
        WITH_ROLES + n / 2
    }
}

fn sign_in(port: &mut Port, worker: &str) {
    for n in 0..POSTERS {
        let seed = format!("{worker}-{n}");
        let reply = port.send(proof(&name(poster(n)), &seed, None));
        assert_eq!(reply["active"], true, "{reply}");
    }
}

/// As the gateway sends it, if this worker knows deadlines.
struct Client {
    port: Port,
    timed: bool,
    worker: &'static str,
    turn: usize,
}

impl Client {
    fn new(fixture: &Fixture, worker: &'static str) -> Self {
        let mut port = Port::start(fixture);
        let timed = port.send(json!({"op":"ping"}))["deadlines"] == 1;
        Self {
            port,
            timed,
            worker,
            turn: 0,
        }
    }

    fn send(&mut self, command: Value) -> (Value, Duration) {
        let body = if self.timed {
            format!(r#"{{"within_ms":5000,"command":{command}}}"#)
        } else {
            command.to_string()
        };
        let started = Instant::now();
        let reply = self.port.send_bytes(body.as_bytes());
        (reply, started.elapsed())
    }

    fn post(&mut self) -> (Value, Duration) {
        // Nobody reaches ten posts in ten seconds in one channel.
        let (poster, channel) = (
            self.turn % POSTERS,
            (self.turn / POSTERS * 7 + self.turn) % CHANNELS,
        );
        self.turn += 1;
        self.send(
            json!({"op":"post","session":hash(&format!("{}-{poster}", self.worker)),
            "channel":channel_name(channel),"nonce":test_nonce(),"content":"Hello there"}),
        )
    }
}

#[derive(Default)]
struct Times {
    taken: Vec<Duration>,
    other: BTreeMap<String, usize>,
}

impl Times {
    fn add(&mut self, (reply, taken): (Value, Duration)) -> bool {
        let ok = reply["ok"] == true;
        if !ok {
            let error = reply["error"].as_str().unwrap_or("?").to_owned();
            *self.other.entry(error).or_default() += 1;
        }
        // A refusal by the deadline took as long as the caller waited.
        self.taken.push(taken);
        ok
    }

    fn show(mut self, what: &str, over: Duration) {
        self.taken.sort();
        let at = |part: f64| {
            let last = self.taken.len() - 1;
            self.taken[(last as f64 * part) as usize].as_secs_f64() * 1000.0
        };
        println!(
            "SPEED {what}: {} in {:.1} s, {:.1}/s, median {:.1} ms, p95 {:.1}, p99 {:.1}, max {:.1}, \
             not done {:?}",
            self.taken.len(),
            over.as_secs_f64(),
            self.taken.len() as f64 / over.as_secs_f64(),
            at(0.5),
            at(0.95),
            at(0.99),
            at(1.0),
            self.other
        );
    }
}

fn posting(client: &mut Client, stop: &AtomicBool) -> Times {
    let mut times = Times::default();
    while !stop.load(Relaxed) {
        times.add(client.post());
    }
    times
}

/// Post on the given workers while `change` runs, if there is one.
fn together(
    fixture: &Fixture,
    what: &str,
    posters: &mut [&mut Client],
    change: impl FnOnce(Instant) -> Option<Times>,
) {
    let before = conflicts(fixture);
    let stop = AtomicBool::new(false);
    let started = Instant::now();
    let (posts, changes, over) = thread::scope(|scope| {
        let running = posters
            .iter_mut()
            .map(|client| scope.spawn(|| posting(client, &stop)))
            .collect::<Vec<_>>();
        let changes = change(started);
        thread::sleep(RUN.saturating_sub(started.elapsed()));
        stop.store(true, Relaxed);
        let posts = running
            .into_iter()
            .map(|posts| posts.join().unwrap())
            .collect::<Vec<_>>();
        (posts, changes, started.elapsed())
    });
    let mut all = Times::default();
    for posts in posts {
        all.taken.extend(posts.taken);
        for (error, count) in posts.other {
            *all.other.entry(error).or_default() += count;
        }
    }
    let after = conflicts(fixture);
    println!(
        "SPEED {what}: {} write conflicts, {} transactions aborted",
        after.0 - before.0,
        after.1 - before.1
    );
    all.show(&format!("{what}, posts"), over);
    if let Some(changes) = changes {
        changes.show(&format!("{what}, changes"), over);
    }
}

fn revision(fixture: &Fixture) -> i64 {
    let rows = fixture.database().collection::<Document>("role_config");
    let row = rows.find_one(doc! {"_id":key()}).run().checked().unwrap();
    row.get_i64("revision").unwrap()
}

/// Role changes with this pause between them.
fn change_roles<'a>(
    client: &'a mut Client,
    fixture: &'a Fixture,
    pause: Duration,
) -> impl FnOnce(Instant) -> Option<Times> + 'a {
    move |started| {
        let mut times = Times::default();
        let mut now = revision(fixture);
        while started.elapsed() < RUN {
            if times.add(client.send(roles(now, WITH_ROLES, now))) {
                now += 1;
            } else {
                now = revision(fixture);
            }
            thread::sleep(pause);
        }
        Some(times)
    }
}

/// Kicks members who do not post, each one once.
fn kick_out(client: &mut Client, pause: Duration) -> impl FnOnce(Instant) -> Option<Times> + '_ {
    move |started| {
        let mut times = Times::default();
        while started.elapsed() < RUN {
            let target = name(WITH_ROLES + POSTERS + times.taken.len());
            times.add(client.send(kick("owner", &target, 1, &test_nonce())));
            thread::sleep(pause);
        }
        Some(times)
    }
}

fn time_out(client: &mut Client, pause: Duration) -> impl FnOnce(Instant) -> Option<Times> + '_ {
    move |started| {
        let mut times = Times::default();
        while started.elapsed() < RUN {
            // Nobody who posts.
            let target = name(WITH_ROLES + POSTERS + times.taken.len() % 60);
            times.add(client.send(apply_timeout("owner", &target, 1, 60, &test_nonce())));
            thread::sleep(pause);
        }
        Some(times)
    }
}

/// What MongoDB reads for ten posts, whatever the machine. The profiler keeps
/// earlier entries, so only later ones count. A long list needs a `getmore`.
fn reads_for_ten_posts(fixture: &Fixture, client: &mut Client, what: &str) {
    let since = DateTime::now();
    let _ = fixture.profiled_reads("members", || {
        for _ in 0..10 {
            let (reply, _) = client.post();
            assert_eq!(reply["ok"], true, "{reply}");
        }
    });
    let mut sums = BTreeMap::<String, [i64; 4]>::new();
    for entry in fixture.profiled_since(since) {
        let name = entry.get_str("ns").unwrap().to_owned();
        let sum = sums.entry(name).or_default();
        sum[0] += 1;
        sum[1] += number(&entry, "docsExamined");
        sum[2] += number(&entry, "nreturned");
        sum[3] += number(&entry, "responseLength");
    }
    for (collection, [queries, examined, returned, bytes]) in sums {
        println!(
            "READS {what}, ten posts, {collection}: {queries} queries, {examined} rows read, \
             {returned} rows and {bytes} bytes returned"
        );
    }
}

fn number(document: &Document, field: &str) -> i64 {
    match document.get(field) {
        Some(Bson::Int32(value)) => i64::from(*value),
        Some(Bson::Int64(value)) => *value,
        None => 0,
        other => panic!("{field}: {other:?}"),
    }
}

/// Write conflicts and aborted transactions since the server started.
fn conflicts(fixture: &Fixture) -> (i64, i64) {
    let status = fixture.server_status();
    let metrics = status.get_document("metrics").unwrap();
    let operation = metrics.get_document("operation").unwrap();
    let transactions = status.get_document("transactions").unwrap();
    assert!(operation.contains_key("writeConflicts") && transactions.contains_key("totalAborted"));
    (
        number(operation, "writeConflicts"),
        number(transactions, "totalAborted"),
    )
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_cost_of_a_permission() {
    let fixture = Fixture::create();
    let mut first = Client::new(&fixture, "first");
    fill(&fixture, &mut first.port);
    let mut second = Client::new(&fixture, "second");
    let mut third = Client::new(&fixture, "third");
    sign_in(&mut first.port, "first");
    sign_in(&mut second.port, "second");
    for client in [&mut second, &mut third] {
        // The same session name on every worker, but a proof works only once.
        let mut again = proof(OWNER, "owner", None);
        again["proof"] = json!(hash(client.worker));
        let reply = client.port.send(again);
        assert_eq!(reply["active"], true, "{reply}");
    }

    let (reply, _) = first.send(roles(1, 0, 0));
    assert_eq!(reply["ok"], true, "{reply}");
    reads_for_ten_posts(&fixture, &mut first, "nobody has roles");
    together(
        &fixture,
        "nobody has roles, one worker",
        &mut [&mut first],
        |_| None,
    );
    let (reply, _) = first.send(roles(2, WITH_ROLES, 0));
    assert_eq!(reply["ok"], true, "{reply}");
    reads_for_ten_posts(&fixture, &mut first, "100 have roles");
    together(
        &fixture,
        "100 have roles, one worker",
        &mut [&mut first],
        |_| None,
    );
    together(
        &fixture,
        "two workers",
        &mut [&mut first, &mut second],
        |_| None,
    );

    let (often, always) = (Duration::from_millis(100), Duration::ZERO);
    together(
        &fixture,
        "one posts, one changes roles often",
        &mut [&mut second],
        change_roles(&mut first, &fixture, often),
    );
    together(
        &fixture,
        "one posts, one changes roles all the time",
        &mut [&mut second],
        change_roles(&mut first, &fixture, always),
    );
    together(
        &fixture,
        "one posts, one gives timeouts all the time",
        &mut [&mut second],
        time_out(&mut first, always),
    );
    together(
        &fixture,
        "two post, a third changes roles often",
        &mut [&mut first, &mut second],
        change_roles(&mut third, &fixture, often),
    );
    together(
        &fixture,
        "two post, a third changes roles all the time",
        &mut [&mut first, &mut second],
        change_roles(&mut third, &fixture, always),
    );
    together(
        &fixture,
        "two post, a third gives timeouts all the time",
        &mut [&mut first, &mut second],
        time_out(&mut third, always),
    );
    together(
        &fixture,
        "two post, a third kicks often",
        &mut [&mut first, &mut second],
        kick_out(&mut third, often),
    );
}
