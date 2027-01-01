//! Adding, renaming and removing custom emoji, with the real worker.
use super::{community_settings::everyone, invites::during, *};
use base64::{engine::general_purpose::STANDARD, Engine as _};

pub const VIEW: u64 = 68_608;
pub const CREATE: u64 = VIEW | 1 << 43;
pub const MANAGE: u64 = VIEW | 1 << 30;

pub fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

/// A PNG of two by three pixels up to its content, which nobody decodes.
pub fn still(words: &str) -> Vec<u8> {
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x02\0\0\0\x03\0\0\0\0\0\0\0\0\0".to_vec();
    png.extend(u32::try_from(words.len()).unwrap().to_be_bytes());
    png.extend(b"IDAT");
    png.extend(words.as_bytes());
    png
}

pub fn gif(frames: usize) -> Vec<u8> {
    let mut gif = b"GIF89a\x02\0\x03\0\0\0\0".to_vec();
    for _ in 0..frames {
        gif.extend(b"\x2c\0\0\0\0\x02\0\x03\0\0\x02\x01\x3b\0");
    }
    gif.push(0x3b);
    gif
}

pub fn add(seed: &str, name: &str, picture: &[u8], request: &str) -> Value {
    json!({"op":"emoji_add","session":hash(seed),"request_id":request,"name":name,
        "data":STANDARD.encode(picture)})
}

pub fn rename(seed: &str, emoji: &str, from: &str, name: &str, request: &str) -> Value {
    json!({"op":"emoji_rename","session":hash(seed),"request_id":request,"emoji":emoji,
        "from":from,"name":name})
}

pub fn remove(seed: &str, emoji: &str, request: &str) -> Value {
    json!({"op":"emoji_remove","session":hash(seed),"request_id":request,"emoji":emoji})
}

pub fn get(seed: &str, emoji: &str) -> Value {
    json!({"op":"emoji_get","session":hash(seed),"emoji":emoji})
}

fn done(emoji: &str, changed: bool, retry: bool) -> Value {
    json!({"ok":true,"emoji":emoji,"changed":changed,"retry":retry})
}

/// Sends an addition that must work, and returns the new ID.
#[track_caller]
fn added(port: &mut Port, request: Value) -> String {
    let reply = port.send(request);
    let id = reply["emoji"].as_str().unwrap_or_default().to_owned();
    assert_eq!(reply, done(&id, true, false));
    id
}

fn list(port: &mut Port, seed: &str) -> Value {
    let reply = port.send(json!({"op":"emojis","session":hash(seed)}));
    assert_eq!(reply["ok"], true, "{reply}");
    reply["emojis"].clone()
}

fn names(port: &mut Port, seed: &str) -> Vec<String> {
    let list = list(port, seed);
    let names = list.as_array().unwrap().iter();
    names
        .map(|one| one["name"].as_str().unwrap().to_owned())
        .collect()
}

pub fn count(db: &Database, collection: &str, filter: Document) -> u64 {
    let rows = db.collection::<Document>(collection);
    rows.count_documents(filter).run().checked()
}

/// How many receipts and how many entries of the audit log there are.
fn written(db: &Database) -> [u64; 2] {
    [
        count(db, "audit", doc! {"event":"emoji_changed"}),
        count(
            db,
            "audit_log",
            doc! {"action":{"$in":[60_i32, 61_i32, 62_i32]}},
        ),
    ]
}

/// Ann owns the community, and `bits` are everybody's permissions.
pub fn start(fixture: &Fixture, members: &[&str], bits: u64) -> Port {
    let mut port = Port::start(fixture);
    for name in members {
        let join = proof(&member(name), name, Some(0));
        assert_eq!(port.send(join)["revision"], 1);
    }
    assert_eq!(port.send(everyone("ann", 0, bits))["ok"], true);
    port
}

/// What a member's directory says about emoji, if the gateway asks for it.
#[track_caller]
fn rights(port: &mut Port, seed: &str) -> [bool; 2] {
    let mut ask = json!({"op":"directory","session":hash(seed)});
    let plain = port.send(ask.clone());
    let can = &plain["head"]["can"];
    assert!(can["editRoles"].is_boolean() && can.get("createExpressions").is_none());
    assert!(can.get("manageExpressions").is_none(), "{can}");
    ask["roleIcons"] = json!(true);
    let can = port.send(ask)["head"]["can"].clone();
    ["createExpressions", "manageExpressions"].map(|right| can[right].as_bool().unwrap())
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_directory_says_who_may_change_emoji() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob"], VIEW);
    assert_eq!(rights(&mut port, "ann"), [true, true]);
    assert_eq!(rights(&mut port, "bob"), [false, false]);
    for (revision, bits, expected) in [(1, CREATE, [true, false]), (2, MANAGE, [false, true])] {
        assert_eq!(port.send(everyone("ann", revision, bits))["ok"], true);
        assert_eq!(rights(&mut port, "bob"), expected);
    }
    let timeout = apply_timeout("ann", &member("bob"), 1, 600, "timeout");
    assert_eq!(port.send(timeout)["ok"], true);
    assert_eq!(rights(&mut port, "bob"), [false, false]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn emoji_follow_the_rights_and_survive_a_crash() {
    let mut fixture = Fixture::create();
    let db = fixture.database();
    // As in a community from before this version.
    let rows = db.collection::<Document>("community_emoji");
    rows.drop().run().checked();
    let mut port = start(&fixture, &["ann", "bob", "cat"], VIEW);
    assert_eq!(list(&mut port, "bob"), json!([]));
    port.reject(add("bob", "retro", &still("b"), "b-1"), "denied");
    port.reject(add("nobody", "retro", &still("b"), "b-1"), "unauthorized");
    port.reject(
        json!({"op":"emojis","session":hash("nobody")}),
        "unauthorized",
    );

    // The right to add is also one to change one's own emoji, and no others.
    assert_eq!(port.send(everyone("ann", 1, CREATE))["ok"], true);
    let first = add("bob", "retro", &still("b"), "b-1");
    let bobs = added(&mut port, first.clone());
    assert_eq!(port.send(first.clone()), done(&bobs, true, true));
    // The same ID for another name, picture or member.
    for (seed, name, words) in [
        ("bob", "other", "b"),
        ("bob", "retro", "c"),
        ("cat", "retro", "b"),
    ] {
        port.reject(add(seed, name, &still(words), "b-1"), "conflict");
    }
    port.reject(remove("bob", &bobs, "b-1"), "conflict");
    // Two emoji can have one name.
    let cats = added(&mut port, add("cat", "retro", &gif(2), "c-1"));
    port.reject(rename("cat", &bobs, "retro", "mine", "c-2"), "denied");
    port.reject(remove("cat", &bobs, "c-2"), "denied");
    let better = rename("bob", &bobs, "retro", "Arcade_1", "b-2");
    assert_eq!(port.send(better.clone()), done(&bobs, true, false));
    assert_eq!(port.send(better), done(&bobs, true, true));
    port.reject(rename("bob", &bobs, "retro", "other", "b-2"), "conflict");
    port.reject(rename("bob", &bobs, "retro", "late", "b-3"), "conflict");
    let same = rename("bob", &bobs, "Arcade_1", "Arcade_1", "b-3");
    assert_eq!(port.send(same), done(&bobs, false, false));
    port.reject(rename("bob", "1", "retro", "late", "b-3"), "not_found");
    assert_eq!(written(&db), [3, 3]);

    let shown = json!([
        {"id":bobs,"name":"Arcade_1","animated":false,"creator":member("bob")},
        {"id":cats,"name":"retro","animated":true,"creator":member("cat")}
    ]);
    for seed in ["ann", "bob"] {
        assert_eq!(list(&mut port, seed), shown);
    }
    // The time is in the ID, as in Discord's.
    let time = (bobs.parse::<i64>().unwrap() >> 22) + 1_420_070_400_000;
    let age = DateTime::now().timestamp_millis() - time;
    assert!((0..600_000).contains(&age), "{age}");
    let picture =
        |kind: &str, data: Vec<u8>| json!({"ok":true,"type":kind,"data":STANDARD.encode(data)});
    assert_eq!(
        port.send(get("cat", &bobs)),
        picture("image/png", still("b"))
    );
    assert_eq!(port.send(get("bob", &cats)), picture("image/gif", gif(2)));
    port.reject(get("bob", "1"), "not_found");

    // The right to manage is for all emoji, but adds none.
    assert_eq!(port.send(everyone("ann", 2, MANAGE))["ok"], true);
    port.reject(add("cat", "more", &still("c"), "c-3"), "denied");
    let reply = port.send(rename("cat", &bobs, "Arcade_1", "games", "c-3"));
    assert_eq!(reply, done(&bobs, true, false));

    // Someone who is timed out sees them and changes none.
    let timeout = apply_timeout("ann", &member("cat"), 1, 600, "t");
    assert_eq!(port.send(timeout)["ok"], true);
    port.reject(remove("cat", &cats, "c-4"), "denied");
    assert_eq!(names(&mut port, "cat"), ["games", "retro"]);
    assert_eq!(port.send(get("cat", &bobs))["ok"], true);
    // Who added them is only for members with one of the rights, also by role.
    assert_eq!(list(&mut port, "bob")[0]["creator"], member("bob"));
    assert_eq!(list(&mut port, "cat")[0].get("creator"), None);

    // Bob's emoji stays when he is kicked, and is his own when he is back.
    assert_eq!(port.send(kick("ann", &member("bob"), 1, "k"))["ok"], true);
    port.reject(get("bob", &bobs), "unauthorized: kicked");
    assert_eq!(port.send(everyone("ann", 3, CREATE))["ok"], true);
    let back = proof(&member("bob"), "bob-2", Some(2));
    assert_eq!(port.send(back)["revision"], 3);
    let own = rename("bob-2", &bobs, "games", "back", "b-4");
    assert_eq!(port.send(own), done(&bobs, true, false));
    // His request from before that is another membership's.
    let mut old = first;
    old["session"] = json!(hash("bob-2"));
    port.reject(old, "conflict");

    // The owner needs no role.
    assert_eq!(port.send(everyone("ann", 4, VIEW))["ok"], true);
    port.reject(remove("bob-2", &bobs, "b-5"), "denied");
    assert_eq!(
        list(&mut port, "bob-2")[0],
        json!({"id":bobs,"name":"back","animated":false})
    );
    let gone = remove("ann", &bobs, "a-1");
    assert_eq!(port.send(gone.clone()), done(&bobs, true, false));
    port.reject(remove("ann", &cats, "a-1"), "conflict");
    port.reject(remove("ann", &bobs, "a-2"), "not_found");

    let log = json!({"op":"audit_log","session":hash("ann"),"limit":50,"action":62});
    let entry = port.send(log)["entries"][0].clone();
    assert_eq!(entry["actor"], member("ann"));
    assert_eq!(entry["target"], *bobs);
    assert_eq!(entry["changes"], json!([{"key":"name","old":"back"}]));
    let log = json!({"op":"audit_log","session":hash("ann"),"limit":50,"action":60});
    let entries = port.send(log)["entries"].clone();
    assert_eq!(entries.as_array().unwrap().len(), 2);
    assert_eq!(entries[1]["changes"], json!([{"key":"name","new":"retro"}]));
    let log = json!({"op":"audit_log","session":hash("ann"),"limit":50,"action":61});
    let entries = port.send(log)["entries"].clone();
    assert_eq!(entries.as_array().unwrap().len(), 3);
    assert_eq!(
        entries[0]["changes"],
        json!([{"key":"name","old":"games","new":"back"}])
    );
    assert_eq!(written(&db), [6, 6]);

    drop((port, rows, db));
    fixture.stop();
    fixture.start();
    let mut port = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(port.send(again)["active"], true);
    assert_eq!(names(&mut port, "ann-2"), ["retro"]);
    let mut gone = gone;
    gone["session"] = json!(hash("ann-2"));
    assert_eq!(port.send(gone), done(&bobs, true, true));
    assert_eq!(written(&fixture.database()), [6, 6]);
}

/// What a gateway asks that answers in Discord's form.
fn discord(seed: &str, community: &str) -> Value {
    let guild = discord_history::scoped_id(community, "community", community);
    json!({"op":"emojis","session":hash(seed),"guild":guild})
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn discords_list_says_who_may_add_and_who_added_each() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob", "cat"], CREATE);
    let bobs = added(&mut port, add("bob", "retro", &still("b"), "b-1"));
    let plain = json!({"id":bobs,"name":"retro","animated":false});
    let guild = port.send(discord_guild::request("ann", COMMUNITY))["guild"].clone();
    let person = |name: &str| {
        let mut people = guild["members"].as_array().unwrap().iter();
        let found = people.find(|row| row["user"]["intercord_id"] == member(name));
        found.unwrap()["user"].clone()
    };
    let with_user = |user: Value| {
        let mut row = plain.clone();
        row["user"] = user;
        row
    };
    for seed in ["ann", "bob", "cat"] {
        let expected = json!({"ok":true,"emojis":[with_user(person("bob"))],"canAdd":true,
            "me":person(seed)});
        assert_eq!(port.send(discord(seed, COMMUNITY)), expected);
    }
    // To manage is not to add, and neither is a timeout.
    assert_eq!(port.send(everyone("ann", 1, MANAGE))["ok"], true);
    let reply = port.send(discord("cat", COMMUNITY));
    assert_eq!(
        (&reply["canAdd"], &reply["me"]),
        (&json!(false), &person("cat"))
    );
    assert_eq!(reply["emojis"][0]["user"], person("bob"));
    let none = json!({"ok":true,"emojis":[plain],"canAdd":false,"me":null});
    let timeout = apply_timeout("ann", &member("cat"), 1, 600, "t");
    assert_eq!(port.send(timeout)["ok"], true);
    assert_eq!(port.send(discord("cat", COMMUNITY)), none);
    assert_eq!(port.send(everyone("ann", 2, VIEW))["ok"], true);
    assert_eq!(port.send(discord("bob", COMMUNITY)), none);
    // Who has left is still named, with the same ID.
    assert_eq!(port.send(kick("ann", &member("bob"), 1, "k"))["ok"], true);
    let left = port.send(discord("ann", COMMUNITY));
    assert_eq!(left["emojis"][0]["user"]["id"], person("bob")["id"]);

    let mut other = discord("ann", COMMUNITY);
    other["guild"] = json!("1");
    port.reject(other.clone(), "not_found");
    for bad in [json!("0"), json!("a"), json!(null), json!(1)] {
        other["guild"] = bad;
        port.reject(other.clone(), "invalid");
    }
}

/// Copies one emoji and its receipt, as if they were added a minute ago.
fn fill(db: &Database, id: &str, copies: i64) {
    let id: i64 = id.parse().unwrap();
    let rows = db.collection::<Document>("community_emoji");
    let audit = db.collection::<Document>("audit");
    let row = rows.find_one(doc! {"_id.emoji":id}).run().checked();
    let receipt = audit.find_one(doc! {"emoji":id}).run().checked();
    let (row, receipt) = (row.unwrap(), receipt.unwrap());
    let earlier = DateTime::from_millis(DateTime::now().timestamp_millis() - 60_000);
    for n in 1..=copies {
        let (mut row, mut receipt) = (row.clone(), receipt.clone());
        let key = row.get_document_mut("_id").unwrap();
        key.insert("emoji", id - n);
        let key = receipt.get_document_mut("_id").unwrap();
        key.insert("request", format!("fill-{id}-{n}"));
        receipt.insert("emoji", id - n);
        receipt.insert("createdAt", earlier);
        rows.insert_one(row).run().checked();
        audit.insert_one(receipt).run().checked();
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn there_are_fifty_still_and_fifty_animated_emoji() {
    let fixture = Fixture::create();
    let (db, admin) = (fixture.database(), server_admin(&fixture));
    let mut left = start(&fixture, &["ann", "bob"], CREATE);
    let mut right = Port::start(&fixture);
    let again = proof(&member("bob"), "bob-2", None);
    assert_eq!(right.send(again)["active"], true);

    // Two members take the last place at once.
    let one = added(&mut left, add("ann", "one", &still("1"), "a-1"));
    fill(&db, &one, 48);
    let (first, second, met) = while_committing(
        &admin,
        (&mut left, add("ann", "last", &still("2"), "a-2")),
        (&mut right, add("bob-2", "last", &still("3"), "b-2")),
    );
    assert!(met, "the two did not overlap");
    assert_eq!(first["changed"], true, "{first}");
    assert_eq!(second["error"], "conflict");
    // A GIF with one frame is still, and one with two has its own places.
    left.reject(add("ann", "gif", &gif(1), "a-3"), "conflict");
    let moving = added(&mut left, add("ann", "gif", &gif(2), "a-3"));
    fill(&db, &moving, 49);
    left.reject(add("ann", "more", &gif(3), "a-4"), "conflict");
    assert_eq!(list(&mut right, "bob-2").as_array().unwrap().len(), 100);
    // A repeated request still finds its answer, and a removal makes room.
    let again = left.send(add("ann", "gif", &gif(2), "a-3"));
    assert_eq!(again, done(&moving, true, true));
    let reply = left.send(remove("ann", &one, "a-5"));
    assert_eq!(reply, done(&one, true, false));
    let last = added(&mut left, add("ann", "gif", &gif(1), "a-6"));
    left.reject(add("ann", "more", &still("4"), "a-7"), "conflict");
    // `--verify` finds one too many, however it got there.
    fill(&db, &last, 1);
    let line = "PROBLEM community_emoji: more than 50 still or animated emoji: 1";
    verified(&fixture, 1, line);
    let extra = last.parse::<i64>().unwrap() - 1;
    for (name, row) in [
        ("audit", doc! {"emoji":extra}),
        ("community_emoji", doc! {"_id.emoji":extra}),
    ] {
        let rows = db.collection::<Document>(name);
        assert_eq!(rows.delete_one(row).run().checked().deleted_count, 1);
    }
}

/// The right goes away on another worker after this one has seen it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_that_is_lost_meanwhile_does_not_count() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob", "cat", "dan"], CREATE);
    let mut other = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(other.send(again)["active"], true);
    let dans = added(&mut port, add("dan", "dans", &still("d"), "d-1"));
    for (request, change, error) in [
        (
            add("bob", "late", &still("b"), "b-1"),
            kick("ann-2", &member("bob"), 1, "k"),
            "unauthorized",
        ),
        (
            add("cat", "late", &still("c"), "c-1"),
            apply_timeout("ann-2", &member("cat"), 1, 60, "t"),
            "denied",
        ),
        (
            rename("dan", &dans, "dans", "late", "d-2"),
            everyone("ann-2", 1, VIEW),
            "denied",
        ),
    ] {
        let reply = during(
            &fixture,
            "find",
            "community_emoji",
            &mut port,
            request,
            || {
                assert_eq!(other.send(change)["ok"], true);
            },
        );
        assert_eq!(reply["error"], error, "{reply}");
        assert_eq!(names(&mut other, "ann-2"), ["dans"]);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn changes_at_once_count_once_and_not_too_often() {
    let fixture = Fixture::create();
    let admin = server_admin(&fixture);
    let mut left = start(&fixture, &["ann"], VIEW);
    let mut right = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(right.send(again)["active"], true);

    // One request that reaches both workers makes one emoji.
    let (first, second, met) = while_committing(
        &admin,
        (&mut left, add("ann", "one", &still("1"), "1")),
        (&mut right, add("ann-2", "one", &still("1"), "1")),
    );
    assert!(met, "the two did not overlap");
    let id = first["emoji"].as_str().unwrap();
    assert_eq!(first, done(id, true, false));
    assert_eq!(second, done(id, true, true));
    // Of two new names one wins.
    let (first, second, met) = while_committing(
        &admin,
        (&mut left, rename("ann", id, "one", "two", "2")),
        (&mut right, rename("ann-2", id, "one", "three", "3")),
    );
    assert!(met, "the two did not overlap");
    assert_eq!(first, done(id, true, false));
    assert_eq!(second["error"], "conflict");
    assert_eq!(names(&mut right, "ann-2"), ["two"]);

    // At most ten changes of any kind in ten seconds. Those above are older.
    let earlier = DateTime::from_millis(DateTime::now().timestamp_millis() - 60_000);
    let receipts = fixture.database().collection::<Document>("audit");
    let older = doc! {"$set":{"createdAt":earlier}};
    receipts
        .update_many(doc! {"event":"emoji_changed"}, older)
        .run()
        .checked();
    let mut limited = 0;
    let mut now = "two";
    for n in 0..12 {
        let next = if now == "two" { "three" } else { "two" };
        let reply = left.send(rename("ann", id, now, next, &format!("limit-{n}")));
        if rate_limited(&reply).is_some() {
            limited += 1;
        } else {
            assert_eq!(reply, done(id, true, false));
            now = next;
        }
    }
    assert_eq!(limited, 2);
    let refused = [
        left.send(add("ann", "more", &still("2"), "limit-add")),
        left.send(remove("ann", id, "limit-remove")),
    ];
    for reply in refused {
        assert!(rate_limited(&reply).is_some(), "{reply}");
    }
}

/// The exit code of `--verify` and a line of its report.
#[track_caller]
pub fn verified(fixture: &Fixture, code: i32, line: &str) {
    let output = command(fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(output.stdout).unwrap();
    assert_eq!(output.status.code(), Some(code), "{report}");
    assert!(report.contains(line), "expected {line}\n{report}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn damaged_emoji_are_found() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture, &["ann", "bob"], VIEW);
    let id = added(&mut port, add("ann", "one", &still("1"), "1"));
    let other = added(&mut port, add("ann", "two", &still("2"), "2"));
    verified(&fixture, 0, "No problems found.");
    let rows = db.collection::<Document>("community_emoji");
    let place = doc! {"_id.emoji":id.parse::<i64>().unwrap()};
    let row = rows.find_one(place.clone()).run().checked().unwrap();
    let put = |row: &Document| {
        rows.delete_many(place.clone()).run().checked();
        rows.insert_one(row).run().checked();
    };
    let data = Binary {
        subtype: BinarySubtype::Generic,
        bytes: still("x"),
    };
    let differ = "PROBLEM community_emoji: emoji that differ from their audit rows: 1";
    for (field, value, problem) in [
        (
            "data",
            mongodb::bson::Bson::from(data),
            "PROBLEM community_emoji: emoji whose picture changed: 1",
        ),
        (
            "animated",
            true.into(),
            "PROBLEM community_emoji: emoji whose picture changed: 1",
        ),
        ("name", "three".into(), differ),
        (
            "creator",
            member("bob").into(),
            "PROBLEM community_emoji: emoji that someone else added: 1",
        ),
        (
            "name",
            "a b".into(),
            "PROBLEM community_emoji: rows that the worker cannot read: 1",
        ),
    ] {
        let mut changed = row.clone();
        changed.insert(field, value);
        put(&changed);
        verified(&fixture, 1, problem);
        // Only its own picture is closed.
        if problem.contains("picture") {
            port.reject(get("ann", &id), "unavailable");
            assert_eq!(port.send(get("ann", &other))["ok"], true);
            assert_eq!(names(&mut port, "ann"), ["one", "two"]);
        }
    }
    rows.delete_many(place.clone()).run().checked();
    verified(&fixture, 1, differ);
    // A removed one that is there again.
    put(&row);
    assert_eq!(port.send(remove("ann", &id, "3"))["ok"], true);
    verified(&fixture, 0, "No problems found.");
    put(&row);
    verified(&fixture, 1, differ);
    rows.delete_many(place).run().checked();
}
