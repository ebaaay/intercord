//! `intercord-mongo --restore` against a real server.
use super::{
    backup::{names, reseal, rows, said, saved, target},
    init::{contents, held, hold, release},
    verify::populate,
    *,
};
use intercord_storage_mongo::schema::{collections, Collection};
use mongodb::bson::{oid::ObjectId, RawDocumentBuf};
use std::{
    collections::BTreeMap,
    fs::{DirBuilder, File},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Output},
    thread,
    time::Duration,
};

pub const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef99";
/// In one message, which can have several hundred.
const WORDS: i64 = 50;
pub const UNFINISHED: &str =
    "A restore of this community has not finished, and no worker serves it.";

/// No command and no worker uses this community.
#[track_caller]
fn locked(place: &Fixture) {
    let refusals = [
        (&["--check"][..], 1, UNFINISHED),
        // The worker, as the gateway starts it.
        (&[], 1, ""),
        (&["--upgrade"], 1, UNFINISHED),
        (&["--verify"], 2, UNFINISHED),
    ];
    let refusals = refusals.map(|(args, code, reason)| {
        let mut cmd = command(place);
        let cmd = cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped());
        (
            args,
            code,
            reason,
            cmd.stderr(Stdio::piped()).spawn().unwrap(),
        )
    });
    for (args, code, reason, child) in refusals {
        let output = child.wait_with_output().unwrap();
        assert_eq!(
            output.status.code(),
            Some(code),
            "{args:?}: {}",
            said(&output)
        );
        assert!(output.stdout.is_empty() && said(&output).starts_with(reason));
    }
    assert!(!place.init(COMMUNITY, "Again").status.success());
}

/// Every row of the database as it is stored, in the order of its bytes.
pub type Rows = BTreeMap<String, Vec<Vec<u8>>>;

pub fn stored(db: &Database) -> Rows {
    let names = db.list_collection_names().run().checked().into_iter();
    let names = names.filter(|name| !name.starts_with("system."));
    let read = |name: String| {
        let found = db.collection::<RawDocumentBuf>(&name);
        let found = found
            .find(doc! {})
            .run()
            .checked()
            .map(|row| row.checked().into_bytes());
        let mut found: Vec<_> = found.collect();
        found.sort();
        (name, found)
    };
    names.map(read).collect()
}

pub fn restore(fixture: &Fixture, backup: &Path) -> Command {
    let mut cmd = command(fixture);
    cmd.arg("--restore").arg(backup);
    cmd
}

pub fn copy(from: &Path, to: &Path) {
    let _ = fs::remove_dir_all(to);
    let copied = Command::new("cp").arg("-a").args([from, to]).status();
    assert!(copied.unwrap().success());
}

pub fn signal(child: &Child, name: &str) {
    let mut kill = Command::new("kill");
    let sent = kill.args([name, &child.id().to_string()]).status();
    assert!(sent.unwrap().success());
}

/// It says this, and nothing was written.
#[track_caller]
fn refused(mut cmd: Command, reason: &str) {
    let output = cmd.output().unwrap();
    let said = said(&output);
    assert_eq!(output.status.code(), Some(2), "{reason}: {said}");
    assert!(said.contains(reason), "{reason}: {said}");
    assert!(said.ends_with("\nNothing was restored.\n"), "{said}");
}

/// A community with a row in every collection and two files, and its backup.
pub struct Source {
    pub fixture: Fixture,
    pub backup: PathBuf,
    pub rows: Rows,
}

impl Source {
    pub fn create() -> Self {
        let fixture = Fixture::create();
        let mut port = populate(&fixture);
        let long = "bG9uZ2Vy".repeat(500);
        let long = attachment_upload("bob", "general", &test_nonce(), "l", "text/plain", &long);
        assert_eq!(port.send(long)["ok"], true);
        let mut rows = stored(&fixture.database());
        assert!(rows.len() == collections().len() && rows.values().all(|rows| !rows.is_empty()));
        // A restore brings nobody's sign-in back, and no token of a bot.
        for name in ["bot_tokens", "sign_ins"] {
            rows.get_mut(name).unwrap().clear();
        }
        let backup = saved(&fixture, &target(&fixture)).0;
        Self {
            fixture,
            backup,
            rows,
        }
    }

    /// Nobody can use a restore that stopped, and it stays as it is. True if it
    /// never began.
    #[track_caller]
    pub fn closed(&self, place: &Fixture, other: &Rows) -> bool {
        let db = place.database();
        let now = stored(&db);
        for (name, rows) in other {
            assert!(rows.iter().all(|row| now[name].contains(row)), "{name}");
        }
        if now == *other {
            assert!(names(&place.dir.join("objects")).is_empty());
            return true;
        }
        locked(place);
        refused(restore(place, &self.backup), UNFINISHED);
        assert!(stored(&db) == now);
        false
    }

    /// All of it is there, byte for byte, beside what was there before.
    #[track_caller]
    pub fn complete(&self, place: &Fixture, other: &Rows) {
        let mut expected = self.rows.clone();
        for (name, rows) in &mut expected {
            rows.extend(other.get(name).into_iter().flatten().cloned());
            rows.sort();
        }
        let now = stored(&place.database());
        for (name, rows) in &expected {
            assert!(*rows == now[name], "{name}");
        }
        assert_eq!(now.len(), expected.len());
        let [from, to] = [&self.fixture, place].map(|fixture| fixture.dir.join("objects"));
        assert_eq!(names(&from), names(&to));
        for name in names(&to) {
            assert!(fs::read(from.join(&name)).unwrap() == fs::read(to.join(&name)).unwrap());
            let mode = fs::metadata(to.join(&name)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let output = command(place).arg("--verify").output().unwrap();
        assert_eq!(output.status.code(), Some(0), "{}", said(&output));
        check(place, true);
    }
}

/// Remove this community by hand, as only a test may.
pub fn clear(place: &Fixture) {
    // A killed run can hold the mark.
    place.end_sessions();
    let ours = ["_id", "_id.scope", "_id.member"].map(|at| {
        doc! {format!("{at}.origin"):ORIGIN,format!("{at}.community"):COMMUNITY}
    });
    let db = place.database();
    for collection in collections() {
        let rows = db.collection::<Document>(collection.name);
        rows.delete_many(doc! {"$or":ours.to_vec()}).run().checked();
    }
    let objects = place.dir.join("objects");
    for name in names(&objects) {
        fs::remove_file(objects.join(name)).unwrap();
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_with_the_mark_is_closed() {
    let fixture = Fixture::create();
    let mut port = populate(&fixture);
    let db = fixture.database();
    let policies = db.collection::<Document>("policies");
    let policy = policies
        .find_one(doc! {"_id":key()})
        .run()
        .checked()
        .unwrap();
    let mark = doc! {"_id":key(),"restoring":"now"};
    policies
        .replace_one(doc! {"_id":key()}, &mark)
        .run()
        .checked();
    let before = contents(&db);
    // Also one that was already running.
    for request in [json!({"op":"ping"}), history("bob"), post("bob", "x")] {
        port.reject(request, "unavailable");
    }
    locked(&fixture);
    let mut backup = command(&fixture);
    let output = backup
        .arg("--backup")
        .arg(target(&fixture))
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(said(&output).starts_with(UNFINISHED), "{}", said(&output));
    assert!(contents(&db) == before);
    policies.replace_one(mark, policy).run().checked();
    assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_comes_back_and_goes_on() {
    let source = Source::create();
    let place = Fixture::empty(&[]);
    assert!(place.open(OTHER, "Other"));
    let other = stored(&place.database());
    let output = restore(&place, &source.backup).output().unwrap();
    let report = said(&output);
    assert_eq!(output.status.code(), Some(0), "{report}");
    assert_eq!(report.matches("No problems found.").count(), 2, "{report}");
    assert!(report.contains("\nRestored the community as it was at 20"));
    source.complete(&place, &other);
    // A worker that uses another directory than the restore.
    let empty = place.dir.join("empty");
    DirBuilder::new().mode(0o700).create(&empty).unwrap();
    let mut verify = command(&place);
    verify.env("INTERCORD_ATTACHMENT_OBJECT_DIR", &empty);
    let output = verify.arg("--verify").output().unwrap();
    assert_eq!(output.status.code(), Some(1), "{}", said(&output));
    assert!(said(&output).contains("attachments: files that are missing: "));
    refused(restore(&place, &source.backup), "already has data in the");
    source.complete(&place, &other);

    // Bob and Cara sign in without joining again. Dan was kicked, and Frank is
    // still banned.
    let id = |letter: char| format!("m_{}", letter.to_string().repeat(43));
    let mut port = Port::start(&place);
    port.reject(history("bob"), "unauthorized");
    for (letter, seed, active) in [('b', "b2", true), ('c', "c2", true), ('d', "d2", false)] {
        assert_eq!(port.send(proof(&id(letter), seed, None))["active"], active);
    }
    port.reject(proof(&id('f'), "f2", Some(2)), "banned");
    let read = port.send(history("c2"))["messages"].clone();
    let before = read.as_array().unwrap().len();
    assert_eq!(read[0]["content"], "a private message");
    let file = &read[1]["attachments"][0]["id"];
    let file = port.send(attachment_get("c2", file.as_str().unwrap()));
    assert_eq!(file["attachment"]["data"], "aGVsbG8=");
    let mut new = post("b2", "after the restore");
    new["nonce"] = json!(test_nonce());
    assert_eq!(port.send(new)["ok"], true);
    let read = port.send(history("c2"))["messages"].clone();
    assert_eq!(read.as_array().unwrap().len(), before + 1);
    assert_eq!(read[before]["content"], "after the restore");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_refused_restore_changes_nothing() {
    let source = Source::create();
    let place = Fixture::empty(&[]);
    assert!(place.open(OTHER, "Other"));
    let db = place.database();
    // Made again only by a restore that begins.
    let lacks = || {
        db.collection::<Document>("forum_nonces")
            .drop()
            .run()
            .checked()
    };
    lacks();
    let before = contents(&db);
    let good = || restore(&place, &source.backup);

    // Settings that do not fit.
    let mut usage = command(&place);
    usage.arg("--restore");
    refused(usage, "--restore needs one backup.");
    refused(restore(&place, &place.dir), "it has no manifest");
    for (name, value) in [
        ("INTERCORD_COMMUNITY_ID", OTHER),
        ("INTERCORD_ORIGIN", "https://other.test"),
    ] {
        let mut cmd = good();
        cmd.env(name, value);
        refused(
            cmd,
            &format!("This is a backup of community {COMMUNITY} at {ORIGIN}."),
        );
    }
    let mut cmd = good();
    cmd.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    refused(cmd, "INTERCORD_ATTACHMENT_OBJECT_DIR is missing");
    let mut cmd = good();
    cmd.stdout(File::options().write(true).open("/dev/full").unwrap());
    refused(cmd, "The result could not be printed.");

    // Enough for --init, but not to open a community.
    place.grant(Some(&[
        "find",
        "insert",
        "listCollections",
        "listIndexes",
        "createIndex",
    ]));
    refused(good(), "The database user lacks a right");
    place.grant(None);
    lacks();

    // Backups that are damaged, unsound or newer.
    let bad = place.dir.join("bad");
    let fresh = || copy(&source.backup, &bad);
    for file in ["rows/audit.bson", &format!("files/{}", hash("hello"))] {
        fresh();
        let mut bytes = fs::read(bad.join(file)).unwrap();
        bytes[3] ^= 1;
        fs::write(bad.join(file), bytes).unwrap();
        refused(restore(&place, &bad), "The backup has the problems above");
    }
    type Change = fn(&mut Value, &mut Vec<Document>);
    let changes: [(&str, Change, &str); 3] = [
        (
            "audit",
            |manifest, _| manifest["sound"] = json!(false),
            "backup: problems that it does not name",
        ),
        (
            "nonces",
            |_, rows| drop(rows.remove(0)),
            "The backup has the problems above",
        ),
        (
            "upgrades",
            |_, rows| drop(rows[0].insert("oldestWorker", 99)),
            "A newer version of",
        ),
    ];
    for (name, change, reason) in changes {
        fresh();
        reseal(&bad, name, change);
        refused(restore(&place, &bad), reason);
    }
    // One row of another community in any file.
    for (at, collection) in saved_collections().iter().enumerate() {
        fresh();
        reseal(&bad, collection.name, |_, rows| {
            let id = rows[0].get_document_mut("_id").unwrap();
            let nested = ["scope", "member"]
                .into_iter()
                .find(|at| id.get_document(at).is_ok());
            let id = match nested {
                Some(at) => id.get_document_mut(at).unwrap(),
                None => id,
            };
            match at % 2 {
                0 => id.insert("community", OTHER),
                _ => id.insert("origin", "https://other.test"),
            };
        });
        refused(restore(&place, &bad), "a row in it is not of its community");
    }

    // Not even an empty collection was made.
    assert!(contents(&db) == before);

    // A place that has one row or one file of this community.
    for collection in saved_collections() {
        let found = db.collection::<RawDocumentBuf>(collection.name);
        let row = rows(&source.backup, collection.name).remove(0);
        found.insert_one(&row).run().checked();
        let reason = format!("already has data in the collection {}.", collection.name);
        refused(good(), &reason);
        let id = row.get_document("_id").unwrap().to_raw_document_buf();
        let gone = found.delete_one(doc! {"_id":Document::try_from(id).unwrap()});
        assert_eq!(gone.run().checked().deleted_count, 1);
    }
    lacks();
    let unknown = db.collection::<Document>("stickers");
    unknown
        .insert_one(doc! {"community":COMMUNITY})
        .run()
        .checked();
    refused(good(), "a collection that this version does not know");
    unknown.drop().run().checked();
    let objects = place.dir.join("objects");
    let name = &names(&source.fixture.dir.join("objects"))[0];
    fs::write(objects.join(name), "x").unwrap();
    refused(good(), "already holds files of this community");
    refused(good(), "a new, empty directory, here and for the worker.");
    fs::remove_file(objects.join(name)).unwrap();

    assert!(contents(&db) == before && names(&objects).is_empty());
}

/// A place with another community, where the server can fail on purpose.
pub struct Trial {
    pub source: Source,
    pub place: Fixture,
    pub admin: Database,
    pub other: Rows,
}

/// What a backup holds.
pub fn saved_collections() -> Vec<&'static Collection> {
    let all = collections().into_iter();
    all.filter(|collection| collection.saved).collect()
}

/// The last write, which opens the community. Before it come one that finds
/// nothing, the mark, a change of the mark and the rows for each other collection,
/// and a change of the mark for each of two files.
pub fn last() -> i32 {
    2 * saved_collections().len() as i32 + 2
}

/// The same, if only updates count.
fn last_update() -> i32 {
    saved_collections().len() as i32 + 2
}

impl Trial {
    pub fn create() -> Self {
        let place = Fixture::empty(&["enableTestCommands=1", "transactionLifetimeLimitSeconds=4"]);
        assert!(place.open(OTHER, "Other"));
        let (admin, other) = (place.admin(), stored(&place.database()));
        let source = Source::create();
        Self {
            source,
            place,
            admin,
            other,
        }
    }

    /// Restore, and do something while the server holds this write.
    pub fn during(&self, backup: &Path, write: i32, act: impl Fn(&mut Child)) -> Output {
        self.holding(&["insert", "update"], write, 250, backup, act)
    }

    pub fn holding(
        &self,
        commands: &[&str],
        first: i32,
        milliseconds: i32,
        backup: &Path,
        act: impl Fn(&mut Child),
    ) -> Output {
        let cmd = restore(&self.place, backup);
        let (held, output) = self.holding_any(cmd, commands, first, milliseconds, act);
        assert!(held, "too few writes");
        output
    }

    /// The same for any command. Also returns whether it came that far.
    pub fn holding_any(
        &self,
        mut cmd: Command,
        commands: &[&str],
        first: i32,
        milliseconds: i32,
        act: impl Fn(&mut Child),
    ) -> (bool, Output) {
        let count = hold(&self.admin, commands, first, milliseconds);
        let mut child = cmd
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let held = held(&self.admin, &mut child, count);
        if held {
            act(&mut child);
        }
        release(&self.admin);
        (held, child.wait_with_output().unwrap())
    }

    /// Kill a restore after this time. If it is open then, all of it is there.
    /// The process can end a moment after its last write. Returns whether it was
    /// killed and open.
    fn killed_after(&self, wait: Duration) -> bool {
        let mut cmd = restore(&self.place, &self.source.backup);
        let cmd = cmd.stdout(Stdio::null()).stderr(Stdio::null());
        let mut child = cmd.spawn().unwrap();
        thread::sleep(wait);
        child.kill().unwrap();
        let ended = child.wait().unwrap().success();
        // The server still carries out what it has received.
        thread::sleep(Duration::from_millis(200));
        let policies = self.place.database().collection::<Document>("policies");
        let policy = policies.find_one(doc! {"_id":key()}).run().checked();
        let open = policy.is_some_and(|row| !row.contains_key("restoring"));
        assert!(open || !ended);
        if open {
            self.complete();
        } else {
            self.source.closed(&self.place, &self.other);
            clear(&self.place);
        }
        open && !ended
    }

    /// Restore while each of these commands fails after the first ones.
    fn failing(&self, commands: &[&str], first: i32, fault: Document) -> Output {
        let mut data = doc! {"failCommands":commands};
        data.extend(fault);
        self.place.fail_commands(doc! {"skip":first}, data);
        let output = restore(&self.place, &self.source.backup).output().unwrap();
        release(&self.admin);
        output
    }

    /// It stopped halfway for this reason, says what to do and is closed.
    #[track_caller]
    fn stopped(&self, output: &Output, reason: &str) {
        let said = said(output);
        assert_eq!(output.status.code(), Some(2), "{said}");
        assert!(
            said.contains(&format!(
                "The restore stopped: {reason}. Correct that first."
            )) && said.contains(&format!("\n{UNFINISHED}")),
            "{said}"
        );
        assert!(!said.contains("Nothing was restored."), "{said}");
        self.source.closed(&self.place, &self.other);
        clear(&self.place);
    }

    #[track_caller]
    fn complete(&self) {
        self.source.complete(&self.place, &self.other);
        clear(&self.place);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn killed_at_every_write_it_stays_closed() {
    let trial = Trial::create();
    for write in 0..=last() {
        trial.during(&trial.source.backup, write, |child| child.kill().unwrap());
        // The server still carries out what it was holding.
        thread::sleep(Duration::from_millis(400));
        if write == last() {
            trial.complete();
        } else {
            let nothing = trial.source.closed(&trial.place, &trial.other);
            assert_eq!(nothing, write == 0);
            clear(&trial.place);
        }
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn stopped_by_a_fault_it_stays_closed() {
    let mut trial = Trial::create();
    // Killed at any moment, also between two files.
    for wait in (0..600).step_by(60) {
        trial.killed_after(Duration::from_millis(wait));
    }
    // The connection is gone from this write on, or the server's disk is full.
    let reason = "MongoDB is not available, has no space left or refused a request";
    for write in [1, 2, last() - 1] {
        for fault in [doc! {"closeConnection":true}, doc! {"errorCode":14031}] {
            if write == 1 {
                // The mark itself: nothing has begun, so nothing is unfinished.
                let output = trial.failing(&["insert", "update"], write, fault);
                let said = said(&output);
                assert!(!said.contains(UNFINISHED), "{said}");
                assert!(said.ends_with("\nNothing was restored.\n"), "{said}");
                assert!(trial.source.closed(&trial.place, &trial.other));
                continue;
            }
            trial.stopped(&trial.failing(&["insert", "update"], write, fault), reason);
        }
    }
    // The last write is lost, or only the answer to it.
    for (fault, arrives) in [
        (doc! {"closeConnection":true}, false),
        (doc! {"writeConcernError":{"code":64,"errmsg":"lost"}}, true),
    ] {
        let output = trial.failing(&["update"], last_update(), fault);
        assert_eq!(output.status.code(), Some(2), "{}", said(&output));
        assert!(
            said(&output).ends_with("If not, it says what to do.\n"),
            "{}",
            said(&output)
        );
        if arrives {
            trial.complete();
        } else {
            assert!(!trial.source.closed(&trial.place, &trial.other));
            clear(&trial.place);
        }
    }
    // No space for the longer file.
    let real = restore(&trial.place, &trial.source.backup);
    let mut full = Command::new("bash");
    full.env_clear()
        .envs(real.get_envs().filter_map(|(k, v)| Some((k, v?))))
        .args(["-c", "trap '' XFSZ; ulimit -f 1; exec \"$@\"", "-"])
        .arg(real.get_program())
        .args(real.get_args());
    let full = full.output().unwrap();
    trial.stopped(
        &full,
        "an attachment file could not be written: file too large",
    );
    // The server is gone before the mark is written.
    let count = hold(&trial.admin, &["insert"], 0, 2_000);
    let mut cmd = restore(&trial.place, &trial.source.backup);
    let cmd = cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    assert!(held(&trial.admin, &mut child, count));
    trial.place.stop();
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(2), "{}", said(&output));
    let reason = "if it names no unfinished restore, run this again.";
    assert!(said(&output).contains(reason), "{}", said(&output));
    trial.place.start();
    assert!(trial.source.closed(&trial.place, &trial.other));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_change_during_a_restore_is_noticed() {
    let trial = Trial::create();
    // The backup, after it was proven: before and while it is written.
    let bad = trial.place.dir.join("bad");
    for write in [1, 2] {
        copy(&trial.source.backup, &bad);
        let output = trial.during(&bad, write, |_| {
            // A time by a millisecond, which no other check notices.
            let path = bad.join("rows/proofs.bson");
            let mut bytes = fs::read(&path).unwrap();
            let at = bytes.windows(8).position(|name| name == b"expires\0");
            bytes[at.unwrap() + 8] ^= 1;
            fs::write(path, bytes).unwrap();
        });
        trial.stopped(
            &output,
            "the backup could not be read, or changed meanwhile",
        );
    }
    // Something removes a row that nothing else refers to.
    let output = trial.during(&trial.source.backup, last() - 1, |_| {
        let reads = trial.place.database().collection::<Document>("read_states");
        let gone = reads.delete_one(doc! {}).run().checked();
        assert_eq!(gone.deleted_count, 1);
    });
    trial.stopped(
        &output,
        "MongoDB does not hold what the backup holds in read_states",
    );
    let output = restore(&trial.place, &trial.source.backup)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    trial.complete();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn all_of_it_is_compared() {
    let trial = Trial::create();
    let db = trial.place.database();
    // One more row in every collection. Those that expire are not compared, and
    // the join policy is not there yet.
    let compared = saved_collections()
        .into_iter()
        .map(|collection| collection.name);
    let compared: Vec<_> = compared
        .filter(|name| !["policies", "proofs"].contains(name))
        .collect();
    let mut id = key();
    id.insert("extra", "x");
    // The server holds each write that follows too, but not this kind.
    let writes = ["insert", "update"];
    let output = trial.holding(&writes, last() - 1, 3_000, &trial.source.backup, |_| {
        for name in &compared {
            let rows = db.collection::<Document>(name);
            let row = rows.find_one_and_update(doc! {"_id":&id}, doc! {"$set":{"x":1}});
            row.upsert(true).run().checked();
        }
    });
    let every = compared.join(", ");
    let reason = format!("MongoDB does not hold what the backup holds in {every}");
    trial.stopped(&output, &reason);

    // A file goes away once all are written.
    let objects = trial.place.dir.join("objects");
    let gone = std::cell::Cell::new(false);
    for step in 0.. {
        let lists = ["listCollections"];
        let output = trial.holding(&lists, step, 250, &trial.source.backup, |_| {
            if let [name, _] = &names(&objects)[..] {
                fs::remove_file(objects.join(name)).unwrap();
                gone.set(true);
            }
        });
        if gone.get() {
            assert!(said(&output).contains("PROBLEM attachments: files that are missing: 1"));
            trial.stopped(&output, "what was written has the problems above");
            break;
        }
        assert_eq!(output.status.code(), Some(0), "{}", said(&output));
        trial.complete();
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_restore_opens_only_what_it_wrote() {
    let trial = Trial::create();
    let db = trial.place.database();
    let policies = db.collection::<Document>("policies");
    let marked = || policies.find_one(doc! {"_id":key()}).run().checked();
    let first = std::cell::RefCell::new(None);
    trial.during(&trial.source.backup, last(), |_| {
        *first.borrow_mut() = marked();
    });
    clear(&trial.place);
    let first = first.into_inner().unwrap();
    assert!(first.contains_key("restoring"));
    // The mark of another run is there when the policy is about to replace it.
    let output = trial.holding(
        &["update"],
        last_update(),
        2_000,
        &trial.source.backup,
        |_| {
            assert_ne!(marked().unwrap(), first);
            let replaced = policies.find_one_and_replace(doc! {"_id":key()}, &first);
            assert!(replaced.run().checked().is_some());
        },
    );
    assert_eq!(output.status.code(), Some(2), "{}", said(&output));
    assert_eq!(marked().unwrap(), first);
    locked(&trial.place);
    clear(&trial.place);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn more_rows_than_one_batch_come_back() {
    let trial = Trial::create();
    let large = trial.place.dir.join("large");
    copy(&trial.source.backup, &large);
    reseal(&large, "audit_log", |_, rows| {
        // Its number is the time and then 22 bits of chance.
        let row = rows[0].clone();
        let time = row.get_document("_id").unwrap().get_i64("entry").unwrap() >> 22 << 22;
        *rows = (1..=10_001)
            .map(|chance| {
                let mut row = row.clone();
                let id = row.get_document_mut("_id").unwrap();
                id.insert("entry", time | chance);
                row
            })
            .collect();
    });
    let mut expected: Vec<_> = rows(&large, "audit_log")
        .into_iter()
        .map(RawDocumentBuf::into_bytes)
        .collect();
    expected.sort();
    // Two writes more than usual, so they were sent in two parts.
    let output = trial.during(&large, last() + 2, |_| {});
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    let now = stored(&trial.place.database());
    assert_eq!(expected.len(), 10_001);
    let others = trial.other.get("audit_log").map_or(0, Vec::len);
    assert_eq!(now["audit_log"].len(), expected.len() + others);
    assert!(expected
        .iter()
        .all(|row| now["audit_log"].binary_search(row).is_ok()));
}

/// Every word is an entry in an index, and MongoDB must hold all that one
/// transaction changes in its cache, 256 MB here as on an installed host.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn messages_with_many_words_come_back() {
    let trial = Trial::create();
    let large = trial.place.dir.join("large");
    copy(&trial.source.backup, &large);
    reseal(&large, "message_search", |_, rows| {
        let row = rows[0].clone();
        *rows = (1_000..11_000_i64)
            .map(|seq| {
                let mut row = row.clone();
                row.get_document_mut("_id").unwrap().insert("seq", seq);
                let words = (0..WORDS).map(|word| format!("{:06}", seq * 7 % 1_000 * 100 + word));
                row.insert("tokens", words.collect::<Vec<_>>());
                row
            })
            .collect();
    });
    let output = restore(&trial.place, &large).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    let now = stored(&trial.place.database());
    let others = trial.other.get("message_search").map_or(0, Vec::len);
    assert_eq!(now["message_search"].len(), 10_000 + others);
    // The same for a removal.
    let policies = trial.place.database().collection::<Document>("policies");
    let mark = doc! {"_id":key(),"restoring":ObjectId::new()};
    let marked = policies.replace_one(doc! {"_id":key()}, mark).run();
    assert_eq!(marked.checked().modified_count, 1);
    let mut removal = command(&trial.place);
    let removal = removal.arg("--remove-unfinished-restore");
    let output = removal.arg(&trial.source.backup).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    assert!(stored(&trial.place.database()) == trial.other);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_restore_that_lost_its_mark_writes_nothing_more() {
    let trial = Trial::create();
    let db = trial.place.database();
    let policies = db.collection::<Document>("policies");
    let other = doc! {"_id":key(),"restoring":"another run"};
    let objects = trial.place.dir.join("objects");
    // Before and after rows, in the middle, and before each file.
    for write in [2, 3, 20, 21, last() - 2, last() - 1] {
        let then = std::cell::RefCell::new(None);
        let output = trial.during(&trial.source.backup, write, |child| {
            // It falls asleep with an open transaction, and MongoDB ends that.
            let sleeps = write % 2 == 0;
            if sleeps {
                signal(child, "-STOP");
                thread::sleep(Duration::from_millis(400));
                trial.place.end_sessions();
            }
            // Otherwise this waits for a batch that is on its way.
            let replaced = policies.find_one_and_replace(doc! {"_id":key()}, &other);
            assert!(replaced.run().checked().is_some());
            *then.borrow_mut() = Some((stored(&db), names(&objects)));
            if sleeps {
                signal(child, "-CONT");
            }
        });
        let said = said(&output);
        assert_eq!(output.status.code(), Some(2), "{said}");
        assert!(
            said.contains("Another run has taken over this restore"),
            "{said}"
        );
        assert!(
            then.into_inner().unwrap() == (stored(&db), names(&objects)),
            "{write}"
        );
        clear(&trial.place);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_largest_rows_come_back() {
    const MOST: usize = 16 * 1024 * 1024;
    let trial = Trial::create();
    let large = trial.place.dir.join("large");
    copy(&trial.source.backup, &large);
    // The most that MongoDB stores, inline files of 8 MiB, which are the largest
    // rows of today, and pictures. Only these rows may have more fields.
    let sizes = [
        MOST, 11_300_000, 11_300_000, 1_500_000, 1_500_000, 1_500_000,
    ];
    reseal(&large, "upgrades", |_, rows| {
        for (at, size) in sizes.into_iter().enumerate() {
            let mut id = key();
            id.insert("upgrade", format!("later-{at}"));
            let mut row = doc! {"_id":id,"oldestWorker":1,"appliedAt":DateTime::now(),"x":""};
            let rest = size - RawDocumentBuf::try_from(&row).unwrap().as_bytes().len();
            row.insert("x", "x".repeat(rest));
            rows.push(row);
        }
    });
    let output = restore(&trial.place, &large).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    let now = stored(&trial.place.database());
    let saved = rows(&large, "upgrades")
        .into_iter()
        .map(RawDocumentBuf::into_bytes);
    let saved: Vec<_> = saved.collect();
    assert!(saved.iter().any(|row| row.len() == MOST));
    assert!(saved.iter().all(|row| now["upgrades"].contains(row)));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn missing_upgrade_steps_stay_missing() {
    let source = Source::create();
    // As saved by a version from before the word index and the steps.
    let bad = source.fixture.dir.join("old");
    copy(&source.backup, &bad);
    reseal(&bad, "upgrades", |manifest, rows| {
        rows.clear();
        manifest["upgrades"] = json!([]);
        let collections = manifest["collections"].as_array_mut().unwrap();
        collections.retain(|entry| entry["name"] != "message_search");
        fs::remove_file(bad.join("rows/message_search.bson")).unwrap();
    });

    let place = Fixture::empty(&[]);
    let output = restore(&place, &bad).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    assert!(said(&output).contains("NOT CHECKED upgrades"));
    let rows = stored(&place.database());
    assert!(rows["upgrades"].is_empty() && rows["message_search"].is_empty());
    assert!(rows["messages"] == source.rows["messages"]);
    let output = command(&place).arg("--check").output().unwrap();
    assert_eq!(output.status.code(), Some(3));
    assert!(said(&output).contains("intercord-mongo --upgrade"));
    upgrade::upgrade(&place);
    check(&place, true);
}
