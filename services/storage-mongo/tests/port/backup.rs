//! `intercord-mongo --backup` against a real server.
use super::{
    message_actions::{delete, say},
    verify::{populate, RIGHTS},
    *,
};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::RawDocumentBuf;
use std::{
    fs::{DirBuilder, File, Permissions},
    os::unix::fs::{symlink, DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Output},
    thread,
    time::{Duration, Instant},
};

fn target(fixture: &Fixture) -> PathBuf {
    let path = fixture.dir.join("backups");
    DirBuilder::new().mode(0o700).create(&path).unwrap();
    path
}

fn backing_up(fixture: &Fixture, target: &Path) -> Command {
    // Modes must not depend on the umask, and CI has a strict one.
    let real = command(fixture);
    let mut cmd = Command::new("sh");
    cmd.env_clear()
        .envs(real.get_envs().filter_map(|(k, v)| Some((k, v?))))
        .args(["-c", "umask 022; exec \"$@\"", "-"])
        .arg(real.get_program())
        .args(real.get_args())
        .arg("--backup")
        .arg(target);
    cmd
}

fn said(output: &Output) -> String {
    let text = |bytes: &[u8]| String::from_utf8(bytes.to_vec()).unwrap();
    text(&output.stdout) + &text(&output.stderr)
}

fn names(directory: &Path) -> Vec<String> {
    let entries = fs::read_dir(directory).unwrap();
    let mut names: Vec<_> = entries
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

/// What has the name of a backup, oldest first.
fn backups(target: &Path) -> Vec<PathBuf> {
    let names = names(target).into_iter();
    let names = names.filter(|name| name.starts_with("intercord-"));
    names.map(|name| target.join(name)).collect()
}

/// The manifest, if it fits every file and names them all.
#[track_caller]
fn intact(backup: &Path) -> Value {
    let read = |name: &str| fs::read(backup.join(name)).unwrap();
    let digest = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
    let text = read("manifest.json");
    let sum = format!("{}  manifest.json\n", digest(&text));
    assert_eq!(read("manifest.sha256"), sum.as_bytes());
    let top = ["files", "manifest.json", "manifest.sha256", "rows"];
    assert_eq!(names(backup), top);
    let manifest: Value = serde_json::from_slice(&text).unwrap();
    let fits = |path: String, sha256: &str, size: &Value| {
        let bytes = read(&path);
        assert!(digest(&bytes) == sha256 && *size == bytes.len(), "{path}");
    };
    let collections = manifest["collections"].as_array().unwrap();
    for entry in collections {
        let [name, sha256] = ["name", "sha256"].map(|field| entry[field].as_str().unwrap());
        fits(format!("rows/{name}.bson"), sha256, &entry["bytes"]);
    }
    let files = manifest["attachments"].as_object().unwrap();
    for (sha256, size) in files {
        fits(format!("files/{sha256}"), sha256, size);
    }
    let found = ["rows", "files"].map(|directory| names(&backup.join(directory)).len());
    assert_eq!(found, [collections.len(), files.len()]);
    manifest
}

#[track_caller]
fn saved(fixture: &Fixture, target: &Path) -> (PathBuf, Value) {
    let before = backups(target).len();
    let output = backing_up(fixture, target).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    let after = backups(target);
    assert_eq!(after.len(), before + 1);
    let path = after.last().unwrap().clone();
    assert!(said(&output).contains(&format!("\nSaved {}.\n", path.display())));
    let manifest = intact(&path);
    assert_eq!(manifest["sound"], true);
    (path, manifest)
}

/// No backup, a reason, and nothing left behind.
#[track_caller]
fn none(target: &Path, output: Output, reason: &str) {
    let said = said(&output);
    assert_eq!(output.status.code(), Some(2), "{said}");
    assert!(output.stdout.is_empty() && said.contains(reason), "{said}");
    assert!(said.ends_with("\nNo backup was made.\n"), "{said}");
    let left = names(target);
    assert!(left.iter().all(|name| name.ends_with(".lock")), "{left:?}");
}

fn rows(backup: &Path, collection: &str) -> Vec<RawDocumentBuf> {
    let bytes = fs::read(backup.join(format!("rows/{collection}.bson"))).unwrap();
    let (mut rest, mut rows) = (&bytes[..], Vec::new());
    while !rest.is_empty() {
        let length = i32::from_le_bytes(rest[..4].try_into().unwrap()) as usize;
        let (row, after) = rest.split_at(length);
        rows.push(RawDocumentBuf::from_bytes(row.to_vec()).unwrap());
        rest = after;
    }
    rows
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_in_use_can_be_saved() {
    let fixture = Fixture::create();
    let mut port = populate(&fixture);
    let db = fixture.database();
    let other = "0194ad36-298f-7b7a-aee5-a860e50fef99";
    assert!(fixture.open(other, "Other"));
    let other = other.as_bytes();
    // The worker keeps the file of a deleted message, but a backup must not.
    let upload = attachment_upload(
        "bob",
        "general",
        &test_nonce(),
        "x",
        "text/plain",
        "c2VjcmV0",
    );
    let mut message = say("bob", "general", "with-file", "");
    message["attachments"] = json!([port.send(upload)["attachment"]["id"]]);
    let id = port.send(message)["message"]["id"].clone();
    let gone = port.send(delete("bob", "general", id.as_str().unwrap(), "gone"));
    assert_eq!(gone["ok"], true, "{gone}");
    assert_eq!(names(&fixture.dir.join("objects")).len(), 2);

    // The rights to read are enough, and nothing changes.
    let target = target(&fixture);
    let before = init::contents(&db);
    fixture.grant(Some(RIGHTS));
    let (first, manifest) = saved(&fixture, &target);
    fixture.grant(None);
    assert!(init::contents(&db) == before);

    // Exactly this community's rows, byte for byte, and the file that is left.
    assert_eq!(manifest["format"], 1);
    assert_eq!(manifest["program"], env!("CARGO_PKG_VERSION"));
    assert_eq!(manifest["worker"], 1);
    assert_eq!(
        manifest["upgrades"],
        json!(["attach-files", "message-search"])
    );
    assert_eq!(manifest["origin"], ORIGIN);
    assert_eq!(manifest["community"], COMMUNITY);
    let listed = manifest["collections"].as_array().unwrap();
    assert_eq!(listed.len(), collections().len());
    for (collection, entry) in collections().iter().zip(listed) {
        let stored = db.collection::<RawDocumentBuf>(collection.name);
        let stored = stored.find(doc! {}).run().checked().map(Checked::checked);
        let sorted = |rows: Vec<RawDocumentBuf>| {
            let rows = rows.into_iter().map(RawDocumentBuf::into_bytes);
            rows.collect::<std::collections::BTreeSet<_>>()
        };
        let theirs = |row: &RawDocumentBuf| row.as_bytes().windows(36).any(|id| id == other);
        let stored = sorted(stored.filter(|row| !theirs(row)).collect());
        let found = sorted(rows(&first, collection.name));
        assert_eq!(entry["rows"], found.len());
        assert!(!stored.is_empty() && stored == found, "{}", collection.name);
    }
    assert_eq!(names(&first.join("files")), [hash("hello")]);

    // Nobody else on this machine can open it, and it lacks the password.
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let password = uri.split(['@', ':']).nth(2).unwrap();
    assert_eq!(password.len(), 64);
    let script = "find \"$1\" -perm /077; grep -r \"$2\" \"$1\"";
    let mut look = Command::new("sh");
    look.args(["-c", script, "-"]).arg(&first).arg(password);
    assert_eq!(said(&look.output().unwrap()), "");

    // While others write, each backup holds one moment, or it would not be sound.
    let end = Instant::now() + Duration::from_secs(60);
    let audited = thread::scope(|scope| {
        let backups =
            scope.spawn(|| [(); 4].map(|()| rows(&saved(&fixture, &target).0, "audit").len()));
        let eve = format!("m_{}", "e".repeat(43));
        for generation in (4..).step_by(2) {
            if backups.is_finished() || Instant::now() > end {
                break;
            }
            let seed = test_nonce();
            assert_eq!(port.send(proof(&eve, &seed, Some(generation)))["ok"], true);
            port.send(json!({"op":"leave","session":hash(&seed)}));
        }
        backups.join().unwrap()
    });
    assert!(audited.is_sorted_by(|a, b| a < b), "{audited:?}");

    // One that still needs --upgrade is saved as it is.
    let upgrades = db.collection::<Document>("upgrades");
    let own =
        upgrades.find_one_and_delete(doc! {"_id.community":COMMUNITY,"_id.upgrade":"attach-files"});
    let finished = own.run().checked().unwrap();
    let (path, manifest) = saved(&fixture, &target);
    assert_eq!(manifest["upgrades"], json!(["message-search"]));
    assert_eq!(rows(&path, "upgrades").len(), 1);
    upgrades.insert_one(finished).run().checked();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_a_complete_backup_gets_a_name() {
    let fixture = Fixture::empty(&[]);
    fixture.skip_final_check("it changes an upgrade and removes a receipt by hand");
    let target = target(&fixture);
    let run = |target: &Path| backing_up(&fixture, target).output().unwrap();
    none(&target, run(&target), "This community does not exist.");
    assert!(fixture.open(COMMUNITY, "Retro Games"));
    drop(populate(&fixture));
    let db = fixture.database();

    // Places that cannot hold a backup, or that others can open.
    none(&target, run(Path::new("backups")), "an absolute path");
    none(&target, run(&fixture.dir.join("no")), "does not exist");
    let link = fixture.dir.join("link");
    symlink(&target, &link).unwrap();
    none(&target, run(&link), "and not a link");
    fs::set_permissions(&target, Permissions::from_mode(0o701)).unwrap();
    none(&target, run(&target), "mode 0700");
    fs::set_permissions(&target, Permissions::from_mode(0o700)).unwrap();
    let mut blind = backing_up(&fixture, &target);
    blind.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    let blind = blind.output().unwrap();
    none(&target, blind, "INTERCORD_ATTACHMENT_OBJECT_DIR is missing");

    // One at a time.
    let lock = File::open(target.join(format!(".intercord-{COMMUNITY}.lock"))).unwrap();
    lock.lock().unwrap();
    none(&target, run(&target), "Another backup of this community");
    drop(lock);

    // A full disk, as far as the program can tell: no file may exceed 1 KiB.
    let real = backing_up(&fixture, &target);
    let mut full = Command::new("bash");
    full.env_clear()
        .envs(real.get_envs().filter_map(|(k, v)| Some((k, v?))))
        .args(["-c", "trap '' XFSZ; ulimit -f 1; exec \"$@\"", "-"])
        .arg(real.get_program())
        .args(real.get_args());
    none(&target, full.output().unwrap(), "could not be written");

    // Data that this version cannot save as a whole.
    let upgrades = db.collection::<Document>("upgrades");
    let oldest = |version: i32| doc! {"$set":{"oldestWorker":version}};
    upgrades.update_one(doc! {}, oldest(99)).run().checked();
    none(&target, run(&target), "A newer version has upgraded");
    upgrades.update_one(doc! {}, oldest(1)).run().checked();
    let polls = db.collection::<Document>("polls");
    polls
        .insert_one(doc! {"community":COMMUNITY})
        .run()
        .checked();
    none(&target, run(&target), "a collection that this version does");
    polls.drop().run().checked();

    // Another community's unfinished backup, whose ID begins with this one's.
    let theirs = target.join(format!(
        ".partial-intercord-{COMMUNITY}-2-20261230T000000000Z"
    ));
    fs::create_dir(&theirs).unwrap();
    // Killed at any moment, it has either no name or everything.
    let (mut partial, mut complete) = (0, 0);
    for wait in (0..).step_by(15) {
        let mut cmd = backing_up(&fixture, &target);
        let mut child = cmd.stdout(Stdio::null()).spawn().unwrap();
        thread::sleep(Duration::from_millis(wait));
        child.kill().unwrap();
        child.wait().unwrap();
        let named = backups(&target);
        let left = names(&target).len() - named.len() - 2;
        assert!(left <= 1, "a run removes what an earlier one left");
        partial += left;
        for path in named {
            intact(&path);
            fs::remove_dir_all(path).unwrap();
            complete += 1;
        }
        if complete == 3 {
            break;
        }
        assert!(wait < 20_000);
    }
    assert!(partial > 3, "{partial}");
    saved(&fixture, &target);
    assert_eq!(names(&target).len(), 3);
    assert!(theirs.exists());

    // A lost file is named, and the rest is saved.
    let objects = fixture.dir.join("objects");
    let lost = objects.join(&names(&objects)[0]);
    let kept = fixture.dir.join("kept");
    fs::rename(&lost, &kept).unwrap();
    let output = run(&target);
    assert_eq!(output.status.code(), Some(1), "{}", said(&output));
    assert!(
        said(&output).contains("PROBLEM attachments: files that are missing: 1"),
        "{}",
        said(&output)
    );
    let manifest = intact(backups(&target).last().unwrap());
    assert_eq!(manifest["sound"], false);
    assert_eq!(manifest["attachments"], json!({}));
    fs::rename(&kept, &lost).unwrap();
    saved(&fixture, &target);

    // One with problems is saved as it is.
    let nonces = db.collection::<Document>("nonces");
    nonces.delete_one(doc! {}).run().checked();
    let output = run(&target);
    assert_eq!(output.status.code(), Some(1), "{}", said(&output));
    assert!(said(&output).contains("PROBLEM nonces: messages without a receipt: 1"));
    assert!(said(&output).ends_with("Do not delete older backups.\n"));
    let manifest = intact(backups(&target).last().unwrap());
    assert_eq!(manifest["sound"], false);
}
