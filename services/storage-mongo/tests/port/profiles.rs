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

    // A row that no client could show stops the read instead of reaching one.
    old.insert("generation", revision + 1);
    old.insert("global_name", "a\u{202e}b");
    db.collection::<Document>("member_profiles")
        .replace_one(doc! {"_id": member_key(&left)}, old)
        .run()
        .checked();
    port.reject(page("owner", COMMUNITY, "general", 50), "unavailable");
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
