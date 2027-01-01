//! Changing the community's picture, with the real worker.
use super::{
    community_settings::everyone,
    invites::during,
    two_communities::{start_second, SECOND},
    *,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};

pub fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

/// The header of a PNG and then these words, which nobody decodes.
pub fn bytes(words: &str) -> Vec<u8> {
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR\0\0\0\x02\0\0\0\x03".to_vec();
    png.extend(words.as_bytes());
    png
}

fn sha256(words: &str) -> String {
    hex::encode(Sha256::digest(bytes(words)))
}

pub fn shown(words: &str) -> String {
    sha256(words)[..32].to_owned()
}

/// From one picture to another. Each is named by its words.
pub fn set(seed: &str, from: Option<&str>, to: Option<&str>, request: &str) -> Value {
    let image = to.map(|words| {
        json!({"type":"image/png","width":2,"height":3,"data":STANDARD.encode(bytes(words))})
    });
    json!({"op":"icon_set","session":hash(seed),"request_id":request,"from":from.map(shown),
        "source":to.map(hash),"image":image})
}

fn done(icon: Option<&str>, changed: bool, retry: bool) -> Value {
    json!({"ok":true,"icon":icon.map(shown),"changed":changed,"retry":retry})
}

/// What anyone can read without a session, on both public commands.
#[track_caller]
fn seen(port: &mut Port, words: Option<&str>) {
    let icon = words.map(|words| {
        json!({"hash":shown(words),"type":"image/png","width":2,"height":3,
            "data":STANDARD.encode(bytes(words))})
    });
    let found = port.send(json!({"op":"icon_get"}));
    assert_eq!(found, json!({"ok":true,"icon":icon}));
    let hash = port.send(json!({"op":"settings"}))["icon"].clone();
    assert_eq!(hash, json!(words.map(shown)));
}

fn count(db: &Database, collection: &str, filter: Document) -> u64 {
    let rows = db.collection::<Document>(collection);
    rows.count_documents(filter).run().checked()
}

/// How many receipts and how many entries of the audit log there are.
fn written(db: &Database) -> [u64; 2] {
    [
        count(db, "audit", doc! {"event":"icon_changed"}),
        count(db, "audit_log", doc! {"changes.key":"icon_hash"}),
    ]
}

/// Ann owns the community, and `bits` are everybody's permissions.
pub fn start(fixture: &Fixture, members: &[&str], bits: u64) -> Port {
    let mut port = Port::start(fixture);
    for name in members {
        assert_eq!(
            port.send(proof(&member(name), name, Some(0)))["revision"],
            1
        );
    }
    assert_eq!(port.send(everyone("ann", 0, bits))["ok"], true);
    port
}

const VIEW: u64 = 68_608;
const MANAGE: u64 = VIEW | 1 << 5;

fn transfer(target: &str) -> Value {
    json!({"op":"transfer_ownership","session":hash("ann"),"target":member(target),
        "target_generation":1,"revision":0})
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_picture_follows_the_rights_and_survives_a_crash() {
    let mut fixture = Fixture::create();
    let db = fixture.database();
    // As in a community from before this version.
    db.collection::<Document>("community_icons")
        .drop()
        .run()
        .checked();
    let mut port = start(&fixture, &["ann", "bob"], VIEW);
    let mut other = Port::start(&fixture);
    seen(&mut other, None);
    port.reject(set("bob", None, Some("bob"), "b-1"), "denied");
    other.reject(set("nobody", None, Some("x"), "x"), "unauthorized");
    assert_eq!(count(&db, "community_icons", doc! {}), 0);

    let first = set("ann", None, Some("one"), "a-1");
    assert_eq!(port.send(first.clone()), done(Some("one"), true, false));
    seen(&mut other, Some("one"));
    // A repeated request, also if a newer thumbnail service made other bytes.
    assert_eq!(port.send(first.clone()), done(Some("one"), true, true));
    let mut remade = first.clone();
    remade["image"] = set("ann", None, Some("remade"), "")["image"].clone();
    assert_eq!(port.send(remade), done(Some("one"), true, true));
    // The same ID for another upload or from another picture, and an old page.
    port.reject(set("ann", None, Some("two"), "a-1"), "conflict");
    port.reject(set("ann", Some("one"), Some("one"), "a-1"), "conflict");
    port.reject(set("ann", None, Some("two"), "a-2"), "conflict");
    port.reject(set("ann", None, None, "a-2"), "conflict");
    port.reject(set("ann", Some("two"), Some("two"), "a-2"), "conflict");
    // The same picture again writes nothing.
    let same = set("ann", Some("one"), Some("one"), "a-2");
    assert_eq!(port.send(same), done(Some("one"), false, false));
    seen(&mut other, Some("one"));
    assert_eq!(written(&db), [1, 1]);

    // `MANAGE_GUILD` is enough, until a timeout takes it away. Nobody else can
    // repeat Ann's request.
    assert_eq!(port.send(everyone("ann", 1, MANAGE))["ok"], true);
    let two = set("bob", Some("one"), Some("two"), "b-2");
    assert_eq!(port.send(two), done(Some("two"), true, false));
    let mut stolen = first.clone();
    stolen["session"] = json!(hash("bob"));
    port.reject(stolen, "conflict");
    let timeout = apply_timeout("ann", &member("bob"), 1, 600, "t");
    assert_eq!(port.send(timeout)["ok"], true);
    port.reject(set("bob", Some("two"), None, "b-3"), "denied");
    let log = json!({"op":"audit_log","session":hash("ann"),"limit":50,"action":1});
    let entries = port.send(log)["entries"].clone();
    let change = |old: Option<&str>, new: &str| {
        let mut change = json!({"key":"icon_hash","new":shown(new)});
        if let Some(old) = old {
            change["old"] = json!(shown(old));
        }
        json!([change])
    };
    assert_eq!(entries[0]["actor"], member("bob"));
    assert_eq!(entries[0]["changes"], change(Some("one"), "two"));
    assert_eq!(entries[1]["changes"], change(None, "one"));
    assert_eq!(entries.as_array().unwrap().len(), 2);

    // A transfer keeps the picture and takes the right from the former owner.
    let end = json!({"op":"remove_timeout","session":hash("ann"),"target":member("bob"),
        "target_generation":1,"request_id":"end"});
    let consent = json!({"op":"consent_ownership","session":hash("bob"),"revision":0});
    for request in [end, everyone("ann", 2, VIEW), consent, transfer("bob")] {
        assert_eq!(port.send(request)["ok"], true);
    }
    seen(&mut other, Some("two"));
    port.reject(set("ann", Some("two"), None, "a-3"), "denied");
    port.reject(first, "denied");
    let three = set("bob", Some("two"), Some("three"), "b-4");
    assert_eq!(port.send(three), done(Some("three"), true, false));
    assert_eq!(count(&db, "community_icons", doc! {}), 1);

    drop((port, other, db));
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    seen(&mut port, Some("three"));
    assert_eq!(
        port.send(proof(&member("bob"), "bob-2", None))["active"],
        true
    );
    let three = set("bob-2", Some("two"), Some("three"), "b-4");
    assert_eq!(port.send(three), done(Some("three"), true, true));
    let remove = set("bob-2", Some("three"), None, "b-5");
    assert_eq!(port.send(remove.clone()), done(None, true, false));
    assert_eq!(port.send(remove), done(None, true, true));
    let none = set("bob-2", None, None, "b-6");
    assert_eq!(port.send(none), done(None, false, false));
    seen(&mut port, None);
    assert_eq!(count(&db, "community_icons", doc! {}), 0);
    assert_eq!(written(&db), [4, 4]);
}

/// The right goes away on another worker after this one has seen it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_that_is_lost_meanwhile_does_not_count() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob", "cat", "dan"], MANAGE);
    let mut other = Port::start(&fixture);
    for name in ["ann", "dan"] {
        let again = proof(&member(name), &format!("{name}-2"), None);
        assert_eq!(other.send(again)["active"], true);
    }
    let consent = json!({"op":"consent_ownership","session":hash("dan-2"),"revision":0});
    assert_eq!(other.send(consent)["ok"], true);
    let mut handover = transfer("dan");
    handover["session"] = json!(hash("ann-2"));
    for (name, change, error) in [
        ("bob", kick("ann-2", &member("bob"), 1, "k"), "unauthorized"),
        (
            "cat",
            apply_timeout("ann-2", &member("cat"), 1, 60, "t"),
            "denied",
        ),
        // Without the role, only the ownership allows it.
        ("ann", everyone("ann-2", 1, VIEW), ""),
        ("ann", handover, "denied"),
    ] {
        let from = error.is_empty().then_some("kept");
        let request = set(
            name,
            None,
            from.or(Some("late")),
            &hash(&change.to_string()),
        );
        let reply = during(
            &fixture,
            "find",
            "community_icons",
            &mut port,
            request,
            || {
                assert_eq!(other.send(change)["ok"], true);
            },
        );
        if error.is_empty() {
            assert_eq!(reply, done(from, true, false));
            let remove = set("ann", from, None, "undo");
            assert_eq!(port.send(remove)["ok"], true);
        } else {
            assert_eq!(reply["error"], error, "{name}");
        }
        seen(&mut other, None);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn of_two_changes_at_once_one_wins() {
    let fixture = Fixture::create();
    let admin = server_admin(&fixture);
    let mut left = start(&fixture, &["ann"], VIEW);
    let mut right = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(right.send(again)["active"], true);
    let race = |left: &mut Port, right: &mut Port, first, second| {
        let (first, second, met) = while_committing(&admin, (left, first), (right, second));
        assert!(met, "the two did not overlap");
        (first, second)
    };
    let (first, second) = race(
        &mut left,
        &mut right,
        set("ann", None, Some("one"), "1"),
        set("ann-2", None, Some("two"), "2"),
    );
    assert_eq!(first, done(Some("one"), true, false));
    assert_eq!(second["error"], "conflict");
    // One request that reaches both workers counts once.
    let same = |seed| set(seed, Some("one"), Some("two"), "3");
    let (first, second) = race(&mut left, &mut right, same("ann"), same("ann-2"));
    assert_eq!(first, done(Some("two"), true, false));
    assert_eq!(second, done(Some("two"), true, true));
    // The name and the picture do not get in each other's way.
    let shown = "A community for classic games, hardware and high scores.";
    let rename = json!({"op":"update_settings","session":hash("ann-2"),"revision":0,
        "from":{"name":"Retro Games","description":shown,"direct":true},
        "name":"Arcade","description":shown,"direct":true,"request_id":"name"});
    let (first, second) = race(
        &mut left,
        &mut right,
        set("ann", Some("two"), Some("three"), "4"),
        rename,
    );
    assert_eq!((&first["ok"], &second["ok"]), (&json!(true), &json!(true)));
    seen(&mut right, Some("three"));
    assert_eq!(right.send(json!({"op":"settings"}))["name"], "Arcade");

    // At most ten in ten seconds. The three above may be older than that.
    let mut limited = 0;
    let mut now = Some("three");
    for n in 0..12 {
        let next = now.is_none().then_some("three");
        let request = set("ann", now, next, &format!("limit-{n}"));
        let reply = left.send(request);
        if rate_limited(&reply).is_some() {
            limited += 1;
        } else {
            assert_eq!(reply, done(next, true, false));
            now = next;
        }
    }
    assert!((2..=5).contains(&limited), "{limited}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_picture_belongs_to_one_community() {
    let fixture = Fixture::create();
    assert!(fixture.open(SECOND, "Second"));
    let mut one = start(&fixture, &["ann"], VIEW);
    let mut two = start_second(&fixture);
    let join = proof(&member("ann"), "ann-2", Some(0));
    assert_eq!(two.send(join)["revision"], 1);
    two.reject(set("ann", None, Some("both"), "r"), "unauthorized");
    for (port, seed) in [(&mut one, "ann"), (&mut two, "ann-2")] {
        seen(port, None);
        let reply = port.send(set(seed, None, Some("both"), "r"));
        assert_eq!(reply, done(Some("both"), true, false));
    }
    let remove = set("ann", Some("both"), None, "s");
    assert_eq!(one.send(remove), done(None, true, false));
    seen(&mut one, None);
    seen(&mut two, Some("both"));
}

/// The exit code and the lines of `--verify` about pictures and their receipts.
#[track_caller]
pub fn verified(fixture: &Fixture, code: i32, line: &str) {
    let output = command(fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(output.stdout).unwrap();
    assert_eq!(output.status.code(), Some(code), "{report}");
    assert!(report.contains(line), "expected {line}\n{report}");
    assert!(line != "No problems found." || !report.contains("Note community_icons"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_damaged_picture_is_found_and_can_be_replaced() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture, &["ann"], VIEW);
    for (from, to) in [(None, Some("one")), (Some("one"), Some("two"))] {
        let reply = port.send(set("ann", from, to, to.unwrap()));
        assert_eq!(reply["ok"], true, "{reply}");
    }
    verified(&fixture, 0, "No problems found.");
    let icons = db.collection::<Document>("community_icons");
    let row = icons.find_one(doc! {}).run().checked().unwrap();
    let put = |row: &Document| {
        icons.delete_many(doc! {}).run().checked();
        icons.insert_one(row).run().checked();
    };
    let data = |bytes| Binary {
        subtype: BinarySubtype::Generic,
        bytes,
    };
    // Other content, and another side: neither is what was saved.
    for (field, value) in [("data", data(bytes("owt")).into()), ("width", 4.into())] {
        let mut changed = row.clone();
        changed.insert(field, mongodb::bson::Bson::clone(&value));
        put(&changed);
        let problem = "PROBLEM community_icons: a picture whose content changed: 1";
        verified(&fixture, 1, problem);
        port.reject(json!({"op":"icon_get"}), "unavailable");
    }
    // A picture that no receipt names, and a replaced one without its receipt.
    // The second one is gone, so it is only a note.
    let mut unknown = row.clone();
    unknown.insert("sha256", sha256("three"));
    unknown.insert("data", data(bytes("three")));
    put(&unknown);
    let missing = "PROBLEM audit: changes of the picture that are missing: 1";
    verified(&fixture, 1, missing);
    put(&row);
    let audit = db.collection::<Document>("audit");
    let first = doc! {"event":"icon_changed","before":null};
    let receipt = audit.find_one_and_delete(first).run().checked().unwrap();
    let unset = "Note audit: a replaced picture that no change set: 1";
    verified(&fixture, 0, unset);
    audit.insert_one(receipt).run().checked();
    verified(&fixture, 0, "No problems found.");
    // An operator may delete the row.
    icons.delete_many(doc! {}).run().checked();
    verified(
        &fixture,
        0,
        "Note community_icons: not the picture of the last",
    );
    seen(&mut port, None);

    // A row that cannot be read does not close the community.
    let mut odd = row.clone();
    odd.insert("extra", 1);
    put(&odd);
    let unreadable = "PROBLEM community_icons: rows that the worker cannot read: 1";
    verified(&fixture, 1, unreadable);
    let settings = port.send(json!({"op":"settings"}));
    assert_eq!(settings["ok"], true, "{settings}");
    assert_eq!(settings["icon"], json!(null));
    let remove = set("ann", None, None, "clean");
    assert_eq!(port.send(remove), done(None, true, false));
    assert_eq!(count(&db, "community_icons", doc! {}), 0);
    put(&odd);
    let repair = set("ann", None, Some("three"), "repair");
    assert_eq!(port.send(repair), done(Some("three"), true, false));
    seen(&mut port, Some("three"));
    verified(&fixture, 0, "No problems found.");

    // The next changes replace a damaged hash. They name it as the picture
    // before, which must not count as damage for ever.
    let changed = doc! {"$set":{"sha256":sha256("four")}};
    icons.update_one(doc! {}, changed).run().checked();
    verified(&fixture, 1, missing);
    let remove = set("ann", Some("four"), None, "remove-four");
    assert_eq!(port.send(remove), done(None, true, false));
    verified(&fixture, 0, unset);
    let again = set("ann", None, Some("one"), "again");
    assert_eq!(port.send(again), done(Some("one"), true, false));
    seen(&mut port, Some("one"));
    verified(&fixture, 0, unset);
    // That note does not hide a later loss.
    icons.delete_many(doc! {}).run().checked();
    verified(
        &fixture,
        0,
        "Note community_icons: not the picture of the last",
    );
}
