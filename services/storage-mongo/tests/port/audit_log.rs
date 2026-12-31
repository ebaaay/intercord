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
    // That has an entry too. See the tests of the other actions.
    log(&fixture.database()).drop().run().checked();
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
    log(&db).drop().run().checked();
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

/// Send a request twice, and compare the entry that the first one adds. The
/// second adds none, and neither does a request that is refused.
fn logs(port: &mut Port, db: &Database, request: Value, expected: Value) -> Value {
    let before = stored(db);
    let reply = port.send(request.clone());
    let wanted = before + u64::from(expected != Value::Null);
    assert_eq!(stored(db), wanted, "{request}: {reply}");
    port.send(request.clone());
    assert_eq!(stored(db), wanted, "a repeat of {request}");
    if expected != Value::Null {
        let mut entry = port.send(read("owner", 1))["entries"][0].take();
        let entry = entry.as_object_mut().unwrap();
        entry.remove("id");
        assert_eq!(entry.remove("actor"), Some(json!(member("owner"))));
        assert_eq!(json!(entry), expected, "{request}: {reply}");
    }
    reply
}

fn by_owner(op: &str, body: Value) -> Value {
    let mut request = body;
    request["op"] = json!(op);
    request["session"] = json!(hash("owner"));
    request["request_id"] = json!(test_nonce());
    request
}

const NONE: Value = Value::Null;

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_whole_list_has_one_entry_with_every_difference_that_fits() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "one"]);
    let db = fixture.database();
    let role = |id: &str, name: &str, position: i32, permissions: &str| {
        json!({"id":id,"name":name,"position":position,"color":null,"hoist":false,
            "permissions":permissions})
    };
    let mut lists = json!({"op":"replace_roles","session":hash("owner"),"revision":0,
        "roles":[role("everyone", "@everyone", 0, "68608"), role("helper", "Helper", 1, "0")],
        "assignments":[{"member":member("one"),"generation":1,"roleIds":["helper"]}],
        "channels":[{"id":"general","overwrites":[
            {"type":"role","id":"helper","allow":"0","deny":"2048"}]}]});
    let expected = json!({"action":31,"changes":[
        {"key":"$add","id":member("one"),"about":"helper","new":"Helper"},
        {"key":"permissions","id":"everyone","old":"563327910775872","new":"68608"},
        {"key":"name","id":"helper","new":"Helper"},
        {"key":"permissions","id":"helper","new":"0"},
        {"key":"hoist","id":"helper","new":false},
        {"key":"position","id":"helper","new":1},
        {"key":"allow","id":"general","about":"helper","new":"0"},
        {"key":"deny","id":"general","about":"helper","new":"2048"}]});
    logs(&mut port, &db, lists.clone(), expected);
    // Saving the same again is accepted and changes nothing.
    lists["revision"] = json!(1);
    assert_eq!(logs(&mut port, &db, lists.clone(), NONE)["ok"], true);

    let channels = json!([{"id":"general","topic":"New"},
        {"id":"help","name":"Help","type":"forum","forum":{"guidelines":"Be kind.",
            "tags":[{"id":"bug","name":"Bug","required":false,"restricted":true}]}}]);
    let expected = json!({"action":11,"changes":[
        {"key":"topic","id":"general","new":"New"},
        {"key":"name","id":"help","new":"Help"},
        {"key":"type","id":"help","new":"forum"},
        {"key":"position","id":"help","new":1},
        {"key":"rate_limit_per_user","id":"help","new":0},
        {"key":"guidelines","id":"help","new":"Be kind."},
        {"key":"synced","id":"help","new":false},
        {"key":"available_tags","id":"help","new":"Bug (moderated)"}]});
    let request = replace_channels("owner", 2, channels.clone());
    logs(&mut port, &db, request, expected);
    let same = logs(
        &mut port,
        &db,
        replace_channels("owner", 3, channels.clone()),
        NONE,
    );
    assert_eq!(same["ok"], true);
    // Another tag with the same name is a change, although it looks the same.
    let mut retagged = channels;
    retagged[1]["forum"]["tags"][0]["id"] = json!("bug-2");
    let expected = json!({"action":11,"changes":[{"key":"available_tags","id":"help",
        "old":"Bug (moderated)","new":"Bug (moderated)"}]});
    logs(
        &mut port,
        &db,
        replace_channels("owner", 4, retagged),
        expected,
    );

    // Too much for one entry, which says so.
    lists["revision"] = json!(5);
    lists["roles"]
        .as_array_mut()
        .unwrap()
        .extend((2..10).map(|n| role(&format!("r{n}"), "More", n, "0")));
    let before = stored(&db);
    assert_eq!(port.send(lists)["ok"], true);
    assert_eq!(stored(&db), before + 1);
    let entry = port.send(read("owner", 1))["entries"][0].take();
    assert_eq!(entry["changes"].as_array().unwrap().len(), 25);
    assert_eq!(entry["cut"], true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn every_other_action_has_one_entry_that_says_what_changed() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "one", "two"]);
    let db = fixture.database();
    let mut run = |request, expected| logs(&mut port, &db, request, expected);

    let make = |name: &str, kind: &str, parent: Value| {
        by_owner(
            "create_channel",
            json!({"name":name,"type":kind,"parent":parent}),
        )
    };
    // The ID comes with the answer, so ask first and compare after.
    let id_of = |request: &Value| {
        let seed = json!([[ORIGIN, COMMUNITY], member("owner"), request["request_id"]]);
        json!(format!("c-{}", &hash(&seed.to_string())[..32]))
    };
    let request = make("Top", "category", NONE);
    let top = id_of(&request);
    run(
        request,
        json!({"action":10,"target":top,"changes":[
        {"key":"name","new":"Top"}, {"key":"type","new":"category"},
        {"key":"position","new":1}, {"key":"rate_limit_per_user","new":0},
        {"key":"synced","new":false}]}),
    );
    let request = make("plans", "text", top.clone());
    let plans = id_of(&request);
    run(
        request,
        json!({"action":10,"target":plans,"changes":[
        {"key":"name","new":"plans"}, {"key":"type","new":"text"},
        {"key":"parent_id","new":top}, {"key":"position","new":2},
        {"key":"rate_limit_per_user","new":0}, {"key":"synced","new":true}]}),
    );
    let on_plans = |op: &str, mut body: Value| {
        body["channel"] = plans.clone();
        by_owner(op, body)
    };
    let edits = json!({"changes":{"name":{"from":"plans","to":"news"},
        "slowmode":{"from":0,"to":5}}});
    run(
        on_plans("update_channel", edits.clone()),
        json!({"action":11,"target":plans,
        "changes":[{"key":"name","old":"plans","new":"news"},
            {"key":"rate_limit_per_user","old":0,"new":5}]}),
    );
    let same = run(on_plans("update_channel", edits), NONE);
    assert_eq!(
        (&same["ok"], &same["changed"]),
        (&json!(true), &json!(false))
    );
    let rule = |from: [&str; 2], to: [&str; 2]| {
        on_plans(
            "update_channel_permissions",
            json!({"changes":[{"type":"role","id":"everyone",
            "from":{"allow":from[0],"deny":from[1]},"to":{"allow":to[0],"deny":to[1]}}]}),
        )
    };
    let bits = |field: &str, old: Option<&str>, new: Option<&str>| {
        let mut change = json!({"key":field,"about":"everyone"});
        for (side, value) in [("old", old), ("new", new)] {
            if let Some(value) = value {
                change[side] = json!(value);
            }
        }
        change
    };
    run(
        rule(["0", "0"], ["1024", "0"]),
        json!({"action":13,"target":plans,"changes":[
        {"key":"synced","old":true,"new":false},
        bits("allow", None, Some("1024")), bits("deny", None, Some("0"))]}),
    );
    run(
        rule(["1024", "0"], ["0", "2048"]),
        json!({"action":14,"target":plans,"changes":[
        bits("allow", Some("1024"), Some("0")), bits("deny", Some("0"), Some("2048"))]}),
    );
    run(
        rule(["0", "2048"], ["0", "0"]),
        json!({"action":15,"target":plans,"changes":[
        bits("allow", Some("0"), None), bits("deny", Some("2048"), None)]}),
    );
    run(
        on_plans("sync_channel_permissions", json!({"from":[]})),
        json!({"action":14,
        "target":plans,"changes":[{"key":"synced","old":false,"new":true}]}),
    );
    run(
        on_plans(
            "move_channel",
            json!({"from":{"parent":top,"after":null},
            "to":{"parent":null,"after":null}}),
        ),
        json!({"action":11,"target":plans,"changes":[
            {"key":"parent_id","old":top}, {"key":"position","old":2,"new":0},
            {"key":"synced","old":true,"new":false}]}),
    );
    run(
        on_plans(
            "move_channel",
            json!({"from":{"parent":null,"after":null},
            "to":{"parent":null,"after":"general"}}),
        ),
        json!({"action":16,"target":plans,"changes":[{"key":"position","old":0,"new":1}]}),
    );
    run(
        on_plans("delete_channel", json!({"name":"news"})),
        json!({"action":12,"target":plans,"changes":[
            {"key":"name","old":"news"}, {"key":"type","old":"text"},
            {"key":"position","old":1}, {"key":"rate_limit_per_user","old":5},
            {"key":"synced","old":false}]}),
    );

    // Roles. The host picks their IDs, so look at the entry with the answer.
    let make = |port: &mut Port, name: &str| {
        let reply = port.send(by_owner(
            "role_create",
            json!({"name":name,"color":"#123456",
            "hoist":true,"permissions":"0"}),
        ));
        let id = reply["role"]["id"].clone();
        let entry = port.send(read("owner", 1))["entries"][0].take();
        assert_eq!((&entry["action"], &entry["target"]), (&json!(30), &id));
        assert_eq!(
            entry["changes"],
            json!([{"key":"name","new":name},
            {"key":"permissions","new":"0"}, {"key":"color","new":"#123456"},
            {"key":"hoist","new":true}, {"key":"position","new":1}])
        );
        id
    };
    let (first, second) = (make(&mut port, "First"), make(&mut port, "Second"));
    let mut run = |request, expected| logs(&mut port, &db, request, expected);
    run(
        by_owner(
            "role_update",
            json!({"role":first,"from":{"permissions":"0","color":"#123456"},
            "to":{"permissions":"2","color":null}}),
        ),
        json!({"action":31,"target":first,"changes":[
            {"key":"permissions","old":"0","new":"2"}, {"key":"color","old":"#123456"}]}),
    );
    let order =
        |from: [&Value; 2], to: [&Value; 2]| by_owner("role_move", json!({"from":from,"to":to}));
    let mut moved = [
        (
            first.as_str(),
            json!({"key":"position","id":first,"old":2,"new":1}),
        ),
        (
            second.as_str(),
            json!({"key":"position","id":second,"old":1,"new":2}),
        ),
    ];
    moved.sort_by_key(|(id, _)| *id);
    run(
        order([&first, &second], [&second, &first]),
        json!({"action":33,"changes":moved.map(|(_, change)| change)}),
    );
    run(order([&second, &first], [&second, &first]), NONE);
    let hold = |give: bool| {
        by_owner(
            "member_role",
            json!({"member":member("two"),"generation":1,"role":first,
            "give":give}),
        )
    };
    for (give, key) in [(true, "$add"), (false, "$remove")] {
        run(
            hold(give),
            json!({"action":25,"target":member("two"),
            "changes":[{"key":key,"about":first,"new":"First"}]}),
        );
        run(hold(give), NONE);
    }
    run(
        by_owner("role_delete", json!({"role":second})),
        json!({"action":32,"target":second,"changes":[
            {"key":"name","old":"Second"}, {"key":"permissions","old":"0"},
            {"key":"color","old":"#123456"}, {"key":"hoist","old":true},
            {"key":"position","old":2}]}),
    );

    // Settings and invites.
    let shown = "A community for classic games, hardware and high scores.";
    run(
        by_owner(
            "update_settings",
            json!({"revision":0,"name":"Arcade","description":null,
            "direct":false,"from":{"name":"Retro Games","description":shown,"direct":true}}),
        ),
        json!({"action":1,"changes":[{"key":"name","old":"Retro Games","new":"Arcade"},
            {"key":"description","old":shown}, {"key":"direct","old":true,"new":false}]}),
    );
    let code = hash("invite code");
    let reply = port.send(by_owner(
        "invite_create",
        json!({"digest":code,"max_age":3600,
        "max_uses":5}),
    ));
    let invite = reply["invite"]["id"].clone();
    let mut entry = port.send(read("owner", 1))["entries"][0].take();
    entry.as_object_mut().unwrap().remove("id");
    assert_eq!(
        entry,
        json!({"action":40,"actor":member("owner"),"target":invite,
        "changes":[{"key":"max_age","new":3600}, {"key":"max_uses","new":5}]})
    );
    logs(
        &mut port,
        &db,
        by_owner("invite_revoke", json!({"invite":invite})),
        json!({"action":42,"target":invite,"changes":[{"key":"uses_left","old":5},
            {"key":"inviter_id","old":member("owner")}]}),
    );

    // Messages and threads. What a member does with their own is not logged.
    let mut say = |seed: &str| {
        let mut request = post(seed, "Secret words");
        request["nonce"] = json!(test_nonce());
        logs(&mut port, &db, request, NONE)["message"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let [theirs, own, owners] = [say("one"), say("one"), say("owner")];
    let delete = |seed: &str, id: &str| message_actions::delete(seed, "general", id, &test_nonce());
    logs(&mut port, &db, delete("one", &owners), NONE);
    logs(&mut port, &db, delete("one", &own), NONE);
    logs(
        &mut port,
        &db,
        delete("owner", &theirs),
        json!({"action":72,"target":member("one"),
        "channel":"general","count":1}),
    );
    let current = port.send(json!({"op":"roles","session":hash("owner")}))["revision"].as_i64();
    let mut channels = forum_channels("Be kind.", forum_tags(&[("bug", "Bug", false, false)]));
    channels
        .as_array_mut()
        .unwrap()
        .push(json!({"id":top,"name":"Top","type":"category","position":2}));
    let reply = port.send(replace_channels("owner", current.unwrap(), channels));
    assert_eq!(reply["ok"], true, "{reply}");
    let thread = forum_post(
        "one",
        "help",
        &test_nonce(),
        "Secret title",
        &[],
        "Secret words",
    );
    let thread = port.send(thread)["thread"]["id"].clone();
    let update = |seed: &str, pinned, locked| {
        forum_update(
            seed,
            thread.as_str().unwrap(),
            &test_nonce(),
            pinned,
            locked,
            None,
        )
    };
    logs(&mut port, &db, update("one", Some(true), None), NONE);
    logs(
        &mut port,
        &db,
        update("owner", Some(true), Some(false)),
        json!({"action":111,
        "target":thread,"channel":"help","changes":[{"key":"pinned","old":false,"new":true}]}),
    );
    logs(&mut port, &db, update("owner", Some(true), None), NONE);
    let mut archive = update("owner", None, None);
    for (archived, was) in [(true, false), (false, true)] {
        archive["archived"] = json!(archived);
        archive["nonce"] = json!(test_nonce());
        logs(
            &mut port,
            &db,
            archive.clone(),
            json!({"action":111,"target":thread,"channel":"help",
            "changes":[{"key":"archived","old":was,"new":archived}]}),
        );
    }

    // The new owner reads that they are.
    let consent = json!({"op":"consent_ownership","session":hash("two"),"revision":0});
    logs(&mut port, &db, consent, NONE);
    let before = stored(&db);
    let transfer = by_owner(
        "transfer_ownership",
        json!({"target":member("two"),
        "target_generation":1,"revision":0}),
    );
    assert_eq!(port.send(transfer.clone())["retry"], false);
    assert_eq!(port.send(transfer)["retry"], true);
    assert_eq!(stored(&db), before + 1);
    let entry = port.send(read("two", 1))["entries"][0].take();
    assert_eq!(
        (&entry["action"], &entry["changes"]),
        (
            &json!(1),
            &json!([
        {"key":"owner_id","old":member("owner"),"new":member("two")}])
        )
    );

    let all = log(&db).find(doc! {}).run().checked();
    let all = all.map(|row| row.checked().to_string()).collect::<String>();
    assert!(!all.contains("Secret") && !all.contains(&code));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn the_gateway_shows_the_log_with_the_real_worker() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    // The gateway takes only IDs of 32 bytes.
    let [owner, plain, target] = ["c", "g", "k"].map(|one| format!("m_{}", one.repeat(43)));
    for (id, seed) in [(&owner, "owner"), (&plain, "plain"), (&target, "target")] {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    let assigned = json!([{"member":&target,"generation":1,"roleIds":["writer"]}]);
    let kicked = with(kick("owner", &target, 1, "k"), "reason", json!("Spam"));
    for request in [
        role_replace("owner", 0, assigned, json!([])),
        apply_timeout("owner", &target, 1, 60, "t"),
        kicked,
    ] {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    }
    drop(port);
    let tokens = ["owner", "plain"].map(|name| format!("{}A", &hash(name)[..42]));
    let resume = [0, 1].map(|n| proof([&owner, &plain][n], &tokens[n], None));
    let file = fixture.dir.join("audit-log.json");
    let body = json!({"tokens":tokens,"resume":resume,"target":&target});
    fs::write(&file, body.to_string()).unwrap();
    let mut mix = std::process::Command::new("mix");
    fixture.configure(&mut mix);
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args(["run", "--no-start"])
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/port/audit_log.exs"
        ))
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(&file)
        .output()
        .unwrap();
    let said = [output.stdout, output.stderr].map(|text| String::from_utf8(text).unwrap());
    assert!(output.status.success(), "{}\n{}", said[0], said[1]);
}
