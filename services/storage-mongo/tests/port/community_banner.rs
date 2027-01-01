//! The banner, with the real worker. Its changes share their code with the picture.
use super::{
    community_icon::{bytes, member, shown, start, verified},
    community_settings::everyone,
    invites::during,
    *,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};

const VIEW: u64 = 68_608;
const MANAGE: u64 = VIEW | 1 << 5;

/// From one banner to another. Each is named by its words.
pub fn set(seed: &str, from: Option<&str>, to: Option<&str>, request: &str) -> Value {
    let mut set = community_icon::set(seed, from, to, request);
    set["op"] = json!("banner_set");
    set
}

fn done(banner: Option<&str>, changed: bool, retry: bool) -> Value {
    json!({"ok":true,"banner":banner.map(shown),"changed":changed,"retry":retry})
}

/// What a member gets: the picture, and its hash in every list that is asked for it.
#[track_caller]
fn seen(port: &mut Port, seed: &str, words: Option<&str>) {
    let get = json!({"op":"banner_get","session":hash(seed)});
    let banner = words.map(|words| {
        json!({"hash":shown(words),"type":"image/png","width":2,"height":3,
            "data":STANDARD.encode(bytes(words))})
    });
    assert_eq!(port.send(get), json!({"ok":true,"banner":banner}));
    for (mut list, place) in [
        (
            json!({"op":"directory","session":hash(seed)}),
            "/head/banner",
        ),
        (discord_guild::request(seed, COMMUNITY), "/guild/banner"),
    ] {
        let plain = port.send(list.clone());
        assert!(plain["ok"] == true && plain.pointer(place).is_none());
        list["banner"] = json!(true);
        let asked = port.send(list);
        assert_eq!(asked.pointer(place), Some(&json!(words.map(shown))));
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_banner_follows_the_rights_and_is_for_members() {
    let mut fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob"], VIEW);
    seen(&mut port, "bob", None);
    port.reject(set("bob", None, Some("one"), "b-1"), "denied");
    port.reject(set("nobody", None, Some("one"), "b-1"), "unauthorized");
    assert_eq!(port.send(everyone("ann", 1, MANAGE))["ok"], true);
    let first = set("bob", None, Some("one"), "b-1");
    assert_eq!(port.send(first.clone()), done(Some("one"), true, false));
    assert_eq!(port.send(first), done(Some("one"), true, true));
    port.reject(set("bob", None, Some("two"), "b-2"), "conflict");
    let same = set("bob", Some("one"), Some("one"), "b-2");
    assert_eq!(port.send(same), done(Some("one"), false, false));
    for name in ["ann", "bob"] {
        seen(&mut port, name, Some("one"));
    }
    let editable = json!({"op":"editable_settings","session":hash("bob")});
    assert!(port.send(editable.clone()).get("banner").is_none());
    let mut asked = editable;
    asked["guild"] = discord_guild::request("bob", COMMUNITY)["guild"].clone();
    assert_eq!(port.send(asked.clone())["banner"], shown("one"));
    asked["guild"] = json!("1");
    port.reject(asked, "not_found");

    // It is not the picture beside the name, and no stranger gets either of them.
    assert_eq!(
        port.send(json!({"op":"icon_get"})),
        json!({"ok":true,"icon":null})
    );
    let settings = port.send(json!({"op":"settings"}));
    assert!(!settings.to_string().contains(&shown("one")));
    let get = |seed: &str| json!({"op":"banner_get","session":hash(seed)});
    port.reject(get("nobody"), "unauthorized");
    port.reject(json!({"op":"banner_get"}), "invalid");

    // Timed out, one still sees it, and changes nothing.
    let timeout = apply_timeout("ann", &member("bob"), 1, 600, "t");
    assert_eq!(port.send(timeout)["ok"], true);
    port.reject(set("bob", Some("one"), None, "b-3"), "denied");
    seen(&mut port, "bob", Some("one"));
    assert_eq!(port.send(kick("ann", &member("bob"), 1, "k"))["ok"], true);
    port.reject(get("bob"), "unauthorized: kicked");

    let gone = set("ann", Some("one"), None, "a-1");
    assert_eq!(port.send(gone), done(None, true, false));
    seen(&mut port, "ann", None);
    let log = json!({"op":"audit_log","session":hash("ann"),"limit":50,"action":1});
    let entries = port.send(log)["entries"].clone();
    let changes: Vec<_> = entries
        .as_array()
        .unwrap()
        .iter()
        .map(|one| &one["changes"])
        .collect();
    assert_eq!(
        changes,
        [
            &json!([{"key":"banner_hash","old":shown("one")}]),
            &json!([{"key":"banner_hash","new":shown("one")}]),
        ]
    );
    let last = set("ann", None, Some("two"), "a-2");
    assert_eq!(port.send(last), done(Some("two"), true, false));
    drop(port);
    fixture.stop();
    fixture.start();
    let mut port = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(port.send(again)["active"], true);
    seen(&mut port, "ann-2", Some("two"));
}

/// At most ten changes in ten seconds, as for the picture beside the name.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_member_changes_the_banner_at_most_ten_times_in_ten_seconds() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann"], VIEW);
    let (mut now, mut limited) = (None, 0);
    for n in 0..14 {
        let next = now.is_none().then_some("one");
        let reply = port.send(set("ann", now, next, &format!("limit-{n}")));
        if rate_limited(&reply).is_some() {
            limited += 1;
        } else {
            assert_eq!(reply, done(next, true, false));
            now = next;
        }
    }
    assert!((4..=6).contains(&limited), "{limited}");
    seen(&mut port, "ann", now);
}

/// The right goes away on another worker after this one has seen it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_to_the_banner_that_is_lost_meanwhile_does_not_count() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["ann", "bob"], MANAGE);
    let mut other = Port::start(&fixture);
    let again = proof(&member("ann"), "ann-2", None);
    assert_eq!(other.send(again)["active"], true);
    let late = set("bob", None, Some("one"), "b-1");
    let less = everyone("ann-2", 1, VIEW);
    let lose = || assert_eq!(other.send(less)["ok"], true);
    let reply = during(&fixture, "find", "community_banners", &mut port, late, lose);
    assert_eq!(reply["error"], "denied", "{reply}");
    seen(&mut port, "ann", None);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_damaged_banner_is_found_and_can_be_replaced() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture, &["ann"], VIEW);
    assert_eq!(
        port.send(set("ann", None, Some("one"), "1")),
        done(Some("one"), true, false)
    );
    verified(&fixture, 0, "No problems found.");
    let rows = db.collection::<Document>("community_banners");
    let data = Binary {
        subtype: BinarySubtype::Generic,
        bytes: bytes("two"),
    };
    let changed = rows.update_one(doc! {}, doc! {"$set":{"data":data}});
    assert_eq!(changed.run().checked().modified_count, 1);
    let problem = "PROBLEM community_banners: a banner whose content changed: 1";
    verified(&fixture, 1, problem);
    port.reject(
        json!({"op":"banner_get","session":hash("ann")}),
        "unavailable",
    );
    // The community stays open, and the next banner replaces it.
    let next = set("ann", Some("one"), Some("two"), "2");
    assert_eq!(port.send(next), done(Some("two"), true, false));
    seen(&mut port, "ann", Some("two"));
    verified(&fixture, 0, "No problems found.");
    let lost = rows.delete_many(doc! {}).run().checked();
    assert_eq!(lost.deleted_count, 1);
    let note = "Note community_banners: not the picture of the last change";
    verified(&fixture, 0, note);
}
