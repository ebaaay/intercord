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

    fn send_bytes(&mut self, body: &[u8]) -> Value {
        let input = self.0.stdin.as_mut().unwrap();
        input.write_all(&(body.len() as u32).to_be_bytes()).unwrap();
        input.write_all(body).unwrap();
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

    fn send(&mut self, message: Value) -> Value {
        let body = serde_json::to_vec(&message).unwrap();
        self.send_bytes(&body)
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
fn apply_timeout(
    seed: &str,
    target: &str,
    target_generation: i64,
    duration_seconds: i64,
    request_id: &str,
) -> Value {
    json!({
        "op": "apply_timeout",
        "session": hash(seed),
        "target": target,
        "target_generation": target_generation,
        "duration_seconds": duration_seconds,
        "request_id": request_id
    })
}

fn observe_timeouts(seed: &str) -> Value {
    json!({"op": "timeouts", "session": hash(seed)})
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

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_member_timeouts() {
    let mut fixture = Fixture::create();
    check(&fixture, true);
    let member = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let a = member('a');
    let b = member('b');
    let c = member('c');
    let d = member('d');
    let e = member('e');
    let g = member('g');
    let h = member('h');
    let mut port = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    for (id, seed) in [
        (&a, "a"),
        (&b, "b"),
        (&c, "c"),
        (&d, "d"),
        (&e, "e"),
        (&g, "g"),
    ] {
        let joined = port.send(proof(id, seed, Some(0)));
        assert_eq!(joined["ok"], true, "join {seed}: {joined}");
        assert_eq!(joined["active"], true);
        assert_eq!(joined["revision"], 1);
    }
    // Hold a second worker's live grant for the eventual target so the test
    // can prove durable stale-grant rejection after another worker applies.
    assert_eq!(second.send(proof(&d, "d-second", None))["active"], true);

    let db = fixture.database();
    let timeouts_col = db.collection::<Document>("member_timeouts");
    let consents = db.collection::<Document>("ownership_consents");
    let audit = db.collection::<Document>("audit");
    let receipt_count = || {
        audit
            .count_documents(doc! {"_id.event": "timeout_applied"})
            .run()
            .checked()
    };
    assert_eq!(timeouts_col.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(receipt_count(), 0);

    // Malformed or ambiguous wire input is rejected before any mutation.
    let mut malformed = vec![
        apply_timeout("a", "guest", 1, 60, "bad"),
        apply_timeout("a", &format!("m_{}", "a".repeat(42)), 1, 60, "bad"),
        apply_timeout("a", &d, 0, 60, "bad"),
        apply_timeout("a", &d, -1, 60, "bad"),
        apply_timeout("a", &d, 9_007_199_254_740_992, 60, "bad"),
        apply_timeout("a", &d, 1, 0, "bad"),
        apply_timeout("a", &d, 1, -1, "bad"),
        apply_timeout("a", &d, 1, 2_419_201, "bad"),
        apply_timeout("a", &d, 1, 60, ""),
        apply_timeout("a", &d, 1, 60, &"x".repeat(129)),
        apply_timeout("a", &d, 1, 60, "bad id"),
        apply_timeout("a", &d, 1, 60, "bad/id"),
    ];
    for field in [
        "target",
        "target_generation",
        "duration_seconds",
        "request_id",
        "session",
    ] {
        let mut request = apply_timeout("a", &d, 1, 60, "bad");
        request.as_object_mut().unwrap().remove(field);
        malformed.push(request);
    }
    for (field, value) in [
        ("target", json!(1)),
        ("target_generation", json!("1")),
        ("duration_seconds", json!(true)),
        ("request_id", json!(1)),
        ("session", json!("A".repeat(64))),
    ] {
        let mut request = apply_timeout("a", &d, 1, 60, "bad");
        request[field] = value;
        malformed.push(request);
    }
    let mut extra = apply_timeout("a", &d, 1, 60, "bad");
    extra["extra"] = json!(true);
    malformed.push(extra);
    for request in malformed {
        port.reject(request, "invalid");
    }
    let duplicate = format!(
        r#"{{"op":"apply_timeout","session":"{}","target":"{}","target_generation":1,"duration_seconds":60,"request_id":"dup-1","request_id":"dup-2"}}"#,
        hash("a"),
        d
    );
    assert_eq!(
        port.send_bytes(duplicate.as_bytes()),
        json!({"ok": false, "error": "invalid"})
    );
    assert_eq!(timeouts_col.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(receipt_count(), 0);

    // Discord MANAGE_ROLES is bit 28; MODERATE_MEMBERS is bit 40. A role name
    // alone grants nothing, and bit 28 must not authorize timeout operations.
    let roles = json!([
        {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
        {"id":"named-mod","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"0"},
        {"id":"manage-roles","name":"Manage roles","position":2,"color":null,"hoist":false,"permissions":"268435456"},
        {"id":"mod","name":"Timeout moderator","position":3,"color":null,"hoist":false,"permissions":"1099511627776"},
        {"id":"admin","name":"Administrator","position":4,"color":null,"hoist":false,"permissions":"8"}
    ]);
    let named_assignments = json!([{
        "member":&b,"generation":1,"roleIds":["named-mod","manage-roles"]
    }]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":0,
            "roles":&roles,"assignments":named_assignments,
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 1})
    );
    port.reject(apply_timeout("b", &d, 1, 60, "deny-named-role"), "denied");
    port.reject(apply_timeout("b", &d, 1, 60, "deny-manage-roles"), "denied");
    port.reject(apply_timeout("e", &d, 1, 60, "deny-ordinary"), "denied");

    let assignments = json!([
        {"member":&b,"generation":1,"roleIds":["mod"]},
        {"member":&c,"generation":1,"roleIds":["admin"]}
    ]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":1,
            "roles":&roles,"assignments":assignments,
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 2})
    );
    port.reject(apply_timeout("c", &c, 1, 60, "deny-self-admin"), "denied");
    port.reject(apply_timeout("c", &a, 1, 60, "deny-admin-owner"), "denied");
    port.reject(apply_timeout("a", &a, 1, 60, "deny-self-owner"), "denied");
    let absent = member('z');
    port.reject(apply_timeout("a", &absent, 1, 60, "deny-absent"), "denied");
    port.reject(apply_timeout("a", &d, 2, 60, "deny-stale-gen"), "conflict");
    assert_eq!(timeouts_col.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(receipt_count(), 0);

    // Pending ownership consent must not survive the timeout that follows it.
    assert_eq!(
        port.send(json!({
            "op":"consent_ownership","session":hash("d"),"revision":0
        })),
        json!({"ok":true,"member":&d,"generation":1,"revision":0})
    );
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        1
    );

    // Exact-generation moderator bit applies the timeout and every local
    // session for the target is retired immediately.
    let before = DateTime::now().timestamp_millis();
    let applied = port.send(apply_timeout("b", &d, 1, 60, "req-1"));
    let after = DateTime::now().timestamp_millis();
    assert_eq!(applied["ok"], true, "apply: {applied}");
    assert_eq!(applied["member"], d);
    assert_eq!(applied["generation"], 1);
    assert_eq!(applied["revision"], 0);
    assert_eq!(applied["retry"], false);
    let until = applied["until"].as_i64().unwrap();
    assert!(
        until >= before + 60_000 && until <= after + 60_000,
        "until {until} outside [{}, {}]",
        before + 60_000,
        after + 60_000
    );
    let row = timeouts_col
        .find_one(doc! {"_id": member_key(&d)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(row.len(), 5);
    assert_eq!(row.get_i64("generation"), Ok(1));
    assert_eq!(row.get_i64("until"), Ok(until));
    assert_eq!(row.get_i64("revision"), Ok(0));
    assert_eq!(row.get_str("requestId"), Ok("req-1"));
    let receipt = audit
        .find_one(doc! {
            "_id": {"origin": ORIGIN, "community": COMMUNITY,
                    "event": "timeout_applied", "request": "req-1"}
        })
        .run()
        .checked()
        .unwrap();
    assert_eq!(receipt.len(), 9);
    assert_eq!(receipt.get_str("actor"), Ok(b.as_str()));
    assert_eq!(receipt.get_i64("actorGeneration"), Ok(1));
    assert_eq!(receipt.get_str("target"), Ok(d.as_str()));
    assert_eq!(receipt.get_i64("targetGeneration"), Ok(1));
    assert_eq!(receipt.get_i64("durationSeconds"), Ok(60));
    assert_eq!(receipt.get_i64("until"), Ok(until));
    assert_eq!(receipt.get_i64("revision"), Ok(0));
    assert_eq!(receipt_count(), 1);
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        0,
        "applying a timeout must invalidate pending ownership consent"
    );

    port.reject(json!({"op":"auth","session":hash("d")}), "unauthorized");
    port.reject(post("d", "blocked locally"), "unauthorized");
    port.reject(json!({"op":"leave","session":hash("d")}), "unauthorized");
    port.reject(history("d"), "unauthorized");
    port.reject(json!({"op":"channels","session":hash("d")}), "unauthorized");
    port.reject(
        json!({"op":"ownership","session":hash("d")}),
        "unauthorized",
    );
    port.reject(
        json!({"op":"consent_ownership","session":hash("d"),"revision":0}),
        "unauthorized",
    );
    port.reject(observe_timeouts("d"), "unauthorized");
    port.reject(proof(&d, "d-join-retry", Some(0)), "denied");
    assert_eq!(
        consents.count_documents(doc! {}).run().checked(),
        0,
        "a timed out target cannot create ownership consent"
    );
    second.reject(
        json!({"op":"auth","session":hash("d-second")}),
        "unauthorized",
    );
    second.reject(post("d-second", "blocked elsewhere"), "unauthorized");
    second.reject(history("d-second"), "unauthorized");
    second.reject(
        json!({"op":"ownership","session":hash("d-second")}),
        "unauthorized",
    );
    second.reject(
        json!({"op":"consent_ownership","session":hash("d-second"),"revision":0}),
        "unauthorized",
    );
    assert_eq!(
        consents.count_documents(doc! {}).run().checked(),
        0,
        "a live grant on another worker cannot consent during a timeout"
    );

    // Transfers to an actively timed-out target are denied without consuming
    // a consent row, and malformed target timeout state fails closed.
    let transfer_to_d = json!({
        "op":"transfer_ownership","session":hash("a"),
        "target":&d,"target_generation":1,"revision":0
    });
    port.reject(transfer_to_d.clone(), "denied");
    consents
        .insert_one(doc! {"_id": member_key(&d), "generation": 1_i64, "revision": 0_i64})
        .run()
        .checked();
    port.reject(transfer_to_d.clone(), "denied");
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        1,
        "denied transfer must not consume a consent row"
    );
    timeouts_col
        .update_one(doc! {"_id": member_key(&d)}, doc! {"$set": {"extra": true}})
        .run()
        .checked();
    port.reject(transfer_to_d.clone(), "unavailable");
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&d)})
            .run()
            .checked(),
        1,
        "malformed timeout state must fail closed before consuming consent"
    );
    timeouts_col
        .update_one(doc! {"_id": member_key(&d)}, doc! {"$unset": {"extra": ""}})
        .run()
        .checked();
    consents
        .delete_one(doc! {"_id": member_key(&d)})
        .run()
        .checked();

    assert_eq!(
        port.send(json!({"op":"auth","session":hash("b")}))["active"],
        true
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("e")}))["active"],
        true
    );

    // Exact retry is write-free. Reusing the same request ID with a changed
    // field conflicts. Reapplying for the same generation advances revision.
    let retried = port.send(apply_timeout("b", &d, 1, 60, "req-1"));
    assert_eq!(
        retried,
        json!({"ok": true, "member": &d, "generation": 1, "until": until,
               "revision": 0, "retry": true})
    );
    assert_eq!(receipt_count(), 1);
    for changed in [
        apply_timeout("b", &d, 1, 61, "req-1"),
        apply_timeout("b", &e, 1, 60, "req-1"),
        apply_timeout("b", &d, 2, 60, "req-1"),
        apply_timeout("c", &d, 1, 60, "req-1"),
    ] {
        port.reject(changed, "conflict");
    }
    assert_eq!(receipt_count(), 1);
    let second_apply = port.send(apply_timeout("b", &d, 1, 60, "req-2"));
    assert_eq!(second_apply["ok"], true);
    assert_eq!(second_apply["revision"], 1);
    assert_eq!(second_apply["retry"], false);
    let until2 = second_apply["until"].as_i64().unwrap();
    assert!(until2 >= until);
    assert_eq!(receipt_count(), 2);
    let row = timeouts_col
        .find_one(doc! {"_id": member_key(&d)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(row.get_i64("until"), Ok(until2));
    assert_eq!(row.get_i64("revision"), Ok(1));
    assert_eq!(row.get_str("requestId"), Ok("req-2"));
    let original = port.send(apply_timeout("b", &d, 1, 60, "req-1"));
    assert_eq!(original["until"], until);
    assert_eq!(original["revision"], 0);
    assert_eq!(original["retry"], true);
    assert_eq!(receipt_count(), 2);

    // Worker restart loses grants but keeps the timeout and audit receipt.
    drop(port);
    drop(second);
    let mut port = Port::start(&fixture);
    port.reject(proof(&d, "d-restart", None), "denied");
    port.reject(proof(&d, "d-join-retry-restart", Some(0)), "denied");
    assert_eq!(port.send(proof(&a, "a-restart", None))["active"], true);
    assert_eq!(port.send(proof(&b, "b-restart", None))["active"], true);
    assert_eq!(port.send(proof(&c, "c-restart", None))["active"], true);
    assert_eq!(port.send(proof(&e, "e-restart", None))["active"], true);
    let retry_restarted = port.send(apply_timeout("b-restart", &d, 1, 60, "req-1"));
    assert_eq!(
        retry_restarted,
        json!({"ok": true, "member": &d, "generation": 1, "until": until,
               "revision": 0, "retry": true})
    );
    assert_eq!(receipt_count(), 2);

    let observation = port.send(observe_timeouts("a-restart"));
    assert_eq!(observation["ok"], true, "observation: {observation}");
    assert_eq!(
        observation["members"],
        json!([
            {"member": &a, "generation": 1},
            {"member": &b, "generation": 1},
            {"member": &c, "generation": 1},
            {"member": &d, "generation": 1},
            {"member": &e, "generation": 1},
            {"member": &g, "generation": 1}
        ])
    );
    assert_eq!(
        observation["timeouts"],
        json!([{"member": &d, "generation": 1, "until": until2, "revision": 1}])
    );
    assert_eq!(port.send(observe_timeouts("b-restart"))["ok"], true);
    assert_eq!(port.send(observe_timeouts("c-restart"))["ok"], true);
    port.reject(observe_timeouts("e-restart"), "denied");

    // Expiry hides the entry and lets the same generation act again. Pending
    // consent is invalidated by the timeout, so a transfer remains denied
    // after expiry until the target consents again.
    assert_eq!(
        port.send(json!({
            "op":"consent_ownership","session":hash("e-restart"),"revision":0
        })),
        json!({"ok":true,"member":&e,"generation":1,"revision":0})
    );
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&e)})
            .run()
            .checked(),
        1
    );
    let short = port.send(apply_timeout("c-restart", &e, 1, 1, "req-short-e"));
    assert_eq!(short["ok"], true);
    assert_eq!(short["retry"], false);
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&e)})
            .run()
            .checked(),
        0,
        "timeout must remove the target's pending ownership consent"
    );
    let transfer_to_e = json!({
        "op":"transfer_ownership","session":hash("a-restart"),
        "target":&e,"target_generation":1,"revision":0
    });
    port.reject(transfer_to_e.clone(), "denied");
    port.reject(
        json!({"op":"auth","session":hash("e-restart")}),
        "unauthorized",
    );
    port.reject(post("e-restart", "blocked during timeout"), "unauthorized");
    let during = port.send(observe_timeouts("a-restart"));
    assert!(during["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["member"].as_str() == Some(e.as_str())));
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&e, "e-after-expiry", None))["active"], true);
    let mut e_post = post("e-after-expiry", "allowed after expiry");
    e_post["nonce"] = json!("e-after-expiry");
    assert_eq!(port.send(e_post)["replay"], false);
    let after_expiry = port.send(observe_timeouts("a-restart"));
    assert!(after_expiry["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry["member"].as_str() != Some(e.as_str())));
    port.reject(transfer_to_e, "denied");
    assert_eq!(
        consents
            .count_documents(doc! {"_id": member_key(&e)})
            .run()
            .checked(),
        0,
        "expired timeout must not restore the invalidated consent"
    );

    // Replaying an older long timeout receipt after a later shorter override
    // has expired must not retire the current generation's valid local grant.
    let long_e = port.send(apply_timeout("c-restart", &e, 1, 60, "req-long-e"));
    assert_eq!(long_e["ok"], true);
    assert_eq!(long_e["retry"], false);
    assert_eq!(long_e["revision"], 1);
    let long_until = long_e["until"].as_i64().unwrap();
    let short_again = port.send(apply_timeout("c-restart", &e, 1, 1, "req-short-2-e"));
    assert_eq!(short_again["ok"], true);
    assert_eq!(short_again["retry"], false);
    assert_eq!(short_again["revision"], 2);
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&e, "e-replay-valid", None))["active"], true);
    let replayed_long = port.send(apply_timeout("c-restart", &e, 1, 60, "req-long-e"));
    assert_eq!(replayed_long["retry"], true);
    assert_eq!(replayed_long["revision"], 1);
    assert_eq!(replayed_long["until"], long_until);
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("e-replay-valid")}))["active"],
        true
    );
    let mut e_replay_post = post("e-replay-valid", "valid after stale receipt replay");
    e_replay_post["nonce"] = json!("e-replay-valid");
    assert_eq!(port.send(e_replay_post)["replay"], false);

    // Advancing generation by leave/rejoin ignores an older future-dated row.
    let g_short = port.send(apply_timeout("a-restart", &g, 1, 1, "req-short-g"));
    assert_eq!(g_short["revision"], 0);
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(port.send(proof(&g, "g-after-expiry", None))["active"], true);
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("g-after-expiry")}))["ok"],
        true
    );
    let g_row = db
        .collection::<Document>("members")
        .find_one(doc! {"_id": member_key(&g)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(g_row.get_bool("active"), Ok(false));
    assert_eq!(g_row.get_i64("generation"), Ok(2));
    port.reject(
        apply_timeout("a-restart", &g, 2, 60, "deny-inactive"),
        "conflict",
    );
    timeouts_col
        .update_one(
            doc! {"_id": member_key(&g)},
            doc! {"$set": {"until": DateTime::now().timestamp_millis() + 60_000_i64}},
        )
        .run()
        .checked();
    let rejoined = port.send(proof(&g, "g-rejoined", Some(2)));
    assert_eq!(rejoined["revision"], 3);
    assert_eq!(rejoined["active"], true);
    let mut g_post = post("g-rejoined", "stale generation timeout ignored");
    g_post["nonce"] = json!("g-rejoined");
    assert_eq!(port.send(g_post)["replay"], false);
    let stale = port.send(observe_timeouts("a-restart"));
    assert!(stale["members"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["member"].as_str() == Some(g.as_str()) && entry["generation"] == 3));
    assert!(stale["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry["member"].as_str() != Some(g.as_str())));

    // An exact retry for a stale generation is idempotent but must not retire
    // a newer-generation session, even when a backward clock move leaves the
    // older row looking active.
    let stale_until = DateTime::now().timestamp_millis() + 60_000_i64;
    audit
        .update_one(
            doc! {
                "_id": {
                    "origin": ORIGIN,
                    "community": COMMUNITY,
                    "event": "timeout_applied",
                    "request": "req-short-g"
                }
            },
            doc! {"$set": {"until": stale_until}},
        )
        .run()
        .checked();
    let stale_retry = port.send(apply_timeout("a-restart", &g, 1, 1, "req-short-g"));
    assert_eq!(stale_retry["ok"], true, "stale retry: {stale_retry}");
    assert_eq!(stale_retry["retry"], true);
    assert_eq!(stale_retry["until"], stale_until);
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("g-rejoined")}))["active"],
        true
    );
    let mut g_after_retry = post("g-rejoined", "newer generation survives stale retry");
    g_after_retry["nonce"] = json!("g-after-stale-retry");
    assert_eq!(port.send(g_after_retry)["replay"], false);

    // A malformed retained row fails closed even when it is for a stale
    // generation, for direct auth, posts, resume and observation.
    timeouts_col
        .update_one(doc! {"_id": member_key(&g)}, doc! {"$set": {"extra": true}})
        .run()
        .checked();
    port.reject(
        json!({"op":"auth","session":hash("g-rejoined")}),
        "unavailable",
    );
    let mut g_bad_post = post("g-rejoined", "malformed state");
    g_bad_post["nonce"] = json!("g-malformed");
    port.reject(g_bad_post, "unavailable");
    port.reject(observe_timeouts("a-restart"), "unavailable");
    port.reject(proof(&g, "g-malformed-resume", None), "unavailable");
    timeouts_col
        .update_one(doc! {"_id": member_key(&g)}, doc! {"$unset": {"extra": ""}})
        .run()
        .checked();
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("g-rejoined")}))["active"],
        true
    );

    // Crash and restart the real mongod while workers are down. The timeout,
    // receipt and exact retry remain durable.
    drop(port);
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    let timeouts_col = db.collection::<Document>("member_timeouts");
    let audit = db.collection::<Document>("audit");
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&a, "a-crash", None))["active"], true);
    assert_eq!(port.send(proof(&b, "b-crash", None))["active"], true);
    port.reject(proof(&d, "d-crash", None), "denied");
    let crashed = port.send(observe_timeouts("a-crash"));
    assert_eq!(
        crashed["timeouts"],
        json!([{"member": &d, "generation": 1, "until": until2, "revision": 1}])
    );
    let retry_crash = port.send(apply_timeout("b-crash", &d, 1, 60, "req-1"));
    assert_eq!(retry_crash["until"], until);
    assert_eq!(retry_crash["revision"], 0);
    assert_eq!(retry_crash["retry"], true);
    let receipts_before_race = audit
        .count_documents(doc! {"_id.event": "timeout_applied"})
        .run()
        .checked();
    assert_eq!(receipts_before_race, 6);

    // Two workers racing the same request commit one row and one receipt;
    // the losing attempt reads the receipt and returns the exact retry.
    assert_eq!(port.send(proof(&h, "h-join", Some(0)))["revision"], 1);
    assert_eq!(port.send(proof(&c, "c-left", None))["active"], true);
    let mut right = Port::start(&fixture);
    assert_eq!(right.send(proof(&c, "c-right", None))["active"], true);
    let left_request = apply_timeout("c-left", &h, 1, 60, "req-concurrent");
    let right_request = apply_timeout("c-right", &h, 1, 60, "req-concurrent");
    let (left_reply, right_reply) = std::thread::scope(|scope| {
        let left_task = scope.spawn(|| port.send(left_request));
        let right_reply = right.send(right_request);
        (left_task.join().unwrap(), right_reply)
    });
    assert_eq!(left_reply["ok"], true, "left: {left_reply}");
    assert_eq!(right_reply["ok"], true, "right: {right_reply}");
    let retries = [
        left_reply["retry"].as_bool().unwrap(),
        right_reply["retry"].as_bool().unwrap(),
    ];
    assert!(
        matches!(retries, [false, true] | [true, false]),
        "concurrent retries: {retries:?}"
    );
    assert_eq!(left_reply["until"], right_reply["until"]);
    assert_eq!(left_reply["revision"], right_reply["revision"]);
    assert_eq!(
        timeouts_col
            .count_documents(doc! {"_id.member": &h})
            .run()
            .checked(),
        1
    );
    assert_eq!(
        audit
            .count_documents(doc! {"_id.event": "timeout_applied", "_id.request": "req-concurrent"})
            .run()
            .checked(),
        1
    );
    assert_eq!(
        audit
            .count_documents(doc! {"_id.event": "timeout_applied"})
            .run()
            .checked(),
        7
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("c-left")}))["active"],
        true
    );
    assert_eq!(
        right.send(json!({"op":"auth","session":hash("c-right")}))["active"],
        true
    );
    port.reject(
        json!({"op":"auth","session":hash("h-join")}),
        "unauthorized",
    );
    let right_observation = right.send(observe_timeouts("c-right"));
    assert!(right_observation["timeouts"]
        .as_array()
        .unwrap()
        .iter()
        .any(|entry| entry["member"].as_str() == Some(h.as_str())));

    // Revoking the moderator role takes effect in the next transaction for
    // both timeout application and observation, even with an existing grant.
    let revoked_assignments = json!([{"member":&c,"generation":1,"roleIds":["admin"]}]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a-crash"),"revision":2,
            "roles":&roles,"assignments":revoked_assignments,
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 3})
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("b-crash")}))["active"],
        true
    );
    let e_before = timeouts_col
        .find_one(doc! {"_id": member_key(&e)})
        .run()
        .checked()
        .unwrap();
    port.reject(
        apply_timeout("b-crash", &e, 1, 60, "denied-after-revoke"),
        "denied",
    );
    port.reject(observe_timeouts("b-crash"), "denied");
    let e_after = timeouts_col
        .find_one(doc! {"_id": member_key(&e)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(e_before, e_after);
    assert_eq!(
        audit
            .count_documents(doc! {
                "_id.event": "timeout_applied", "_id.request": "denied-after-revoke"
            })
            .run()
            .checked(),
        0
    );
}
