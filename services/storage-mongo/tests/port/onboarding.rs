//! The questions for new members: rights, limits, what is left out, repeats and
//! two changes at once.
use super::message_reactions::while_reading;
use super::{discord_guild::id as guild, discord_history::scoped_id, *};

const VIEW: u64 = 68_608;
const MANAGE_GUILD: u64 = 1 << 5;
const MANAGE_ROLES: u64 = 1 << 28;
/// Ann may change the questions. Gil and Rob hold one of the two rights each.
pub const MEMBERS: [(&str, &str); 6] = [
    ("owner", ""),
    ("ann", "editor"),
    ("gil", "guild"),
    ("rob", "roles"),
    ("adam", "admin"),
    ("bob", ""),
];
/// Seven channels, and everybody can write in five of them.
pub const OPEN: [&str; 7] = ["general", "one", "two", "three", "help", "news", "talk"];
const CHANNELS: [(&str, &str); 12] = [
    ("general", "text"),
    ("one", "text"),
    ("two", "text"),
    ("three", "text"),
    ("help", "forum"),
    ("news", "announcement"),
    ("talk", "voice"),
    ("games", "text"),
    ("art", "text"),
    ("quiet", "text"),
    ("secret", "text"),
    ("top", "category"),
];

pub fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

pub fn channel(id: &str) -> String {
    scoped_id(COMMUNITY, "channel", id)
}

pub fn channels(ids: &[&str]) -> Value {
    json!(ids.iter().map(|id| channel(id)).collect::<Vec<_>>())
}

fn catalog(without: &[&str]) -> Value {
    let kept = CHANNELS.iter().filter(|(id, _)| !without.contains(id));
    let rows = kept.enumerate().map(|(n, (id, kind))| {
        let mut row = json!({"id":id,"name":id,"type":kind,"position":n});
        if *kind == "forum" {
            row["forum"] = json!({"guidelines":"Be kind.","tags":[{"id":"bug","name":"Bug","required":false,"restricted":false}]});
        }
        row
    });
    json!(rows.collect::<Vec<_>>())
}

fn revision(port: &mut Port, seed: &str) -> i64 {
    let now = port.send(json!({"op":"roles","session":hash(seed)}));
    now["revision"].as_i64().unwrap_or_else(|| panic!("{now}"))
}

/// Everybody sees and writes in all channels but the secret one, and only reads
/// the quiet one. `rules` adds to that, as channel, role and what it denies.
pub fn roles(
    port: &mut Port,
    seed: &str,
    holders: &[(&str, &str)],
    rules: &[(&str, &str, u64)],
) -> Value {
    roles_of(port, seed, holders, rules, &member)
}

fn roles_of(
    port: &mut Port,
    seed: &str,
    holders: &[(&str, &str)],
    rules: &[(&str, &str, u64)],
    member: &dyn Fn(&str) -> String,
) -> Value {
    let all = [
        ("everyone", VIEW | 1 << 20),
        ("editor", MANAGE_GUILD | MANAGE_ROLES),
        ("guild", MANAGE_GUILD),
        ("roles", MANAGE_ROLES),
        ("admin", 1 << 3),
        ("blind", 0),
    ];
    let all = all.into_iter().enumerate().map(|(position, (id, bits))| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":bits.to_string()})
    });
    let held = holders.iter().filter(|(_, role)| !role.is_empty());
    let held =
        held.map(|(name, role)| json!({"member":member(name),"generation":1,"roleIds":[role]}));
    let now = port.send(json!({"op":"roles","session":hash(seed)}));
    let there = now["channels"]
        .as_array()
        .unwrap_or_else(|| panic!("{now}"));
    let there = there
        .iter()
        .map(|one| (one["id"].as_str().unwrap(), vec![]));
    let mut rows: Vec<(&str, Vec<Value>)> = there.collect();
    let always = [
        ("general", "blind", 0),
        ("secret", "everyone", 1 << 10),
        ("quiet", "everyone", 1 << 11),
    ];
    let same =
        |one: &(&str, &str, u64), other: &(&str, &str, u64)| (one.0, one.1) == (other.0, other.1);
    let every: Vec<_> = always.iter().chain(rules).collect();
    for (n, one) in every.iter().enumerate() {
        // One rule for each role, with all that it denies.
        if every[..n].iter().any(|other| same(other, one)) {
            continue;
        }
        let alike = every.iter().filter(|other| same(other, one));
        let deny = alike.fold(0, |bits, (.., deny)| bits | deny);
        let rule = json!({"type":"role","id":one.1,"generation":null,"allow":"0",
            "deny":deny.to_string()});
        let mut all = rows.iter_mut();
        all.find(|(id, _)| *id == one.0).unwrap().1.push(rule);
    }
    let rows = rows
        .into_iter()
        .map(|(id, rules)| json!({"id":id,"overwrites":rules}));
    json!({"op":"replace_roles","session":hash(seed),"revision":now["revision"],
        "roles":all.collect::<Vec<_>>(),"assignments":held.collect::<Vec<_>>(),
        "channels":rows.collect::<Vec<_>>()})
}

#[track_caller]
pub fn ok(port: &mut Port, request: Value) -> Value {
    let op = request["op"].clone();
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{op}: {reply}");
    reply
}

pub fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for (name, _) in MEMBERS {
        ok(&mut port, proof(&member(name), name, Some(0)));
    }
    set_up(&mut port, &member);
    port
}

/// The channels and roles, for members with these keys.
pub fn set_up(port: &mut Port, member: &dyn Fn(&str) -> String) {
    ok(port, replace_channels("owner", 0, catalog(&[])));
    let request = roles_of(port, "owner", &MEMBERS, &[], member);
    ok(port, request);
}

/// A second worker, where the names end in "-2".
pub fn second(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for (name, _) in MEMBERS {
        ok(&mut port, proof(&member(name), &format!("{name}-2"), None));
    }
    port
}

pub fn read(seed: &str) -> Value {
    json!({"op":"onboarding","session":hash(seed),"guild":guild(COMMUNITY)})
}

#[track_caller]
pub fn shown(port: &mut Port, seed: &str) -> Value {
    ok(port, read(seed))["onboarding"].clone()
}

/// A save of these fields.
pub fn save(seed: &str, request: &str, fields: Value) -> Value {
    let mut save = json!({"op":"onboarding_set","session":hash(seed),"guild":guild(COMMUNITY),
        "request_id":request});
    save.as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    save
}

pub fn option(title: &str, ids: &[&str]) -> Value {
    json!({"title":title,"channel_ids":channels(ids)})
}

pub fn question(title: &str, options: Value) -> Value {
    json!({"type":0,"title":title,"single_select":false,"required":false,"in_onboarding":true,
        "options":options})
}

pub fn with(mut value: Value, field: &str, to: Value) -> Value {
    value[field] = to;
    value
}

/// Onboarding with seven channels and one question, switched on.
pub fn setup() -> Value {
    let play = question(
        "What do you like?",
        json!([
            option("Games", &["games"]),
            option("Art", &["art", "quiet"])
        ]),
    );
    json!({"enabled":true,"default_channel_ids":channels(&OPEN),"prompts":[play]})
}

/// A save that is not switched on, with these channels to start with.
pub fn draft(seed: &str, community: &str, request: &str, defaults: &[&str]) -> Value {
    let wire = |id: &str| scoped_id(community, "channel", id);
    let general = json!({"title":"Talk","channel_ids":[wire("general")]});
    json!({"op":"onboarding_set","session":hash(seed),"guild":guild(community),
        "request_id":request,"enabled":false,
        "default_channel_ids":defaults.iter().map(|id| wire(id)).collect::<Vec<_>>(),
        "prompts":[question("What for?", json!([general]))]})
}

/// The limit counts ten seconds. Later changes in a test are not about it.
pub fn forget_the_limit(db: &Database) {
    let saves = db.collection::<Document>("audit");
    let old = doc! {"$set":{"createdAt":DateTime::from_millis(0)}};
    saves
        .update_many(doc! {"event":"onboarding_changed"}, old)
        .run()
        .checked();
}

pub fn verified(fixture: &Fixture) -> String {
    let output = command(fixture).arg("--verify").output().unwrap();
    String::from_utf8(output.stdout).unwrap()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn only_both_rights_together_change_the_questions() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let draft = with(setup(), "enabled", json!(false));
    for seed in ["bob", "gil", "rob"] {
        port.reject(save(seed, "a", draft.clone()), "denied");
        assert!(shown(&mut port, seed).get("below_requirements").is_none());
    }
    assert!(!verified(&fixture).contains("onboarding"));
    let empty = json!({"guild_id":guild(COMMUNITY),"mode":0,"enabled":false,
        "below_requirements":true,"intercord_revision":0,"prompts":[],"default_channel_ids":[]});
    assert_eq!(shown(&mut port, "ann"), empty);
    for (seed, id) in [("ann", "one"), ("adam", "two"), ("owner", "three")] {
        let fields = with(draft.clone(), "default_channel_ids", channels(&[id]));
        let reply = ok(&mut port, save(seed, id, fields));
        assert_eq!(
            (&reply["changed"], &reply["retry"]),
            (&json!(true), &json!(false))
        );
        let now = &reply["onboarding"];
        assert_eq!(now["default_channel_ids"], channels(&[id]));
        assert_eq!(*now, shown(&mut port, "ann"));
    }
    // Nobody else hears of a draft.
    let none = shown(&mut port, "bob");
    assert_eq!(
        (
            &none["enabled"],
            &none["prompts"],
            &none["default_channel_ids"]
        ),
        (&json!(false), &json!([]), &json!([]))
    );

    // Another community, and a right that is gone.
    port.reject(with(read("bob"), "guild", json!("7")), "not_found");
    port.reject(
        with(save("ann", "b", json!({})), "guild", json!("7")),
        "not_found",
    );
    let request = roles(&mut port, "owner", &[("ann", "guild")], &[]);
    ok(&mut port, request);
    port.reject(save("ann", "c", json!({"enabled":true})), "denied");
    // An exact repeat needs the right too.
    port.reject(save("ann", "one", draft), "denied");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_save_takes_only_channels_that_everybody_sees() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    for (n, bad) in [
        json!({"unknown":true}),
        json!({"enabled":null}),
        json!({"enabled":1}),
        json!({"mode":1}),
        json!({"mode":null}),
        json!({"revision":-1}),
        json!({"default_channel_ids":["general"]}),
        json!({"default_channel_ids":channels(&["art", "art"])}),
        json!({"default_channel_ids":channels(&["top"])}),
        json!({"default_channel_ids":channels(&["nowhere"])}),
        json!({"default_channel_ids":channels(&["secret"])}),
    ]
    .into_iter()
    .enumerate()
    {
        let reply = port.send(save("ann", &format!("bad-{n}"), bad.clone()));
        assert_eq!(reply, json!({"ok":false,"error":"invalid"}), "{bad}");
    }
    // Also not by somebody who sees the hidden one.
    for seed in ["owner", "adam"] {
        let hidden = json!({"default_channel_ids":channels(&["secret"])});
        port.reject(save(seed, "hidden", hidden), "invalid");
    }
    assert_eq!(shown(&mut port, "ann")["intercord_revision"], 0);
    // In the order of the list, whatever the order of the request.
    let some = json!({"mode":0,"default_channel_ids":channels(&["art", "general"])});
    let saved = ok(&mut port, save("ann", "good", some));
    let now = &saved["onboarding"];
    assert_eq!(now["default_channel_ids"], channels(&["general", "art"]));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn it_is_on_only_while_enough_channels_remain() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let on = |ids: &[&str]| json!({"enabled":true,"default_channel_ids":channels(ids)});
    // Six, and seven of which everybody can write in four.
    port.reject(save("ann", "a", on(&OPEN[..6])), "below_requirements");
    let quiet = ["general", "one", "two", "three", "quiet", "news", "talk"];
    port.reject(save("ann", "b", on(&quiet)), "below_requirements");
    // A hidden one is refused exactly as one that does not exist.
    for id in ["secret", "nowhere"] {
        let mut ids = OPEN.to_vec();
        ids.push(id);
        port.reject(save("ann", id, on(&ids)), "invalid");
    }
    ok(&mut port, save("ann", "c", setup()));
    let seen = shown(&mut port, "bob");
    assert_eq!(seen["enabled"], true);
    assert_eq!(seen["default_channel_ids"], channels(&OPEN));
    assert!(seen.get("below_requirements").is_none());
    // Taking away what it needs is refused, and switching it off is not.
    port.reject(
        save(
            "ann",
            "d",
            json!({"default_channel_ids":channels(&OPEN[1..])}),
        ),
        "below_requirements",
    );

    // Hidden later: it is off for everybody, and only an editor learns why.
    let hide = |port: &mut Port, rules: &[(&str, &str, u64)]| {
        let holders = [("ann", "editor"), ("bob", "blind")];
        let request = roles(port, "owner", &holders, rules);
        ok(port, request);
    };
    hide(&mut port, &[("one", "everyone", 1 << 10)]);
    let (bob, ann) = (shown(&mut port, "bob"), shown(&mut port, "ann"));
    assert_eq!(
        (
            &bob["enabled"],
            &bob["prompts"],
            &bob["default_channel_ids"]
        ),
        (&json!(false), &json!([]), &json!([]))
    );
    assert_eq!(
        (&ann["enabled"], &ann["below_requirements"]),
        (&json!(true), &json!(true))
    );
    assert_eq!(ann["default_channel_ids"].as_array().unwrap().len(), 6);
    assert!(
        !ann.to_string().contains(&channel("one")) && !bob.to_string().contains(&channel("one"))
    );
    // The owner still sees the channel, but it is not for everybody.
    let owner = shown(&mut port, "owner");
    assert_eq!(owner["default_channel_ids"], ann["default_channel_ids"]);
    assert_eq!(owner["below_requirements"], true);
    // It is not writable any more, so four are left.
    hide(&mut port, &[("one", "everyone", 1 << 11)]);
    assert_eq!(shown(&mut port, "bob")["enabled"], false);
    // It comes back by itself.
    hide(&mut port, &[]);
    assert_eq!(shown(&mut port, "bob"), seen);

    // Hidden only from Bob. The number must not tell him that there is one more.
    hide(&mut port, &[("one", "blind", 1 << 10)]);
    assert_eq!(shown(&mut port, "bob")["enabled"], false);
    assert_eq!(shown(&mut port, "rob")["enabled"], true);
    hide(&mut port, &[]);

    // Deleted ones are gone in the same way, and a repair brings it back.
    forget_the_limit(&db);
    let revision = revision(&mut port, "owner");
    ok(
        &mut port,
        replace_channels("owner", revision, catalog(&["two"])),
    );
    assert_eq!(shown(&mut port, "bob")["enabled"], false);
    let repaired = ["general", "one", "art", "three", "help", "news", "talk"];
    ok(
        &mut port,
        save(
            "ann",
            "e",
            json!({"default_channel_ids":channels(&repaired)}),
        ),
    );
    assert_eq!(shown(&mut port, "bob")["enabled"], true);
    ok(&mut port, save("ann", "f", json!({"enabled":false})));
    assert_eq!(shown(&mut port, "bob")["enabled"], false);
    assert!(!verified(&fixture).contains("onboarding"));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_save_meets_others_at_the_same_moment() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let mut other = second(&fixture);
    let refused = |error: &str| json!({"ok":false,"error":error});
    ok(
        &mut port,
        save(
            "ann",
            "a",
            json!({"default_channel_ids":channels(&["general"])}),
        ),
    );
    let with_one = |id: &str| json!({"revision":1,"default_channel_ids":channels(&[id])});
    let (first, late, met) = while_committing(
        &server_admin(&fixture),
        (&mut port, save("ann", "b", with_one("one"))),
        (&mut other, save("owner-2", "b-2", with_one("two"))),
    );
    assert_eq!((&first["changed"], met), (&json!(true), true));
    assert_eq!(late, refused("conflict"));

    // The save waits to read the questions, and something else is quicker.
    let hidden = roles(
        &mut other,
        "owner-2",
        &MEMBERS,
        &[("games", "everyone", 1 << 10)],
    );
    let mut nobody = roles(&mut other, "owner-2", &[], &[]);
    nobody["revision"] = json!(hidden["revision"].as_i64().unwrap() + 1);
    let mut during = while_reading(&fixture, "onboarding", (&mut port, &mut other));
    let games = json!({"default_channel_ids":channels(&["games"])});
    assert_eq!(during(save("ann", "c", games), hidden), refused("invalid"));
    assert_eq!(
        during(
            save("ann", "d", with(with_one("three"), "revision", json!(2))),
            nobody
        ),
        refused("denied")
    );
    drop(during);
    let now = shown(&mut port, "owner");
    assert_eq!(now["default_channel_ids"], channels(&["one"]));
}
