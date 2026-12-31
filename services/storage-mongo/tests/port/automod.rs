//! Automatic moderation: who sets the rules, and what they may say.
use super::*;

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

pub fn words(list: &[&str]) -> Value {
    json!({"id":"words","name":"No fruit","enabled":true,"trigger_type":1,"keyword_filter":list,
        "allow_list":[],"exempt_roles":[],"exempt_channels":[]})
}

fn with(mut value: Value, field: &str, to: Value) -> Value {
    value[field] = to;
    value
}

pub fn save(seed: &str, revision: i64, request: &str, rules: Value) -> Value {
    json!({"op":"automod_save","session":hash(seed),"revision":revision,"rules":rules,
        "request_id":request})
}

fn read(seed: &str) -> Value {
    json!({"op":"automod_rules","session":hash(seed)})
}

/// The newest entries of the audit log about these rules, without their IDs.
fn entries(port: &mut Port, count: usize) -> Vec<Value> {
    let log = port.send(json!({"op":"audit_log","session":hash("owner"),"limit":count}));
    let mut found = log["entries"].as_array().unwrap().clone();
    for entry in &mut found {
        entry.as_object_mut().unwrap().remove("id");
    }
    found
}

/// Everything in the database but the rules, as text.
fn everything(db: &Database) -> String {
    let names = db.list_collection_names().run().checked();
    let rows = names
        .iter()
        .filter(|name| *name != "automod_rules")
        .flat_map(|name| {
            let rows = db
                .collection::<Document>(name)
                .find(doc! {})
                .run()
                .checked();
            rows.map(|row| row.checked().to_string())
                .collect::<Vec<_>>()
        });
    rows.collect()
}

/// Roles that are held by the members of the same name.
fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for name in ["owner", "bob", "manager", "mod"] {
        let joined = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(joined["revision"], 1, "{joined}");
    }
    let reply = port.send(roles(0, &["manager", "mod"]));
    assert_eq!(reply["ok"], true, "{reply}");
    port
}

fn roles(revision: i64, holders: &[&str]) -> Value {
    let role = |(position, (id, permissions)): (usize, (&str, u64))| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    // The moderator has every right that comes near.
    let near = 1 << 1 | 1 << 2 | 1 << 4 | 1 << 7 | 1 << 13 | 1 << 28 | 1 << 40;
    let roles = [("everyone", 101_440), ("mod", near), ("manager", 1 << 5)];
    let roles: Vec<_> = roles.into_iter().enumerate().map(role).collect();
    let assignments: Vec<_> = holders
        .iter()
        .map(|name| json!({"member":member(name),"generation":1,"roleIds":[name]}))
        .collect();
    json!({"op":"replace_roles","session":hash("owner"),"revision":revision,"roles":roles,
        "assignments":assignments,"channels":[{"id":"general","overwrites":[]}]})
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn rules_are_saved_once_by_whoever_manages_the_community() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let before = everything(&db);
    let first = with(words(&["bad", "worse"]), "custom_message", json!("No."));
    for seed in ["bob", "mod"] {
        port.reject(read(seed), "denied");
        port.reject(save(seed, 0, "s-1", json!([first])), "denied");
    }
    let numbered = |count: usize| -> Vec<_> {
        (0..count)
            .map(|n| with(words(&["bad"]), "id", json!(format!("r{n}"))))
            .collect()
    };
    let long = "x".repeat(61);
    let mention = |limit: i32| {
        let rule = with(words(&[]), "trigger_type", json!(5));
        with(rule, "mention_total_limit", json!(limit))
    };
    for bad in [
        json!(numbered(7)),
        json!([first, first]),
        json!([mention(5), with(mention(5), "id", json!("two"))]),
        json!([mention(0)]),
        json!([mention(51)]),
        json!([with(mention(5), "keyword_filter", json!(["bad"]))]),
        json!([with(words(&["bad"]), "mention_total_limit", json!(5))]),
        json!([with(words(&["bad"]), "trigger_type", json!(3))]),
        json!([words(&[])]),
        json!([words(&["**"])]),
        json!([words(&[&long])]),
        json!([words(&["a\u{1}b"])]),
        json!([words(&vec!["bad"; 101])]),
        json!([with(words(&["bad"]), "allow_list", json!(["*"]))]),
        json!([with(words(&["bad"]), "id", json!("a b"))]),
        json!([with(words(&["bad"]), "name", json!("two\nlines"))]),
        json!([with(
            words(&["bad"]),
            "custom_message",
            json!("x".repeat(151))
        )]),
        json!([with(words(&["bad"]), "custom_message", json!(null))]),
        json!([with(words(&["bad"]), "exempt_roles", json!(["everyone"]))]),
        json!([with(words(&["bad"]), "exempt_roles", json!(vec!["r"; 21]))]),
        json!([with(
            words(&["bad"]),
            "exempt_channels",
            json!(vec!["c"; 51])
        )]),
        json!([with(words(&["bad"]), "regex_patterns", json!([]))]),
    ] {
        port.reject(save("owner", 0, "s-1", bad), "invalid");
    }
    assert_eq!(everything(&db), before);
    let none = json!({"ok":true,"revision":0,"rules":[]});
    assert_eq!(port.send(read("owner")), none);

    let request = save("manager", 0, "s-1", json!([first]));
    let saved = |revision, retry| json!({"ok":true,"revision":revision,"retry":retry});
    assert_eq!(port.send(request.clone()), saved(1, false));
    let by = |action: i32, actor: &str, target: &str, changes: Value| json!({"action":action,"actor":member(actor),"target":target,"changes":changes});
    let made = by(
        140,
        "manager",
        "words",
        json!([{"key":"name","new":"No fruit"},
        {"key":"enabled","new":true}, {"key":"trigger_type","new":1},
        {"key":"custom_message","new":"No."}, {"key":"$add_keyword_filter","new":"bad, worse"}]),
    );
    assert_eq!(entries(&mut port, 1)[0], made);
    // A repeat, also after other changes, and the same ID for something else.
    let mut other = Port::start(&fixture);
    let resumed = other.send(proof(&member("owner"), "owner-2", None));
    assert_eq!(resumed["active"], true);
    let second = with(mention(5), "id", json!("mentions"));
    let changed = with(words(&["bad", "worst"]), "enabled", json!(false));
    assert_eq!(
        other.send(save("owner-2", 1, "s-2", json!([changed, second]))),
        saved(2, false)
    );
    assert_eq!(port.send(request.clone()), saved(1, true));
    port.reject(with(request.clone(), "rules", json!([])), "conflict");
    port.reject(
        with(request.clone(), "session", json!(hash("owner"))),
        "conflict",
    );
    port.reject(with(request, "request_id", json!("s-3")), "conflict");
    let expected = [
        by(
            140,
            "owner",
            "mentions",
            json!([{"key":"name","new":"No fruit"},
            {"key":"enabled","new":true}, {"key":"trigger_type","new":5},
            {"key":"mention_total_limit","new":5}]),
        ),
        by(
            141,
            "owner",
            "words",
            json!([{"key":"enabled","old":true,"new":false},
            {"key":"custom_message","old":"No."}, {"key":"$add_keyword_filter","new":"worst"},
            {"key":"$remove_keyword_filter","new":"worse"}]),
        ),
        made,
    ];
    let mut found = entries(&mut port, 3);
    // Both entries of one save can have the same millisecond.
    found[..2].sort_by_key(|entry| entry["action"].as_i64());
    assert_eq!(found, expected);
    // Nothing new is nothing to save or to log, in any order.
    let same = json!([
        second,
        with(changed.clone(), "keyword_filter", json!(["worst", "bad"]))
    ]);
    assert_eq!(port.send(save("owner", 2, "s-4", same)), saved(2, false));
    let now = json!({"ok":true,"revision":2,"rules":[changed, second]});
    assert_eq!(port.send(read("manager")), now);
    assert_eq!(
        port.send(save("owner", 2, "s-5", json!([second]))),
        saved(3, false)
    );
    assert_eq!(entries(&mut port, 1)[0]["action"], 142);
    let log = db.collection::<Document>("audit_log");
    let count = log.count_documents(doc! {"action": {"$gte": 140}});
    assert_eq!(count.run().checked(), 4);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_save_meets_other_changes_at_the_same_moment() {
    let fixture = Fixture::create();
    let mut left = start(&fixture);
    let mut right = Port::start(&fixture);
    for name in ["owner", "manager"] {
        let resumed = right.send(proof(&member(name), &format!("{name}-2"), None));
        assert_eq!(resumed["active"], true);
    }
    let rules = |word: &str| json!([words(&[word])]);
    // Only one of two saves can follow what both have read.
    let (first, second, met) = while_committing(
        &server_admin(&fixture),
        (&mut left, save("owner", 0, "s-1", rules("one"))),
        (&mut right, save("manager-2", 0, "s-2", rules("two"))),
    );
    assert_eq!((&first["revision"], met), (&json!(1), true), "{first}");
    assert_eq!(second, json!({"ok":false,"error":"conflict"}));
    assert_eq!(left.send(read("owner"))["rules"], rules("one"));

    // The manager loses the role while their save is on its way.
    let (taken, late, met) = while_committing(
        &server_admin(&fixture),
        (&mut left, roles(1, &["mod"])),
        (&mut right, save("manager-2", 1, "s-3", rules("two"))),
    );
    assert_eq!((&taken["ok"], met), (&json!(true), true), "{taken}");
    assert_eq!(late, json!({"ok":false,"error":"denied"}));

    // The rules and their entry are saved together or not at all.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands":["insert"],"namespace":"intercord.audit_log","errorCode":8000},
    );
    right.reject(save("owner-2", 1, "s-4", rules("two")), "unavailable");
    fixture.fail_commands("off", doc! {});
    assert_eq!(left.send(read("owner"))["rules"], rules("one"));

    // Nobody learned that this commit took effect. The repeat finds it.
    let request = save("owner", 1, "s-5", rules("two"));
    undecided(&fixture, &mut left, request.clone());
    let (reply, _) = within(&mut left, HELD_MS, request);
    assert_eq!(reply, json!({"ok":true,"revision":2,"retry":true}));

    fixture.skip_final_check("it damages the rules");
    let stored = fixture.database().collection::<Document>("automod_rules");
    let damage = doc! {"$set": {"rules.0.keyword_filter": ["*"]}};
    stored.update_one(doc! {}, damage).run().checked();
    left.reject(read("owner"), "unavailable");
    left.reject(save("owner", 2, "s-6", json!([])), "unavailable");
}
