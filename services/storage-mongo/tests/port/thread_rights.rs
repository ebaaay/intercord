//! What the directory says about threads is what the commands do.
use super::message_actions::{say, ANN, BOB};
use super::text_threads::{ok, resume_owner, setup, start};
use super::*;

const READ: u64 = (1 << 10) | (1 << 16);
const MANAGE: u64 = 1 << 34;
const PUBLIC: u64 = 1 << 35;
const PRIVATE: u64 = 1 << 36;
const WRITE: u64 = 1 << 38;
const ALL: u64 = READ | MANAGE | PUBLIC | PRIVATE | WRITE;
const FIELDS: [&str; 4] = [
    "canCreatePublicThreads",
    "canCreatePrivateThreads",
    "canSendInThreads",
    "canManageThreads",
];

/// Each channel with what everyone may do there.
const CHANNELS: [(&str, &str, u64); 10] = [
    ("everything", "text", ALL),
    ("news", "announcement", ALL),
    ("read", "text", READ),
    ("start", "text", READ | PUBLIC | PRIVATE),
    ("public", "text", READ | PUBLIC | WRITE),
    ("private", "text", READ | PRIVATE | WRITE),
    ("write", "text", READ | WRITE),
    ("manage", "text", READ | MANAGE),
    ("past", "text", ALL & !(1 << 16)),
    ("hidden", "text", ALL & !(1 << 10)),
];

fn directory(port: &mut Port, seed: &str, asked: bool) -> Value {
    let mut request = json!({"op":"directory","session":hash(seed)});
    if asked {
        request["threadRights"] = json!(true);
    }
    ok(port, request)
}

fn channel_of<'a>(directory: &'a Value, id: &str) -> Option<&'a Value> {
    let channels = directory["head"]["channels"].as_array().unwrap();
    channels.iter().find(|channel| channel["id"] == id)
}

/// The four rights of somebody in a channel, or nothing if they do not see it.
/// Each one must be what the command does.
#[track_caller]
fn checked(port: &mut Port, seed: &str, channel: &str, thread: &str) -> Option<[bool; 4]> {
    let all = directory(port, seed, true);
    let told = channel_of(&all, channel).map(|channel| {
        FIELDS.map(|field| {
            let given = &channel[field];
            given
                .as_bool()
                .unwrap_or_else(|| panic!("{field}: {given}"))
        })
    });
    let mut private = start(seed, channel, &test_nonce(), None);
    private["visibility"] = json!("private");
    // There a thread needs a message to start from, and each message takes one.
    let source = (channel == "news").then(|| {
        let said = ok(port, say("owner", channel, &test_nonce(), "Source"));
        said["message"]["id"].as_str().unwrap().to_owned()
    });
    let done = [
        start(seed, channel, &test_nonce(), source.as_deref()),
        private,
        forum_reply(seed, thread, &test_nonce(), "Text"),
        forum_update(seed, thread, &test_nonce(), None, Some(false), None),
    ]
    .map(|request| {
        let answer = port.send(request);
        assert_ne!(answer["error"], "rate_limited", "{seed} in {channel}");
        answer["ok"] == true
    });
    assert_eq!(told.unwrap_or_default(), done, "{seed} in {channel}");
    told
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn the_directory_says_what_the_commands_do_with_threads() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let mut other = Port::start(&fixture);
    resume_owner(&mut other);
    let rule = |kind: &str, id: &str, allow: u64| {
        let generation = (kind == "member").then_some(1);
        json!({"type":kind,"id":id,"generation":generation,"allow":allow.to_string(),
            "deny":(ALL & !allow).to_string()})
    };
    let mut channels = vec![json!({"id":"general","type":"text","position":0})];
    for (n, (id, kind, bits)) in (1..).zip(CHANNELS) {
        channels.push(json!({"id":id,"name":id,"type":kind,"position":n,
            "overwrites":[rule("role", "everyone", bits)]}));
    }
    // Bob alone may do more, and less, than everyone.
    for (n, bits) in [(3, ALL), (1, READ | MANAGE)] {
        let rules = channels[n]["overwrites"].as_array_mut().unwrap();
        rules.push(rule("member", BOB, bits));
    }
    ok(&mut port, replace_channels("owner", 0, json!(channels)));
    let threads = CHANNELS.map(|(channel, ..)| {
        let source = (channel == "news")
            .then(|| ok(&mut port, say("owner", channel, &test_nonce(), "Source")));
        let source = source
            .as_ref()
            .map(|said| said["message"]["id"].as_str().unwrap());
        let post = ok(&mut port, start("owner", channel, &test_nonce(), source));
        post["thread"]["id"].as_str().unwrap().to_owned()
    });

    let (yes, no) = (true, false);
    let ann = [
        Some([yes; 4]),
        // An announcement channel has no private threads.
        Some([yes, no, yes, yes]),
        Some([no; 4]),
        // Starting a thread is also writing in it.
        Some([no; 4]),
        Some([yes, no, yes, no]),
        Some([no, yes, yes, no]),
        Some([no, no, yes, no]),
        Some([no, no, no, yes]),
        // Without the history, a channel is as good as hidden.
        None,
        None,
    ];
    let mut bob = ann;
    bob[0] = Some([no, no, no, yes]);
    bob[2] = Some([yes; 4]);
    let mut owner = [Some([yes; 4]); 10];
    owner[1] = Some([yes, no, yes, yes]);
    for (seed, expected) in [("owner", owner), ("ann", ann), ("bob", bob)] {
        for ((channel, thread), expected) in CHANNELS.iter().zip(&threads).zip(expected) {
            let found = checked(&mut port, seed, channel.0, thread);
            assert_eq!(found, expected, "{seed} in {}", channel.0);
        }
    }

    // Who does not ask gets what older gateways know, and nobody learns of a
    // channel that they do not see.
    let asked = directory(&mut port, "ann", true);
    let plain = directory(&mut port, "ann", false);
    assert!(!plain.to_string().contains("Threads"));
    assert_ne!(asked["digests"], plain["digests"]);
    assert!(!asked.to_string().contains("hidden"));
    let mut without = asked["head"].clone();
    for channel in without["channels"].as_array_mut().unwrap() {
        let fields = channel.as_object_mut().unwrap();
        fields.retain(|name, _| !FIELDS.contains(&name.as_str()));
    }
    assert_eq!(without, plain["head"]);

    // Another worker takes a right away, gives one and mutes somebody.
    let known = asked["digests"].clone();
    let refresh = json!({"op":"directory","session":hash("ann"),"threadRights":true,"known":known});
    assert_eq!(ok(&mut port, refresh.clone())["unchanged"], true);
    channels[5]["overwrites"] = json!([rule("role", "everyone", READ | PRIVATE | WRITE | MANAGE)]);
    ok(&mut other, replace_channels("owner", 1, json!(channels)));
    assert!(ok(&mut port, refresh)["head"].is_object());
    let found = checked(&mut port, "ann", "public", &threads[4]);
    assert_eq!(found, Some([no, yes, yes, yes]));
    let roles = json!({"op":"replace_roles","session":hash("owner"),"revision":2,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
                "permissions":READ.to_string()},
            {"id":"boss","name":"Boss","position":1,"color":null,"hoist":false,"permissions":"8"}],
        "assignments":[{"member":ANN,"generation":1,"roleIds":["boss"]}],
        "channels":channels.iter().map(|channel| json!({"id":channel["id"],
            "overwrites":channel.get("overwrites").unwrap_or(&json!([]))})).collect::<Vec<_>>()});
    ok(&mut other, roles);
    // An administrator may do everything everywhere.
    let found = checked(&mut port, "ann", "hidden", &threads[9]);
    assert_eq!(found, Some([yes; 4]));
    let everywhere = checked(&mut port, "bob", "read", &threads[2]);
    assert_eq!(everywhere, Some([yes; 4]));
    ok(&mut other, apply_timeout("owner", BOB, 1, 60, "timeout"));
    for n in [0, 2, 6] {
        let found = checked(&mut port, "bob", CHANNELS[n].0, &threads[n]);
        assert_eq!(found, Some([no; 4]));
    }
    assert_eq!(
        checked(&mut port, "owner", "everything", &threads[0]),
        Some([yes; 4])
    );
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn rights_follow_categories_roles_and_a_new_membership() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let rule = |kind: &str, id: &str, allow: u64, deny: u64| {
        let generation = (kind == "member").then_some(1);
        json!({"type":kind,"id":id,"generation":generation,"allow":allow.to_string(),
            "deny":deny.to_string()})
    };
    let mut channels = json!([
        {"id":"general","type":"text","position":0},
        {"id":"area","name":"area","type":"category","position":1,
            "overwrites":[rule("role", "everyone", ALL & !MANAGE, MANAGE),
                rule("member", BOB, MANAGE, PRIVATE)]},
        {"id":"synced","name":"synced","type":"text","parentId":"area","position":2,
            "permissionsMode":"category"},
        {"id":"news","name":"news","type":"announcement","parentId":"area","position":3,
            "permissionsMode":"category"},
        {"id":"own","name":"own","type":"text","parentId":"area","position":4,
            "permissionsMode":"custom",
            "overwrites":[rule("role", "everyone", READ | PUBLIC, WRITE | PRIVATE | MANAGE)]},
    ]);
    ok(&mut port, replace_channels("owner", 0, channels.clone()));
    let names = ["synced", "news", "own"];
    let threads = names.map(|channel| {
        let source = (channel == "news")
            .then(|| ok(&mut port, say("owner", channel, &test_nonce(), "Source")));
        let source = source
            .as_ref()
            .map(|said| said["message"]["id"].as_str().unwrap());
        let post = ok(&mut port, start("owner", channel, &test_nonce(), source));
        post["thread"]["id"].as_str().unwrap().to_owned()
    });
    let expect = |port: &mut Port, seed: &str, expected: [[bool; 4]; 3]| {
        for ((channel, thread), expected) in names.iter().zip(&threads).zip(expected) {
            let found = checked(port, seed, channel, thread);
            assert_eq!(found, Some(expected), "{seed} in {channel}");
        }
    };
    let (yes, no) = (true, false);
    let plain = [[yes, yes, yes, no], [yes, no, yes, no], [no; 4]];
    expect(&mut port, "ann", plain);
    expect(
        &mut port,
        "bob",
        [[yes, no, yes, yes], [yes, no, yes, yes], [no; 4]],
    );

    // One role takes writing away in the category and the other gives it back.
    let area = json!([
        rule("role", "everyone", ALL & !MANAGE, MANAGE),
        rule("role", "quiet", 0, WRITE),
        rule("role", "loud", WRITE | MANAGE, 0),
    ]);
    channels[1]["overwrites"] = area;
    let roles = |revision: i64, held: Value| {
        let role = |id: &str, position: u16, bits: u64| {
            json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
                "permissions":bits.to_string()})
        };
        json!({"op":"replace_roles","session":hash("owner"),"revision":revision,
            "roles":[role("everyone", 0, READ), role("quiet", 1, 0), role("loud", 2, 0)],
            "assignments":held,
            "channels":channels.as_array().unwrap().iter().map(|channel| json!({"id":channel["id"],
                "overwrites":channel.get("overwrites").unwrap_or(&json!([]))})).collect::<Vec<_>>()})
    };
    let held = |generation: i64, member: &str, roles: &[&str]| json!({"member":member,"generation":generation,"roleIds":roles});
    let both = json!([held(1, ANN, &["quiet"]), held(1, BOB, &["quiet", "loud"])]);
    ok(&mut port, roles(1, both));
    expect(&mut port, "ann", [[no; 4], [no; 4], [no; 4]]);
    let loud = [[yes; 4], [yes, no, yes, yes], [no; 4]];
    expect(&mut port, "bob", loud);

    // Whoever comes back has none of it until somebody gives it again.
    ok(&mut port, kick("owner", BOB, 1, "kick"));
    let back = ok(&mut port, proof(BOB, "back", Some(2)));
    assert_eq!(back["revision"], 3);
    // Only what the directory says, to stay below the limit for writing.
    let told = directory(&mut port, "back", true);
    for (channel, expected) in names.iter().zip(plain) {
        let found = channel_of(&told, channel).unwrap();
        assert_eq!(FIELDS.map(|field| found[field] == true), expected);
    }
    let again = json!([held(1, ANN, &["quiet"]), held(3, BOB, &["loud"])]);
    let revision = ok(&mut port, json!({"op":"directory","session":hash("owner")}));
    let revision = revision["head"]["revision"].as_i64().unwrap();
    ok(&mut port, roles(revision, again));
    expect(&mut port, "back", loud);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn answers_with_and_without_rights_never_mix() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let mut ask = |rights: bool, known: &Value| {
        let mut request = json!({"op":"directory","session":hash("ann")});
        if rights {
            request["threadRights"] = json!(true);
        }
        if !known.is_null() {
            request["known"] = known.clone();
        }
        ok(&mut port, request)
    };
    let (asked, plain) = (ask(true, &Value::Null), ask(false, &Value::Null));
    for (rights, other) in [(true, &plain), (false, &asked)] {
        // The head comes again, and nothing else.
        let whole = if rights { &asked } else { &plain };
        let found = ask(rights, &other["digests"]);
        assert_eq!(found["head"], whole["head"]);
        assert_eq!(found["digests"], whole["digests"]);
        assert!(found.get("latest").is_none());
        assert_eq!(found["buckets"], json!([]));
        assert_eq!(ask(rights, &whole["digests"])["unchanged"], true);
    }
}
