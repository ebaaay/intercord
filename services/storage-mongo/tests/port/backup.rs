//! `intercord-mongo --backup` and `--check-backup` against a real server.
use super::{
    verify::{member, populate, CONTENT, RIGHTS},
    *,
};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::RawDocumentBuf;
use std::{
    fs::File,
    io::Write,
    os::unix::fs::{symlink, DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Output},
    sync::atomic,
    thread,
    time::{Duration, Instant},
};

pub fn target(fixture: &Fixture) -> PathBuf {
    let path = fixture.dir.join("backups");
    if !path.exists() {
        fs::DirBuilder::new().mode(0o700).create(&path).unwrap();
    }
    path
}

pub fn back_up(fixture: &Fixture, target: &Path) -> Output {
    let mut cmd = command(fixture);
    cmd.arg("--backup").arg(target).output().unwrap()
}

/// Without the worker's settings, as on another machine.
pub fn check_backup(path: &Path) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_intercord-mongo"));
    cmd.env_clear().arg("--check-backup").arg(path);
    cmd.output().unwrap()
}

pub fn said(output: &Output) -> String {
    let text = |bytes: &[u8]| String::from_utf8(bytes.to_vec()).unwrap();
    text(&output.stdout) + &text(&output.stderr)
}

/// The complete backups, oldest first.
pub fn backups(target: &Path) -> Vec<PathBuf> {
    let mut found: Vec<_> = fs::read_dir(target)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            let name = path.file_name().unwrap().to_str().unwrap();
            name.starts_with("intercord-")
        })
        .collect();
    found.sort();
    found
}

#[track_caller]
pub fn saved(fixture: &Fixture) -> PathBuf {
    let target = target(fixture);
    // Names have seconds.
    thread::sleep(Duration::from_millis(1050));
    let before = backups(&target);
    let output = back_up(fixture, &target);
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    let after = backups(&target);
    assert_eq!(after.len(), before.len() + 1);
    after.last().unwrap().clone()
}

/// No backup, a reason, and nothing left behind.
#[track_caller]
fn none(target: &Path, output: Output, reason: &str) {
    assert_eq!(output.status.code(), Some(2), "{}", said(&output));
    assert!(output.stdout.is_empty());
    let said = said(&output);
    assert!(
        said.contains(reason) && said.ends_with("No backup was made.\n"),
        "{said}"
    );
    let left: Vec<_> = fs::read_dir(target)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert!(
        left.iter()
            .all(|name| name.to_str().unwrap().ends_with(".lock")),
        "{left:?}"
    );
}

/// Every file below a directory.
pub fn files(path: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in fs::read_dir(path).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            found.extend(files(&path));
        } else {
            found.push(path);
        }
    }
    found.sort();
    found
}

pub fn copy(from: &Path, to: &Path) {
    let status = Command::new("cp").arg("-a").arg(from).arg(to).status();
    assert!(status.unwrap().success());
}

fn rows(path: &Path) -> Vec<Document> {
    let bytes = fs::read(path).unwrap();
    let mut rest = &bytes[..];
    let mut rows = Vec::new();
    while !rest.is_empty() {
        rows.push(Document::from_reader(&mut rest).unwrap());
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

    // The rights to read are enough, and nothing changes.
    let before = init::contents(&db);
    fixture.grant(Some(RIGHTS));
    let first = saved(&fixture);
    fixture.grant(None);
    assert!(init::contents(&db) == before);

    // Exactly this community's rows, byte for byte, and its files.
    let manifest: Value =
        serde_json::from_slice(&fs::read(first.join("manifest.json")).unwrap()).unwrap();
    assert_eq!(manifest["format"], 1);
    assert_eq!(manifest["community"], COMMUNITY);
    assert_eq!(manifest["mongodb"], "8.0.40");
    assert_eq!(manifest["sound"], true);
    for collection in collections() {
        let name = collection.name;
        let stored = db
            .collection::<RawDocumentBuf>(name)
            .find(doc! {})
            .run()
            .checked();
        let mut stored: Vec<_> = stored
            .map(|row| row.checked())
            .filter(|row| {
                !Document::try_from(row.as_ref())
                    .unwrap()
                    .to_string()
                    .contains(other)
            })
            .map(|row| row.into_bytes())
            .collect();
        let saved = fs::read(first.join(format!("rows/{name}.bson"))).unwrap();
        let mut found: Vec<_> = rows(&first.join(format!("rows/{name}.bson")))
            .iter()
            .map(|row| RawDocumentBuf::from_document(row).unwrap().into_bytes())
            .collect();
        stored.sort();
        found.sort();
        assert!(!stored.is_empty() && stored == found, "{name}");
        let entry = manifest["collections"].as_array().unwrap().iter();
        let entry = entry.clone().find(|entry| entry["name"] == name).unwrap();
        assert_eq!(entry["rows"], found.len());
        assert_eq!(entry["bytes"], saved.len());
        assert_eq!(entry["sha256"], hex::encode(Sha256::digest(&saved)));
    }
    let [file] = &files(&first.join("files"))[..] else {
        panic!("expected one file");
    };
    assert_eq!(fs::read(file).unwrap(), b"hello");

    // Private, and without the password.
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let password = uri.split(['@', ':']).nth(2).unwrap().to_owned();
    assert_eq!(password.len(), 64);
    let mode = |path: &Path| fs::metadata(path).unwrap().mode() & 0o777;
    for path in [first.clone(), first.join("rows"), first.join("files")] {
        assert_eq!(mode(&path), 0o700);
    }
    for path in files(&first) {
        assert_eq!(mode(&path), 0o600);
        let bytes = fs::read(&path).unwrap();
        assert!(!bytes.windows(64).any(|part| part == password.as_bytes()));
    }

    // It can be checked anywhere, and the check names nobody.
    let elsewhere = fixture.dir.join("elsewhere");
    copy(&first, &elsewhere);
    let output = check_backup(&elsewhere);
    let report = said(&output);
    assert_eq!(output.status.code(), Some(0), "{report}");
    assert!(report.starts_with(&format!(
        "A backup of community {COMMUNITY} at {ORIGIN}, taken 2"
    )));
    assert!(report.ends_with("No problems found.\n") && !report.contains(CONTENT));
    fs::set_permissions(&elsewhere, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(said(&check_backup(&elsewhere)).contains("Other users of this machine can read it."));

    // The next backup shares the file, and does not need the first.
    let second = saved(&fixture);
    let shared = second.join("files").join(file.file_name().unwrap());
    assert_eq!(
        fs::metadata(&shared).unwrap().ino(),
        fs::metadata(file).unwrap().ino()
    );
    fs::remove_dir_all(&first).unwrap();
    assert_eq!(check_backup(&second).status.code(), Some(0));
    // A damaged copy is not passed on.
    fs::write(&shared, b"jello").unwrap();
    let third = saved(&fixture);
    assert_eq!(check_backup(&second).status.code(), Some(1));
    assert_eq!(check_backup(&third).status.code(), Some(0));

    // While others write, each backup holds one moment.
    let done = atomic::AtomicBool::new(false);
    let sizes = thread::scope(|scope| {
        scope.spawn(|| {
            let mut generation = 4;
            while !done.load(atomic::Ordering::Relaxed) {
                let seed = test_nonce();
                let thread = forum_post("bob", "help", &seed, "New", &["bug"], CONTENT);
                port.send(thread);
                let eve = member('e');
                assert_eq!(port.send(proof(&eve, &seed, Some(generation)))["ok"], true);
                port.send(json!({"op":"leave","session":hash(&seed)}));
                generation += 2;
            }
        });
        let sizes: Vec<_> = (0..4)
            .map(|_| {
                let path = saved(&fixture);
                assert_eq!(check_backup(&path).status.code(), Some(0));
                rows(&path.join("rows/audit.bson")).len()
            })
            .collect();
        done.store(true, atomic::Ordering::Relaxed);
        sizes
    });
    assert!(sizes.windows(2).all(|pair| pair[0] < pair[1]), "{sizes:?}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn stops_without_leaving_half_a_backup() {
    let fixture = Fixture::empty(&["enableTestCommands=1"]);
    fixture.skip_final_check("it removes a receipt and a file by hand");
    let target = target(&fixture);
    none(
        &target,
        back_up(&fixture, &target),
        "This community does not exist.",
    );
    assert!(fixture.open(COMMUNITY, "Retro Games"));
    drop(populate(&fixture));
    let db = fixture.database();

    // Places that cannot hold a backup.
    let usage = command(&fixture).arg("--backup").output().unwrap();
    none(
        &target,
        usage,
        "Usage: intercord-mongo --backup <directory>",
    );
    none(
        &target,
        back_up(&fixture, Path::new("backups")),
        "needs an absolute path",
    );
    none(
        &target,
        back_up(&fixture, &fixture.dir.join("no")),
        "does not exist",
    );
    let link = fixture.dir.join("link");
    symlink(&target, &link).unwrap();
    none(&target, back_up(&fixture, &link), "and not a link");
    fs::set_permissions(&target, fs::Permissions::from_mode(0o750)).unwrap();
    none(&target, back_up(&fixture, &target), "mode 0700");
    fs::set_permissions(&target, fs::Permissions::from_mode(0o700)).unwrap();
    let inside = fixture.dir.join("objects/backups");
    fs::DirBuilder::new().mode(0o700).create(&inside).unwrap();
    none(
        &target,
        back_up(&fixture, &inside),
        "must not be in INTERCORD_ATTACHMENT",
    );
    fs::remove_dir(&inside).unwrap();
    let mut blind = command(&fixture);
    blind.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    let blind = blind.arg("--backup").arg(&target).output().unwrap();
    none(&target, blind, "INTERCORD_ATTACHMENT_OBJECT_DIR is missing");

    // One at a time.
    let lock = File::open(target.join(format!(".intercord-{COMMUNITY}.lock"))).unwrap();
    lock.lock().unwrap();
    none(
        &target,
        back_up(&fixture, &target),
        "The same command is already running.",
    );
    drop(lock);

    // A full disk, as far as the program can tell: no file may exceed 1 KiB.
    let real = command(&fixture);
    let mut full = Command::new("bash");
    full.env_clear()
        .envs(real.get_envs().filter_map(|(k, v)| Some((k, v?))));
    let program = env!("CARGO_BIN_EXE_intercord-mongo");
    full.args([
        "-c",
        "trap '' XFSZ; ulimit -f 1; exec \"$@\"",
        "-",
        program,
        "--backup",
    ]);
    none(
        &target,
        full.arg(&target).output().unwrap(),
        "could not be written",
    );

    // The snapshot is gone. The answer says what to change and to how much.
    let admin = fixture.admin();
    let fail = |mode: Document, data: Document| {
        let mut point = doc! {"configureFailPoint":"failCommand","mode":mode};
        point.insert("data", data);
        admin.run_command(point).run().checked();
    };
    for code in [239, 246] {
        fail(
            doc! {"times":1},
            doc! {"failCommands":["find"],"errorCode":code},
        );
        let output = back_up(&fixture, &target);
        none(&target, output, "minSnapshotHistoryWindowInSeconds: 600 })");
    }

    // Killed while it reads. Only a name that says so is left, and the next run
    // removes it.
    fail(
        doc! {"skip":5},
        doc! {"failCommands":["find"],"blockConnection":true,"blockTimeMS":60_000},
    );
    let mut cmd = command(&fixture);
    let mut child = cmd.arg("--backup").arg(&target).spawn().unwrap();
    let partial = || {
        let found = fs::read_dir(&target)
            .unwrap()
            .map(|entry| entry.unwrap().path());
        let mut found = found.filter(|path| {
            let name = path.file_name().unwrap().to_str().unwrap();
            name.starts_with(&format!(".partial-intercord-{COMMUNITY}-"))
        });
        found.next()
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while partial().is_none() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(20));
    }
    child.kill().unwrap();
    child.wait().unwrap();
    let left = partial().unwrap();
    assert!(backups(&target).is_empty());
    assert_eq!(check_backup(&left).status.code(), Some(2));
    admin
        .run_command(doc! {"configureFailPoint":"failCommand","mode":"off"})
        .run()
        .checked();
    let path = saved(&fixture);
    assert!(partial().is_none());
    assert_eq!(check_backup(&path).status.code(), Some(0));

    // A community with problems is saved as it is, and both commands say so.
    let nonces = db.collection::<Document>("nonces");
    nonces.delete_one(doc! {}).run().checked();
    thread::sleep(Duration::from_millis(1050));
    let output = back_up(&fixture, &target);
    assert_eq!(output.status.code(), Some(1), "{}", said(&output));
    assert!(said(&output).contains("Do not delete older backups."));
    let output = check_backup(backups(&target).last().unwrap());
    assert_eq!(output.status.code(), Some(1));
    assert!(said(&output).contains("nonces: messages without a receipt: 1"));
    assert!(said(&output).contains("already had problems when this backup was made"));
    let object = fs::read_dir(fixture.dir.join("objects")).unwrap().next();
    fs::write(object.unwrap().unwrap().path(), "jello").unwrap();
    // The earlier backup still has the right content.
    thread::sleep(Duration::from_millis(1050));
    assert!(!said(&back_up(&fixture, &target)).contains("PROBLEM attachments"));
    fs::remove_file(
        fs::read_dir(fixture.dir.join("objects"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path(),
    )
    .unwrap();
    thread::sleep(Duration::from_millis(1050));
    assert!(said(&back_up(&fixture, &target)).contains("attachments: files that are missing: 1"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_damaged_backup_is_noticed() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let good = saved(&fixture);
    let path = fixture.dir.join("bad");
    let judge = |what: &str| {
        let output = check_backup(&path);
        let code = output.status.code();
        assert!(matches!(code, Some(1 | 2)), "{what} was not noticed");
        said(&output)
    };
    let fresh = || {
        let _ = fs::remove_dir_all(&path);
        copy(&good, &path);
    };
    // Each file in turn: gone, longer, shorter and with one other bit.
    for file in files(&good) {
        let name = file.strip_prefix(&good).unwrap();
        let bytes = fs::read(&file).unwrap();
        let mut flipped = bytes.clone();
        let middle = flipped.len() / 2;
        flipped[middle] ^= 1;
        let mut longer = bytes.clone();
        longer.push(0);
        for (what, content) in [
            ("flipped", Some(&flipped[..])),
            ("longer", Some(&longer[..])),
            ("shorter", Some(&bytes[..bytes.len() - 1])),
            ("empty", Some(&[][..])),
            ("gone", None),
        ] {
            fresh();
            let file = path.join(name);
            match content {
                Some(content) => fs::write(&file, content).unwrap(),
                None => fs::remove_file(&file).unwrap(),
            }
            judge(&format!("{} {what}", name.display()));
        }
    }
    // The last row of a file cut off, which leaves only whole rows.
    fresh();
    let nonces = path.join("rows/nonces.bson");
    let last = rows(&nonces).pop().unwrap();
    let length = RawDocumentBuf::from_document(&last)
        .unwrap()
        .into_bytes()
        .len();
    let bytes = fs::read(&nonces).unwrap();
    fs::write(&nonces, &bytes[..bytes.len() - length]).unwrap();
    assert!(judge("a lost row").contains("nonces: the file in the backup is damaged"));
    // Something else in it, or something else entirely.
    fresh();
    fs::write(path.join("rows/polls.bson"), "").unwrap();
    judge("an extra file");
    assert!(said(&check_backup(&fixture.dir)).contains("it has no manifest"));
    assert_eq!(check_backup(&fixture.dir.join("no")).status.code(), Some(2));

    // A file that cannot be read counts as damaged, and hides nothing else.
    fresh();
    let file = files(&path.join("files")).pop().unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
    let output = check_backup(&path);
    assert_eq!(output.status.code(), Some(1));
    assert!(said(&output).contains("attachments: files that cannot be opened or read: 1"));

    // Manifests that are consistent, but not ours.
    for (from, to, reason) in [
        ("\"format\": 1", "\"format\": 2", "made by a newer version"),
        ("\"format\": 1", "\"format\": 0", "manifest is not valid"),
        (
            "\"name\": \"audit\"",
            "\"name\": \"../audit\"",
            "manifest is not valid",
        ),
        (
            "\"name\": \"audit\"",
            "\"name\": \"polls\"",
            "made by a newer version",
        ),
        (
            "\"name\": \"audit\"",
            "\"name\": \"nonces\"",
            "manifest is not valid",
        ),
        (
            "\"sound\": true",
            "\"sound\": true, \"extra\": 1",
            "manifest is not valid",
        ),
        (ORIGIN, "http://intercord.test", "manifest is not valid"),
    ] {
        fresh();
        let text = fs::read_to_string(path.join("manifest.json")).unwrap();
        let changed = text.replacen(from, to, 1);
        assert!(changed != text);
        fs::write(path.join("manifest.json"), &changed).unwrap();
        let mut sum = File::create(path.join("manifest.sha256")).unwrap();
        writeln!(sum, "{}  manifest.json", hash(&changed)).unwrap();
        let output = check_backup(&path);
        assert_eq!(output.status.code(), Some(2), "{to}");
        assert!(said(&output).contains(reason), "{to}: {}", said(&output));
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_loss_that_looks_like_older_data_is_noticed() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let first = saved(&fixture);
    // The first upload could be from before receipts, so --verify only notes it.
    let receipts = fixture.database();
    let receipts = receipts.collection::<Document>("attachment_nonces");
    let inline = doc! {"attachment": format!("att-{}", hash("a"))};
    let receipt = receipts.find_one(inline.clone()).run().checked().unwrap();
    receipts.delete_one(inline).run().checked();
    let output = command(&fixture).arg("--verify").output().unwrap();
    assert_eq!(output.status.code(), Some(0));
    assert!(said(&output).contains("Note attachments: older data"));

    // But the first backup had its receipt. That stays so for later ones.
    let target = target(&fixture);
    let lost = "attachments: uploads that lost their receipt since an earlier backup: 1";
    for _ in 0..2 {
        thread::sleep(Duration::from_millis(1050));
        let output = back_up(&fixture, &target);
        assert_eq!(output.status.code(), Some(1), "{}", said(&output));
        assert!(said(&output).contains(lost), "{}", said(&output));
        let output = check_backup(backups(&target).last().unwrap());
        assert_eq!(output.status.code(), Some(1));
        assert!(said(&output).contains("problems that only an earlier backup shows"));
    }
    assert_eq!(check_backup(&first).status.code(), Some(0));

    // A community that really has older data is sound, and stays so.
    fs::remove_dir_all(&target).unwrap();
    let output = check_backup(&saved(&fixture));
    assert!(said(&output).contains("Note attachments: older data"));
    let output = check_backup(&saved(&fixture));
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    receipts.insert_one(receipt).run().checked();
    saved(&fixture);
}
