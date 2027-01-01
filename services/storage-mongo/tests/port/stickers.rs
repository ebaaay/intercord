//! Adding and listing stickers, with the real worker.
use super::{
    community_settings::everyone,
    custom_emoji::{count, gif, member, start, still, verified, CREATE, MANAGE, VIEW},
    invites::during,
    *,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};

pub fn cat() -> Value {
    json!({"name":"Retro cat","tags":"cat, retro","description":"It waves"})
}

fn named(name: &str) -> Value {
    json!({"name":name,"tags":"cat","description":null})
}

pub fn add(seed: &str, words: Value, picture: &[u8], request: &str) -> Value {
    json!({"op":"sticker_add","session":hash(seed),"request_id":request,"words":words,
        "data":STANDARD.encode(picture)})
}

pub fn get(seed: &str, sticker: &str) -> Value {
    json!({"op":"sticker_get","session":hash(seed),"sticker":sticker})
}

pub fn list(seed: &str, community: &str) -> Value {
    let guild = discord_history::scoped_id(community, "community", community);
    json!({"op":"stickers","session":hash(seed),"guild":guild})
}

fn done(sticker: &str, changed: bool, retry: bool) -> Value {
    json!({"ok":true,"sticker":sticker,"changed":changed,"retry":retry})
}

/// Sends an addition that must work, and returns the new ID.
#[track_caller]
pub fn added(port: &mut Port, request: Value) -> String {
    let reply = port.send(request);
    let id = reply["sticker"].as_str().unwrap_or_default().to_owned();
    assert_eq!(reply, done(&id, true, false));
    id
}

fn names(port: &mut Port, seed: &str) -> Vec<String> {
    let reply = port.send(list(seed, COMMUNITY));
    let stickers = reply["stickers"].as_array().unwrap().iter();
    stickers
        .map(|one| one["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn stickers_follow_the_right_to_add_them() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob", "cat"], VIEW);
    let none = json!({"ok":true,"stickers":[],"canAdd":false,"me":null});
    assert_eq!(port.send(list("bob", COMMUNITY)), none);
    port.reject(add("bob", cat(), &still("b"), "b-1"), "denied");
    port.reject(add("nobody", cat(), &still("b"), "b-1"), "unauthorized");
    port.reject(list("nobody", COMMUNITY), "unauthorized");
    assert_eq!(port.send(everyone("ann", 1, CREATE))["ok"], true);
    let first = add("bob", cat(), &still("b"), "b-1");
    let bobs = added(&mut port, first.clone());
    assert_eq!(port.send(first), done(&bobs, true, true));
    for (seed, words, picture) in [
        ("bob", named("Other"), "b"),
        ("bob", cat(), "c"),
        ("cat", cat(), "b"),
    ] {
        port.reject(add(seed, words, &still(picture), "b-1"), "conflict");
    }
    // Who may add or change some also sees by whom each is.
    let mut shown = cat();
    shown["id"] = json!(bobs);
    let reply = port.send(list("cat", COMMUNITY));
    assert_eq!(reply["canAdd"], true);
    assert_eq!(reply["stickers"][0]["user"]["intercord_id"], member("bob"));
    assert_eq!(port.send(everyone("ann", 2, MANAGE))["ok"], true);
    port.reject(add("cat", cat(), &still("c"), "c-1"), "denied");
    assert_eq!(port.send(everyone("ann", 3, VIEW))["ok"], true);
    let plain = json!({"ok":true,"stickers":[shown],"canAdd":false,"me":null});
    assert_eq!(port.send(list("cat", COMMUNITY)), plain);
    let picture = json!({"ok":true,"type":"image/png","data":STANDARD.encode(still("b"))});
    assert_eq!(port.send(get("cat", &bobs)), picture);
    port.reject(get("cat", "1"), "not_found");
    port.reject(list("cat", "another"), "not_found");
    let receipts = doc! {"event":"sticker_changed"};
    assert_eq!(count(&fixture.database(), "audit", receipts), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_fifth_place_goes_to_one_of_two_members() {
    let fixture = Fixture::create();
    let admin = server_admin(&fixture);
    let mut left = start(&fixture, &["ann", "bob"], CREATE);
    let mut right = Port::start(&fixture);
    let again = proof(&member("bob"), "bob-2", None);
    assert_eq!(right.send(again)["active"], true);
    for n in ["a-0", "a-1", "a-2", "a-3"] {
        added(&mut left, add("ann", cat(), &still(n), n));
    }
    let (one, two, met) = while_committing(
        &admin,
        (&mut left, add("ann", named("Last"), &still("2"), "a-4")),
        (&mut right, add("bob-2", named("Last"), &still("3"), "b-1")),
    );
    assert!(met, "the two did not overlap");
    assert_eq!(one["changed"], true, "{one}");
    assert_eq!(two["error"], "conflict");
    assert_eq!(names(&mut right, "bob-2").len(), 5);
}

/// The right goes away on another worker after this one has seen it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_to_stickers_that_is_lost_meanwhile_does_not_count() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob", "cat", "dan"], CREATE);
    let mut other = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(other.send(again)["active"], true);
    added(&mut port, add("dan", cat(), &still("d"), "d-1"));
    let timeout = apply_timeout("ann-2", &member("cat"), 1, 60, "t");
    for (request, change, error) in [
        (
            add("bob", named("Late"), &still("b"), "b-1"),
            kick("ann-2", &member("bob"), 1, "k"),
            "unauthorized",
        ),
        (
            add("cat", named("Late"), &still("c"), "c-1"),
            timeout,
            "denied",
        ),
        (
            add("dan", named("Late"), &still("e"), "d-2"),
            everyone("ann-2", 1, VIEW),
            "denied",
        ),
    ] {
        let meanwhile = || assert_eq!(other.send(change)["ok"], true);
        let sent = (&mut port, request);
        let reply = during(
            &fixture,
            "find",
            "community_stickers",
            sent.0,
            sent.1,
            meanwhile,
        );
        assert_eq!(reply["error"], error, "{reply}");
        assert_eq!(names(&mut other, "ann-2"), ["Retro cat"]);
    }
}

/// Also what the thumbnail service cannot have made.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn words_and_pictures_out_of_bounds_are_refused() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann"], VIEW);
    let words = |field: &str, value: Value| {
        let mut words = cat();
        words[field] = value;
        words
    };
    for (field, bad) in [
        ("name", json!("a")),
        ("name", json!("a".repeat(31))),
        ("name", json!(" cat")),
        ("name", json!("a\nb")),
        ("name", json!("ab\u{202e}")),
        ("name", json!(null)),
        ("tags", json!("")),
        ("tags", json!("a".repeat(201))),
        ("description", json!("")),
        ("description", json!("a")),
        ("description", json!("a".repeat(101))),
        ("more", json!("a")),
    ] {
        let request = add("ann", words(field, bad.clone()), &still("1"), "a-1");
        assert_eq!(port.send(request)["error"], "invalid", "{field} {bad}");
    }
    let sized = |width: u32, height: u32, length: usize| {
        let mut picture = still("content");
        picture[16..20].copy_from_slice(&width.to_be_bytes());
        picture[20..24].copy_from_slice(&height.to_be_bytes());
        picture.resize(length, 0);
        picture
    };
    let mut moving = still("content");
    moving.splice(33..33, *b"\0\0\0\x08acTL\0\0\0\x02\0\0\0\0\0\0\0\0");
    for bad in [
        sized(321, 1, 99),
        sized(1, 321, 99),
        sized(0, 1, 99),
        sized(1, 1, 512 * 1024 + 1),
        moving,
        gif(1),
        b"<svg/>".to_vec(),
    ] {
        port.reject(add("ann", cat(), &bad, "a-1"), "invalid");
    }
    let mut largest = cat();
    for (field, most) in [("name", 30), ("tags", 200), ("description", 100)] {
        largest[field] = json!("🟩".repeat(most));
    }
    let picture = sized(320, 320, 512 * 1024);
    let id = added(&mut port, add("ann", largest, &picture, "a-1"));
    let reply = port.send(get("ann", &id));
    assert_eq!(reply["data"], STANDARD.encode(picture));
    let smallest = json!({"name":"ab","tags":"a","description":"ab"});
    added(&mut port, add("ann", smallest, &still("2"), "a-2"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn damaged_stickers_are_found() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    let db = fixture.database();
    let mut port = start(&fixture, &["ann", "bob"], VIEW);
    let id = added(&mut port, add("ann", cat(), &still("1"), "1"));
    let other = added(&mut port, add("ann", cat(), &still("2"), "2"));
    verified(&fixture, 0, "No problems found.");
    let rows = db.collection::<Document>("community_stickers");
    let place = doc! {"_id.sticker":id.parse::<i64>().unwrap()};
    let row = rows.find_one(place.clone()).run().checked().unwrap();
    let data = Binary {
        subtype: BinarySubtype::Generic,
        bytes: still("x"),
    };
    let differ = "stickers that differ from their audit rows: 1";
    for (field, value, problem) in [
        (
            "data",
            mongodb::bson::Bson::from(data),
            "stickers whose picture changed: 1",
        ),
        ("name", "Dog".into(), differ),
        ("tags", "dog".into(), differ),
        ("description", mongodb::bson::Bson::Null, differ),
        (
            "creator",
            member("bob").into(),
            "stickers that someone else added: 1",
        ),
        ("name", "a".into(), "rows that the worker cannot read: 1"),
    ] {
        let mut changed = row.clone();
        changed.insert(field, value);
        rows.replace_one(place.clone(), &changed).run().checked();
        verified(
            &fixture,
            1,
            &format!("PROBLEM community_stickers: {problem}"),
        );
        // Only its own picture is closed.
        if field == "data" {
            port.reject(get("ann", &id), "unavailable");
            assert_eq!(port.send(get("ann", &other))["ok"], true);
        }
    }
    rows.delete_one(place).run().checked();
    verified(
        &fixture,
        1,
        &format!("PROBLEM community_stickers: {differ}"),
    );
    // Without the audit rows there is one problem for each that is left.
    for n in 1..=5 {
        let mut copy = row.clone();
        let key = copy.get_document_mut("_id").unwrap();
        key.insert("sticker", n as i64);
        rows.insert_one(copy).run().checked();
    }
    verified(
        &fixture,
        1,
        "PROBLEM community_stickers: more than 5 stickers: 1",
    );
}
