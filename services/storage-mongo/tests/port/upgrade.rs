//! `--upgrade`: the one-time grant of ATTACH_FILES and the state of old files.
use super::attachment_permission::{
    accepted, file_id, join, member, post_with, upload_to, ATTACH, SEND,
};
use super::*;

const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";

fn upgrade(host: &Fixture, expected: bool) {
    let output = command(host).arg("--upgrade").output().unwrap();
    assert_eq!(output.status.success(), expected);
    // One stream has a short answer. Neither may repeat the credentials.
    assert_eq!(output.stdout.is_empty(), !expected);
    assert_eq!(output.stderr.is_empty(), expected);
    for text in [output.stdout, output.stderr] {
        assert!(!String::from_utf8(text).unwrap().contains("mongodb://"));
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

/// The roles of a community from before ATTACH_FILES existed.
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
            {"type":"role","id":"silent","generation":null,"allow":"2048","deny":"0"},
            {"type":"role","id":"chosen","generation":null,"allow":"2048","deny":"32768"}]}]
    })
}

fn forget_upgrade(db: &Database) {
    db.collection::<Document>("upgrades").drop().run().checked();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn upgrade_grants_attach_files_once() {
    let fixture = Fixture::create();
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
    check(&fixture, false);
    db.create_collection("upgrades").run().checked();
    check(&fixture, false);
    let old = (vec![68608, 66560, SEND | ATTACH], vec![0, SEND, SEND]);
    assert_eq!(bits(&db, COMMUNITY), old);

    // Roles and overwrites that let people send now let them attach. The
    // explicit denial stays. The worker's own rights are enough.
    refuse_mistakes(&fixture);
    assert_eq!(bits(&db, COMMUNITY), old);
    fixture.grant(Some(super::two_communities::WORKER_RIGHTS));
    upgrade(&fixture, true);
    fixture.grant(None);
    check(&fixture, true);
    let new = (
        vec![68608 | ATTACH, 66560, SEND | ATTACH],
        vec![0, SEND | ATTACH, SEND],
    );
    assert_eq!(bits(&db, COMMUNITY), new);
    assert_eq!(config(&db, COMMUNITY).get_i64("revision"), Ok(2));
    assert_eq!(config(&db, OTHER), before);
    let done = db
        .collection::<Document>("upgrades")
        .find_one(doc! {})
        .run()
        .checked();

    // A second run changes nothing, not even after the owner took the
    // permission away.
    upgrade(&fixture, true);
    assert_eq!(config(&db, COMMUNITY).get_i64("revision"), Ok(2));
    let mut port = Port::start(&fixture);
    let mut again = proof(&owner, "owner-again", None);
    again["session"] = json!(hash("owner"));
    assert_eq!(port.send(again)["active"], true);
    assert_eq!(port.send(old_roles(2))["revision"], 3);
    upgrade(&fixture, true);
    assert_eq!(bits(&db, COMMUNITY), old);
    assert_eq!(config(&db, COMMUNITY).get_i64("revision"), Ok(3));
    let upgrades = db.collection::<Document>("upgrades");
    assert_eq!(upgrades.find_one(doc! {}).run().checked(), done);
    assert_counts(&db, &[("upgrades", 1)]);

    // A malformed row is not a finished step.
    upgrades
        .update_many(doc! {}, doc! {"$set":{"appliedAt":"now"}})
        .run()
        .checked();
    check(&fixture, false);

    // A step that cannot finish leaves no trace of itself.
    upgrades.delete_many(doc! {}).run().checked();
    let roles = db.collection::<Document>("role_config");
    roles
        .update_one(doc! {"_id":key()}, doc! {"$set":{"unknown":1}})
        .run()
        .checked();
    upgrade(&fixture, false);
    assert_counts(&db, &[("upgrades", 0)]);
    roles
        .update_one(doc! {"_id":key()}, doc! {"$unset":{"unknown":1}})
        .run()
        .checked();
    upgrade(&fixture, true);
    assert_eq!(bits(&db, COMMUNITY), new);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn upgrade_gives_old_files_a_state() {
    let fixture = Fixture::create();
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
                    .find_one(doc! {"_id.attachment":file})
                    .run()
                    .checked()
                    .unwrap();
                row.get_str("state").unwrap().to_owned()
            })
            .collect::<Vec<_>>()
    };
    for _ in 0..2 {
        upgrade(&fixture, true);
        assert_eq!(states(), ["attached", "pending", "attached"]);
    }
    accepted(&mut port, attachment_get("reader", &files[0]));
    port.reject(attachment_get("reader", &files[1]), "denied");

    // A file whose deletion erased its other fields needs no state.
    let mut id = key();
    id.insert("attachment", format!("att-{}", "d".repeat(64)));
    let erased = doc! {"_id":id,"revoked":true};
    attachments.insert_one(&erased).run().checked();
    upgrade(&fixture, true);
    let kept = attachments.find_one(doc! {"revoked":true}).run().checked();
    assert_eq!(kept, Some(erased));

    // A collection that an incomplete restore left out is not made anew. That
    // would drop every timeout and look healthy.
    fixture.rename("member_timeouts", "elsewhere");
    upgrade(&fixture, false);
    check(&fixture, false);
    fixture.rename("elsewhere", "member_timeouts");
    upgrade(&fixture, true);

    // An unknown state is an error, not an open file.
    attachments
        .update_many(doc! {}, doc! {"$set":{"state":"open"}})
        .run()
        .checked();
    port.reject(attachment_get("reader", &files[0]), "unavailable");
}
