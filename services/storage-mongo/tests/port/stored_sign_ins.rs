//! Sign-ins that outlive the worker, and ends that do so too. The rules for the
//! bearers are in renewal.rs and grants.rs.
use super::*;
use mongodb::{
    bson::Timestamp,
    options::{CollectionOptions, ReadConcern},
    sync::Collection,
};
use std::{
    thread,
    time::{Duration, Instant},
};

const ENDED: &str = "unauthorized";
const KICKED: &str = "unauthorized: kicked";

fn name(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

fn auth(seed: &str) -> Value {
    json!({"op":"auth","session":hash(seed)})
}

fn renew(seed: &str, next: &str) -> Value {
    json!({"op":"renew","session":hash(seed),"next":hash(next)})
}

fn sign_out(seed: &str) -> Value {
    json!({"op":"revoke","session":hash(seed)})
}

fn live(port: &mut Port, seed: &str) -> bool {
    let reply = port.send(auth(seed));
    assert!(
        reply["active"] == true || reply["error"] == ENDED,
        "{seed}: {reply}"
    );
    reply["ok"] == true
}

fn join(port: &mut Port, letter: char, seed: &str) {
    assert_eq!(
        port.send(proof(&name(letter), seed, Some(0)))["active"],
        true
    );
}

fn rows(fixture: &Fixture) -> Vec<Document> {
    let rows = fixture.database().collection::<Document>("sign_ins");
    let found = rows.find(doc! {}).run().checked();
    found.map(|row| row.checked()).collect()
}

/// What a crash cannot take back. A plain read also shows a commit that is not on
/// disk yet, and nobody has been told about that one.
fn on_disk(fixture: &Fixture, name: &str) -> Collection<Document> {
    let options = CollectionOptions::builder().read_concern(ReadConcern::majority());
    let db = fixture.database();
    db.collection_with_options(name, options.build())
}

/// Whether a stored sign-in has this bearer.
fn stored(fixture: &Fixture, seed: &str) -> bool {
    let rows = on_disk(fixture, "sign_ins");
    let found = rows.find_one(doc! {"keys": hash(seed)}).run().checked();
    found.is_some()
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "{what}");
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_sign_in_outlives_the_worker_and_the_database() {
    let mut fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    join(&mut port, 'b', "b");
    let first = port.send(auth("a"));
    let renewed = port.send(renew("a", "a-2"));
    assert_eq!(renewed["sign_in"], first["sign_in"]);

    // Nothing but digests and times.
    let mut fields: Vec<String> = Vec::new();
    for row in rows(&fixture) {
        assert_eq!(
            row.keys().collect::<Vec<_>>(),
            ["_id", "sign_ins", "keys", "expires"]
        );
        for entry in row.get_array("sign_ins").unwrap() {
            fields.extend(entry.as_document().unwrap().keys().cloned());
        }
    }
    fields.sort();
    fields.dedup();
    let known = [
        "bearers",
        "discord_id",
        "ends",
        "expires",
        "generation",
        "id",
    ];
    assert_eq!(fields, known);

    for crash in ["worker", "database"] {
        drop(port);
        if crash == "database" {
            fixture.stop();
            fixture.start();
        }
        port = Port::start(&fixture);
        // The overlap, the exact retry and the pace go on as if nothing was.
        assert_eq!(port.send(renew("a", "a-2")), renewed);
        for seed in ["a", "a-2", "b"] {
            assert!(live(&mut port, seed), "{seed} after the {crash} crashed");
        }
        assert_eq!(port.send(auth("a-2"))["sign_in"], first["sign_in"]);
        assert_eq!(port.send(renew("a-2", "a-3"))["error"], "rate_limited");
        let by_id = json!({"op":"auth","session":first["sign_in"]});
        assert_eq!(port.send(by_id)["member"], name('a'));
    }
    // And a bearer that was replaced before the crash is still noticed.
    port.reject(renew("a", "stolen"), "reused");
    drop(port);
    port = Port::start(&fixture);
    for seed in ["a", "a-2", "stolen"] {
        assert!(!live(&mut port, seed));
    }
    assert!(live(&mut port, "b"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn every_end_outlives_the_worker() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (letter, seed) in [
        ('a', "owner"),
        ('b', "signed-out"),
        ('c', "kicked"),
        ('d', "banned"),
        ('e', "left"),
        ('f', "moved"),
        ('g', "reused"),
        ('h', "timed-out"),
        ('i', "back"),
        ('j', "many-0"),
    ] {
        join(&mut port, letter, seed);
    }
    for n in 1..=10 {
        let more = proof(&name('j'), &format!("many-{n}"), None);
        assert_eq!(port.send(more)["active"], true);
    }
    assert_eq!(port.send(sign_out("signed-out"))["ended"], true);
    let ban = json!({"op":"ban","session":hash("owner"),"target":name('d'),"request_id":"ban"});
    for request in [
        kick("owner", &name('c'), 1, "kick"),
        kick("owner", &name('i'), 1, "kick-two"),
        apply_timeout("owner", &name('h'), 1, 600, "timeout"),
        json!({"op":"leave","session":hash("left")}),
        ban,
    ] {
        let reply = port.send(request.clone());
        assert_eq!(reply["ok"], true, "{request}: {reply}");
    }
    assert_eq!(
        port.send(proof(&name('i'), "again", Some(2)))["revision"],
        3
    );
    assert_eq!(port.send(renew("reused", "reused-2"))["ok"], true);
    port.reject(renew("reused", "other"), "reused");
    let members = fixture.database().collection::<Document>("members");
    members
        .update_one(
            doc! {"_id": member_key(&name('f'))},
            doc! {"$set":{"discord_id":"42"}},
        )
        .run()
        .checked();

    for _ in 0..2 {
        for seed in [
            "signed-out",
            "left",
            "moved",
            "reused",
            "reused-2",
            "many-0",
        ] {
            port.reject(auth(seed), ENDED);
            port.reject(renew(seed, "later"), ENDED);
        }
        // The one who was sent away still learns why.
        port.reject(auth("kicked"), KICKED);
        port.reject(renew("kicked", "later"), KICKED);
        port.reject(auth("banned"), "unauthorized: banned");
        // Coming back does not revive what ended before.
        assert!(!live(&mut port, "back") && live(&mut port, "again"));
        for n in 1..=10 {
            assert!(live(&mut port, &format!("many-{n}")));
        }
        assert_read_only(&mut port, "timed-out");
        assert!(live(&mut port, "owner"));
        drop(port);
        port = Port::start(&fixture);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_end_that_cannot_be_stored_is_refused_and_never_confirmed() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (letter, seed) in [('a', "out"), ('b', "reused"), ('c', "stays")] {
        join(&mut port, letter, seed);
    }
    assert_eq!(port.send(renew("reused", "reused-2"))["ok"], true);
    // Reading works, and nothing can be stored.
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["update", "delete"], "namespace": "intercord.sign_ins",
        "errorCode": 8000},
    );
    for request in [sign_out("out"), renew("reused", "stolen")] {
        port.reject(request, "unavailable");
    }
    for seed in ["out", "reused", "reused-2"] {
        port.reject(auth(seed), "unavailable");
        port.reject(renew(seed, "later"), "unavailable");
        let readers = json!({"op":"channel_readers","channel":"general",
            "sessions":[hash(seed), hash("stays")]});
        assert_eq!(port.send(readers)["allowed"], json!([false, true]));
    }
    // No renewal succeeds without being stored either.
    port.reject(renew("stays", "stays-2"), "unavailable");
    assert!(live(&mut port, "stays"));
    port.reject(proof(&name('c'), "new", None), "unknown");
    assert!(!live(&mut port, "new"));

    // Nobody asks again, and the ends are stored as soon as that works.
    fixture.fail_commands("off", doc! {});
    wait_for("the ends were not stored", || {
        !["out", "reused", "reused-2"]
            .iter()
            .any(|seed| stored(&fixture, seed))
    });
    for _ in 0..2 {
        for seed in ["out", "reused", "reused-2", "stolen"] {
            wait_for("still refused without an answer", || {
                port.send(auth(seed))["error"] == ENDED
            });
        }
        assert!(live(&mut port, "stays"));
        drop(port);
        port = Port::start(&fixture);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_row_that_cannot_be_read_holds_up_no_other_end() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it spoils a row by hand");
    let mut port = Port::start(&fixture);
    // Waiting ends are stored in the order of their digests.
    let (spoilt, good) = ("spoilt", "ended");
    assert!(hash(spoilt) < hash(good));
    join(&mut port, 'a', spoilt);
    join(&mut port, 'b', good);
    let rows = fixture.database().collection::<Document>("sign_ins");
    rows.update_one(
        doc! {"_id": member_key(&name('a'))},
        doc! {"$set": {"extra": 1}},
    )
    .run()
    .checked();
    port.reject(auth(spoilt), "unavailable");
    port.reject(sign_out(spoilt), "unavailable");
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["delete"], "namespace": "intercord.sign_ins", "errorCode": 8000},
    );
    port.reject(sign_out(good), "unavailable");
    fixture.fail_commands("off", doc! {});
    wait_for("the end was not stored", || !stored(&fixture, good));
    port.reject(auth(spoilt), "unavailable");
}

/// What is under way when something dies.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Change {
    SignIn,
    Renewal,
    SignOut,
    Reuse,
    Kick,
}

impl Change {
    fn request(self) -> Value {
        match self {
            Self::SignIn => proof(&name('b'), "new", None),
            Self::Renewal => renew("old", "new"),
            Self::SignOut => sign_out("old"),
            Self::Reuse => renew("old", "stolen"),
            Self::Kick => kick("owner", &name('b'), 1, "kick"),
        }
    }

    fn done(self, fixture: &Fixture) -> bool {
        match self {
            Self::SignIn | Self::Renewal => stored(fixture, "new"),
            Self::SignOut | Self::Reuse => !stored(fixture, "old"),
            Self::Kick => {
                let members = on_disk(fixture, "members");
                let row = members.find_one(doc! {"_id": member_key(&name('b'))});
                row.run().checked().unwrap().get_bool("active") == Ok(false)
            }
        }
    }
}

fn begin(port: &mut Port, request: &Value) {
    use std::io::Write;
    let body = request.to_string();
    let input = port.0.stdin.as_mut().unwrap();
    input.write_all(&(body.len() as u32).to_be_bytes()).unwrap();
    input.write_all(body.as_bytes()).unwrap();
    input.flush().unwrap();
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Moment {
    /// The commit waits.
    Before,
    /// It is on disk, and nobody hears of it.
    Stored,
    /// The answer has just arrived, so it must hold.
    Answered,
}

/// The worker or the database is killed at this moment.
fn crash(change: Change, database: bool, moment: Moment) {
    let case = format!("{change:?}, database {database}, {moment:?}");
    let committed = moment != Moment::Before;
    let mut fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "owner");
    join(&mut port, 'b', "old");
    if change == Change::Reuse {
        assert_eq!(port.send(renew("old", "old-2"))["ok"], true);
    }
    if !committed {
        fixture.fail_commands(
            doc! {"times": 1},
            doc! {"failCommands": ["commitTransaction"], "blockConnection": true,
            "blockTimeMS": 2_000},
        );
    }
    if moment == Moment::Answered {
        let reply = port.send(change.request());
        assert!(reply["ok"] == true || reply["error"] == "reused", "{case}");
    } else {
        begin(&mut port, &change.request());
    }
    if moment == Moment::Stored {
        wait_for(&case, || change.done(&fixture));
    } else if moment == Moment::Before {
        // A sign-in first looks the member up, in a transaction of its own.
        thread::sleep(Duration::from_millis(700));
        assert!(!change.done(&fixture), "{case}");
    }
    if database {
        fixture.stop();
    }
    drop(port);
    if database {
        fixture.start();
    } else if !committed {
        // The server may still carry out a commit that it has received.
        thread::sleep(Duration::from_millis(2_500));
        fixture.end_sessions();
    }

    let mut port = Port::start(&fixture);
    let done = change.done(&fixture);
    assert!(done || !committed, "{case}");
    assert!(live(&mut port, "owner"), "{case}");
    match change {
        Change::SignIn => {
            assert_eq!(live(&mut port, "new"), done, "{case}");
            assert!(live(&mut port, "old"), "{case}");
        }
        // The client repeats the same request, whatever became of the first.
        Change::Renewal => {
            assert!(live(&mut port, "old"), "{case}");
            assert_eq!(live(&mut port, "new"), done, "{case}");
            assert_eq!(port.send(renew("old", "new"))["ok"], true, "{case}");
            assert!(live(&mut port, "new"), "{case}");
        }
        Change::SignOut | Change::Reuse | Change::Kick => {
            assert_eq!(live(&mut port, "old"), !done, "{case}");
            let reply = port.send(change.request());
            let again = reply["ok"] == true || reply["error"] == "reused" || done;
            assert!(again, "{case}: {reply}");
            for _ in 0..2 {
                assert!(
                    !live(&mut port, "old") && !live(&mut port, "old-2"),
                    "{case}"
                );
                drop(port);
                port = Port::start(&fixture);
            }
        }
    }
}

fn crashes(changes: &[Change]) {
    for change in changes {
        for moment in [Moment::Before, Moment::Stored, Moment::Answered] {
            for database in [false, true] {
                crash(*change, database, moment);
            }
        }
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_crash_while_a_sign_in_begins_or_goes_on_leaves_one_clear_state() {
    crashes(&[Change::SignIn, Change::Renewal]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_crash_while_a_sign_in_ends_never_brings_it_back() {
    crashes(&[Change::SignOut, Change::Reuse, Change::Kick]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn signing_out_while_every_command_is_stuck_is_not_forgotten() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    join(&mut port, 'b', "b");
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["find"], "namespace": "intercord.members",
        "blockConnection": true, "blockTimeMS": 3_000},
    );
    for _ in 0..4 {
        assert_eq!(within(&mut port, 200, auth("b")).0["error"], "unavailable");
    }
    let (reply, took) = within(&mut port, 2_000, sign_out("a"));
    assert_eq!(reply["error"], "unavailable");
    assert!(took < Duration::from_secs(1), "{took:?}");
    fixture.fail_commands("off", doc! {});
    wait_for("the end was not stored", || !stored(&fixture, "a"));
    assert!(!live(&mut port, "a") && live(&mut port, "b"));
}

/// A commit waits for the disk, so a stranger must not be able to cause one.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn signing_out_with_a_bearer_that_nobody_has_only_reads() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["commitTransaction"], "errorCode": 8000},
    );
    assert_eq!(port.send(sign_out("nobody")), json!({"ok":true}));
    assert_eq!(port.send(sign_out("a"))["ok"], false);
    fixture.fail_commands("off", doc! {});
    wait_for("the end was not stored", || !stored(&fixture, "a"));
}

/// The gateway ends the calls of a sign-in for this answer.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_sign_out_whose_commit_was_unclear_still_says_that_it_ended_one() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    let later = doc! {
        "failCommands": ["commitTransaction"], "errorCode": 251,
        "errorLabels": ["TransientTransactionError"]
    };
    let (once, gone) = (doc! {"times": 1}, || !stored(&fixture, "a"));
    let request = sign_out("a");
    let reply =
        super::deadlines::lose_answer(&fixture, &mut port, 40_000, later, once, request, gone);
    assert_eq!(reply, json!({"ok":true,"ended":true}));
    assert!(!live(&mut port, "a"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_workers_have_the_same_sign_ins() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a-0");
    let mut other = Port::start(&fixture);
    assert!(live(&mut other, "a-0"));
    // What one ends or replaces is so for the other one's next request.
    assert_eq!(other.send(renew("a-0", "a-1"))["ok"], true);
    assert!(live(&mut port, "a-1"));
    port.reject(renew("a-0", "stolen"), "reused");
    for seed in ["a-0", "a-1"] {
        other.reject(auth(seed), ENDED);
    }
    for n in 2..12 {
        let worker = if n % 2 == 0 { &mut port } else { &mut other };
        let more = proof(&name('a'), &format!("a-{n}"), None);
        assert_eq!(worker.send(more)["active"], true);
    }
    assert!(live(&mut port, "a-2") && live(&mut other, "a-2"));
    assert_eq!(other.send(proof(&name('a'), "a-12", None))["active"], true);
    assert!(!live(&mut port, "a-2") && live(&mut port, "a-3"));
    assert_eq!(port.send(sign_out("a-3"))["ended"], true);
    assert!(!live(&mut other, "a-3"));

    // Both at once. A sign-out wins against any renewal, and never more than ten
    // sign-ins are left.
    for round in 0..10 {
        let member = name(char::from(b'b' + round));
        let seed = |what: &str| format!("{what}-{round}");
        join(&mut port, char::from(b'b' + round), &seed("old"));
        let request = renew(&seed("old"), &seed("new"));
        thread::scope(|scope| {
            scope.spawn(|| other.send(request));
            if round % 2 == 0 {
                thread::sleep(Duration::from_millis(u64::from(round)));
            }
            assert_eq!(port.send(sign_out(&seed("old")))["ended"], true);
        });
        for worker in [&mut port, &mut other] {
            assert!(!live(worker, &seed("old")) && !live(worker, &seed("new")));
        }
        for n in 0..8 {
            let more = proof(&member, &seed(&format!("more-{n}")), None);
            assert_eq!(port.send(more)["active"], true);
        }
        thread::scope(|scope| {
            for (worker, side) in [(&mut port, "left"), (&mut other, "right")] {
                let (member, seed) = (&member, &seed);
                scope.spawn(move || {
                    for n in 0..3 {
                        let more = proof(member, &seed(&format!("{side}-{n}")), None);
                        assert_eq!(worker.send(more)["active"], true);
                    }
                });
            }
        });
        let all = (0..8).map(|n| format!("more-{n}"));
        let all = all.chain((0..3).flat_map(|n| [format!("left-{n}"), format!("right-{n}")]));
        let left = all.filter(|what| live(&mut port, &seed(what))).count();
        assert_eq!(left, 10, "round {round}");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_clock_that_was_set_back_lets_nobody_stay_longer() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    join(&mut port, 'b', "b");
    let rows = fixture.database().collection::<Document>("sign_ins");
    // The times of a row that was written before the clock went back.
    let ahead = |field: &str, ms: i64| {
        let add = |value: &str| doc! {"$add": [value, ms]};
        let sign_ins = doc! {"$map": {"input": "$sign_ins", "in": {"$mergeObjects": ["$$this",
        {"ends": add("$$this.ends"), "expires": add(field)}]}}};
        let last = doc! {"$add": ["$expires", if field == "$$this.expires" { ms } else { 0 }]};
        let id = member_key(&name('a'));
        rows.update_one(
            doc! {"_id": id},
            vec![doc! {"$set": {"sign_ins": sign_ins, "expires": last}}],
        )
        .run()
        .checked();
    };
    ahead("$$this.expires", 60_000);
    port.reject(auth("a"), ENDED);
    // It is gone, and not only until the clock is right again.
    assert!(!stored(&fixture, "a") && live(&mut port, "b"));

    // The server's log knows a later time than the clock: nobody is left after a
    // restart. Members can sign in again all the same.
    let later = Timestamp {
        time: (DateTime::now().timestamp_millis() / 1000 + 3_600) as u32,
        increment: 1,
    };
    fixture.advance_time(later);
    assert!(live(&mut port, "b"), "the running worker measures on");
    drop(port);
    let mut port = Port::start(&fixture);
    assert!(!live(&mut port, "b"));
    assert_eq!(port.send(proof(&name('b'), "b-2", None))["active"], true);
    assert!(live(&mut port, "b-2"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_expired_row_lets_nobody_in_and_goes_by_itself() {
    let fixture = Fixture::empty(&["enableTestCommands=1", "ttlMonitorSleepSecs=1"]);
    assert!(fixture.open(COMMUNITY, fixture::NAME), "init failed");
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    join(&mut port, 'b', "b");
    let rows = fixture.database().collection::<Document>("sign_ins");
    let past = DateTime::from_millis(DateTime::now().timestamp_millis() - 1);
    let old = doc! {"$set": {"expires": past, "sign_ins.0.expires": past}};
    rows.update_one(doc! {"_id": member_key(&name('a'))}, old)
        .run()
        .checked();
    assert!(!live(&mut port, "a") && live(&mut port, "b"));
    wait_for("the row is still there", || !stored(&fixture, "a"));
    assert!(stored(&fixture, "b"));
}

/// Requests read the sign-in and write nothing about it, whatever they do.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn ordinary_requests_store_nothing_about_the_sign_in() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    let before = rows(&fixture);
    let entries = fixture.profiled(|| {
        for request in [auth("a"), post("a", "hello"), history("a")] {
            assert_eq!(port.send(request)["ok"], true);
        }
        let readers = json!({"op":"channel_readers","channel":"general","sessions":[hash("a")]});
        assert_eq!(port.send(readers)["allowed"], json!([true]));
    });
    let of_sign_ins = |entry: &&Document| entry.get_str("ns") == Ok("intercord.sign_ins");
    let found: Vec<_> = entries.iter().filter(of_sign_ins).collect();
    assert_eq!(found.len(), 4);
    for entry in found {
        assert_eq!(entry.get_str("op"), Ok("query"));
        assert_eq!(entry.get_i32("docsExamined"), Ok(1));
    }
    assert_eq!(rows(&fixture), before);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn without_the_collection_a_restart_ends_every_sign_in() {
    let fixture = Fixture::create();
    let db = fixture.database();
    db.collection::<Document>("sign_ins").drop().run().checked();
    let steps = db.collection::<Document>("upgrades");
    let step = doc! {"_id.upgrade": "stored-sign-ins"};
    assert_eq!(steps.delete_one(step).run().checked().deleted_count, 1);
    let mut port = Port::start(&fixture);
    join(&mut port, 'a', "a");
    assert_eq!(port.send(renew("a", "a-2"))["ok"], true);
    assert!(live(&mut port, "a-2"));
    // An upgrade while it runs changes nothing for this worker.
    assert!(advice(&fixture).contains("signs all members out"));
    super::upgrade::upgrade(&fixture);
    check(&fixture, true);
    assert!(live(&mut port, "a-2") && rows(&fixture).is_empty());
    drop(port);
    let mut port = Port::start(&fixture);
    assert!(!live(&mut port, "a-2"));
    assert_eq!(port.send(proof(&name('a'), "a-3", None))["active"], true);
    drop(port);
    assert!(live(&mut Port::start(&fixture), "a-3"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_gateway_and_live_sockets_go_on_after_the_worker_was_killed() {
    let fixture = Fixture::create();
    let people = ["si-owner", "si-ann", "si-bob"].map(|name| format!("m_{}A", &hash(name)[..42]));
    let mut port = Port::start(&fixture);
    for (id, seed) in people.iter().zip(["owner", "ann", "bob"]) {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    let tokens = ["gw-owner", "gw-ann", "gw-bob"].map(|name| format!("{}A", &hash(name)[..42]));
    let resume: Vec<_> = people
        .iter()
        .zip(&tokens)
        .map(|(id, token)| proof(id, token, None))
        .collect();
    let file = fixture.dir.join("sign-ins.json");
    let requests = json!({"resume":resume,"tokens":tokens,"bob_member":people[2]});
    std::fs::write(&file, requests.to_string()).unwrap();
    let mut mix = std::process::Command::new("mix");
    fixture.configure(&mut mix);
    let here = env!("CARGO_MANIFEST_DIR");
    let output = mix
        .current_dir(format!("{here}/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args(["run", "--no-start"])
        .arg(format!("{here}/tests/port/sign_ins_gateway.exs"))
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(&file)
        .output()
        .unwrap();
    println!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.status.success());
}

/// A request that reads the row just before the end is stored must still find it
/// among those that wait.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_refused_sign_in_is_not_let_in_while_its_end_is_stored() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let people: Vec<char> = ('a'..='z').collect();
    for round in 0..8 {
        let seeds: Vec<String> = people.iter().map(|c| format!("{c}-{round}")).collect();
        for (letter, seed) in people.iter().zip(&seeds) {
            let joins = (round == 0).then_some(0);
            let reply = port.send(proof(&name(*letter), seed, joins));
            assert_eq!(reply["active"], true);
        }
        fixture.fail_commands(
            "alwaysOn",
            doc! {"failCommands": ["update", "delete"], "namespace": "intercord.sign_ins",
            "errorCode": 8000},
        );
        for seed in &seeds {
            port.reject(sign_out(seed), "unavailable");
        }
        fixture.fail_commands("off", doc! {});
        let keys: Vec<_> = seeds.iter().map(|seed| hash(seed)).collect();
        let readers = json!({"op":"channel_readers","channel":"general","sessions":keys});
        let nobody = json!(vec![false; keys.len()]);
        wait_for("the ends were not stored", || {
            assert_eq!(port.send(readers.clone())["allowed"], nobody);
            let mut over = true;
            for seed in &seeds {
                let reply = port.send(auth(seed));
                assert_ne!(reply["ok"], true, "{seed} was let in again");
                over &= reply["error"] == ENDED;
            }
            over
        });
    }
}
