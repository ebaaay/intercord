//! Who becomes the owner of a community that `--init` made: only the person
//! with the invite it printed.
use super::{
    check,
    desktop::{gateway, Service},
    hash,
    init::{contents, hold_mode, refused},
    key, proof, Checked, Fixture, Port, COMMUNITY,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, DateTime, Document},
    sync::Database,
};
use serde_json::{json, Value};
use std::{
    path::Path,
    process::{Command, Output},
};

const SECOND: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";

fn id(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

/// Joining as a letter's member, with a new proof and session each time.
fn join(letter: char, seed: &str, invite: Option<&str>) -> Value {
    let mut request = proof(&id(letter), seed, Some(0));
    if let Some(code) = invite {
        request["invite"] = json!(hash(code));
    }
    request
}

/// The code that a command printed, and nothing on stderr.
#[track_caller]
fn shown(output: Output) -> String {
    let errors = String::from_utf8(output.stderr).unwrap();
    assert!(output.status.success() && errors.is_empty(), "{errors}");
    let text = String::from_utf8(output.stdout).unwrap();
    let codes: Vec<_> = text
        .lines()
        .filter_map(|line| line.strip_prefix("    "))
        .collect();
    assert!(codes.len() == 1 && codes[0].len() == 43);
    codes[0].to_owned()
}

fn owner_invite(host: &Fixture, community: &str) -> Command {
    let mut cmd = super::command(host);
    cmd.env("INTERCORD_COMMUNITY_ID", community)
        .arg("--owner-invite");
    cmd
}

fn policy(db: &Database) -> Document {
    db.collection::<Document>("policies")
        .find_one(doc! {"_id":key()})
        .run()
        .checked()
        .unwrap()
}

fn owner(port: &mut Port, seed: &str) -> Value {
    port.send(json!({"op":"ownership","session":hash(seed)}))["owner"].clone()
}

fn is_owner(port: &mut Port, seed: &str) -> bool {
    port.send(json!({"op":"roles","session":hash(seed)}))["ok"] == true
}

/// Start a worker without the ping that expects an open community.
fn worker(host: &Fixture) -> Port {
    Port::spawn(super::command(host))
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_stranger_cannot_become_the_owner() {
    let mut fixture = Fixture::empty(&[]);
    let code = shown(fixture.init(COMMUNITY, "Retro Games"));
    check(&fixture, true);
    let db = fixture.database();
    // Only the digest is stored.
    let everything = format!("{:?}", contents(&db));
    assert!(!everything.contains(&code));
    let stored = policy(&db);
    let digest = stored.get_document("owner_invite").unwrap();
    let digest = digest.get_binary_generic("digest").unwrap();
    assert_eq!(hex::encode(digest), hash(&code));

    // An ordinary invite, however it got there, does not open it either.
    let mut invite = key();
    let bytes = hex::decode(hash("ordinary")).unwrap();
    invite.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes,
        },
    );
    db.collection::<Document>("invites")
        .insert_one(doc! {"_id":invite,"revoked":false,"remaining":5_i32,
        "expires":DateTime::now().timestamp_millis() + 3_600_000})
        .run()
        .checked();
    let mut port = worker(&fixture);
    assert_eq!(port.send(json!({"op":"ping"}))["direct"], false);
    for (seed, invite) in [
        ("s1", None),
        ("s2", Some("guess")),
        ("s3", Some("ordinary")),
    ] {
        port.reject(join('s', seed, invite), "denied");
    }
    assert_eq!(policy(&db), stored);
    for name in ["members", "ownership", "audit"] {
        let rows = db.collection::<Document>(name);
        assert_eq!(rows.count_documents(doc! {}).run().checked(), 0, "{name}");
    }

    // Two people with the code: one becomes the owner, the other stays out.
    let mut other = worker(&fixture);
    let (one, two) = std::thread::scope(|scope| {
        let one = scope.spawn(|| port.send(join('a', "a", Some(&code))));
        let two = other.send(join('b', "b", Some(&code)));
        (one.join().unwrap(), two)
    });
    assert!((one["ok"] == true) != (two["ok"] == true), "{one} {two}");
    let (winner, seed, loser) = if one["ok"] == true {
        ('a', "a", 'b')
    } else {
        std::mem::swap(&mut port, &mut other);
        ('b', "b", 'a')
    };
    assert_eq!(owner(&mut port, seed), id(winner));
    assert!(is_owner(&mut port, seed));
    assert_eq!(policy(&db), doc! {"_id":key(),"direct":true,"joins":1_i64});

    // The winner may repeat a join whose answer was lost. For anyone else the
    // code is spent. The community is open now, and joining it gives nothing.
    assert_eq!(port.send(join(winner, "again", Some(&code)))["revision"], 1);
    port.reject(join(loser, "late", Some(&code)), "denied");
    assert_eq!(port.send(json!({"op":"ping"}))["direct"], true);
    assert_eq!(port.send(join('s', "s4", None))["revision"], 1);
    assert_eq!(owner(&mut port, "s4"), id(winner));
    assert!(!is_owner(&mut port, "s4"));
    refused(
        fixture.show(owner_invite(&fixture, COMMUNITY)),
        "already joined",
    );

    drop(port);
    drop(other);
    fixture.stop();
    fixture.start();
    fixture.database();
    let mut port = worker(&fixture);
    assert_eq!(port.send(proof(&id(winner), "back", None))["active"], true);
    assert!(is_owner(&mut port, "back"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_owner_invite_expires_and_can_be_replaced() {
    let fixture = Fixture::empty(&[]);
    let db = fixture.database();
    // Never into a pipe or a file. Nothing is created before that is certain.
    let piped = fixture.init_command(COMMUNITY, "A").output().unwrap();
    refused(piped, "only on a terminal");
    assert!(contents(&db).is_empty());
    refused(
        fixture.show(owner_invite(&fixture, COMMUNITY)),
        "does not exist",
    );

    let first = shown(fixture.init(COMMUNITY, "Retro Games"));
    let expires = |row: Document| {
        let invite = row.get_document("owner_invite").unwrap();
        invite.get_i64("expires").unwrap()
    };
    let left = expires(policy(&db)) - DateTime::now().timestamp_millis();
    // The worker refuses an invite with more than 24 hours left. Five minutes
    // remain for a clock that is set back.
    assert!((85_800_000..=86_100_000).contains(&left));
    db.collection::<Document>("policies")
        .update_one(
            doc! {"_id":key()},
            doc! {"$set":{"owner_invite.expires":DateTime::now().timestamp_millis() - 1}},
        )
        .run()
        .checked();
    let mut port = worker(&fixture);
    port.reject(join('a', "a1", Some(&first)), "denied");
    // Expiry does not open the community.
    port.reject(join('s', "s1", None), "denied");

    let set = |change: Document| {
        db.collection::<Document>("policies")
            .update_one(doc! {"_id":key()}, change)
            .run()
            .checked();
    };
    set(doc! {"$set":{"joins":"none"}});
    refused(
        fixture.show(owner_invite(&fixture, COMMUNITY)),
        "is damaged",
    );
    set(doc! {"$set":{"joins":0_i64}});

    // The worker's own rights are enough to replace it.
    fixture.grant(Some(super::two_communities::WORKER_RIGHTS));
    let piped = owner_invite(&fixture, COMMUNITY).output().unwrap();
    refused(piped, "only on a terminal");
    let mut extra = owner_invite(&fixture, COMMUNITY);
    extra.arg("now");
    refused(fixture.show(extra), "Usage:");
    let second = shown(fixture.show(owner_invite(&fixture, COMMUNITY)));
    let third = shown(fixture.show(owner_invite(&fixture, COMMUNITY)));
    // 32 random bytes in each: no part is fixed, repeated or shared.
    let parts: std::collections::HashSet<_> = [&first, &second, &third]
        .iter()
        .flat_map(|code| URL_SAFE_NO_PAD.decode(code).unwrap())
        .collect::<Vec<_>>()
        .chunks(4)
        .map(<[u8]>::to_vec)
        .collect();
    assert_eq!(parts.len(), 3 * 8);
    port.reject(join('a', "a2", Some(&first)), "denied");
    port.reject(join('a', "a3", Some(&second)), "denied");
    assert_eq!(port.send(join('a', "a4", Some(&third)))["revision"], 1);
    assert!(is_owner(&mut port, "a4"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn communities_made_before_owner_invites() {
    // The fixture's community has no owner invite, like every older one.
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(join('a', "a", None))["revision"], 1);
    assert!(is_owner(&mut port, "a"));
    drop(port);

    // One that nobody has joined yet can still be closed.
    assert!(fixture.open(SECOND, "Second"));
    let mut cmd = super::command(&fixture);
    cmd.env("INTERCORD_COMMUNITY_ID", SECOND);
    let mut port = Port::spawn(cmd);
    assert_eq!(port.send(json!({"op":"ping"}))["direct"], true);
    let code = shown(fixture.show(owner_invite(&fixture, SECOND)));
    assert_eq!(port.send(json!({"op":"ping"}))["direct"], false);
    port.reject(join('s', "s", None), "denied");
    assert_eq!(port.send(join('b', "b", Some(&code)))["revision"], 1);
    assert!(is_owner(&mut port, "b"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn changes_between_reading_and_writing_are_noticed() {
    let fixture = Fixture::empty(&["enableTestCommands=1"]);
    let (db, admin) = (fixture.database(), fixture.admin());
    let code = shown(fixture.init(COMMUNITY, "Retro Games"));
    let mut port = worker(&fixture);
    let hold = || hold_mode(&admin, &["update"], doc! {"times":1}, 1500);
    let pause = || std::thread::sleep(std::time::Duration::from_millis(500));
    let nobody = || {
        for name in ["members", "ownership", "audit"] {
            let rows = db.collection::<Document>(name);
            assert_eq!(rows.count_documents(doc! {}).run().checked(), 0, "{name}");
        }
    };

    // The code expires after the join read it and before the join saves.
    db.collection::<Document>("policies")
        .update_one(
            doc! {"_id":key()},
            doc! {"$set":{"owner_invite.expires":DateTime::now().timestamp_millis() + 700}},
        )
        .run()
        .checked();
    hold();
    assert_eq!(port.send(join('a', "a1", Some(&code)))["ok"], false);
    nobody();

    // A new code is made while a join holds the old one.
    let code = shown(fixture.show(owner_invite(&fixture, COMMUNITY)));
    hold();
    let (joined, new) = std::thread::scope(|scope| {
        let join = scope.spawn(|| port.send(join('s', "s1", Some(&code))));
        pause();
        let new = fixture.show(owner_invite(&fixture, COMMUNITY));
        assert!(!join.is_finished(), "the join was not held");
        (join.join().unwrap(), new)
    });
    assert_eq!(joined["ok"], false);
    nobody();

    // The owner joins while --owner-invite is about to save another code.
    let code = shown(new);
    hold();
    let late = std::thread::scope(|scope| {
        let late = scope.spawn(|| fixture.show(owner_invite(&fixture, COMMUNITY)));
        pause();
        assert_eq!(port.send(join('a', "a2", Some(&code)))["revision"], 1);
        assert!(!late.is_finished(), "--owner-invite was not held");
        late.join().unwrap()
    });
    refused(late, "already joined");
    assert!(is_owner(&mut port, "a2"));
    assert_eq!(policy(&db), doc! {"_id":key(),"direct":true,"joins":1_i64});
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node"]
fn through_the_gateway() {
    let mut host = Fixture::empty(&[]);
    let code = shown(host.init(COMMUNITY, "Retro Games"));
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port")).join("owner.mjs"));
    let mut people = Service::start(cmd, &host.dir);
    people.expect("keys\n", 20);
    for phase in ["before", "after"] {
        let (service, port) = gateway(&host);
        people.send(&format!("{phase} {port} {code}"));
        people.expect(&format!("{phase}\n"), 60);
        service.finish();
        host.stop();
        host.start();
        host.database();
    }
    people.finish();
}
