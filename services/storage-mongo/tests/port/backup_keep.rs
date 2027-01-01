//! What `--backup --keep` deletes, and above all what it does not.
use super::{
    backup::{backing_up, backups, check, names, reseal, rows, said, saved, target},
    message_actions::say,
    restore::restore,
    verify::populate,
    *,
};
use mongodb::bson::Timestamp;
use std::{
    fs::{DirBuilder, File, Permissions},
    os::unix::fs::{symlink, DirBuilderExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Output},
    thread,
    time::{Duration, Instant},
};

const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef99";

fn named(target: &Path, time: &str) -> PathBuf {
    target.join(format!("intercord-{COMMUNITY}-{time}"))
}

fn copy(from: &Path, to: &Path) {
    let copied = Command::new("cp").arg("-a").args([from, to]).status();
    assert!(copied.unwrap().success());
}

/// The same backup, as if it had been made on this day of 2020.
fn aged(from: &Path, target: &Path, day: u32, sound: bool) -> PathBuf {
    let path = named(target, &format!("202001{day:02}T040000000Z"));
    copy(from, &path);
    reseal(&path, "audit", |manifest, _| {
        manifest["takenAt"] = json!(format!("2020-01-{day:02}T04:00:00.000Z"));
        manifest["sound"] = json!(sound);
    });
    path
}

fn keeping(fixture: &Fixture, target: &Path, number: &str) -> Command {
    let plain = backing_up(fixture, target);
    let mut args: Vec<_> = plain.get_args().map(ToOwned::to_owned).collect();
    args.splice(
        args.len() - 1..args.len() - 1,
        ["--keep", number].map(Into::into),
    );
    let mut cmd = Command::new(plain.get_program());
    cmd.env_clear()
        .envs(plain.get_envs().filter_map(|(k, v)| Some((k, v?))))
        .args(args);
    cmd
}

#[track_caller]
fn ended(output: &Output, code: i32, reason: &str) {
    let said = said(output);
    assert_eq!(output.status.code(), Some(code), "{said}");
    assert!(said.contains(reason), "{reason}: {said}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_unchanged_old_backups_are_removed() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let target = target(&fixture);
    let first = saved(&fixture, &target).0;
    let made = fixture.dir.join("made");
    fs::rename(&first, &made).unwrap();
    let keep = |number: &str| keeping(&fixture, &target, number).output().unwrap();
    let old = |day, sound| aged(&made, &target, day, sound);

    // Nothing goes without --keep, or for a wrong number.
    for day in 1..=5 {
        old(day, true);
    }
    saved(&fixture, &target);
    for wrong in ["0", "1001", "-1", "x", ""] {
        ended(&keep(wrong), 2, "--keep needs a number from 1 to 1000.");
    }
    assert_eq!(backups(&target).len(), 6);

    // Each of these only looks like an old backup of this community.
    let mut strange = Vec::new();
    let mut change = |day, change: &dyn Fn(&Path)| {
        let path = old(day, true);
        change(&path);
        strange.push(path);
    };
    let manifest = |path: &Path, field: &str, value: &str| {
        reseal(path, "audit", |manifest, _| manifest[field] = json!(value));
    };
    change(10, &|path| {
        fs::remove_file(path.join("manifest.sha256")).unwrap()
    });
    change(11, &|path| {
        fs::write(path.join("notes.txt"), "mine").unwrap()
    });
    change(12, &|path| {
        fs::write(path.join("files/notes.txt"), "mine").unwrap()
    });
    change(13, &|path| {
        fs::remove_file(path.join("rows/audit.bson")).unwrap()
    });
    change(14, &|path| {
        fs::write(path.join("rows/audit.bson"), "x").unwrap()
    });
    change(15, &|path| {
        fs::write(path.join("manifest.json"), "{}").unwrap()
    });
    change(16, &|path| {
        manifest(path, "takenAt", "2020-01-17T04:00:00.000Z")
    });
    change(17, &|path| manifest(path, "community", OTHER));
    change(18, &|path| {
        manifest(path, "origin", "https://other.example")
    });
    change(19, &|path| {
        fs::remove_dir_all(path).unwrap();
        fs::write(path, "notes").unwrap();
    });
    // A whole one lies behind the link.
    let elsewhere = fixture.dir.join("elsewhere");
    change(20, &|path| {
        fs::rename(path, &elsewhere).unwrap();
        symlink(&elsewhere, path).unwrap();
    });
    change(21, &|path| {
        fs::rename(path.join("rows"), fixture.dir.join("rows")).unwrap();
        symlink(fixture.dir.join("rows"), path.join("rows")).unwrap();
    });
    let later = named(&target, "20990101T000000000Z");
    copy(&made, &later);
    manifest(&later, "takenAt", "2099-01-01T00:00:00.000Z");
    strange.push(later);
    let counted = strange.len();
    // These do not even have such a name.
    for name in [
        format!("intercord-{OTHER}-20200101T040000000Z"),
        format!("intercord-{COMMUNITY}-2-20200101T040000000Z"),
        format!("intercord-{COMMUNITY}-20200101T040000000Z.before-the-move"),
        format!("intercord-{COMMUNITY}-20200101T0400000Z"),
        "before-the-move".to_owned(),
        // Nor is this the rest of a run that was stopped.
        format!(".partial-intercord-{COMMUNITY}-2"),
    ] {
        copy(&made, &target.join(&name));
        strange.push(target.join(name));
    }
    let everything = |path: &Path| {
        let mut list = Command::new("find");
        let list = list.args([path, &elsewhere, &fixture.dir.join("rows")]);
        said(
            &list
                .args(["-printf", "%p %y %s %T@ %l\n"])
                .output()
                .unwrap(),
        )
    };
    let before: Vec<_> = strange.iter().map(|path| everything(path)).collect();
    let output = keep("3");
    ended(&output, 0, "Older backups removed: 4.");
    ended(
        &output,
        0,
        &format!("have a later time or are protected: {counted}."),
    );
    let after: Vec<_> = strange.iter().map(|path| everything(path)).collect();
    assert_eq!(before, after);
    for path in strange {
        let _ = fs::remove_dir_all(&path).or_else(|_| fs::remove_file(&path));
    }
    // The new one, the one from before and the fifth. Nothing else is left.
    let left = backups(&target);
    assert_eq!(names(&target).len(), 3 + 1);
    assert_eq!(left[0], named(&target, "20200105T040000000Z"));
    for path in &left {
        assert_eq!(check(&[path]).status.code(), Some(0));
    }

    // One with problems does not count, and goes only with those around it.
    for path in left {
        fs::remove_dir_all(path).unwrap();
    }
    let kept = [(1, true), (2, false), (3, true), (4, false), (5, false)].map(|(d, s)| old(d, s));
    ended(&keep("2"), 0, "Older backups removed: 2.");
    assert_eq!(backups(&target)[..3], kept[2..]);
    assert_eq!(backups(&target).len(), 4);
    ended(&keep("1"), 0, "Older backups removed: 4.");
    assert_eq!(backups(&target).len(), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn nothing_is_removed_without_a_new_backup_that_is_right() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    drop(populate(&fixture));
    let target = target(&fixture);
    let first = saved(&fixture, &target).0;
    for day in 1..=3 {
        aged(&first, &target, day, true);
    }
    let four = names(&target);
    let keep = || keeping(&fixture, &target, "1").output().unwrap();

    // No backup at all.
    let lock = File::open(target.join(format!(".intercord-{COMMUNITY}.lock"))).unwrap();
    lock.lock().unwrap();
    ended(&keep(), 2, "Another backup of this community is running.");
    drop(lock);
    let uri = fixture.dir.join("uri");
    let hidden = fixture.dir.join("hidden");
    fs::rename(&uri, &hidden).unwrap();
    ended(&keep(), 2, "No backup was made.");
    fs::rename(&hidden, &uri).unwrap();
    assert_eq!(names(&target), four);

    // --check-backup finds this in what was written, and --verify does not.
    let db = fixture.database();
    let upgrades = db.collection::<Document>("upgrades");
    let empty = Timestamp {
        time: 0,
        increment: 0,
    };
    let set = |change: Document| upgrades.update_one(doc! {}, change).run().checked();
    set(doc! {"$set":{"later":empty}});
    ended(&keep(), 2, "could not be read again as it was saved");
    assert_eq!(names(&target), four);
    set(doc! {"$unset":{"later":""}});

    // A backup of a community with problems.
    let nonces = db.collection::<Document>("nonces");
    let lost = nonces.find_one_and_delete(doc! {}).run().checked().unwrap();
    for more in 1..=2 {
        ended(&keep(), 1, "Do not delete older backups.");
        assert_eq!(names(&target).len(), four.len() + more);
        assert!(four.iter().all(|name| target.join(name).exists()));
    }
    nonces.insert_one(lost).run().checked();

    ended(&keep(), 0, "Older backups removed: 6.");
    assert_eq!(names(&target).len(), 2);
}

/// Nothing but the audit log says that they were there.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_backup_from_before_pins_were_lost_stays() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it removes rows by hand");
    drop(populate(&fixture));
    let target = target(&fixture);
    let old = saved(&fixture, &target).0;
    let pins = fixture.database().collection::<Document>("message_pins");
    let lost = pins.delete_many(doc! {}).run().checked().deleted_count;
    assert_eq!(lost, 2);
    for _ in 0..2 {
        let output = keeping(&fixture, &target, "1").output().unwrap();
        ended(&output, 1, "PROBLEM message_pins: pins that are missing: 2");
        ended(&output, 1, "Do not delete older backups.");
        assert_eq!(rows(&old, "message_pins").len(), 2);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_run_that_is_killed_while_it_removes_leaves_whole_backups() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let target = target(&fixture);
    let first = saved(&fixture, &target).0;
    let made = fixture.dir.join("made");
    fs::rename(&first, &made).unwrap();
    let files = names(&made.join("rows")).len();
    let mut halfway = 0;
    for round in 0..40 {
        for path in backups(&target) {
            fs::remove_dir_all(path).unwrap();
        }
        for day in 1..=20 {
            aged(&made, &target, day, true);
        }
        let mut cmd = keeping(&fixture, &target, "1");
        let mut child = cmd.stdout(Stdio::null()).spawn().unwrap();
        let end = Instant::now() + Duration::from_secs(30);
        // Later in each round: after the first one is gone, after the third...
        let removing = |most: usize| {
            let left = backups(&target);
            left.len() <= most && left.last().unwrap() > &named(&target, "2021")
        };
        // While the files of one go, whatever its name is then.
        let going = || {
            names(&target).iter().any(|name| {
                let rows = fs::read_dir(target.join(name).join("rows"));
                name.contains("-202001") && rows.map_or(true, |rows| rows.count() < files)
            })
        };
        while !removing(20 - 2 * (round % 8)) && child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < end);
            thread::sleep(Duration::from_micros(100));
        }
        while !going() && child.try_wait().unwrap().is_none() {}
        child.kill().unwrap();
        child.wait().unwrap();
        let left = backups(&target);
        for path in &left {
            assert_eq!(check(&[path]).status.code(), Some(0), "{}", path.display());
        }
        halfway += usize::from(left.len() > 1 && removing(20));
        if halfway == 12 {
            break;
        }
    }
    assert_eq!(halfway, 12);
    let output = keeping(&fixture, &target, "1").output().unwrap();
    ended(&output, 0, "Older backups removed: ");
    assert_eq!(names(&target).len(), 2);
}

/// Whatever happens, the directory of the test can be removed.
struct Unprotect<'a>(&'a Path);

impl Drop for Unprotect<'_> {
    fn drop(&mut self) {
        let mut writable = Command::new("chmod");
        let _ = writable.args(["-R", "u+w"]).arg(self.0).status();
    }
}

fn mode(path: &Path, mode: u32) {
    fs::set_permissions(path, Permissions::from_mode(mode)).unwrap();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn what_cannot_be_deleted_stops_nothing() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let target = target(&fixture);
    let _unprotect = Unprotect(&target);
    let first = saved(&fixture, &target).0;
    let made = fixture.dir.join("made");
    fs::rename(&first, &made).unwrap();
    let keep = || keeping(&fixture, &target, "1").output().unwrap();
    for day in 1..=4 {
        aged(&made, &target, day, true);
    }
    // As somebody protects one, and one directory in another.
    let day = |day: u32| named(&target, &format!("202001{day:02}T040000000Z"));
    let whole = day(1);
    let protect = |how: &str| {
        let done = Command::new("chmod").args(["-R", how]).arg(&whole).status();
        assert!(done.unwrap().success());
    };
    protect("a-w");
    mode(&day(3).join("rows"), 0o500);

    // What stopped runs left: half a backup, one that is protected, one with a
    // link in place of a directory, and a link.
    let mine = fixture.dir.join("mine");
    let digest = hash("notes");
    fs::create_dir(&mine).unwrap();
    fs::write(mine.join(&digest), "mine").unwrap();
    let left = |day: u32| {
        target.join(format!(
            ".partial-intercord-{COMMUNITY}-202001{day}T040000000Z"
        ))
    };
    copy(&made, &left(27));
    fs::remove_file(left(27).join("manifest.json")).unwrap();
    copy(&made, &left(28));
    mode(&left(28).join("rows"), 0o500);
    fs::create_dir(left(29)).unwrap();
    symlink(&mine, left(29).join("files")).unwrap();
    symlink(&mine, left(30)).unwrap();
    copy(&made, &left(26));
    let notes = left(26).join("files/notes.txt");
    fs::write(&notes, "mine").unwrap();
    let plain = backing_up(&fixture, &target).output().unwrap();
    let unfinished = "Unfinished backups of earlier runs could not be removed";
    ended(&plain, 0, unfinished);
    for path in [left(26), left(28), left(29), left(30)] {
        assert!(said(&plain).contains(path.to_str().unwrap()));
    }
    assert!(!left(27).exists() && !said(&plain).contains(left(27).to_str().unwrap()));

    // Only the note is left of that one, and no message.
    assert_eq!(names(&left(26)), ["files"]);
    assert_eq!(names(&left(26).join("files")), ["notes.txt"]);
    fs::remove_file(notes).unwrap();

    // The others go. Every night is like the first one.
    ended(&keep(), 1, unfinished);
    assert_eq!(backups(&target)[..2], [day(1), day(3)]);
    assert_eq!(backups(&target).len(), 3);
    mode(&left(28).join("rows"), 0o700);
    fs::remove_file(left(29).join("files")).unwrap();
    fs::remove_file(left(30)).unwrap();
    for _ in 0..2 {
        let output = keep();
        ended(&output, 0, "Older backups removed: 1.");
        ended(&output, 0, "or are protected: 2.");
        assert_eq!(backups(&target)[..2], [day(1), day(3)]);
        assert_eq!(names(&target).len(), 3 + 1);
    }
    assert_eq!(fs::read(mine.join(digest)).unwrap(), b"mine");
    protect("u+w");
    mode(&day(3).join("rows"), 0o700);
    ended(&keep(), 0, "Older backups removed: 3.");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_note_that_somebody_adds_meanwhile_is_never_deleted() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let target = target(&fixture);
    let first = saved(&fixture, &target).0;
    let made = fixture.dir.join("made");
    fs::rename(&first, &made).unwrap();
    let old: Vec<_> = (1..=28)
        .map(|day| aged(&made, &target, day, true))
        .collect();
    let output = thread::scope(|scope| {
        let run = scope.spawn(|| keeping(&fixture, &target, "1").output().unwrap());
        // Each one while it is looked at or loses its name, more or less.
        for (place, path) in old.iter().enumerate().skip(1) {
            while old[place - 1].exists()
                && !old[place - 1].join("notes").exists()
                && !run.is_finished()
            {
                thread::sleep(Duration::from_micros(50));
            }
            thread::sleep(Duration::from_micros(700 * (place as u64 % 12)));
            let _ = fs::write(path.join("notes"), "mine");
        }
        run.join().unwrap()
    });
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    // Whatever got a note is still there with its name and everything else.
    let noted = old
        .iter()
        .filter(|path| path.join("notes").exists())
        .count();
    assert!((2..28).contains(&noted), "{noted}");
    ended(
        &output,
        0,
        &format!("Older backups removed: {}.", 28 - noted),
    );
    for path in old.iter().filter(|path| path.exists()) {
        fs::remove_file(path.join("notes")).unwrap();
        assert_eq!(check(&[path]).status.code(), Some(0));
    }
    assert_eq!(names(&target).len(), noted + 2);
}

/// Every night ends with a warning, and these are still there.
#[track_caller]
fn kept(place: &Fixture, target: &Path, number: &str, needed: &[PathBuf]) {
    for _ in 0..2 {
        let output = keeping(place, target, number).output().unwrap();
        ended(&output, 1, "they have data that the new one lacks");
        for path in needed {
            assert_eq!(check(&[path]).status.code(), Some(0), "{}", path.display());
        }
        // The oldest is always one of those that would have gone.
        assert!(said(&output).contains(needed[0].to_str().unwrap()));
    }
}

fn place_for(fixture: &Fixture, name: &str) -> PathBuf {
    let path = fixture.dir.join(name);
    DirBuilder::new().mode(0o700).create(&path).unwrap();
    path
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_backup_with_data_that_the_new_one_lacks_stays() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it removes rows by hand");
    drop(populate(&fixture));
    let made = saved(&fixture, &target(&fixture)).0;
    let db = fixture.database();
    let inline = format!("att-{}", hash("a"));
    for (place, (name, lost)) in [
        ("audit", doc! {"event":"channel_changed"}),
        ("attachment_nonces", doc! {"attachment":inline}),
    ]
    .into_iter()
    .enumerate()
    {
        let collection = db.collection::<Document>(name);
        let lost = collection
            .find_one_and_delete(lost)
            .run()
            .checked()
            .unwrap();
        for number in ["1", "2", "7"] {
            let target = place_for(&fixture, &format!("{place}-{number}"));
            let old: Vec<_> = (1..=8).map(|day| aged(&made, &target, day, true)).collect();
            kept(&fixture, &target, number, &old);
            if number != "1" {
                continue;
            }
            // One from after the loss goes, although older ones stay.
            let after = aged(backups(&target).last().unwrap(), &target, 9, true);
            kept(&fixture, &target, number, &old);
            assert!(!after.exists());
            // Until the operator has settled it.
            for path in &old {
                fs::remove_dir_all(path).unwrap();
            }
            let output = keeping(&fixture, &target, number).output().unwrap();
            ended(&output, 0, "Older backups removed: 1.");
        }
        collection.insert_one(lost).run().checked();
    }

    // Nor may a number fall, as after a restore of an older state.
    let target = place_for(&fixture, "number");
    let old = aged(&made, &target, 1, true);
    reseal(&old, "role_config", |_, rows| {
        rows[0].insert("revision", 1_000_i64);
    });
    let output = keeping(&fixture, &target, "1").output().unwrap();
    ended(&output, 1, "they have data that the new one lacks");
    assert!(old.exists());

    // One that cannot be read any more proves nothing.
    let target = place_for(&fixture, "damaged");
    let old = aged(&made, &target, 1, true);
    let file = old.join("rows/audit.bson");
    let mut content = fs::read(&file).unwrap();
    let middle = content.len() / 2;
    content[middle] ^= 1;
    fs::write(&file, content).unwrap();
    let output = keeping(&fixture, &target, "1").output().unwrap();
    ended(&output, 1, "or cannot be read:");
    assert!(old.exists());
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_new_start_or_an_older_state_deletes_no_newer_backup() {
    let fixture = Fixture::create();
    let mut port = populate(&fixture);
    let target = target(&fixture);
    let before = saved(&fixture, &target).0;
    let posted = port.send(say("bob", "general", "later", "later"));
    assert_eq!(posted["ok"], true, "{posted}");
    drop(port);
    let after = saved(&fixture, &target).0;
    assert!(rows(&after, "messages").len() > rows(&before, "messages").len());

    // set-aside and --init, with the ID of before.
    let new = Fixture::create();
    // A restore of the older one.
    let older = Fixture::empty(&[]);
    let output = restore(&older, &before).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    for number in ["1", "2", "7"] {
        let target = place_for(&fixture, &format!("new-{number}"));
        let old: Vec<_> = (1..=8)
            .map(|day| aged(&after, &target, day, true))
            .collect();
        kept(&new, &target, number, &old);

        let target = place_for(&fixture, &format!("older-{number}"));
        let first = aged(&before, &target, 1, true);
        let old: Vec<_> = (2..=8)
            .map(|day| aged(&after, &target, day, true))
            .collect();
        kept(&older, &target, number, &old);
        // It has nothing that the community lacks.
        assert!(!first.exists());
    }
}
