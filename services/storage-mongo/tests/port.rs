#![cfg(target_os = "linux")]
#[path = "port/desktop.rs"]
mod desktop;
#[path = "port/fixture.rs"]
mod fixture;

use fixture::{key, Checked, Fixture, COMMUNITY, ORIGIN};
use mongodb::{
    bson::{doc, DateTime, Document},
    sync::Database,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    process::{Child, Command, Stdio},
};

struct Port(Child);

fn command(host: &Fixture) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_intercord-mongo"));
    cmd.env_clear();
    host.configure(&mut cmd);
    cmd
}

fn check(host: &Fixture, expected: bool) {
    let output = command(host).arg("--check").output().unwrap();
    assert_eq!(output.status.success(), expected);
    assert!(output.stderr.is_empty() && output.stdout.is_empty());
}

impl Port {
    fn start(host: &Fixture) -> Self {
        let mut worker = Self(
            command(host)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        assert!(
            worker.send(json!({"op":"ping"}))
                == json!({
                    "ok":true,"origin":ORIGIN,"communityId":COMMUNITY,"direct":true,
                    "historyPagination":1
                })
        );
        assert!(
            worker.send(json!({"op":"settings"}))
                == json!({
                    "ok":true,
                    "name":"Retro Games",
                    "branding": {
                        "version":1,
                        "description":"A community for classic games, hardware and high scores."
                    }
                })
        );
        worker
    }

    fn send(&mut self, message: Value) -> Value {
        let body = serde_json::to_vec(&message).unwrap();
        let input = self.0.stdin.as_mut().unwrap();
        input.write_all(&(body.len() as u32).to_be_bytes()).unwrap();
        input.write_all(&body).unwrap();
        input.flush().unwrap();
        let output = self.0.stdout.as_mut().unwrap();
        let mut header = [0; 4];
        output.read_exact(&mut header).unwrap();
        let n = u32::from_be_bytes(header);
        assert!((1..=1024 * 1024).contains(&n));
        let mut bytes = vec![0; n as usize];
        output.read_exact(&mut bytes).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    fn reject(&mut self, request: Value, expected: &str) {
        assert!(self.send(request) == json!({"ok":false,"error":expected}));
    }
}

impl Drop for Port {
    fn drop(&mut self) {
        self.0.kill().unwrap();
        self.0.wait().unwrap();
        let mut errors = vec![];
        self.0
            .stderr
            .take()
            .unwrap()
            .read_to_end(&mut errors)
            .unwrap();
        assert!(errors.is_empty(), "unexpected stderr from storage child");
    }
}

fn hash(seed: &str) -> String {
    hex::encode(Sha256::digest(seed.as_bytes()))
}

fn canonical(member: &str) -> String {
    let digest = Sha256::digest(member.as_bytes());
    let raw = u64::from_be_bytes(digest[..8].try_into().unwrap());
    if raw == 0 {
        "1".to_owned()
    } else {
        raw.to_string()
    }
}

fn proof(member: &str, seed: &str, revision: Option<i64>) -> Value {
    proof_with_discord(member, seed, revision, &canonical(member))
}

fn proof_with_discord(member: &str, seed: &str, revision: Option<i64>, discord_id: &str) -> Value {
    let mut body = json!({"op":"resume","member":member,"discord_id":discord_id,
        "proof":hash(&format!("proof.{seed}")),
        "expires":DateTime::now().timestamp_millis()+115_000,"session":hash(seed)});
    if let Some(generation) = revision {
        body["op"] = json!("join");
        body["revision"] = json!(generation);
    }
    body
}

fn member_key(member: &str) -> Document {
    let mut id = key();
    id.insert("member", member);
    id
}

fn post(seed: &str, content: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":"general","nonce":"shared","content":content})
}

fn history(seed: &str) -> Value {
    json!({"op":"history","session":hash(seed),"channel":"general"})
}

fn history_page(seed: &str, before: Option<i64>) -> Value {
    let mut body = json!({"op":"history_page","session":hash(seed),"channel":"general"});
    if let Some(before) = before {
        body["before"] = json!(before);
    }
    body
}

fn message_sequences(page: &Value) -> Vec<i64> {
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| {
            message["id"]
                .as_str()
                .unwrap()
                .strip_prefix("msg-")
                .unwrap()
                .parse::<i64>()
                .unwrap()
        })
        .collect()
}

fn persisted(db: &Database, posts: u64) {
    for (name, n) in [
        ("messages", posts),
        ("nonces", posts),
        ("members", 2),
        ("audit", 2),
    ] {
        assert_eq!(
            db.collection::<Document>(name)
                .count_documents(doc! {})
                .run()
                .checked(),
            n
        );
    }
    let policy = db
        .collection::<Document>("policies")
        .find_one(doc! {"_id":key()})
        .run()
        .checked()
        .unwrap();
    assert_eq!(policy.get_i64("joins"), Ok(2));
    if posts > 0 {
        let message = db
            .collection::<Document>("messages")
            .find_one(doc! {"_id.channel":"general"})
            .run()
            .checked()
            .unwrap();
        assert!(message.get_str("messageId").is_ok());
        assert!(message.get_i64("bucket").is_ok());
        let nonce = db
            .collection::<Document>("nonces")
            .find_one(doc! {"_id.channel":"general"})
            .run()
            .checked()
            .unwrap();
        assert!(nonce.get_str("messageId").is_ok());
        assert!(nonce.get_i64("bucket").is_ok());
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn canonical_discord_identity_binding() {
    let fixture = Fixture::create();
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let c = format!("m_{}", "c".repeat(43));
    let d = format!("m_{}", "d".repeat(43));
    let a_id = canonical(&a);
    let b_id = canonical(&b);
    let db = fixture.database();
    let members = db.collection::<Document>("members");
    let audit = db.collection::<Document>("audit");
    // The first admitted member becomes the scoped owner, and an owner cannot
    // leave until ownership is transferred. Seed an operator-backfilled owner
    // so departure below exercises an ordinary member.
    let owner = format!("m_{}", "e".repeat(43));
    db.collection::<Document>("ownership")
        .insert_one(doc! {
            "_id": key(), "member": owner, "generation": 1_i64, "revision": 0_i64
        })
        .run()
        .checked();
    let mut port = Port::start(&fixture);

    // Malformed canonical IDs are rejected by the wire before any dispatch.
    let mut malformed = proof(&a, "malformed", None);
    malformed["discord_id"] = json!("01");
    port.reject(malformed, "invalid");
    let mut missing = proof(&a, "missing", None);
    missing.as_object_mut().unwrap().remove("discord_id");
    port.reject(missing, "invalid");
    assert_eq!(members.count_documents(doc! {}).run().checked(), 0);

    // Confirmed absence resumes without inserting a row.
    assert_eq!(
        port.send(proof(&a, "a-first", None)),
        json!({"ok":true,"active":false,"member":a,"revision":0})
    );
    assert_eq!(members.count_documents(doc! {}).run().checked(), 0);

    // First admission binds the canonical ID to the host-local member key.
    assert_eq!(port.send(proof(&a, "a-join", Some(0)))["revision"], 1);
    let row = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(row.get_str("discord_id"), Ok(a_id.as_str()));
    assert_eq!(row.get_bool("active"), Ok(true));
    assert_eq!(row.get_i64("generation"), Ok(1));
    assert_eq!(audit.count_documents(doc! {}).run().checked(), 1);

    // Exact retry verifies the same binding and writes no second audit row.
    assert_eq!(port.send(proof(&a, "a-retry", Some(0)))["revision"], 1);
    assert_eq!(audit.count_documents(doc! {}).run().checked(), 1);

    // A different canonical ID for the same member is a conflict.
    port.reject(
        proof_with_discord(&a, "a-conflict", None, &b_id),
        "conflict",
    );
    port.reject(
        proof_with_discord(&a, "a-conflict-join", Some(0), &b_id),
        "conflict",
    );

    // A second scoped member cannot claim the first member's Discord ID.
    port.reject(
        proof_with_discord(&b, "b-duplicate", Some(0), &a_id),
        "conflict",
    );
    assert_eq!(
        members
            .count_documents(doc! {"_id": member_key(&b)})
            .run()
            .checked(),
        0
    );
    assert!(members
        .insert_one(doc! {
            "_id": member_key(&b), "active": false, "generation": 0_i64,
            "discord_id": &a_id
        })
        .run()
        .is_err());

    // Departure retains the one-to-one mapping, blocking another member from
    // claiming it while allowing the same verified identity to rejoin.
    let departed_reply = port.send(json!({"op":"leave","session":hash("a-join")}));
    assert_eq!(departed_reply["ok"], true, "leave reply: {departed_reply}");
    let departed = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(departed.get_bool("active"), Ok(false));
    assert_eq!(departed.get_i64("generation"), Ok(2));
    assert_eq!(departed.get_str("discord_id"), Ok(a_id.as_str()));
    port.reject(
        proof_with_discord(&b, "b-after-leave", Some(0), &a_id),
        "conflict",
    );
    assert_eq!(
        port.send(proof(&a, "a-after-leave", None)),
        json!({"ok":true,"active":false,"member":a,"revision":2})
    );
    assert_eq!(port.send(proof(&a, "a-rejoin", Some(2)))["revision"], 3);

    // A grant is not authority by itself: removing the persisted mapping
    // invalidates the next authorized operation.
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("a-rejoin")}))["ok"],
        true
    );
    members
        .update_one(
            doc! {"_id": member_key(&a)},
            doc! {"$unset": {"discord_id": ""}},
        )
        .run()
        .checked();
    port.reject(
        json!({"op":"auth","session":hash("a-rejoin")}),
        "unauthorized",
    );
    assert_eq!(port.send(proof(&a, "a-restore", None))["active"], true);
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&a)})
            .run()
            .checked()
            .unwrap()
            .get_str("discord_id"),
        Ok(a_id.as_str())
    );

    // Legacy inactive rows are upgraded atomically on resume, then retain the
    // mapping through the first bound admission.
    members
        .insert_one(doc! {
            "_id": member_key(&c), "active": false, "generation": 0_i64
        })
        .run()
        .checked();
    assert_eq!(
        port.send(proof(&c, "c-legacy-resume", None)),
        json!({"ok":true,"active":false,"member":c,"revision":0})
    );
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&c)})
            .run()
            .checked()
            .unwrap()
            .get_str("discord_id"),
        Ok(canonical(&c).as_str())
    );
    assert_eq!(
        port.send(proof(&c, "c-legacy-join", Some(0)))["revision"],
        1
    );

    // A legacy active row is upgraded by an exact join retry without adding a
    // second membership event.
    members
        .insert_one(doc! {
            "_id": member_key(&d), "active": true, "generation": 1_i64,
            "receipt": {"previous": 0_i64, "direct": true}
        })
        .run()
        .checked();
    assert_eq!(
        port.send(proof(&d, "d-legacy-retry", Some(0)))["revision"],
        1
    );
    let upgraded = members
        .find_one(doc! {"_id": member_key(&d)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(upgraded.get_str("discord_id"), Ok(canonical(&d).as_str()));
    assert_eq!(upgraded.get_i64("generation"), Ok(1));
    assert_eq!(
        audit
            .count_documents(doc! {"_id.member": member_key(&d)})
            .run()
            .checked(),
        0
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_members_and_restart() {
    let mut fixture = Fixture::create();
    check(&fixture, true);
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let mut first = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    let join_a = proof(&a, "a", Some(0));
    let join_b = proof(&b, "b", Some(0));
    for member in [&a, &b] {
        let seed = format!("{member}.new");
        assert!(
            first.send(proof(member, &seed, None))
                == json!({"ok":true,"active":false,"member":member,"revision":0})
        );
        first.reject(history(&seed), "unauthorized");
    }
    assert!(first.send(join_a.clone())["revision"] == 1);
    assert!(second.send(join_b.clone())["revision"] == 1);
    second.reject(join_a.clone(), "denied");
    assert!(first.send(proof(&a, "a-retry", Some(0)))["revision"] == 1);
    let unused = proof(&a, "collision", None);
    let mut collision = unused.clone();
    collision["session"] = json!(hash("a"));
    first.reject(collision, "denied");
    first.reject(unused, "denied");

    // Same actor and nonce from two distinct authenticated processes.
    assert!(second.send(proof(&a, "another-a", None))["active"] == true);
    let (one, retry) = std::thread::scope(|s| {
        let first = s.spawn(|| first.send(post("a", "one 🟢")));
        let retry = second.send(post("another-a", "one 🟢"));
        (first.join().unwrap(), retry)
    });
    assert!(one["message"] == retry["message"]);
    assert!(matches!(
        (one["replay"].as_bool(), retry["replay"].as_bool()),
        (Some(true), Some(false)) | (Some(false), Some(true))
    ));

    let two = second.send(post("b", "two"));
    assert!(two["replay"] == false);
    assert!(one["message"]["authorId"] == a && two["message"]["authorId"] == b);
    assert!(one["message"]["id"] != two["message"]["id"]);
    first.reject(post("a", "changed"), "conflict");
    let expected = json!({"ok":true,"members":[a,b],"messages":[one["message"],two["message"]]});
    assert!(first.send(history("a")) == expected && second.send(history("b")) == expected);
    persisted(&fixture.database(), 2);

    drop(first);
    drop(second);
    fixture.stop();
    check(&fixture, false);
    fixture.start();
    persisted(&fixture.database(), 2);
    check(&fixture, true);
    let mut fresh = Port::start(&fixture);
    fresh.reject(history("a"), "unauthorized");
    fresh.reject(post("b", "two"), "unauthorized");
    fresh.reject(join_a, "denied");
    fresh.reject(join_b, "denied");
    for (member, seed) in [(&a, "newA"), (&b, "newB")] {
        let resume = fresh.send(proof(member, seed, None));
        assert!(resume["active"] == true && resume["member"] == *member && resume["revision"] == 1);
        assert!(fresh.send(history(seed)) == expected);
    }
    let replay = fresh.send(post("newA", "one 🟢"));
    assert!(replay["replay"] == true && replay["message"] == one["message"]);
    persisted(&fixture.database(), 2);

    let mut other = Port::start(&fixture);
    assert!(other.send(proof(&a, "other", None))["active"] == true);
    let transfer = json!({
        "op":"transfer_ownership",
        "session":hash("newA"),
        "target":b,
        "target_generation":1,
        "revision":0
    });
    fresh.reject(transfer.clone(), "denied");
    assert!(
        fresh.send(json!({
            "op":"consent_ownership", "session":hash("newB"), "revision":0
        }))["ok"]
            == true
    );
    let mut stale = transfer.clone();
    stale["revision"] = json!(1);
    fresh.reject(stale, "denied");
    fresh.reject(transfer.clone(), "denied");
    assert!(
        fresh.send(json!({
            "op":"consent_ownership", "session":hash("newB"), "revision":0
        }))["ok"]
            == true
    );
    assert!(fresh.send(transfer.clone())["ok"] == true);
    assert!(fresh.send(transfer.clone())["retry"] == true);
    let mut former_owner_retry = transfer.clone();
    former_owner_retry["session"] = json!(hash("other"));
    other.reject(former_owner_retry, "denied");
    assert!(fresh.send(json!({"op":"leave","session":hash("newA")}))["ok"] == true);
    other.reject(history("other"), "unauthorized");
    other.reject(post("other", "one 🟢"), "unauthorized");
    fresh.reject(proof(&a, "stale", Some(0)), "denied");
    assert!(fresh.send(proof(&a, "departed", None))["revision"] == 2);
    assert!(fresh.send(history("newB")) == expected);
    assert!(fresh.send(proof(&a, "rejoin", Some(2)))["revision"] == 3);
    assert!(fresh.send(json!({"op":"revoke","session":hash("rejoin")}))["ok"] == true);
    fresh.reject(history("rejoin"), "unauthorized");
    assert!(fresh.send(history("newB")) == expected);

    let mut request = post("newB", "still here");
    request["nonce"] = json!("after-revoke");
    let sent = fresh.send(request);
    assert!(sent["ok"] == true && sent["replay"] == false);
    assert!(sent["message"]["authorId"] == b && sent["message"]["content"] == "still here");

    fresh.reject(post("rejoin", "one 🟢"), "unauthorized");
    let mut after_revoke = expected;
    after_revoke["messages"]
        .as_array_mut()
        .unwrap()
        .push(sent["message"].clone());
    assert!(fresh.send(history("newB")) == after_revoke);

    let mut pending = post("newB", "after worker replacement");
    pending["nonce"] = json!("pending-b");
    let authorized = fresh.send(json!({"op":"auth","session":hash("newB")}));
    assert!(
        authorized["ok"] == true
            && authorized["active"] == true
            && authorized["member"] == b
            && authorized["revision"] == 1,
        "B auth before worker replacement"
    );

    // Keep MongoDB running and recreate the worker's process-local grants.
    drop(other);
    drop(fresh);
    let mut fresh = Port::start(&fixture);
    fresh.reject(history("rejoin"), "unauthorized");
    fresh.reject(post("rejoin", "one 🟢"), "unauthorized");
    fresh.reject(history("newB"), "unauthorized");

    assert!(
        fresh.send(pending.clone()) == json!({"ok":false,"error":"unauthorized"}),
        "B pending post after worker replacement"
    );

    let resume = fresh.send(proof(&b, "restartB", None));
    assert!(resume["ok"] == true, "B resume after worker replacement");
    assert!(resume["active"] == true && resume["member"] == b && resume["revision"] == 1);
    assert!(fresh.send(history("restartB")) == after_revoke);

    let authorized = fresh.send(json!({"op":"auth","session":hash("restartB")}));
    assert!(authorized == resume, "B auth after resume");

    pending["session"] = json!(hash("restartB"));
    let posted = fresh.send(pending.clone());
    let message = &posted["message"];
    let id = &message["id"];
    assert!(
        posted["ok"] == true
            && posted["replay"] == false
            && message["authorId"] == b
            && message["content"] == pending["content"]
            && id.as_str().is_some_and(|s| !s.is_empty())
            && id != &one["message"]["id"]
            && id != &two["message"]["id"]
            && id != &sent["message"]["id"],
        "B first post after resume"
    );

    let retry = fresh.send(pending);
    assert!(
        retry["ok"] == true && retry["replay"] == true && &retry["message"] == message,
        "B exact retry after resume"
    );
    let mut recovered = after_revoke.clone();
    recovered["messages"]
        .as_array_mut()
        .expect("expected history array")
        .push(message.clone());
    assert!(
        fresh.send(history("restartB")) == recovered,
        "B final history after retry"
    );

    // A new author's budget is independent of both prior authors. An
    // identical retry is free even after all ten writes have committed.
    let c = format!("m_{}", "c".repeat(43));
    assert!(fresh.send(proof(&c, "rate", Some(0)))["active"] == true);
    let mut request = post("rate", "limited");
    for i in 0..10 {
        request["nonce"] = json!(format!("n{i}"));
        assert!(fresh.send(request.clone())["replay"] == false);
    }
    assert!(fresh.send(request)["replay"] == true);
    fresh.reject(post("rate", "limited"), "rate_limited");

    let db = fixture.database();
    db.collection::<Document>("policies")
        .update_one(doc! {"_id":key()}, doc! {"$set":{"direct":false}})
        .run()
        .checked();
    assert!(fresh.send(json!({"op":"ping"}))["direct"] == false);
    let d = format!("m_{}", "d".repeat(43));
    fresh.reject(proof(&d, "closed", Some(0)), "denied");
    db.collection::<Document>("chat_counters")
        .delete_one(doc! {"_id":key()})
        .run()
        .checked();
    fresh.reject(history("restartB"), "unavailable");
    fresh.reject(post("restartB", "two"), "unavailable");
    check(&fixture, false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn paginated_member_history_uses_sequences_and_keeps_departed_authors() {
    let fixture = Fixture::create();
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let c = format!("m_{}", "c".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "page-a", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&b, "page-b", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&c, "page-c", Some(0)))["revision"] == 1);
    assert!(port.send(json!({"op":"leave","session":hash("page-c")}))["ok"] == true);
    port.reject(history_page("page-c", None), "unauthorized");

    // Seed a durable channel with sequence gaps and rows that were deleted
    // after insertion. A departed author remains on retained rows without
    // returning to the active roster.
    let db = fixture.database();
    let now = DateTime::now();
    let rows: Vec<_> = (1_i64..=65)
        .map(|seq| {
            let author = if seq == 2 || seq == 64 {
                &c
            } else if seq % 3 == 0 {
                &b
            } else {
                &a
            };
            doc! {
                "_id":{"origin":ORIGIN,"community":COMMUNITY,"channel":"general","seq":seq},
                "author":author,
                "content":format!("seeded {seq}"),
                "createdAt":DateTime::from_millis(now.timestamp_millis() + seq * 1_000)
            }
        })
        .collect();
    db.collection::<Document>("messages")
        .insert_many(rows)
        .run()
        .checked();
    db.collection::<Document>("messages")
        .delete_many(doc! {"_id.seq":{"$in":[10_i64,50_i64,60_i64,61_i64]}})
        .run()
        .checked();

    let active = json!([a, b]);
    let first = port.send(history_page("page-a", None));
    assert_eq!(first["members"], active);
    let first_sequences = message_sequences(&first);
    assert_eq!(first_sequences.len(), 50);
    assert!(first_sequences.windows(2).all(|pair| pair[0] < pair[1]));
    assert_eq!(
        first_sequences,
        (13_i64..=65)
            .filter(|seq| ![50, 60, 61].contains(seq))
            .collect::<Vec<_>>()
    );
    assert_eq!(first["authors"], json!([a, b, c]));
    let cursor = first["nextBefore"]
        .as_i64()
        .expect("expected an older page");
    assert_eq!(cursor, 13);

    // The unparameterized legacy reply keeps its exact shape and members map,
    // while deriving stable message IDs from each row's persisted sequence.
    let legacy = port.send(history("page-a"));
    assert_eq!(
        legacy,
        json!({"ok": true, "members": [a, b, c], "messages": first["messages"]})
    );
    assert_eq!(legacy["messages"].as_array().unwrap().len(), 50);
    assert_eq!(message_sequences(&legacy), first_sequences);

    // Deleting the row that produced the cursor must not invalidate it: the
    // keyset query uses the persisted sequence value only.
    db.collection::<Document>("messages")
        .delete_one(doc! {"_id.seq": 13_i64})
        .run()
        .checked();

    let second = port.send(history_page("page-b", Some(cursor)));
    assert_eq!(second["members"], active);
    let second_sequences = message_sequences(&second);
    assert_eq!(
        second_sequences,
        (1_i64..13).filter(|seq| *seq != 10).collect::<Vec<_>>()
    );
    assert_eq!(second["authors"], json!([a, b, c]));
    assert_eq!(second["nextBefore"], Value::Null);
    assert!(second["members"]
        .as_array()
        .unwrap()
        .iter()
        .all(|id| id != &c));
    assert!(second["authors"]
        .as_array()
        .unwrap()
        .iter()
        .any(|id| id == &c));

    let mut combined = second_sequences;
    combined.extend(first_sequences);
    combined.sort_unstable();
    assert_eq!(combined.len(), 61);
    assert!(combined.windows(2).all(|pair| pair[0] < pair[1]));

    // Malformed commands and invalid cursor values fail before touching Mongo.
    port.reject(
        json!({"op":"history_page","session":hash("page-a"),"channel":"general","before":0}),
        "invalid",
    );
    port.reject(
        json!({"op":"history_page","session":hash("page-a"),"channel":"general","before":null}),
        "invalid",
    );
    port.reject(
        json!({"op":"history_page","session":hash("page-a"),"channel":"general","extra":1}),
        "invalid",
    );

    // Authorization is rechecked on cursor pages and never falls back to an
    // anonymous read when a session is revoked.
    assert!(port.send(json!({"op":"revoke","session":hash("page-a")}))["ok"] == true);
    port.reject(history_page("page-a", Some(cursor)), "unauthorized");
    assert_eq!(
        port.send(history_page("page-b", Some(cursor)))["messages"],
        second["messages"]
    );
}

fn role_replace(session: &str, revision: i64, assignments: Value, overwrites: Value) -> Value {
    json!({"op":"replace_roles","session":hash(session),"revision":revision,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"66560"},
            {"id":"writer","name":"Writer","position":1,"color":null,"hoist":false,"permissions":"2048"}],
        "assignments":assignments,
        "channels":[{"id":"general","overwrites":overwrites}]})
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_roles_update_permissions_atomically() {
    let fixture = Fixture::create();
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "role-a", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&b, "role-b", Some(0)))["revision"] == 1);

    // Only the current ownership row member can replace roles.
    let denied = role_replace("role-b", 0, json!([]), json!([]));
    port.reject(denied, "denied");

    let owner_assignments = json!([{"member":a,"generation":1,"roleIds":["writer"]}]);
    assert_eq!(
        port.send(role_replace(
            "role-a",
            0,
            owner_assignments.clone(),
            json!([])
        )),
        json!({"ok":true,"revision":1})
    );
    port.reject(post("role-b", "denied"), "denied");
    assert!(port.send(post("role-a", "allowed"))["ok"] == true);
    let roles = port.send(json!({"op":"roles","session":hash("role-a")}));
    assert_eq!(roles["revision"], 1);
    assert_eq!(roles["effectivePermissions"][0]["canSend"], true);

    // A per-member allow overwrite grants send without assigning the role.
    let member_allow = json!([{"type":"member","id":b,"generation":1,"allow":"2048","deny":"0"}]);
    assert_eq!(
        port.send(role_replace("role-a", 1, owner_assignments, member_allow)),
        json!({"ok":true,"revision":2})
    );
    let allowed = port.send(post("role-b", "member allowed"));
    assert!(allowed["ok"] == true && allowed["replay"] == false);
    port.reject(json!({"op":"roles","session":hash("role-b")}), "denied");
    let channels = port.send(json!({"op":"channels","session":hash("role-b")}));
    assert_eq!(channels["revision"], 2);
    assert_eq!(channels["channels"][0]["canSend"], true);

    // Recreate the worker while MongoDB keeps running. In-memory grants are
    // lost, but durable roles and member overwrites must still enforce.
    drop(port);
    let mut port = Port::start(&fixture);
    port.reject(history("role-a"), "unauthorized");
    assert!(port.send(proof(&a, "role-a-restart", None))["active"] == true);
    assert!(port.send(proof(&b, "role-b-restart", None))["active"] == true);
    port.reject(
        json!({"op":"roles","session":hash("role-b-restart")}),
        "denied",
    );
    let channels = port.send(json!({"op":"channels","session":hash("role-b-restart")}));
    assert_eq!(channels["revision"], 2);
    assert_eq!(channels["channels"][0]["canSend"], true);
    let mut persisted = post("role-b-restart", "persisted allow");
    persisted["nonce"] = json!("after-restart");
    let posted = port.send(persisted);
    assert!(posted["ok"] == true && posted["replay"] == false);

    // The current owner bypasses a channel deny even when no assigned role
    // grants send, and the role read reports that same effective permission.
    let no_send = json!({
        "op":"replace_roles","session":hash("role-a-restart"),"revision":2,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"writer","name":"Writer","position":1,"color":null,"hoist":false,"permissions":"0"}],
        "assignments":[{"member":a,"generation":1,"roleIds":["writer"]}],
        "channels":[{"id":"general","overwrites":[
            {"type":"role","id":"everyone","generation":null,"allow":"0","deny":"2048"}]}]
    });
    assert_eq!(port.send(no_send), json!({"ok":true,"revision":3}));
    let owner_roles = port.send(json!({"op":"roles","session":hash("role-a-restart")}));
    assert_eq!(owner_roles["effectivePermissions"][0]["canSend"], true);
    port.reject(
        json!({"op":"roles","session":hash("role-b-restart")}),
        "denied",
    );
    let member_channels = port.send(json!({"op":"channels","session":hash("role-b-restart")}));
    assert_eq!(member_channels["channels"][0]["canSend"], false);
    let mut denied = post("role-b-restart", "member denied");
    denied["nonce"] = json!("member-denied");
    port.reject(denied, "denied");
    let mut owner_post = post("role-a-restart", "owner bypass");
    owner_post["nonce"] = json!("owner-bypass");
    let posted = port.send(owner_post);
    assert!(posted["ok"] == true && posted["replay"] == false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn departure_strips_assignments_and_member_overwrites() {
    let fixture = Fixture::create();
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "leave-a", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&b, "leave-b", Some(0)))["revision"] == 1);
    let assignments = json!([
        {"member":a,"generation":1,"roleIds":["writer"]},
        {"member":b,"generation":1,"roleIds":["writer"]}
    ]);
    let overwrites = json!([
        {"type":"role","id":"everyone","generation":null,"allow":"0","deny":"2048"},
        {"type":"role","id":"writer","generation":null,"allow":"2048","deny":"0"},
        {"type":"member","id":b,"generation":1,"allow":"2048","deny":"0"}
    ]);
    assert_eq!(
        port.send(role_replace("leave-a", 0, assignments, overwrites)),
        json!({"ok":true,"revision":1})
    );
    assert!(port.send(json!({"op":"leave","session":hash("leave-b")}))["ok"] == true);

    // The owner's read re-validates the aggregate against active members, so
    // a retained generation-bound assignment/overwrite would fail closed.
    let roles = port.send(json!({"op":"roles","session":hash("leave-a")}));
    assert_eq!(roles["revision"], 2);
    let assignments = roles["assignments"].as_array().unwrap();
    assert_eq!(assignments.len(), 1);
    assert_eq!(assignments[0]["member"], a);
    let overwrites = roles["channels"][0]["overwrites"].as_array().unwrap();
    assert_eq!(overwrites.len(), 2);
    assert!(overwrites.iter().all(|entry| entry["type"] == "role"));
    assert_eq!(roles["effectivePermissions"][0]["canSend"], true);
    port.reject(history("leave-b"), "unauthorized");
    let mut owner_post = post("leave-a", "owner still writes");
    owner_post["nonce"] = json!("owner-after-leave");
    assert!(port.send(owner_post)["ok"] == true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn history_and_post_use_channel_local_sequences() {
    let fixture = Fixture::create();
    let a = format!("m_{}", "a".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "channel-a", Some(0)))["revision"] == 1);
    let first = port.send(post("channel-a", "general one"));
    assert!(first["ok"] == true && first["message"]["id"] == "msg-1");

    // A channel sequence must not be inferred from the scope-wide write
    // fence. Even a replay remains valid when that counter lags.
    let db = fixture.database();
    db.collection::<Document>("chat_counters")
        .update_one(doc! {"_id":key()}, doc! {"$set":{"next":0_i64}})
        .run()
        .checked();
    let replayed = port.send(post("channel-a", "general one"));
    assert!(replayed["replay"] == true && replayed["message"]["id"] == "msg-1");

    let now = DateTime::now();
    db.collection::<Document>("messages")
        .insert_one(doc! {
            "_id":{"origin":ORIGIN,"community":COMMUNITY,"channel":"other","seq":1_i64},
            "author":&a,"content":"other channel","createdAt":now,
            "messageId":"1","bucket":now.timestamp_millis().div_euclid(86_400_000)
        })
        .run()
        .checked();
    db.collection::<Document>("chat_counters")
        .update_one(doc! {"_id":key()}, doc! {"$set":{"next":5_i64}})
        .run()
        .checked();

    let history_before = port.send(history("channel-a"));
    let messages = history_before["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["id"], "msg-1");

    let mut request = post("channel-a", "general two");
    request["nonce"] = json!("second");
    let second = port.send(request);
    assert_eq!(second["message"]["id"], "msg-2");

    let history_after = port.send(history("channel-a"));
    let ids: Vec<_> = history_after["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["id"].clone())
        .collect();
    assert_eq!(ids, vec![json!("msg-1"), json!("msg-2")]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn owner_can_replace_channel_catalog_and_restart_preserves_it() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "catalog-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "catalog-member", Some(0)))["revision"] == 1);

    let initial = port.send(json!({"op":"channels","session":hash("catalog-owner")}));
    assert_eq!(initial["revision"], 0);
    assert_eq!(initial["channels"].as_array().unwrap().len(), 1);

    let replacement = json!({
        "op":"replace_channels","session":hash("catalog-owner"),"revision":0,
        "channels":[
            {"id":"news","name":"News","type":"category","parentId":null,
             "position":0,"topic":null,"slowmode":0,"overwrites":[]},
            {"id":"announcements","name":"announcements","type":"announcement","parentId":"news",
             "position":1,"topic":"Official updates","slowmode":30,"overwrites":[]},
            {"id":"chat","name":"chat","type":"text","parentId":null,
             "position":2,"topic":"Open discussion","slowmode":30,"overwrites":[]},
            {"id":"general","name":"general","type":"text","parentId":null,
             "position":3,"topic":"Community chat","slowmode":0,"overwrites":[]}
        ]
    });
    assert_eq!(port.send(replacement), json!({"ok":true,"revision":1}));

    let role_update = json!({
        "op":"replace_roles","session":hash("catalog-owner"),"revision":1,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"writer","name":"Writer","position":1,"color":null,"hoist":false,"permissions":"2048"}
        ],
        "assignments":[],
        "channels":[{"id":"chat","overwrites":[]}]
    });
    assert_eq!(port.send(role_update), json!({"ok":true,"revision":2}));
    let catalog = port.send(json!({"op":"channels","session":hash("catalog-owner")}));
    assert_eq!(catalog["revision"], 2);
    assert_eq!(catalog["channels"][0]["id"], "news");
    assert_eq!(catalog["channels"][2]["topic"], "Open discussion");
    assert_eq!(catalog["channels"][2]["slowmode"], 30);

    let mut chat_post = post("catalog-owner", "chat message");
    chat_post["channel"] = json!("chat");
    chat_post["nonce"] = json!("chat-message");
    assert_eq!(port.send(chat_post)["ok"], true);
    let chat_history =
        port.send(json!({"op":"history","session":hash("catalog-owner"),"channel":"chat"}));
    assert_eq!(chat_history["messages"].as_array().unwrap().len(), 1);
    let mut member_chat = post("catalog-member", "member chat");
    member_chat["channel"] = json!("chat");
    member_chat["nonce"] = json!("member-chat");
    assert_eq!(port.send(member_chat)["ok"], true);
    let mut member_retry = post("catalog-member", "member chat again");
    member_retry["channel"] = json!("chat");
    member_retry["nonce"] = json!("member-chat-second");
    assert_eq!(
        port.send(member_retry),
        json!({"ok":false,"error":"rate_limited"})
    );
    port.reject(
        json!({
            "op":"replace_channels","session":hash("catalog-member"),"revision":2,
            "channels":[{"id":"chat","name":"chat","type":"text","parentId":null,
                         "position":0,"topic":"Open discussion","slowmode":0,"overwrites":[]}]
        }),
        "denied",
    );

    drop(port);
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "catalog-owner-restart", None))["active"] == true);
    let persisted = port.send(json!({"op":"channels","session":hash("catalog-owner-restart")}));
    assert_eq!(persisted["revision"], 2);
    assert_eq!(persisted["channels"][0]["id"], "news");
    assert_eq!(persisted["channels"][1]["type"], "announcement");
    assert_eq!(persisted["channels"][1]["slowmode"], 30);

    let removal = json!({
        "op":"replace_channels","session":hash("catalog-owner-restart"),"revision":2,
        "channels":[
            {"id":"news","name":"News","type":"category","parentId":null,
             "position":0,"topic":null,"slowmode":0,"overwrites":[]},
            {"id":"chat","name":"chat","type":"text","parentId":null,
             "position":1,"topic":"Open discussion","slowmode":30,"overwrites":[]},
            {"id":"general","name":"general","type":"text","parentId":null,
             "position":2,"topic":"Community chat","slowmode":0,"overwrites":[]}
        ]
    });
    assert_eq!(port.send(removal), json!({"ok":true,"revision":3}));
    drop(port);
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "catalog-owner-tombstone-restart", None))["active"] == true);
    let tombstone = fixture
        .database()
        .collection::<Document>("channel_tombstones")
        .find_one(doc! {"_id.channel":"announcements"})
        .run()
        .unwrap()
        .unwrap();
    assert_eq!(tombstone.get_i64("revision").unwrap(), 3);
    port.reject(
        json!({
            "op":"replace_channels","session":hash("catalog-owner-tombstone-restart"),"revision":3,
            "channels":[
                {"id":"news","name":"News","type":"category","parentId":null,
                 "position":0,"topic":null,"slowmode":0,"overwrites":[]},
                {"id":"announcements","name":"announcements","type":"announcement",
                 "parentId":"news","position":1,"topic":"Official updates","slowmode":30,
                 "overwrites":[]},
                {"id":"chat","name":"chat","type":"text","parentId":null,
                 "position":2,"topic":"Open discussion","slowmode":30,"overwrites":[]},
                {"id":"general","name":"general","type":"text","parentId":null,
                 "position":3,"topic":"Community chat","slowmode":0,"overwrites":[]}
            ]
        }),
        "conflict",
    );
}
