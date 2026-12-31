//! Changing the name, description and join policy, with the real worker.
use super::*;
use std::{
    sync::Barrier,
    thread,
    time::{Duration, Instant},
};

const DESCRIPTION: &str = "A community for classic games, hardware and high scores.";

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn read(seed: &str) -> Value {
    json!({"op":"editable_settings","session":hash(seed)})
}

fn save(seed: &str, revision: i64, name: &str, direct: bool, request: &str) -> Value {
    json!({"op":"update_settings","session":hash(seed),"revision":revision,
        "from":{"name":"Retro Games","description":DESCRIPTION,"direct":true},
        "name":name,"description":DESCRIPTION,"direct":direct,"request_id":request})
}

/// The save starts from these values and not from the fixture's.
fn onto(mut save: Value, name: &str, direct: bool) -> Value {
    save["from"] = json!({"name":name,"description":DESCRIPTION,"direct":direct});
    save
}

fn state(revision: i64, name: &str, direct: bool) -> Value {
    json!({"ok":true,"revision":revision,"name":name,"description":DESCRIPTION,"direct":direct})
}

fn saved(revision: i64, retry: bool) -> Value {
    json!({"ok":true,"revision":revision,"retry":retry})
}

fn failed(error: &str) -> Value {
    json!({"ok":false,"error":error})
}

fn may_change(port: &mut Port, seed: &str) -> Value {
    port.send(json!({"op":"directory","session":hash(seed)}))["head"]["can"]["manageCommunity"]
        .clone()
}

fn receipts(db: &Database) -> Vec<Document> {
    db.collection::<Document>("audit")
        .find(doc! {"event":"settings_changed"})
        .sort(doc! {"revision":1})
        .run()
        .checked()
        .map(|row| row.checked())
        .collect()
}

/// A worker for a community that no longer has the fixture's name.
fn renamed_worker(host: &Fixture) -> Port {
    let mut cmd = command(host);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Port(cmd.spawn().unwrap())
}

pub fn everyone(seed: &str, revision: i64, permissions: u64) -> Value {
    json!({"op":"replace_roles","session":hash(seed),"revision":revision,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
            "permissions":permissions.to_string()}],
        "assignments":[],"channels":[{"id":"general","overwrites":[]}]})
}

/// Sends one request to each worker at the same moment.
fn together(ports: [&mut Port; 2], requests: [Value; 2]) -> [Value; 2] {
    let start = Barrier::new(2);
    thread::scope(|scope| {
        let mut pairs = ports.into_iter().zip(requests).map(|(port, request)| {
            let start = &start;
            scope.spawn(move || {
                start.wait();
                port.send(request)
            })
        });
        let (first, second) = (pairs.next().unwrap(), pairs.next().unwrap());
        [first.join().unwrap(), second.join().unwrap()]
    })
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_owner_saves_and_others_are_refused() {
    let mut fixture = Fixture::create();
    let db = fixture.database();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    let (ann, bob) = (member("ann"), member("bob"));
    assert_eq!(one.send(proof(&ann, "ann", Some(0)))["revision"], 1);
    assert_eq!(two.send(proof(&bob, "bob", Some(0)))["revision"], 1);
    assert_eq!(one.send(read("ann")), state(0, "Retro Games", true));
    assert_eq!(may_change(&mut one, "ann"), true);

    // A member who may change nothing, a session nobody knows and a session of
    // another worker.
    two.reject(read("bob"), "denied");
    two.reject(save("bob", 0, "Bob's", true, "bob-1"), "denied");
    assert_eq!(may_change(&mut two, "bob"), false);
    two.reject(save("ann", 0, "Stolen", true, "x"), "unauthorized");
    one.reject(save("ann", 0, "Re\u{202e}tro", true, "bad"), "invalid");
    assert!(receipts(&db).is_empty());
    assert_eq!(one.send(read("ann")), state(0, "Retro Games", true));

    // The other worker shows the new name at once, and Bob stays signed in.
    let rename = save("ann", 0, "Arcade 🎮", true, "ann-1");
    assert_eq!(one.send(rename.clone()), saved(1, false));
    assert_eq!(two.send(json!({"op":"settings"}))["name"], "Arcade 🎮");
    assert_eq!(two.send(history("bob"))["ok"], true);
    assert_eq!(
        two.send(json!({"op":"auth","session":hash("bob")}))["active"],
        true
    );

    // The same request again changes nothing. The same ID for something else,
    // and an old revision, are conflicts.
    assert_eq!(one.send(rename.clone()), saved(1, true));
    one.reject(save("ann", 0, "Other", true, "ann-1"), "conflict");
    one.reject(save("ann", 1, "Arcade 🎮", true, "ann-1"), "conflict");
    one.reject(save("ann", 0, "Old", true, "ann-2"), "conflict");
    one.reject(save("ann", 2, "Early", true, "ann-3"), "conflict");
    // Saving what is already there writes nothing.
    assert_eq!(
        one.send(onto(
            save("ann", 1, "Arcade 🎮", true, "ann-4"),
            "Arcade 🎮",
            true
        )),
        saved(1, false)
    );

    let rows = receipts(&db);
    assert_eq!(rows.len(), 1);
    let mut id = key();
    id.insert("event", "settings_changed");
    id.insert("request", "ann-1");
    let mut row = rows[0].clone();
    assert!(matches!(
        row.remove("createdAt"),
        Some(mongodb::bson::Bson::DateTime(_))
    ));
    assert_eq!(
        row,
        doc! {"_id": id, "event": "settings_changed", "actor": &ann, "actorGeneration": 1_i64,
        "revision": 1_i64,
        "before": {"name": "Retro Games", "description": DESCRIPTION, "direct": true},
        "after": {"name": "Arcade 🎮", "description": DESCRIPTION, "direct": true}}
    );

    // Clearing the description takes it out of the public data.
    let mut clear = onto(
        save("ann", 1, "Arcade 🎮", true, "ann-5"),
        "Arcade 🎮",
        true,
    );
    clear["description"] = json!(null);
    assert_eq!(one.send(clear), saved(2, false));
    assert_eq!(
        two.send(json!({"op":"settings"}))["branding"],
        json!({"version":1})
    );

    // After a transfer the former owner is an ordinary member.
    let consent = json!({"op":"consent_ownership","session":hash("bob"),"revision":0});
    assert_eq!(two.send(consent)["ok"], true);
    let transfer = json!({"op":"transfer_ownership","session":hash("ann"),"target":bob,
        "target_generation":1,"revision":0});
    assert_eq!(one.send(transfer)["ok"], true);
    one.reject(read("ann"), "denied");
    one.reject(save("ann", 2, "Mine", true, "ann-6"), "denied");
    one.reject(rename, "denied");
    assert_eq!(may_change(&mut one, "ann"), false);
    assert_eq!(may_change(&mut two, "bob"), true);
    let mut close = onto(
        save("bob", 2, "Bob's Arcade", false, "bob-2"),
        "Arcade 🎮",
        true,
    );
    close["from"]["description"] = json!(null);
    assert_eq!(two.send(close), saved(3, false));

    // Everything survives a crash of the database and new workers.
    drop(one);
    drop(two);
    drop(db);
    fixture.stop();
    fixture.start();
    fixture.database();
    let mut port = renamed_worker(&fixture);
    assert_eq!(port.send(json!({"op":"ping"}))["direct"], false);
    assert_eq!(port.send(json!({"op":"settings"}))["name"], "Bob's Arcade");
    assert_eq!(port.send(proof(&bob, "bob-again", None))["active"], true);
    assert_eq!(
        port.send(read("bob-again")),
        state(3, "Bob's Arcade", false)
    );
    let again = save("bob-again", 2, "Bob's Arcade", false, "bob-2");
    assert_eq!(port.send(again), saved(3, true));
}

/// `MANAGE_GUILD` or `ADMINISTRATOR`, and nothing else.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_role_can_allow_changes_until_it_is_taken_away() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let mut other = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&member("ann"), "ann", Some(0)))["revision"],
        1
    );
    assert_eq!(
        port.send(proof(&member("bob"), "bob", Some(0)))["revision"],
        1
    );
    assert_eq!(
        other.send(proof(&member("ann"), "ann-2", None))["active"],
        true
    );
    let (view, manage, administrator) = (68_608, 1 << 5, 1 << 3);
    let mut revision = 0;
    let mut before = "Retro Games".to_owned();
    for (turn, (bits, allowed)) in [
        (!(manage | administrator), false),
        (view | manage, true),
        (view, false),
        (view | administrator, true),
        (view, false),
    ]
    .into_iter()
    .enumerate()
    {
        // The other worker takes the right away, so this one must look it up.
        let turn = turn as i64;
        assert_eq!(other.send(everyone("ann-2", turn, bits))["ok"], true);
        assert_eq!(may_change(&mut port, "bob"), allowed);
        let name = format!("Name {turn}");
        let request = format!("bob-{turn}");
        let reply = port.send(onto(
            save("bob", revision, &name, true, &request),
            &before,
            true,
        ));
        if allowed {
            revision += 1;
            assert_eq!(reply, saved(revision, false));
            assert_eq!(port.send(read("bob")), state(revision, &name, true));
            before = name;
        } else {
            assert_eq!(reply, failed("denied"));
            port.reject(read("bob"), "denied");
        }
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_workers_cannot_both_save_the_same_revision() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    let ann = member("ann");
    assert_eq!(one.send(proof(&ann, "ann-1", Some(0)))["revision"], 1);
    assert_eq!(two.send(proof(&ann, "ann-2", None))["active"], true);
    // Eight saves by one member stay under the limit of ten in ten seconds.
    let mut before = "Retro Games".to_owned();
    for revision in 0..4 {
        // Two people, two names: one wins and the other hears of it.
        let requests = ["one", "two"].map(|side| {
            let seed = if side == "one" { "ann-1" } else { "ann-2" };
            let request = format!("{side}-{revision}");
            let name = format!("{side} {revision}");
            onto(
                save(seed, revision * 2, &name, true, &request),
                &before,
                true,
            )
        });
        let replies = together([&mut one, &mut two], requests);
        let winner = replies
            .iter()
            .position(|reply| reply["ok"] == true)
            .unwrap();
        assert_eq!(replies[winner], saved(revision * 2 + 1, false));
        assert_eq!(replies[1 - winner], failed("conflict"));
        let name = format!("{} {revision}", ["one", "two"][winner]);
        assert_eq!(
            one.send(read("ann-1")),
            state(revision * 2 + 1, &name, true)
        );

        // One request that reaches both workers is saved once.
        let request = format!("both-{revision}");
        let same = |seed| {
            onto(
                save(seed, revision * 2 + 1, &request, true, &request),
                &name,
                true,
            )
        };
        let replies = together([&mut one, &mut two], [same("ann-1"), same("ann-2")]);
        let mut retries = replies.map(|reply| {
            assert_eq!(reply["revision"], revision * 2 + 2, "{reply}");
            reply["retry"].as_bool().unwrap()
        });
        retries.sort_unstable();
        assert_eq!(retries, [false, true]);
        assert_eq!(receipts(&db).len() as i64, revision * 2 + 2);
        before = request;
    }
}

/// An operator can write anything into the database. A value that clients refuse
/// must neither sign everyone out nor keep the owner from repairing it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_owner_can_repair_values_that_clients_refuse() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let rows = db.collection::<Document>("community_settings");
    check(&fixture, true);
    let set = |change: Document| {
        rows.update_one(doc! {"_id":key()}, doc! {"$set":change})
            .run()
            .checked();
    };
    set(doc! {"icon":"https://Intercord.test/icon.png"});
    settings_complaint(&fixture);
    set(doc! {"icon":null});
    check(&fixture, true);
    set(doc! {"name":"Re\u{202e}tro","description":"two\nlines",
    "icon":"http://intercord.test/icon.png","revision":0_i32});
    settings_complaint(&fixture);

    let mut port = renamed_worker(&fixture);
    assert_eq!(
        port.send(json!({"op":"settings"})),
        json!({"ok":true,"name":"Re tro","branding":{"version":1},"icon":null})
    );
    let ann = member("ann");
    assert_eq!(port.send(proof(&ann, "ann", Some(0)))["revision"], 1);
    let shown = json!({"ok":true,"revision":0,"name":"Re tro","description":null,"direct":true});
    assert_eq!(port.send(read("ann")), shown);

    // Saving exactly what is shown still replaces what is stored.
    let mut repair = onto(save("ann", 0, "Re tro", true, "repair"), "Re tro", true);
    repair["description"] = json!(null);
    repair["from"]["description"] = json!(null);
    assert_eq!(port.send(repair), saved(1, false));
    check(&fixture, true);
    assert_eq!(
        rows.find_one(doc! {"_id":key()}).run().checked().unwrap(),
        doc! {"_id":key(),"name":"Re tro","description":null,"icon":null,"revision":1_i64}
    );

    // A good icon is not touched by a save.
    let icon = "https://intercord.test/icon.png";
    set(doc! {"icon":icon});
    let mut next = onto(save("ann", 1, "Arcade", true, "next"), "Re tro", true);
    next["from"]["description"] = json!(null);
    assert_eq!(port.send(next), saved(2, false));
    let row = rows.find_one(doc! {"_id":key()}).run().checked().unwrap();
    assert_eq!(row.get_str("icon"), Ok(icon));
}

/// An operator who closes the community in the database may not know about the
/// revision. A page that was open before must not open it again.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_old_page_does_not_undo_what_an_operator_changed() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&member("ann"), "ann", Some(0)))["revision"],
        1
    );
    let set = |collection: &str, change: Document| {
        let result = db
            .collection::<Document>(collection)
            .update_one(doc! {"_id":key()}, doc! {"$set":change})
            .run()
            .checked();
        assert_eq!(result.modified_count, 1);
    };
    set("policies", doc! {"direct":false});
    port.reject(save("ann", 0, "Arcade", true, "old"), "conflict");
    assert_eq!(port.send(read("ann")), state(0, "Retro Games", false));
    set("community_settings", doc! {"name":"Closed"});
    let rename = |name: &str| onto(save("ann", 0, "Arcade", false, "new"), name, false);
    port.reject(rename("Retro Games"), "conflict");
    assert!(receipts(&db).is_empty());
    // From what is there now, it works.
    assert_eq!(port.send(rename("Closed")), saved(1, false));
    assert_eq!(port.send(read("ann")), state(1, "Arcade", false));
}

/// The first answer to a request belongs to one membership.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repeated_save_is_answered_only_for_the_same_membership() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    for name in ["ann", "bob", "cat"] {
        assert_eq!(
            port.send(proof(&member(name), name, Some(0)))["revision"],
            1
        );
    }
    assert_eq!(port.send(everyone("ann", 0, 68_608 | 1 << 5))["ok"], true);
    let rename = |seed: &str| save(seed, 0, "Arcade", true, "same");
    assert_eq!(port.send(rename("bob")), saved(1, false));
    assert_eq!(port.send(rename("bob")), saved(1, true));
    port.reject(rename("cat"), "conflict");
    // Bob leaves and joins again.
    let leave = json!({"op":"leave","session":hash("bob")});
    assert_eq!(port.send(leave)["ok"], true);
    let again = port.send(proof(&member("bob"), "bob-2", None));
    assert_eq!(again["active"], false);
    let joined = port.send(proof(
        &member("bob"),
        "bob-3",
        Some(again["revision"].as_i64().unwrap()),
    ));
    assert_eq!(joined["ok"], true, "{joined}");
    assert_eq!(port.send(read("bob-3")), state(1, "Arcade", true));
    port.reject(rename("bob-3"), "conflict");
    assert_eq!(receipts(&db).len(), 1);
}

/// Every save makes each connected client read again.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn one_member_can_save_ten_times_in_ten_seconds() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let mut other = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&member("ann"), "ann", Some(0)))["revision"],
        1
    );
    assert_eq!(
        other.send(proof(&member("ann"), "ann-2", None))["active"],
        true
    );
    assert_eq!(
        other.send(proof(&member("bob"), "bob", Some(0)))["revision"],
        1
    );
    let step = |seed: &str, n: i64| {
        let save = save(seed, n, &format!("Name {n}"), true, &format!("save-{n}"));
        let before = format!("Name {}", n - 1);
        onto(save, if n == 0 { "Retro Games" } else { &before }, true)
    };
    for n in 0..10 {
        assert_eq!(port.send(step("ann", n)), saved(n + 1, false));
    }
    // The other worker counts them too.
    let refused = other.send(step("ann-2", 10));
    assert_eq!(refused["error"], "rate_limited", "{refused}");
    let wait = refused["retryAfterMs"].as_u64().unwrap();
    assert!((1..=10_000).contains(&wait));
    // A repeated request and a save without a change write nothing.
    assert_eq!(port.send(step("ann", 9)), saved(10, true));
    assert_eq!(
        port.send(onto(
            save("ann", 10, "Name 9", true, "same"),
            "Name 9",
            true
        )),
        saved(10, false)
    );
    // Each member has a limit of their own.
    assert_eq!(
        other.send(everyone("ann-2", 0, 68_608 | 1 << 5))["ok"],
        true
    );
    assert_eq!(other.send(step("bob", 10)), saved(11, false));
    thread::sleep(Duration::from_millis(wait + 50));
    assert_eq!(other.send(step("ann-2", 11)), saved(12, false));
}

/// Holds one matching command back, so that something else can commit after its
/// transaction took a snapshot.
fn delay(fixture: &Fixture, command: &str, collection: &str) {
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands": [command], "namespace": format!("intercord.{collection}"),
        "blockConnection": true, "blockTimeMS": 1_500},
    );
}

/// Closing the community also stops a join that has already begun.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_new_join_policy_applies_to_a_join_that_has_started() {
    let fixture = Fixture::create();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    let (ann, bob, cat) = (member("ann"), member("bob"), member("cat"));
    assert_eq!(one.send(proof(&ann, "ann", Some(0)))["revision"], 1);
    // Bob has been told that joining is open.
    assert_eq!(two.send(proof(&bob, "bob-0", None))["active"], false);

    // Bob's transaction has read the open policy and waits before its write.
    delay(&fixture, "update", "policies");
    let joined = thread::scope(|scope| {
        let join = scope.spawn(|| two.send(proof(&bob, "bob-1", Some(0))));
        thread::sleep(Duration::from_millis(500));
        let started = Instant::now();
        assert_eq!(
            one.send(save("ann", 0, "Retro Games", false, "close")),
            saved(1, false)
        );
        assert!(!join.is_finished() && started.elapsed() < Duration::from_secs(1));
        join.join().unwrap()
    });
    assert_eq!(joined, failed("denied"));
    for port in [&mut one, &mut two] {
        assert_eq!(port.send(json!({"op":"ping"}))["direct"], false);
    }
    two.reject(history("bob-1"), "unauthorized");
    assert_eq!(two.send(proof(&bob, "bob-2", None))["active"], false);
    two.reject(proof(&cat, "cat-1", Some(0)), "denied");

    // Ann stays signed in, and an invite still lets Bob in.
    assert_eq!(one.send(history("ann"))["ok"], true);
    let mut id = key();
    id.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes: Sha256::digest(b"code").to_vec(),
        },
    );
    fixture
        .database()
        .collection::<Document>("invites")
        .insert_one(doc! {"_id":id,"revoked":false,"remaining":1_i32,
        "expires":DateTime::now().timestamp_millis() + 60_000})
        .run()
        .checked();
    let mut invited = proof(&bob, "bob-3", Some(0));
    invited["invite"] = json!(hash("code"));
    assert_eq!(two.send(invited)["revision"], 1);

    // Open again, the next stranger can walk in.
    assert_eq!(
        one.send(onto(
            save("ann", 1, "Retro Games", true, "open"),
            "Retro Games",
            false
        )),
        saved(2, false)
    );
    assert_eq!(two.send(proof(&cat, "cat-2", Some(0)))["revision"], 1);
}

/// A save that began while the member still had the right must not commit after
/// the right is gone.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_save_cannot_outlive_the_right_to_make_it() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    let (ann, bob) = (member("ann"), member("bob"));
    assert_eq!(one.send(proof(&ann, "ann", Some(0)))["revision"], 1);
    assert_eq!(two.send(proof(&bob, "bob", Some(0)))["revision"], 1);
    assert_eq!(one.send(everyone("ann", 0, 68_608 | 1 << 5))["ok"], true);

    // Bob's save has passed the permission check and waits before it reads the
    // settings. In between, another worker takes the right away.
    delay(&fixture, "find", "community_settings");
    let late = thread::scope(|scope| {
        let late = scope.spawn(|| two.send(save("bob", 0, "Bob's", true, "late")));
        thread::sleep(Duration::from_millis(500));
        assert_eq!(one.send(everyone("ann", 1, 68_608))["ok"], true);
        assert!(!late.is_finished());
        late.join().unwrap()
    });
    assert_eq!(late, failed("denied"));
    assert!(receipts(&db).is_empty());
    assert_eq!(one.send(read("ann")), state(0, "Retro Games", true));
}
