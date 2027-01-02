//! `--accept-problems`: restore a backup that was made with known problems.
use super::{
    backup::{backing_up, backups, check as check_backup, names, reseal, rows, said, saved},
    init::contents,
    restore::{clear, copy, restore, saved_collections, stored, Source},
    *,
};
use mongodb::bson::oid::ObjectId;
use std::{
    path::Path,
    process::{Command, Output},
};

const CANNOT: &str = "--accept-problems cannot accept them.";

/// The lines that name a problem, without the one about the manifest.
fn problems(output: &Output) -> Vec<String> {
    let said = said(output);
    let lines = said.lines().filter(|line| line.starts_with("PROBLEM "));
    let lines = lines.filter(|line| !line.starts_with("PROBLEM backup: "));
    lines.map(str::to_owned).collect()
}

/// The code that the refusal names.
#[track_caller]
fn code(output: &Output) -> String {
    let said = said(output);
    assert_eq!(output.status.code(), Some(2), "{said}");
    assert!(
        said.contains(". was ") || said.contains("\nNothing was re"),
        "{said}"
    );
    let line = said.lines().find(|line| line.starts_with("    --accept-"));
    let line = line.unwrap_or_else(|| panic!("{said}"));
    line.rsplit(' ').next().unwrap().to_owned()
}

fn accepting(mut cmd: Command, code: &str) -> Output {
    cmd.args(["--accept-problems", code]).output().unwrap()
}

#[track_caller]
fn ended(output: &Output, code: i32, reason: &str) {
    let said = said(output);
    assert_eq!(output.status.code(), Some(code), "{reason}: {said}");
    assert!(said.contains(reason), "{reason}: {said}");
}

/// A message in `general` of `described` that others follow, with a reaction and
/// neither a pin nor a thread.
const PLAIN: &str = "a plain message";

/// A community whose roles and channels were only ever changed one by one, so
/// that its audit history describes them, and a backup of it.
fn described() -> Source {
    let mut source = Source::create();
    let mut port = Port::start(&source.fixture);
    let bob = format!("m_{}", "b".repeat(43));
    assert_eq!(port.send(proof(&bob, "b0", None))["active"], true);
    for content in [PLAIN, "the last one"] {
        let mut new = post("b0", content);
        new["nonce"] = json!(test_nonce());
        let new = port.send(new);
        assert_eq!(new["ok"], true, "{new}");
        let react = json!({"op":"react","session":hash("b0"),"channel":"general",
            "message":new["message"]["id"],"emoji":"👍","reacted":true});
        let react = port.send(react);
        assert_eq!(react["ok"], true, "{react}");
    }
    drop(port);
    let audit = source.fixture.database().collection::<Document>("audit");
    let whole = "changes that the audit history does not describe";
    let to = source.fixture.dir.join("backups");
    while said(&check_backup(&[&source.backup])).contains(whole) {
        let row = audit.find_one_and_delete(doc! {"event":"roles"});
        let row = row.sort(doc! {"_id":1}).run().checked();
        assert!(row.is_some());
        source.backup = saved(&source.fixture, &to).0;
    }
    source.rows = stored(&source.fixture.database());
    source
}

/// Say in the manifest what `--backup` finds in a community with these rows.
fn name_problems(backup: &Path) {
    let found = problems(&check_backup(&[backup]));
    reseal(backup, "proofs", |manifest, _| {
        manifest["sound"] = json!(false);
        let named = found.iter().map(|line| {
            let (what, count) = line["PROBLEM ".len()..].rsplit_once(": ").unwrap();
            (what.to_owned(), json!(count.parse::<u64>().unwrap()))
        });
        manifest["problems"] = Value::Object(named.collect());
    });
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn accepted_problems_come_back_as_they_were() {
    let source = described();
    source.fixture.skip_final_check("it loses rows on purpose");
    let db = source.fixture.database();
    let news = db.collection::<Document>("audit");
    let news = news
        .find_one(doc! {"event":"message_deleted"})
        .run()
        .checked()
        .unwrap();
    let news = news.get_str("channel").unwrap().to_owned();
    // One of each kind that a restore accepts.
    for (name, row) in [
        ("messages", doc! {"content":PLAIN}),
        ("nonces", doc! {"_id.channel":"general","seq":2_i64}),
        // The audit history still has this one.
        (
            "nonces",
            doc! {"_id.channel":&news,"kind":"delete","_id.author":format!("m_{}", "a".repeat(43))},
        ),
        ("attachment_nonces", doc! {"_id.nonce":{"$exists":true}}),
        ("forum_nonces", doc! {}),
        ("outbox", doc! {}),
    ] {
        let rows = db.collection::<Document>(name);
        // The newest upload is stored as a file, and the check knows that it had
        // a receipt.
        let gone = rows.find_one_and_delete(row).sort(doc! {"$natural":-1});
        assert!(gone.run().checked().is_some(), "{name}");
    }
    let objects = source.fixture.dir.join("objects");
    for name in names(&objects) {
        fs::remove_file(objects.join(name)).unwrap();
    }
    let verify = |place: &Fixture| command(place).arg("--verify").output().unwrap();
    let before = problems(&verify(&source.fixture));
    for expected in [
        "attachment_nonces: uploads without a receipt",
        "attachments: files that are missing",
        "forum_nonces: forum writes without a receipt",
        "message_reactions: reactions to a message that is gone",
        "messages: channels with a gap between messages",
        "messages: messages that are missing",
        "nonces: deletions without a receipt",
        "nonces: messages without a receipt",
        "outbox: forum writes that are missing",
    ] {
        let expected = format!("PROBLEM {expected}: ");
        assert!(
            before.iter().any(|line| line.starts_with(&expected)),
            "{expected} {before:?}"
        );
    }
    assert_eq!(before.len(), 9, "{before:?}");
    let to = source.fixture.dir.join("backups");
    let output = backing_up(&source.fixture, &to).output().unwrap();
    ended(
        &output,
        1,
        "It holds the community with the problems above.",
    );
    let backup = backups(&to).pop().unwrap();
    let output = check_backup(&[&backup]);
    ended(&output, 1, "--restore can take it with --accept-problems.");
    assert_eq!(problems(&output), before);

    let place = Fixture::empty(&[]);
    place.skip_final_check("it accepts problems");
    let empty = contents(&place.database());
    let good = code(&restore(&place, &backup).output().unwrap());
    // Without a code, with another one, and with that of another backup.
    let mut bare = restore(&place, &backup);
    assert_eq!(code(&bare.arg("--accept-problems").output().unwrap()), good);
    let other = place.dir.join("other");
    copy(&backup, &other);
    reseal(&other, "proofs", |_, rows| rows.clear());
    let another = code(&restore(&place, &other).output().unwrap());
    assert_ne!(another, good);
    for wrong in ["", "yes", &another] {
        assert_eq!(code(&accepting(restore(&place, &backup), wrong)), good);
    }
    let mut blind = restore(&place, &backup);
    blind.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    ended(
        &accepting(blind, &good),
        2,
        "INTERCORD_ATTACHMENT_OBJECT_DIR is missing",
    );
    let output = accepting(restore(&place, &source.backup), &good);
    ended(
        &output,
        2,
        "Run the same command without --accept-problems.",
    );
    assert!(contents(&place.database()) == empty);
    assert!(names(&place.dir.join("objects")).is_empty());

    // A removal reads the same backup and asks for the same code.
    let policies = place.database().collection::<Document>("policies");
    policies
        .insert_one(doc! {"_id":key(),"restoring":ObjectId::new()})
        .run()
        .checked();
    let removal = |backup: &Path| {
        let mut cmd = command(&place);
        cmd.arg("--remove-unfinished-restore").arg(backup);
        cmd
    };
    assert_eq!(code(&removal(&backup).output().unwrap()), good);
    ended(
        &accepting(removal(&other), &good),
        2,
        "Nothing was removed.",
    );
    let marked = policies.find_one(doc! {"_id":key()}).run().checked();
    assert!(marked.unwrap().contains_key("restoring"));
    ended(
        &accepting(removal(&backup), &good),
        0,
        "Next, run --restore.",
    );

    let output = accepting(restore(&place, &backup), &good);
    ended(&output, 0, "It has the problems that you accepted");
    let mut expected = stored(&db);
    for name in ["bot_tokens", "sign_ins"] {
        expected.get_mut(name).unwrap().clear();
    }
    assert!(stored(&place.database()) == expected);
    assert_eq!(names(&place.dir.join("objects")), names(&objects));
    check(&place, true);
    assert_eq!(problems(&verify(&place)), before);

    // It works: around the gap, for the file that is gone and for what is new.
    let id = |letter: char| format!("m_{}", letter.to_string().repeat(43));
    let mut port = Port::start(&place);
    port.reject(proof(&id('f'), "f2", Some(2)), "banned");
    for (letter, seed) in [('b', "b2"), ('c', "c2")] {
        assert_eq!(port.send(proof(&id(letter), seed, None))["active"], true);
    }
    let read = port.send(history("c2"))["messages"].clone();
    let read = read.as_array().unwrap();
    assert!(read.iter().all(|message| message["content"] != PLAIN));
    let first = read.iter().find(|message| message["id"] == "msg-2");
    let first = first.unwrap();
    let file = first["attachments"][0]["id"].as_str().unwrap();
    assert_eq!(port.send(attachment_get("c2", file))["ok"], false);
    let mut page = history_page("c2", None);
    page["channel"] = json!(news);
    assert_eq!(port.send(page)["ok"], true);
    let mut new = post("b2", "after the restore");
    new["nonce"] = json!(test_nonce());
    assert_eq!(port.send(new)["ok"], true);
    // A message whose receipt and file are lost can still be deleted.
    let gone = json!({"op":"message_delete","session":hash("b2"),"channel":"general",
        "message":"msg-2","nonce":test_nonce()});
    assert_eq!(port.send(gone)["ok"], true);
    let read = port.send(history("c2"))["messages"].clone();
    let newest = read.as_array().unwrap().last().unwrap();
    assert_eq!(newest["content"], "after the restore");
    drop(port);
    // One new problem: nothing says any more that Bob deleted his own message.
    let mut after = problems(&verify(&place));
    let who = "PROBLEM audit: deletions that nothing says who asked for: 1";
    let new = after.iter().position(|line| line == who);
    after.remove(new.unwrap());
    let kind = |line: &String| line.rsplit_once(": ").unwrap().0.to_owned();
    let known: Vec<_> = before.iter().map(kind).collect();
    assert!(
        after.iter().all(|line| known.contains(&kind(line))),
        "{after:?}"
    );

    // What only --backup saw, such as a missing index, is made anew.
    clear(&place);
    copy(&source.backup, &other);
    reseal(&other, "proofs", |manifest, _| {
        manifest["sound"] = json!(false);
        manifest["problems"] = json!({"members: a needed index is missing or wrong":1});
    });
    let code = code(&restore(&place, &other).output().unwrap());
    ended(&accepting(restore(&place, &other), &code), 0, "Restored");
    ended(&verify(&place), 0, "No problems found.");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_backup_says_what_was_lost() {
    let source = described();
    source.fixture.skip_final_check("it loses rows on purpose");
    let db = source.fixture.database();
    let place = Fixture::empty(&[]);
    let to = source.fixture.dir.join("backups");
    let refused = |reason: &str| {
        let output = backing_up(&source.fixture, &to).output().unwrap();
        ended(
            &output,
            1,
            "It holds the community with the problems above.",
        );
        let backup = backups(&to).pop().unwrap();
        let output = check_backup(&[&backup]);
        let because = format!("--restore cannot take it, because of:\n    {reason}\n");
        ended(&output, 1, &because);
        ended(&accepting(restore(&place, &backup), ""), 2, CANNOT);
    };
    // The newest message and all that names it, but for its reactions.
    let mut port = Port::start(&source.fixture);
    let id = |letter: char| format!("m_{}", letter.to_string().repeat(43));
    for (letter, seed) in [('b', "b9"), ('c', "c9")] {
        assert_eq!(port.send(proof(&id(letter), seed, None))["active"], true);
    }
    let mut new = post("b9", "the newest");
    new["nonce"] = json!(test_nonce());
    let new = port.send(new)["message"]["id"].as_str().unwrap().to_owned();
    for seed in ["b9", "c9"] {
        let react = json!({"op":"react","session":hash(seed),"channel":"general",
            "message":new,"emoji":"👍","reacted":true});
        assert_eq!(port.send(react)["ok"], true);
    }
    drop(port);
    let seq: i64 = new["msg-".len()..].parse().unwrap();
    let mut gone = Vec::new();
    for (name, field) in [
        ("messages", "_id.seq"),
        ("nonces", "seq"),
        ("message_changes", "seq"),
        ("message_reactions", "_id.seq"),
    ] {
        let rows = db.collection::<Document>(name);
        let mut place = doc! {"_id.channel":"general"};
        place.insert(field, seq);
        let found = rows.find(place.clone()).run().checked();
        let found: Vec<_> = found.map(Checked::checked).collect();
        assert!(!found.is_empty(), "{name}");
        // The reactions go after the first look.
        if name != "message_reactions" {
            rows.delete_many(place.clone()).run().checked();
        }
        gone.push((name, place));
    }
    refused("messages: messages that are missing at the end of a channel");
    let (name, left) = gone.pop().unwrap();
    db.collection::<Document>(name)
        .delete_many(left)
        .run()
        .checked();
    let words = db.collection::<Document>("message_search");
    let words = words.delete_many(doc! {"_id.channel":"general","_id.seq":seq});
    words.run().checked();

    // A whole collection. The rows that are left say nothing about it.
    db.collection::<Document>("invites").drop().run().checked();
    let problem = "invites: the collection is missing";
    refused(problem);
    let backup = backups(&to).pop().unwrap();
    let output = check_backup(&[&backup]);
    assert_eq!(problems(&output), Vec::<String>::new());
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn other_problems_stay_refused() {
    let source = described();
    let place = Fixture::empty(&[]);
    let empty = contents(&place.database());
    let bad = place.dir.join("bad");
    let spoil = |name: &str, sound: bool, change: &dyn Fn(&mut Vec<Document>)| {
        copy(&source.backup, &bad);
        reseal(&bad, name, |manifest, rows| {
            manifest["sound"] = json!(sound);
            change(rows);
        });
        if !sound {
            name_problems(&bad);
        }
    };
    let refused = |reason: &str| {
        // Whatever code somebody makes up.
        for code in ["", "00000000"] {
            ended(&accepting(restore(&place, &bad), code), 2, reason);
        }
        ended(&restore(&place, &bad).output().unwrap(), 2, reason);
        assert!(contents(&place.database()) == empty);
    };
    let last = |rows: &mut Vec<Document>| {
        let seq = |row: &Document| row.get_document("_id").unwrap().get_i64("seq").unwrap();
        let general =
            |row: &Document| row.get_document("_id").unwrap().get_str("channel") == Ok("general");
        let newest = rows.iter().filter(|row| general(row)).map(seq).max();
        rows.retain(|row| !general(row) || Some(seq(row)) != newest);
    };
    type Change<'a> = &'a dyn Fn(&mut Vec<Document>);
    let changes: [(&str, Change, &str); 8] = [
        ("bans", &Vec::clear, "bans: bans that are missing"),
        ("member_timeouts", &Vec::clear, "member_timeouts: "),
        (
            "role_config",
            &Vec::clear,
            "role_config: the row is missing",
        ),
        ("channel_tombstones", &Vec::clear, "channel_tombstones: "),
        ("audit", &|rows| rows.truncate(1), "audit: "),
        (
            "messages",
            &last,
            "messages: messages that are missing at the end",
        ),
        // Nobody can say what such a row was.
        (
            "nonces",
            &|rows| drop(rows[0].insert("x", 1)),
            "nonces: rows that the worker cannot read",
        ),
        (
            "ownership",
            &|rows| drop(rows[0].insert("revision", 0_i64)),
            "ownership: an owner older",
        ),
    ];
    for (name, change, reason) in changes {
        spoil(name, false, change);
        let output = check_backup(&[&bad]);
        ended(&output, 1, "--restore cannot take it, because of:");
        assert!(
            said(&output).contains(&format!("\n    {reason}")),
            "{reason}"
        );
        refused(CANNOT);
    }
    // One that could be accepted, if the backup said that it was there then.
    let lose = |rows: &mut Vec<Document>| drop(rows.remove(0));
    spoil("outbox", false, &lose);
    code(&restore(&place, &bad).output().unwrap());
    for problems in [
        json!({}),
        json!({"outbox: forum writes that are missing":2}),
    ] {
        reseal(&bad, "proofs", |manifest, _| {
            manifest["problems"] = problems.clone()
        });
        ended(
            &check_backup(&[&bad]),
            1,
            "--restore cannot take it, because of:",
        );
        refused(CANNOT);
    }
    spoil("outbox", true, &lose);
    refused(CANNOT);
    // It is damaged itself, and the same words are about one of its own files.
    for gone in [true, false] {
        spoil("outbox", false, &lose);
        let file = bad.join("files").join(hash("hello"));
        match gone {
            true => fs::remove_file(file).unwrap(),
            false => fs::write(file, "hellp").unwrap(),
        }
        ended(&check_backup(&[&bad]), 1, "This backup is damaged");
        refused(CANNOT);
    }

    // A moderator's deletion and one of the two receipts that would still show
    // that its record is gone.
    let moderated = |row: &Document| row.get_str("event") == Ok("message_deleted");
    let record = rows(&source.backup, "audit").into_iter();
    let mut record = record.map(|row| Document::try_from(row).unwrap());
    let record = record.find(moderated).unwrap();
    let seq = record.get_i64("seq").unwrap();
    for deletion in [true, false] {
        spoil("nonces", false, &|rows| {
            let before = rows.len();
            rows.retain(|row| {
                let id = row.get_document("_id").unwrap();
                id.get_str("channel") != record.get_str("channel")
                    || row.get_i64("seq") != Ok(seq)
                    || row.contains_key("kind") != deletion
            });
            assert_eq!(rows.len(), before - 1);
        });
        code(&restore(&place, &bad).output().unwrap());
        reseal(&bad, "audit", |_, rows| rows.retain(|row| !moderated(row)));
        name_problems(&bad);
        let output = check_backup(&[&bad]);
        let because = "because of:\n    audit: deletions that nothing says who asked for\n";
        ended(&output, 1, because);
        refused(CANNOT);
    }

    // Every row on its own. Only these collections may lack one.
    let taken = |name: &'static str, dir: &Path| {
        copy(&source.backup, dir);
        let whole = rows(&source.backup, name);
        let whole = whole
            .iter()
            .map(|row| Document::try_from(row.clone()).unwrap());
        let whole: Vec<_> = whole.collect();
        (0..whole.len()).any(|at| {
            reseal(dir, name, |manifest, rows| {
                manifest["sound"] = json!(false);
                rows.clone_from(&whole);
                rows.remove(at);
            });
            name_problems(dir);
            said(&check_backup(&[dir])).contains("--restore can take it")
        })
    };
    let names: Vec<_> = saved_collections().iter().map(|entry| entry.name).collect();
    let mut found: Vec<_> = std::thread::scope(|scope| {
        let parts = (0..3).map(|part| {
            let (names, taken) = (&names, &taken);
            let dir = place.dir.join(format!("part-{part}"));
            scope.spawn(move || {
                let names = names.iter().skip(part).step_by(3).copied();
                names.filter(|name| taken(name, &dir)).collect::<Vec<_>>()
            })
        });
        let parts: Vec<_> = parts.collect();
        parts
            .into_iter()
            .flat_map(|part| part.join().unwrap())
            .collect()
    });
    found.sort_unstable();
    let may = [
        "attachment_nonces",
        "forum_nonces",
        "messages",
        "nonces",
        "outbox",
    ];
    assert_eq!(found, may);

    // A row of the audit history beside a loss that can be accepted. These are
    // the only ones that nothing else tells of.
    spoil("outbox", false, &lose);
    let whole = rows(&source.backup, "audit");
    let whole = whole
        .iter()
        .map(|row| Document::try_from(row.clone()).unwrap());
    let whole: Vec<_> = whole.collect();
    let mut unnoticed = Vec::new();
    for at in 0..whole.len() {
        reseal(&bad, "audit", |_, rows| {
            rows.clone_from(&whole);
            rows.remove(at);
        });
        name_problems(&bad);
        if said(&check_backup(&[&bad])).contains("--restore can take it") {
            unnoticed.push(whole[at].get_str("event").unwrap());
        }
    }
    unnoticed.sort_unstable();
    unnoticed.dedup();
    let known = [
        // A new token of a bot.
        "bot_changed",
        "invite_revoked",
        "ownership_transfer_receipt",
        "reactions_removed",
        // Of a role that was deleted since.
        "role_icon_changed",
        // The one whose webhook went with its channel.
        "webhook_changed",
    ];
    assert_eq!(unnoticed, known);
}
