//! Adding, changing and removing stickers, with the real worker.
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

pub fn update(seed: &str, sticker: &str, from: Value, words: Value, request: &str) -> Value {
    json!({"op":"sticker_update","session":hash(seed),"request_id":request,"sticker":sticker,
        "from":from,"words":words})
}

pub fn remove(seed: &str, sticker: &str, request: &str) -> Value {
    json!({"op":"sticker_remove","session":hash(seed),"request_id":request,"sticker":sticker})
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
fn stickers_follow_the_rights_and_survive_a_crash() {
    let mut fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob", "cat"], VIEW);
    let none = json!({"ok":true,"stickers":[],"canAdd":false,"me":null});
    assert_eq!(port.send(list("bob", COMMUNITY)), none);
    port.reject(add("bob", cat(), &still("b"), "b-1"), "denied");
    port.reject(add("nobody", cat(), &still("b"), "b-1"), "unauthorized");
    port.reject(list("nobody", COMMUNITY), "unauthorized");

    // The right to add is also one to change one's own, and no others.
    assert_eq!(port.send(everyone("ann", 1, CREATE))["ok"], true);
    let first = add("bob", cat(), &still("b"), "b-1");
    let bobs = added(&mut port, first.clone());
    assert_eq!(port.send(first.clone()), done(&bobs, true, true));
    for (seed, words, picture) in [
        ("bob", named("Other"), "b"),
        ("bob", cat(), "c"),
        ("cat", cat(), "b"),
    ] {
        port.reject(add(seed, words, &still(picture), "b-1"), "conflict");
    }
    let cats = added(&mut port, add("cat", cat(), &still("c"), "c-1"));
    port.reject(update("cat", &bobs, cat(), named("Mine"), "c-2"), "denied");
    port.reject(remove("cat", &bobs, "c-2"), "denied");
    let better = update("bob", &bobs, cat(), named("Dog"), "b-2");
    assert_eq!(port.send(better.clone()), done(&bobs, true, false));
    assert_eq!(port.send(better), done(&bobs, true, true));
    let late = update("bob", &bobs, cat(), named("Late"), "b-3");
    port.reject(late, "conflict");
    let same = update("bob", &bobs, named("Dog"), named("Dog"), "b-3");
    assert_eq!(port.send(same), done(&bobs, false, false));
    port.reject(remove("bob", "1", "b-3"), "not_found");

    // Everybody sees them, and who may add or change some also by whom.
    let guild = port.send(discord_guild::request("ann", COMMUNITY))["guild"].clone();
    let person = |name: &str| {
        let mut people = guild["members"].as_array().unwrap().iter();
        let found = people.find(|row| row["user"]["intercord_id"] == member(name));
        found.unwrap()["user"].clone()
    };
    let with = |mut words: Value, id: &str, by: Option<&str>| {
        words["id"] = json!(id);
        if let Some(by) = by {
            words["user"] = person(by);
        }
        words
    };
    let known = [
        with(named("Dog"), &bobs, Some("bob")),
        with(cat(), &cats, Some("cat")),
    ];
    let shown = json!({"ok":true,"stickers":known,"canAdd":true,"me":person("cat")});
    assert_eq!(port.send(list("cat", COMMUNITY)), shown);
    let picture = json!({"ok":true,"type":"image/png","data":STANDARD.encode(still("b"))});
    assert_eq!(port.send(get("cat", &bobs)), picture);
    port.reject(get("cat", "1"), "not_found");
    port.reject(list("cat", "another"), "not_found");

    // The right to manage is for all stickers, but adds none.
    assert_eq!(port.send(everyone("ann", 2, MANAGE))["ok"], true);
    port.reject(add("cat", cat(), &still("c"), "c-3"), "denied");
    assert_eq!(port.send(list("cat", COMMUNITY))["canAdd"], false);
    let reply = port.send(update("cat", &bobs, named("Dog"), named("Cow"), "c-3"));
    assert_eq!(reply, done(&bobs, true, false));

    // Someone who is timed out sees them and changes none.
    let timeout = apply_timeout("ann", &member("cat"), 1, 600, "t");
    assert_eq!(port.send(timeout)["ok"], true);
    port.reject(remove("cat", &cats, "c-4"), "denied");
    let known = [with(named("Cow"), &bobs, None), with(cat(), &cats, None)];
    let shown = json!({"ok":true,"stickers":known,"canAdd":false,"me":null});
    assert_eq!(port.send(list("cat", COMMUNITY)), shown);
    assert_eq!(port.send(get("cat", &bobs)), picture);

    // Bob's sticker stays when he is kicked. His old request is not his new one.
    assert_eq!(port.send(kick("ann", &member("bob"), 1, "k"))["ok"], true);
    port.reject(get("bob", &bobs), "unauthorized: kicked");
    assert_eq!(port.send(everyone("ann", 3, CREATE))["ok"], true);
    let back = proof(&member("bob"), "bob-2", Some(2));
    assert_eq!(port.send(back)["revision"], 3);
    let mut old = first;
    old["session"] = json!(hash("bob-2"));
    port.reject(old, "conflict");
    let gone = remove("bob-2", &bobs, "b-4");
    assert_eq!(port.send(gone.clone()), done(&bobs, true, false));
    port.reject(get("ann", &bobs), "not_found");

    // Discord's numbers and keys.
    let log = json!({"op":"audit_log","session":hash("ann"),"limit":50});
    let log = port.send(log)["entries"].clone();
    let entries = log.as_array().unwrap().iter();
    let logged: Vec<_> = entries
        .filter(|entry| entry["target"] == *bobs)
        .map(|entry| json!([entry["action"], entry["changes"]]))
        .collect();
    let change = |key: &str, old: &str, new: &str| json!({"key":key,"old":old,"new":new});
    assert_eq!(
        logged,
        [
            json!([92, [{"key":"name","old":"Cow"}, {"key":"tags","old":"cat"}]]),
            json!([91, [change("name", "Dog", "Cow")]]),
            json!([91, [change("name", "Retro cat", "Dog"),
                {"key":"description","old":"It waves"}, change("tags", "cat, retro", "cat")]]),
            json!([90, [{"key":"name","new":"Retro cat"},
                {"key":"description","new":"It waves"}, {"key":"tags","new":"cat, retro"}]]),
        ]
    );

    drop(port);
    fixture.stop();
    fixture.start();
    let mut port = Port::start(&fixture);
    let again = proof(&member("bob"), "bob-3", None);
    assert_eq!(port.send(again)["active"], true);
    assert_eq!(names(&mut port, "bob-3"), ["Retro cat"]);
    let mut gone = gone;
    gone["session"] = json!(hash("bob-3"));
    assert_eq!(port.send(gone), done(&bobs, true, true));
    let receipts = doc! {"event":"sticker_changed"};
    assert_eq!(count(&fixture.database(), "audit", receipts), 5);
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
    let first = added(&mut left, add("ann", cat(), &still("0"), "a-0"));
    for n in ["a-1", "a-2", "a-3"] {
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
    // A removal makes room.
    assert_eq!(left.send(remove("ann", &first, "a-5"))["ok"], true);
    added(&mut right, add("bob-2", cat(), &still("3"), "b-2"));
}

/// At most ten changes of any kind in ten seconds, so that nobody floods the
/// audit log and the notices.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_member_changes_stickers_at_most_ten_times_in_ten_seconds() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob"], CREATE);
    let id = added(&mut port, add("ann", named("Cat"), &still("1"), "1"));
    let (mut now, mut limited) = ("Cat", 0);
    for n in 0..12 {
        let next = if now == "Cat" { "Dog" } else { "Cat" };
        let request = update("ann", &id, named(now), named(next), &format!("limit-{n}"));
        let reply = port.send(request);
        if rate_limited(&reply).is_some() {
            limited += 1;
        } else {
            assert_eq!(reply, done(&id, true, false));
            now = next;
        }
    }
    assert!((3..=5).contains(&limited), "{limited}");
    for refused in [
        add("ann", cat(), &still("2"), "limit-add"),
        remove("ann", &id, "limit-remove"),
    ] {
        let reply = port.send(refused);
        assert!(rate_limited(&reply).is_some(), "{reply}");
    }
    // Others are not held up.
    added(&mut port, add("bob", cat(), &still("3"), "b-1"));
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
    let dans = added(&mut port, add("dan", cat(), &still("d"), "d-1"));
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
            update("dan", &dans, cat(), named("Late"), "d-2"),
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
    let id = added(&mut port, add("ann", largest.clone(), &picture, "a-1"));
    let reply = port.send(get("ann", &id));
    assert_eq!(reply["data"], STANDARD.encode(picture));
    let smallest = json!({"name":"ab","tags":"a","description":"ab"});
    let request = update("ann", &id, largest, smallest, "a-2");
    assert_eq!(port.send(request), done(&id, true, false));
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
