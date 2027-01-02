//! `intercord-mongo --backup` against a real server.
use super::{
    message_actions::{delete, say},
    verify::{populate, RIGHTS},
    *,
};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::{RawDocumentBuf, Timestamp};
use std::{
    fs::{DirBuilder, File, Permissions},
    os::unix::fs::{symlink, DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Output},
    thread,
    time::{Duration, Instant},
};

pub fn target(fixture: &Fixture) -> PathBuf {
    let path = fixture.dir.join("backups");
    DirBuilder::new().mode(0o700).create(&path).unwrap();
    path
}

pub fn backing_up(fixture: &Fixture, target: &Path) -> Command {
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

pub fn said(output: &Output) -> String {
    let text = |bytes: &[u8]| String::from_utf8(bytes.to_vec()).unwrap();
    text(&output.stdout) + &text(&output.stderr)
}

pub fn names(directory: &Path) -> Vec<String> {
    let entries = fs::read_dir(directory).unwrap();
    let mut names: Vec<_> = entries
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

/// What has the name of a backup, oldest first.
pub fn backups(target: &Path) -> Vec<PathBuf> {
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
pub fn saved(fixture: &Fixture, target: &Path) -> (PathBuf, Value) {
    let before = backups(target).len();
    let output = backing_up(fixture, target).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    let after = backups(target);
    assert_eq!(after.len(), before + 1);
    let path = after.last().unwrap().clone();
    assert!(said(&output).contains(&format!("\nSaved {}.\n", path.display())));
    let manifest = intact(&path);
    assert_eq!(manifest["sound"], true);
    let checked = check(&[&path]);
    assert_eq!(checked.status.code(), Some(0), "{}", said(&checked));
    (path, manifest)
}

/// Without the worker's settings, as on another machine.
pub fn check(backups: &[&Path]) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_intercord-mongo"));
    cmd.env_clear().arg("--check-backup").args(backups);
    cmd.output().unwrap()
}

/// The check says this, and nothing that a row holds.
#[track_caller]
pub fn judged(backups: &[&Path], code: i32, reason: &str) {
    let output = check(backups);
    let said = said(&output);
    assert_eq!(output.status.code(), Some(code), "{reason}: {said}");
    assert!(said.contains(reason), "{reason}: {said}");
    for private in ["m_a", "m_b", "m_c", "spam", "Retro", "a private message"] {
        assert!(!said.contains(private), "{said}");
    }
}

/// Change the manifest and one file with rows, with checksums that fit.
pub fn reseal(backup: &Path, name: &str, change: impl Fn(&mut Value, &mut Vec<Document>)) {
    let mut manifest = intact(backup);
    let path = backup.join(format!("rows/{name}.bson"));
    let before = fs::read(&path).unwrap().len();
    let saved = rows(backup, name).into_iter();
    let mut saved: Vec<_> = saved.map(|row| Document::try_from(row).unwrap()).collect();
    change(&mut manifest, &mut saved);
    let count = saved.len();
    let saved = saved
        .iter()
        .map(|row| RawDocumentBuf::try_from(row).unwrap());
    let bytes: Vec<u8> = saved.flat_map(RawDocumentBuf::into_bytes).collect();
    let entries = manifest["collections"].as_array_mut().unwrap().iter_mut();
    for entry in entries.filter(|entry| entry["name"] == name) {
        entry["sha256"] = json!(hex::encode(Sha256::digest(&bytes)));
        entry["rows"] = json!(count);
        if bytes.len() != before {
            entry["bytes"] = json!(bytes.len());
        }
    }
    fs::write(path, bytes).unwrap();
    let text = manifest.to_string();
    fs::write(backup.join("manifest.json"), &text).unwrap();
    let sum = format!("{}  manifest.json\n", hash(&text));
    fs::write(backup.join("manifest.sha256"), sum).unwrap();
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

pub fn rows(backup: &Path, collection: &str) -> Vec<RawDocumentBuf> {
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
    assert_eq!(manifest["worker"], 2);
    assert_eq!(
        manifest["upgrades"],
        json!([
            "attach-files",
            "embed-links",
            "message-mentions",
            "message-search",
            "stages",
            "stored-sign-ins",
            "text-threads",
            "thread-auto-archive",
            "thread-members"
        ])
    );
    assert_eq!(manifest["origin"], ORIGIN);
    assert_eq!(manifest["community"], COMMUNITY);
    let listed = manifest["collections"].as_array().unwrap();
    // Whoever is signed in now must not be so again after a restore.
    let signed_in = db.collection::<Document>("sign_ins");
    assert!(signed_in.count_documents(doc! {}).run().checked() > 0);
    assert!(!names(&first.join("rows")).contains(&"sign_ins.bson".to_owned()));
    let mut all = collections();
    // The same for the token of a bot.
    let tokens = db.collection::<Document>("bot_tokens");
    assert!(tokens.count_documents(doc! {}).run().checked() > 0);
    assert!(!names(&first.join("rows")).contains(&"bot_tokens.bson".to_owned()));
    all.retain(|collection| !["bot_tokens", "sign_ins"].contains(&collection.name));
    assert_eq!(listed.len(), all.len());
    for (collection, entry) in all.iter().zip(listed) {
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
    assert_eq!(
        manifest["upgrades"],
        json!([
            "embed-links",
            "message-mentions",
            "message-search",
            "stages",
            "stored-sign-ins",
            "text-threads",
            "thread-auto-archive",
            "thread-members"
        ])
    );
    assert_eq!(rows(&path, "upgrades").len(), 8);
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
    let inside = fixture.dir.join("objects/backups");
    DirBuilder::new().mode(0o700).create(&inside).unwrap();
    none(&target, run(&inside), "must not be inside INTERCORD_ATTACH");
    fs::remove_dir(&inside).unwrap();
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
    let unknown = db.collection::<Document>("stickers");
    unknown
        .insert_one(doc! {"community":COMMUNITY})
        .run()
        .checked();
    none(&target, run(&target), "a collection that this version does");
    unknown.drop().run().checked();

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
    let last = backups(&target).pop().unwrap();
    judged(&[&last], 1, "attachments: files that are missing: 1");
    judged(&[&last], 1, "not all of its attachment files could");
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
    let last = backups(&target).pop().unwrap();
    judged(&[&last], 1, "but the community had problems then");

    // Two uploads share a file, and the row of one has another size. That is no
    // damage of the backup, whose files are all as they were saved.
    let uploads = db.collection::<Document>("attachments");
    let stored = uploads.find_one(doc! {"storage":{"$exists":true}});
    let mut wrong = stored.run().checked().unwrap();
    let id = wrong.get_document_mut("_id").unwrap();
    id.insert("attachment", format!("att-{}", hash("another upload")));
    wrong.insert("size", 4_i64);
    uploads.insert_one(wrong).run().checked();
    assert_eq!(run(&target).status.code(), Some(1));
    let last = backups(&target).pop().unwrap();
    judged(&[&last], 1, "attachments: files that are damaged or not");
    judged(&[&last], 1, "but the community had problems then");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_backup_that_is_not_as_it_was_saved_is_noticed() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let (good, manifest) = saved(&fixture, &target(&fixture));
    let bad = fixture.dir.join("bad");
    let fresh = || {
        let _ = fs::remove_dir_all(&bad);
        let copied = Command::new("cp").arg("-a").args([&good, &bad]).status();
        assert!(copied.unwrap().success());
    };
    // Each file in turn is gone, has another bit, is longer or is a link to the
    // same content.
    let find = Command::new("find")
        .arg(&good)
        .args(["-type", "f", "-printf", "%P\n"])
        .output();
    for name in said(&find.unwrap()).lines() {
        let content = fs::read(good.join(name)).unwrap();
        let mut flipped = content.clone();
        flipped[content.len() / 2] ^= 1;
        let longer = [&content[..], b" "].concat();
        let changed = match name {
            _ if name.starts_with("files") => "files that are damaged or not private: 1",
            _ => "files that are not as they were saved: 1",
        };
        for (new, problem) in [
            (None, "files that are missing: 1"),
            (Some(flipped), changed),
            (Some(longer), "files that are not as they were saved: 1"),
            (Some(vec![]), "links or directories in place of a file: 1"),
        ] {
            fresh();
            let path = bad.join(name);
            fs::remove_file(&path).unwrap();
            let there = new.as_ref().is_some_and(|new| !new.is_empty());
            match new {
                None => {}
                Some(new) if new.is_empty() => symlink(good.join(name), &path).unwrap(),
                Some(new) => fs::write(&path, new).unwrap(),
            }
            match name.starts_with("manifest") {
                true if there => judged(&[&bad], 2, "its manifest was changed or damaged"),
                true => judged(&[&bad], 2, "it has no manifest"),
                false => {
                    judged(&[&bad], 1, problem);
                    judged(&[&bad], 1, "This backup is damaged or cannot be read.");
                }
            }
        }
    }
    for extra in ["x", "rows/x", "files/x"] {
        fresh();
        symlink("/dev/zero", bad.join(extra)).unwrap();
        judged(
            &[&bad],
            1,
            "backup: files that the manifest does not name: 1",
        );
        judged(&[&bad], 1, "Use another copy or an earlier one.");
    }
    fresh();
    fs::remove_dir_all(bad.join("rows")).unwrap();
    symlink(good.join("rows"), bad.join("rows")).unwrap();
    judged(&[&bad], 2, "a directory in it is missing");
    let link = fixture.dir.join("link");
    symlink(&good, &link).unwrap();
    judged(&[&link], 2, "it is not a directory");

    // Manifests whose checksum fits, but that this version did not write.
    let newer = "A newer version of Intercord made this backup.";
    let invalid = "its manifest is not valid";
    let first = |field: &str| format!("/collections/0/{field}");
    for (field, value, code, reason) in [
        ("/format".into(), json!(2), 2, newer),
        ("/format".into(), json!(0), 2, invalid),
        ("/community".into(), json!("../x"), 2, invalid),
        ("/takenAt".into(), json!("\u{1b}[2J"), 2, invalid),
        (first("name"), json!("stickers"), 2, newer),
        (first("name"), json!("audit"), 2, invalid),
        (
            first("bytes"),
            json!(u64::MAX),
            1,
            "not as they were saved: 1",
        ),
        (first("rows"), json!(1_u64 << 40), 2, "could not be read"),
        (first("rows"), json!(0), 2, invalid),
        // Such as a missing index, which the rows do not show.
        (
            "/sound".into(),
            json!(false),
            1,
            "backup: made with problems",
        ),
    ] {
        fresh();
        reseal(&bad, "audit", |manifest, _| {
            *manifest.pointer_mut(&field).unwrap() = value.clone();
        });
        judged(&[&bad], code, reason);
    }
    assert_ne!(manifest["collections"][0]["name"], "audit");
    fresh();
    reseal(&bad, "audit", |manifest, _| {
        fs::write(bad.join("files").join(hash("x")), "x").unwrap();
        manifest["attachments"][hash("x")] = json!(1);
    });
    judged(&[&bad], 1, "files that no message or upload names: 1");
    fresh();
    reseal(&bad, "upgrades", |_, rows| {
        rows[0].insert("oldestWorker", 99);
    });
    judged(&[&bad], 2, newer);
    // Whatever else the row says.
    for name in ["audit", "outbox"] {
        fresh();
        reseal(&bad, name, |_, rows| {
            for row in rows {
                let id = row.get_document_mut("_id").unwrap();
                match id.get_document_mut("scope") {
                    Ok(scope) => scope.insert("community", "other"),
                    Err(_) => id.insert("community", "other"),
                };
            }
        });
        judged(&[&bad], 2, "a row in it is not of its community");
    }
    for name in ["messages", "policies"] {
        fresh();
        reseal(&bad, name, |_, rows| rows.push(rows[0].clone()));
        judged(&[&bad], 2, "a row in it is there twice");
    }
    // MongoDB would refuse the one and change the other.
    fresh();
    reseal(&bad, "members", |_, rows| {
        for row in rows.iter_mut().take(2) {
            row.insert("discord_id", "1");
        }
    });
    judged(&[&bad], 1, "members with the Discord ID of another one: 1");
    fresh();
    reseal(&bad, "upgrades", |_, rows| {
        rows[0].insert(
            "later",
            Timestamp {
                time: 0,
                increment: 0,
            },
        );
    });
    judged(&[&bad], 1, "rows with an empty timestamp: 1");
    fresh();
    reseal(&bad, "nonces", |_, rows| {
        rows[0].insert("poll", "new");
    });
    judged(&[&bad], 1, "So a newer version of Intercord probably made");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_loss_since_an_earlier_backup_is_noticed() {
    let fixture = Fixture::create();
    let mut port = populate(&fixture);
    let target = target(&fixture);
    let (first, _) = saved(&fixture, &target);
    // Deleted messages, departures and new names are no loss.
    for request in [
        say("bob", "general", "more", "more"),
        delete("bob", "general", "msg-1", "less"),
        json!({"op":"leave","session":hash("cara")}),
    ] {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    }
    // Neither is what expires, nor the word index while --upgrade makes it again.
    let db = fixture.database();
    let gone = |name: &str, rows: Document| {
        let gone = db.collection::<Document>(name).delete_many(rows).run();
        assert!(gone.checked().deleted_count > 0, "{name}");
    };
    gone("audit_log", doc! {});
    gone("message_search", doc! {});
    gone("upgrades", doc! {"_id.upgrade":"message-search"});
    let (second, _) = saved(&fixture, &target);
    judged(&[&second, &first], 0, "No problems found.");
    judged(&[&first, &second], 2, "must be an earlier one of the same");

    // --verify alone calls each of these sound.
    let inline = format!("att-{}", hash("a"));
    for (name, lost, problem) in [
        (
            "audit",
            doc! {"event":"channel_changed"},
            "audit: rows that only the earlier",
        ),
        (
            "attachment_nonces",
            doc! {"attachment":inline},
            "attachments: more older data",
        ),
    ] {
        let collection = db.collection::<Document>(name);
        let lost = collection
            .find_one_and_delete(lost)
            .run()
            .checked()
            .unwrap();
        let (third, _) = saved(&fixture, &target);
        judged(&[&third, &second], 1, problem);
        judged(
            &[&third, &second],
            1,
            "This backup lacks data that the earlier one has",
        );
        collection.insert_one(lost).run().checked();
    }
    let (last, _) = saved(&fixture, &target);
    judged(&[&last, &second], 0, "No problems found.");
    reseal(&last, "role_config", |_, rows| {
        rows[0].insert("revision", 1_i64);
    });
    judged(
        &[&last, &second],
        1,
        "role_config: rows that are older than",
    );
    reseal(&last, "audit", |manifest, _| {
        manifest["community"] = json!("0194ad36-298f-7b7a-aee5-a860e50fef99");
    });
    judged(&[&last, &second], 2, "must be an earlier one of the same");
}

/// Collections that never lose a row, and a number in them that never falls.
const LASTING: &[(&str, &str)] = &[
    ("attachments", ""),
    ("audit", ""),
    ("automod_rules", "revision"),
    ("channel_tombstones", ""),
    ("chat_counters", "next"),
    ("community_settings", "revision"),
    ("forum_messages", ""),
    ("forum_nonces", ""),
    ("forum_threads", "revision"),
    ("member_timeouts", ""),
    ("members", "generation"),
    ("message_changes", ""),
    ("messages", ""),
    ("nonces", ""),
    ("outbox", ""),
    ("ownership", "revision"),
    ("policies", "joins"),
    ("role_config", "revision"),
    ("thread_sources", ""),
];

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_backups_are_told_apart() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let target = target(&fixture);
    let (first, _) = saved(&fixture, &target);
    let (second, _) = saved(&fixture, &target);
    judged(&[&second, &first], 0, "No problems found.");
    judged(&[&second, &second], 2, "must be an earlier one of the same");
    let bad = fixture.dir.join("bad");
    let fresh = |from: &Path| {
        let _ = fs::remove_dir_all(&bad);
        let copied = Command::new("cp").arg("-a").args([from, &bad]).status();
        assert!(copied.unwrap().success());
    };

    // The loss of any row that never goes away, and any older version of one.
    for (name, number) in LASTING {
        fresh(&second);
        reseal(&bad, name, |_, rows| drop(rows.remove(0)));
        let lost = format!("{name}: rows that only the earlier backup has: 1");
        judged(&[&bad, &first], 1, &lost);
        judged(
            &[&bad, &first],
            1,
            "This backup lacks data that the earlier",
        );
        if !number.is_empty() {
            fresh(&second);
            reseal(&bad, name, |_, rows| {
                rows[0].insert(*number, -1_i64);
            });
            let older = format!("{name}: rows that are older than in the earlier backup: 1");
            judged(&[&bad, &first], 1, &older);
        }
    }

    // A bad earlier one is not compared, and the good one gets no blame.
    let earlier = "The earlier backup cannot be used. ";
    let refused = |problem: &str| {
        judged(&[&second, &bad], 2, &format!("{earlier}{problem}"));
        judged(&[&second, &bad], 2, "That works without an earlier one.");
    };
    let damaged = "This is not a complete backup: files in it are missing, changed or extra.";
    fresh(&first);
    fs::write(bad.join(".DS_Store"), "x").unwrap();
    refused(damaged);
    fresh(&first);
    let mut rows = fs::read(bad.join("rows/audit.bson")).unwrap();
    rows[9] ^= 1;
    fs::write(bad.join("rows/audit.bson"), rows).unwrap();
    refused(damaged);
    fs::remove_file(bad.join("manifest.json")).unwrap();
    refused("This is not a complete backup: it has no manifest.");
    judged(
        &[&bad, &first],
        2,
        "This is about the newer backup, the first",
    );
    fresh(&first);
    reseal(&bad, "audit", |manifest, _| manifest["format"] = json!(2));
    refused("A newer version of Intercord made this backup.");
    // Only its rows say so.
    fresh(&first);
    reseal(&bad, "upgrades", |_, rows| {
        rows[0].insert("oldestWorker", 99);
    });
    refused("A newer version of Intercord made this backup.");

    // What cannot be opened is not called damaged or incomplete.
    let gone = "The backup could not be read: not found.";
    let closed = "The backup could not be read: permission denied.";
    fs::remove_dir_all(&bad).unwrap();
    refused(gone);
    judged(&[&bad], 2, gone);
    let mode = |path: &Path, mode| {
        fs::set_permissions(path, Permissions::from_mode(mode)).unwrap();
    };
    let parent = fixture.dir.join("closed");
    fs::create_dir(&parent).unwrap();
    fresh(&first);
    fs::rename(&bad, parent.join("backup")).unwrap();
    // Opened again before anything can fail, or the test could not clean up.
    mode(&parent, 0);
    let inside = check(&[&parent.join("backup")]);
    mode(&parent, 0o700);
    fresh(&first);
    mode(&bad, 0);
    let alone = check(&[&bad]);
    let compared = check(&[&second, &bad]);
    mode(&bad, 0o700);
    for output in [inside, alone, compared] {
        let said = said(&output);
        assert_eq!(output.status.code(), Some(2), "{said}");
        assert!(said.contains(closed), "{said}");
    }
    mode(&bad.join("rows/audit.bson"), 0);
    judged(&[&bad], 1, "audit: files that cannot be opened or read: 1");
    judged(&[&bad], 1, "This backup is damaged or cannot be read.");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_backup_cannot_exhaust_the_check() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let (good, manifest) = saved(&fixture, &target(&fixture));
    let bad = fixture.dir.join("bad");
    let fresh = || {
        let _ = fs::remove_dir_all(&bad);
        let copied = Command::new("cp").arg("-a").args([&good, &bad]).status();
        assert!(copied.unwrap().success());
    };
    // Every second level is a list, which counts as another one.
    let deep = |levels: usize| {
        fresh();
        let write = || {
            let nested = (0..levels).fold(doc! {}, |inner, level| match level % 2 {
                0 => doc! {"x":inner},
                _ => doc! {"x":[inner]},
            });
            reseal(&bad, "nonces", |_, rows| {
                rows[0].insert("x", nested.clone());
            });
        };
        // To write it takes more stack than a test has.
        let large = thread::Builder::new().stack_size(64 << 20);
        thread::scope(|scope| large.spawn_scoped(scope, write).unwrap().join().unwrap());
    };
    deep(160);
    judged(&[&bad], 1, "nonces: rows that the worker cannot read: 1");
    deep(180);
    judged(&[&bad], 2, "The backup could not be read: invalid data.");

    // 2 GiB of nothing, as an attachment and as a checksum, in 1 GiB of memory.
    let limited = |reason: &str, code: i32| {
        let mut cmd = Command::new("sh");
        cmd.env_clear()
            .args(["-c", "ulimit -v 1048576; exec \"$@\"", "-"])
            .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
            .arg("--check-backup")
            .arg(&bad);
        let output = cmd.output().unwrap();
        let said = said(&output);
        assert_eq!(output.status.code(), Some(code), "{said}");
        assert!(said.contains(reason), "{said}");
    };
    let size = 2_u64 << 30;
    let huge = |path: PathBuf| {
        let file = File::options().write(true).open(path).unwrap();
        file.set_len(size).unwrap();
    };
    fresh();
    let name = hash("hello");
    reseal(&bad, "audit", |manifest, _| {
        manifest["attachments"][&name] = json!(size);
        huge(bad.join("files").join(&name));
    });
    limited("files that are damaged or not private: 1", 1);
    fresh();
    huge(bad.join("manifest.sha256"));
    limited("it has no manifest", 2);

    // One without any row, and an answer that nobody gets.
    fresh();
    for entry in manifest["collections"].as_array().unwrap() {
        reseal(&bad, entry["name"].as_str().unwrap(), |_, rows| {
            rows.clear()
        });
    }
    judged(&[&bad], 2, "its manifest is not valid");
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_intercord-mongo"));
    cmd.env_clear().arg("--check-backup").arg(&good);
    cmd.stdout(File::options().write(true).open("/dev/full").unwrap());
    let output = cmd.output().unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(said(&output).contains("The result could not be printed."));
}
