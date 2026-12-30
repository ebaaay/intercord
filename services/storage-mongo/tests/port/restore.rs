//! `intercord-mongo --restore` against a real server.
use super::{
    backup::{names, reseal, rows, said, saved, target},
    init::contents,
    verify::populate,
    *,
};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::RawDocumentBuf;
use std::{
    collections::BTreeMap,
    fs::{DirBuilder, File},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Command,
};

const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef99";
const UNFINISHED: &str = "A restore of this community has not finished, and no worker serves it.";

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
type Rows = BTreeMap<String, Vec<Vec<u8>>>;

fn stored(db: &Database) -> Rows {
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

fn restore(fixture: &Fixture, backup: &Path) -> Command {
    let mut cmd = command(fixture);
    cmd.arg("--restore").arg(backup);
    cmd
}

fn copy(from: &Path, to: &Path) {
    let _ = fs::remove_dir_all(to);
    let copied = Command::new("cp").arg("-a").args([from, to]).status();
    assert!(copied.unwrap().success());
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
struct Source {
    fixture: Fixture,
    backup: PathBuf,
    rows: Rows,
}

impl Source {
    fn create() -> Self {
        let fixture = Fixture::create();
        let mut port = populate(&fixture);
        let long = "bG9uZ2Vy".repeat(500);
        let long = attachment_upload("bob", "general", &test_nonce(), "l", "text/plain", &long);
        assert_eq!(port.send(long)["ok"], true);
        let rows = stored(&fixture.database());
        assert!(rows.len() == collections().len() && rows.values().all(|rows| !rows.is_empty()));
        let backup = saved(&fixture, &target(&fixture)).0;
        Self {
            fixture,
            backup,
            rows,
        }
    }

    /// All of it is there, byte for byte, beside what was there before.
    #[track_caller]
    fn complete(&self, place: &Fixture, other: &Rows) {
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
            "if you accept them.",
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
    for (at, collection) in collections().iter().enumerate() {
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
    for collection in collections() {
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
    let polls = db.collection::<Document>("polls");
    polls
        .insert_one(doc! {"community":COMMUNITY})
        .run()
        .checked();
    refused(good(), "a collection that this version does not know");
    polls.drop().run().checked();
    let objects = place.dir.join("objects");
    let name = &names(&source.fixture.dir.join("objects"))[0];
    fs::write(objects.join(name), "x").unwrap();
    refused(good(), "already holds files of this community");
    refused(good(), "a new, empty directory, here and for the worker.");
    fs::remove_file(objects.join(name)).unwrap();

    assert!(contents(&db) == before && names(&objects).is_empty());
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
