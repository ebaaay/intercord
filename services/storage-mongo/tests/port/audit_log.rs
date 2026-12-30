//! The audit log: one entry for each real action, and who may read it.
use super::*;

const DAY_MS: i64 = 24 * 60 * 60 * 1_000;
/// Discord's count starts in 2015.
const EPOCH: i64 = 1_420_070_400_000;

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn read(seed: &str, limit: usize) -> Value {
    json!({"op":"audit_log","session":hash(seed),"limit":limit})
}

fn with(mut request: Value, field: &str, value: Value) -> Value {
    request[field] = value;
    request
}

fn act(op: &str, seed: &str, target: &str, generation: Option<i64>, request_id: &str) -> Value {
    let request = json!({"op":op,"session":hash(seed),"target":member(target),
        "request_id":request_id});
    match generation {
        Some(generation) => with(request, "target_generation", json!(generation)),
        None => request,
    }
}

/// The moderator may do everything here but read the log, and the viewer may
/// do nothing else.
fn assign(port: &mut Port, assignments: &[(&str, &str)]) {
    let current = port.send(json!({"op":"roles","session":hash("owner")}));
    let role = |id: &str, position: i32, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let assignments = assignments
        .iter()
        .map(|(name, role)| json!({"member":member(name),"generation":1,"roleIds":[role]}))
        .collect::<Vec<_>>();
    let reply = port.send(json!({"op":"replace_roles","session":hash("owner"),
        "revision":current["revision"],"assignments":assignments,
        "roles":[role("everyone", 0, 68_608), role("viewer", 1, 1 << 7),
            role("mod", 2, 1 << 1 | 1 << 2 | 1 << 40)],
        "channels":[{"id":"general","overwrites":[]}]}));
    assert_eq!(reply["ok"], true, "{reply}");
}

fn start(fixture: &Fixture, names: &[&str]) -> Port {
    let mut port = Port::start(fixture);
    for name in names {
        let joined = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(joined["revision"], 1, "{name}: {joined}");
    }
    port
}

fn log(db: &Database) -> mongodb::sync::Collection<Document> {
    db.collection("audit_log")
}

fn stored(db: &Database) -> u64 {
    log(db).count_documents(doc! {}).run().checked()
}

/// An entry as the worker writes it, made at this time.
fn entry(community: &str, at: i64, low: i64, actor: &str, action: i32) -> Document {
    doc! {
        "_id": {"origin":ORIGIN,"community":community,"entry":((at - EPOCH) << 22) | low},
        "action": action, "actor": member(actor), "createdAt": DateTime::from_millis(at),
        "target": member("target"),
    }
}

fn now() -> i64 {
    DateTime::now().timestamp_millis()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn each_real_action_has_one_entry_and_nothing_else_has() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "mod", "viewer", "plain", "target"]);
    assign(&mut port, &[("mod", "mod"), ("viewer", "viewer")]);
    let mut other = Port::start(&fixture);
    assert_eq!(
        other.send(proof(&member("viewer"), "viewer-2", None))["active"],
        true
    );
    let empty = json!({"ok":true,"entries":[],"next":null});
    assert_eq!(port.send(read("viewer", 50)), empty);

    let target = member("target");
    let timeout = |seconds, id: &str| apply_timeout("mod", &target, 1, seconds, id);
    let because = |request, reason: &str| with(request, "reason", json!(reason));
    // Each accepted request is sent twice, and each refused one once.
    let mut until = vec![];
    for (request, accepted) in [
        (
            act("remove_timeout", "mod", "target", Some(1), "none"),
            false,
        ),
        (act("unban", "mod", "target", None, "none"), false),
        (apply_timeout("plain", &target, 1, 60, "no"), false),
        (apply_timeout("mod", &member("owner"), 1, 60, "no"), false),
        (because(timeout(600, "t-1"), "Spam"), true),
        (timeout(900, "t-1"), false),
        (timeout(300, "t-2"), true),
        (act("remove_timeout", "mod", "target", Some(1), "t-3"), true),
        (
            act("remove_timeout", "mod", "target", Some(1), "t-4"),
            false,
        ),
        (kick("plain", &target, 1, "no"), false),
        (kick("mod", &target, 2, "no"), false),
        (because(kick("mod", &target, 1, "k-1"), "Rude"), true),
        (kick("mod", &target, 1, "k-2"), false),
        (act("ban", "plain", "target", None, "no"), false),
        (
            because(act("ban", "mod", "target", None, "b-1"), "Worse"),
            true,
        ),
        (act("ban", "mod", "target", None, "b-2"), false),
        (
            because(act("unban", "mod", "target", None, "u-1"), "Sorry"),
            true,
        ),
        (act("unban", "mod", "target", None, "u-2"), false),
        // One entry, although this ban also ends a membership.
        (act("ban", "owner", "plain", None, "b-3"), true),
    ] {
        let reply = port.send(request.clone());
        assert_eq!(reply["ok"], accepted, "{request}: {reply}");
        if accepted {
            until.extend(reply["until"].as_i64());
            assert_eq!(port.send(request)["retry"], true);
        }
    }
    let [first, second] = until[..] else {
        panic!("{until:?}")
    };
    let iso = |ms: i64| DateTime::from_millis(ms).try_to_rfc3339_string().unwrap();
    let ends = |old: Option<i64>, new: Option<i64>| {
        let mut change = json!({"key":"communication_disabled_until"});
        for (field, value) in [("old", old), ("new", new)] {
            if let Some(value) = value {
                change[field] = json!(iso(value));
            }
        }
        json!([change])
    };
    let expected = [
        json!({"action":22,"actor":member("owner"),"target":member("plain")}),
        json!({"action":23,"actor":member("mod"),"target":target,"reason":"Sorry"}),
        json!({"action":22,"actor":member("mod"),"target":target,"reason":"Worse"}),
        json!({"action":20,"actor":member("mod"),"target":target,"reason":"Rude"}),
        json!({"action":24,"actor":member("mod"),"target":target,
            "changes":ends(Some(second), None)}),
        json!({"action":24,"actor":member("mod"),"target":target,
            "changes":ends(Some(first), Some(second))}),
        json!({"action":24,"actor":member("mod"),"target":target,"reason":"Spam",
            "changes":ends(None, Some(first))}),
    ];
    // Whoever holds the right reads the same on every worker.
    let page = port.send(read("viewer", 50));
    assert_eq!(other.send(read("viewer-2", 50)), page);
    assert_eq!(port.send(read("owner", 50)), page);
    assert_eq!(page["next"], Value::Null);
    let mut found = page["entries"].as_array().unwrap().clone();
    let ids: Vec<i64> = found
        .iter_mut()
        .map(|entry| entry.as_object_mut().unwrap().remove("id").unwrap())
        .map(|id| id.as_str().unwrap().parse().unwrap())
        .collect();
    assert_eq!(found, expected);
    // They follow time, and their other bits do not count.
    assert!(ids.windows(2).all(|pair| pair[0] > pair[1]));
    assert!(ids
        .iter()
        .all(|id| (now() - EPOCH - (id >> 22)).abs() < 120_000));
    let low: Vec<_> = ids.iter().map(|id| id & 0x3f_ffff).collect();
    assert!(
        low.windows(2).any(|pair| pair[0].abs_diff(pair[1]) > 50),
        "{low:?}"
    );

    // Every other right is not enough.
    port.reject(read("mod", 50), "denied");
    for bad in [json!(0), json!(51), json!("5"), json!(null)] {
        port.reject(with(read("owner", 1), "limit", bad), "invalid");
    }
    for (field, bad) in [
        ("before", json!("0")),
        ("before", json!(5)),
        ("actor", json!("owner")),
        ("action", json!(0)),
        ("action", json!(null)),
    ] {
        port.reject(with(read("owner", 1), field, bad), "invalid");
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_action_and_its_entry_are_saved_together_or_not_at_all() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "one", "two", "three"]);
    let db = fixture.database();
    // The entry cannot be written, so nobody is kicked, banned or timed out.
    let one = member("one");
    for request in [
        kick("owner", &one, 1, "k"),
        act("ban", "owner", "one", None, "b"),
        apply_timeout("owner", &one, 1, 60, "t"),
    ] {
        fixture.fail_commands(
            doc! {"times": 1},
            doc! {"failCommands":["insert"],"namespace":"intercord.audit_log","errorCode":8000},
        );
        port.reject(request, "unavailable");
        fixture.fail_commands("off", doc! {});
    }
    assert_eq!(port.send(history("one"))["ok"], true);
    let receipts = doc! {"_id.request": {"$exists": true}};
    let audit = db.collection::<Document>("audit");
    assert_eq!(audit.count_documents(receipts).run().checked(), 0);
    assert_counts(&db, &[("bans", 0), ("member_timeouts", 0)]);
    assert_eq!(stored(&db), 0);

    // The first commit fails, and the transaction runs again.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands":["commitTransaction"],"errorCode":251,
        "errorLabels":["TransientTransactionError"]},
    );
    assert_eq!(port.send(kick("owner", &one, 1, "k"))["retry"], false);
    assert_eq!(stored(&db), 1);

    // Nobody learned that the commit took effect. The repeat finds it.
    let request = kick("owner", &member("two"), 1, "k-2");
    undecided(&fixture, &mut port, request.clone());
    let (reply, _) = within(&mut port, HELD_MS, request);
    assert_eq!(reply["retry"], true, "{reply}");
    assert_eq!(stored(&db), 2);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn entries_go_after_45_days_and_stay_in_their_community() {
    const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "one"]);
    let db = fixture.database();
    let old = now() - 45 * DAY_MS;
    // Two minutes on either side, for a slow machine.
    let (gone, kept) = (old - 120_000, old + 120_000);
    let mut rows: Vec<_> = (0..25)
        .map(|n| entry(COMMUNITY, gone - n * 1_000, n, "owner", 20))
        .collect();
    rows.push(entry(COMMUNITY, kept, 1, "owner", 22));
    rows.extend((0..3).map(|n| entry(OTHER, gone, n, "owner", 20)));
    rows.push(entry(OTHER, now(), 4, "owner", 20));
    log(&db).insert_many(rows).run().checked();

    let actions = |port: &mut Port| {
        let page = port.send(read("owner", 50));
        assert_eq!(page["next"], Value::Null);
        let entries = page["entries"].as_array().unwrap().iter();
        entries
            .map(|entry| entry["action"].as_i64().unwrap())
            .collect::<Vec<_>>()
    };
    let count = |filter: Document| log(&db).count_documents(filter).run().checked();
    let before =
        |ms: i64| doc! {"_id.community":COMMUNITY,"createdAt":{"$lt":DateTime::from_millis(ms)}};
    // Reading leaves the old ones out and removes nothing.
    assert_eq!(actions(&mut port), [22]);
    assert_eq!(count(before(old)), 25);

    let one = member("one");
    for (seconds, left) in [(60, 5), (120, 0), (180, 0)] {
        let id = format!("t-{seconds}");
        let reply = port.send(apply_timeout("owner", &one, 1, seconds, &id));
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(count(before(old)), left);
        if left > 0 {
            // The oldest went first.
            assert_eq!(count(before(gone - 5_000 + 1)), 0);
        }
    }
    assert_eq!(actions(&mut port), [24, 24, 24, 22]);
    assert_eq!(count(doc! {"_id.community": OTHER}), 4);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn pages_and_filters_miss_nothing_and_end_with_the_right() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "viewer"]);
    assign(&mut port, &[("viewer", "viewer")]);
    let db = fixture.database();
    // Newest first: 600 by the owner, but the first, the 300th and the last.
    let start = now() - DAY_MS;
    let rare = [0, 299, 599];
    let rows: Vec<_> = (0..600)
        .map(|n| match rare.contains(&n) {
            true => entry(COMMUNITY, start - n * 1_000, 9, "viewer", 22),
            false => entry(COMMUNITY, start - n * 1_000, 9, "owner", 20),
        })
        .collect();
    let ids: Vec<_> = rows
        .iter()
        .map(|row| {
            row.get_document("_id")
                .unwrap()
                .get_i64("entry")
                .unwrap()
                .to_string()
        })
        .collect();
    log(&db).insert_many(rows).run().checked();

    let pages = |port: &mut Port, request: &Value| {
        let (mut request, mut pages) = (request.clone(), vec![]);
        loop {
            let page = port.send(request.clone());
            let entries = page["entries"].as_array().expect("a page").iter();
            let found = entries.map(|entry| entry["id"].as_str().unwrap().to_owned());
            pages.push(found.collect::<Vec<_>>());
            if page["next"] == Value::Null {
                return pages;
            }
            request["before"] = page["next"].clone();
        }
    };
    let all = pages(&mut port, &read("viewer", 50));
    assert_eq!(all.len(), 12);
    assert_eq!(all.concat(), ids);
    // One page of a filter looks at 500 entries at most, and says where it ended.
    let picked: Vec<_> = rare.iter().map(|n| ids[*n as usize].clone()).collect();
    for (field, value) in [("actor", json!(member("viewer"))), ("action", json!(22))] {
        let request = with(read("viewer", 50), field, value);
        assert_eq!(port.send(request.clone())["next"], ids[499]);
        assert_eq!(pages(&mut port, &request), [&picked[..2], &picked[2..]]);
        let one_by_one = with(request, "limit", json!(1));
        assert_eq!(pages(&mut port, &one_by_one).concat(), picked);
    }
    let none = with(read("viewer", 50), "action", json!(23));
    assert_eq!(pages(&mut port, &none), [&picked[..0], &picked[..0]]);

    // Large entries end a page early, without a gap.
    let quotes = "\"".repeat(250);
    let wide: Vec<_> = (0..50)
        .map(|n| {
            let mut row = entry(COMMUNITY, now() - n * 1_000, 9, "owner", 24);
            let changes: Vec<_> = (0..14)
                .map(|n| doc! {"key": n.to_string(), "old": &quotes, "new": &quotes})
                .collect();
            row.insert("changes", changes);
            row
        })
        .collect();
    log(&db).insert_many(wide).run().checked();
    let first = port.send_raw(read("viewer", 50).to_string().as_bytes());
    assert!(
        (400 * 1024..512 * 1024).contains(&first.len()),
        "{}",
        first.len()
    );
    let all = pages(&mut port, &read("viewer", 50));
    assert!(all[0].len() < 50);
    assert_eq!(all.concat().len(), 650);
    assert_eq!(all.concat()[50..], ids);

    // Without the right, the next page is refused at once.
    let next = with(read("viewer", 50), "before", json!(ids[49]));
    assert_eq!(port.send(next.clone())["ok"], true);
    assign(&mut port, &[]);
    port.reject(next, "denied");
    fixture.skip_final_check("it damages an entry");
    // A damaged entry stops the page and is not left out in silence.
    log(&db)
        .update_one(
            doc! {"_id.entry": ids[0].parse::<i64>().unwrap()},
            doc! {"$set":{"text":"x"}},
        )
        .run()
        .checked();
    port.reject(with(read("owner", 50), "action", json!(22)), "unavailable");
}
