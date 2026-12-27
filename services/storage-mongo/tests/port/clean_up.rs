//! Unposted uploads and files of deleted messages leave the disk, and nothing
//! that a message, a retry or another upload needs ever does.
use super::attachment_permission::{accepted, file_id, join, member, post_with, resume, upload_to};
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::{
    fs::File,
    io::Write,
    path::PathBuf,
    process::{Child, ChildStdin, Command},
    thread,
    time::{Duration, Instant},
};

const HOUR: i64 = 3_600_000;

struct Files<'a> {
    fixture: &'a Fixture,
    db: Database,
}

impl Files<'_> {
    fn row(&self, id: &str) -> Option<Document> {
        self.db
            .collection::<Document>("attachments")
            .find_one(doc! {"_id.attachment": id, "_id.community": COMMUNITY})
            .run()
            .checked()
    }

    fn set(&self, id: &str, change: Document) {
        let result = self
            .db
            .collection::<Document>("attachments")
            .update_one(doc! {"_id.attachment": id}, change)
            .run()
            .checked();
        assert_eq!(result.matched_count, 1);
    }

    /// As if the upload was made this long ago.
    fn age(&self, id: &str, hours: i64) {
        let then = DateTime::from_millis(DateTime::now().timestamp_millis() - hours * HOUR);
        self.set(id, doc! {"$set": {"createdAt": then}});
    }

    /// As if the day after setting it aside had passed.
    fn end_delay(&self, id: &str) {
        self.set(id, doc! {"$set": {"removeAfter": DateTime::now()}});
    }

    fn on_disk(&self) -> Vec<PathBuf> {
        let mut found: Vec<_> = fs::read_dir(self.fixture.dir.join("objects"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        found.sort();
        found
    }

    fn receipts(&self) -> u64 {
        self.db
            .collection::<Document>("attachment_nonces")
            .count_documents(doc! {})
            .run()
            .checked()
    }
}

fn clean(port: &mut Port, set_aside: u32, removed: u32, kept: u32) {
    let reply = port.send(json!({"op":"clean_up"}));
    let expected = json!({"ok":true,"setAside":set_aside,"removed":removed,"kept":kept,
        "more":false});
    assert_eq!(reply, expected);
}

fn start(fixture: &Fixture) -> (Port, Files<'_>) {
    let mut port = Port::start(fixture);
    for (letter, seed) in [('a', "owner"), ('b', "author"), ('c', "reader")] {
        join(&mut port, &member(letter), seed);
    }
    let db = fixture.database();
    (port, Files { fixture, db })
}

fn upload(port: &mut Port, seed: &str, nonce: &str, data: &str) -> String {
    file_id(&accepted(port, upload_to(seed, "general", nonce, data)))
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn unposted_files_leave_in_two_steps() {
    let fixture = Fixture::create();
    let (mut port, files) = start(&fixture);
    let posted = upload(&mut port, "author", "posted", "cG9zdGVk");
    let unused = upload(&mut port, "author", "unused", "dW51c2Vk");
    let young = upload(&mut port, "author", "young", "eW91bmc=");
    accepted(&mut port, post_with("author", "general", "m1", &posted));
    files.age(&posted, 1000);
    files.age(&unused, 25);
    files.age(&young, 23);
    clean(&mut port, 1, 0, 0);

    // Nobody can read or post it, and its bytes are still there.
    port.reject(attachment_get("author", &unused), "denied");
    port.reject(post_with("author", "general", "m2", &unused), "invalid");
    assert_eq!(files.on_disk().len(), 3);
    clean(&mut port, 0, 0, 0);
    for file in [&posted, &young] {
        accepted(&mut port, attachment_get("author", file));
    }

    // Until then, the same upload brings it back with its full time.
    assert_eq!(upload(&mut port, "author", "unused", "dW51c2Vk"), unused);
    accepted(&mut port, attachment_get("author", &unused));
    clean(&mut port, 0, 0, 0);
    files.age(&unused, 25);
    clean(&mut port, 1, 0, 0);

    // Then row, receipt and file go, and only those.
    files.end_delay(&unused);
    let (disk, receipts) = (files.on_disk().len(), files.receipts());
    clean(&mut port, 0, 1, 0);
    assert_eq!(files.row(&unused), None);
    assert_eq!(
        (files.on_disk().len(), files.receipts()),
        (disk - 1, receipts - 1)
    );
    accepted(&mut port, attachment_get("reader", &posted));
    accepted(&mut port, attachment_get("author", &young));

    // The same upload is a new one now, and can be posted.
    let reply = accepted(
        &mut port,
        upload_to("author", "general", "unused", "dW51c2Vk"),
    );
    assert_eq!(
        (file_id(&reply), &reply["replay"]),
        (unused.clone(), &json!(false))
    );
    accepted(&mut port, post_with("author", "general", "m2", &unused));
    accepted(&mut port, attachment_get("reader", &unused));

    // The operator can choose another time.
    drop(port);
    let mut cmd = command(&fixture);
    cmd.env("INTERCORD_ATTACHMENT_UNUSED_HOURS", "720");
    let mut patient = Port::start_configured(cmd, 8_388_608, 4);
    files.age(&young, 700);
    clean(&mut patient, 0, 0, 0);
    files.age(&young, 721);
    clean(&mut patient, 1, 0, 0);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_message_protects_its_file_whatever_the_state_says() {
    let fixture = Fixture::create();
    let (mut port, files) = start(&fixture);
    let ids: Vec<_> = (0..4)
        .map(|n| {
            let id = upload(
                &mut port,
                "author",
                &format!("f{n}"),
                &STANDARD.encode([n, 1]),
            );
            accepted(
                &mut port,
                post_with("author", "general", &format!("m{n}"), &id),
            );
            files.age(&id, 500);
            id
        })
        .collect();
    let due = DateTime::now();
    // An older worker posts without changing the state.
    files.set(&ids[0], doc! {"$set": {"state": "pending"}});
    // The same, and a clean-up had already set it aside.
    files.set(
        &ids[1],
        doc! {"$set": {"state": "pending", "revoked": true, "removeAfter": due}},
    );
    // Withdrawn by hand, which this must not undo, from both kinds of row.
    files.set(&ids[2], doc! {"$set": {"revoked": true}});
    files.set(
        &ids[3],
        doc! {"$set": {"revoked": true, "state": "pending"}},
    );
    clean(&mut port, 0, 0, 4);
    for id in &ids[..2] {
        accepted(&mut port, attachment_get("reader", id));
        assert!(!files.row(id).unwrap().contains_key("removeAfter"));
    }
    for _ in 0..3 {
        for id in &ids[2..] {
            port.reject(attachment_get("author", id), "denied");
            files.end_delay(id);
        }
        clean(&mut port, 0, 0, 2);
    }
    assert_eq!(files.on_disk().len(), 4);
    assert_eq!(files.receipts(), 4);

    // Once no message shows them, they go.
    files
        .db
        .collection::<Document>("messages")
        .update_many(
            doc! {},
            doc! {"$unset": {"attachments": 1}, "$set": {"content": "gone"}},
        )
        .run()
        .checked();
    for id in &ids[2..] {
        files.end_delay(id);
    }
    clean(&mut port, 0, 2, 0);
    assert_eq!(files.on_disk().len(), 2);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_shared_file_goes_with_its_last_upload() {
    let fixture = Fixture::create();
    let (mut port, files) = start(&fixture);
    let data = "c2hhcmVk";
    let mine = upload(&mut port, "author", "mine", data);
    let theirs = upload(&mut port, "reader", "theirs", data);
    let again = upload(&mut port, "author", "again", data);
    assert_eq!(files.on_disk().len(), 1);
    accepted(&mut port, post_with("reader", "general", "m1", &theirs));
    // The first two are due at once, and the third is only set aside.
    for id in [&mine, &again] {
        files.age(id, 25);
    }
    clean(&mut port, 2, 0, 0);
    files.end_delay(&mine);
    clean(&mut port, 0, 1, 0);
    accepted(&mut port, attachment_get("author", &theirs));

    // A file of a deleted message is withdrawn without a time. It does not come
    // back with a repeated upload, and it goes a day later.
    files
        .db
        .collection::<Document>("messages")
        .delete_many(doc! {})
        .run()
        .checked();
    files.set(&theirs, doc! {"$set": {"revoked": true}});
    clean(&mut port, 1, 0, 0);
    port.reject(upload_to("reader", "general", "theirs", data), "denied");
    files.end_delay(&theirs);
    clean(&mut port, 0, 1, 0);
    // The upload that is only set aside still needs the bytes.
    assert_eq!(files.on_disk().len(), 1);
    assert_eq!(upload(&mut port, "author", "again", data), again);
    accepted(&mut port, attachment_get("author", &again));
    files.age(&again, 25);
    clean(&mut port, 1, 0, 0);
    files.end_delay(&again);
    clean(&mut port, 0, 1, 0);
    assert!(files.on_disk().is_empty());
    assert_eq!(files.receipts(), 0);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_clean_up_can_stop_anywhere_and_keeps_what_it_cannot_judge() {
    let fixture = Fixture::create();
    let (mut port, files) = start(&fixture);
    let [cut, damaged, fine] = ["cut", "damaged", "fine"].map(|nonce| {
        let id = upload(&mut port, "author", nonce, &STANDARD.encode(nonce));
        files.age(&id, 25);
        id
    });
    clean(&mut port, 3, 0, 0);
    for id in [&cut, &damaged, &fine] {
        files.end_delay(id);
    }

    // Someone reads the directory, such as a backup. Nothing goes meanwhile, and
    // uploads go on.
    let reader = File::open(fixture.dir.join("objects")).unwrap();
    reader.lock_shared().unwrap();
    clean(&mut port, 0, 0, 3);
    upload(&mut port, "author", "meanwhile", "bWVhbndoaWxl");
    assert_eq!(files.on_disk().len(), 4);
    drop(reader);

    // The worker died after it deleted the file and before it deleted the row.
    let digest = hex::encode(Sha256::digest(b"cut"));
    let path = |digest: &str| {
        let found = files.on_disk().into_iter();
        found
            .clone()
            .find(|path| path.to_string_lossy().contains(digest))
    };
    fs::remove_file(path(&digest).unwrap()).unwrap();
    // A row that makes no sense stays, with its file.
    files.set(&damaged, doc! {"$set": {"sha256": 5}});
    clean(&mut port, 0, 2, 1);
    assert!(files.row(&cut).is_none() && files.row(&fine).is_none());
    assert!(files.row(&damaged).is_some());
    assert!(path(&hex::encode(Sha256::digest(b"damaged"))).is_some());

    // The same in a set-aside file that is wanted again: it is written anew.
    let back = upload(&mut port, "author", "back", "YmFjaw==");
    files.age(&back, 25);
    clean(&mut port, 1, 0, 1);
    fs::remove_file(path(&hex::encode(Sha256::digest(b"back"))).unwrap()).unwrap();
    assert_eq!(upload(&mut port, "author", "back", "YmFjaw=="), back);
    accepted(&mut port, attachment_get("author", &back));

    // Files without a row are never touched.
    let stray = fixture.dir.join("objects").join("stray.blob");
    fs::write(&stray, "x").unwrap();
    clean(&mut port, 0, 0, 1);
    assert!(stray.exists());

    // While a clean-up in another worker holds the directory, an upload waits a
    // moment and then says that it cannot be done now.
    let cleaner = File::open(fixture.dir.join("objects")).unwrap();
    cleaner.lock().unwrap();
    let started = Instant::now();
    let request = upload_to("author", "general", "waiting", "d2FpdA==");
    port.reject(request.clone(), "unavailable");
    assert!(started.elapsed().as_secs() < 5);
    drop(cleaner);
    accepted(&mut port, request);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_upload_keeps_the_file_that_it_found() {
    let fixture = Fixture::create();
    let (mut one, files) = start(&fixture);
    let mut two = Port::start(&fixture);
    resume(&mut two, &member('c'), "second");
    let mut signals = Signals::new();
    let objects = fixture.dir.join("objects");
    // The upload compares the file that is in place, so it has it open.
    let reading = |pid| {
        fs::read_dir(format!("/proc/{pid}/fd"))
            .unwrap()
            .flatten()
            .filter_map(|entry| fs::read_link(entry.path()).ok())
            .any(|path| path.starts_with(&objects) && path.extension().is_some())
    };
    let mut caught = None;
    for attempt in 0..100_u8 {
        let mut bytes = vec![7; 8 * 1024 * 1024];
        bytes[0] = attempt;
        let data = STANDARD.encode(bytes);
        let old = upload(&mut one, "author", &format!("old-{attempt}"), &data);
        files.set(
            &old,
            doc! {"$set": {"revoked": true, "removeAfter": DateTime::now()}},
        );
        let request = upload_to("second", "general", &format!("new-{attempt}"), &data);
        let reply = interrupted(&mut signals, &mut two, request, reading, || {
            clean(&mut one, 0, 0, 1);
        });
        if let Some(reply) = reply {
            caught = Some((old, reply));
            break;
        }
        // Too quick to stop. Make room for the next attempt.
        for name in ["attachments", "attachment_nonces"] {
            files
                .db
                .collection::<Document>(name)
                .delete_many(doc! {})
                .run()
                .checked();
        }
    }
    let (old, reply) = caught.expect("the worker was never caught during an upload");
    assert_eq!(reply["ok"], true, "{}", reply["error"]);
    let new = file_id(&reply);
    // Now the old row can go, and the file stays for the new one.
    clean(&mut one, 0, 1, 0);
    assert!(files.row(&old).is_none());
    accepted(&mut two, attachment_get("second", &new));
}

/// The file is written before the transaction. A clean-up in between, which
/// cannot see the new row yet, must not take the file.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_upload_keeps_its_file_until_its_row_is_stored() {
    let fixture = Fixture::create();
    let (mut one, files) = start(&fixture);
    let mut two = Port::start(&fixture);
    resume(&mut two, &member('c'), "second");
    let old = upload(&mut one, "author", "old", "c2FtZQ==");
    files.set(
        &old,
        doc! {"$set": {"revoked": true, "removeAfter": DateTime::now()}},
    );
    // The first insert is in the upload's transaction, after its write.
    let request = upload_to("second", "general", "new", "c2FtZQ==");
    let new = fixture.during("insert", || two.send(request), || clean(&mut one, 0, 0, 1));
    assert_eq!(new["ok"], true, "{}", new["error"]);
    clean(&mut one, 0, 1, 0);
    assert!(files.row(&old).is_none());
    accepted(&mut two, attachment_get("second", &file_id(&new)));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn posting_and_cleaning_at_once_never_lose_a_file() {
    let fixture = Fixture::create();
    let (mut one, files) = start(&fixture);
    let mut two = Port::start(&fixture);
    resume(&mut two, &member('b'), "author-two");
    let mut posted = 0;
    for round in 0..12 {
        let id = upload(
            &mut one,
            "author",
            &format!("r{round}"),
            &STANDARD.encode([round]),
        );
        files.age(&id, 25);
        // Later rounds start in the second step.
        let second = round % 2 == 1;
        let reply = std::thread::scope(|scope| {
            let cleaner = scope.spawn(|| one.send(json!({"op":"clean_up"})));
            let reply = two.send(post_with(
                "author-two",
                "general",
                &format!("p{round}"),
                &id,
            ));
            assert_eq!(cleaner.join().unwrap()["ok"], true);
            reply
        });
        if second && files.row(&id).unwrap().contains_key("removeAfter") {
            files.end_delay(&id);
            one.send(json!({"op":"clean_up"}));
        }
        if reply["ok"] == true {
            posted += 1;
            accepted(&mut two, attachment_get("author-two", &id));
            one.send(json!({"op":"clean_up"}));
            accepted(&mut two, attachment_get("author-two", &id));
        } else {
            assert_eq!(reply["error"], "invalid", "{reply}");
        }
        std::thread::sleep(std::time::Duration::from_millis(1_050));
    }
    assert_eq!(
        files
            .db
            .collection::<Document>("messages")
            .count_documents(doc! {})
            .run()
            .checked(),
        posted
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_clean_up_is_short_and_stays_in_its_community() {
    let fixture = Fixture::create();
    let (mut port, files) = start(&fixture);
    let id = upload(&mut port, "author", "template", "dGVtcGxhdGU=");
    let mut row = files.row(&id).unwrap();
    let then = DateTime::from_millis(DateTime::now().timestamp_millis() - 25 * HOUR);
    let rows = |community: &str, count: usize| {
        (0..count)
            .map(|n| {
                let mut copy = row.clone();
                copy.insert(
                    "_id",
                    doc! {"origin":ORIGIN,"community":community,
                    "attachment":format!("att-{}", hash(&format!("{community}-{n}")))},
                );
                copy.insert("nonce", format!("copy-{n}"));
                copy.insert("createdAt", then);
                copy
            })
            .collect::<Vec<_>>()
    };
    let other = "0194ad36-298f-7b7a-aee5-a860e50fef24";
    let attachments = files.db.collection::<Document>("attachments");
    attachments.insert_many(rows(other, 3)).run().checked();
    attachments
        .insert_many(rows(COMMUNITY, 120))
        .run()
        .checked();
    row.clear();
    let mut total = 0;
    for run in 0.. {
        assert!(run < 20);
        let started = Instant::now();
        let reply = port.send(json!({"op":"clean_up"}));
        assert!(started.elapsed().as_secs() < 4);
        total += reply["setAside"].as_u64().unwrap();
        assert!(reply["setAside"].as_u64().unwrap() <= 50);
        if reply["more"] == false {
            break;
        }
    }
    assert_eq!(total, 120);
    let untouched = doc! {"_id.community": other, "revoked": false, "removeAfter": null};
    assert_eq!(attachments.count_documents(untouched).run().checked(), 3);
    accepted(&mut port, attachment_get("author", &id));
    // Every look goes through an index.
    let plan = files
        .db
        .run_command(doc! {"explain": {"find": "attachments", "filter": {
        "_id.origin": ORIGIN, "_id.community": COMMUNITY, "revoked": false,
        "removeAfter": null, "state": "pending", "createdAt": {"$lt": then}}},
        "verbosity": "queryPlanner"})
        .run()
        .checked();
    assert!(!plan.to_string().contains("COLLSCAN"));
}

/// The rows that the deletion of a message leaves behind.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn files_of_deleted_messages_go_with_what_is_left_of_their_rows() {
    let fixture = Fixture::create();
    let (mut port, files) = start(&fixture);
    let stored = upload(&mut port, "author", "stored", "c3RvcmVk");
    files.set(
        &stored,
        doc! {"$set": {"revoked": true, "state": "attached"},
        "$unset": {"filename": "", "contentType": "", "nonce": ""}},
    );
    // Enough of them would hide every other file, if they stayed.
    let rows = files.db.collection::<Document>("attachments");
    for n in 0..60 {
        let mut id = key();
        id.insert("attachment", format!("att-{n:064x}"));
        let row = doc! {"_id": id, "revoked": true, "state": "attached"};
        rows.insert_one(row).run().checked();
    }
    let mut removed = 0;
    for _ in 0..10 {
        let reply = port.send(json!({"op":"clean_up"}));
        assert_eq!((&reply["ok"], &reply["kept"]), (&json!(true), &json!(0)));
        removed += reply["removed"].as_u64().unwrap();
        if reply["more"] == false {
            break;
        }
    }
    assert_eq!(removed, 60);
    assert_eq!(files.on_disk().len(), 1);
    files.end_delay(&stored);
    clean(&mut port, 0, 1, 0);
    assert_eq!(files.row(&stored), None);
    assert!(files.on_disk().is_empty());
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
