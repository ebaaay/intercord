//! Sign-ins that outlive the worker, and ends that do so too. The rules for the
//! bearers are in renewal.rs and grants.rs.
use super::*;
use mongodb::{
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
