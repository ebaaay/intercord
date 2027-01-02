//! Automatic moderation: who sets the rules, what they refuse and for whom.
use super::message_actions::{delete, edit, page, reply, say};
use super::*;

/// In every text that a rule refuses here, and nowhere else.
const SECRET: &str = "zanahoria";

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

fn blocks(db: &Database) -> u64 {
    let log = db.collection::<Document>("audit_log");
    log.count_documents(doc! {"action": 143}).run().checked()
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
    for name in ["owner", "bob", "manager", "admin", "friend", "mod"] {
        let joined = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(joined["revision"], 1, "{joined}");
    }
    let reply = port.send(roles(0, &["manager", "admin", "friend", "mod"]));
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
    let roles = [
        ("everyone", 101_440 | 1 << 49),
        ("friend", 0),
        ("mod", near),
        ("manager", 1 << 5),
        ("admin", 1 << 3),
    ];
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

/// With a forum "help".
fn with_forum(fixture: &Fixture) -> Port {
    let mut port = start(fixture);
    let forum = forum_channels("Be kind.", forum_tags(&[("bug", "Bug", false, false)]));
    accepted(&mut port, replace_channels("owner", 1, forum));
    port
}

fn accepted(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request.clone());
    assert_eq!(reply["ok"], true, "{request}: {reply}");
    reply
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn every_way_to_write_refuses_a_text_and_keeps_nothing_of_it() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = with_forum(&fixture);
    let old = say("bob", "general", "old", &format!("Old {SECRET}"));
    accepted(&mut port, old.clone());
    accepted(&mut port, say("bob", "general", "fine", "Fine"));
    let thread = accepted(
        &mut port,
        forum_post("bob", "help", &test_nonce(), "Title", &[], "Text"),
    );
    let thread = thread["thread"]["id"].as_str().unwrap().to_owned();
    let rule = with(words(&["zanaho*"]), "custom_message", json!("Be kind."));
    accepted(&mut port, save("owner", 0, "s", json!([rule])));
    // What was posted before stays, and its exact repeat is answered.
    assert_eq!(port.send(old)["replay"], true);
    accepted(&mut port, delete("owner", "general", "msg-1", "gone"));

    let bad = format!("My ZANA\u{200b}HORIAS, {SECRET}!");
    let bad = bad.as_str();
    let nonce = test_nonce();
    let open = |title: &str, text: &str| forum_post("bob", "help", &test_nonce(), title, &[], text);
    for (n, (request, channel)) in [
        (say("bob", "general", "again", bad), "general"),
        (reply("bob", "general", "r", bad, "msg-2"), "general"),
        (discord_post::write("bob", "general", "v10", bad), "general"),
        (edit("bob", "general", "msg-2", "e", bad), "general"),
        (
            super::polls::poll_of("bob", "general", "q", bad, &["Yes"]),
            "general",
        ),
        (
            super::polls::poll_of("bob", "general", "q", "Which?", &["Yes", bad]),
            "general",
        ),
        (open(bad, "Text"), "help"),
        (open("Title", bad), "help"),
        (forum_reply("bob", &thread, &nonce, bad), "help"),
    ]
    .into_iter()
    .enumerate()
    {
        let reply = port.send(request.clone());
        let expected = json!({"ok":false,"error":"blocked","message":"Be kind."});
        assert_eq!(reply, expected, "{request}");
        assert_eq!(blocks(&db), n as u64 + 1, "{request}");
        assert_eq!(
            entries(&mut port, 1),
            [
                json!({"action":143,"actor":null,"target":member("bob"),"channel":channel,
                "reason":"No fruit"})
            ]
        );
    }
    let stored = everything(&db).to_lowercase();
    assert!(!stored.contains(SECRET) && !stored.contains("horias"));
    assert_counts(
        &db,
        &[("messages", 2), ("forum_threads", 1), ("forum_messages", 1)],
    );
    assert_eq!(
        port.send(page("bob", "general"))["messages"][0]["content"],
        "Fine"
    );
    // Nothing of the refused requests is in the way of better ones.
    accepted(&mut port, say("bob", "general", "again", "Better"));
    accepted(&mut port, edit("bob", "general", "msg-2", "e", "Better"));
    accepted(&mut port, forum_reply("bob", &thread, &nonce, "Better"));

    // Seven changes so far. Attempts share their limit, so the log stays small.
    for _ in 0..3 {
        let reply = port.send(say("bob", "general", &test_nonce(), bad));
        assert_eq!(reply["error"], "blocked", "{reply}");
    }
    let (wait, slowmode) = port.limited(say("bob", "general", &test_nonce(), bad));
    assert!((1..=10_000).contains(&wait) && !slowmode);
    assert_eq!(blocks(&db), 12);
    accepted(
        &mut port,
        say("bob", "general", &test_nonce(), "Still fine"),
    );
    // The name of a file is not checked.
    let named = format!("{SECRET}.txt");
    let file = attachment_upload("bob", "general", &nonce, &named, "text/plain", "YQ==");
    accepted(&mut port, file);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_exact_repeat_is_answered_whatever_the_rules_say_now() {
    let fixture = Fixture::create();
    let mut port = with_forum(&fixture);
    accepted(&mut port, say("bob", "general", "first", "Fine"));
    let open = forum_post("bob", "help", &test_nonce(), SECRET, &[], SECRET);
    let thread = accepted(&mut port, open.clone())["thread"]["id"].clone();
    let thread = thread.as_str().unwrap();
    let rest = [
        say("bob", "general", "second", SECRET),
        edit("bob", "general", "msg-1", "e", SECRET),
        forum_reply("bob", thread, &test_nonce(), SECRET),
    ];
    for request in &rest {
        accepted(&mut port, request.clone());
    }
    accepted(&mut port, save("owner", 0, "s", json!([words(&[SECRET])])));
    for request in rest.into_iter().chain([open]) {
        assert_eq!(port.send(request.clone())["replay"], true, "{request}");
    }
    assert_eq!(blocks(&fixture.database()), 0);
}

/// Otherwise the answer would tell which words are refused, at no cost.
#[test]
#[ignore = "requires pinned MongoDB"]
fn a_request_that_cannot_succeed_answers_the_same_for_every_text() {
    let fixture = Fixture::create();
    let mut port = with_forum(&fixture);
    accepted(&mut port, say("owner", "general", "first", "Fine"));
    accepted(&mut port, say("bob", "general", "own", "Fine"));
    let open = forum_post("bob", "help", &test_nonce(), "Title", &[], "Text");
    let thread = accepted(&mut port, open)["thread"]["id"].clone();
    let thread = thread.as_str().unwrap();
    let lock = forum_update("owner", thread, &test_nonce(), None, Some(true), None);
    accepted(&mut port, lock);
    accepted(&mut port, save("owner", 0, "s", json!([words(&[SECRET])])));
    let missing = json!([format!("att-{}", hash("missing"))]);
    for text in ["Fine", SECRET] {
        let nonce = test_nonce();
        let own = |field: &str, value: Value| {
            with(say("bob", "general", &test_nonce(), text), field, value)
        };
        let both = with(
            own("attachments", missing.clone()),
            "replyTo",
            json!("msg-1"),
        );
        for (request, error) in [
            (own("replyTo", json!("msg-9")), "not_found"),
            (own("attachments", missing.clone()), "invalid"),
            (both, "invalid"),
            (edit("bob", "general", "msg-9", &nonce, text), "not_found"),
            (edit("bob", "general", "msg-1", &nonce, text), "denied"),
            (forum_reply("bob", thread, &nonce, text), "denied"),
            (
                forum_post("bob", "help", &nonce, text, &["none"], text),
                "invalid",
            ),
        ] {
            port.reject(request, error);
        }
    }
    assert_eq!(blocks(&fixture.database()), 0);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn only_the_named_and_those_above_the_rules_are_exempt() {
    let fixture = Fixture::create();
    let mut port = with_forum(&fixture);
    let mut revision = 0;
    let mut set = |port: &mut Port, rules: Value| {
        let saved = accepted(port, save("owner", revision, &test_nonce(), rules));
        revision = saved["revision"].as_i64().unwrap();
    };
    let bad = |seed: &str| say(seed, "general", &test_nonce(), SECRET);
    let rule = with(words(&[SECRET]), "exempt_roles", json!(["friend"]));
    set(&mut port, json!([rule]));
    for seed in ["owner", "admin", "manager", "friend"] {
        accepted(&mut port, bad(seed));
    }
    for seed in ["bob", "mod"] {
        assert_eq!(port.send(bad(seed)), json!({"ok":false,"error":"blocked"}));
    }
    // Another rule still holds for them, and a lost role counts at once.
    let second = with(
        with(words(&["other"]), "id", json!("two")),
        "name",
        json!("Two"),
    );
    set(&mut port, json!([rule, second]));
    port.reject(
        say("friend", "general", &test_nonce(), "other zanahoria"),
        "blocked",
    );
    assert_eq!(entries(&mut port, 1)[0]["reason"], "Two");
    let mut fewer = roles(2, &["mod"]);
    fewer["channels"] = json!([{"id":"general","overwrites":[]},{"id":"help","overwrites":[]}]);
    accepted(&mut port, fewer);
    for seed in ["friend", "manager", "admin"] {
        port.reject(bad(seed), "blocked");
    }

    // An exempt forum includes its threads. A rule that is off refuses nothing.
    let open = || forum_post("bob", "help", &test_nonce(), SECRET, &[], SECRET);
    port.reject(open(), "blocked");
    set(
        &mut port,
        json!([with(words(&[SECRET]), "exempt_channels", json!(["help"]))]),
    );
    let thread = accepted(&mut port, open())["thread"]["id"].clone();
    accepted(
        &mut port,
        forum_reply("bob", thread.as_str().unwrap(), &test_nonce(), SECRET),
    );
    port.reject(bad("bob"), "blocked");
    set(
        &mut port,
        json!([with(words(&[SECRET]), "enabled", json!(false))]),
    );
    accepted(&mut port, bad("bob"));

    // Different mentions count, over the title and the text.
    let mut mentions = with(words(&[]), "trigger_type", json!(5));
    mentions["mention_total_limit"] = json!(2);
    set(&mut port, json!([mentions]));
    accepted(
        &mut port,
        say("bob", "general", &test_nonce(), "<@1> <@!1> <@&1>"),
    );
    port.reject(
        say("bob", "general", &test_nonce(), "<@1> <@2> <@&1>"),
        "blocked",
    );
    port.reject(
        forum_post("bob", "help", &test_nonce(), "<@1>", &[], "<@2> <@3>"),
        "blocked",
    );

    // Another accent hides no word, but ñ is another letter than n.
    let hello = |text: &str| say("bob", "general", &test_nonce(), text);
    set(&mut port, json!([words(&["ano"])]));
    accepted(&mut port, hello("Feliz año, AN\u{303}O"));
    port.reject(hello("Feliz áno"), "blocked");
    set(&mut port, json!([words(&["año"])]));
    accepted(&mut port, hello("Feliz ano"));
    port.reject(hello("Feliz an\u{303}o"), "blocked");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_save_and_a_message_at_the_same_moment_follow_one_another() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut left = start(&fixture);
    let mut right = Port::start(&fixture);
    assert_eq!(
        right.send(proof(&member("bob"), "bob-2", None))["active"],
        true
    );
    accepted(
        &mut left,
        save("owner", 0, "s-0", json!([words(&["other"])])),
    );
    // The right worker knows the older rules, and began before the save ended.
    accepted(&mut right, say("bob-2", "general", "a", "Hello"));
    let (saved, refused, met) = while_committing(
        &server_admin(&fixture),
        (
            &mut left,
            save("owner", 1, "s-1", json!([words(&[SECRET])])),
        ),
        (&mut right, say("bob-2", "general", "b", SECRET)),
    );
    assert_eq!((saved["ok"].clone(), met), (json!(true), true), "{saved}");
    assert_eq!(refused["error"], "blocked", "{refused}");

    // A refusal whose first commit fails has one entry.
    let already = blocks(&db);
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands":["commitTransaction"],"errorCode":251,
        "errorLabels":["TransientTransactionError"]},
    );
    right.reject(say("bob-2", "general", "c", SECRET), "blocked");
    assert_eq!(blocks(&db), already + 1);
    // One that cannot be logged is not answered as if it were.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands":["insert"],"namespace":"intercord.audit_log","errorCode":8000},
    );
    right.reject(say("bob-2", "general", "d", SECRET), "unavailable");
    assert_eq!(blocks(&db), already + 1);

    // Rules that cannot be read let nothing through, and nobody saves over them.
    fixture.skip_final_check("it damages the rules");
    let rules = db.collection::<Document>("automod_rules");
    let damage = doc! {"$set": {"rules.0.keyword_filter": ["*"]}};
    rules.update_one(doc! {}, damage).run().checked();
    left.reject(say("owner", "general", "e", "Fine"), "unavailable");
    left.reject(save("owner", 2, "s-2", json!([])), "unavailable");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn text_threads_check_title_starter_and_reply() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for name in ["owner", "bob"] {
        accepted(&mut port, proof(&member(name), name, Some(0)));
    }
    let source = accepted(
        &mut port,
        say("owner", "general", "thread-source", "Original"),
    );
    let source = source["message"]["id"].as_str();
    let request = super::text_threads::start("bob", "general", &test_nonce(), source);
    accepted(
        &mut port,
        save("owner", 0, "thread-rules", json!([words(&[SECRET])])),
    );
    for field in ["title", "content"] {
        let mut blocked = request.clone();
        blocked[field] = json!(SECRET);
        assert_eq!(port.send(blocked)["error"], "blocked");
    }
    let thread = accepted(&mut port, request);
    let id = thread["thread"]["id"].as_str().unwrap();
    accepted(
        &mut port,
        forum_update("bob", id, &test_nonce(), None, None, Some(true)),
    );
    assert_eq!(
        port.send(forum_reply("bob", id, &test_nonce(), SECRET))["error"],
        "blocked"
    );
    assert_eq!(
        port.send(forum_thread("bob", id))["thread"]["archived"],
        true
    );
    assert_eq!(
        accepted(&mut port, forum_reply("bob", id, &test_nonce(), "Fine"))["thread"]["archived"],
        false
    );
    assert_counts(
        &fixture.database(),
        &[
            ("thread_sources", 1),
            ("forum_threads", 1),
            ("forum_messages", 2),
        ],
    );
}
