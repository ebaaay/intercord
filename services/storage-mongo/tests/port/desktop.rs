//! Opt-in Linux integration. Only checked control messages cross the pipes.
//! In particular, Node never receives the Mongo URI or worker environment.
use super::{key, persisted, Checked, Fixture, ORIGIN};
use mongodb::{
    bson::{doc, DateTime, Document, RawDocumentBuf},
    sync::Database,
};
use std::{
    collections::BTreeMap,
    env,
    io::{self, BufRead, Read, Write},
    os::{fd::OwnedFd, unix::net::UnixStream},
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");
const TESTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port");

#[path = "sign_in.rs"]
mod sign_in;
#[path = "supervisor.rs"]
mod supervisor;

pub(super) struct Service {
    child: Child,
    output: UnixStream,
}

impl Service {
    pub(super) fn start(mut command: Command, home: &Path) -> Self {
        let (output, writer) = UnixStream::pair().unwrap();
        // The re-executed test runner writes its own status to stdout.
        if command.get_program() == "node" {
            command.stdout(OwnedFd::from(writer)).stderr(Stdio::null());
        } else {
            command.stdout(Stdio::null()).stderr(OwnedFd::from(writer));
        }
        let child = command
            .env("PATH", env::var_os("PATH").unwrap())
            .env("HOME", home)
            .env("LANG", "C.UTF-8")
            .stdin(Stdio::piped())
            .spawn()
            .expect("service startup failed");
        Self { child, output }
    }

    pub(super) fn send(&mut self, line: &str) {
        writeln!(self.child.stdin.as_mut().unwrap(), "{line}").expect("control pipe failed");
    }

    pub(super) fn expect(&mut self, message: &str, seconds: u64) {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        let mut said = Vec::new();
        for expected in message.bytes() {
            let byte = self.byte(deadline);
            said.extend(byte);
            if byte != Some(expected) {
                // The rest of the line says where the script failed.
                let soon = Instant::now() + Duration::from_secs(1);
                while said.last() != Some(&b'\n') && said.len() < 200 {
                    let Some(byte) = self.byte(soon) else { break };
                    said.push(byte);
                }
                let said = String::from_utf8_lossy(&said);
                let phase = message.trim();
                panic!("failed phase: {phase}, it said {said:?}");
            }
        }
    }

    fn byte(&mut self, deadline: Instant) -> Option<u8> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let mut byte = [0];
        self.output.set_read_timeout(Some(remaining)).ok()?;
        self.output.read_exact(&mut byte).ok()?;
        Some(byte[0])
    }

    fn gateway_port(&mut self) -> u16 {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut frame = [0; 12];
        for byte in &mut frame {
            *byte = self.byte(deadline).expect("gateway readiness failed");
        }
        parse_ready(&frame).expect("invalid gateway readiness")
    }

    fn shutdown(&mut self) -> bool {
        if let Some(mut input) = self.child.stdin.take() {
            let _ = input.write_all(b"stop\n");
        }
        self.wait_for_exit(15)
    }

    fn wait_for_exit(&mut self, seconds: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        false
    }

    pub(super) fn finish(mut self) {
        assert!(self.shutdown(), "service shutdown failed");
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        if self.child.stdin.is_some() && self.shutdown() {
            return;
        }
        let _ = self.child.kill();
        self.wait_for_exit(2);
    }
}

fn parse_ready(frame: &[u8; 12]) -> Option<u16> {
    let digits = frame.strip_prefix(b"ready ")?.strip_suffix(b"\n")?;
    if !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(digits)
        .ok()?
        .parse()
        .ok()
        .filter(|&n| n != 0)
}

#[test]
fn readiness_frame() {
    assert_eq!(parse_ready(b"ready 00001\n"), Some(1));
    assert_eq!(parse_ready(b"ready 65535\n"), Some(65535));
    for bad in [
        b"ready 00000\n",
        b"ready 65536\n",
        b"ready +1234\n",
        b"ready 123456",
        b"error 12345\n",
    ] {
        assert_eq!(parse_ready(bad), None);
    }
}

fn runner(mode: &str) -> Command {
    let mut cmd = Command::new(env::current_exe().unwrap());
    cmd.env_clear()
        .current_dir(ROOT)
        .args(["--ignored", "--exact", "desktop::supervisor::gateway"])
        .env("INTERCORD_TEST_RUNNER", mode);
    cmd
}

#[test]
#[ignore = "Linux subreaper regression with a separate worker session"]
fn forced_cleanup() {
    let mut service = Service::start(runner("cleanup"), Path::new(ROOT));
    service.expect("spawned\n", 5);
    service.finish();
}

/// The real gateway with the real worker, and the port it listens on.
pub(super) fn gateway(host: &Fixture) -> (Service, u16) {
    gateway_at(host, ORIGIN, "https://id.intercord.test")
}

/// As `gateway`, with another limit for the size of a file.
pub(super) fn gateway_with(host: &Fixture, max_file_bytes: &str) -> (Service, u16) {
    start_gateway(host, ORIGIN, "https://id.intercord.test", max_file_bytes)
}

fn gateway_at(host: &Fixture, origin: &str, issuer: &str) -> (Service, u16) {
    start_gateway(host, origin, issuer, "1048576")
}

fn process_ids(service: &mut Service, host: &Fixture) -> [u32; 3] {
    let deadline = Instant::now() + Duration::from_secs(5);
    let line: Vec<_> = (0..32)
        .map(|_| {
            service
                .byte(deadline)
                .expect("missing gateway and worker process IDs")
        })
        .take_while(|&byte| byte != b'\n')
        .collect();
    let (gateway, worker) = std::str::from_utf8(&line).unwrap().split_once(' ').unwrap();
    // Confirm MongoDB is answering on the fixture's socket as well.
    assert!(host
        .database()
        .run_command(doc! {"hello": 1})
        .run()
        .checked()
        .get_bool("isWritablePrimary")
        .unwrap());
    [
        gateway.parse().unwrap(),
        worker.parse().unwrap(),
        host.process_id(),
    ]
}

pub(super) fn gateway_keys(host: &Fixture, public_key: &[u8]) {
    use std::{fs, os::unix::fs::PermissionsExt};

    fs::write(host.dir.join("public"), public_key).unwrap();
    let admission = host.dir.join("admission");
    let mut key = [0; 32];
    getrandom::fill(&mut key).unwrap();
    fs::write(&admission, key).unwrap();
    fs::set_permissions(admission, fs::Permissions::from_mode(0o400)).unwrap();
}

// Invoked only by the client harness, never by the regular port test set.
fn client_harness(public_key: &Path) {
    use std::fs;

    let mut host = Fixture::create();
    let neighbour = "https://garden.intercord.test";
    let second = super::two_communities::SECOND;
    let both = env::var_os("INTERCORD_HARNESS_TWO_COMMUNITIES").is_some();
    if both {
        assert!(host.open_at(neighbour, second, "Fixture Garden"));
    }
    gateway_keys(&host, &fs::read(public_key).unwrap());
    if let Some(voice) = env::var_os("INTERCORD_HARNESS_VOICE") {
        // The voice service was started with the public half of this one.
        let admission = host.dir.join("admission");
        fs::remove_file(&admission).unwrap();
        fs::copy(Path::new(&voice).join("admission"), admission).unwrap();
    }
    let scopes = [(ORIGIN, super::COMMUNITY), (neighbour, second)];
    let launch = |host: &Fixture, previous: &[[u32; 3]]| {
        let (mut services, mut ports, mut processes) = (Vec::new(), Vec::new(), Vec::new());
        for (index, (origin, community)) in
            scopes.into_iter().take(1 + usize::from(both)).enumerate()
        {
            let (mut service, port) = start_gateway_with(
                host,
                origin,
                "https://id.intercord.test",
                "1048576",
                true,
                community,
            );
            let pids = process_ids(&mut service, host);
            if let Some(old) = previous.get(index) {
                assert_restarted(*old, pids);
            }
            services.push(service);
            ports.push(port.to_string());
            processes.push(pids);
        }
        println!("harness-gateway {}", ports.join(" "));
        (services, processes)
    };
    let (mut services, mut processes) = launch(&host, &[]);
    for line in io::stdin().lock().lines() {
        match line.unwrap().as_str() {
            "moderation-audit" => moderation_audit(&host.database()),
            "audit-log" => audit_log(&host.database()),
            command if command.starts_with("collections-with ") => {
                let text = command.trim_start_matches("collections-with ");
                collections_with(&host.database(), text);
            }
            "media-audit" => media_audit(&host),
            "community-state" => {
                let state = stored_state(&host.database(), super::COMMUNITY);
                println!("harness-community-state {}", serde_json::json!(state));
            }
            "verify" => {
                let mut command = super::support::command(&host);
                let output = command.arg("--verify").output().unwrap();
                let report = String::from_utf8_lossy(&output.stdout);
                let answer = serde_json::json!([output.status.code(), report]);
                println!("harness-verify {answer}");
            }
            command @ ("ownership-state" | "pin-ownership-proofs") if both => {
                let db = host.database();
                if command == "pin-ownership-proofs" {
                    super::two_communities::keep_proofs(&db);
                }
                println!(
                    "harness-ownership-state {}",
                    serde_json::json!([
                        stored_state(&db, super::COMMUNITY),
                        stored_state(&db, second),
                        document_digests(&db, "proofs", doc! {"_id.community":second})
                    ])
                );
            }
            "forum-counts" => {
                let db = host.database();
                let counts = [
                    "forum_threads",
                    "forum_messages",
                    "forum_nonces",
                    "audit",
                    "outbox",
                ]
                .map(|name| {
                    let filter = match name {
                        "audit" => doc! {"event": {"$regex": "^forum_"}},
                        "outbox" => doc! {"type": {"$regex": "^forum_"}},
                        _ => doc! {},
                    };
                    db.collection::<Document>(name)
                        .count_documents(filter)
                        .run()
                        .checked()
                });
                println!("harness-forum-counts {}", serde_json::json!(counts));
            }
            command @ ("restart" | "restore") => {
                for service in services.drain(..) {
                    service.finish();
                }
                if command == "restore" {
                    put_back(&host);
                }
                host.stop();
                host.start();
                (services, processes) = launch(&host, &processes);
            }
            // Nobody stops anything in order. While the host is down, its owner
            // kicks this member through another worker.
            command if command.starts_with("crash ") => {
                for service in services.drain(..) {
                    drop(service);
                }
                for [gateway, worker, _] in &processes {
                    // They may have ended with the supervisor already.
                    let ids = [gateway, worker].map(ToString::to_string);
                    let _ = Command::new("kill").arg("-9").args(ids).status();
                }
                kick_alone(&host, command.trim_start_matches("crash "));
                host.stop();
                host.start();
                (services, processes) = launch(&host, &processes);
            }
            _ => panic!("Unexpected harness command"),
        }
    }
    for service in services {
        service.finish();
    }
}

fn kick_alone(host: &Fixture, target: &str) {
    use super::support::{kick, proof_with_discord, test_nonce, Port};
    let db = host.database();
    let owners = db.collection::<Document>("ownership");
    let owner = owners.find_one(doc! {}).run().checked().unwrap();
    let id = owner.get_str("member").unwrap();
    let row = |member: &str| {
        let rows = db.collection::<Document>("members");
        let row = rows.find_one(doc! {"_id.member": member}).run().checked();
        row.unwrap()
    };
    let discord = row(id).get_str("discord_id").unwrap().to_owned();
    let mut port = Port::spawn(super::support::command(host));
    let proof = proof_with_discord(id, "alone", None, &discord);
    assert_eq!(port.send(proof)["active"], true);
    let generation = row(target).get_i64("generation").unwrap();
    let request = kick("alone", target, generation, &test_nonce());
    assert_eq!(port.send(request)["ok"], true);
}

/// Save the first community, remove it and restore it beside the other one.
fn put_back(host: &Fixture) {
    use super::{backup, restore, two_communities::SECOND};
    let db = host.database();
    let before = [super::COMMUNITY, SECOND].map(|community| stored_state(&db, community));
    let nothing = stored_state(&db, "none");
    assert!(!before.contains(&nothing));
    let (saved, _) = backup::saved(host, &backup::target(host));
    restore::clear(host);
    assert_eq!(stored_state(&db, super::COMMUNITY), nothing);
    let output = restore::restore(host, &saved).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", backup::said(&output));
    let after = [super::COMMUNITY, SECOND].map(|community| stored_state(&db, community));
    assert_eq!(after, before);
}

fn assert_restarted(previous: [u32; 3], next: [u32; 3]) {
    for ((name, old), new) in ["gateway", "worker", "MongoDB"]
        .into_iter()
        .zip(previous)
        .zip(next)
    {
        assert!(
            old != new && !Path::new(&format!("/proc/{old}")).exists(),
            "The old {name} process must exit and a new one must answer (PID {old} -> {new})"
        );
    }
}

// Hash each collection's full ordered BSON. Keep a separate list of the proof receipts
// so re-sign-in can add its own without hiding a change to an earlier receipt.
fn stored_state(db: &Database, community: &str) -> BTreeMap<String, String> {
    use sha2::{Digest, Sha256};
    let filter = doc! {"$or":[{"_id.community":community},
    {"_id.scope.community":community},{"_id.member.community":community}]};
    db.list_collection_names()
        .run()
        .checked()
        .into_iter()
        // These change with every sign-in, and a restore brings none back.
        .filter(|name| !["proofs", "sign_ins"].contains(&name.as_str()))
        .map(|name| {
            let mut hash = Sha256::new();
            for row in ordered_rows(db, &name, filter.clone()) {
                hash.update(row.as_bytes());
            }
            (name, hex::encode(hash.finalize()))
        })
        .collect()
}

fn ordered_rows(
    db: &Database,
    name: &str,
    filter: Document,
) -> impl Iterator<Item = RawDocumentBuf> {
    db.collection::<RawDocumentBuf>(name)
        .find(filter)
        .sort(doc! {"_id":1})
        .run()
        .checked()
        .map(Checked::checked)
}

fn document_digests(db: &Database, name: &str, filter: Document) -> Vec<String> {
    use sha2::{Digest, Sha256};
    ordered_rows(db, name, filter)
        .map(|row| hex::encode(Sha256::digest(row.as_bytes())))
        .collect()
}

fn media_audit(host: &Fixture) {
    let db = host.database();
    let mut state = serde_json::Map::new();
    for name in ["attachments", "attachment_nonces", "messages", "nonces"] {
        let rows: Vec<_> = db
            .collection::<Document>(name)
            .find(doc! {})
            .sort(doc! {"_id": 1})
            .run()
            .checked()
            .map(|row| row.checked())
            .collect();
        state.insert(name.into(), serde_json::json!(rows));
    }
    let mut objects: Vec<_> = std::fs::read_dir(host.dir.join("objects"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    objects.sort();
    state.insert("objects".into(), serde_json::json!(objects));
    println!("harness-media {}", serde_json::json!(state));
}

// This database holds one community. Its audit keys have several shapes,
// including departure records with the scope nested inside the member key.
fn moderation_audit(db: &Database) {
    let receipts: Vec<_> = db
        .collection::<Document>("audit")
        .find(doc! {})
        .run()
        .checked()
        .map(|row| {
            let row = row.checked();
            serde_json::json!({
                "id": row.get("_id"),
                "request": row.get_document("_id").ok().and_then(|id| id.get_str("request").ok()),
                "event": row.get_str("event").ok(),
                "actor": row.get_str("actor").ok(),
                "target": row.get_str("target").ok(),
                "reason": row.get_str("reason").ok(),
                "until": row.get_i64("until").ok(),
                "seconds": row.get_i64("durationSeconds").ok()
            })
        })
        .collect();
    println!("harness-audit {}", serde_json::json!(receipts));
}

/// The audit log as it is stored, newest entry first. JavaScript cannot hold
/// the number of an entry, so it goes as text.
fn audit_log(db: &Database) {
    let rows: Vec<_> = db
        .collection::<Document>("audit_log")
        .find(doc! {})
        .sort(doc! {"_id.entry": -1})
        .run()
        .checked()
        .map(|row| {
            let mut row = row.checked();
            let entry = row.get_document("_id").unwrap().get_i64("entry").unwrap();
            let created = row.get_datetime("createdAt").unwrap().timestamp_millis();
            row.insert("_id", entry.to_string());
            row.insert("createdAt", created);
            row
        })
        .collect();
    println!("harness-audit-log {}", serde_json::json!(rows));
}

/// The names of the collections that hold a text anywhere in a row.
fn collections_with(db: &Database, text: &str) {
    assert!(!text.is_empty());
    let mut names = db.list_collection_names().run().checked();
    names.sort();
    names.retain(|name| {
        ordered_rows(db, name, doc! {}).any(|row| {
            row.as_bytes()
                .windows(text.len())
                .any(|part| part == text.as_bytes())
        })
    });
    println!("harness-collections-with {}", serde_json::json!(names));
}

fn start_gateway(
    host: &Fixture,
    origin: &str,
    issuer: &str,
    max_file_bytes: &str,
) -> (Service, u16) {
    start_gateway_with(
        host,
        origin,
        issuer,
        max_file_bytes,
        false,
        super::COMMUNITY,
    )
}

pub(super) fn start_gateway_with(
    host: &Fixture,
    origin: &str,
    issuer: &str,
    max_file_bytes: &str,
    process_ids: bool,
    community: &str,
) -> (Service, u16) {
    let cmd = gateway_command(host, origin, issuer, max_file_bytes, process_ids, community);
    start_command(host, cmd)
}

fn start_command(host: &Fixture, command: Command) -> (Service, u16) {
    let mut gateway = Service::start(command, &host.dir);
    let port = gateway.gateway_port();
    (gateway, port)
}

/// The operator's settings for voice. The voice service itself does not run.
fn voice_settings(host: &Fixture, command: &mut Command) {
    use std::{fs, os::unix::fs::PermissionsExt};
    let secret = host.dir.join("turn-secret");
    if !secret.exists() {
        fs::write(&secret, "a".repeat(64)).unwrap();
        fs::set_permissions(&secret, fs::Permissions::from_mode(0o400)).unwrap();
    }
    command
        .env("INTERCORD_SFU_SOCKET", host.dir.join("no-sfu.sock"))
        .env("INTERCORD_TURN_SECRET_FILE", secret)
        .env(
            "INTERCORD_TURN_URLS",
            "turn:turn.intercord.test:3478?transport=udp",
        );
}

fn gateway_command(
    host: &Fixture,
    origin: &str,
    issuer: &str,
    max_file_bytes: &str,
    process_ids: bool,
    community: &str,
) -> Command {
    let mut cmd = runner("gateway");
    if process_ids {
        cmd.env("INTERCORD_HARNESS_PROCESS_IDS", "1");
        if let Some(socket) = env::var_os("INTERCORD_HARNESS_MEDIA_SOCKET") {
            cmd.env("INTERCORD_MEDIA_SOCKET", socket);
        }
        if let Some(voice) = env::var_os("INTERCORD_HARNESS_VOICE") {
            let voice = Path::new(&voice);
            let relay = "turn:turn.intercord.test:3478?transport=";
            cmd.env("INTERCORD_SFU_SOCKET", voice.join("sfu/control.sock"))
                .env("INTERCORD_TURN_SECRET_FILE", voice.join("turn-secret"))
                .env("INTERCORD_TURN_URLS", format!("{relay}udp,{relay}tcp"));
        }
        // The harness makes it when the operator turns link previews on.
        let unfurl = env::var_os("INTERCORD_HARNESS_UNFURL_SOCKET");
        if let Some(socket) = unfurl.filter(|socket| Path::new(socket).exists()) {
            cmd.env("INTERCORD_UNFURL_SOCKET", socket);
        }
    }
    cmd.env("ERL_CRASH_DUMP", "/dev/null")
        .env("INTERCORD_MEMBERSHIP", "1")
        .env(
            "INTERCORD_MEMBER_STORE",
            env!("CARGO_BIN_EXE_intercord-mongo"),
        )
        .env("INTERCORD_ID_ISSUER", issuer)
        .env("INTERCORD_ATTACHMENT_MAX_BYTES", max_file_bytes)
        .env("INTERCORD_ATTACHMENT_MAX_FILES", "2")
        .env("INTERCORD_ID_PUBLIC_KEY_FILE", host.dir.join("public"))
        .env("INTERCORD_MEMBER_KEY_FILE", host.dir.join("admission"));
    host.configure(&mut cmd);
    cmd.env("INTERCORD_ORIGIN", origin)
        .env("INTERCORD_COMMUNITY_ID", community);
    cmd
}

fn phase(host: &Fixture, desktop: &mut Service, name: &str) {
    phase_at(host, desktop, name, ORIGIN, "https://id.intercord.test");
}

fn phase_at(host: &Fixture, desktop: &mut Service, name: &str, origin: &str, issuer: &str) {
    phase_with(host, desktop, name, (origin, issuer), |_| {});
}

fn phase_with(
    host: &Fixture,
    desktop: &mut Service,
    name: &str,
    (origin, issuer): (&str, &str),
    during: impl FnOnce(&mut Service),
) {
    let mut cmd = gateway_command(host, origin, issuer, "1048576", false, super::COMMUNITY);
    // The host offers calls from the second phase on, and only then says so.
    if name == "after" {
        voice_settings(host, &mut cmd);
    }
    let (gateway, port) = start_command(host, cmd);
    desktop.send(&format!("{name} {port}"));
    desktop.expect("discovery\n", 30);
    during(desktop);
    desktop.expect(&format!("{name}\n"), 150);
    gateway.finish();
}

/// What the owner changed in the second phase, saved with their name. The counts
/// that follow are about joins and messages, so take these rows away.
fn renamed(db: &Database) {
    let settings = db
        .collection::<Document>("community_settings")
        .find_one(doc! {})
        .run()
        .checked()
        .unwrap();
    assert_eq!(settings.get_str("name"), Ok("Arcade \u{1f3ae}"));
    assert_eq!(settings.get_i64("revision"), Ok(1));
    let audit = db.collection::<Document>("audit");
    let row = audit
        .find_one_and_delete(doc! {"event":"settings_changed"})
        .run()
        .checked()
        .unwrap();
    let owner = db
        .collection::<Document>("ownership")
        .find_one(doc! {})
        .run()
        .checked()
        .unwrap();
    assert_eq!(row.get_str("actor"), owner.get_str("member"));
    // One channel, created, renamed, hidden, shown to one member and deleted. Each
    // step has a row with the member and one for the new revision.
    let changes = doc! {"event":{"$in":["channel_changed","roles"]}};
    let actor = doc! {"event":"channel_changed","actor":owner.get_str("member").unwrap()};
    assert_eq!(audit.count_documents(actor).run().checked(), 5);
    assert_eq!(audit.delete_many(changes).run().checked().deleted_count, 10);
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node desktop fixtures"]
fn two_members() {
    let mut host = Fixture::create();
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(TESTS).join("desktop.mjs"));
    let mut desktop = Service::start(cmd, &host.dir);
    desktop.expect("issuer\n", 20);
    phase(&host, &mut desktop, "before");
    persisted(&host.database(), 2);
    host.stop();
    host.start();
    persisted(&host.database(), 2); // waits for writable primary and checks recovery
    phase(&host, &mut desktop, "after");
    renamed(&host.database());
    // Bob posts once more after Alice signs out. Neither member rejoins.
    persisted(&host.database(), 3);
    // Alice times Bob out, kicks and bans him. He comes back after each.
    phase(&host, &mut desktop, "moderated");
    let db = host.database();
    let audit = db.collection::<Document>("audit");
    for (event, reason) in [
        ("timeout_applied", Some("Spam")),
        ("timeout_removed", None),
        ("member_kicked", Some("Off topic")),
        ("member_banned", Some("Sold fake keys")),
        ("member_unbanned", None),
    ] {
        let rows = audit
            .find(doc! {"event": event})
            .run()
            .checked()
            .map(Checked::checked)
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 1, "{event}");
        assert_eq!(rows[0].get_str("reason").ok(), reason, "{event}");
    }
    desktop.finish();
}

/// Two members reply, edit and delete in the client's own channel view, through
/// a lost connection, a role change and a kick. Then everything restarts.
#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node desktop fixtures"]
fn message_actions() {
    let mut host = Fixture::create();
    host.skip_final_check("it adds messages by hand");
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(TESTS).join("desktop.mjs"))
        .arg("messages");
    let mut desktop = Service::start(cmd, &host.dir);
    desktop.expect("issuer\n", 20);
    let place = (ORIGIN, "https://id.intercord.test");
    phase_with(&host, &mut desktop, "before", place, |desktop| {
        desktop.expect("joined\n", 60);
        let db = host.database();
        let owner = db
            .collection::<Document>("ownership")
            .find_one(doc! {"_id":key()})
            .run()
            .checked()
            .unwrap();
        let author = owner.get_str("member").unwrap();
        let start = DateTime::now().timestamp_millis() - 3_600_000;
        let rows = (1_i64..=70).map(|seq| {
            let mut id = key();
            id.insert("channel", "general");
            id.insert("seq", seq);
            doc! {"_id":id, "author":author, "content":format!("seeded {seq}"),
            "createdAt":DateTime::from_millis(start + seq)}
        });
        db.collection::<Document>("messages")
            .insert_many(rows)
            .run()
            .checked();
        desktop.send("seeded");
    });

    // Nothing of a deleted message is left in the database but its number.
    // Bob removed one of Alice's messages, and Alice the one that Bob wrote.
    let check = |host: &Fixture, audited: usize| {
        let db = host.database();
        let mut deleted = 0;
        for name in db.list_collection_names().run().checked() {
            for row in db
                .collection::<Document>(&name)
                .find(doc! {})
                .run()
                .checked()
            {
                let row = row.checked();
                deleted += usize::from(row.contains_key("deletedAt"));
                let text = row.to_string();
                for gone in [
                    "better question",
                    "remove me",
                    "last words",
                    "seeded 5\"",
                    "answer",
                ] {
                    assert!(!text.contains(gone), "{name} still has a deleted text");
                }
            }
        }
        assert_eq!(deleted, 4);
        let audit = db.collection::<Document>("audit");
        let events = audit.count_documents(doc! {"event":"message_deleted"});
        assert_eq!(events.run().checked(), audited as u64);
    };
    check(&host, 2);
    host.stop();
    host.start();
    check(&host, 2);
    phase(&host, &mut desktop, "after");
    desktop.finish();
}
