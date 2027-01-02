//! `--upgrade`: the one-time grants of ATTACH_FILES and EMBED_LINKS, and the
//! state of old files.
use super::attachment_permission::{
    accepted, file_id, join, member, post_with, upload_to, ATTACH, SEND,
};
use super::*;

const EMBED: u64 = 1 << 14;
const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";

/// Runs the command. Returns whether it worked and what it printed as an error.
fn run(host: &Fixture) -> (bool, String) {
    let output = command(host).arg("--upgrade").output().unwrap();
    let [out, errors] = [output.stdout, output.stderr].map(|text| String::from_utf8(text).unwrap());
    assert!(!out.contains("mongodb://") && !errors.contains("mongodb://"));
    let worked = output.status.success();
    assert_eq!(out.contains("The database is ready"), worked, "{out}");
    (worked, errors)
}

pub fn upgrade(host: &Fixture) {
    assert_eq!(run(host), (true, String::new()));
}

fn stopped(host: &Fixture, reason: &str) {
    let (worked, errors) = run(host);
    assert!(!worked && errors.contains(reason), "{errors}");
}

/// What `--check` answers and what the worker answers the gateway.
fn mismatch(host: &Fixture, code: i32, reason: &str) {
    let mut worker = command(host);
    worker.stdin(Stdio::null());
    let mut check = command(host);
    check.arg("--check");
    for mut cmd in [check, worker] {
        let output = cmd.output().unwrap();
        assert_eq!(output.status.code(), Some(code));
        let errors = String::from_utf8(output.stderr).unwrap();
        assert!(
            errors.contains(reason) && errors.lines().count() == 1,
            "{errors}"
        );
        assert!(output.stdout.is_empty());
    }
}

/// A mistake in the command changes nothing and says what is wrong.
fn refuse_mistakes(host: &Fixture) {
    let mut extra = command(host);
    extra.args(["--upgrade", "now"]);
    let mut unset = command(host);
    unset.arg("--upgrade").env_remove("INTERCORD_ORIGIN");
    for (mut cmd, reason) in [(extra, "Usage"), (unset, "INTERCORD_ORIGIN")] {
        let output = cmd.output().unwrap();
        assert!(!output.status.success() && output.stdout.is_empty());
        let errors = String::from_utf8(output.stderr).unwrap();
        assert!(errors.contains(reason), "{errors}");
    }
}

fn config(db: &Database, community: &str) -> Document {
    db.collection::<Document>("role_config")
        .find_one(doc! {"_id":{"origin":ORIGIN,"community":community}})
        .run()
        .checked()
        .unwrap()
}

/// The permissions of each role in order, then the allowed bits of each
/// overwrite.
fn bits(db: &Database, community: &str) -> (Vec<u64>, Vec<u64>) {
    let config = config(db, community);
    let parse = |row: &Document, field: &str| row.get_str(field).unwrap().parse::<u64>().unwrap();
    let list = |row: &Document, field: &str| {
        row.get_array(field)
            .unwrap()
            .iter()
            .map(|value| value.as_document().unwrap().clone())
            .collect::<Vec<_>>()
    };
    (
        list(&config, "roles")
            .iter()
            .map(|role| parse(role, "permissions"))
            .collect(),
        list(&config, "channels")
            .iter()
            .flat_map(|channel| list(channel, "overwrites"))
            .map(|overwrite| parse(&overwrite, "allow"))
            .collect(),
    )
}

/// The roles of a community from before ATTACH_FILES and EMBED_LINKS. One overwrite
/// denies each of them.
fn old_roles(revision: i64) -> Value {
    json!({
        "op":"replace_roles","session":hash("owner"),"revision":revision,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"silent","name":"Silent","position":1,"color":null,"hoist":false,"permissions":"66560"},
            {"id":"chosen","name":"Chosen","position":2,"color":null,"hoist":false,"permissions":"34816"}],
        "assignments":[],
        "channels":[{"id":"general","overwrites":[
            {"type":"role","id":"everyone","generation":null,"allow":"0","deny":"2048"},
            {"type":"role","id":"silent","generation":null,"allow":"2048","deny":"16384"},
            {"type":"role","id":"chosen","generation":null,"allow":"2048","deny":"32768"}]}]
    })
}

fn forget_upgrade(db: &Database) {
    db.collection::<Document>("upgrades").drop().run().checked();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn upgrade_grants_files_and_link_cards_once() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes finished upgrades by hand");
    let db = fixture.database();
    let owner = member('a');
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "owner");
    assert_eq!(port.send(old_roles(0))["revision"], 1);
    let mut other = config(&db, COMMUNITY);
    other.insert("_id", doc! {"origin":ORIGIN,"community":OTHER});
    db.collection::<Document>("role_config")
        .insert_one(other)
        .run()
        .checked();
    let before = config(&db, OTHER);

    // Without the step, nothing starts and a running worker reports it. Reading
    // does not grant anything.
    forget_upgrade(&db);
    port.reject(json!({"op":"ping"}), "unavailable");
    accepted(&mut port, json!({"op":"roles","session":hash("owner")}));
    drop(port);
    let command = "run `intercord-mongo --upgrade`";
    mismatch(&fixture, 3, command);
    db.create_collection("upgrades").run().checked();
    mismatch(&fixture, 3, command);
    let old = (vec![68608, 66560, SEND | ATTACH], vec![0, SEND, SEND]);
    assert_eq!(bits(&db, COMMUNITY), old);

    // Roles and overwrites that let people send now let them attach and show
    // link cards. An explicit denial of either stays. The worker's own rights are enough.
    refuse_mistakes(&fixture);
    assert_eq!(bits(&db, COMMUNITY), old);
    fixture.grant(Some(super::two_communities::WORKER_RIGHTS));
    upgrade(&fixture);
    fixture.grant(None);
    check(&fixture, true);
    let new = (
        vec![68608 | ATTACH | EMBED, 66560, SEND | ATTACH | EMBED],
        vec![0, SEND | ATTACH, SEND | EMBED],
    );
    assert_eq!(bits(&db, COMMUNITY), new);
    assert_eq!(config(&db, COMMUNITY).get_i64("revision"), Ok(3));
    assert_eq!(config(&db, OTHER), before);
    let done = db
        .collection::<Document>("upgrades")
        .find_one(doc! {})
        .run()
        .checked();

    // A second run changes nothing, not even after the owner took the
    // permission away.
    upgrade(&fixture);
    assert_eq!(config(&db, COMMUNITY).get_i64("revision"), Ok(3));
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(old_roles(3))["revision"], 4);
    upgrade(&fixture);
    assert_eq!(bits(&db, COMMUNITY), old);
    assert_eq!(config(&db, COMMUNITY).get_i64("revision"), Ok(4));
    let upgrades = db.collection::<Document>("upgrades");
    assert_eq!(upgrades.find_one(doc! {}).run().checked(), done);
    assert_counts(&db, &[("upgrades", 8)]);

    // One that lacks only the newest grant gets that one, and no other again.
    let newest = doc! {"_id.upgrade":"embed-links"};
    upgrades.delete_one(newest).run().checked();
    check(&fixture, true);
    drop(Port::start(&fixture));
    upgrade(&fixture);
    let cards = (
        vec![68608 | EMBED, 66560, SEND | ATTACH | EMBED],
        vec![0, SEND, SEND | EMBED],
    );
    assert_eq!(bits(&db, COMMUNITY), cards);
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(old_roles(5))["revision"], 6);
    drop(port);

    // Later versions can add fields and steps that this one does not know.
    let mut later = key();
    later.insert("upgrade", "a-later-step");
    let later = |oldest: i32| doc! {"_id":&later,"oldestWorker":oldest,"note":"new"};
    upgrades
        .update_many(doc! {}, doc! {"$set":{"note":"new"}})
        .run()
        .checked();
    upgrades.insert_one(later(1)).run().checked();
    check(&fixture, true);
    upgrade(&fixture);
    // One that needs a newer worker stops this one, also from upgrading.
    upgrades
        .replace_one(doc! {"_id.upgrade":"a-later-step"}, later(2))
        .run()
        .checked();
    mismatch(&fixture, 4, "A newer version has upgraded this community");
    stopped(&fixture, "A newer version has upgraded this community");
    // A row that does not say it is not trusted either.
    upgrades
        .update_many(doc! {}, doc! {"$set":{"oldestWorker":"1"}})
        .run()
        .checked();
    check(&fixture, false);
    stopped(&fixture, "a stored row that is not valid");

    // A step that cannot finish leaves no trace of itself.
    upgrades.delete_many(doc! {}).run().checked();
    let roles = db.collection::<Document>("role_config");
    roles
        .update_one(doc! {"_id":key()}, doc! {"$set":{"unknown":1}})
        .run()
        .checked();
    stopped(&fixture, "a stored row that is not valid");
    assert_counts(&db, &[("upgrades", 0)]);
    roles
        .update_one(doc! {"_id":key()}, doc! {"$unset":{"unknown":1}})
        .run()
        .checked();

    // Without the row that holds the roles, the message names it.
    let saved = config(&db, COMMUNITY);
    roles.delete_one(doc! {"_id":key()}).run().checked();
    stopped(&fixture, "in the collection role_config is missing");
    assert_counts(&db, &[("upgrades", 0)]);
    roles.insert_one(saved).run().checked();

    // The grant and the row that records it are saved together. A grant on its
    // own would be made again, after the owner has taken it away.
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["insert"], "namespace": "intercord.upgrades", "errorCode": 2},
    );
    stopped(&fixture, "a request failed");
    fixture.fail_commands("off", doc! {});
    assert_eq!(bits(&db, COMMUNITY), old);
    assert_counts(&db, &[("upgrades", 0)]);

    // An address of another community, which would otherwise look empty.
    let mut elsewhere = super::command(&fixture);
    elsewhere.arg("--upgrade").env(
        "INTERCORD_COMMUNITY_ID",
        "0194ad36-298f-7b7a-aee5-a860e50fef25",
    );
    let output = elsewhere.output().unwrap();
    let errors = String::from_utf8(output.stderr).unwrap();
    assert!(!output.status.success() && output.stdout.is_empty());
    assert!(errors.contains("no such community"), "{errors}");
    // The commit fails for a moment, and the driver runs the step again. A row
    // saved on its own would make it look finished, without the grant.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands": ["commitTransaction"], "errorCode": 112,
        "errorLabels": ["TransientTransactionError"]},
    );
    upgrade(&fixture);
    assert_eq!(bits(&db, COMMUNITY), new);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn upgrade_gives_old_files_a_state() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes files by hand");
    let db = fixture.database();
    let [owner, author, reader] = ['a', 'b', 'c'].map(member);
    let mut port = Port::start(&fixture);
    for (id, seed) in [(&owner, "owner"), (&author, "author"), (&reader, "reader")] {
        join(&mut port, id, seed);
    }
    let mut files = vec![];
    let later = test_nonce();
    for (nonce, data) in [
        (&test_nonce(), "aGVsbG8="),
        (&test_nonce(), "Ynll"),
        (&later, "b2s="),
    ] {
        let request = upload_to("author", "general", nonce, data);
        files.push(file_id(&accepted(&mut port, request)));
    }
    accepted(
        &mut port,
        post_with("author", "general", &test_nonce(), &files[0]),
    );

    // Rows from an older worker have no state, whether posted or not.
    let attachments = db.collection::<Document>("attachments");
    attachments
        .update_many(doc! {}, doc! {"$unset":{"state":1}})
        .run()
        .checked();
    for file in &files {
        port.reject(attachment_get("reader", file), "denied");
        accepted(&mut port, attachment_get("author", file));
    }
    // An exact retry and a new post work without a state, and a post sets it.
    let retry = upload_to("author", "general", &later, "b2s=");
    assert_eq!(accepted(&mut port, retry)["replay"], true);
    accepted(
        &mut port,
        post_with("author", "general", &test_nonce(), &files[2]),
    );
    accepted(&mut port, attachment_get("reader", &files[2]));

    // The grant is already recorded. A rerun still repairs the files.
    let states = || {
        files
            .iter()
            .map(|file| {
                let row = attachments
                    .find_one(doc! {"_id.attachment":file,"_id.community":COMMUNITY})
                    .run()
                    .checked()
                    .unwrap();
                row.get_str("state").unwrap().to_owned()
            })
            .collect::<Vec<_>>()
    };
    // Files of another community in the same database are not its business.
    let foreign = {
        let mut id = doc! {"origin":ORIGIN,"community":OTHER};
        id.insert("attachment", &files[0]);
        doc! {"_id":id,"author":&author,"channel":"general","revoked":false}
    };
    attachments.insert_one(&foreign).run().checked();
    for _ in 0..2 {
        upgrade(&fixture);
        assert_eq!(states(), ["attached", "pending", "attached"]);
    }
    let kept = attachments.find_one(doc! {"_id.community":OTHER}).run();
    assert_eq!(kept.checked(), Some(foreign));
    // An older worker, back for a while, posts a file without opening it.
    attachments
        .update_one(
            doc! {"_id.attachment":&files[2],"_id.community":COMMUNITY},
            doc! {"$set":{"state":"pending"}},
        )
        .run()
        .checked();
    port.reject(attachment_get("reader", &files[2]), "denied");
    upgrade(&fixture);
    accepted(&mut port, attachment_get("reader", &files[2]));
    accepted(&mut port, attachment_get("reader", &files[0]));
    port.reject(attachment_get("reader", &files[1]), "denied");

    // A file whose deletion erased its other fields needs no state.
    let mut id = key();
    id.insert("attachment", format!("att-{}", "d".repeat(64)));
    let erased = doc! {"_id":id,"revoked":true};
    attachments.insert_one(&erased).run().checked();
    upgrade(&fixture);
    let kept = attachments.find_one(doc! {"revoked":true}).run().checked();
    assert_eq!(kept, Some(erased));

    // A collection that an incomplete restore left out is not made anew. That
    // would drop every timeout and look healthy.
    fixture.rename("member_timeouts", "elsewhere");
    stopped(&fixture, "The collection member_timeouts is missing");
    check(&fixture, false);
    fixture.rename("elsewhere", "member_timeouts");
    upgrade(&fixture);

    // An unknown state is an error, not an open file.
    attachments
        .update_many(doc! {}, doc! {"$set":{"state":"open"}})
        .run()
        .checked();
    port.reject(attachment_get("reader", &files[0]), "unavailable");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn upgrade_lets_nobody_into_voice_channels() {
    const VOICE: u64 = 1 << 20 | 1 << 21 | 1 << 9;
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes finished upgrades by hand");
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    join(&mut port, &member('a'), "owner");
    join(&mut port, &member('b'), "member");
    assert_eq!(port.send(old_roles(0))["revision"], 1);
    let channel = |id: &str, kind: &str, position: u16| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom","overwrites":[]})
    };
    let channels = json!([channel("general", "text", 0), channel("voice", "voice", 1)]);
    assert_eq!(
        port.send(replace_channels("owner", 1, channels))["ok"],
        true
    );
    drop(port);
    forget_upgrade(&db);
    let (before, _) = bits(&db, COMMUNITY);
    upgrade(&fixture);
    let (after, _) = bits(&db, COMMUNITY);
    // It ran, and gave the right to attach files. It gives no other.
    assert_ne!(before, after);
    assert!(after.iter().all(|role| role & VOICE == 0), "{after:?}");

    let mut port = Port::start(&fixture);
    let admit = |port: &mut Port, seed: &str| {
        let sign_in = port.send(json!({"op":"auth","session":hash(seed)}))["sign_in"].clone();
        json!({"op":"voice_admit","session":sign_in,"channel":"voice","seat":"listen"})
    };
    let request = admit(&mut port, "member");
    port.reject(request, "denied");
    // The owner may do everything, and can tick it for the others.
    let request = admit(&mut port, "owner");
    assert_eq!(port.send(request)["seat"], "listen");
}
