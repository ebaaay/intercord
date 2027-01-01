//! Scheduled events: rights, places, steps, retries, interest, races and what
//! goes with a channel or a member.
use super::{message_reactions::while_reading, neighbours::number as int, *};
use mongodb::bson::Bson;

const HOUR: i64 = 3_600_000;
const YEAR: i64 = 365 * 24 * HOUR;
const VIEW: u64 = 1 << 10;
const CONNECT: u64 = 1 << 20;
const CREATE: u64 = 1 << 44;
const MANAGE: u64 = 1 << 33;
const MEMBERS: [&str; 4] = ["owner", "ann", "bob", "mod"];
/// Ann creates events, and the moderator only changes them.
const HOLDERS: [(&str, i64, &str); 2] = [("ann", 1, "host"), ("mod", 1, "keeper")];

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn soon(hours: i64) -> i64 {
    DateTime::now().timestamp_millis() + hours * HOUR
}

pub fn outside(name: &str, start: i64) -> Value {
    json!({"name":name,"description":null,"start":start,"end":start + HOUR,"channel":null,
        "location":"Park"})
}

fn inside(channel: &str, start: i64) -> Value {
    json!({"name":"Talk","description":null,"start":start,"end":null,"channel":channel,
        "location":null})
}

fn with(mut value: Value, field: &str, to: Value) -> Value {
    value[field] = to;
    value
}

pub fn create(seed: &str, details: &Value, request: &str) -> Value {
    json!({"op":"event_create","session":hash(seed),"details":details,"request_id":request})
}

pub fn update(
    seed: &str,
    event: &str,
    (revision, status): (i64, &str),
    details: &Value,
    request: &str,
) -> Value {
    json!({"op":"event_update","session":hash(seed),"event":event,"revision":revision,
        "status":status,"details":details,"request_id":request})
}

pub fn interest(seed: &str, event: &str, interested: bool) -> Value {
    json!({"op":"event_interest","session":hash(seed),"event":event,"interested":interested})
}

pub fn interested(seed: &str, event: &str) -> Value {
    json!({"op":"event_members","session":hash(seed),"event":event})
}

pub fn events(seed: &str) -> Value {
    json!({"op":"events","session":hash(seed)})
}

/// The ID of a new event.
#[track_caller]
pub fn created(port: &mut Port, request: Value) -> String {
    let reply = port.send(request);
    let id = reply["event"].as_str().unwrap_or_else(|| panic!("{reply}"));
    assert_eq!(reply, saved(id, 1, false));
    id.to_owned()
}

fn saved(event: &str, revision: i64, retry: bool) -> Value {
    json!({"ok":true,"event":event,"revision":revision,"retry":retry})
}

#[track_caller]
fn ok(port: &mut Port, request: Value) {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
}

#[track_caller]
fn listed(port: &mut Port, seed: &str) -> Vec<Value> {
    let reply = port.send(events(seed));
    assert_eq!(reply["ok"], true, "{reply}");
    reply["events"].as_array().unwrap().clone()
}

#[track_caller]
fn ids(port: &mut Port, seed: &str) -> Vec<String> {
    let events = listed(port, seed).into_iter();
    events
        .map(|event| event["id"].as_str().unwrap().to_owned())
        .collect()
}

/// Everybody may see and join voice channels, except the secret one.
fn roles(
    port: &mut Port,
    seed: &str,
    holders: &[(&str, i64, &str)],
    lounge: &[(&str, u64, u64)],
) -> Value {
    let role = |(position, (id, permissions)): (usize, (&str, u64))| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let roles = [
        ("everyone", VIEW | 1 << 16 | CONNECT),
        ("host", CREATE),
        ("keeper", MANAGE),
        // Every right but the two and that of an administrator.
        ("near", ((1 << 53) - 1) & !(CREATE | MANAGE | 1 << 3)),
        ("admin", 1 << 3),
    ];
    let roles: Vec<_> = roles.into_iter().enumerate().map(role).collect();
    let holders = holders.iter();
    let assignments: Vec<_> = holders
        .map(|(name, generation, role)| {
            json!({"member":member(name),"generation":generation,"roleIds":[role]})
        })
        .collect();
    let rule = |(id, allow, deny): &(&str, u64, u64)| {
        json!({"type":"role","id":id,"generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()})
    };
    let lounge: Vec<_> = lounge.iter().map(rule).collect();
    let now = port.send(json!({"op":"roles","session":hash(seed)}));
    let mut channels = vec![json!({"id":"general","overwrites":[]})];
    let mut there = now["channels"].as_array().unwrap().iter();
    if there.any(|channel| channel["id"] == "lounge") {
        channels.push(json!({"id":"lounge","overwrites":lounge}));
    }
    channels.push(json!({"id":"secret","overwrites":[rule(&("everyone", 0, VIEW))]}));
    json!({"op":"replace_roles","session":hash(seed),"revision":now["revision"],"roles":roles,
        "assignments":assignments,"channels":channels})
}

fn catalog(voice: &[&str]) -> Value {
    let mut channels = vec![json!({"id":"general","name":"general","type":"text","position":0})];
    for (n, id) in voice.iter().enumerate() {
        channels.push(json!({"id":id,"name":id,"type":"voice","position":n + 1}));
    }
    json!(channels)
}

/// The whole list, where `id` has another type.
fn retyped(port: &mut Port, seed: &str, voice: &[&str], (id, kind): (&str, &str)) -> Value {
    let now = port.send(json!({"op":"roles","session":hash(seed)}));
    let mut channels = catalog(voice);
    let mut all = channels.as_array_mut().unwrap().iter_mut();
    all.find(|channel| channel["id"] == id).unwrap()["type"] = json!(kind);
    replace_channels(seed, now["revision"].as_i64().unwrap(), channels)
}

fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for name in MEMBERS {
        let joined = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(joined["revision"], 1, "{joined}");
    }
    ok(
        &mut port,
        replace_channels("owner", 0, catalog(&["lounge", "secret"])),
    );
    let request = roles(&mut port, "owner", &HOLDERS, &[]);
    ok(&mut port, request);
    port
}

/// A second worker, where the names end in "-2".
fn second(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for name in MEMBERS {
        let resumed = port.send(proof(&member(name), &format!("{name}-2"), None));
        assert_eq!(resumed["active"], true, "{resumed}");
    }
    port
}

/// The limit counts ten seconds. Later changes in a test are not about it.
fn forget_the_limit(db: &Database) {
    db.collection::<Document>("audit")
        .update_many(
            doc! {"event":"scheduled_event_changed"},
            doc! {"$set":{"createdAt":DateTime::from_millis(0)}},
        )
        .run()
        .checked();
}

fn rows(db: &Database) -> Vec<Document> {
    let rows = db.collection::<Document>("scheduled_events");
    let rows = rows.find(doc! {}).sort(doc! {"_id":1}).run().checked();
    rows.map(Checked::checked).collect()
}

/// The entries about events, the oldest first, without their IDs.
fn entries(db: &Database) -> Vec<(i32, String, Document)> {
    let log = db.collection::<Document>("audit_log");
    let found = log.find(doc! {"action":{"$in":[100, 101, 102]}});
    let found = found.sort(doc! {"_id":1}).run().checked();
    found
        .map(|row| {
            let row = row.checked();
            let changes = row.get_array("changes").unwrap().iter();
            let changes = changes.map(|change| {
                let change = change.as_document().unwrap();
                let side = |name| change.get(name).cloned().unwrap_or(Bson::Null);
                let key = change.get_str("key").unwrap().to_owned();
                (key, Bson::Array(vec![side("old"), side("new")]))
            });
            let actor = row.get_str("actor").unwrap().to_owned();
            (row.get_i32("action").unwrap(), actor, changes.collect())
        })
        .collect()
}

fn verified(fixture: &Fixture) -> String {
    let output = command(fixture).arg("--verify").output().unwrap();
    String::from_utf8(output.stdout).unwrap()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn organizers_change_what_their_rights_cover() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let party = outside("Party", soon(2));
    // Not even the right to change events makes one.
    for seed in ["bob", "mod"] {
        port.reject(create(seed, &party, "a"), "denied");
    }
    let anns = created(&mut port, create("ann", &party, "a"));
    let owners = created(&mut port, create("owner", &party, "a-2"));
    assert_ne!(anns, owners);
    let renamed = outside("Garden party", party["start"].as_i64().unwrap());
    let rename = |seed: &str, event: &str, at: i64, request: &str| {
        let name = format!("{seed} {at}");
        let details = with(renamed.clone(), "name", json!(name));
        let request = format!("{request}-{at}");
        update(seed, event, (at, "scheduled"), &details, &request)
    };
    port.reject(rename("bob", &anns, 1, "b"), "denied");
    port.reject(rename("ann", &owners, 1, "b"), "denied");
    for (n, seed) in ["ann", "mod", "owner"].into_iter().enumerate() {
        let revision = n as i64 + 1;
        let reply = port.send(rename(seed, &anns, revision, "c"));
        assert_eq!(reply, saved(&anns, revision + 1, false), "{seed}");
    }
    // Neither every other right nor an administrator without the two.
    for (role, may) in [("near", false), ("admin", true), ("host", true)] {
        let request = roles(&mut port, "owner", &[("bob", 1, role)], &[]);
        ok(&mut port, request);
        let reply = port.send(create("bob", &party, role));
        assert_eq!(reply["ok"], may, "{role}: {reply}");
        assert!(may || reply["error"] == "denied", "{role}: {reply}");
    }
    // Ann has lost the right to her own.
    port.reject(rename("ann", &anns, 4, "d"), "denied");
    forget_the_limit(&db);

    // In a channel, the right in that channel counts.
    let talk = inside("lounge", soon(1));
    let lounge = |port: &mut Port, rules: &[(&str, u64, u64)]| {
        let request = roles(port, "owner", &HOLDERS, rules);
        ok(port, request);
    };
    lounge(&mut port, &[]);
    let own = created(&mut port, create("ann", &talk, "talk"));
    let there = |seed: &str, at: i64, request: &str| {
        let details = with(talk.clone(), "name", json!(format!("Talk {at}")));
        update(seed, &own, (at, "scheduled"), &details, request)
    };
    for (rules, denied) in [
        ([("host", 0, CREATE)], true),
        ([("everyone", 0, CONNECT)], true),
        ([("everyone", 0, 1 << 16)], false),
    ] {
        lounge(&mut port, &rules);
        let what = format!("{rules:?}");
        for request in [
            create(
                "ann",
                &talk,
                &what.replace(|c: char| !c.is_alphanumeric(), "-"),
            ),
            there("ann", 1, "e"),
        ] {
            let reply = port.send(request);
            assert_eq!(reply["ok"], !denied, "{what}: {reply}");
            assert!(!denied || reply["error"] == "denied", "{what}: {reply}");
        }
    }
    // A rule can also give it to somebody who has it nowhere else.
    lounge(&mut port, &[("everyone", CREATE, 0)]);
    created(&mut port, create("bob", &talk, "bob"));
    port.reject(create("bob", &party, "bob-2"), "denied");
    port.reject(there("bob", 2, "f"), "denied");
    // Moving an event needs the right at both places.
    lounge(&mut port, &[("host", 0, CREATE)]);
    let away = update("ann", &own, (2, "scheduled"), &party, "g");
    port.reject(away.clone(), "denied");
    let into = update(
        "ann",
        &created(&mut port, create("ann", &party, "h")),
        (1, "scheduled"),
        &talk,
        "i",
    );
    port.reject(into, "denied");
    lounge(&mut port, &[]);
    assert_eq!(port.send(away), saved(&own, 3, false));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn who_does_not_see_the_channel_does_not_see_the_event() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let hidden = inside("secret", soon(1));
    let secret = created(&mut port, create("owner", &hidden, "a"));
    let party = outside("Party", soon(3));
    let open = created(&mut port, create("ann", &party, "b"));
    let talk = created(&mut port, create("ann", &inside("lounge", soon(2)), "c"));

    // By their start, and whole.
    assert_eq!(ids(&mut port, "owner"), [&*secret, &talk, &open]);
    assert_eq!(ids(&mut port, "ann"), [&*talk, &open]);
    assert_eq!(ids(&mut port, "bob"), [&*talk, &open]);
    let mut shown = party.clone();
    for (field, value) in [
        ("id", json!(open)),
        ("revision", json!(1)),
        ("status", json!("scheduled")),
        ("creator", json!(member("ann"))),
        ("interested", json!(0)),
        ("me", json!(false)),
    ] {
        shown[field] = value;
    }
    assert_eq!(listed(&mut port, "bob")[1], shown);

    // A hidden event and a hidden channel answer like ones that do not exist.
    let none = "e-00000000000000000000000000000000";
    for event in [secret.as_str(), none] {
        port.reject(interest("ann", event, true), "not_found");
        port.reject(interested("ann", event), "not_found");
        for (seed, status) in [("ann", "scheduled"), ("mod", "cancelled")] {
            let request = update(seed, event, (1, status), &party, "d");
            port.reject(request, "not_found");
        }
    }
    for channel in ["secret", "nowhere", "general"] {
        let place = inside(channel, soon(1));
        port.reject(create("ann", &place, "e"), "not_found");
        let moved = update("ann", &talk, (1, "scheduled"), &place, "e");
        port.reject(moved, "not_found");
    }

    // The channel closes, and its event goes from view with it.
    let request = roles(&mut port, "owner", &HOLDERS, &[("everyone", 0, VIEW)]);
    ok(&mut port, request);
    assert_eq!(ids(&mut port, "bob"), [&*open]);
    port.reject(interest("bob", &talk, true), "not_found");
    assert_eq!(ids(&mut port, "owner").len(), 3);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn times_steps_and_numbers_have_limits() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let party = outside("Party", soon(2));
    let start = party["start"].as_i64().unwrap();
    for bad in [
        outside("Party", soon(-1)),
        outside("Party", soon(0) + 5 * YEAR + 48 * HOUR),
        with(party.clone(), "end", json!(null)),
        with(party.clone(), "end", json!(start)),
        with(party.clone(), "channel", json!("lounge")),
        with(party.clone(), "name", json!("x".repeat(101))),
        with(party.clone(), "description", json!("x".repeat(1_001))),
        with(party.clone(), "location", json!("x".repeat(101))),
    ] {
        port.reject(create("ann", &bad, "bad"), "invalid");
    }
    assert!(rows(&db).is_empty() && entries(&db).is_empty());
    let far = outside("Far", soon(0) + 5 * YEAR);
    created(&mut port, create("ann", &far, "far"));

    let id = created(&mut port, create("ann", &party, "a"));
    let step = |at: i64, status: &str, details: &Value| {
        update("ann", &id, (at, status), details, &format!("{at}-{status}"))
    };
    for bad in [soon(-1), soon(0) + 5 * YEAR + 48 * HOUR] {
        port.reject(step(1, "scheduled", &outside("Party", bad)), "invalid");
    }
    port.reject(step(1, "completed", &party), "invalid");
    port.reject(step(2, "active", &party), "conflict");
    port.reject(step(1, "ended", &party), "invalid");
    // Nothing new is nothing to save or to log.
    assert_eq!(
        port.send(step(1, "scheduled", &party)),
        saved(&id, 1, false)
    );
    assert_eq!(entries(&db).len(), 2);
    assert_eq!(port.send(step(1, "active", &party)), saved(&id, 2, false));
    for status in ["scheduled", "cancelled"] {
        port.reject(step(2, status, &party), "invalid");
    }
    // An active event has started, but can still get another end.
    port.reject(step(2, "active", &outside("Party", soon(4))), "invalid");
    let longer = with(party.clone(), "end", json!(start + 5 * HOUR));
    assert_eq!(port.send(step(2, "active", &longer)), saved(&id, 3, false));
    assert_eq!(listed(&mut port, "bob")[0]["status"], "active");
    let ended = port.send(step(3, "completed", &longer));
    assert_eq!(ended, saved(&id, 4, false));
    for status in ["scheduled", "active", "completed", "cancelled"] {
        port.reject(step(4, status, &longer), "not_found");
    }
    assert_eq!(rows(&db).len(), 1);

    // An event whose start has passed can be changed, but not to such a start.
    let mut details = outside("Late", soon(0) + 1_500);
    let late = created(&mut port, create("ann", &details, "late"));
    std::thread::sleep(std::time::Duration::from_millis(1_600));
    details["name"] = json!("Later");
    let request = update("ann", &late, (1, "scheduled"), &details, "l-1");
    assert_eq!(port.send(request), saved(&late, 2, false));
    let cancel = update("ann", &late, (2, "cancelled"), &details, "l-3");
    let start = details["start"].as_i64().unwrap();
    for (field, time) in [("start", start - 1), ("end", start + 1)] {
        let bad = with(details.clone(), field, json!(time));
        port.reject(
            update("ann", &late, (2, "scheduled"), &bad, "l-2"),
            "invalid",
        );
    }

    // Ten changes in ten seconds, then 100 events that have not ended.
    forget_the_limit(&db);
    for n in 0..10 {
        created(&mut port, create("ann", &party, &format!("n-{n}")));
    }
    port.reject(create("ann", &party, "n-10"), "rate_limited");
    // A change of an event counts like a new one.
    let latest = with(details.clone(), "name", json!("Latest"));
    let latest = update("ann", &late, (2, "scheduled"), &latest, "l-4");
    port.reject(latest, "rate_limited");
    for n in 10..98 {
        if n % 10 == 0 {
            forget_the_limit(&db);
        }
        created(&mut port, create("ann", &party, &format!("n-{n}")));
    }
    assert_eq!(listed(&mut port, "bob").len(), 100);
    forget_the_limit(&db);
    port.reject(create("owner", &party, "more"), "too_many");
    assert_eq!(port.send(cancel), saved(&late, 3, false));
    let talk = inside("lounge", soon(1));
    let hidden = created(&mut port, create("owner", &talk, "more"));

    // A worker from before events gives the channel another type. Its event is not
    // seen but counts, so that there are not more than 100 when it comes back.
    let older = doc! {"$set":{"channels.$[lounge].type":"text"}};
    let config = db.collection::<Document>("role_config");
    let changed = config
        .update_one(doc! {}, older)
        .array_filters([doc! {"lounge.id":"lounge"}])
        .run()
        .checked();
    assert_eq!(changed.modified_count, 1);
    assert_eq!(listed(&mut port, "owner").len(), 99);
    port.reject(create("owner", &party, "last"), "too_many");
    let report = verified(&fixture);
    let note = "Note scheduled_events: events that nobody sees, because an older worker changed the type of their channel: 1";
    assert!(report.contains(note), "{report}");
    let back = retyped(
        &mut port,
        "owner",
        &["lounge", "secret"],
        ("lounge", "voice"),
    );
    ok(&mut port, back);
    assert_eq!(ids(&mut port, "owner")[0], hidden);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_repeated_change_happens_and_is_logged_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let mut other = second(&fixture);
    let party = with(
        outside("Party", 1_000 * (soon(2) / 1_000)),
        "description",
        json!("Fun"),
    );
    let make = create("ann", &party, "a");
    let id = created(&mut port, make.clone());
    // A reminder keeps the revision and the start. After another time, both differ.
    let later = outside("Party", 1_000 * (soon(9) / 1_000));
    let shift = update("mod", &id, (1, "scheduled"), &later, "b");
    assert_eq!(port.send(shift.clone()), saved(&id, 2, false));
    let event = &listed(&mut port, "bob")[0];
    assert_eq!(
        (&event["revision"], &event["start"]),
        (&json!(2), &later["start"])
    );
    // Interest moves neither, so it makes no reminder outdated.
    ok(&mut port, interest("bob", &id, true));
    assert_eq!(listed(&mut port, "bob")[0]["revision"], 2);

    // The commit took effect, and nobody learned of it. The repeat finds it.
    let cancel = update("ann", &id, (2, "cancelled"), &later, "c");
    undecided(&fixture, &mut port, cancel.clone());
    let (reply, _) = within(&mut port, HELD_MS, cancel);
    assert_eq!(reply, saved(&id, 3, true));
    assert!(listed(&mut port, "bob").is_empty() && rows(&db).is_empty());

    // Repeats get their first answer also when the event is long gone, and make
    // no second one. The same ID for anything else is a conflict.
    let again = |request: &Value, seed: &str| with(request.clone(), "session", json!(hash(seed)));
    assert_eq!(other.send(again(&make, "ann-2")), saved(&id, 1, true));
    assert_eq!(other.send(again(&shift, "mod-2")), saved(&id, 2, true));
    port.reject(with(make.clone(), "details", later.clone()), "conflict");
    port.reject(again(&make, "owner"), "conflict");
    port.reject(with(shift.clone(), "status", json!("active")), "conflict");
    port.reject(with(shift, "revision", json!(2)), "conflict");
    assert!(rows(&db).is_empty());

    let text = |time: &Value| {
        let time = DateTime::from_millis(time.as_i64().unwrap());
        let text = time.try_to_rfc3339_string().unwrap();
        text.replace('Z', ".000Z")
    };
    let null = Bson::Null;
    assert_eq!(
        entries(&db),
        [
            (
                100,
                member("ann"),
                doc! {"name":[&null, "Party"], "description":[&null, "Fun"],
                "scheduled_start_time":[&null, text(&party["start"])],
                "scheduled_end_time":[&null, text(&party["end"])],
                "entity_type":[&null, 3_i64], "location":[&null, "Park"],
                "status":[&null, 1_i64]}
            ),
            (
                101,
                member("mod"),
                doc! {"description":["Fun", &null],
                "scheduled_start_time":[text(&party["start"]), text(&later["start"])],
                "scheduled_end_time":[text(&party["end"]), text(&later["end"])]}
            ),
            (101, member("ann"), doc! {"status":[1_i64, 4_i64]}),
        ]
    );

    // The event, its receipt and its entry are saved together or not at all.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands":["insert"],"namespace":"intercord.audit_log","errorCode":8000},
    );
    port.reject(create("ann", &party, "d"), "unavailable");
    fixture.fail_commands("off", doc! {});
    assert!(rows(&db).is_empty());
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn members_say_that_they_are_interested() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let id = created(&mut port, create("ann", &outside("Party", soon(2)), "a"));
    let seen = |port: &mut Port, seed: &str| {
        let event = listed(port, seed).remove(0);
        (event["interested"].as_u64().unwrap(), event["me"] == true)
    };
    let changed = |changed: bool| json!({"ok":true,"changed":changed});
    for (seed, wanted, change, count) in [
        ("bob", false, false, 0),
        ("bob", true, true, 1),
        ("bob", true, false, 1),
        ("mod", true, true, 2),
        ("bob", false, true, 1),
    ] {
        assert_eq!(port.send(interest(seed, &id, wanted)), changed(change));
        assert_eq!(seen(&mut port, seed), (count, wanted), "{seed} {wanted}");
    }
    assert_eq!(seen(&mut port, "bob"), (1, false));
    // A commit whose answer got lost runs again and still says what it did.
    let later = doc! {"failCommands":["commitTransaction"],"errorCode":251,
    "errorLabels":["TransientTransactionError"]};
    let stored = || rows(&db)[0].get_array("interested").unwrap().len() == 2;
    let request = interest("bob", &id, true);
    let once = doc! {"times":1};
    let reply = deadlines::lose_answer(&fixture, &mut port, 40_000, later, once, request, stored);
    assert_eq!(reply, changed(true));
    assert_eq!(seen(&mut port, "bob"), (2, true));

    // Members of a page come in the order of their IDs.
    let mut everyone = vec![member("bob"), member("mod")];
    for n in 0..100 {
        let name = format!("guest{n}");
        assert_eq!(
            port.send(proof(&member(&name), &name, Some(0)))["revision"],
            1
        );
        assert_eq!(port.send(interest(&name, &id, true)), changed(true));
        everyone.push(member(&name));
    }
    everyone.sort();
    assert_eq!(seen(&mut port, "ann"), (102, false));
    let first = port.send(interested("ann", &id));
    assert_eq!(
        first,
        json!({"ok":true,"members":everyone[..100],"more":true})
    );
    let next = with(interested("ann", &id), "after", json!(everyone[99]));
    let next = port.send(next);
    assert_eq!(
        next,
        json!({"ok":true,"members":everyone[100..],"more":false})
    );
    let bad = with(interested("ann", &id), "after", json!("guest1"));
    port.reject(bad, "invalid");

    // Too many changes at once have to wait, as with reactions.
    let limited = (0..60).any(|n| {
        let reply = port.send(interest("ann", &id, n % 2 == 0));
        reply["error"] == "rate_limited"
    });
    assert!(limited);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn interest_goes_with_the_member_and_an_event_stays() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let party = outside("Party", soon(2));
    let id = created(&mut port, create("ann", &party, "a"));
    for seed in ["ann", "bob", "mod"] {
        ok(&mut port, interest(seed, &id, true));
    }
    ok(&mut port, kick("owner", &member("bob"), 1, "k"));
    ok(&mut port, json!({"op":"leave","session":hash("ann")}));
    let ban = json!({"op":"ban","session":hash("owner"),"target":member("mod"),"request_id":"b"});
    ok(&mut port, ban);
    let left = rows(&fixture.database());
    assert!(left[0].get_array("interested").unwrap().is_empty());
    let event = listed(&mut port, "owner").remove(0);
    assert_eq!(event["creator"], member("ann"));

    // Back again, nobody is interested before they say so, and the event is
    // Ann's again as soon as she has the right.
    for name in ["ann", "bob"] {
        let back = port.send(proof(&member(name), &format!("{name}-back"), Some(2)));
        assert_eq!(back["revision"], 3, "{back}");
        assert_eq!(listed(&mut port, &format!("{name}-back"))[0]["me"], false);
    }
    let cancel = update("ann-back", &id, (1, "cancelled"), &party, "c");
    port.reject(cancel.clone(), "denied");
    let request = roles(&mut port, "owner", &[("ann", 3, "host")], &[]);
    ok(&mut port, request);
    assert_eq!(port.send(cancel), saved(&id, 2, false));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn events_go_with_their_channel() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let talk = inside("lounge", soon(1));
    let make = create("ann", &talk, "a");
    let first = created(&mut port, make.clone());
    let active = created(&mut port, create("ann", &talk, "b"));
    ok(&mut port, update("ann", &active, (1, "active"), &talk, "c"));
    let moved = created(&mut port, create("ann", &talk, "d"));
    let party = outside("Party", soon(2));
    ok(
        &mut port,
        update("ann", &moved, (1, "scheduled"), &party, "e"),
    );
    let secret = created(&mut port, create("owner", &inside("secret", soon(3)), "f"));
    ok(&mut port, interest("bob", &first, true));
    let (kept, logged) = (rows(&db), entries(&db).len());

    // Without its type, nobody could see or cancel an event in it.
    let voice = ["lounge", "secret"];
    for (id, kind) in [("lounge", "text"), ("secret", "announcement")] {
        let request = retyped(&mut port, "owner", &voice, (id, kind));
        port.reject(request, "invalid");
    }

    // Another change of a channel ends nothing.
    let rename = json!({"op":"update_channel","session":hash("owner"),"channel":"lounge",
        "changes":{"name":{"from":"lounge","to":"Lobby"}},"request_id":"r"});
    ok(&mut port, rename);
    assert_eq!(rows(&db), kept);
    let delete = json!({"op":"delete_channel","session":hash("owner"),"channel":"lounge",
        "name":"Lobby","request_id":"x"});
    ok(&mut port, delete);
    assert_eq!(ids(&mut port, "owner"), [&*moved, &secret]);
    assert_eq!(rows(&db).len(), 2);
    port.reject(interest("bob", &first, false), "not_found");
    port.reject(
        update("ann", &active, (2, "completed"), &talk, "g"),
        "not_found",
    );
    assert_eq!(port.send(make), saved(&first, 1, true));
    assert_eq!(entries(&db).len(), logged);

    // What a worker from before events leaves is not shown, counts for nothing
    // and is no damage.
    let table = db.collection::<Document>("scheduled_events");
    let old = kept
        .iter()
        .find(|row| row.get_document("_id").unwrap().get_str("event") == Ok(&first));
    table.insert_one(old.unwrap()).run().checked();
    ok(&mut port, kick("owner", &member("bob"), 1, "k"));
    let stale = doc! {"$set":{"interested":[member("bob")]}};
    let row = doc! {"_id.event":&moved};
    table.update_one(row, stale).run().checked();
    assert_eq!(ids(&mut port, "owner"), [&*moved, &secret]);
    assert_eq!(listed(&mut port, "ann")[0]["interested"], 0);
    let shown = port.send(interested("ann", &moved));
    assert_eq!(shown["members"], json!([]));
    let report = verified(&fixture);
    for note in [
        "Note scheduled_events: events that an older worker left when it deleted their channel: 1",
        "Note scheduled_events: interest of former members, which an older worker left: 1",
        "No problems found.",
    ] {
        assert!(report.contains(note), "{report}");
    }

    // Bob comes back, and the interest that was left does not.
    let back = port.send(proof(&member("bob"), "bob-back", Some(2)));
    assert_eq!(back["revision"], 3, "{back}");
    assert_eq!(listed(&mut port, "bob-back")[0]["me"], false);

    // The owner's change of the whole list does the same, also for that row.
    let now = port.send(json!({"op":"roles","session":hash("owner")}));
    let revision = now["revision"].as_i64().unwrap();
    ok(&mut port, replace_channels("owner", revision, catalog(&[])));
    assert_eq!(ids(&mut port, "owner"), [&*moved]);
    assert_eq!(rows(&db).len(), 1);
    // A voice channel without an event can still get another type.
    let hall = replace_channels("owner", revision + 1, catalog(&["hall"]));
    ok(&mut port, hall);
    let request = retyped(&mut port, "owner", &["hall"], ("hall", "text"));
    ok(&mut port, request);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_change_meets_others_at_the_same_moment() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let mut other = second(&fixture);
    let refused = |error: &str| json!({"ok":false,"error":error});
    let party = outside("Party", soon(2));
    let id = created(&mut port, create("ann", &party, "a"));

    // Only one of two changes can follow what both have read.
    let named = |name: &str| with(party.clone(), "name", json!(name));
    let (first, late, met) = while_committing(
        &server_admin(&fixture),
        (
            &mut port,
            update("ann", &id, (1, "scheduled"), &named("One"), "b"),
        ),
        (
            &mut other,
            update("mod-2", &id, (1, "scheduled"), &named("Two"), "b-2"),
        ),
    );
    assert_eq!((first, met), (saved(&id, 2, false), true));
    assert_eq!(late, refused("conflict"));

    // The next ones wait to read the event, and something else is quicker.
    let none = roles(&mut other, "owner-2", &HOLDERS[1..], &[]);
    let mut nobody = with(none.clone(), "assignments", json!([]));
    nobody["revision"] = json!(none["revision"].as_i64().unwrap() + 1);
    let voice = ["lounge", "secret"];
    let text = retyped(&mut port, "owner", &voice, ("lounge", "text"));
    let mut during = while_reading(&fixture, "scheduled_events", (&mut port, &mut other));
    // Interest and a change are both kept.
    let shorter = update("ann", &id, (2, "scheduled"), &named("Three"), "c");
    let reply = during(shorter, interest("bob-2", &id, true));
    assert_eq!(reply, saved(&id, 3, false));
    let lounge = create("owner-2", &inside("lounge", soon(1)), "lounge");
    assert_eq!(during(text, lounge), refused("invalid"));
    assert_eq!(during(create("ann", &party, "d"), none), refused("denied"));
    let renamed = update("mod", &id, (3, "scheduled"), &named("Four"), "d-2");
    assert_eq!(during(renamed, nobody), refused("denied"));
    let gone = json!({"op":"delete_channel","session":hash("owner-2"),"channel":"lounge",
        "name":"lounge","request_id":"x"});
    let talk = inside("lounge", soon(1));
    assert_eq!(
        during(create("owner", &talk, "e"), gone),
        refused("not_found")
    );
    let muted = apply_timeout("owner-2", &member("mod"), 1, 600, "t");
    assert_eq!(during(interest("mod", &id, true), muted), refused("denied"));
    let kicked = kick("owner-2", &member("bob"), 1, "k");
    assert_eq!(
        during(interest("bob", &id, false), kicked),
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    // The event ends while somebody says that they are interested.
    let end = update("owner-2", &id, (3, "cancelled"), &named("Three"), "f");
    assert_eq!(
        during(interest("owner", &id, true), end),
        refused("not_found")
    );
    drop(during);
    assert!(rows(&db).is_empty());
    assert_eq!(entries(&db).len(), 5);
}

/// Members, a role and the counter are read once, however many events there are.
#[test]
#[ignore = "requires pinned MongoDB"]
fn a_list_reads_each_event_once() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    for n in 0..5 {
        created(
            &mut port,
            create("ann", &outside("Party", soon(n + 1)), &n.to_string()),
        );
    }
    let mut read = 0;
    for entry in fixture.profiled(|| assert_eq!(listed(&mut port, "bob").len(), 5)) {
        if entry.get_str("ns") == Ok("intercord.scheduled_events") {
            read += int(&entry, "docsExamined");
        }
    }
    assert_eq!(read, 5);
}
