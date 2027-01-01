//! The icons of roles, with the real worker.
use super::{
    invites::during,
    two_communities::{start_second, SECOND},
    *,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::roles::{CONNECT, MANAGE_ROLES};
use std::collections::BTreeMap;

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

/// The header of a PNG and then these words, which nobody decodes.
fn bytes(words: &str) -> Vec<u8> {
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x02\0\0\0\x03".to_vec();
    png.extend(words.as_bytes());
    png
}

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

/// The hash of a picture named by its words, or the emoji.
fn shown(icon: &str) -> String {
    if icon.is_ascii() {
        sha256(&bytes(icon))[..32].to_owned()
    } else {
        icon.to_owned()
    }
}

/// Give every community the role that `role_replace` also makes, without a new
/// revision, which other tests count.
pub fn add_writer(db: &Database) {
    let role = doc! {"id":"writer","name":"Writer","position":1,"color":null,"hoist":false,
    "permissions":"34816"};
    let configs = db.collection::<Document>("role_config");
    let added = configs.update_many(doc! {}, doc! {"$push":{"roles":role}});
    added.run().checked();
}

/// From one icon to another. Words stand for a picture.
pub fn set(seed: &str, role: &str, from: Option<&str>, to: Option<&str>, request: &str) -> Value {
    let words = to.filter(|to| to.is_ascii());
    let image = words.map(|words| json!({"type":"image/png","data":STANDARD.encode(bytes(words))}));
    json!({"op":"role_icon_set","session":hash(seed),"request_id":request,"role":role,
        "from":from.map(shown),"source":words.map(hash),"image":image,
        "emoji":to.filter(|to| !to.is_ascii())})
}

fn done(icon: Option<&str>, changed: bool, retry: bool) -> Value {
    let (picture, emoji) = (
        icon.filter(|icon| icon.is_ascii()).map(shown),
        icon.filter(|icon| !icon.is_ascii()),
    );
    json!({"ok":true,"icon":picture,"emoji":emoji,"changed":changed,"retry":retry})
}

fn get(seed: &str, role: &str) -> Value {
    json!({"op":"role_icon_get","session":hash(seed),"role":role})
}

fn asked(op: &str, seed: &str, icons: bool) -> Value {
    let mut request = match op {
        "discord_guild" => discord_guild::request(seed, COMMUNITY),
        _ => json!({"op":op,"session":hash(seed)}),
    };
    if icons {
        request["roleIcons"] = json!(true);
    }
    request
}

/// What a member sees of a role's icon in the three commands that show it.
#[track_caller]
fn seen(port: &mut Port, seed: &str, role: &str, icon: Option<&str>) {
    let whole = icon.map(|icon| {
        if icon.is_ascii() {
            json!({"hash":shown(icon),"type":"image/png","data":STANDARD.encode(bytes(icon))})
        } else {
            json!({"emoji":icon})
        }
    });
    assert_eq!(port.send(get(seed, role)), json!({"ok":true,"icon":whole}));
    listed(port, seed, role, icon);
}

#[track_caller]
fn listed(port: &mut Port, seed: &str, role: &str, icon: Option<&str>) {
    let expected = done(icon, true, false);
    let directory = port.send(asked("directory", seed, true));
    let guild = port.send(asked("discord_guild", seed, true));
    for (roles, id, emoji) in [
        (&directory["head"]["roles"], "id", "emoji"),
        (&guild["guild"]["roles"], "intercord_id", "unicode_emoji"),
    ] {
        let mut roles = roles.as_array().unwrap().iter();
        let row = roles.find(|row| row[id] == role).unwrap();
        assert_eq!(row.get("icon"), Some(&expected["icon"]), "{row}");
        assert_eq!(row.get(emoji), Some(&expected["emoji"]), "{row}");
    }
}

/// What a gateway gets that changes an icon in Discord's form.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn role_settings_name_the_icon_and_discords_id_only_if_asked() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for name in ["ann", "bob"] {
        assert_eq!(
            port.send(proof(&member(name), name, Some(0)))["revision"],
            1
        );
    }
    add_writer(&fixture.database());
    let plain = json!({"op":"role_settings","session":hash("ann")});
    let mut asked = discord_guild::request("ann", COMMUNITY);
    asked["op"] = json!("role_settings");
    for icon in [None, Some("one"), Some("🎉")] {
        if icon.is_some() {
            let from = icon.filter(|icon| !icon.is_ascii()).map(|_| "one");
            assert_eq!(
                port.send(set("ann", "writer", from, icon, &test_nonce()))["changed"],
                true
            );
        }
        let old = port.send(plain.clone());
        let new = port.send(asked.clone());
        let expected = done(icon, true, false);
        let writer = &new["roles"][0];
        assert_eq!(
            (&writer["icon"], &writer["emoji"]),
            (&expected["icon"], &expected["emoji"])
        );
        let mut without = new.clone();
        for role in without["roles"].as_array_mut().unwrap() {
            let id = discord_history::scoped_id(COMMUNITY, "role", role["id"].as_str().unwrap());
            let role = role.as_object_mut().unwrap();
            let named = role.remove("discordId").unwrap();
            if role["id"] == "everyone" {
                assert_eq!(named, asked["guild"]);
            } else {
                assert_eq!(named, id);
            }
            assert!(role.remove("icon").is_some() && role.remove("emoji").is_some());
        }
        assert_eq!(without, old);
    }
    let mut denied = asked.clone();
    denied["session"] = json!(hash("bob"));
    port.reject(denied, "denied");
    asked["guild"] = json!("1");
    port.reject(asked.clone(), "not_found");
    asked["guild"] = json!("x");
    port.reject(asked, "invalid");
}

fn icons(db: &Database) -> mongodb::sync::Collection<Document> {
    db.collection("role_icons")
}

fn count(db: &Database, collection: &str, filter: Document) -> u64 {
    let rows = db.collection::<Document>(collection);
    rows.count_documents(filter).run().checked()
}

/// How many receipts and how many entries of the audit log there are.
fn written(db: &Database) -> [u64; 2] {
    let keys = doc! {"changes.key":{"$in":["icon_hash", "unicode_emoji"]}};
    [
        count(db, "audit", doc! {"event":"role_icon_changed"}),
        count(db, "audit_log", keys),
    ]
}

/// Ann owns the community. Bob may manage roles below `mid`, and Cat has only
/// the role `low`.
fn replace(seed: &str, revision: i64, without: &[&str], mid: u64) -> Value {
    let roles = [
        ("everyone", 0, 68_608),
        ("low", 1, 0),
        ("mid", 2, mid),
        ("high", 3, 0),
    ];
    let roles: Vec<_> = roles
        .iter()
        .filter(|(id, ..)| !without.contains(id))
        .map(|(id, position, bits)| {
            json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
                "permissions":bits.to_string()})
        })
        .collect();
    let held = [("bob", "mid"), ("cat", "low")];
    let held: Vec<_> = held
        .iter()
        .filter(|(_, role)| !without.contains(role))
        .map(|(name, role)| json!({"member":member(name),"generation":1,"roleIds":[role]}))
        .collect();
    json!({"op":"replace_roles","session":hash(seed),"revision":revision,"roles":roles,
        "assignments":held,"channels":[{"id":"general","overwrites":[]}]})
}

fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for name in ["ann", "bob", "cat"] {
        let joined = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(joined["revision"], 1);
    }
    ok(&mut port, replace("ann", 0, &[], MANAGE_ROLES));
    port
}

#[track_caller]
fn ok(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    reply
}

fn delete(seed: &str, role: &str, request: &str) -> Value {
    json!({"op":"role_delete","session":hash(seed),"request_id":request,"role":role})
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_icon_follows_the_rank_and_survives_a_crash() {
    let mut fixture = Fixture::create();
    let db = fixture.database();
    // As in a community from before this version.
    icons(&db).drop().run().checked();
    let mut port = start(&fixture);
    let mut other = Port::start(&fixture);
    let again = proof(&member("cat"), "cat-2", None);
    assert_eq!(other.send(again)["active"], true);
    seen(&mut other, "cat-2", "low", None);

    // Without the right, for a role at or above one's own, for `everyone`, for
    // a role that does not exist, and without a session.
    for (seed, role, error) in [
        ("cat", "low", "denied"),
        ("bob", "mid", "denied"),
        ("bob", "high", "denied"),
        ("bob", "everyone", "denied"),
        ("ann", "everyone", "denied"),
        ("ann", "gone", "denied"),
        ("dan", "low", "unauthorized"),
    ] {
        port.reject(set(seed, role, None, Some("no"), "no"), error);
    }
    port.reject(get("dan", "low"), "unauthorized");
    assert_eq!(written(&db), [0, 0]);

    // The owner may change every role, also one above all others.
    let high = set("ann", "high", None, Some("high"), "a-1");
    assert_eq!(port.send(high), done(Some("high"), true, false));
    let first = set("bob", "low", None, Some("one"), "b-1");
    assert_eq!(port.send(first.clone()), done(Some("one"), true, false));
    seen(&mut other, "cat-2", "low", Some("one"));
    seen(&mut other, "cat-2", "high", Some("high"));
    // The same request again, also if the thumbnail service made other bytes.
    assert_eq!(port.send(first.clone()), done(Some("one"), true, true));
    let mut remade = first.clone();
    remade["image"] = set("bob", "low", None, Some("remade"), "")["image"].clone();
    assert_eq!(port.send(remade), done(Some("one"), true, true));
    // The same ID for anything else, and an icon that is not there any more.
    for (seed, role, from, to, request) in [
        ("bob", "low", None, Some("two"), "b-1"),
        ("bob", "low", None, Some("🛡️"), "b-1"),
        ("bob", "low", Some("one"), Some("one"), "b-1"),
        ("ann", "high", None, Some("one"), "b-1"),
        ("ann", "low", None, Some("one"), "b-1"),
        // Only the role differs.
        ("ann", "low", None, Some("high"), "a-1"),
        ("bob", "low", None, Some("two"), "b-2"),
        ("bob", "low", None, None, "b-2"),
        ("bob", "low", Some("🛡️"), Some("two"), "b-2"),
    ] {
        port.reject(set(seed, role, from, to, request), "conflict");
    }
    let same = set("bob", "low", Some("one"), Some("one"), "b-2");
    assert_eq!(port.send(same), done(Some("one"), false, false));
    assert_eq!(written(&db), [2, 2]);

    // A role has a picture or an emoji, and an emoji has one spelling.
    let emoji = set("bob", "low", Some("one"), Some("🛡"), "b-3");
    assert_eq!(port.send(emoji.clone()), done(Some("🛡️"), true, false));
    assert_eq!(port.send(emoji), done(Some("🛡️"), true, true));
    let other_emoji = set("bob", "low", Some("one"), Some("🎉"), "b-3");
    port.reject(other_emoji, "conflict");
    seen(&mut other, "cat-2", "low", Some("🛡️"));
    let row = icons(&db).find_one(doc! {"_id.role":"low"}).run().checked();
    let row = row.unwrap();
    assert_eq!((row.len(), row.get_str("emoji")), (3, Ok("🛡️")));
    let log = json!({"op":"audit_log","session":hash("ann"),"limit":50,"action":31});
    let entries = port.send(log)["entries"].clone();
    assert_eq!(entries[0]["actor"], member("bob"));
    assert_eq!(entries[0]["target"], "low");
    assert_eq!(
        entries[0]["changes"],
        json!([{"key":"icon_hash","old":shown("one")},{"key":"unicode_emoji","new":"🛡️"}])
    );

    // A timed-out member may look and not change.
    ok(&mut port, apply_timeout("ann", &member("bob"), 1, 600, "t"));
    port.reject(set("bob", "low", Some("🛡️"), None, "b-4"), "denied");
    seen(&mut port, "bob", "low", Some("🛡️"));

    drop((port, other, db));
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    for name in ["ann", "cat"] {
        let again = proof(&member(name), &format!("{name}-3"), None);
        assert_eq!(port.send(again)["active"], true);
    }
    seen(&mut port, "cat-3", "low", Some("🛡️"));
    let again = set("ann-3", "high", None, Some("high"), "a-1");
    assert_eq!(port.send(again), done(Some("high"), true, true));
    let back = set("ann-3", "low", Some("🛡️"), Some("two"), "a-2");
    assert_eq!(port.send(back), done(Some("two"), true, false));
    let remove = set("ann-3", "low", Some("two"), None, "a-3");
    assert_eq!(port.send(remove.clone()), done(None, true, false));
    assert_eq!(port.send(remove), done(None, true, true));
    let none = set("ann-3", "low", None, None, "a-4");
    assert_eq!(port.send(none), done(None, false, false));
    seen(&mut port, "cat-3", "low", None);
    seen(&mut port, "cat-3", "high", Some("high"));
    assert_eq!(count(&db, "role_icons", doc! {}), 1);
    assert_eq!(written(&db), [5, 5]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn each_format_comes_back_as_it_was_sent_and_the_largest_one_fits() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let mut largest = bytes("");
    largest.resize(256 * 1024, 7);
    let mut from = Value::Null;
    for (n, (kind, bytes)) in [
        ("image/png", largest.clone()),
        (
            "image/jpeg",
            b"\xff\xd8\xff\xc0\0\x11\x08\0\x40\0\x40".to_vec(),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let mut request = set("ann", "low", None, Some("x"), &format!("f-{n}"));
        request["from"] = from;
        request["image"] = json!({"type":kind,"data":STANDARD.encode(&bytes)});
        let reply = ok(&mut port, request);
        from = json!(sha256(&bytes)[..32]);
        assert_eq!(reply["icon"], from);
        let icon = json!({"hash":from,"type":kind,"data":STANDARD.encode(&bytes)});
        assert_eq!(port.send(get("cat", "low"))["icon"], icon);
    }
    largest.push(7);
    let mut request = set("ann", "low", None, Some("x"), "large");
    request["from"] = from;
    let mut mislabelled = request.clone();
    request["image"]["data"] = json!(STANDARD.encode(&largest));
    mislabelled["image"]["type"] = json!("image/jpeg");
    let mut both = request.clone();
    both["image"] = set("ann", "low", None, Some("x"), "")["image"].clone();
    both["emoji"] = json!("🎉");
    for bad in [request, mislabelled, both] {
        port.reject(bad, "invalid");
    }
}

/// Gateways refuse fields that they do not know, so only one that asks gets
/// them, and for the others not even a digest changes.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_a_caller_that_asks_sees_icons_in_the_lists() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let plain = ["directory", "discord_guild"].map(|op| asked(op, "cat", false));
    let asking = ["directory", "discord_guild"].map(|op| asked(op, "cat", true));
    let read = |port: &mut Port, requests: &[Value; 2]| requests.clone().map(|r| ok(port, r));
    let before = (read(&mut port, &plain), read(&mut port, &asking));
    ok(&mut port, set("ann", "low", None, Some("one"), "1"));
    assert_eq!(read(&mut port, &plain), before.0);
    let after = read(&mut port, &asking);
    let digest = |replies: &[Value; 2]| {
        [
            replies[0]["digests"].as_str().unwrap()[..16].to_owned(),
            replies[1]["guild"]["intercord_snapshot"].to_string(),
        ]
    };
    for (old, new) in digest(&before.1).into_iter().zip(digest(&after)) {
        assert_ne!(old, new);
    }
    // Someone who holds the digests from before gets the head again.
    let mut known = asking[0].clone();
    known["known"] = before.1[0]["digests"].clone();
    assert!(ok(&mut port, known.clone())["head"].is_object());
    known["known"] = after[0]["digests"].clone();
    assert_eq!(ok(&mut port, known)["unchanged"], true);
    for reply in &before.0 {
        let text = reply.to_string();
        assert!(!text.contains("emoji"), "{text}");
    }
    let roles = before.0[1]["guild"]["roles"].as_array().unwrap();
    assert!(roles.iter().all(|role| role.get("icon").is_none()));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_icon_goes_with_its_role_in_one_community() {
    let fixture = Fixture::create();
    assert!(fixture.open(SECOND, "Second"));
    let db = fixture.database();
    let mut port = start(&fixture);
    let mut second = start_second(&fixture);
    let joined = second.send(proof(&member("ann"), "ann-2", Some(0)));
    assert_eq!(joined["revision"], 1);
    ok(&mut second, replace("ann-2", 0, &["low", "mid"], 0));
    second.reject(set("ann", "high", None, Some("one"), "r"), "unauthorized");
    for role in ["low", "mid", "high"] {
        ok(&mut port, set("ann", role, None, Some("one"), role));
    }
    assert_eq!(second.send(get("ann-2", "high"))["icon"], json!(null));
    ok(&mut second, set("ann-2", "high", None, Some("one"), "high"));

    // One role by its command, and one by the owner's replacement of them all.
    ok(&mut port, delete("ann", "low", "d-1"));
    port.reject(set("ann", "low", Some("one"), None, "late"), "denied");
    // What was done before the role went still has its answer.
    let earlier = set("ann", "low", None, Some("one"), "low");
    assert_eq!(port.send(earlier), done(Some("one"), true, true));
    let left = |db: &Database| {
        let rows = icons(db).find(doc! {}).run().checked();
        let mut found = BTreeMap::<_, Vec<_>>::new();
        for row in rows {
            let key = row.checked().get_document("_id").unwrap().clone();
            let community = key.get_str("community").unwrap().to_owned();
            let role = key.get_str("role").unwrap().to_owned();
            found.entry(community).or_default().push(role);
        }
        found.values_mut().for_each(|roles| roles.sort_unstable());
        found
    };
    let expected = |ours: &[&str]| {
        let named = |roles: &[&str]| roles.iter().map(|&role| role.to_owned()).collect();
        BTreeMap::from([
            (COMMUNITY.to_owned(), named(ours)),
            (SECOND.to_owned(), named(&["high"])),
        ])
    };
    assert_eq!(left(&db), expected(&["high", "mid"]));
    ok(&mut port, replace("ann", 2, &["low", "high"], MANAGE_ROLES));
    assert_eq!(left(&db), expected(&["mid"]));
    // A role that gets the same ID starts without an icon.
    ok(&mut port, replace("ann", 3, &[], MANAGE_ROLES));
    seen(&mut port, "cat", "high", None);
    seen(&mut port, "cat", "mid", Some("one"));
    let whole = second.send(get("ann-2", "high"));
    assert_eq!(whole["icon"]["hash"], shown("one"));
}

/// The right or the role goes away on another worker after this one has seen it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_or_role_that_is_lost_meanwhile_does_not_count() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let mut other = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(other.send(again)["active"], true);
    for (seed, role, change) in [
        ("bob", "low", replace("ann-2", 1, &[], CONNECT)),
        ("ann", "high", delete("ann-2", "high", "gone")),
    ] {
        let request = set(seed, role, None, Some("late"), role);
        let reply = during(&fixture, "find", "role_icons", &mut port, request, || {
            ok(&mut other, change);
        });
        assert_eq!(reply["error"], "denied", "{role}: {reply}");
        assert_eq!(count(&db, "role_icons", doc! {}), 0);
    }
    assert_eq!(written(&db), [0, 0]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn of_two_changes_at_once_one_wins_and_changes_are_limited() {
    let fixture = Fixture::create();
    let admin = server_admin(&fixture);
    let mut left = start(&fixture);
    let mut right = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(right.send(again)["active"], true);
    let mut race = |first, second| {
        let (first, second, met) =
            while_committing(&admin, (&mut left, first), (&mut right, second));
        assert!(met, "the two did not overlap");
        (first, second)
    };
    let (first, second) = race(
        set("ann", "low", None, Some("one"), "1"),
        set("ann-2", "low", None, Some("🎉"), "2"),
    );
    assert_eq!(first, done(Some("one"), true, false));
    assert_eq!(second["error"], "conflict");
    // One request that reaches both workers counts once.
    let same = |seed| set(seed, "low", Some("one"), Some("🎉"), "3");
    let (first, second) = race(same("ann"), same("ann-2"));
    assert_eq!(first, done(Some("🎉"), true, false));
    assert_eq!(second, done(Some("🎉"), true, true));
    assert_eq!(written(&fixture.database()), [2, 2]);

    // At most ten in ten seconds, for all roles together. The two above may be
    // older than that.
    let (mut limited, mut now) = (0, None);
    for n in 0..12 {
        let next = now.is_none().then_some("🎉");
        let reply = left.send(set("ann", "high", now, next, &format!("limit-{n}")));
        if rate_limited(&reply).is_some() {
            limited += 1;
        } else {
            assert_eq!(reply, done(next, true, false));
            now = next;
        }
    }
    assert!((2..=4).contains(&limited), "{limited}");
}

/// The exit code and the lines of `--verify`.
#[track_caller]
fn verified(fixture: &Fixture, code: i32, line: &str) {
    let output = command(fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(output.stdout).unwrap();
    assert_eq!(output.status.code(), Some(code), "{report}");
    assert!(report.contains(line), "expected {line}\n{report}");
    assert!(line != "No problems found." || !report.contains("icon"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_damaged_icon_is_found_and_can_be_replaced() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    ok(&mut port, set("ann", "low", None, Some("🎉"), "1"));
    ok(&mut port, set("ann", "low", Some("🎉"), Some("two"), "2"));
    ok(&mut port, set("ann", "high", None, Some("three"), "3"));
    // Its receipts stay when the role goes, and say nothing is missing.
    ok(&mut port, delete("ann", "high", "4"));
    verified(&fixture, 0, "No problems found.");
    let row = icons(&db).find_one(doc! {}).run().checked().unwrap();
    let put = |row: &Document| {
        icons(&db).delete_many(doc! {}).run().checked();
        icons(&db).insert_one(row).run().checked();
    };
    let changed = |field: &str, value: mongodb::bson::Bson| {
        let mut changed = row.clone();
        changed.insert(field, value);
        changed
    };
    let binary = |bytes| Binary {
        subtype: BinarySubtype::Generic,
        bytes,
    };

    // Other content. The list still names the icon, and the picture is refused.
    put(&changed("data", binary(bytes("owt")).into()));
    let problem = "PROBLEM role_icons: an icon whose content changed: 1";
    verified(&fixture, 1, problem);
    port.reject(get("cat", "low"), "unavailable");
    listed(&mut port, "cat", "low", Some("two"));
    // An icon that no receipt names, and a replaced one without its receipt.
    let emoji = doc! {"_id":row.get_document("_id").unwrap(), "emoji":"🛡️",
    "changedAt":DateTime::now()};
    put(&emoji);
    let missing = "PROBLEM audit: changes of role icons that are missing: 1";
    verified(&fixture, 1, missing);
    put(&row);
    let audit = db.collection::<Document>("audit");
    let first = doc! {"event":"role_icon_changed","after":"🎉"};
    let receipt = audit.find_one_and_delete(first).run().checked().unwrap();
    let unset = "Note audit: a replaced role icon that no change set: 1";
    verified(&fixture, 0, unset);
    audit.insert_one(receipt).run().checked();
    verified(&fixture, 0, "No problems found.");
    // Deleted by hand, and left by a worker that does not know icons.
    icons(&db).delete_many(doc! {}).run().checked();
    let last = "Note role_icons: not the icon of the last change";
    verified(&fixture, 0, last);
    seen(&mut port, "cat", "low", None);
    put(&row);
    let mut left = row.clone();
    let key = left.get_document_mut("_id").unwrap();
    key.insert("role", "high");
    left.insert("sha256", sha256(&bytes("three")));
    left.insert("data", binary(bytes("three")));
    icons(&db).insert_one(&left).run().checked();
    let older = "Note role_icons: icons that an older worker left when it deleted their role: 1";
    verified(&fixture, 0, older);
    assert_eq!(
        port.send(get("cat", "high")),
        json!({"ok":true,"icon":null})
    );
    // A new role with the same ID does not get it.
    ok(&mut port, replace("ann", 2, &[], MANAGE_ROLES));
    seen(&mut port, "cat", "high", None);
    seen(&mut port, "cat", "low", Some("two"));
    assert_eq!(count(&db, "role_icons", doc! {"_id.role":"high"}), 0);
    ok(&mut port, delete("ann", "high", "5"));

    // A row that cannot be read does not close the community.
    let unreadable = "PROBLEM role_icons: rows that the worker cannot read: 1";
    for odd in [
        changed("extra", 1.into()),
        changed("emoji", "🎉".into()),
        changed("type", "image/gif".into()),
    ] {
        put(&odd);
        verified(&fixture, 1, unreadable);
        listed(&mut port, "cat", "low", None);
        port.reject(get("cat", "low"), "unavailable");
    }
    let remove = set("ann", "low", None, None, "clean");
    assert_eq!(port.send(remove), done(None, true, false));
    assert_eq!(count(&db, "role_icons", doc! {}), 0);
    put(&changed("extra", 1.into()));
    let repair = set("ann", "low", None, Some("four"), "repair");
    assert_eq!(port.send(repair), done(Some("four"), true, false));
    seen(&mut port, "cat", "low", Some("four"));
    verified(&fixture, 0, "No problems found.");
}
