//! The name, user name and picture ID that a sign-in told the community.
use super::discord_history::page;
use super::*;

const PICTURE: &str = "0123456789abcdef0123456789abcdef";

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn profile(name: &str) -> Value {
    json!({"username":"ann.smith","global_name":name,"avatar":PICTURE})
}

fn with(mut request: Value, profile: Value) -> Value {
    request["profile"] = profile;
    request
}

/// The author of this member's newest message, as the owner reads it.
fn author(port: &mut Port, id: &str) -> Value {
    let reply = port.send(page("owner", COMMUNITY, "general", 50));
    assert_eq!(reply["ok"], true, "{reply}");
    reply["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|message| message["author"]["intercord_id"] == id)
        .map(|message| message["author"].clone())
        .unwrap_or_else(|| panic!("no message by {id}: {reply}"))
}

fn person(id: &str, username: &str, global_name: Value, avatar: Value) -> Value {
    json!({"id":canonical(id), "username":username, "global_name":global_name,
        "avatar":avatar, "discriminator":"0", "intercord_id":id})
}

fn named(id: &str, name: &str) -> Value {
    person(id, "ann.smith", json!(name), json!(PICTURE))
}

/// Discord's user object always has a user name, so the member key stays.
fn unnamed(id: &str) -> Value {
    person(id, id, Value::Null, Value::Null)
}

fn stored(db: &Database, id: &str) -> Option<Document> {
    db.collection::<Document>("member_profiles")
        .find_one(doc! {"_id": member_key(id)})
        .run()
        .checked()
}

/// How often the shared fence was written without a post.
fn departures(db: &Database) -> i64 {
    let row = db
        .collection::<Document>("chat_counters")
        .find_one(doc! {"_id": key()})
        .run()
        .checked()
        .unwrap();
    row.get("departures").map_or(0, |n| n.as_i64().unwrap())
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn history_authors_are_named_as_their_sign_in_said() {
    let fixture = Fixture::create();
    let db = fixture.database();
    // A community from before has no such collection. The first row creates it.
    db.collection::<Document>("member_profiles")
        .drop()
        .run()
        .checked();
    let mut port = Port::start(&fixture);
    let [owner, ann, bo, visitor] = ["owner", "ann", "bo", "visitor"].map(member);
    assert_eq!(port.send(proof(&owner, "owner", Some(0)))["active"], true);
    let joined = port.send(with(proof(&ann, "ann", Some(0)), profile("Ann")));
    assert_eq!(joined["active"], true, "{joined}");
    let partial = with(proof(&bo, "bo", Some(0)), json!({"global_name":"Bo"}));
    assert_eq!(port.send(partial)["active"], true);
    for seed in ["owner", "ann", "bo"] {
        assert_eq!(port.send(post(seed, seed))["ok"], true);
    }
    assert_eq!(author(&mut port, &ann), named(&ann, "Ann"));
    assert_eq!(author(&mut port, &owner), unnamed(&owner));
    assert_eq!(
        author(&mut port, &bo),
        person(&bo, &bo, json!("Bo"), Value::Null)
    );

    // Somebody who is no member leaves nothing behind.
    let outside = port.send(with(proof(&visitor, "visitor", None), profile("Visitor")));
    assert_eq!(outside["active"], false);
    assert_eq!(stored(&db, &visitor), None);

    // The next sign-in brings the new name. The same again writes nothing.
    let renamed = port.send(with(proof(&ann, "ann-2", None), profile("Ann B")));
    assert_eq!(renamed["active"], true);
    assert_eq!(author(&mut port, &ann), named(&ann, "Ann B"));
    let before = departures(&db);
    let same = port.send(with(proof(&ann, "ann-3", None), profile("Ann B")));
    assert_eq!(
        (same["active"].clone(), departures(&db)),
        (json!(true), before)
    );

    // A sign-in that says nothing keeps it, and an empty profile removes it.
    assert_eq!(port.send(proof(&ann, "ann-4", None))["active"], true);
    assert_eq!(author(&mut port, &ann), named(&ann, "Ann B"));
    assert_eq!(
        port.send(with(proof(&ann, "ann-5", None), json!({})))["active"],
        true
    );
    assert_eq!(stored(&db, &ann), None);

    // Unfit text is refused before anything is spent or saved.
    for bad in [
        json!({"global_name":"Ann\u{202e}"}),
        json!({"global_name":"x".repeat(33)}),
        json!({"username":"Ann Smith"}),
        json!({"avatar":"https://example.test/a.png"}),
    ] {
        port.reject(with(proof(&ann, "bad", None), bad), "invalid");
    }
    assert_eq!(port.send(proof(&ann, "bad", None))["active"], true);

    // A refused sign-in saves nothing: the proof names another account.
    let mut wrong = proof_with_discord(&ann, "wrong", None, "7");
    wrong["profile"] = profile("Mallory");
    port.reject(wrong, "conflict");
    assert_eq!(stored(&db, &ann), None);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn leaving_removes_the_name_and_picture() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds a name that no client can show");
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    let [owner, left, kicked, banned] = ["owner", "left", "kicked", "banned"].map(member);
    assert_eq!(port.send(proof(&owner, "owner", Some(0)))["active"], true);
    for (id, seed) in [(&left, "left"), (&kicked, "kicked"), (&banned, "banned")] {
        let joined = port.send(with(proof(id, seed, Some(0)), profile(seed)));
        assert_eq!(joined["active"], true, "{joined}");
        assert_eq!(port.send(post(seed, seed))["ok"], true);
        assert_eq!(author(&mut port, id), named(id, seed));
    }

    let leave = json!({"op":"leave","session":hash("left")});
    assert_eq!(port.send(leave)["ok"], true);
    assert_eq!(
        port.send(kick("owner", &kicked, 1, &test_nonce()))["ok"],
        true
    );
    let ban = json!({"op":"ban","session":hash("owner"),"target":banned,"request_id":test_nonce()});
    assert_eq!(port.send(ban)["ok"], true);
    for id in [&left, &kicked, &banned] {
        assert_eq!(stored(&db, id), None);
        // Their messages stay, under the account and without name or picture.
        assert_eq!(author(&mut port, id), unnamed(id));
    }

    // A row that an older worker left behind belongs to the old membership.
    let mut old = doc! {"_id": member_key(&left), "generation": 1_i64, "global_name": "Before"};
    db.collection::<Document>("member_profiles")
        .insert_one(&old)
        .run()
        .checked();
    let revision = port.send(proof(&left, "back", None))["revision"]
        .as_i64()
        .unwrap();
    assert_eq!(
        port.send(proof(&left, "back-2", Some(revision)))["active"],
        true
    );
    assert_eq!(author(&mut port, &left), unnamed(&left));

    // A row that no client could show is left out, and the page still opens.
    old.insert("generation", revision + 1);
    old.insert("global_name", "a\u{202e}b");
    db.collection::<Document>("member_profiles")
        .replace_one(doc! {"_id": member_key(&left)}, old)
        .run()
        .checked();
    assert_eq!(author(&mut port, &left), unnamed(&left));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_departure_and_a_sign_in_at_the_same_time_keep_no_name() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let db = fixture.database();
    let admin = server_admin(&fixture);
    let mut left = Port::start(&fixture);
    let mut right = Port::start(&fixture);
    let [owner, first, second] = ["owner", "first", "second"].map(member);
    assert_eq!(left.send(proof(&owner, "owner", Some(0)))["active"], true);
    for (id, seed) in [(&first, "first"), (&second, "second")] {
        assert_eq!(left.send(proof(id, seed, Some(0)))["active"], true);
    }

    // The departure is being saved. There is no row to delete yet, so only the
    // fence can make the two transactions meet.
    let sign_in = with(proof(&first, "first-2", None), profile("First"));
    let (gone, reply, met) = while_committing(
        &admin,
        (&mut left, json!({"op":"leave","session":hash("first")})),
        (&mut right, sign_in),
    );
    assert_eq!(gone["ok"], true, "{gone}");
    assert_eq!(
        (reply["active"].clone(), met, stored(&db, &first)),
        (json!(false), true, None),
        "{reply}"
    );

    // The sign-in is being saved when they are kicked: the kick removes it.
    let sign_in = with(proof(&second, "second-2", None), profile("Second"));
    let (reply, kicked, met) = while_committing(
        &admin,
        (&mut right, sign_in),
        (&mut left, kick("owner", &second, 1, &test_nonce())),
    );
    assert_eq!(reply["active"], true, "{reply}");
    assert_eq!(kicked["ok"], true, "{kicked}");
    assert_eq!((met, stored(&db, &second)), (true, None));
}

/// A member as the directory shows them to the holder of this session.
fn row(port: &mut Port, seed: &str, id: &str, profiles: bool) -> Value {
    let mut request = json!({"op":"directory","session":hash(seed)});
    if profiles {
        request["profiles"] = json!(true);
    }
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    reply["buckets"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|bucket| bucket["members"].as_array().unwrap())
        .find(|member| member["id"] == id)
        .cloned()
        .unwrap_or_else(|| panic!("{id} is not listed: {reply}"))
}

fn shown(row: &Value) -> Value {
    json!({"username":row["username"],"global_name":row["global_name"],"avatar":row["avatar"]})
}

fn nothing() -> Value {
    json!({"username":null,"global_name":null,"avatar":null})
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_directory_names_members_for_a_gateway_that_asks() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds a name that no client can show");
    let db = fixture.database();
    // Two workers, so that one must notice what the other saved.
    let mut port = Port::start(&fixture);
    let mut other = Port::start(&fixture);
    let [owner, ann] = ["owner", "ann"].map(member);
    assert_eq!(port.send(proof(&owner, "owner", Some(0)))["active"], true);
    let joined = port.send(with(proof(&ann, "ann", Some(0)), profile("Ann")));
    assert_eq!(joined["active"], true, "{joined}");
    // A session lives in one worker, so the other needs its own.
    assert_eq!(other.send(proof(&owner, "owner-b", None))["active"], true);
    assert_eq!(shown(&row(&mut port, "owner", &ann, true)), profile("Ann"));
    assert_eq!(shown(&row(&mut port, "owner", &owner, true)), nothing());
    // A gateway from before gets the members of before, also just after.
    assert_eq!(shown(&row(&mut port, "owner", &ann, false)), nothing());
    assert_eq!(
        shown(&row(&mut other, "owner-b", &ann, true)),
        profile("Ann")
    );

    let renamed = port.send(with(proof(&ann, "ann-2", None), profile("Ann B")));
    assert_eq!(renamed["active"], true);
    assert_eq!(
        shown(&row(&mut other, "owner-b", &ann, true)),
        profile("Ann B")
    );

    // A row that an older worker left behind belongs to the old membership.
    let leave = json!({"op":"leave","session":hash("ann-2")});
    assert_eq!(port.send(leave)["ok"], true);
    let mut old = doc! {"_id": member_key(&ann), "generation": 1_i64, "global_name": "Before"};
    db.collection::<Document>("member_profiles")
        .insert_one(&old)
        .run()
        .checked();
    let revision = port.send(proof(&ann, "back", None))["revision"]
        .as_i64()
        .unwrap();
    assert_eq!(
        port.send(proof(&ann, "back-2", Some(revision)))["active"],
        true
    );
    assert_eq!(shown(&row(&mut port, "owner", &ann, true)), nothing());

    // A row that no client could show is left out. The others keep their names.
    let bob = member("bob");
    let joined = port.send(with(proof(&bob, "bob", Some(0)), profile("Bob")));
    assert_eq!(joined["active"], true, "{joined}");
    old.insert("generation", revision + 1);
    old.insert("global_name", "a\u{202e}b");
    db.collection::<Document>("member_profiles")
        .replace_one(doc! {"_id": member_key(&ann)}, old)
        .run()
        .checked();
    let mut fresh = Port::start(&fixture);
    assert_eq!(fresh.send(proof(&owner, "owner-c", None))["active"], true);
    assert_eq!(shown(&row(&mut fresh, "owner-c", &ann, true)), nothing());
    assert_eq!(
        shown(&row(&mut fresh, "owner-c", &bob, true)),
        profile("Bob")
    );
}

/// A community with test commands, in which each of `names` joined with a
/// profile after the owner. Returns their worker.
fn community(names: &[&str]) -> (Fixture, Port) {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&member("owner"), "owner", Some(0)))["active"],
        true
    );
    for name in names {
        let join = with(proof(&member(name), name, Some(0)), profile(name));
        assert_eq!(port.send(join)["active"], true, "{name}");
    }
    (fixture, port)
}

/// End these memberships, and join again where asked, with no profile.
fn leave(port: &mut Port, name: &str, back: bool) {
    let id = member(name);
    assert_eq!(
        port.send(json!({"op":"leave","session":hash(name)}))["ok"],
        true
    );
    if back {
        let reply = port.send(proof(&id, &format!("{name}-2"), None));
        let revision = reply["revision"].as_i64().unwrap();
        let joined = port.send(proof(&id, &format!("{name}-3"), Some(revision)));
        assert_eq!(joined["active"], true, "{joined}");
    }
}

/// The row of a membership that a departure ended without deleting it.
fn left_behind(db: &Database, community: &str, name: &str) {
    let id = doc! {"origin":ORIGIN,"community":community,"member":member(name)};
    db.collection::<Document>("member_profiles")
        .insert_one(doc! {"_id":id, "generation":1_i64, "global_name":"Old"})
        .run()
        .checked();
}

fn until_gone(db: &Database, name: &str) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while stored(db, &member(name)).is_some() {
        assert!(
            std::time::Instant::now() < deadline,
            "{name} is still stored"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_start_removes_rows_that_a_departure_left_behind() {
    let (fixture, mut port) = community(&["gone", "back", "current"]);
    let db = fixture.database();
    leave(&mut port, "gone", false);
    leave(&mut port, "back", true);
    drop(port);
    for name in ["gone", "back"] {
        left_behind(&db, COMMUNITY, name);
    }
    let elsewhere = "0194ad36-298f-7b7a-aee5-000000000001";
    left_behind(&db, elsewhere, "gone");
    let before = departures(&db);

    // The deletion is held back, and the start does not wait for it.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands": ["delete"], "blockConnection": true, "blockTimeMS": 8_000},
    );
    let started = std::time::Instant::now();
    let _port = Port::start(&fixture);
    assert!(started.elapsed().as_secs() < 6, "{:?}", started.elapsed());
    until_gone(&db, "gone");
    until_gone(&db, "back");
    assert!(stored(&db, &member("current")).is_some());
    let rows = db.collection::<Document>("member_profiles");
    let other = rows.count_documents(doc! {"_id.community": elsewhere});
    assert_eq!(other.run().checked(), 1);
    // The same fence as a sign-in that changes a row.
    assert!(departures(&db) > before);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_sign_in_during_the_cleanup_keeps_its_row() {
    let (fixture, mut port) = community(&["ann", "bo"]);
    let db = fixture.database();
    leave(&mut port, "ann", true);
    leave(&mut port, "bo", false);
    left_behind(&db, COMMUNITY, "ann");
    left_behind(&db, COMMUNITY, "bo");
    // Ann's sign-in is being saved while another worker starts and cleans up.
    let sign_in = with(proof(&member("ann"), "ann-4", None), profile("New"));
    let reply = fixture.during(
        "commitTransaction",
        || port.send(sign_in),
        || {
            let _second = Port::start(&fixture);
            until_gone(&db, "bo");
        },
    );
    assert_eq!(reply["active"], true, "{reply}");
    let row = stored(&db, &member("ann")).expect("the new row");
    assert_eq!(row.get_str("global_name"), Ok("New"));
}
