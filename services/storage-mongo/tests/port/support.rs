//! The worker process, request builders and checks that several tests share.
use super::fixture::{key, Checked, Fixture, COMMUNITY, ORIGIN};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    sync::{Client, Database},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

pub struct Port(pub Child);

pub fn command(host: &Fixture) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_intercord-mongo"));
    cmd.env_clear();
    host.configure(&mut cmd);
    cmd
}

#[track_caller]
pub fn check(host: &Fixture, expected: bool) {
    let output = command(host).arg("--check").output().unwrap();
    assert_eq!(output.status.success(), expected);
    assert!(output.stdout.is_empty());
    // The one thing it explains is an upgrade that is missing or too new.
    let explained = matches!(output.status.code(), Some(3 | 4));
    let errors = String::from_utf8(output.stderr).unwrap();
    assert_eq!(errors.lines().count(), usize::from(explained), "{errors}");
}

/// What `--check` says about settings that clients refuse.
pub fn settings_complaint(host: &Fixture) {
    let output = command(host).arg("--check").output().unwrap();
    assert!(!output.status.success() && output.stdout.is_empty());
    let said = String::from_utf8(output.stderr).unwrap();
    assert!(said.contains("name, description, icon"), "{said}");
    assert_eq!(said.lines().count(), 1, "{said}");
}

/// What `--check` recommends for a database that passes.
pub fn advice(host: &Fixture) -> String {
    let output = command(host).arg("--check").output().unwrap();
    assert!(output.status.success() && output.stdout.is_empty());
    String::from_utf8(output.stderr).unwrap()
}

impl Port {
    pub fn start(host: &Fixture) -> Self {
        Self::start_configured(command(host), 8_388_608, 4)
    }

    pub fn spawn(mut cmd: Command) -> Self {
        Self(
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        )
    }

    pub fn start_configured(cmd: Command, max_file_bytes: usize, max_files: usize) -> Self {
        let mut worker = Self::spawn(cmd);
        let mut ping = worker.send(json!({"op":"ping"}));
        // Missing until `--upgrade` has filled the word index. search.rs tests it.
        let search = ping.as_object_mut().unwrap().remove("messageSearch");
        assert!(search.is_none_or(|version| version == 1));
        // One literal cannot hold them all.
        for feature in ["allowedMentions", "voicePictures"] {
            let known = ping.as_object_mut().unwrap().remove(feature);
            assert_eq!(known, Some(json!(1)), "{feature}");
        }
        // Missing until `--upgrade` allows stages. stage.rs tests it.
        let stages = ping.as_object_mut().unwrap().remove("stageChannels");
        assert!(stages.is_none_or(|version| version == 1));
        // The same for the step that lets threads close. thread_archive.rs tests it.
        let archive = ping["textThreads"]
            .as_object_mut()
            .unwrap()
            .remove("autoArchive");
        assert!(archive.is_none_or(|version| version == 1));
        assert!(
            ping == json!({
                "ok":true,"origin":ORIGIN,"communityId":COMMUNITY,"direct":true,
                "historyPagination":1, "deadlines":1, "profiles":1, "invites":1, "messageAttachments":1, "attachmentDimensions":1,
                "forumPagination":1, "memberDirectory":1, "messageActions":1, "messageReactions":1,
                "messagePins":1, "messageMentions":1, "mentionCounts":1, "messageWindow":1, "messagePolls":1, "linkPreviews":1, "discordMentions":1,
                "readState":1, "textThreads":{"version":1,"private":1,"rights":1,"messages":1}, "auditLog":1, "autoModeration":1, "typing":1, "communityIcon":1, "roleIcons":1, "customEmoji":1, "expressions":1, "stickers":1, "messageStickers":1, "communityBanner":1, "memberRoles":{"version":1},
                "discordApi":{"version":1,"guildId":super::discord_guild::id(COMMUNITY)},
                "onboarding":1, "bots":1,
                "attachmentLimits":{"version":1,"maxFileBytes":max_file_bytes,"maxFilesPerMessage":max_files}
            })
        );
        let mut settings = worker.send(json!({"op":"settings"}));
        // Null, or the picture that the test has set.
        assert!(settings.as_object_mut().unwrap().remove("icon").is_some());
        assert!(
            settings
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

    pub fn send_bytes(&mut self, body: &[u8]) -> Value {
        serde_json::from_slice(&self.send_raw(body)).unwrap()
    }

    pub fn send_raw(&mut self, body: &[u8]) -> Vec<u8> {
        let input = self.0.stdin.as_mut().unwrap();
        input.write_all(&(body.len() as u32).to_be_bytes()).unwrap();
        input.write_all(body).unwrap();
        input.flush().unwrap();
        let output = self.0.stdout.as_mut().unwrap();
        let mut header = [0; 4];
        output.read_exact(&mut header).unwrap();
        let n = u32::from_be_bytes(header);
        assert!((1..=12 * 1024 * 1024).contains(&n));
        let mut bytes = vec![0; n as usize];
        output.read_exact(&mut bytes).unwrap();
        bytes
    }

    pub fn send(&mut self, message: Value) -> Value {
        let body = serde_json::to_vec(&message).unwrap();
        self.send_bytes(&body)
    }

    pub fn reject(&mut self, request: Value, expected: &str) {
        if expected == "rate_limited" {
            self.limited(request);
            return;
        }
        let expected = match expected.strip_prefix("unauthorized: ") {
            Some(why) => json!({"ok":false,"error":"unauthorized","because":why}),
            None => json!({"ok":false,"error":expected}),
        };
        assert_eq!(self.send(request.clone()), expected, "request: {request}");
    }

    /// The wait in milliseconds of a refused write, and whether slowmode is
    /// the reason.
    pub fn limited(&mut self, request: Value) -> (i64, bool) {
        let reply = self.send(request);
        rate_limited(&reply).unwrap_or_else(|| panic!("not a refused write: {reply}"))
    }
}

/// The wait and reason, if this is exactly the reply to a refused write.
pub fn rate_limited(reply: &Value) -> Option<(i64, bool)> {
    let wait = reply["retryAfterMs"].as_i64()?;
    let slowmode = reply["slowmode"].as_bool()?;
    let expected = json!({"ok":false,"error":"rate_limited","retryAfterMs":wait,
        "slowmode":slowmode});
    ((1..=21_600_000).contains(&wait) && *reply == expected).then_some((wait, slowmode))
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

/// Send a command that has this much time, and measure how long it took.
pub fn within(port: &mut Port, ms: u64, command: Value) -> (Value, Duration) {
    let started = Instant::now();
    let reply = port.send_bytes(format!(r#"{{"within_ms":{ms},"command":{command}}}"#).as_bytes());
    (reply, started.elapsed())
}

/// The time for a command that a test holds back and expects a decision from.
/// With the default of 4.75 s a slow machine can pass the deadline while the
/// commit is under way, also that of a refusal, and the answer is "unknown".
pub const HELD_MS: u64 = 30_000;

/// Give up on a command whose commit then takes effect after all.
pub fn undecided(fixture: &Fixture, port: &mut Port, command: Value) {
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands": ["commitTransaction"], "blockConnection": true, "blockTimeMS": 1_500},
    );
    let (reply, _) = within(port, 300, command);
    assert_eq!(reply["error"], "unknown", "{reply}");
}

pub fn hash(seed: &str) -> String {
    hex::encode(Sha256::digest(seed.as_bytes()))
}

pub fn test_nonce() -> String {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    format!(
        "test-nonce-{}",
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    )
}

pub fn canonical(member: &str) -> String {
    let digest = Sha256::digest(member.as_bytes());
    let raw = u64::from_be_bytes(digest[..8].try_into().unwrap());
    if raw == 0 {
        "1".to_owned()
    } else {
        raw.to_string()
    }
}

pub fn proof(member: &str, seed: &str, revision: Option<i64>) -> Value {
    proof_with_discord(member, seed, revision, &canonical(member))
}

pub fn proof_with_discord(
    member: &str,
    seed: &str,
    revision: Option<i64>,
    discord_id: &str,
) -> Value {
    let mut body = json!({"op":"resume","member":member,"discord_id":discord_id,
        "proof":hash(&format!("proof.{seed}")),
        "expires":DateTime::now().timestamp_millis()+115_000,"session":hash(seed)});
    if let Some(generation) = revision {
        body["op"] = json!("join");
        body["revision"] = json!(generation);
    }
    body
}

pub fn member_key(member: &str) -> Document {
    let mut id = key();
    id.insert("member", member);
    id
}

pub fn post(seed: &str, content: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":"general","nonce":"shared","content":content})
}

pub fn history(seed: &str) -> Value {
    json!({"op":"history","session":hash(seed),"channel":"general"})
}

pub fn apply_timeout(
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

pub fn kick(seed: &str, target: &str, target_generation: i64, request_id: &str) -> Value {
    json!({
        "op": "kick",
        "session": hash(seed),
        "target": target,
        "target_generation": target_generation,
        "request_id": request_id
    })
}

/// What a timeout leaves: the session and reading, but no message.
pub fn assert_read_only(port: &mut Port, seed: &str) {
    assert_eq!(port.send(history(seed))["ok"], true, "{seed} reads");
    let mut message = post(seed, "during a timeout");
    message["nonce"] = json!(test_nonce());
    port.reject(message, "denied");
}

pub fn observe_timeouts(seed: &str) -> Value {
    json!({"op": "timeouts", "session": hash(seed)})
}

pub fn history_page(seed: &str, before: Option<i64>) -> Value {
    let mut body = json!({"op":"history_page","session":hash(seed),"channel":"general"});
    if let Some(before) = before {
        body["before"] = json!(before);
    }
    body
}

pub fn forum_post(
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

pub fn forum_post_visibility(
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

pub fn forum_list(seed: &str, channel: &str) -> Value {
    json!({"op":"forum_list","session":hash(seed),"channel":channel})
}

pub fn forum_list_page(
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

pub fn forum_list_visibility(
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

pub fn forum_list_archived(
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

pub fn forum_thread(seed: &str, thread: &str) -> Value {
    json!({"op":"forum_thread","session":hash(seed),"thread":thread})
}

pub fn forum_thread_page(seed: &str, thread: &str, before: Option<i64>) -> Value {
    let mut body = json!({"op":"forum_thread_page","session":hash(seed),"thread":thread});
    if let Some(before) = before {
        body["before"] = json!(before);
    }
    body
}

pub fn forum_reply(seed: &str, thread: &str, nonce: &str, content: &str) -> Value {
    json!({"op":"forum_reply","session":hash(seed),"thread":thread,"nonce":nonce,
        "content":content})
}

pub fn forum_update(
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

pub fn attachment_upload(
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

/// The header of a PNG and nothing else, as base64.
pub fn png(width: u32, height: u32) -> String {
    let start = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR";
    let (width, height) = (width.to_be_bytes(), height.to_be_bytes());
    STANDARD.encode([&start[..], &width, &height, &[8, 6, 0, 0, 0, 0, 0, 0, 0]].concat())
}

pub fn attachment_get(seed: &str, attachment: &str) -> Value {
    json!({"op":"attachment_get","session":hash(seed),"attachment":attachment})
}

pub fn replace_channels(seed: &str, revision: i64, channels: Value) -> Value {
    json!({"op":"replace_channels","session":hash(seed),"revision":revision,
        "channels":channels})
}

pub fn forum_tags(entries: &[(&str, &str, bool, bool)]) -> Value {
    Value::Array(
        entries
            .iter()
            .map(|(id, name, required, restricted)| {
                json!({"id":id,"name":name,"required":required,"restricted":restricted})
            })
            .collect(),
    )
}

pub fn forum_channels(guidelines: &str, tags: Value) -> Value {
    json!([
        {"id":"general","name":"general","type":"text","parentId":null,
         "position":0,"topic":"Community chat","slowmode":0,"overwrites":[]},
        {"id":"help","name":"Help","type":"forum","parentId":null,
         "position":1,"topic":"Questions","slowmode":0,"overwrites":[],
         "forum":{"guidelines":guidelines,"tags":tags}}
    ])
}

pub fn thread_ids(list: &Value) -> Vec<String> {
    list["threads"]
        .as_array()
        .unwrap()
        .iter()
        .map(|thread| thread["thread"]["id"].as_str().unwrap().to_owned())
        .collect()
}

pub fn counter_next(db: &Database) -> i64 {
    db.collection::<Document>("chat_counters")
        .find_one(doc! {"_id": key()})
        .run()
        .checked()
        .unwrap()
        .get_i64("next")
        .unwrap()
}

/// The number of a thread or forum message ID.
pub fn number(id: &Value) -> i64 {
    let id = id.as_str().unwrap();
    let digits = id
        .strip_prefix("thread-")
        .or_else(|| id.strip_prefix("fmsg-"));
    digits.unwrap().parse().unwrap()
}

pub fn set_counter(db: &Database, community: &str, next: i64) {
    let changed = db
        .collection::<Document>("chat_counters")
        .update_one(
            doc! {"_id.community": community},
            doc! {"$set": {"next": next}},
        )
        .run()
        .checked();
    assert_eq!(changed.matched_count, 1);
}

/// Gives a thread or forum message the number that a worker which counts from
/// one would have stored, in every row and receipt that names it.
pub fn renumber(db: &Database, community: &str, from: i64, to: i64) {
    let mut changed = 0;
    for name in [
        "forum_threads",
        "forum_messages",
        "forum_nonces",
        "audit",
        "outbox",
    ] {
        let rows = db.collection::<Document>(name);
        let found = rows.find(doc! {"_id.community": community}).run().checked();
        for row in found.map(Checked::checked).collect::<Vec<_>>() {
            let id = row.get_document("_id").unwrap().clone();
            let old = Bson::Document(row).into_canonical_extjson().to_string();
            let mut new = old.clone();
            for form in ["thread-#", "fmsg-#", "\"$numberLong\":\"#\""] {
                let [from, to] = [from, to].map(|n| form.replace('#', &n.to_string()));
                new = new.replace(&from, &to);
            }
            if new == old {
                continue;
            }
            let new = Bson::try_from(serde_json::from_str::<Value>(&new).unwrap()).unwrap();
            rows.delete_one(doc! {"_id": id}).run().checked();
            rows.insert_one(new.as_document().unwrap()).run().checked();
            changed += 1;
        }
    }
    assert!(changed >= 4, "a write has at least four rows: {changed}");
}

pub fn assert_counts(db: &Database, expected: &[(&str, u64)]) {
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

pub fn persisted(db: &Database, posts: u64) {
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

pub fn role_replace(session: &str, revision: i64, assignments: Value, overwrites: Value) -> Value {
    json!({"op":"replace_roles","session":hash(session),"revision":revision,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"66560"},
            {"id":"writer","name":"Writer","position":1,"color":null,"hoist":false,"permissions":"34816"}],
        "assignments":assignments,
        "channels":[{"id":"general","overwrites":overwrites}]})
}

/// The worker's own account may not pause commits or read server counters.
/// Sign in with the fixture's replica set key instead.
pub fn server_admin(fixture: &Fixture) -> Database {
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let key = fs::read_to_string(fixture.dir.join("key")).unwrap();
    let (_, host) = uri.split_once('@').unwrap();
    let (socket, _) = host.split_once('/').unwrap();
    Client::with_uri_str(format!(
        "mongodb://__system:{key}@{socket}/admin?authSource=local&directConnection=true"
    ))
    .checked()
    .database("admin")
}

fn aborted_transactions(admin: &Database) -> i64 {
    let status = admin.run_command(doc! {"serverStatus": 1}).run().checked();
    let transactions = status.get_document("transactions").unwrap();
    transactions.get_i64("totalAborted").unwrap()
}

/// Hold the next commit open, let `first` reach it, then send `second`. Returns
/// both replies and whether the second met the open transaction. The server
/// must run with `enableTestCommands`.
pub fn while_committing(
    admin: &Database,
    (left, first): (&mut Port, Value),
    (right, second): (&mut Port, Value),
) -> (Value, Value, bool) {
    let pause = admin
        .run_command(doc! {
            "configureFailPoint": "failCommand", "mode": {"times": 1},
            "data": {"failCommands": ["commitTransaction"],
                "blockConnection": true, "blockTimeMS": 3_000}
        })
        .run()
        .checked();
    let entered = pause.get("count").map_or(0, |n| {
        n.as_i64()
            .or_else(|| n.as_i32().map(i64::from))
            .expect("failpoint count")
    });
    std::thread::scope(|scope| {
        let holding = scope.spawn(|| within(left, HELD_MS, first).0);
        // Every write of the first command is done and its commit is waiting.
        admin
            .run_command(doc! {"waitForFailPoint": "failCommand",
            "timesEntered": entered + 1, "maxTimeMS": 20_000})
            .run()
            .checked();
        let before = aborted_transactions(admin);
        let running = scope.spawn(|| within(right, HELD_MS, second).0);
        // Nothing else runs on this server, so an aborted transaction is the
        // second command meeting the open one.
        let mut met = false;
        while !met && !running.is_finished() && !holding.is_finished() {
            met = aborted_transactions(admin) > before;
            std::thread::sleep(Duration::from_millis(5));
        }
        (holding.join().unwrap(), running.join().unwrap(), met)
    })
}
