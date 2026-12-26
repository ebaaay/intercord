//! `intercord-mongo --restore` against a real server.
use super::{
    backup::{back_up, backups, check_backup, copy, files, said, saved, target},
    desktop::{gateway, Service},
    verify::{member as id, populate, CONTENT},
    *,
};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::RawDocumentBuf;
use std::{
    collections::BTreeMap,
    fs::File,
    path::{Path, PathBuf},
    process::{Command, Output},
    thread,
    time::Duration,
};

const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef99";

pub fn restore(fixture: &Fixture, backup: &Path) -> Command {
    let mut cmd = command(fixture);
    cmd.arg("--restore").arg(backup);
    cmd
}

fn run(mut cmd: Command) -> Output {
    cmd.output().unwrap()
}

/// Nothing was restored, for this reason.
#[track_caller]
fn refused(output: Output, reason: &str) {
    let said = said(&output);
    assert_eq!(output.status.code(), Some(2), "{said}");
    assert!(
        said.contains(reason) && said.ends_with("No community was restored.\n"),
        "{said}"
    );
}

/// Every row of the database, as stored.
fn stored(db: &Database) -> BTreeMap<String, Vec<Vec<u8>>> {
    let names = db.list_collection_names().run().checked().into_iter();
    names
        .filter(|name| !name.starts_with("system."))
        .map(|name| {
            let rows = db
                .collection::<RawDocumentBuf>(&name)
                .find(doc! {})
                .run()
                .checked();
            let mut rows: Vec<_> = rows.map(|row| row.checked().into_bytes()).collect();
            rows.sort();
            (name, rows)
        })
        .collect()
}

fn verified(fixture: &Fixture) {
    let output = command(fixture).arg("--verify").output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    check(fixture, true);
}

/// A backup of the community in verify.rs, whose server is gone.
fn from_lost_server(name: &str) -> (PathBuf, BTreeMap<String, Vec<Vec<u8>>>) {
    let source = Fixture::create();
    drop(populate(&source));
    let rows = stored(&source.database());
    let backup = std::env::temp_dir().join(format!("{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&backup);
    copy(&saved(&source), &backup);
    (backup, rows)
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_new_server_gets_the_community_back() {
    let (backup, mut before) = from_lost_server("restore-all");
    let fixture = Fixture::empty(&[]);
    let output = run(restore(&fixture, &backup));
    let report = said(&output);
    assert_eq!(output.status.code(), Some(0), "{report}");
    for line in [
        "No problems found.",
        "must use the same member-key",
        "Repeat the kicks, bans, timeouts and role changes",
        "- 2 unused invites were revoked",
        "- 1 pending consents to own the community were dropped",
    ] {
        assert!(report.contains(line), "{report}");
    }
    assert!(!report.contains("owner invite"));
    verified(&fixture);

    // Everything is as it was, except for what could be used a second time.
    let db = fixture.database();
    let mut after = stored(&db);
    assert_eq!(after.remove("ownership_consents"), Some(vec![]));
    assert_eq!(before.remove("ownership_consents").unwrap().len(), 1);
    let invites = before.remove("invites").unwrap().into_iter();
    let revoked = invites.map(|row| {
        let mut invite = mongodb::bson::from_slice::<Document>(&row).unwrap();
        invite.insert("revoked", true);
        mongodb::bson::to_vec(&invite).unwrap()
    });
    let mut revoked: Vec<_> = revoked.collect();
    revoked.sort();
    assert_eq!(revoked.len(), 2);
    assert!(after.remove("invites") == Some(revoked));
    assert!(before == after);
    let objects = files(&fixture.dir.join("objects"));
    assert_eq!(objects.len(), 1);
    assert_eq!(fs::read(&objects[0]).unwrap(), b"hello");

    // The members come back without joining, and find what they left.
    let mut port = Port::start(&fixture);
    port.reject(history("ann"), "unauthorized");
    let (ann, bob, cara) = (id('a'), id('b'), id('c'));
    for (member, seed) in [(&ann, "ann-n"), (&bob, "bob-n"), (&cara, "cara-n")] {
        let reply = port.send(proof(member, seed, None));
        assert_eq!(
            (&reply["active"], &reply["revision"]),
            (&json!(true), &json!(1))
        );
    }
    let messages = port.send(history("cara-n"))["messages"].clone();
    assert_eq!(messages.as_array().unwrap().len(), 3);
    let file = messages[1]["attachments"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let file = port.send(attachment_get("cara-n", &file));
    assert_eq!(file["attachment"]["data"], "aGVsbG8=");
    let inline = messages[2]["attachments"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        port.send(attachment_get("cara-n", &inline))["attachment"]["data"],
        "YQ=="
    );
    let threads = port.send(forum_list("cara-n", "help"));
    let thread = thread_ids(&threads)[0].clone();
    let replies = port.send(forum_thread("cara-n", &thread));
    assert_eq!(replies["messages"].as_array().unwrap().len(), 3);
    assert_eq!(replies["thread"]["locked"], true);

    // Bob still owns it and Ann does not. Cara must consent again.
    let roles = |seed| json!({"op":"roles","session":hash(seed)});
    assert_eq!(port.send(roles("bob-n"))["revision"], 4);
    port.reject(roles("ann-n"), "denied");
    let transfer = json!({"op":"transfer_ownership","session":hash("bob-n"),"target":cara,
        "target_generation":1,"revision":1});
    port.reject(transfer, "denied");
    // Dan was kicked. He may join again, but is still timed out. Eve left, and
    // the invite is dead.
    let dan = port.send(proof(&id('d'), "dan-n", None));
    assert_eq!(
        (&dan["active"], &dan["revision"]),
        (&json!(false), &json!(2))
    );
    assert_eq!(port.send(proof(&id('d'), "dan-m", Some(2)))["revision"], 3);
    port.reject(history("dan-m"), "unauthorized");
    assert_eq!(port.send(proof(&id('e'), "eve-n", None))["active"], false);
    let mut join = proof(&id('f'), "new", Some(0));
    join["invite"] = json!(hash("an invite"));
    port.reject(join, "denied");

    // Work goes on. A repeated request writes nothing, and new numbers follow
    // the old ones.
    let receipts = db.collection::<Document>("forum_nonces");
    let receipt = receipts.find_one(doc! {"_id.operation":"reply","_id.author":&cara});
    let receipt = receipt.run().checked().unwrap();
    let nonce = receipt
        .get_document("_id")
        .unwrap()
        .get_str("nonce")
        .unwrap();
    let repeated = port.send(forum_reply("cara-n", &thread, nonce, CONTENT));
    assert_eq!(repeated["replay"], true);
    let mut next = post("bob-n", "after the restore");
    next["nonce"] = json!("after");
    assert_eq!(port.send(next)["message"]["id"], "msg-4");
    let new = port.send(forum_post(
        "cara-n",
        "help",
        "after",
        "After",
        &["bug"],
        "New",
    ));
    assert!(!thread_ids(&threads).contains(&new["thread"]["id"].as_str().unwrap().to_owned()));
    assert_eq!(port.send(proof(&id('g'), "gus", Some(0)))["revision"], 1);
    drop(port);
    verified(&fixture);

    // A second restore, or another one over it, changes nothing.
    let now = stored(&db);
    refused(
        run(restore(&fixture, &backup)),
        "already has data in the collection",
    );
    assert!(stored(&db) == now);
    fs::remove_dir_all(backup).unwrap();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_a_good_backup_enters_an_empty_place() {
    let (backup, rows) = from_lost_server("restore-refuse");
    let fixture = Fixture::empty(&[]);
    let db = fixture.database();
    // Another community may be there, and stays as it is.
    assert!(fixture.open(OTHER, "Other"));
    let other = stored(&db);
    let untouched = |what: &str| {
        assert!(stored(&db) == other, "{what}");
        assert!(files(&fixture.dir.join("objects")).is_empty(), "{what}");
    };

    // Not this backup.
    let usage = command(&fixture).arg("--restore").output().unwrap();
    refused(
        usage,
        "Usage: intercord-mongo --restore [--accept-problems] <backup>",
    );
    refused(run(restore(&fixture, &fixture.dir)), "it has no manifest");
    for (setting, value) in [
        ("INTERCORD_COMMUNITY_ID", OTHER),
        ("INTERCORD_ORIGIN", "https://other.test"),
    ] {
        let mut cmd = restore(&fixture, &backup);
        cmd.env(setting, value);
        refused(run(cmd), "belongs to another community or origin");
    }
    let mut cmd = restore(&fixture, &backup);
    cmd.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    refused(run(cmd), "INTERCORD_ATTACHMENT_OBJECT_DIR is missing");
    let bad = fixture.dir.join("bad");
    for file in files(&backup) {
        let _ = fs::remove_dir_all(&bad);
        copy(&backup, &bad);
        let name = file.strip_prefix(&backup).unwrap();
        let mut bytes = fs::read(&file).unwrap();
        let middle = bytes.len() / 2;
        bytes[middle] ^= 1;
        fs::write(bad.join(name), bytes).unwrap();
        let mut cmd = command(&fixture);
        // Damage to the backup itself cannot be accepted.
        cmd.args(["--restore", "--accept-problems"]).arg(&bad);
        let output = cmd.output().unwrap();
        assert_eq!(output.status.code(), Some(2), "{}", name.display());
        untouched("a damaged backup");
    }
    // Steps of an upgrade that this version does not know.
    let _ = fs::remove_dir_all(&bad);
    copy(&backup, &bad);
    let text = fs::read_to_string(bad.join("manifest.json")).unwrap();
    let text = text.replacen("\"upgrades\": []", "\"upgrades\": [\"later\"]", 1);
    fs::write(bad.join("manifest.json"), &text).unwrap();
    let sum = format!("{}  manifest.json\n", hash(&text));
    fs::write(bad.join("manifest.sha256"), sum).unwrap();
    assert_eq!(check_backup(&bad).status.code(), Some(0));
    refused(run(restore(&fixture, &bad)), "made by a newer version");
    untouched("a newer backup");

    // Not this place. One row or one file is enough.
    for collection in collections() {
        let found = db.collection::<RawDocumentBuf>(collection.name);
        let row = RawDocumentBuf::from_bytes(rows[collection.name][0].clone()).unwrap();
        found.insert_one(row).run().checked();
        let reason = format!("already has data in the collection {}", collection.name);
        refused(run(restore(&fixture, &backup)), &reason);
        let ours = doc! {"$or":[{"_id.community":COMMUNITY},{"_id.member.community":COMMUNITY},{"_id.scope.community":COMMUNITY}]};
        assert_eq!(found.delete_many(ours).run().checked().deleted_count, 1);
    }
    let scope = hex::encode(Sha256::digest(format!("{ORIGIN}\0{COMMUNITY}")));
    let file = fixture
        .dir
        .join(format!("objects/{scope}-{}.blob", hash("x")));
    fs::write(&file, "x").unwrap();
    refused(
        run(restore(&fixture, &backup)),
        "already holds files of this community",
    );
    fs::remove_file(file).unwrap();
    untouched("a refusal");

    assert_eq!(run(restore(&fixture, &backup)).status.code(), Some(0));
    verified(&fixture);
    let after = stored(&db);
    for (name, rows) in other {
        assert!(rows.iter().all(|row| after[&name].contains(row)), "{name}");
    }
    fs::remove_dir_all(backup).unwrap();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn problems_from_before_the_backup_need_consent() {
    let source = Fixture::create();
    source.skip_final_check("it removes a receipt by hand");
    drop(populate(&source));
    source
        .database()
        .collection::<Document>("nonces")
        .delete_one(doc! {})
        .run()
        .checked();
    let target = target(&source);
    assert_eq!(back_up(&source, &target).status.code(), Some(1));
    let backup = backups(&target).pop().unwrap();

    let fixture = Fixture::empty(&[]);
    fixture.skip_final_check("the backup already had a problem");
    let output = run(restore(&fixture, &backup));
    assert!(said(&output).contains("nonces: messages without a receipt: 1"));
    refused(output, "with --accept-problems");
    let mut cmd = command(&fixture);
    let output = cmd
        .args(["--restore", "--accept-problems"])
        .arg(&backup)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1), "{}", said(&output));
    assert!(said(&output).contains("Restored the community"));
    check(&fixture, true);
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&id('a'), "ann-n", None))["active"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_owner_invite_does_not_come_back() {
    // One community that --init closed, and one from before owner invites that
    // the first person to join would own.
    for closed in [true, false] {
        let source = Fixture::empty(&[]);
        let mut code = String::new();
        if closed {
            let output = source.init(COMMUNITY, "Retro Games");
            let text = String::from_utf8(output.stdout).unwrap();
            code = text
                .lines()
                .map(str::trim)
                .find(|line| line.len() == 43)
                .unwrap()
                .to_owned();
        } else {
            assert!(source.open(COMMUNITY, "Retro Games"));
        }
        let backup = saved(&source);

        let fixture = Fixture::empty(&[]);
        let output = run(restore(&fixture, &backup));
        assert_eq!(output.status.code(), Some(0), "{}", said(&output));
        assert!(said(&output).contains("Run intercord-mongo --owner-invite for a new one."));
        verified(&fixture);
        let mut port = Port::spawn(command(&fixture));
        port.reject(proof(&id('a'), "stranger", Some(0)), "denied");
        for (seed, code) in [("old", code.as_str()), ("zero", "")] {
            let mut join = proof(&id('a'), seed, Some(0));
            join["invite"] = json!(if code.is_empty() {
                "0".repeat(64)
            } else {
                hash(code)
            });
            port.reject(join, "denied");
        }
        let mut cmd = command(&fixture);
        cmd.arg("--owner-invite");
        let text = String::from_utf8(fixture.show(cmd).stdout).unwrap();
        let new = text
            .lines()
            .map(str::trim)
            .find(|line| line.len() == 43)
            .unwrap();
        let mut join = proof(&id('a'), "owner", Some(0));
        join["invite"] = json!(hash(new));
        assert_eq!(port.send(join)["revision"], 1);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_interrupted_restore_starts_over() {
    let (backup, _) = from_lost_server("restore-interrupted");
    // The server keeps an abandoned transaction for 60 seconds otherwise.
    let fixture = Fixture::empty(&["enableTestCommands=1", "transactionLifetimeLimitSeconds=2"]);
    let db = fixture.database();
    let admin = fixture.admin();
    let clear = || {
        for collection in collections() {
            db.collection::<Document>(collection.name)
                .delete_many(doc! {})
                .run()
                .checked();
        }
        for file in files(&fixture.dir.join("objects")) {
            fs::remove_file(file).unwrap();
        }
    };

    // Killed at each write in turn, until it gets through. The server can still
    // carry out the write it was holding, also after the next run has begun.
    let writes = ["insert", "update", "commitTransaction", "delete"];
    let mut steps = 0;
    loop {
        let count = init::hold(&admin, &writes, steps, 300);
        let mut cmd = restore(&fixture, &backup);
        let cmd = cmd.stdout(Stdio::null()).stderr(Stdio::null());
        let mut child = cmd.spawn().unwrap();
        if !init::held(&admin, &mut child, count) {
            assert_eq!(child.wait().unwrap().code(), Some(0));
            break;
        }
        child.kill().unwrap();
        child.wait().unwrap();
        init::release(&admin);
        // Half of the time, start the next run before the held write arrives.
        if steps % 2 == 0 {
            thread::sleep(Duration::from_millis(400));
        }
        let policies = db.collection::<Document>("policies");
        let policy = policies.find_one(doc! {"_id":key()}).run().checked();
        if policy.is_none_or(|row| row.contains_key("restoring")) {
            check(&fixture, false);
        } else {
            // The held write was the last one. It must have opened everything.
            verified(&fixture);
            clear();
        }
        steps += 1;
    }
    init::release(&admin);
    assert!(steps >= collections().len() as i32, "only {steps} steps");
    verified(&fixture);

    // It fails halfway without being killed, and says what to do.
    clear();
    admin
        .run_command(doc! {"configureFailPoint":"failCommand","mode":{"skip":8},
        "data":{"failCommands":["insert"],"errorCode":14031}})
        .run()
        .checked();
    let output = run(restore(&fixture, &backup));
    init::release(&admin);
    refused(
        output,
        "The restore did not finish. Nobody can use what is there.",
    );
    check(&fixture, false);
    init::refused(
        fixture.init(COMMUNITY, "Again"),
        "already has data in the collection",
    );
    // A second one has to wait for the first.
    let lock = File::open(fixture.dir.join("uri")).unwrap();
    lock.lock().unwrap();
    refused(
        run(restore(&fixture, &backup)),
        "The same command is already running.",
    );
    drop(lock);
    assert_eq!(run(restore(&fixture, &backup)).status.code(), Some(0));
    verified(&fixture);
    fs::remove_dir_all(backup).unwrap();
}

/// Set INTERCORD_TEST_BACKUP to a backup of the community in verify.rs from
/// another machine, to show that this one needs nothing else of it.
#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node"]
fn through_the_gateway() {
    let backup = std::env::var_os("INTERCORD_TEST_BACKUP").map(PathBuf::from);
    let backup = backup.unwrap_or_else(|| from_lost_server("restore-gateway").0);
    let fixture = Fixture::empty(&[]);
    let output = run(restore(&fixture, &backup));
    assert_eq!(output.status.code(), Some(0), "{}", said(&output));
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&fixture.dir)
        .arg(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port")).join("owner.mjs"));
    let mut people = Service::start(cmd, &fixture.dir);
    people.expect("keys\n", 20);
    let (service, port) = gateway(&fixture);
    let named = ['b', 'c', 'd'].map(|letter| {
        let member = id(letter);
        format!("{member}:{}", canonical(&member))
    });
    people.send(&format!("restored {port} {}", named.join(" ")));
    people.expect("restored\n", 60);
    service.finish();
    people.finish();
}
