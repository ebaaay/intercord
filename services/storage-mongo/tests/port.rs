#![cfg(target_os = "linux")]
#[path = "port/desktop.rs"]
mod desktop;
#[path = "port/fixture.rs"]
mod fixture;
#[path = "port/forum_limits.rs"]
mod forum_limits;
#[path = "port/hierarchy.rs"]
mod hierarchy;
#[path = "port/schema.rs"]
mod schema;
#[path = "port/two_communities.rs"]
mod two_communities;

use fixture::{key, Checked, Fixture, COMMUNITY, ORIGIN};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, DateTime, Document},
    sync::Database,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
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
        Self::start_configured(command(host), 8_388_608, 4)
    }

    fn start_configured(mut cmd: Command, max_file_bytes: usize, max_files: usize) -> Self {
        let mut worker = Self(
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        assert!(
            worker.send(json!({"op":"ping"}))
                == json!({
                    "ok":true,"origin":ORIGIN,"communityId":COMMUNITY,"direct":true,
                    "historyPagination":1, "messageAttachments":1,
                    "attachmentLimits":{"version":1,"maxFileBytes":max_file_bytes,"maxFilesPerMessage":max_files}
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

fn test_nonce() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    format!(
        "test-nonce-{}",
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

fn legacy_forum_cursor(cursor: &str) -> String {
    let bytes = hex::decode(cursor.strip_prefix("vfc1.").expect("vfc1 cursor")).unwrap();
    assert!(bytes.len() >= 2);
    let mut legacy = vec![bytes[0]];
    legacy.extend_from_slice(&bytes[2..]);
    format!("vfc1.{}", hex::encode(legacy))
}

fn legacy_post_hash(channel: &str, title: &str, tags: &[&str], content: &str) -> String {
    let mut tags: Vec<&str> = tags.to_vec();
    tags.sort();
    let request = json!({
        "channel": channel,
        "content": content,
        "tags": tags,
        "title": title
    });
    hex::encode(Sha256::digest(serde_json::to_vec(&request).unwrap()))
}

fn downgrade_forum_receipt(db: &Database, nonce: &str, legacy_hash: Option<String>) {
    let nonces = db.collection::<Document>("forum_nonces");
    let row = nonces
        .find_one(doc! {"_id.nonce": nonce})
        .run()
        .checked()
        .unwrap();
    let mut response: Value = serde_json::from_str(row.get_str("response").unwrap()).unwrap();
    response
        .get_mut("thread")
        .and_then(Value::as_object_mut)
        .expect("forum receipt thread")
        .remove("visibility");
    let mut set = doc! {"response": serde_json::to_string(&response).unwrap()};
    if let Some(hash) = legacy_hash {
        set.insert("hash", hash);
    }
    nonces
        .update_one(
            doc! {"_id": row.get_document("_id").unwrap().clone()},
            doc! {"$set": set},
        )
        .run()
        .checked();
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

fn legacy_proof(member: &str, seed: &str, revision: Option<i64>) -> Value {
    let mut body = json!({"op":"resume","member":member,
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

fn kick(seed: &str, target: &str, target_generation: i64, request_id: &str) -> Value {
    json!({
        "op": "kick",
        "session": hash(seed),
        "target": target,
        "target_generation": target_generation,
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

fn forum_post(
    seed: &str,
    channel: &str,
    nonce: &str,
    title: &str,
    tags: &[&str],
    content: &str,
) -> Value {
    json!({"op":"forum_post","session":hash(seed),"channel":channel,"title":title,
        "tags":tags,"content":content,"nonce":nonce})
}

fn forum_post_visibility(
    seed: &str,
    channel: &str,
    nonce: &str,
    title: &str,
    tags: &[&str],
    content: &str,
    visibility: &str,
) -> Value {
    let mut body = forum_post(seed, channel, nonce, title, tags, content);
    body["visibility"] = json!(visibility);
    body
}

fn forum_list(seed: &str, channel: &str) -> Value {
    json!({"op":"forum_list","session":hash(seed),"channel":channel})
}

fn forum_list_page(
    seed: &str,
    channel: &str,
    tag: Option<&str>,
    sort: Option<&str>,
    limit: Option<u32>,
    cursor: Option<&str>,
) -> Value {
    let mut body = json!({"op":"forum_list","session":hash(seed),"channel":channel});
    if let Some(tag) = tag {
        body["tag"] = json!(tag);
    }
    if let Some(sort) = sort {
        body["sort"] = json!(sort);
    }
    if let Some(limit) = limit {
        body["limit"] = json!(limit);
    }
    if let Some(cursor) = cursor {
        body["cursor"] = json!(cursor);
    }
    body
}

fn forum_list_visibility(
    seed: &str,
    channel: &str,
    visibility: &str,
    tag: Option<&str>,
    sort: Option<&str>,
    limit: Option<u32>,
    cursor: Option<&str>,
) -> Value {
    let mut body = forum_list_page(seed, channel, tag, sort, limit, cursor);
    body["visibility"] = json!(visibility);
    body
}

fn forum_list_archived(
    seed: &str,
    channel: &str,
    archived: bool,
    limit: Option<u32>,
    cursor: Option<&str>,
) -> Value {
    let mut body = forum_list_page(seed, channel, None, None, limit, cursor);
    body["archived"] = json!(archived);
    body
}

fn forum_thread(seed: &str, thread: &str) -> Value {
    json!({"op":"forum_thread","session":hash(seed),"thread":thread})
}

fn forum_reply(seed: &str, thread: &str, nonce: &str, content: &str) -> Value {
    json!({"op":"forum_reply","session":hash(seed),"thread":thread,"nonce":nonce,
        "content":content})
}

fn forum_update(
    seed: &str,
    thread: &str,
    nonce: &str,
    pinned: Option<bool>,
    locked: Option<bool>,
    archived: Option<bool>,
) -> Value {
    let mut body = json!({"op":"forum_update","session":hash(seed),"thread":thread,"nonce":nonce});
    if let Some(value) = pinned {
        body["pinned"] = json!(value);
    }
    if let Some(value) = locked {
        body["locked"] = json!(value);
    }
    if let Some(value) = archived {
        body["archived"] = json!(value);
    }
    body
}

fn attachment_upload(
    seed: &str,
    channel: &str,
    nonce: &str,
    filename: &str,
    content_type: &str,
    data: &str,
) -> Value {
    json!({
        "op":"attachment_upload","session":hash(seed),"channel":channel,"nonce":nonce,
        "filename":filename,"contentType":content_type,"data":data
    })
}

fn attachment_get(seed: &str, attachment: &str) -> Value {
    json!({"op":"attachment_get","session":hash(seed),"attachment":attachment})
}

fn replace_channels(seed: &str, revision: i64, channels: Value) -> Value {
    json!({"op":"replace_channels","session":hash(seed),"revision":revision,
        "channels":channels})
}

fn forum_tags(entries: &[(&str, &str, bool, bool)]) -> Value {
    Value::Array(
        entries
            .iter()
            .map(|(id, name, required, restricted)| {
                json!({"id":id,"name":name,"required":required,"restricted":restricted})
            })
            .collect(),
    )
}

fn forum_channels(guidelines: &str, tags: Value) -> Value {
    json!([
        {"id":"general","name":"general","type":"text","parentId":null,
         "position":0,"topic":"Community chat","slowmode":0,"overwrites":[]},
        {"id":"help","name":"Help","type":"forum","parentId":null,
         "position":1,"topic":"Questions","slowmode":0,"overwrites":[],
         "forum":{"guidelines":guidelines,"tags":tags}}
    ])
}

fn thread_ids(list: &Value) -> Vec<String> {
    list["threads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|thread| thread["thread"]["id"].as_str().unwrap().to_owned())
        .collect()
}

fn counter_next(db: &Database) -> i64 {
    db.collection::<Document>("chat_counters")
        .find_one(doc! {"_id": key()})
        .run()
        .checked()
        .unwrap()
        .get_i64("next")
        .unwrap()
}

fn assert_counts(db: &Database, expected: &[(&str, u64)]) {
    for (name, count) in expected {
        assert_eq!(
            db.collection::<Document>(name)
                .count_documents(doc! {})
                .run()
                .checked(),
            *count,
            "collection {name}"
        );
    }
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
    let f = format!("m_{}", "f".repeat(43));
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

    // Malformed or explicitly null canonical IDs are rejected by the wire
    // before any dispatch. Only an absent field selects the legacy command.
    let mut malformed = proof(&a, "malformed", None);
    malformed["discord_id"] = json!("01");
    port.reject(malformed, "invalid");
    let mut explicit_null = proof(&a, "null", None);
    explicit_null["discord_id"] = Value::Null;
    port.reject(explicit_null, "invalid");
    assert_eq!(members.count_documents(doc! {}).run().checked(), 0);

    // Legacy commands retain their original semantics: resume never inserts
    // a row, admission never invents a canonical ID and grants never require
    // a persisted canonical mapping.
    assert_eq!(
        port.send(legacy_proof(&f, "f-legacy-resume", None)),
        json!({"ok":true,"active":false,"member":f,"revision":0})
    );
    assert_eq!(members.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(
        port.send(legacy_proof(&f, "f-legacy-join", Some(0)))["revision"],
        1
    );
    let legacy_row = members
        .find_one(doc! {"_id": member_key(&f)})
        .run()
        .checked()
        .unwrap();
    assert!(legacy_row.get("discord_id").is_none());
    assert_eq!(legacy_row.get_bool("active"), Ok(true));
    assert_eq!(legacy_row.get_i64("generation"), Ok(1));
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("f-legacy-join")}))["ok"],
        true
    );
    let mut legacy_post = post("f-legacy-join", "legacy post");
    legacy_post["nonce"] = json!("legacy-nonce");
    assert_eq!(port.send(legacy_post)["ok"], true);

    // A later canonical resume atomically binds the legacy row while keeping
    // its active generation.
    let bound_resume = port.send(proof(&f, "f-bound-resume", None));
    assert_eq!(bound_resume["ok"], true);
    assert_eq!(bound_resume["active"], true);
    assert_eq!(bound_resume["member"], f);
    assert_eq!(bound_resume["revision"], 1);
    assert!(bound_resume["expires"].is_i64());
    let upgraded_legacy = members
        .find_one(doc! {"_id": member_key(&f)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(
        upgraded_legacy.get_str("discord_id"),
        Ok(canonical(&f).as_str())
    );
    assert_eq!(upgraded_legacy.get_i64("generation"), Ok(1));

    // Confirmed absence resumes without inserting a row.
    assert_eq!(
        port.send(proof(&a, "a-first", None)),
        json!({"ok":true,"active":false,"member":a,"revision":0})
    );
    assert_eq!(
        members
            .count_documents(doc! {"_id": member_key(&a)})
            .run()
            .checked(),
        0
    );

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
    assert_eq!(
        audit
            .count_documents(doc! {"_id.member": member_key(&a)})
            .run()
            .checked(),
        1
    );

    // Exact retry verifies the same binding and writes no second audit row.
    assert_eq!(port.send(proof(&a, "a-retry", Some(0)))["revision"], 1);
    assert_eq!(
        audit
            .count_documents(doc! {"_id.member": member_key(&a)})
            .run()
            .checked(),
        1
    );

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

    // A legacy command targeting an already-bound row keeps the mapping: a
    // legacy resume still returns the active revision and an exact legacy
    // join retry is idempotent without clearing discord_id.
    let legacy_resume = port.send(legacy_proof(&a, "a-legacy-resume", None));
    assert_eq!(legacy_resume["ok"], true);
    assert_eq!(legacy_resume["active"], true);
    assert_eq!(legacy_resume["member"], a);
    assert_eq!(legacy_resume["revision"], 3);
    assert!(legacy_resume["expires"].is_i64());
    assert_eq!(
        port.send(legacy_proof(&a, "a-legacy-retry", Some(2)))["revision"],
        3
    );
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&a)})
            .run()
            .checked()
            .unwrap()
            .get_str("discord_id"),
        Ok(a_id.as_str())
    );

    // A legacy rejoin of an already-bound inactive row also preserves the
    // mapping through the commit path rather than clearing or inventing one.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("a-restore")}))["ok"],
        true
    );
    let bound_departed = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(bound_departed.get_bool("active"), Ok(false));
    assert_eq!(bound_departed.get_i64("generation"), Ok(4));
    assert_eq!(bound_departed.get_str("discord_id"), Ok(a_id.as_str()));
    assert_eq!(
        port.send(legacy_proof(&a, "a-legacy-rejoin", Some(4)))["revision"],
        5
    );
    let legacy_rejoined = members
        .find_one(doc! {"_id": member_key(&a)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(legacy_rejoined.get_bool("active"), Ok(true));
    assert_eq!(legacy_rejoined.get_str("discord_id"), Ok(a_id.as_str()));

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

    // An unexpired row binds the next generation too, and an expired one does
    // not. Leaving needs an expired timeout, so date the row forward by hand.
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
    let set_g_until = |until: i64| {
        timeouts_col
            .update_one(
                doc! {"_id": member_key(&g)},
                doc! {"$set": {"until": until}},
            )
            .run()
            .checked();
    };
    let g_until = DateTime::now().timestamp_millis() + 60_000_i64;
    set_g_until(g_until);
    let rejoined = port.send(proof(&g, "g-rejoined", Some(2)));
    assert_eq!(rejoined["revision"], 3);
    assert_eq!(rejoined["active"], true);
    let mut g_post = post("g-rejoined", "allowed once the older timeout expired");
    g_post["nonce"] = json!("g-rejoined");
    port.reject(g_post.clone(), "unauthorized");
    port.reject(proof(&g, "g-resume-refused", None), "denied");
    assert!(port.send(observe_timeouts("a-restart"))["timeouts"]
        .as_array()
        .unwrap()
        .contains(&json!({"member": &g, "generation": 3, "until": g_until, "revision": 0})));
    set_g_until(g_short["until"].as_i64().unwrap());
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
    // a newer-generation session, even when its receipt looks active.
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
    // The worker retires sessions only while the row is active, so replay it
    // then. Expire the row again before checking the newer session.
    set_g_until(stale_until);
    let stale_retry = port.send(apply_timeout("a-restart", &g, 1, 1, "req-short-g"));
    assert_eq!(stale_retry["ok"], true, "stale retry: {stale_retry}");
    assert_eq!(stale_retry["retry"], true);
    assert_eq!(stale_retry["until"], stale_until);
    set_g_until(g_short["until"].as_i64().unwrap());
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

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_member_kicks() {
    let fixture = Fixture::create();
    let member = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let [a, b, c, d, e, f, g, h] = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(member);
    let mut port = Port::start(&fixture);
    let mut second = Port::start(&fixture);
    for (id, seed) in [
        (&a, "a"),
        (&b, "b"),
        (&c, "c"),
        (&d, "d"),
        (&e, "e"),
        (&f, "f"),
        (&g, "g"),
        (&h, "h"),
    ] {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(second.send(proof(&d, "d-second", None))["active"], true);

    let db = fixture.database();
    let members = db.collection::<Document>("members");
    let audit = db.collection::<Document>("audit");
    let consents = db.collection::<Document>("ownership_consents");
    let timeouts_col = db.collection::<Document>("member_timeouts");
    // Receipts and departure rows are counted together: one of each per kick.
    let audited = || {
        let count = |filter| audit.count_documents(filter).run().checked();
        (
            count(doc! {"_id.event": "member_kicked"}),
            count(doc! {"event": "kicked"}),
            count(doc! {"event": "left"}),
        )
    };
    let kicked = |target: &str, revision: i64, retry: bool| {
        json!({"ok": true, "member": target, "generation": revision - 1,
               "revision": revision, "retry": retry})
    };

    // Malformed or ambiguous wire input is rejected before any mutation.
    let mut malformed = vec![
        kick("a", "guest", 1, "bad"),
        kick("a", &d, 0, "bad"),
        kick("a", &d, -1, "bad"),
        kick("a", &d, 9_007_199_254_740_992, "bad"),
        kick("a", &d, 1, ""),
        kick("a", &d, 1, &"x".repeat(129)),
        kick("a", &d, 1, "bad/id"),
    ];
    let mut extra = kick("a", &d, 1, "bad");
    extra["duration_seconds"] = json!(60);
    malformed.push(extra);
    for request in malformed {
        port.reject(request, "invalid");
    }
    let duplicate =
        kick("a", &d, 1, "dup-1")
            .to_string()
            .replacen('{', r#"{"request_id":"dup-2","#, 1);
    assert_eq!(
        port.send_bytes(duplicate.as_bytes()),
        json!({"ok": false, "error": "invalid"})
    );

    // KICK_MEMBERS from @everyone leaves the actor at position zero.
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68610"}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 1})
    );
    port.reject(kick("b", &d, 1, "deny-everyone"), "denied");

    let roles = json!([
        {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
        {"id":"helper","name":"Helper","position":1,"color":null,"hoist":false,"permissions":"0"},
        {"id":"mod","name":"Timeout moderator","position":2,"color":null,"hoist":false,"permissions":"1099511627776"},
        {"id":"kicker","name":"Kicker","position":3,"color":null,"hoist":false,"permissions":"2"},
        {"id":"admin","name":"Administrator","position":4,"color":null,"hoist":false,"permissions":"8"},
        {"id":"top","name":"Top","position":5,"color":null,"hoist":false,"permissions":"0"}
    ]);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a"),"revision":1,"roles":&roles,
            "assignments":[
                {"member":&b,"generation":1,"roleIds":["kicker"]},
                {"member":&c,"generation":1,"roleIds":["admin"]},
                {"member":&d,"generation":1,"roleIds":["helper"]},
                {"member":&e,"generation":1,"roleIds":["mod"]},
                {"member":&f,"generation":1,"roleIds":["kicker"]},
                {"member":&g,"generation":1,"roleIds":["top"]}
            ],
            "channels":[{"id":"general","overwrites":[
                {"type":"role","id":"helper","generation":null,"allow":"2048","deny":"0"},
                {"type":"member","id":&d,"generation":1,"allow":"2048","deny":"0"}
            ]}]
        })),
        json!({"ok": true, "revision": 2})
    );
    for (actor, target, reason) in [
        ("h", &d, "ordinary"),
        ("e", &d, "moderate-members"),
        ("b", &f, "equal-position"),
        ("b", &c, "higher-position"),
        ("c", &g, "administrator-hierarchy"),
        ("b", &b, "self"),
        ("a", &a, "self-owner"),
        ("c", &a, "owner"),
        ("a", &member('z'), "absent"),
    ] {
        port.reject(kick(actor, target, 1, reason), "denied");
    }
    port.reject(kick("a", &d, 2, "stale-generation"), "conflict");
    assert_eq!(audited(), (0, 0, 0));

    // A kick strips roles, overwrites and consent with the membership.
    assert_eq!(
        port.send(json!({"op":"consent_ownership","session":hash("d"),"revision":0}))["ok"],
        true
    );
    assert_eq!(port.send(kick("b", &d, 1, "req-1")), kicked(&d, 2, false));
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(&d)})
            .run()
            .checked()
            .unwrap(),
        doc! {"_id": member_key(&d), "active": false, "generation": 2_i64,
        "discord_id": canonical(&d)}
    );
    assert_eq!(
        audit
            .find_one(doc! {"_id": {"member": member_key(&d), "generation": 2_i64}})
            .run()
            .checked()
            .unwrap()
            .get_str("event"),
        Ok("kicked")
    );
    let receipt_id = doc! {"origin": ORIGIN, "community": COMMUNITY,
    "event": "member_kicked", "request": "req-1"};
    assert_eq!(
        audit
            .find_one(doc! {"_id": &receipt_id})
            .run()
            .checked()
            .unwrap(),
        doc! {"_id": &receipt_id, "event": "member_kicked", "actor": &b,
        "actorGeneration": 1_i64, "target": &d, "targetGeneration": 1_i64,
        "revision": 2_i64}
    );
    assert_eq!(audited(), (1, 1, 0));
    assert_eq!(consents.count_documents(doc! {}).run().checked(), 0);
    let config = port.send(json!({"op":"roles","session":hash("a")}));
    assert_eq!(config["revision"], 3);
    let assignments = config["assignments"].as_array().unwrap();
    assert_eq!(assignments.len(), 5);
    assert!(assignments.iter().all(|entry| entry["member"] != d));
    let overwrites = config["channels"][0]["overwrites"].as_array().unwrap();
    assert_eq!(overwrites.len(), 1);
    assert_eq!(overwrites[0]["id"], "helper");

    // Local sessions are retired and another worker rejects its stale grant.
    port.reject(json!({"op":"auth","session":hash("d")}), "unauthorized");
    second.reject(post("d-second", "blocked elsewhere"), "unauthorized");
    second.reject(
        json!({"op":"auth","session":hash("d-second")}),
        "unauthorized",
    );
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("b")}))["active"],
        true
    );

    // Exact retries write nothing. Changed intent and spent generations conflict.
    assert_eq!(port.send(kick("b", &d, 1, "req-1")), kicked(&d, 2, true));
    for changed in [
        kick("b", &e, 1, "req-1"),
        kick("b", &d, 2, "req-1"),
        kick("c", &d, 1, "req-1"),
        kick("b", &d, 1, "inactive"),
        kick("b", &d, 2, "inactive"),
    ] {
        port.reject(changed, "conflict");
    }

    // A kick is not a ban, and an old retry leaves the new generation alone.
    let rejoined = port.send(proof(&d, "d-rejoined", Some(2)));
    assert_eq!(rejoined["active"], true);
    assert_eq!(rejoined["revision"], 3);
    assert_eq!(port.send(kick("b", &d, 1, "req-1")), kicked(&d, 2, true));
    port.reject(kick("b", &d, 1, "old-generation"), "conflict");
    assert_eq!(
        port.send(json!({"op":"auth","session":hash("d-rejoined")}))["revision"],
        3
    );
    assert_eq!(audited(), (1, 1, 0));

    // A timed-out member can be kicked and may rejoin, but the timeout stays
    // and is listed for the new generation.
    let applied = port.send(apply_timeout("c", &h, 1, 60, "timeout-h"));
    assert_eq!(applied["ok"], true);
    assert_eq!(port.send(kick("b", &h, 1, "req-h")), kicked(&h, 2, false));
    let timeout = timeouts_col
        .find_one(doc! {"_id": member_key(&h)})
        .run()
        .checked()
        .unwrap();
    assert_eq!(timeout.get_i64("generation"), Ok(1));
    let observed = port.send(observe_timeouts("c"));
    assert_eq!(observed["timeouts"], json!([]));
    assert!(observed["members"]
        .as_array()
        .unwrap()
        .iter()
        .all(|entry| entry["member"] != h));
    assert_eq!(port.send(proof(&h, "h-rejoined", Some(2)))["revision"], 3);
    port.reject(post("h-rejoined", "still timed out"), "unauthorized");
    let observed = port.send(observe_timeouts("c"));
    assert_eq!(
        observed["timeouts"],
        json!([{"member": &h, "generation": 3, "until": applied["until"], "revision": 0}])
    );
    assert!(observed["members"]
        .as_array()
        .unwrap()
        .contains(&json!({"member": &h, "generation": 3})));

    // Receipts survive worker restarts, and racing workers commit once.
    drop(port);
    drop(second);
    let mut port = Port::start(&fixture);
    let mut right = Port::start(&fixture);
    for (id, seed) in [(&a, "a2"), (&b, "b2"), (&c, "c2"), (&f, "f2")] {
        assert_eq!(port.send(proof(id, seed, None))["active"], true);
    }
    assert_eq!(right.send(proof(&c, "c-right", None))["active"], true);
    assert_eq!(port.send(kick("b2", &d, 1, "req-1")), kicked(&d, 2, true));
    let left_request = kick("c2", &e, 1, "req-race");
    let right_request = kick("c-right", &e, 1, "req-race");
    let (left_reply, right_reply) = std::thread::scope(|scope| {
        let left_task = scope.spawn(|| port.send(left_request));
        let right_reply = right.send(right_request);
        (left_task.join().unwrap(), right_reply)
    });
    let retry = left_reply["retry"].as_bool().unwrap();
    assert_eq!(left_reply, kicked(&e, 2, retry));
    assert_eq!(right_reply, kicked(&e, 2, !retry));
    assert_eq!(audited(), (3, 3, 0));

    // Losing the role denies even an exact retry. The owner needs no role.
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("a2"),"revision":4,"roles":&roles,
            "assignments":[{"member":&g,"generation":1,"roleIds":["top"]}],
            "channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 5})
    );
    port.reject(kick("b2", &d, 1, "req-1"), "denied");
    assert_eq!(port.send(kick("a2", &g, 1, "req-g")), kicked(&g, 2, false));
    assert_eq!(audited(), (4, 4, 0));

    // Voluntary departures keep their own audit event.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("f2")})),
        json!({"ok": true})
    );
    assert_eq!(audited(), (4, 4, 1));
}

/// Every way a timed-out member could act or read, on a session that belongs to
/// their current generation. The gateway admits voice through `auth` and
/// `channels`, so refusing both refuses the seat.
fn assert_timed_out(port: &mut Port, seed: &str, thread: &str, attachment: &str) {
    let mut message = post(seed, "blocked");
    message["nonce"] = json!(test_nonce());
    for request in [
        message,
        forum_post(seed, "help", &test_nonce(), "Blocked", &[], "blocked"),
        forum_reply(seed, thread, &test_nonce(), "blocked"),
        attachment_upload(
            seed,
            "general",
            &test_nonce(),
            "blocked.txt",
            "text/plain",
            "aGVsbG8=",
        ),
        attachment_get(seed, attachment),
        json!({"op":"auth","session":hash(seed)}),
        json!({"op":"channels","session":hash(seed)}),
        json!({"op":"ownership","session":hash(seed)}),
        json!({"op":"consent_ownership","session":hash(seed),"revision":0}),
        json!({"op":"leave","session":hash(seed)}),
        history(seed),
        observe_timeouts(seed),
    ] {
        let reply = port.send(request.clone());
        assert_eq!(
            reply,
            json!({"ok": false, "error": "unauthorized"}),
            "{} for {seed}",
            request["op"]
        );
    }
}

fn assert_can_participate(port: &mut Port, seed: &str, thread: &str) -> String {
    let mut message = post(seed, "allowed");
    message["nonce"] = json!(test_nonce());
    assert_eq!(port.send(message)["replay"], false);
    let reply = port.send(forum_reply(seed, thread, &test_nonce(), "allowed"));
    assert_eq!(reply["ok"], true, "reply: {reply}");
    let directory = port.send(json!({"op":"channels","session":hash(seed)}));
    let voice = directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "voice")
        .unwrap();
    assert_eq!(voice["canConnect"], true);
    // Digits are valid base64. Attachment IDs hash the content, so vary it.
    let nonce = test_nonce();
    let data = format!("{:0>8}", nonce.rsplit('-').next().unwrap());
    let upload = port.send(attachment_upload(
        seed,
        "general",
        &nonce,
        "hello.txt",
        "text/plain",
        &data,
    ));
    assert_eq!(upload["ok"], true, "upload: {upload}");
    upload["attachment"]["id"].as_str().unwrap().to_owned()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn timeouts_survive_kick_and_rejoin() {
    let fixture = Fixture::create();
    let member = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let [owner, moderator, kicker, target, brief] = ['a', 'b', 'c', 'd', 'e'].map(member);
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "owner"),
        (&moderator, "moderator"),
        (&kicker, "kicker"),
        (&target, "target"),
        (&brief, "brief"),
    ] {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    let db = fixture.database();
    let timeouts_col = db.collection::<Document>("member_timeouts");
    let stored = |member: &str| {
        timeouts_col
            .find_one(doc! {"_id": member_key(member)})
            .run()
            .checked()
            .unwrap()
    };

    let roles = json!([
        {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
         "permissions":(68_608_u64 | 1 << 20).to_string()},
        {"id":"moderator","name":"Moderator","position":1,"color":null,"hoist":false,
         "permissions":(1_u64 << 40).to_string()},
        {"id":"kicker","name":"Kicker","position":2,"color":null,"hoist":false,"permissions":"2"},
        {"id":"admin","name":"Administrator","position":3,"color":null,"hoist":false,"permissions":"8"}
    ]);
    let staff = [
        json!({"member":&moderator,"generation":1,"roleIds":["moderator"]}),
        json!({"member":&kicker,"generation":1,"roleIds":["kicker"]}),
    ];
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("owner"),"revision":0,"roles":&roles,
            "assignments":&staff,"channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok": true, "revision": 1})
    );
    let mut channels = forum_channels(
        "Read before posting.",
        forum_tags(&[("bug", "Bug", false, false)]),
    );
    channels.as_array_mut().unwrap().push(json!({
        "id":"voice","name":"Voice","type":"voice","parentId":null,
        "position":2,"topic":null,"slowmode":0,"overwrites":[]
    }));
    assert_eq!(
        port.send(replace_channels("owner", 1, channels)),
        json!({"ok": true, "revision": 2})
    );
    let opened = port.send(forum_post(
        "owner",
        "help",
        &test_nonce(),
        "Help",
        &[],
        "Ask here",
    ));
    let thread = opened["thread"]["id"].as_str().unwrap().to_owned();
    let attachment = assert_can_participate(&mut port, "target", &thread);
    let written = || {
        ["messages", "forum_threads", "forum_messages", "attachments"].map(|name| {
            db.collection::<Document>(name)
                .count_documents(doc! {})
                .run()
                .checked()
        })
    };
    let before = written();

    // Leaving is refused while timed out, so a kick is the only way out.
    let applied = port.send(apply_timeout("moderator", &target, 1, 600, "timeout"));
    assert_eq!(applied["ok"], true, "apply: {applied}");
    let until = applied["until"].as_i64().unwrap();
    assert_timed_out(&mut port, "target", &thread, &attachment);

    // Kicked by a member who may not touch timeouts, then a direct rejoin.
    let listed = |generation: i64, revision: i64, until: i64| {
        json!([{"member": &target, "generation": generation,
                "until": until, "revision": revision}])
    };
    assert_eq!(
        port.send(kick("kicker", &target, 1, "kick-1"))["revision"],
        2
    );
    assert_eq!(
        port.send(observe_timeouts("moderator"))["timeouts"],
        json!([])
    );
    port.reject(
        apply_timeout("moderator", &target, 2, 1, "while-out"),
        "conflict",
    );
    let rejoined = port.send(proof(&target, "direct", Some(2)));
    assert_eq!(rejoined["active"], true, "rejoin: {rejoined}");
    assert_eq!(rejoined["revision"], 3);
    assert_timed_out(&mut port, "direct", &thread, &attachment);
    port.reject(proof(&target, "direct-resume", None), "denied");
    port.reject(proof(&target, "direct-replay", Some(2)), "denied");
    // Only the timeout may deny this transfer, so give the member a consent.
    let consents = db.collection::<Document>("ownership_consents");
    consents
        .insert_one(doc! {"_id": member_key(&target), "generation": 3_i64, "revision": 0_i64})
        .run()
        .checked();
    port.reject(
        json!({"op":"transfer_ownership","session":hash("owner"),
            "target":&target,"target_generation":3,"revision":0}),
        "denied",
    );
    let kept = consents
        .delete_one(doc! {"_id": member_key(&target)})
        .run()
        .checked();
    assert_eq!(
        kept.deleted_count, 1,
        "a denied transfer must keep the consent"
    );
    assert_eq!(
        port.send(observe_timeouts("moderator"))["timeouts"],
        listed(3, 0, until)
    );
    port.reject(
        apply_timeout("kicker", &target, 3, 1, "kicker-lift"),
        "denied",
    );

    // A second kick and an invite do not shake it off either.
    assert_eq!(
        port.send(kick("kicker", &target, 3, "kick-2"))["revision"],
        4
    );
    let policies = db.collection::<Document>("policies");
    let allow_direct = |direct: bool| {
        policies
            .update_one(doc! {"_id": key()}, doc! {"$set": {"direct": direct}})
            .run()
            .checked();
    };
    allow_direct(false);
    let mut invite_id = key();
    invite_id.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes: hex::decode(hash("invite")).unwrap(),
        },
    );
    db.collection::<Document>("invites")
        .insert_one(
            doc! {"_id": invite_id, "remaining": 1_i32, "revoked": false,
            "expires": DateTime::now().timestamp_millis() + 3_600_000},
        )
        .run()
        .checked();
    let mut invited = proof(&target, "invited", Some(4));
    invited["invite"] = json!(hash("invite"));
    assert_eq!(port.send(invited)["revision"], 5);
    allow_direct(true);
    assert_timed_out(&mut port, "invited", &thread, &attachment);

    // An administrator is exempt while they hold the role, as in Discord. The
    // timeout applies again as soon as they lose it.
    let config = port.send(json!({"op":"roles","session":hash("owner")}));
    let mut assignments = staff.to_vec();
    assignments.push(json!({"member":&target,"generation":5,"roleIds":["admin"]}));
    let promoted = port.send(json!({
        "op":"replace_roles","session":hash("owner"),"revision":config["revision"],
        "roles":&roles,"assignments":assignments,
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(promoted["ok"], true, "promote: {promoted}");
    assert_eq!(port.send(history("invited"))["ok"], true);
    let demoted = port.send(json!({
        "op":"replace_roles","session":hash("owner"),"revision":promoted["revision"],
        "roles":&roles,"assignments":&staff,
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(demoted["ok"], true, "demote: {demoted}");
    assert_timed_out(&mut port, "invited", &thread, &attachment);

    // A new worker reads the same durable row, for old and new generations.
    drop(port);
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "owner-2"),
        (&moderator, "moderator-2"),
        (&kicker, "kicker-2"),
    ] {
        assert_eq!(port.send(proof(id, seed, None))["active"], true);
    }
    port.reject(proof(&target, "restarted", None), "denied");
    assert_eq!(
        port.send(observe_timeouts("moderator-2"))["timeouts"],
        listed(5, 0, until)
    );
    assert_eq!(
        port.send(kick("owner-2", &target, 5, "kick-3"))["revision"],
        6
    );
    assert_eq!(
        port.send(proof(&target, "restarted-join", Some(6)))["revision"],
        7
    );
    assert_timed_out(&mut port, "restarted-join", &thread, &attachment);
    assert_eq!(written(), before, "a refused request wrote something");
    let row = stored(&target);
    assert_eq!(row.get_i64("until"), Ok(until));
    assert_eq!(row.get_str("requestId"), Ok("timeout"));

    // A moderator changes it for the new generation only, then lifts it by
    // replacing it with the shortest one. The old request cannot restore it.
    port.reject(
        apply_timeout("moderator-2", &target, 1, 1, "old-generation"),
        "conflict",
    );
    let changed = port.send(apply_timeout("moderator-2", &target, 7, 300, "shorten"));
    assert_eq!(changed["revision"], 1, "change: {changed}");
    let shortened = changed["until"].as_i64().unwrap();
    assert!(shortened < until);
    assert_eq!(
        port.send(observe_timeouts("moderator-2"))["timeouts"],
        listed(7, 1, shortened)
    );
    port.reject(proof(&target, "shortened", None), "denied");
    let lifted = port.send(apply_timeout("moderator-2", &target, 7, 1, "lift"));
    assert_eq!(lifted["revision"], 2, "lift: {lifted}");
    std::thread::sleep(std::time::Duration::from_millis(1_300));
    assert_eq!(
        port.send(apply_timeout("moderator-2", &target, 7, 300, "shorten"))["retry"],
        true
    );
    assert_eq!(port.send(proof(&target, "lifted", None))["revision"], 7);
    assert_can_participate(&mut port, "lifted", &thread);
    assert_eq!(
        port.send(observe_timeouts("moderator-2"))["timeouts"],
        json!([])
    );

    // An expired timeout does not come back with a new generation.
    assert_eq!(
        port.send(kick("kicker-2", &target, 7, "kick-4"))["revision"],
        8
    );
    assert_eq!(
        port.send(proof(&target, "after-lift", Some(8)))["revision"],
        9
    );
    assert_can_participate(&mut port, "after-lift", &thread);

    // Left alone, a carried-over timeout ends at its original expiry.
    let applied = port.send(apply_timeout("moderator-2", &brief, 1, 5, "brief"));
    let until = applied["until"].as_i64().unwrap();
    assert_eq!(
        port.send(kick("kicker-2", &brief, 1, "kick-brief"))["revision"],
        2
    );
    assert_eq!(
        port.send(proof(&brief, "brief-rejoined", Some(2)))["revision"],
        3
    );
    assert_timed_out(&mut port, "brief-rejoined", &thread, &attachment);
    let remaining = until - DateTime::now().timestamp_millis();
    assert!(remaining > 0, "the refusals must precede the expiry");
    std::thread::sleep(std::time::Duration::from_millis(remaining as u64 + 50));
    assert_can_participate(&mut port, "brief-rejoined", &thread);
    assert_eq!(stored(&brief).get_i64("until"), Ok(until));
}

fn forum_catalog_fixture() -> Value {
    let chapters = forum_tags(&[
        ("bug", "Bug", false, false),
        ("question", "Question", false, false),
        ("verified", "Verified", false, true),
    ]);
    json!({
        "op":"replace_channels","session":hash("forum-owner"),"revision":1,
        "channels":forum_channels("Read the guidelines before posting.", chapters)
    })
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_forum_posts_replies_and_lifecycle() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let admin = format!("m_{}", "c".repeat(43));
    let mut port = Port::start(&fixture);
    let first_post_nonce = test_nonce();
    let reply_nonce = test_nonce();
    let owner_pin_nonce = test_nonce();
    assert!(port.send(proof(&owner, "forum-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "forum-member", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&admin, "forum-admin", Some(0)))["revision"] == 1);

    // Grant one ordinary member the administrator bit; the other stays an
    // ordinary member with the default @everyone send permission.
    let roles = json!({
        "op":"replace_roles","session":hash("forum-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"admin","name":"Admin","position":1,"color":null,"hoist":false,"permissions":"8"}
        ],
        "assignments":[{"member":admin,"generation":1,"roleIds":["admin"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));

    // Forum configuration is owner-only channel metadata.
    let editor = json!({
        "op":"replace_channels","session":hash("forum-member"),"revision":1,
        "channels":forum_channels("Member edited.", forum_tags(&[("bug","Bug",false,false)]))
    });
    port.reject(editor, "denied");
    assert_eq!(
        port.send(forum_catalog_fixture()),
        json!({"ok":true,"revision":2})
    );

    // The directory carries the forum metadata, keeps canSend false for the
    // parent, and never invents a synthetic latestMessageId for a forum.
    let directory = port.send(json!({"op":"channels","session":hash("forum-member")}));
    assert_eq!(directory["revision"], 2);
    let help = directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(help["type"], "forum");
    assert_eq!(help["canSend"], false);
    assert_eq!(help["canPost"], true);
    assert_eq!(help["canModerate"], false);
    assert!(help.get("latestMessageId").is_none());
    assert_eq!(
        help["forum"],
        json!({
            "guidelines":"Read the guidelines before posting.",
            "tags":[
                {"id":"bug","name":"Bug","required":false,"restricted":false},
                {"id":"question","name":"Question","required":false,"restricted":false},
                {"id":"verified","name":"Verified","required":false,"restricted":true}
            ]
        })
    );

    // Direct text-channel primitives reject forum parents; forum commands
    // reject text channels.
    let mut legacy = post("forum-member", "legacy");
    legacy["channel"] = json!("help");
    port.reject(legacy, "denied");
    port.reject(
        json!({"op":"history","session":hash("forum-member"),"channel":"help"}),
        "denied",
    );
    port.reject(
        json!({"op":"history_page","session":hash("forum-member"),"channel":"help"}),
        "denied",
    );
    port.reject(
        forum_post(
            "forum-member",
            "general",
            &test_nonce(),
            "Title",
            &[],
            "body",
        ),
        "denied",
    );

    // A member post atomically creates host-local thread/fmsg IDs plus the
    // starter, nonce, audit and outbox rows, consuming two fence slots.
    let first = port.send(forum_post(
        "forum-member",
        "help",
        &first_post_nonce,
        "How do I fix this?",
        &["bug"],
        "The bug details.",
    ));
    assert_eq!(first["ok"], true);
    assert_eq!(first["replay"], false);
    assert_eq!(first["thread"]["id"], "thread-1");
    assert_eq!(first["thread"]["channelId"], "help");
    assert_eq!(first["thread"]["title"], "How do I fix this?");
    assert_eq!(first["thread"]["authorId"], member);
    assert_eq!(first["thread"]["tags"], json!(["bug"]));
    assert_eq!(first["thread"]["starterId"], "fmsg-2");
    assert_eq!(first["thread"]["pinned"], false);
    assert_eq!(first["thread"]["locked"], false);
    assert_eq!(first["thread"]["archived"], false);
    assert_eq!(first["thread"]["visibility"], "public");
    assert_eq!(first["starter"]["id"], "fmsg-2");
    assert_eq!(first["starter"]["authorId"], member);
    assert_eq!(first["starter"]["content"], "The bug details.");
    assert_eq!(first["thread"]["createdAt"], first["starter"]["createdAt"]);
    assert_eq!(counter_next(&fixture.database()), 2);
    let db = fixture.database();
    assert_counts(
        &db,
        &[
            ("forum_threads", 1),
            ("forum_messages", 1),
            ("forum_nonces", 1),
            ("outbox", 1),
        ],
    );
    let outbox = db
        .collection::<Document>("outbox")
        .find_one(doc! {"type":"forum_post_created"})
        .run()
        .checked()
        .unwrap();
    assert_eq!(outbox.get_i64("order"), Ok(1));
    assert_eq!(outbox.get_str("thread"), Ok("thread-1"));
    assert_eq!(outbox.get_str("channel"), Ok("help"));
    assert_eq!(outbox.get_str("actor"), Ok(member.as_str()));
    let audit = db
        .collection::<Document>("audit")
        .find_one(doc! {"event":"forum_post_created"})
        .run()
        .checked()
        .unwrap();
    assert_eq!(audit.get_str("starterId"), Ok("fmsg-2"));
    assert_eq!(audit.get_str("visibility"), Ok("public"));

    // Exact retry returns the same receipt without new writes or fence moves.
    let retry = port.send(forum_post(
        "forum-member",
        "help",
        &first_post_nonce,
        "How do I fix this?",
        &["bug"],
        "The bug details.",
    ));
    assert_eq!(retry["replay"], true);
    assert_eq!(retry["thread"], first["thread"]);
    assert_eq!(retry["starter"], first["starter"]);
    assert_eq!(counter_next(&fixture.database()), 2);
    assert_counts(
        &db,
        &[
            ("forum_threads", 1),
            ("forum_messages", 1),
            ("forum_nonces", 1),
            ("outbox", 1),
        ],
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &first_post_nonce,
            "Changed title",
            &["bug"],
            "The bug details.",
        ),
        "conflict",
    );

    // A reply bumps activity and its exact retry survives locking/archiving.
    let reply = port.send(forum_reply(
        "forum-member",
        "thread-1",
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(reply["replay"], false);
    assert_eq!(reply["message"]["id"], "fmsg-3");
    assert_eq!(reply["message"]["authorId"], member);
    assert_eq!(reply["message"]["content"], "First reply.");
    assert_eq!(reply["thread"]["id"], "thread-1");
    assert!(
        reply["thread"]["activityAt"].as_str().unwrap()
            >= first["thread"]["activityAt"].as_str().unwrap()
    );
    assert_eq!(counter_next(&fixture.database()), 3);
    let reply_retry = port.send(forum_reply(
        "forum-member",
        "thread-1",
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(reply_retry["replay"], true);
    assert_eq!(reply_retry["message"], reply["message"]);
    assert_eq!(counter_next(&fixture.database()), 3);
    port.reject(
        forum_reply("forum-member", "thread-1", &reply_nonce, "Changed reply."),
        "conflict",
    );

    let detail = port.send(forum_thread("forum-member", "thread-1"));
    assert_eq!(detail["thread"]["id"], "thread-1");
    assert_eq!(
        detail["messages"],
        json!([first["starter"], reply["message"]])
    );

    // Ordinary members cannot change lifecycle; the owner and an
    // administrator can. Locked and archived threads reject fresh replies.
    port.reject(
        forum_update(
            "forum-member",
            "thread-1",
            &test_nonce(),
            Some(true),
            None,
            None,
        ),
        "denied",
    );
    let pinned = port.send(forum_update(
        "forum-owner",
        "thread-1",
        &owner_pin_nonce,
        Some(true),
        None,
        None,
    ));
    assert_eq!(pinned["replay"], false);
    assert_eq!(pinned["thread"]["pinned"], true);
    assert_eq!(counter_next(&fixture.database()), 4);

    let archived = port.send(forum_update(
        "forum-admin",
        "thread-1",
        &test_nonce(),
        None,
        None,
        Some(true),
    ));
    assert_eq!(archived["thread"]["archived"], true);
    port.reject(
        forum_reply("forum-member", "thread-1", &test_nonce(), "Denied."),
        "denied",
    );
    let archived_replay = port.send(forum_reply(
        "forum-member",
        "thread-1",
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(archived_replay["replay"], true);
    let archived_list = port.send(forum_list("forum-member", "help"));
    assert!(archived_list["threads"].as_array().unwrap().is_empty());
    assert_eq!(
        port.send(forum_thread("forum-member", "thread-1"))["messages"],
        json!([first["starter"], reply["message"]])
    );

    let locked = port.send(forum_update(
        "forum-owner",
        "thread-1",
        &test_nonce(),
        None,
        Some(true),
        Some(false),
    ));
    assert_eq!(locked["thread"]["archived"], false);
    assert_eq!(locked["thread"]["locked"], true);
    port.reject(
        forum_reply("forum-member", "thread-1", &test_nonce(), "Denied."),
        "denied",
    );
    let unlocked = port.send(forum_update(
        "forum-owner",
        "thread-1",
        &test_nonce(),
        None,
        Some(false),
        None,
    ));
    assert_eq!(unlocked["thread"]["locked"], false);
    assert_eq!(counter_next(&fixture.database()), 7);
    let second_reply = port.send(forum_reply(
        "forum-member",
        "thread-1",
        &test_nonce(),
        "Second reply.",
    ));
    assert_eq!(second_reply["message"]["id"], "fmsg-8");
    assert_eq!(counter_next(&fixture.database()), 8);

    // Owner-configured required and restricted tags are enforced, while an
    // administrator may use restricted tags.
    let required_tags = forum_tags(&[
        ("bug", "Bug", true, false),
        ("question", "Question", false, false),
        ("verified", "Verified", false, true),
    ]);
    assert_eq!(
        port.send(replace_channels(
            "forum-owner",
            2,
            forum_channels("Read the guidelines before posting.", required_tags),
        )),
        json!({"ok":true,"revision":3})
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &test_nonce(),
            "No tag",
            &[],
            "Body.",
        ),
        "invalid",
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &test_nonce(),
            "Restricted",
            &["bug", "verified"],
            "Body.",
        ),
        "denied",
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &test_nonce(),
            "Unknown",
            &["nope"],
            "Body.",
        ),
        "invalid",
    );
    let second = port.send(forum_post(
        "forum-member",
        "help",
        &test_nonce(),
        "Second post",
        &["bug"],
        "Second body.",
    ));
    assert_eq!(second["thread"]["id"], "thread-9");
    assert_eq!(second["starter"]["id"], "fmsg-10");
    let admin_post = port.send(forum_post(
        "forum-admin",
        "help",
        &test_nonce(),
        "Admin post",
        &["bug", "verified"],
        "Admin body.",
    ));
    assert_eq!(admin_post["thread"]["id"], "thread-11");
    assert_eq!(admin_post["starter"]["id"], "fmsg-12");
    assert_eq!(admin_post["thread"]["tags"], json!(["bug", "verified"]));

    // Channel metadata survives a role replacement that only edits overwrites.
    let role_edit = json!({
        "op":"replace_roles","session":hash("forum-owner"),"revision":3,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"admin","name":"Admin","position":1,"color":null,"hoist":false,"permissions":"8"}
        ],
        "assignments":[{"member":admin,"generation":1,"roleIds":["admin"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(role_edit), json!({"ok":true,"revision":4}));
    let roles_view = port.send(json!({"op":"roles","session":hash("forum-owner")}));
    assert_eq!(roles_view["channels"][1]["type"], "forum");
    assert_eq!(
        roles_view["channels"][1]["forum"]["guidelines"],
        "Read the guidelines before posting."
    );

    // Exactly one audit and outbox row per successful forum operation, and
    // the counter fence reflects every accepted mutation.
    assert_eq!(counter_next(&fixture.database()), 12);
    assert_counts(
        &db,
        &[
            ("forum_threads", 3),
            ("forum_messages", 5),
            ("forum_nonces", 9),
            ("outbox", 9),
        ],
    );
    for event in [
        "forum_post_created",
        "forum_reply_created",
        "forum_thread_updated",
    ] {
        let expected = match event {
            "forum_post_created" => 3,
            "forum_reply_created" => 2,
            _ => 4,
        };
        assert_eq!(
            db.collection::<Document>("outbox")
                .count_documents(doc! {"type":event})
                .run()
                .checked(),
            expected
        );
        assert_eq!(
            db.collection::<Document>("audit")
                .count_documents(doc! {"event":event})
                .run()
                .checked(),
            expected
        );
    }

    // Threads persisted before visibility was introduced remain public in
    // public listings and exact reads.
    db.collection::<Document>("forum_threads")
        .update_one(
            doc! {"_id.thread": "thread-9"},
            doc! {"$unset": {"visibility": ""}},
        )
        .run()
        .checked();
    let legacy_list = port.send(forum_list("forum-member", "help"));
    let legacy_item = legacy_list["threads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["thread"]["id"] == "thread-9")
        .expect("legacy public thread must remain listed");
    assert_eq!(legacy_item["thread"]["visibility"], "public");

    // Receipts persisted before visibility was introduced remain replayable
    // for exact public retries and expose the new public visibility field.
    db.collection::<Document>("forum_threads")
        .update_one(
            doc! {"_id.thread": "thread-1"},
            doc! {"$unset": {"visibility": ""}},
        )
        .run()
        .checked();
    downgrade_forum_receipt(
        &db,
        &first_post_nonce,
        Some(legacy_post_hash(
            "help",
            "How do I fix this?",
            &["bug"],
            "The bug details.",
        )),
    );
    downgrade_forum_receipt(&db, &reply_nonce, None);
    downgrade_forum_receipt(&db, &owner_pin_nonce, None);
    let legacy_post = port.send(forum_post(
        "forum-member",
        "help",
        &first_post_nonce,
        "How do I fix this?",
        &["bug"],
        "The bug details.",
    ));
    assert_eq!(legacy_post["replay"], true);
    assert_eq!(legacy_post["thread"], first["thread"]);
    assert_eq!(legacy_post["starter"], first["starter"]);
    port.reject(
        forum_post_visibility(
            "forum-member",
            "help",
            &first_post_nonce,
            "How do I fix this?",
            &["bug"],
            "The bug details.",
            "private",
        ),
        "conflict",
    );
    let legacy_reply = port.send(forum_reply(
        "forum-member",
        "thread-1",
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(legacy_reply["replay"], true);
    assert_eq!(legacy_reply["thread"], reply["thread"]);
    assert_eq!(legacy_reply["message"], reply["message"]);
    let legacy_update = port.send(forum_update(
        "forum-owner",
        "thread-1",
        &owner_pin_nonce,
        Some(true),
        None,
        None,
    ));
    assert_eq!(legacy_update["replay"], true);
    assert_eq!(legacy_update["thread"], pinned["thread"]);
    assert_eq!(counter_next(&fixture.database()), 12);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_moderators_with_moderate_members_can_use_restricted_tags_and_lifecycle() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let moderator = format!("m_{}", "d".repeat(43));
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "mod-owner"),
        (&member, "mod-member"),
        (&moderator, "mod-moderator"),
    ] {
        let joined = port.send(proof(id, seed, Some(0)));
        assert_eq!(joined["active"], true, "join {seed}: {joined}");
        assert_eq!(joined["revision"], 1);
    }

    // Discord MODERATE_MEMBERS is bit 40. A role name alone grants nothing,
    // and this role does not carry ADMINISTRATOR or owner authority.
    let roles = json!({
        "op":"replace_roles","session":hash("mod-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"mod","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"1099511627776"}
        ],
        "assignments":[{"member":moderator,"generation":1,"roleIds":["mod"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));

    let tags = forum_tags(&[
        ("bug", "Bug", true, false),
        ("verified", "Verified", false, true),
    ]);
    assert_eq!(
        port.send(replace_channels(
            "mod-owner",
            1,
            forum_channels("Read before posting.", tags),
        )),
        json!({"ok":true,"revision":2})
    );

    let moderator_directory = port.send(json!({
        "op":"channels","session":hash("mod-moderator")
    }));
    let moderator_help = moderator_directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(moderator_help["canPost"], true);
    assert_eq!(moderator_help["canModerate"], true);

    let member_directory = port.send(json!({
        "op":"channels","session":hash("mod-member")
    }));
    let member_help = member_directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(member_help["canModerate"], false);

    // An ordinary member still cannot select a restricted tag.
    port.reject(
        forum_post(
            "mod-member",
            "help",
            &test_nonce(),
            "Member post",
            &["bug", "verified"],
            "Body.",
        ),
        "denied",
    );

    // The MODERATE_MEMBERS role is sufficient for restricted tags and every
    // lifecycle flag the directory advertises as moderatable.
    let created = port.send(forum_post(
        "mod-moderator",
        "help",
        &test_nonce(),
        "Moderator post",
        &["bug", "verified"],
        "Moderator body.",
    ));
    assert_eq!(created["ok"], true);
    assert_eq!(created["thread"]["tags"], json!(["bug", "verified"]));
    let thread = created["thread"]["id"].as_str().unwrap().to_owned();
    let updated = port.send(forum_update(
        "mod-moderator",
        &thread,
        &test_nonce(),
        Some(true),
        Some(true),
        Some(true),
    ));
    assert_eq!(updated["ok"], true);
    assert_eq!(updated["thread"]["pinned"], true);
    assert_eq!(updated["thread"]["locked"], true);
    assert_eq!(updated["thread"]["archived"], true);
    let archived_list = port.send(forum_list_archived(
        "mod-moderator",
        "help",
        true,
        None,
        None,
    ));
    assert_eq!(archived_list["threads"][0]["thread"]["id"], thread);
    assert_eq!(archived_list["threads"][0]["thread"]["archived"], true);
    port.reject(
        forum_list_archived("mod-member", "help", true, None, None),
        "denied",
    );

    // The same non-moderator is still denied lifecycle changes.
    port.reject(
        forum_update(
            "mod-member",
            &thread,
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "denied",
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn attachments_require_current_channel_access_and_replay_nonces() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let uploader = format!("m_{}", "b".repeat(43));
    let other = format!("m_{}", "c".repeat(43));
    let victim = format!("m_{}", "d".repeat(43));
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "attachment-owner"),
        (&uploader, "attachment-uploader"),
        (&other, "attachment-other"),
        (&victim, "attachment-victim"),
    ] {
        assert_eq!(
            port.send(proof(id, seed, Some(0)))["revision"],
            1,
            "join {seed}"
        );
    }

    let data = "aGVsbG8=";
    let nonce = test_nonce();
    let digest = hex::encode(Sha256::digest(b"hello"));
    let attachment_id = format!("att-{digest}");
    let created = port.send(attachment_upload(
        "attachment-uploader",
        "general",
        &nonce,
        "hello.txt",
        "text/plain",
        data,
    ));
    assert_eq!(created["attachment"]["id"], attachment_id);
    assert_eq!(created["attachment"]["channelId"], "general");
    assert_eq!(created["attachment"]["size"], 5);
    assert_eq!(created["replay"], false);
    assert_eq!(
        fs::read_dir(fixture.dir.join("objects")).unwrap().count(),
        1,
        "the configured object directory should contain the immutable upload"
    );

    let retry = port.send(attachment_upload(
        "attachment-uploader",
        "general",
        &nonce,
        "hello.txt",
        "text/plain",
        data,
    ));
    assert_eq!(retry["replay"], true);
    assert_eq!(retry["attachment"], created["attachment"]);
    port.reject(
        attachment_upload(
            "attachment-uploader",
            "general",
            &nonce,
            "hello.txt",
            "text/plain",
            "d29ybGQ=",
        ),
        "conflict",
    );

    assert_eq!(
        port.send(attachment_get("attachment-other", &attachment_id))["attachment"]["id"],
        attachment_id
    );

    let scoped_nonce = test_nonce();
    let mut scoped = attachment_upload(
        "attachment-uploader",
        "general",
        &scoped_nonce,
        "hello.txt",
        "text/plain",
        data,
    );
    scoped["scoped"] = json!(true);
    let mut independent = scoped.clone();
    independent["session"] = json!(hash("attachment-other"));
    let first_scoped = port.send(scoped.clone());
    let second_scoped = port.send(independent);
    let scoped_id = first_scoped["attachment"]["id"].as_str().unwrap();
    assert_ne!(scoped_id, attachment_id);
    assert_ne!(
        first_scoped["attachment"]["id"],
        second_scoped["attachment"]["id"]
    );
    assert_eq!(first_scoped["attachment"]["sha256"], digest);
    assert_eq!(second_scoped["attachment"]["sha256"], digest);
    let scoped_retry = port.send(scoped);
    assert_eq!(scoped_retry["replay"], true);
    assert_eq!(scoped_retry["attachment"], first_scoped["attachment"]);

    let mut with_attachment = post("attachment-uploader", "");
    with_attachment["attachments"] = json!([scoped_id]);
    let mut wrong_author = with_attachment.clone();
    wrong_author["session"] = json!(hash("attachment-other"));
    port.reject(wrong_author, "invalid");

    let mut duplicate = with_attachment.clone();
    duplicate["attachments"] = json!([scoped_id, scoped_id]);
    port.reject(duplicate, "invalid");

    let mut missing = with_attachment.clone();
    missing["attachments"] = json!([format!("att-{}", "e".repeat(64))]);
    port.reject(missing.clone(), "invalid");

    let sent = port.send(with_attachment.clone());
    assert_eq!(sent["replay"], false);
    assert_eq!(sent["message"]["id"], "msg-1");
    assert_eq!(sent["message"]["content"], "");
    assert_eq!(
        sent["message"]["attachments"],
        json!([{
            "id": scoped_id, "filename": "hello.txt", "contentType": "text/plain", "size": 5, "sha256": digest
        }])
    );
    let replay = port.send(with_attachment.clone());
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["message"], sent["message"]);
    port.reject(post("attachment-uploader", "different payload"), "conflict");
    port.reject(missing, "conflict");
    let page = port.send(history_page("attachment-other", None));
    assert_eq!(page["messages"], json!([sent["message"]]));

    let channels = json!([
        {
            "id":"general",
            "overwrites":[{
                "type":"member","id":&other,"generation":1,"allow":"0","deny":"1024"
            }]
        },
        {"id":"files","name":"files","type":"text","parentId":null,
         "position":1,"topic":null,"slowmode":0,"overwrites":[]}
    ]);
    assert_eq!(
        port.send(replace_channels("attachment-owner", 0, channels)),
        json!({"ok":true,"revision":1})
    );
    port.reject(attachment_get("attachment-other", &attachment_id), "denied");
    let mut wrong_channel = with_attachment.clone();
    wrong_channel["channel"] = json!("files");
    port.reject(wrong_channel, "invalid");

    assert_eq!(
        port.send(apply_timeout(
            "attachment-owner",
            &victim,
            1,
            60,
            "attachment-timeout"
        ))["ok"],
        true
    );
    port.reject(
        attachment_get("attachment-victim", &attachment_id),
        "unauthorized",
    );

    assert_eq!(
        port.send(json!({"op":"leave","session":hash("attachment-uploader")}))["ok"],
        true
    );
    port.reject(
        attachment_get("attachment-uploader", &attachment_id),
        "unauthorized",
    );
    port.reject(with_attachment, "unauthorized");
    assert_counts(
        &fixture.database(),
        &[
            ("attachments", 3),
            ("attachment_nonces", 3),
            ("messages", 1),
            ("nonces", 1),
        ],
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn attachment_limits_apply_to_new_writes_after_restart() {
    let fixture = Fixture::create();
    let member = format!("m_{}", "a".repeat(43));
    for (name, value) in [
        ("INTERCORD_ATTACHMENT_MAX_BYTES", "0"),
        ("INTERCORD_ATTACHMENT_MAX_FILES", "5"),
    ] {
        let output = command(&fixture)
            .env(name, value)
            .arg("--check")
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stderr.is_empty() && output.stdout.is_empty());
    }

    let mut original = Port::start(&fixture);
    let seed = "attachment-policy-original";
    assert_eq!(original.send(proof(&member, seed, Some(0)))["active"], true);
    let mut hello = attachment_upload(
        seed,
        "general",
        &test_nonce(),
        "hello.txt",
        "text/plain",
        "aGVsbG8=",
    );
    let mut bye = attachment_upload(
        seed,
        "general",
        &test_nonce(),
        "bye.txt",
        "text/plain",
        "Ynll",
    );
    hello["scoped"] = json!(true);
    bye["scoped"] = json!(true);
    let first = original.send(hello.clone());
    let second = original.send(bye.clone());
    let first_id = first["attachment"]["id"].as_str().unwrap();
    let second_id = second["attachment"]["id"].as_str().unwrap();
    let mut post_with_two = post(seed, "");
    post_with_two["attachments"] = json!([first_id, second_id]);
    let sent = original.send(post_with_two.clone());
    assert_eq!(sent["replay"], false);
    drop(original);

    let mut restricted = command(&fixture);
    restricted
        .env("INTERCORD_ATTACHMENT_MAX_BYTES", "3")
        .env("INTERCORD_ATTACHMENT_MAX_FILES", "1");
    let mut restarted = Port::start_configured(restricted, 3, 1);
    let seed = "attachment-policy-restarted";
    assert_eq!(restarted.send(proof(&member, seed, None))["active"], true);

    hello["session"] = json!(hash(seed));
    let replay = restarted.send(hello.clone());
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["attachment"], first["attachment"]);
    hello["nonce"] = json!(test_nonce());
    restarted.reject(hello, "invalid");
    assert_eq!(
        restarted.send(attachment_get(seed, first_id))["attachment"],
        first["attachment"]
    );

    bye["session"] = json!(hash(seed));
    bye["nonce"] = json!(test_nonce());
    let boundary_upload = restarted.send(bye);
    assert_eq!(boundary_upload["attachment"]["size"], 3);
    assert_eq!(boundary_upload["replay"], false);

    post_with_two["session"] = json!(hash(seed));
    let replay = restarted.send(post_with_two.clone());
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["message"], sent["message"]);
    let history = restarted.send(history_page(seed, None));
    assert_eq!(history["messages"], json!([sent["message"]]));

    post_with_two["nonce"] = json!(test_nonce());
    restarted.reject(post_with_two.clone(), "invalid");
    post_with_two["attachments"] = json!([boundary_upload["attachment"]["id"]]);
    assert_eq!(restarted.send(post_with_two)["message"]["id"], "msg-2");
    assert_counts(
        &fixture.database(),
        &[
            ("attachments", 3),
            ("attachment_nonces", 3),
            ("messages", 2),
            ("nonces", 2),
        ],
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_private_threads_are_author_and_moderator_only() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let author = format!("m_{}", "b".repeat(43));
    let other = format!("m_{}", "c".repeat(43));
    let moderator = format!("m_{}", "d".repeat(43));
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "private-owner"),
        (&author, "private-author"),
        (&other, "private-other"),
        (&moderator, "private-moderator"),
    ] {
        assert_eq!(
            port.send(proof(id, seed, Some(0)))["revision"],
            1,
            "join {seed}"
        );
    }

    // Grant only MODERATE_MEMBERS (bit 40); role names grant nothing.
    let roles = json!({
        "op":"replace_roles","session":hash("private-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"mod","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"1099511627776"}
        ],
        "assignments":[{"member":moderator,"generation":1,"roleIds":["mod"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));
    let tags = forum_tags(&[("bug", "Bug", false, false), ("help", "Help", false, false)]);
    assert_eq!(
        port.send(replace_channels(
            "private-owner",
            1,
            forum_channels("Private thread guidelines.", tags),
        )),
        json!({"ok":true,"revision":2})
    );

    // An ordinary member may create a private thread. Its starter, thread,
    // nonce, audit and outbox rows commit together with the visibility field.
    let private_post = test_nonce();
    let created = port.send(forum_post_visibility(
        "private-author",
        "help",
        &private_post,
        "Private plan",
        &["bug"],
        "Only the author and moderators can read this.",
        "private",
    ));
    assert_eq!(created["thread"]["id"], "thread-1");
    assert_eq!(created["thread"]["starterId"], "fmsg-2");
    assert_eq!(created["thread"]["visibility"], "private");
    let t1 = "thread-1".to_owned();
    let stored = fixture
        .database()
        .collection::<Document>("forum_threads")
        .find_one(doc! {"_id.thread": &t1})
        .run()
        .checked()
        .unwrap();
    assert_eq!(stored.get_str("visibility"), Ok("private"));
    assert_eq!(counter_next(&fixture.database()), 2);

    // Exact retry returns the private receipt; changing visibility under the
    // same nonce conflicts and increments nothing.
    let retry = port.send(forum_post_visibility(
        "private-author",
        "help",
        &private_post,
        "Private plan",
        &["bug"],
        "Only the author and moderators can read this.",
        "private",
    ));
    assert_eq!(retry["replay"], true);
    assert_eq!(retry["thread"], created["thread"]);
    assert_eq!(retry["starter"], created["starter"]);
    port.reject(
        forum_post_visibility(
            "private-author",
            "help",
            &private_post,
            "Private plan",
            &["bug"],
            "Only the author and moderators can read this.",
            "public",
        ),
        "conflict",
    );
    assert_eq!(counter_next(&fixture.database()), 2);

    // A second member owns a separate private thread. Public lists never
    // expose either one, and non-moderators only list their own private rows.
    let other_created = port.send(forum_post_visibility(
        "private-other",
        "help",
        &test_nonce(),
        "Other private plan",
        &["help"],
        "A separate private thread.",
        "private",
    ));
    assert_eq!(other_created["thread"]["id"], "thread-3");
    assert_eq!(other_created["thread"]["visibility"], "private");
    let t2 = "thread-3".to_owned();
    assert_eq!(counter_next(&fixture.database()), 4);

    assert!(port.send(forum_list("private-author", "help"))["threads"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(port.send(forum_list("private-other", "help"))["threads"]
        .as_array()
        .unwrap()
        .is_empty());
    let author_private = port.send(forum_list_visibility(
        "private-author",
        "help",
        "private",
        None,
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&author_private), vec![t1.clone()]);
    assert_eq!(
        author_private["threads"][0]["thread"]["visibility"],
        "private"
    );
    let other_private = port.send(forum_list_visibility(
        "private-other",
        "help",
        "private",
        None,
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&other_private), vec![t2.clone()]);

    // Moderator private lists cover every private thread and paginate with
    // cursors bound to visibility and archived state.
    let first_page = port.send(forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        Some("created"),
        Some(1),
        None,
    ));
    assert_eq!(thread_ids(&first_page), vec![t2.clone()]);
    let private_cursor = first_page["nextCursor"].as_str().unwrap().to_owned();
    let second_page = port.send(forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        Some("created"),
        Some(1),
        Some(&private_cursor),
    ));
    assert_eq!(thread_ids(&second_page), vec![t1.clone()]);
    assert_eq!(second_page["nextCursor"], Value::Null);
    port.reject(
        forum_list_visibility(
            "private-moderator",
            "help",
            "public",
            None,
            Some("created"),
            Some(1),
            Some(&private_cursor),
        ),
        "invalid",
    );

    // Missing or private threads return not_found to other members while the
    // author and moderator retain read, reply and moderation access.
    port.reject(forum_thread("private-other", &t1), "not_found");
    port.reject(
        forum_reply("private-other", &t1, &test_nonce(), "Denied."),
        "not_found",
    );
    port.reject(
        forum_update("private-other", &t1, &test_nonce(), Some(true), None, None),
        "not_found",
    );
    let author_detail = port.send(forum_thread("private-author", &t1));
    assert_eq!(author_detail["thread"]["visibility"], "private");
    assert_eq!(author_detail["messages"][0], created["starter"]);
    let reply = port.send(forum_reply(
        "private-author",
        &t1,
        &test_nonce(),
        "Author follow-up.",
    ));
    assert_eq!(reply["thread"]["visibility"], "private");
    assert_eq!(reply["message"]["id"], "fmsg-5");
    let reply_audit = fixture
        .database()
        .collection::<Document>("audit")
        .find_one(doc! {"event": "forum_reply_created", "thread": &t1})
        .run()
        .checked()
        .unwrap();
    assert_eq!(reply_audit.get_str("visibility"), Ok("private"));
    let moderator_detail = port.send(forum_thread("private-moderator", &t1));
    assert_eq!(moderator_detail["thread"]["id"], t1);
    assert_eq!(moderator_detail["messages"].as_array().unwrap().len(), 2);

    // Malformed visibility commands fail closed without moving the fence.
    let mut invalid_list =
        forum_list_visibility("private-author", "help", "private", None, None, None, None);
    invalid_list["visibility"] = json!("secret");
    port.reject(invalid_list, "invalid");
    let mut invalid_post = forum_post("private-other", "help", &test_nonce(), "Bad", &[], "Body");
    invalid_post["visibility"] = json!(null);
    port.reject(invalid_post, "invalid");
    assert_eq!(counter_next(&fixture.database()), 5);

    // Archived private threads are discoverable only by moderators, remain
    // readable by their author by exact ID, and cannot cross list cursors.
    let moderated = port.send(forum_update(
        "private-moderator",
        &t1,
        &test_nonce(),
        Some(true),
        Some(true),
        Some(true),
    ));
    assert_eq!(moderated["thread"]["visibility"], "private");
    assert_eq!(moderated["thread"]["archived"], true);
    let update_outbox = fixture
        .database()
        .collection::<Document>("outbox")
        .find_one(doc! {"type": "forum_thread_updated", "thread": &t1})
        .run()
        .checked()
        .unwrap();
    assert_eq!(update_outbox.get_str("visibility"), Ok("private"));
    port.reject(
        forum_reply("private-author", &t1, &test_nonce(), "Denied."),
        "denied",
    );
    let mut author_archived =
        forum_list_visibility("private-author", "help", "private", None, None, None, None);
    author_archived["archived"] = json!(true);
    port.reject(author_archived, "denied");
    let mut archived_private = forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        None,
        None,
        None,
    );
    archived_private["archived"] = json!(true);
    let archived_private = port.send(archived_private);
    assert_eq!(thread_ids(&archived_private), vec![t1.clone()]);
    assert_eq!(
        archived_private["threads"][0]["thread"]["visibility"],
        "private"
    );
    assert_eq!(archived_private["threads"][0]["thread"]["archived"], true);
    let mut cross_cursor = forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        Some("created"),
        Some(1),
        Some(&private_cursor),
    );
    cross_cursor["archived"] = json!(true);
    port.reject(cross_cursor, "invalid");
    assert_eq!(
        port.send(forum_thread("private-author", &t1))["thread"]["archived"],
        true
    );
    port.reject(forum_thread("private-other", &t1), "not_found");
    assert_eq!(counter_next(&fixture.database()), 6);

    // Worker restart preserves visibility and the author/moderator boundary.
    drop(port);
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&author, "private-author-restart", None))["active"] == true);
    assert!(port.send(proof(&other, "private-other-restart", None))["active"] == true);
    assert!(port.send(proof(&moderator, "private-moderator-restart", None))["active"] == true);
    let recovered = port.send(forum_thread("private-author-restart", &t1));
    assert_eq!(recovered["thread"]["visibility"], "private");
    assert_eq!(recovered["messages"].as_array().unwrap().len(), 2);
    port.reject(forum_thread("private-other-restart", &t1), "not_found");
    let other_after_restart = port.send(forum_list_visibility(
        "private-other-restart",
        "help",
        "private",
        None,
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&other_after_restart), vec![t2.clone()]);
    let mut archived_after_restart = forum_list_visibility(
        "private-moderator-restart",
        "help",
        "private",
        None,
        None,
        None,
        None,
    );
    archived_after_restart["archived"] = json!(true);
    assert_eq!(
        thread_ids(&port.send(archived_after_restart)),
        vec![t1.clone()]
    );
    assert_eq!(counter_next(&fixture.database()), 6);
    assert_counts(
        &fixture.database(),
        &[
            ("forum_threads", 2),
            ("forum_messages", 3),
            ("forum_nonces", 4),
        ],
    );

    // A community moderator must still pass the parent channel checks. Even
    // when MODERATE_MEMBERS remains assigned, a channel overwrite denying view
    // blocks both private listings and direct thread updates.
    assert!(port.send(proof(&owner, "private-owner-restart", None))["active"] == true);
    let denied_tags = forum_tags(&[("bug", "Bug", false, false), ("help", "Help", false, false)]);
    let mut denied_channels = forum_channels("Private thread guidelines.", denied_tags);
    denied_channels[1]["overwrites"] = json!([{
        "type":"member","id":&moderator,"generation":1,"allow":"0","deny":"1024"
    }]);
    assert_eq!(
        port.send(replace_channels(
            "private-owner-restart",
            2,
            denied_channels
        )),
        json!({"ok":true,"revision":3})
    );
    port.reject(
        forum_list_visibility(
            "private-moderator-restart",
            "help",
            "private",
            None,
            None,
            None,
            None,
        ),
        "denied",
    );
    port.reject(
        forum_update(
            "private-moderator-restart",
            &t1,
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "denied",
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_listing_filters_sorts_and_binds_cursors() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "forum-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "forum-member", Some(0)))["revision"] == 1);
    let tags = forum_tags(&[
        ("bug", "Bug", false, false),
        ("help", "Help", false, false),
        ("question", "Question", false, false),
    ]);
    assert_eq!(
        port.send(replace_channels(
            "forum-owner",
            0,
            forum_channels("Listing guidelines.", tags)
        )),
        json!({"ok":true,"revision":1})
    );

    let thread_ids_for = |port: &mut Port, requests: &[(&str, &str, &[&str])]| -> Vec<String> {
        requests
            .iter()
            .map(|(nonce, title, tags)| {
                let response = port.send(forum_post(
                    "forum-member",
                    "help",
                    nonce,
                    title,
                    tags,
                    &format!("body for {title}"),
                ));
                assert_eq!(response["ok"], true, "post {nonce}: {response}");
                response["thread"]["id"].as_str().unwrap().to_owned()
            })
            .collect()
    };

    let mut ids = thread_ids_for(
        &mut port,
        &[
            ("p1", "Alpha", &["bug"]),
            ("p2", "Bravo", &["help"]),
            ("p3", "Charlie", &["bug", "help"]),
        ],
    );
    let t1 = ids.remove(0);
    let t2 = ids.remove(0);
    let t3 = ids.remove(0);
    assert_eq!(
        (t1.as_str(), t2.as_str(), t3.as_str()),
        ("thread-1", "thread-3", "thread-5")
    );

    // Pinning t2 moves it to the front of every list regardless of sort.
    assert_eq!(
        port.send(forum_update(
            "forum-owner",
            &t2,
            &test_nonce(),
            Some(true),
            None,
            None,
        ))["thread"]["pinned"],
        true
    );
    let later = thread_ids_for(
        &mut port,
        &[("p4", "Delta", &["bug"]), ("p5", "Echo", &["help"])],
    );
    let t4 = later[0].clone();
    let t5 = later[1].clone();
    assert_eq!(
        port.send(forum_update(
            "forum-owner",
            &t3,
            &test_nonce(),
            None,
            None,
            Some(true),
        ))["thread"]["archived"],
        true
    );
    let tail = thread_ids_for(&mut port, &[("p6", "Foxtrot", &["bug"])]);
    let t6 = tail[0].clone();
    assert_eq!(
        (t4.as_str(), t5.as_str(), t6.as_str()),
        ("thread-8", "thread-10", "thread-13")
    );
    assert_eq!(
        port.send(forum_reply(
            "forum-member",
            &t1,
            &test_nonce(),
            "Latest activity."
        ))["message"]["id"],
        "fmsg-15"
    );

    // Default latest order is pinned-first, then activity descending, with
    // archived posts omitted and each summary carrying its starter.
    let default = port.send(forum_list("forum-member", "help"));
    assert_eq!(
        thread_ids(&default),
        vec![t2.clone(), t1.clone(), t6.clone(), t5.clone(), t4.clone()]
    );
    assert_eq!(default["nextCursor"], Value::Null);
    assert_eq!(default["threads"][0]["starter"]["id"], "fmsg-4");
    assert_eq!(
        default["threads"][1]["starter"]["content"],
        "body for Alpha"
    );
    assert!(default["threads"]
        .as_array()
        .unwrap()
        .iter()
        .all(|thread| thread["thread"]["id"] != t3));
    assert_eq!(default["replay"], false);
    let explicit_open = port.send(forum_list_archived(
        "forum-member",
        "help",
        false,
        None,
        None,
    ));
    assert_eq!(thread_ids(&explicit_open), thread_ids(&default));
    assert_eq!(explicit_open["threads"][0]["starter"]["id"], "fmsg-4");

    // Explicit created order keeps pinned first and sorts the rest by created.
    let created = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        Some("created"),
        None,
        None,
    ));
    assert_eq!(
        thread_ids(&created),
        vec![t2.clone(), t6.clone(), t5.clone(), t4.clone(), t1.clone()]
    );
    assert_eq!(created["nextCursor"], Value::Null);

    // Keyset pagination never repeats or skips rows across pages.
    for (sort, expected_pages) in [
        (
            "latest",
            vec![
                vec![t2.clone(), t1.clone()],
                vec![t6.clone(), t5.clone()],
                vec![t4.clone()],
            ],
        ),
        (
            "created",
            vec![
                vec![t2.clone(), t6.clone()],
                vec![t5.clone(), t4.clone()],
                vec![t1.clone()],
            ],
        ),
    ] {
        let mut cursor: Option<String> = None;
        let mut seen: Vec<String> = Vec::new();
        for expected in &expected_pages {
            let page = port.send(forum_list_page(
                "forum-member",
                "help",
                None,
                Some(sort),
                Some(2),
                cursor.as_deref(),
            ));
            assert_eq!(&thread_ids(&page), expected, "sort {sort}");
            seen.extend(thread_ids(&page));
            cursor = page["nextCursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        assert!(cursor.is_none(), "sort {sort} must terminate");
        assert_eq!(seen.len(), 5);
        let mut unique = seen.clone();
        unique.sort();
        unique.dedup();
        assert_eq!(unique.len(), 5);
    }

    // Tag filters narrow the same ordering and reject unknown tags.
    let bug_page = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("bug"),
        None,
        Some(2),
        None,
    ));
    assert_eq!(thread_ids(&bug_page), vec![t1.clone(), t6.clone()]);
    let bug_cursor = bug_page["nextCursor"].as_str().unwrap().to_owned();
    let bug_next = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("bug"),
        None,
        Some(2),
        Some(&bug_cursor),
    ));
    assert_eq!(thread_ids(&bug_next), vec![t4.clone()]);
    assert_eq!(bug_next["nextCursor"], Value::Null);
    let help_list = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("help"),
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&help_list), vec![t2.clone(), t5.clone()]);
    let empty = port.send(forum_list_page(
        "forum-member",
        "help",
        Some("question"),
        None,
        None,
        None,
    ));
    assert_eq!(empty["threads"], json!([]));
    assert_eq!(empty["nextCursor"], Value::Null);
    port.reject(
        forum_list_page("forum-member", "help", Some("missing"), None, None, None),
        "invalid",
    );

    // A cursor is bound to its channel, sort, and tag filter.
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("help"),
            None,
            Some(2),
            Some(&bug_cursor),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            None,
            None,
            Some(2),
            Some(&bug_cursor),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("bug"),
            Some("created"),
            Some(2),
            Some(&bug_cursor),
        ),
        "invalid",
    );
    let tampered = bug_cursor.replace("68656c70", "68656c6c");
    assert_ne!(tampered, bug_cursor);
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("bug"),
            None,
            Some(2),
            Some(&tampered),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page(
            "forum-member",
            "help",
            Some("bug"),
            None,
            Some(2),
            Some("vfc1.00"),
        ),
        "invalid",
    );
    port.reject(
        forum_list_page("forum-member", "help", None, None, Some(0), None),
        "invalid",
    );
    port.reject(
        forum_list_page("forum-member", "help", None, None, Some(51), None),
        "invalid",
    );
    port.reject(
        forum_list_page("forum-member", "help", None, Some("oldest"), None, None),
        "invalid",
    );

    // Archived threads stay readable by exact detail. Only moderators can
    // discover them with the archived list filter; ordinary members remain
    // denied, and cursors cannot cross the open/archive boundary.
    let archived_detail = port.send(forum_thread("forum-member", &t3));
    assert_eq!(archived_detail["thread"]["id"], t3);
    assert_eq!(archived_detail["thread"]["archived"], true);
    let archived_list = port.send(forum_list_archived("forum-owner", "help", true, None, None));
    assert_eq!(thread_ids(&archived_list), vec![t3.clone()]);
    assert_eq!(archived_list["threads"][0]["thread"]["archived"], true);
    port.reject(
        forum_list_archived("forum-member", "help", true, None, None),
        "denied",
    );
    let open_cursor = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        None,
        Some(1),
        None,
    ));
    let open_cursor = open_cursor["nextCursor"].as_str().unwrap().to_owned();
    port.reject(
        forum_list_archived("forum-owner", "help", true, Some(1), Some(&open_cursor)),
        "invalid",
    );
    // Cursors issued before the flags byte are still accepted for open
    // public lists and produce the same page as the current encoding.
    let current_second = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        None,
        Some(1),
        Some(&open_cursor),
    ));
    let legacy_open = legacy_forum_cursor(&open_cursor);
    let legacy_second = port.send(forum_list_page(
        "forum-member",
        "help",
        None,
        None,
        Some(1),
        Some(&legacy_open),
    ));
    assert_eq!(legacy_second, current_second);
    port.reject(
        forum_list_archived("forum-owner", "help", true, Some(1), Some(&legacy_open)),
        "invalid",
    );
    port.reject(forum_list("forum-member", "general"), "denied");
    port.reject(forum_thread("forum-member", "thread-0"), "invalid");
    port.reject(forum_thread("forum-member", "thread-999"), "not_found");
    assert_eq!(counter_next(&fixture.database()), 15);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_restart_generation_and_binding_enforcement() {
    // These requests are repeated exactly later, so each keeps one nonce.
    let (restart_post, restart_reply, restart_pin) = (test_nonce(), test_nonce(), test_nonce());
    let mut fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "forum-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "forum-member", Some(0)))["revision"] == 1);

    // Grant the member the administrator bit at generation 1.
    let roles = json!({
        "op":"replace_roles","session":hash("forum-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"admin","name":"Admin","position":1,"color":null,"hoist":false,"permissions":"8"}
        ],
        "assignments":[{"member":member,"generation":1,"roleIds":["admin"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));
    let tags = forum_tags(&[("bug", "Bug", false, false)]);
    assert_eq!(
        port.send(replace_channels(
            "forum-owner",
            1,
            forum_channels("Persistence guidelines.", tags.clone())
        )),
        json!({"ok":true,"revision":2})
    );

    // Administrator status does not extend to owner-only channel metadata.
    port.reject(
        replace_channels(
            "forum-member",
            2,
            forum_channels("Administrator edited.", tags),
        ),
        "denied",
    );

    let created = port.send(forum_post(
        "forum-member",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    assert_eq!(created["thread"]["id"], "thread-1");
    assert_eq!(created["starter"]["id"], "fmsg-2");
    let reply = port.send(forum_reply(
        "forum-member",
        "thread-1",
        &restart_reply,
        "Persisted reply body.",
    ));
    assert_eq!(reply["message"]["id"], "fmsg-3");
    let pinned = port.send(forum_update(
        "forum-member",
        "thread-1",
        &restart_pin,
        Some(true),
        None,
        None,
    ));
    assert_eq!(pinned["thread"]["pinned"], true);
    assert_eq!(counter_next(&fixture.database()), 4);
    let detail = port.send(forum_thread("forum-member", "thread-1"));
    assert_eq!(
        detail["messages"],
        json!([created["starter"], reply["message"]])
    );

    // Worker replacement with MongoDB still running loses grants but not
    // durable forum state, nonces, audit/outbox rows, or the counter fence.
    drop(port);
    let mut port = Port::start(&fixture);
    port.reject(forum_thread("forum-member", "thread-1"), "unauthorized");
    port.reject(forum_list("forum-member", "help"), "unauthorized");
    assert!(port.send(proof(&owner, "forum-owner-restart", None))["active"] == true);
    assert!(port.send(proof(&member, "forum-member-restart", None))["active"] == true);
    assert_eq!(
        port.send(forum_thread("forum-member-restart", "thread-1")),
        detail
    );
    let post_replay = port.send(forum_post(
        "forum-member-restart",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    assert_eq!(post_replay["replay"], true);
    assert_eq!(post_replay["thread"], created["thread"]);
    assert_eq!(post_replay["starter"], created["starter"]);
    let reply_replay = port.send(forum_reply(
        "forum-member-restart",
        "thread-1",
        &restart_reply,
        "Persisted reply body.",
    ));
    assert_eq!(reply_replay["replay"], true);
    assert_eq!(reply_replay["message"], reply["message"]);
    let pin_replay = port.send(forum_update(
        "forum-member-restart",
        "thread-1",
        &restart_pin,
        Some(true),
        None,
        None,
    ));
    assert_eq!(pin_replay["replay"], true);
    assert_eq!(pin_replay["thread"], pinned["thread"]);
    assert_eq!(counter_next(&fixture.database()), 4);
    let fresh_reply = port.send(forum_reply(
        "forum-member-restart",
        "thread-1",
        &test_nonce(),
        "After worker restart.",
    ));
    assert_eq!(fresh_reply["message"]["id"], "fmsg-5");
    assert_eq!(counter_next(&fixture.database()), 5);

    // A deliberate mongod crash and restart recovers the committed state.
    drop(port);
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    assert_counts(
        &db,
        &[
            ("forum_threads", 1),
            ("forum_messages", 3),
            ("forum_nonces", 4),
            ("outbox", 4),
        ],
    );
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "forum-owner-crash", None))["active"] == true);
    assert!(port.send(proof(&member, "forum-member-crash", None))["active"] == true);
    let recovered = port.send(forum_thread("forum-member-crash", "thread-1"));
    assert_eq!(recovered["thread"]["pinned"], true);
    assert_eq!(recovered["messages"].as_array().unwrap().len(), 3);
    assert_eq!(recovered["messages"][0], created["starter"]);
    assert_eq!(recovered["messages"][1], reply["message"]);
    assert_eq!(recovered["messages"][2], fresh_reply["message"]);
    let crash_replay = port.send(forum_post(
        "forum-member-crash",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    assert_eq!(crash_replay["replay"], true);
    assert_eq!(crash_replay["thread"], created["thread"]);
    let directory = port.send(json!({"op":"channels","session":hash("forum-member-crash")}));
    let help = directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(help["forum"]["guidelines"], "Persistence guidelines.");
    assert_eq!(help["canSend"], false);
    assert_eq!(help["canPost"], true);
    assert!(help.get("latestMessageId").is_none());
    assert_eq!(counter_next(&fixture.database()), 5);

    // Departure advances the generation and revokes the old session. The
    // administrator role was bound to generation 1, so the rejoined member
    // is an ordinary member who can no longer perform lifecycle actions.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("forum-member-crash")}))["ok"],
        true
    );
    port.reject(forum_list("forum-member-crash", "help"), "unauthorized");
    port.reject(
        forum_thread("forum-member-crash", "thread-1"),
        "unauthorized",
    );
    port.reject(
        forum_reply("forum-member-crash", "thread-1", &test_nonce(), "Denied."),
        "unauthorized",
    );
    port.reject(
        forum_update(
            "forum-member-crash",
            "thread-1",
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "unauthorized",
    );
    assert_eq!(
        port.send(proof(&member, "forum-member-departed", None)),
        json!({"ok":true,"active":false,"member":member,"revision":2})
    );
    assert!(port.send(proof(&member, "forum-member-rejoin", Some(2)))["revision"] == 3);
    port.reject(
        forum_update(
            "forum-member-rejoin",
            "thread-1",
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "denied",
    );
    assert_eq!(
        port.send(forum_thread("forum-member-rejoin", "thread-1"))["messages"],
        recovered["messages"]
    );
    let rejoin_replay = port.send(forum_post(
        "forum-member-rejoin",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    assert_eq!(rejoin_replay["replay"], true);
    assert_eq!(rejoin_replay["thread"], created["thread"]);
    assert_eq!(counter_next(&fixture.database()), 5);

    // A grant is not authority by itself: removing the persisted canonical
    // Discord binding invalidates reads, writes, lifecycle, and replay.
    db.collection::<Document>("members")
        .update_one(
            doc! {"_id": member_key(&member)},
            doc! {"$unset": {"discord_id": ""}},
        )
        .run()
        .checked();
    port.reject(forum_list("forum-member-rejoin", "help"), "unauthorized");
    port.reject(
        forum_thread("forum-member-rejoin", "thread-1"),
        "unauthorized",
    );
    port.reject(
        forum_reply("forum-member-rejoin", "thread-1", &test_nonce(), "Denied."),
        "unauthorized",
    );
    port.reject(
        forum_update(
            "forum-member-rejoin",
            "thread-1",
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "unauthorized",
    );
    port.reject(
        forum_post(
            "forum-member-rejoin",
            "help",
            &restart_post,
            "Persisted post",
            &["bug"],
            "Persisted starter body.",
        ),
        "unauthorized",
    );
    assert!(port.send(proof(&member, "forum-member-restore", None))["active"] == true);
    assert_eq!(
        port.send(forum_thread("forum-member-rejoin", "thread-1"))["thread"]["id"],
        "thread-1"
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn denied_operations_do_not_report_an_invalid_session() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&owner, "deny-owner", Some(0)))["revision"],
        1
    );
    assert_eq!(
        port.send(proof(&member, "deny-member", Some(0)))["revision"],
        1
    );

    port.reject(json!({"op":"leave","session":hash("deny-owner")}), "denied");
    port.reject(
        json!({"op":"consent_ownership","session":hash("deny-member"),"revision":7}),
        "denied",
    );
    for seed in ["deny-owner", "deny-member"] {
        assert_eq!(
            port.send(json!({"op":"auth","session":hash(seed)}))["active"],
            true
        );
    }
    assert_counts(
        &fixture.database(),
        &[("ownership_consents", 0), ("audit", 2)],
    );

    // A session that is no longer valid still answers unauthorized.
    let consent = |seed: &str| json!({"op":"consent_ownership","session":hash(seed),"revision":7});
    let mut other = Port::start(&fixture);
    assert_eq!(
        other.send(proof(&member, "deny-other", None))["active"],
        true
    );
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("deny-member")}))["ok"],
        true
    );
    other.reject(consent("deny-other"), "unauthorized");
    port.reject(consent("deny-unknown"), "unauthorized");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn voice_channels_are_listed_without_message_history() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&owner, "voice-owner", Some(0)))["revision"],
        1
    );
    assert_eq!(
        port.send(proof(&member, "voice-member", Some(0)))["revision"],
        1
    );
    let (view, history, connect) = (1_u64 << 10, 1_u64 << 16, 1_u64 << 20);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("voice-owner"),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
                "permissions":(68_608 | connect).to_string()}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok":true,"revision":1})
    );
    let channel = |id: &str, kind: &str, parent: Option<&str>, position: u16, deny: u64| {
        json!({"id":id,"name":id,"type":kind,"parentId":parent,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom",
            "overwrites":[{"type":"role","id":"everyone","generation":null,
                "allow":"0","deny":deny.to_string()}]})
    };
    let channels = json!([
        channel("general", "text", None, 0, 0),
        channel("lounge", "category", None, 1, 0),
        channel("voice", "voice", Some("lounge"), 2, history),
        channel("muted", "voice", Some("lounge"), 3, history | connect),
        channel("private", "category", None, 4, 0),
        channel("hidden", "voice", Some("private"), 5, view),
        channel("unread", "text", Some("private"), 6, history)
    ]);
    assert_eq!(
        port.send(replace_channels("voice-owner", 1, channels)),
        json!({"ok":true,"revision":2})
    );
    let directory = port.send(json!({"op":"channels","session":hash("voice-member")}));
    let channels = directory["channels"].as_array().unwrap();
    let ids = channels
        .iter()
        .map(|channel| channel["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["general", "lounge", "voice", "muted"]);
    assert_eq!(channels[2]["canConnect"], true);
    assert_eq!(channels[3]["canConnect"], false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn voice_admission_checks_one_snapshot() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let (owner, speaker, listener) = (id('a'), id('b'), id('c'));
    let mut port = Port::start(&fixture);
    // Moderation goes through a second worker. The first one keeps its
    // in-memory session, so only durable state can deny it.
    let mut other = Port::start(&fixture);
    for (member, seed) in [
        (&owner, "va-owner"),
        (&speaker, "va-speaker"),
        (&listener, "va-listener"),
    ] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(
        other.send(proof(&owner, "va-moderator", None))["active"],
        true
    );

    let (view, connect, speak) = (1_u64 << 10, 1_u64 << 20, 1_u64 << 21);
    let role = |id: &str, position: u16, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let replace_roles = |revision: i64, speakers: Value| {
        json!({
            "op":"replace_roles","session":hash("va-owner"),"revision":revision,
            "roles":[role("everyone", 0, 68_608 | connect), role("speakers", 1, speak)],
            "assignments":speakers,"channels":[{"id":"general","overwrites":[]}]
        })
    };
    assert_eq!(
        port.send(replace_roles(
            0,
            json!([{"member":speaker,"generation":1,"roleIds":["speakers"]}])
        )),
        json!({"ok":true,"revision":1})
    );
    let channel = |id: &str, kind: &str, position: u16, deny: u64| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom",
            "overwrites":[{"type":"role","id":"everyone","generation":null,
                "allow":"0","deny":deny.to_string()}]})
    };
    let catalog = |deny: u64| {
        json!([
            channel("general", "text", 0, 0),
            channel("lounge", "category", 1, 0),
            channel("voice", "voice", 2, deny),
            channel("hidden", "voice", 3, view)
        ])
    };
    assert_eq!(
        port.send(replace_channels("va-owner", 1, catalog(0))),
        json!({"ok":true,"revision":2})
    );

    let admit = |seed: &str, channel: &str, seat: &str| json!({"op":"voice_admit","session":hash(seed),"channel":channel,"seat":seat});
    let allowed = |port: &mut Port, seed: &str, member: &str, generation: i64, seat: &str| {
        let mut reply = port.send(admit(seed, "voice", seat));
        let expires = reply["expires"].take().as_i64().unwrap();
        let remaining = expires - DateTime::now().timestamp_millis();
        assert!((1..=900_000).contains(&remaining));
        assert_eq!(
            reply,
            json!({"ok":true,"member":member,"generation":generation,
                "channel":"voice","seat":seat,"expires":null})
        );
    };
    allowed(&mut port, "va-speaker", &speaker, 1, "publish");
    allowed(&mut port, "va-speaker", &speaker, 1, "listen");
    allowed(&mut port, "va-listener", &listener, 1, "listen");

    // SPEAK is separate from CONNECT, and a denial keeps the session.
    port.reject(admit("va-listener", "voice", "publish"), "denied");
    port.reject(admit("va-listener", "hidden", "listen"), "denied");
    allowed(&mut port, "va-listener", &listener, 1, "listen");
    // The owner bypasses a channel deny, but never the channel kind.
    assert_eq!(
        port.send(admit("va-owner", "hidden", "publish"))["generation"],
        1
    );
    for (seed, channel) in [
        ("va-owner", "general"),
        ("va-owner", "lounge"),
        ("va-owner", "missing"),
        ("va-speaker", "general"),
    ] {
        port.reject(admit(seed, channel, "listen"), "denied");
    }
    port.reject(admit("va-speaker", "bad/id", "listen"), "invalid");
    port.reject(admit("va-speaker", "voice", "speak"), "invalid");
    port.reject(admit("va-unknown", "voice", "listen"), "unauthorized");

    // Ownership that names another generation of the same member does not give
    // this one the owner's bypass.
    let db = fixture.database();
    let ownership = db.collection::<Document>("ownership");
    let bind_owner = |generation: i64| {
        let result = ownership
            .update_one(
                doc! {"_id": key(), "member": &owner},
                doc! {"$set": {"generation": generation}},
            )
            .run()
            .checked();
        assert_eq!(result.modified_count, 1);
    };
    bind_owner(2);
    port.reject(admit("va-owner", "voice", "listen"), "denied");
    port.reject(admit("va-owner", "hidden", "publish"), "denied");
    bind_owner(1);
    allowed(&mut port, "va-owner", &owner, 1, "publish");

    // A channel deny and a removed role apply to the next admission.
    assert_eq!(
        port.send(replace_channels("va-owner", 2, catalog(connect))),
        json!({"ok":true,"revision":3})
    );
    port.reject(admit("va-listener", "voice", "listen"), "denied");
    assert_eq!(
        port.send(replace_channels("va-owner", 3, catalog(0))),
        json!({"ok":true,"revision":4})
    );
    allowed(&mut port, "va-speaker", &speaker, 1, "publish");
    assert_eq!(
        port.send(replace_roles(4, json!([]))),
        json!({"ok":true,"revision":5})
    );
    port.reject(admit("va-speaker", "voice", "publish"), "denied");
    allowed(&mut port, "va-speaker", &speaker, 1, "listen");

    // A timeout committed elsewhere denies a session this worker still holds.
    assert_eq!(
        other.send(apply_timeout("va-moderator", &listener, 1, 600, "va-t"))["ok"],
        true
    );
    port.reject(admit("va-listener", "voice", "listen"), "unauthorized");

    // A kick ends generation 1. A rejoin does not revive its old session, and
    // the new session is admitted under the new generation.
    assert_eq!(
        other.send(kick("va-moderator", &speaker, 1, "va-k"))["revision"],
        2
    );
    port.reject(admit("va-speaker", "voice", "listen"), "unauthorized");
    assert_eq!(
        other.send(proof(&speaker, "va-rejoined", Some(2)))["revision"],
        3
    );
    port.reject(admit("va-speaker", "voice", "listen"), "unauthorized");
    allowed(&mut other, "va-rejoined", &speaker, 3, "listen");
}
