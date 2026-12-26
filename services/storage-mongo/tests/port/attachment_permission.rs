//! Who may upload and post files, who may read them before a message uses them,
//! and uploads that race with a kick or a role change.
use super::*;
use std::{
    io::Write,
    process::{Child, ChildStdin, Command},
    thread,
    time::{Duration, Instant},
};

pub const SEND: u64 = 1 << 11;
const MANAGE_MESSAGES: u64 = 1 << 13;
pub const ATTACH: u64 = 1 << 15;
/// Everyone may see channels and read their history.
const READ: u64 = 1 << 10 | 1 << 16;

pub fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

pub fn join(port: &mut Port, id: &str, seed: &str) {
    assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1, "{seed}");
}

pub fn resume(port: &mut Port, id: &str, seed: &str) {
    assert_eq!(port.send(proof(id, seed, None))["active"], true, "{seed}");
}

pub fn accepted(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    reply
}

pub fn upload_to(seed: &str, channel: &str, nonce: &str, data: &str) -> Value {
    let mut request = attachment_upload(seed, channel, nonce, "file.bin", "text/plain", data);
    request["scoped"] = json!(true);
    request
}

pub fn file_id(reply: &Value) -> String {
    reply["attachment"]["id"].as_str().unwrap().to_owned()
}

pub fn post_with(seed: &str, channel: &str, nonce: &str, file: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":channel,"nonce":nonce,
        "content":"","attachments":[file]})
}

/// Set the permissions of everyone, which every test member without a role has.
fn everyone(seed: &str, revision: i64, permissions: u64, overwrites: Value) -> Value {
    json!({
        "op":"replace_roles","session":hash(seed),"revision":revision,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,
            "hoist":false,"permissions":permissions.to_string()}],
        "assignments":[],
        "channels":[{"id":"general","overwrites":overwrites}]
    })
}

fn for_member(id: &str, allow: u64, deny: u64) -> Value {
    json!([{"type":"member","id":id,"generation":1,
        "allow":allow.to_string(),"deny":deny.to_string()}])
}

fn flags(port: &mut Port, seed: &str, channel: &str) -> [Value; 2] {
    let reply = port.send(json!({"op":"channels","session":hash(seed)}));
    let entries = reply["channels"].as_array().unwrap();
    let entry = entries.iter().find(|entry| entry["id"] == channel).unwrap();
    [entry["canSend"].clone(), entry["canAttach"].clone()]
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn files_need_their_own_permission() {
    let fixture = Fixture::create();
    let [owner, author] = ['a', 'b'].map(member);
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "owner");
    join(&mut port, &author, "author");
    let mut channels = forum_channels("Read first", forum_tags(&[("bug", "Bug", false, false)]));
    channels.as_array_mut().unwrap().extend([
        json!({"id":"news","name":"news","type":"announcement","parentId":null,
            "position":2,"topic":null,"slowmode":0,"overwrites":[]}),
        json!({"id":"voice","name":"voice","type":"voice","parentId":null,
            "position":3,"topic":null,"slowmode":0,"overwrites":[]}),
    ]);
    accepted(&mut port, replace_channels("owner", 0, channels));

    let first = accepted(
        &mut port,
        upload_to("author", "general", "first", "aGVsbG8="),
    );
    let waiting = accepted(&mut port, upload_to("author", "general", "wait", "Ynll"));
    let posted = accepted(
        &mut port,
        post_with("author", "general", "posted", &file_id(&first)),
    );

    let none = json!([]);
    for (step, (permissions, overwrites, allowed)) in [
        (READ | SEND, none.clone(), false),
        (READ | SEND, for_member(&author, ATTACH, 0), true),
        (READ | SEND | ATTACH, for_member(&author, 0, ATTACH), false),
        (READ | SEND | ATTACH, none.clone(), true),
    ]
    .into_iter()
    .enumerate()
    {
        let revision = i64::try_from(step).unwrap() + 1;
        accepted(
            &mut port,
            everyone("owner", revision, permissions, overwrites),
        );
        assert_eq!(
            flags(&mut port, "author", "general"),
            [json!(true), json!(allowed)]
        );
        // Text never depends on it, and the owner always has it.
        let mut text = post("author", "Only text");
        text["nonce"] = json!(test_nonce());
        accepted(&mut port, text);
        accepted(
            &mut port,
            upload_to("owner", "general", &test_nonce(), "b3duZXI="),
        );

        let requests = [
            upload_to("author", "general", &test_nonce(), "bmV3"),
            // Exact retries need the permission as well.
            upload_to("author", "general", "first", "aGVsbG8="),
            post_with("author", "general", "posted", &file_id(&first)),
            post_with("author", "general", &test_nonce(), &file_id(&waiting)),
        ];
        for request in requests {
            if allowed {
                accepted(&mut port, request);
            } else {
                port.reject(request, "denied");
            }
        }
        // Losing the permission does not hide files that are already posted.
        accepted(&mut port, attachment_get("author", &file_id(&first)));
    }
    let replay = accepted(
        &mut port,
        post_with("author", "general", "posted", &file_id(&first)),
    );
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["message"], posted["message"]);

    // Files alone are not enough, and an announcement needs its own right too.
    accepted(&mut port, everyone("owner", 5, READ | ATTACH, none.clone()));
    let request = upload_to("author", "general", &test_nonce(), "bmV3");
    port.reject(request.clone(), "denied");
    assert_eq!(
        flags(&mut port, "author", "general"),
        [json!(false), json!(false)]
    );
    for (revision, extra, allowed) in [(6, 0, false), (7, MANAGE_MESSAGES, true)] {
        let permissions = READ | SEND | ATTACH | extra;
        accepted(
            &mut port,
            everyone("owner", revision, permissions, none.clone()),
        );
        assert_eq!(
            flags(&mut port, "author", "news"),
            [json!(allowed), json!(allowed)]
        );
        let request = upload_to("author", "news", &test_nonce(), "bmV3");
        if allowed {
            let file = file_id(&accepted(&mut port, request));
            accepted(&mut port, post_with("author", "news", &test_nonce(), &file));
        } else {
            port.reject(request, "denied");
        }
    }
    // No other channel takes messages, so none takes files, not even the owner's.
    for channel in ["help", "voice", "missing"] {
        let request = upload_to("owner", channel, &test_nonce(), "bmV3");
        port.reject(request, "denied");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn unposted_files_belong_to_their_uploader() {
    let fixture = Fixture::create();
    let [owner, author, reader] = ['a', 'b', 'c'].map(member);
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    join(&mut one, &owner, "owner");
    join(&mut one, &author, "author");
    join(&mut one, &reader, "reader");
    resume(&mut two, &author, "author-2");
    resume(&mut two, &reader, "reader-2");

    let request = upload_to("author", "general", "upload", "aGVsbG8=");
    let first = accepted(&mut one, request.clone());
    let file = file_id(&first);
    // Not even the owner, and not through another worker.
    one.reject(attachment_get("owner", &file), "denied");
    two.reject(attachment_get("reader-2", &file), "denied");
    // The same answer as for a file that does not exist.
    let missing = format!("att-{}", "e".repeat(64));
    two.reject(attachment_get("reader-2", &missing), "denied");
    for (port, seed) in [(&mut one, "author"), (&mut two, "author-2")] {
        let read = accepted(port, attachment_get(seed, &file));
        assert_eq!(read["attachment"], first["attachment"]);
    }

    // A refused post leaves the file as it was.
    let mut wrong = post_with("author-2", "general", "wrong", &file);
    wrong["attachments"] = json!([file, missing]);
    two.reject(wrong, "invalid");
    two.reject(attachment_get("reader-2", &file), "denied");

    // Losing the permission between upload and post stops the post only.
    accepted(&mut one, everyone("owner", 0, READ | SEND, json!([])));
    let message = |seed| post_with(seed, "general", "message", &file);
    two.reject(message("author-2"), "denied");
    two.reject(attachment_get("reader-2", &file), "denied");
    accepted(&mut two, attachment_get("author-2", &file));
    accepted(
        &mut one,
        everyone("owner", 1, READ | SEND | ATTACH, json!([])),
    );
    let sent = accepted(&mut two, message("author-2"));
    let replay = accepted(&mut one, message("author"));
    assert_eq!(
        (&sent["replay"], &replay["replay"]),
        (&json!(false), &json!(true))
    );
    assert_eq!(replay["message"], sent["message"]);
    for (port, seed) in [(&mut one, "owner"), (&mut two, "reader-2")] {
        let read = accepted(port, attachment_get(seed, &file));
        assert_eq!(read["attachment"], first["attachment"]);
    }
    // Repeating the upload does not close it again.
    let mut again = request.clone();
    again["session"] = json!(hash("author-2"));
    assert_eq!(accepted(&mut two, again)["replay"], true);
    accepted(&mut two, attachment_get("reader-2", &file));

    // A kick between upload and post stops both the post and the file.
    let kept = file_id(&accepted(
        &mut one,
        upload_to("author", "general", "kept", "a2VwdA=="),
    ));
    accepted(&mut one, kick("owner", &author, 1, "kick"));
    for request in [
        post_with("author-2", "general", "late", &kept),
        attachment_get("author-2", &kept),
        upload_to("author-2", "general", "late", "bGF0ZQ=="),
    ] {
        two.reject(request, "unauthorized");
    }

    // Both states survive a restart.
    drop((one, two));
    let mut port = Port::start(&fixture);
    resume(&mut port, &reader, "reader-3");
    accepted(&mut port, attachment_get("reader-3", &file));
    port.reject(attachment_get("reader-3", &kept), "denied");
    assert_eq!(
        port.send(proof(&author, "author-3", Some(2)))["revision"],
        3
    );
    let kept_post = post_with("author-3", "general", "after", &kept);
    accepted(&mut port, kept_post);
    accepted(&mut port, attachment_get("reader-3", &kept));
}

/// Stops and resumes a worker. The shell's built-in `kill` starts no process,
/// so the signal arrives while the worker is still busy with the file.
struct Signals {
    shell: Child,
    input: ChildStdin,
}

impl Signals {
    fn new() -> Self {
        let mut shell = Command::new("/bin/sh")
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let input = shell.stdin.take().unwrap();
        Self { shell, input }
    }

    fn send(&mut self, name: &str, pid: u32) {
        writeln!(self.input, "kill -{name} {pid}").unwrap();
        self.input.flush().unwrap();
    }

    fn stop(&mut self, pid: u32) {
        self.send("STOP", pid);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !fs::read_to_string(format!("/proc/{pid}/stat"))
            .unwrap()
            .contains(") T ")
        {
            assert!(Instant::now() < deadline, "the worker did not stop");
        }
    }
}

impl Drop for Signals {
    fn drop(&mut self) {
        let _ = self.shell.kill();
        let _ = self.shell.wait();
    }
}

/// Send an upload, stop the worker while it handles the file, which is after it
/// read the permissions and before it writes to the database, then make
/// `change`. Returns nothing if the worker was too quick to stop there.
fn interrupted(
    signals: &mut Signals,
    worker: &mut Port,
    request: Value,
    busy: impl Fn(u32) -> bool,
    change: impl FnOnce(),
) -> Option<Value> {
    let pid = worker.0.id();
    thread::scope(|scope| {
        let reply = scope.spawn(|| worker.send(request));
        while !reply.is_finished() {
            if !busy(pid) {
                continue;
            }
            signals.stop(pid);
            let caught = busy(pid);
            if caught {
                change();
            }
            signals.send("CONT", pid);
            let reply = reply.join().unwrap();
            return caught.then_some(reply);
        }
        None
    })
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn long_uploads_cannot_outlive_a_kick_or_role_change() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let owner = member('a');
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    let mut signals = Signals::new();
    join(&mut one, &owner, "owner");
    let objects = fixture.dir.join("objects");
    // A new file is written to a staging name first.
    let writing = |_| {
        fs::read_dir(&objects)
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().starts_with(".upload-"))
    };
    // The repair of a missing receipt reads the stored file.
    let reading = |pid| {
        fs::read_dir(format!("/proc/{pid}/fd"))
            .unwrap()
            .flatten()
            .filter_map(|entry| fs::read_link(entry.path()).ok())
            .any(|path| path.starts_with(&objects) && path.extension().is_some())
    };
    let rows = |name: &str, author: &str| {
        let field = if name == "attachments" {
            "author"
        } else {
            "_id.member"
        };
        db.collection::<Document>(name)
            .count_documents(doc! {field: author})
            .run()
            .checked()
    };

    let mut revision = 0;
    for (letter, repair, kicked) in [
        ('b', false, true),
        ('c', false, false),
        ('d', true, true),
        ('e', true, false),
    ] {
        let id = member(letter);
        let seed = format!("author-{letter}");
        join(&mut one, &id, &format!("join-{letter}"));
        resume(&mut two, &id, &seed);
        let mut reply = None;
        for attempt in 0..200_u8 {
            // Other bytes each time, so that each new file is really written.
            let mut bytes = vec![letter as u8; 8 * 1024 * 1024];
            bytes[0] = if repair { 0 } else { attempt };
            let data = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes);
            let nonce = if repair { 0 } else { attempt };
            let request = upload_to(&seed, "general", &format!("long-{nonce}"), &data);
            if repair {
                accepted(&mut two, request.clone());
            }
            db.collection::<Document>("attachment_nonces")
                .delete_many(doc! {"_id.member": &id})
                .run()
                .checked();
            if !repair {
                db.collection::<Document>("attachments")
                    .delete_many(doc! {"author": &id})
                    .run()
                    .checked();
            }
            let change = || {
                let request = if kicked {
                    kick("owner", &id, 1, &format!("kick-{letter}"))
                } else {
                    everyone("owner", revision, READ | SEND, json!([]))
                };
                accepted(&mut one, request);
            };
            reply = if repair {
                interrupted(&mut signals, &mut two, request, reading, change)
            } else {
                interrupted(&mut signals, &mut two, request, writing, change)
            };
            if reply.is_some() {
                break;
            }
        }
        let error = if kicked { "unauthorized" } else { "denied" };
        let reply = reply.expect("the worker was never caught during an upload");
        assert_eq!(reply["error"], error, "{letter}");
        assert_eq!(rows("attachments", &id), u64::from(repair), "{letter}");
        assert_eq!(rows("attachment_nonces", &id), 0, "{letter}");
        if kicked {
            // Departing changes the roles only for a member who has some.
            continue;
        }
        let restored = everyone("owner", revision + 1, READ | SEND | ATTACH, json!([]));
        accepted(&mut one, restored);
        revision += 2;
    }
}
