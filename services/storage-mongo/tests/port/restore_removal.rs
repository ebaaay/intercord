//! `intercord-mongo --remove-unfinished-restore` against a real server.
use super::{
    backup::{names, reseal, said, saved, target},
    init::contents,
    restore::{clear, copy, last, restore, signal, stored, Rows, Trial, OTHER, UNFINISHED},
    *,
};
use mongodb::bson::{oid::ObjectId, RawDocumentBuf};
use std::{
    fs::DirBuilder,
    os::unix::fs::DirBuilderExt,
    path::Path,
    process::{Child, Command, Output, Stdio},
    thread,
    time::Duration,
};

const TAKEN: &str = "Another run has taken over this restore or finished it";
const NONE: &str = "This community has no unfinished restore";
const WRITES: [&str; 3] = ["update", "delete", "commitTransaction"];
/// One batch and one row more.
const MANY: i64 = 1_001;

fn remove(place: &Fixture, backup: &Path) -> Command {
    let mut cmd = command(place);
    cmd.arg("--remove-unfinished-restore").arg(backup);
    cmd
}

fn ended(output: &Output, code: i32, reason: &str) {
    let said = said(output);
    assert_eq!(output.status.code(), Some(code), "{reason}: {said}");
    assert!(said.contains(reason), "{reason}: {said}");
}

/// A place with the rows of a restore that was interrupted, and with communities
/// that are easily taken for this one.
struct Half {
    trial: Trial,
    rows: Rows,
}

impl Half {
    fn create() -> Self {
        let mut trial = Trial::create();
        let db = trial.place.database();
        for (origin, community) in [
            (ORIGIN, format!("{COMMUNITY}0")),
            (ORIGIN, COMMUNITY[..35].to_owned()),
            ("https://other.test", COMMUNITY.to_owned()),
        ] {
            let filled = trial
                .source
                .rows
                .iter()
                .filter(|(_, rows)| !rows.is_empty());
            for (name, rows) in filled {
                let rows = rows.iter().map(|row| {
                    let row = RawDocumentBuf::from_bytes(row.clone()).unwrap();
                    let mut row = Document::try_from(row).unwrap();
                    let mut id = row.get_document_mut("_id").unwrap();
                    for nested in ["scope", "member"] {
                        if id.get_document(nested).is_ok() {
                            id = id.get_document_mut(nested).unwrap();
                        }
                    }
                    id.insert("origin", origin);
                    id.insert("community", &community);
                    row
                });
                let found = db.collection::<Document>(name);
                found.insert_many(rows).run().checked();
            }
        }
        trial.other = stored(&db);
        // All rows and one of two files.
        let writes = ["insert", "update"];
        trial.holding(&writes, last() - 1, 2_000, &trial.source.backup, |child| {
            child.kill().unwrap()
        });
        trial.place.end_sessions();
        // Also what a sign-in and an older --upgrade leave there.
        let extra = |name: &str, rows: Vec<Document>| {
            let found = db.collection::<Document>(name);
            found.insert_many(rows).run().checked();
        };
        let with = |field: &str, value: i64| {
            let mut id = key();
            id.insert(field, value);
            doc! {"_id":id}
        };
        extra("proofs", vec![with("proof", 1)]);
        extra("upgrades", vec![with("upgrade", 1)]);
        extra("sign_ins", vec![with("member", 1)]);
        extra("bot_tokens", vec![with("member", 1)]);
        extra("read_states", (0..MANY).map(|n| with("n", n)).collect());
        let mut rows = stored(&db);
        for (name, rows) in &mut rows {
            rows.retain(|row| !trial.other[name].contains(row));
            assert!(!rows.is_empty(), "{name}");
        }
        Self { trial, rows }
    }

    /// Put the same rows there again.
    fn again(&self) {
        let db = self.trial.place.database();
        for (name, rows) in &self.rows {
            let rows = rows
                .iter()
                .map(|row| RawDocumentBuf::from_bytes(row.clone()));
            let found = db.collection::<RawDocumentBuf>(name);
            found.insert_many(rows.map(Result::unwrap)).run().checked();
        }
    }

    fn remove(&self) -> Command {
        remove(&self.trial.place, &self.trial.source.backup)
    }

    fn gone(&self) -> bool {
        stored(&self.trial.place.database()) == self.trial.other
    }

    fn marked(&self) -> bool {
        let policies = self
            .trial
            .place
            .database()
            .collection::<Document>("policies");
        let row = policies.find_one(doc! {"_id":key()}).run().checked();
        row.is_some_and(|row| row.contains_key("restoring"))
    }

    /// Kill a removal at every second write. Then it is closed or all is gone, and
    /// another run finishes the work.
    fn killed(&self, first: i32) {
        for write in (first..).step_by(2) {
            let kill = |child: &mut Child| child.kill().unwrap();
            let trial = &self.trial;
            let (killed, output) = trial.holding_any(self.remove(), &WRITES, write, 200, kill);
            if !killed {
                ended(&output, 0, "Next, run --restore.");
                assert!(self.gone() && write > 90);
                return;
            }
            // The server still carries out what it was holding.
            thread::sleep(Duration::from_millis(300));
            // At the first writes, wait for MongoDB to end what is left open.
            if write > 5 {
                trial.place.end_sessions();
            }
            assert!(self.marked() || self.gone(), "{write}");
            let output = self.remove().output().unwrap();
            if output.status.success() {
                ended(&output, 0, "Next, run --restore.");
            } else {
                ended(&output, 2, NONE);
            }
            assert!(self.gone(), "{write}");
            assert_eq!(names(&trial.place.dir.join("objects")).len(), 1);
            self.again();
        }
    }

    /// Restore into a new directory, as the messages say.
    fn restore(&self) {
        let objects = self.trial.place.dir.join("objects");
        for name in names(&objects) {
            fs::remove_file(objects.join(name)).unwrap();
        }
        let output = restore(&self.trial.place, &self.trial.source.backup).output();
        ended(&output.unwrap(), 0, "Restored the community");
    }

    fn complete(&self) {
        let trial = &self.trial;
        trial.source.complete(&trial.place, &trial.other);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn killed_at_every_even_write_it_can_run_again() {
    Half::create().killed(0);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn killed_at_every_odd_write_it_can_run_again() {
    Half::create().killed(1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_removal_leaves_only_what_is_not_its_own() {
    let half = Half::create();
    let (trial, place) = (&half.trial, &half.trial.place);
    let db = place.database();
    let policies = db.collection::<Document>("policies");
    let objects = place.dir.join("objects");
    let file = names(&objects).remove(0);
    let before = contents(&db);
    let refused = |cmd: &mut Command, reason: &str| {
        ended(&cmd.output().unwrap(), 2, reason);
    };

    // Only when asked, for this community and with a whole backup of it.
    refused(
        &mut restore(place, &trial.source.backup),
        "`intercord-mongo --remove-unfinished-restore <backup>`",
    );
    let mut usage = command(place);
    refused(usage.arg("--remove-unfinished-restore"), "needs the backup");
    refused(
        half.remove().env("INTERCORD_COMMUNITY_ID", OTHER),
        "This is a backup of",
    );
    let bad = place.dir.join("bad");
    copy(&trial.source.backup, &bad);
    reseal(&bad, "nonces", |_, rows| drop(rows.remove(0)));
    refused(&mut remove(place, &bad), "has the problems above");
    db.collection("stickers")
        .insert_one(doc! {"x":1})
        .run()
        .checked();
    refused(
        &mut half.remove(),
        "a collection that this version does not know",
    );
    db.collection::<Document>("stickers").drop().run().checked();
    place.grant(Some(&[
        "find",
        "insert",
        "update",
        "listCollections",
        "listIndexes",
    ]));
    refused(&mut half.remove(), "lacks a right");
    place.grant(None);
    assert!(contents(&db) == before);
    // The mark of a later version, which can say more.
    let mark = policies
        .find_one(doc! {"_id":key()})
        .run()
        .checked()
        .unwrap();
    for other in [
        doc! {"_id":key(),"restoring":ObjectId::new(),"files":1},
        doc! {"_id":key(),"restoring":"now"},
    ] {
        policies
            .replace_one(doc! {"_id":key()}, &other)
            .run()
            .checked();
        refused(
            &mut half.remove(),
            "Another version of Intercord began this restore.",
        );
        assert_eq!(
            policies.find_one(doc! {"_id":key()}).run().checked(),
            Some(other)
        );
    }
    policies
        .replace_one(doc! {"_id":key()}, mark)
        .run()
        .checked();
    assert!(contents(&db) == before);

    // The answer to the take-over is lost.
    let lost = doc! {"failCommands":["update"],"writeConcernError":{"code":64,"errmsg":"lost"}};
    place.fail_commands(doc! {"times":1}, lost);
    refused(
        &mut half.remove(),
        "The removal stopped: MongoDB is not available",
    );
    let now = stored(&db);
    assert!(half.rows.iter().all(|(name, rows)| {
        name == "policies" || rows.iter().all(|row| now[name].contains(row))
    }));
    // A row arrives after the last look at its collection.
    // The mark, each collection but the policies, one of them twice, the end.
    let updates = half.rows.len() as i32 + 1;
    let (_, output) = trial.holding_any(half.remove(), &["update"], updates, 500, |_| {
        let mut late = key();
        late.insert("late", 1);
        db.collection("proofs")
            .insert_one(doc! {"_id":late})
            .run()
            .checked();
    });
    ended(
        &output,
        2,
        "something else still writes to proofs. The community stays closed.",
    );
    refused(&mut restore(place, &trial.source.backup), UNFINISHED);

    // What is left is named, and a new directory is enough.
    let output = half.remove().output().unwrap();
    ended(&output, 0, "other communities were not touched");
    let left = said(&output);
    let left = left.lines().find(|line| line.starts_with("    /")).unwrap();
    let left = left.trim().strip_suffix('*').unwrap();
    assert!(objects.join(&file).to_str().unwrap().starts_with(left));
    assert!(half.gone() && names(&objects) == [file.clone()]);
    refused(&mut half.remove(), NONE);
    refused(
        &mut restore(place, &trial.source.backup),
        "already holds files",
    );
    let new = place.dir.join("new");
    DirBuilder::new().mode(0o700).create(&new).unwrap();
    let mut again = restore(place, &trial.source.backup);
    let output = again.env("INTERCORD_ATTACHMENT_OBJECT_DIR", &new).output();
    ended(&output.unwrap(), 0, "Restored the community");
    assert_eq!(names(&objects), [file]);
    for name in names(&new) {
        fs::copy(new.join(&name), objects.join(&name)).unwrap();
    }
    half.complete();
    // It is open now, and nothing removes it.
    refused(&mut half.remove(), NONE);
    half.complete();
}

/// A run stops at this write, as a sleeping machine does. Another one removes the
/// half and restores all of it. Then the first one goes on.
#[track_caller]
fn asleep(half: &Half, cmd: Command, write: i32) {
    let trial = &half.trial;
    let (held, output) =
        trial.holding_any(cmd, &["insert", "update", "delete"], write, 200, |child| {
            signal(child, "-STOP");
            init::release(&trial.admin);
            thread::sleep(Duration::from_millis(300));
            let output = half.remove().output().unwrap();
            // Or the first one had removed the mark before it fell asleep.
            assert!(output.status.success() || said(&output).contains(NONE));
            assert!(half.gone(), "{write}: {}", said(&output));
            half.restore();
            signal(child, "-CONT");
        });
    assert!(held);
    ended(&output, 2, TAKEN);
    half.complete();
    clear(&trial.place);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_restore_that_slept_changes_nothing() {
    let half = Half::create();
    let trial = &half.trial;
    // Before and after rows, in the middle, and before and after a file.
    for write in [2, 3, 20, 21, last() - 2, last() - 1] {
        clear(&trial.place);
        asleep(&half, restore(&trial.place, &trial.source.backup), write);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_removal_that_slept_changes_nothing() {
    let half = Half::create();
    clear(&half.trial.place);
    // At 0 it has read the mark, but not replaced it: it wakes up beside an open
    // community.
    for write in [0, 1, 2, 3, 20, 21] {
        half.again();
        asleep(&half, half.remove(), write);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_late_last_write_opens_nothing() {
    let half = Half::create();
    let trial = &half.trial;
    clear(&trial.place);
    let uri = fs::read_to_string(trial.place.dir.join("uri")).unwrap();
    let client = mongodb::sync::Client::with_uri_str(uri).checked();
    let rows = client
        .database("intercord")
        .collection::<Document>("upgrades");
    let backup = &trial.source.backup;
    for halfway in [true, false] {
        // The very last write is on its way for a long time. Only that one is held.
        let writes = ["insert", "update"];
        let output = trial.holding(&writes, last() - 1, 2_000, backup, |child| {
            signal(child, "-STOP");
            let once = init::hold_mode(&trial.admin, &["update"], doc! {"times":1}, 20_000);
            signal(child, "-CONT");
            assert!(init::held(&trial.admin, child, once) && half.marked());
            if halfway {
                // Someone else changes a row, so the removal stops there.
                let mut session = client.start_session().run().checked();
                session.start_transaction().run().checked();
                let change = rows.update_many(doc! {}, doc! {"$set":{"x":1}});
                change.session(&mut session).run().checked();
                ended(&half.remove().output().unwrap(), 2, "The removal stopped");
                session.abort_transaction().run().checked();
            } else {
                ended(&half.remove().output().unwrap(), 0, "Next, run --restore.");
            }
            assert_eq!(half.marked(), halfway);
        });
        ended(&output, 2, TAKEN);
        assert_eq!(half.marked(), halfway);
        clear(&trial.place);
        assert!(half.gone());
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn of_many_removals_at_once_one_finishes() {
    let half = Half::create();
    for _ in 0..8 {
        let run = |_| {
            let mut cmd = half.remove();
            cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
            cmd.spawn().unwrap()
        };
        let runs = [0; 3].map(run).map(|run| run.wait_with_output().unwrap());
        let done = runs.iter().filter(|output| output.status.success());
        assert_eq!(done.count(), 1);
        for output in runs.iter().filter(|output| !output.status.success()) {
            let said = said(output);
            assert!(said.contains(TAKEN) || said.contains(NONE), "{said}");
        }
        assert!(half.gone());
        half.again();
    }
    ended(&half.remove().output().unwrap(), 0, "Next, run --restore.");
    half.restore();
    half.complete();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn more_than_the_cache_holds_goes_too() {
    let place = Fixture::empty(&[]);
    let source = Fixture::create();
    let backup = saved(&source, &target(&source)).0;
    let db = place.database();
    let policies = db.collection::<Document>("policies");
    let mark = doc! {"_id":key(),"restoring":ObjectId::new(),"writes":1_i64};
    policies.insert_one(mark).run().checked();
    // Files of 8 MiB, as a community without a directory for them keeps them.
    // The server has a cache of 256 MB, as on a host, and cannot compress these.
    // On a fast machine it still managed 40 of them in one transaction.
    let files = db.collection::<Document>("attachments");
    let mut random = vec![0; 5_500_000];
    let mut source = fs::File::open("/dev/urandom").unwrap();
    std::io::Read::read_exact(&mut source, &mut random).unwrap();
    let data = hex::encode(random);
    for n in 0..100 {
        let mut id = key();
        id.insert("attachment", format!("att-{n}"));
        let row = doc! {"_id":id,"data":format!("{n}{data}")};
        files.insert_one(row).run().checked();
    }
    let output = remove(&place, &backup).output().unwrap();
    ended(&output, 0, "Next, run --restore.");
    assert_eq!(files.count_documents(doc! {}).run().checked(), 0);
    assert_eq!(policies.count_documents(doc! {}).run().checked(), 0);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_key_that_matches_nothing_ends_the_removal() {
    let place = Fixture::empty(&[]);
    place.skip_final_check("it leaves a row that nothing can delete by its key");
    let source = Fixture::create();
    let backup = saved(&source, &target(&source)).0;
    let db = place.database();
    let mark = doc! {"_id":key(),"restoring":ObjectId::new(),"writes":1_i64};
    let policies = db.collection::<Document>("policies");
    policies.insert_one(mark).run().checked();
    // Only a backup changed by hand has a field twice.
    let mut id = RawDocumentBuf::try_from(&key()).unwrap();
    id.append("proof", 1);
    id.append("proof", 1);
    let mut row = RawDocumentBuf::new();
    row.append("_id", id);
    let proofs = db.collection::<RawDocumentBuf>("proofs");
    proofs.insert_one(row).run().checked();
    let mut child = remove(&place, &backup)
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    for _ in 0..150 {
        thread::sleep(Duration::from_millis(100));
        if child.try_wait().unwrap().is_some() {
            break;
        }
    }
    let _ = child.kill();
    let output = child.wait_with_output().unwrap();
    ended(&output, 2, "The community stays closed.");
    assert_eq!(policies.count_documents(doc! {}).run().checked(), 1);
}
