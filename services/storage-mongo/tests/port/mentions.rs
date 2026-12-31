//! Mentions in posts, replies and edits: who may mention whom, what is stored, what a page
//! shows and what it costs.
use super::{
    message_actions::{
        community, delete, edit, forget_limits, marker, moderators, page, page_since, repeated,
        reply, say, sent, sign_in, ANN, BOB, OWNER,
    },
    message_reactions::{backdate, while_reading},
    *,
};

const READ: u64 = 1 << 10 | 1 << 16;
const EVERYONE: u64 = 1 << 17;

pub fn user(member: &str) -> String {
    format!("<@{}>", canonical(member))
}

pub fn rows(db: &Database) -> Vec<Document> {
    let rows = db.collection::<Document>("message_mentions");
    let rows = rows.find(doc! {}).sort(doc! {"_id":1}).run().checked();
    rows.map(Checked::checked).collect()
}

/// One list of the message's row, or nothing.
fn listed(db: &Database, message: &Value, field: &str) -> Vec<String> {
    let seq = message["id"].as_str().unwrap().strip_prefix("msg-");
    let seq: i64 = seq.unwrap().parse().unwrap();
    let row = rows(db).into_iter().find(|row| {
        let key = row.get_document("_id").unwrap();
        key.get_i64("seq") == Ok(seq)
    });
    let row = row.unwrap_or_default();
    let list = row.get_array(field).into_iter().flatten();
    list.map(|target| target.as_str().unwrap().to_owned())
        .collect()
}

fn targets(db: &Database, message: &Value) -> Vec<String> {
    listed(db, message, "targets")
}

pub fn pinging(mut request: Value, mention: impl Into<Value>) -> Value {
    request["mentionAuthor"] = mention.into();
    request
}

/// The ID that a mention of this role needs.
#[track_caller]
pub fn role_id(port: &mut Port, role: &str) -> String {
    let guild = port.send(super::discord_guild::request("owner", COMMUNITY));
    let mut request = json!({"op":"directory","session":hash("owner")});
    let plain = port.send(request.clone())["head"]["roles"].clone();
    request["roleIds"] = json!(true);
    let mut asked = port.send(request)["head"]["roles"].clone();
    let mut found = None;
    for entry in asked.as_array_mut().unwrap() {
        let id = entry.as_object_mut().unwrap().remove("discordId").unwrap();
        // The Discord-shaped API names the same one.
        let roles = guild["guild"]["roles"].as_array().unwrap();
        assert!(roles
            .iter()
            .any(|other| other["id"] == id && other["intercord_id"] == entry["id"]));
        if entry["id"] == role {
            found = Some(id.as_str().unwrap().to_owned());
        }
    }
    // A gateway that does not ask gets nothing new.
    assert_eq!(asked, plain);
    found.unwrap()
}

fn with(mut request: Value) -> Value {
    request["with"] = json!(["mentions"]);
    request
}

fn named(everyone: bool, members: &[&str], roles: &[&str]) -> Value {
    json!({"everyone":everyone,"members":members,"roles":roles})
}

/// What the page says of each message, null if it mentions nobody.
#[track_caller]
fn seen(port: &mut Port, seed: &str) -> Vec<Value> {
    let reply = port.send(with(page(seed, "general")));
    assert_eq!(reply["ok"], true, "{reply}");
    let messages = reply["messages"].as_array().unwrap().iter();
    messages
        .map(|message| message["mentions"].clone())
        .collect()
}

/// `moderators` with these rights for everyone.
pub fn rights(seed: &str, revision: i64, mods: &[&str], everyone: u64, given: u64) -> Value {
    let mut request = moderators(seed, revision, mods, given, json!([]));
    request["roles"][0]["permissions"] = json!((everyone | READ | 1 << 11).to_string());
    request
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn roles_and_everyone_need_the_right_and_members_do_not() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    assert_eq!(port.send(rights("owner", 1, &[BOB], 0, 0))["ok"], true);
    let role = role_id(&mut port, "mod");
    let all = role_id(&mut port, "everyone");
    let text = format!("{} <@&{role}> <@&{all}> @everyone @here", user(BOB));

    let request = say("ann", "general", "p1", &text);
    let first = sent(&mut port, request.clone());
    // Neither the answer nor a repeat names anybody.
    assert_eq!(first["content"], text);
    assert_eq!(first.as_object().unwrap().len(), 4);
    assert_eq!(repeated(&mut port, request)["message"], first);
    assert_eq!(targets(&db, &first), [BOB]);

    // From a role, from everyone's rights, and against a rule of the channel.
    let rule = |allow: u64, deny: u64| {
        json!([{"type":"role","id":"mod","generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()}])
    };
    for (revision, everyone, given, general, may) in [
        (2, 0, EVERYONE, json!([]), true),
        (3, EVERYONE, 0, json!([]), true),
        (4, EVERYONE, 0, rule(0, EVERYONE), false),
        (5, 0, 0, rule(EVERYONE, 0), true),
        (
            6,
            0,
            !(EVERYONE | 1 << 3) & ((1 << 53) - 1),
            json!([]),
            false,
        ),
        (7, 0, 1 << 3, json!([]), true),
    ] {
        let mut request = rights("owner", revision, &[BOB], everyone, given);
        request["channels"][0]["overwrites"] = general;
        assert_eq!(port.send(request)["ok"], true);
        let message = sent(
            &mut port,
            say("bob", "general", &format!("r{revision}"), &text),
        );
        let expected = if may {
            &["everyone", BOB, "role:mod"][..]
        } else {
            &[BOB]
        };
        assert_eq!(targets(&db, &message), expected, "{revision}");
        // The directory says the same, to a gateway that asks for the IDs.
        let request = json!({"op":"directory","session":hash("bob")});
        let mut asking = request.clone();
        asking["roleIds"] = json!(true);
        for (request, expected) in [(request, Value::Null), (asking, json!(may))] {
            let reply = port.send(request);
            let mut channels = reply["head"]["channels"].as_array().unwrap().iter();
            let general = channels.find(|channel| channel["id"] == "general");
            assert_eq!(general.unwrap()["canMentionAll"], expected, "{revision}");
        }
    }

    // Nothing here mentions anybody, whoever writes it.
    backdate(&db);
    let before = rows(&db);
    for (n, text) in [
        format!("`{} @everyone` ```\n<@&{role}>```", user(BOB)),
        format!("<@&{all}> @here everyone @Everyone"),
        // Nobody's ID, one that no Discord account has, and the parts of one.
        "<@4> <@0> <@99999999999999999999999> <@&4> <@>".to_owned(),
        format!("<@&{}> <@{role}> @{BOB}", canonical(BOB)),
    ]
    .iter()
    .enumerate()
    {
        sent(&mut port, say("owner", "general", &format!("n{n}"), text));
    }
    assert_eq!(rows(&db), before);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_mention_rule_counts_only_outside_of_code() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let mut rule = super::automod::words(&[]);
    rule["trigger_type"] = json!(5);
    rule["mention_total_limit"] = json!(2);
    let saved = port.send(super::automod::save("owner", 0, "m-1", json!([rule])));
    assert_eq!(saved["ok"], true, "{saved}");
    let three = "<@1> <@2> <@&3>";
    for (n, (text, blocked)) in [
        (three.to_owned(), true),
        (format!("`{three}`"), false),
        (format!("```\n{three}\n``` <@4> <@5>"), false),
        // Code beside them, or a backtick without its other half, hides none.
        (format!("`code` {three}"), true),
        (format!("` {three}"), true),
    ]
    .into_iter()
    .enumerate()
    {
        let reply = port.send(say("ann", "general", &format!("p{n}"), &text));
        assert_eq!(reply["error"] == "blocked", blocked, "{text}: {reply}");
        assert_eq!(reply["ok"], !blocked, "{text}: {reply}");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn whoever_cannot_read_is_stored_and_whoever_left_is_not() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut hidden = rights("owner", 1, &[], 0, 0);
    hidden["channels"][0]["overwrites"] = json!([{"type":"member","id":ANN,"generation":1,
        "allow":"0","deny":"1024"}]);
    assert_eq!(port.send(hidden)["ok"], true);
    port.reject(history("ann"), "denied");
    let role = role_id(&mut port, "mod");
    let text = format!("{} {} <@&{role}>", user(ANN), user(BOB));
    let message = sent(&mut port, say("owner", "general", "p1", &text));
    assert_eq!(targets(&db, &message), [ANN, BOB, "role:mod"]);

    let row = rows(&db);
    for gone in [
        kick("owner", ANN, 1, "k"),
        json!({"op":"ban","session":hash("owner"),"target":BOB,"request_id":"b"}),
        json!({"op":"role_delete","session":hash("owner"),"role":"mod","request_id":"r"}),
    ] {
        let reply = port.send(gone);
        assert_eq!(reply["ok"], true, "{reply}");
    }
    sent(&mut port, say("owner", "general", "p2", &text));
    // What was stored stays, and is healthy for `--verify`, which runs at the end.
    assert_eq!(rows(&db), row);
    assert_eq!(port.send(proof(ANN, "ann-3", Some(2)))["ok"], true);
    let back = sent(&mut port, say("owner", "general", "p3", &text));
    assert_eq!(targets(&db, &back), [ANN]);
}

/// A right or a member that goes while the post waits.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_waiting_post_checks_again() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    assert_eq!(
        other.send(rights("owner-2", 1, &[BOB], 0, EVERYONE))["ok"],
        true
    );
    // A post reads its receipt after its rights.
    let mut during = while_reading(&fixture, "nonces", (&mut port, &mut other));
    let taken = rights("owner-2", 2, &[BOB], 0, 0);
    let leaves = json!({"op":"leave","session":hash("ann-2")});
    for (name, text, meanwhile) in [("p1", "@everyone", taken), ("p2", &user(ANN), leaves)] {
        let reply = during(say("bob", "general", name, text), meanwhile);
        assert_eq!(reply["ok"], true, "{reply}");
        assert!(rows(&db).is_empty(), "{text}");
    }
}

/// One row for everyone, and nothing for a message without a mention.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_cost_does_not_grow_with_the_community() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds members by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    // The worker takes no more than 256 members today.
    super::directory::fill(&db, 250);
    // The commands on these collections, and how many rows they read.
    let mut cost = |request: Value| {
        let entries = fixture.profiled(|| {
            sent(&mut port, request);
        });
        ["message_mentions", "members"].map(|name| {
            let ns = format!("intercord.{name}");
            let of = entries
                .iter()
                .filter(|entry| entry.get_str("ns") == Ok(&ns));
            of.fold((0, 0), |(commands, read), entry| {
                let plan = entry.get_str("planSummary").unwrap_or_default();
                assert!(!plan.contains("COLLSCAN"), "{entry}");
                let more = super::neighbours::number(entry, "docsExamined");
                (commands + 1, read + more)
            })
        })
    };
    let plain = cost(say("owner", "general", "p1", "a plain text, `<@1>` @here"));
    assert_eq!(plain[0], (0, 0));
    let (commands, read) = plain[1];
    let everyone = cost(say("owner", "general", "p2", "@everyone"));
    assert_eq!(everyone, [(1, 0), (commands, read)]);
    let names: String = (0..90).map(|n| format!("<@{}>", 1_000 + n)).collect();
    let names = cost(say("owner", "general", "p3", &(names + &user(ANN))));
    assert_eq!(names, [(1, 0), (commands + 1, read + 1)]);
    let mut shown = |request: Value| {
        let entries = fixture.profiled(|| assert_eq!(port.send(request)["ok"], true));
        let of = |name: &str| {
            let ns = format!("intercord.{name}");
            let of = entries
                .iter()
                .filter(|entry| entry.get_str("ns") == Ok(&ns));
            of.count()
        };
        [of("message_mentions"), of("members")]
    };
    let [_, before] = shown(page("owner", "general"));
    assert_eq!(shown(with(page("owner", "general"))), [1, before + 1]);
}

/// Mentions work before. A worker from before them leaves a deleted message's row.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_upgrade_adds_the_index() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mentions = db.collection::<Document>("message_mentions");
    let step = doc! {"_id.upgrade":"message-mentions"};
    let upgrades = db.collection::<Document>("upgrades");
    mentions.drop().run().checked();
    let gone = upgrades.delete_one(step.clone()).run().checked();
    assert_eq!(gone.deleted_count, 1);
    check(&fixture, true);
    let text = format!("@everyone {}", user(ANN));
    sent(&mut port, say("owner", "general", "p1", &text));
    assert!(advice(&fixture).contains("targets"));
    for _ in 0..2 {
        super::upgrade::upgrade(&fixture);
        assert_eq!(mentions.list_indexes().run().checked().count(), 2);
        assert_eq!(upgrades.count_documents(step.clone()).run().checked(), 1);
        assert_eq!(rows(&db).len(), 1);
    }
    assert_eq!(advice(&fixture), "");

    // To count them later, one target's rows are enough.
    let filter = doc! {"_id.origin":ORIGIN,"_id.community":COMMUNITY,
    "targets":{"$in":["everyone", BOB]},"_id.channel":"general"};
    let entries = fixture.profiled_reads("message_mentions", || {
        assert_eq!(mentions.find(filter).run().checked().count(), 1);
    });
    let plan = entries[0].get_str("planSummary").unwrap();
    assert!(plan.contains("targets: 1"), "{plan}");

    let kept = rows(&db);
    let request = delete("owner", "general", "msg-1", "d1");
    assert_eq!(port.send(request)["ok"], true);
    assert!(rows(&db).is_empty());
    mentions.insert_many(kept).run().checked();
    let report = command(&fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(report.stdout).unwrap();
    assert!(
        report.contains("left when it deleted their message: 1"),
        "{report}"
    );
    assert!(report.ends_with("No problems found.\n"), "{report}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_reply_mentions_the_author_only_if_asked() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "text"));

    let request = pinging(reply("bob", "general", "r1", "yes", "msg-1"), true);
    let asked = sent(&mut port, request.clone());
    let quiet = reply("bob", "general", "r2", "no", "msg-1");
    sent(&mut port, pinging(quiet, false));
    sent(&mut port, reply("bob", "general", "r3", "none", "msg-1"));
    // One's own message, as in Discord.
    let own = reply("ann", "general", "r4", "mine", "msg-1");
    sent(&mut port, pinging(own, true));
    let stored = rows(&db);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].get_str("reply"), Ok(ANN));
    assert_eq!(targets(&db, &asked), [ANN]);

    // A retry gets the first result, whatever it says about the mention.
    let bare = |name: &str, text: &str| reply("bob-2", "general", name, text, "msg-1");
    for mut again in [
        pinging(bare("r1", "yes"), true),
        pinging(bare("r1", "yes"), false),
        bare("r1", "yes"),
    ] {
        again["current"] = json!(true);
        assert_eq!(repeated(&mut other, again)["message"], asked);
    }
    repeated(&mut other, pinging(bare("r2", "no"), true));
    for bad in [
        pinging(say("bob", "general", "x1", "no parent"), true),
        pinging(request.clone(), Value::Null),
        pinging(request, 1),
    ] {
        port.reject(bad, "invalid");
    }
    // Nobody is there to be mentioned.
    let leave = json!({"op":"leave","session":hash("ann")});
    assert_eq!(port.send(leave)["ok"], true);
    let late = reply("bob", "general", "r5", "late", "msg-1");
    sent(&mut port, pinging(late, true));
    assert_eq!(rows(&db), stored);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_edit_works_mentions_out_again_and_alerts_nobody_new() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let right = rights("owner", 1, &[BOB], 0, EVERYONE);
    assert_eq!(port.send(right)["ok"], true);
    sent(&mut port, say("ann", "general", "p1", "text"));
    let text = format!("{} @everyone", user(OWNER));
    let post = reply("bob", "general", "p2", &text, "msg-1");
    let message = sent(&mut port, pinging(post, true));
    let id = message["id"].as_str().unwrap();
    assert_eq!(targets(&db, &message), ["everyone", OWNER, ANN]);
    let change = |port: &mut Port, name: &str, text: &str| {
        let request = edit("bob", "general", id, name, text);
        let first = sent(port, request.clone());
        let after = rows(&db);
        assert_eq!(repeated(port, request)["message"], first);
        assert_eq!(rows(&db), after, "a repeat changes nothing");
        (targets(&db, &message), listed(&db, &message, "added"))
    };
    let both = |targets: &[&str], added: &[&str]| {
        [targets, added].map(|list| list.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>())
    };

    // The reply's mention stays. Whoever is new here is only added, also if an
    // earlier edit had taken them out.
    for (name, text, targets, added) in [
        (
            "e1",
            format!("{} @everyone", user(BOB)),
            &["everyone", ANN][..],
            &[BOB][..],
        ),
        ("e2", user(OWNER), &[ANN], &[OWNER]),
        ("e3", "nobody".into(), &[ANN], &[]),
        ("e4", "@everyone".into(), &[ANN], &["everyone"]),
    ] {
        assert_eq!(
            <[_; 2]>::from(change(&mut port, name, &text)),
            both(targets, added),
            "{name}"
        );
    }
    // The rights of the moment of the edit count.
    assert_eq!(port.send(rights("owner", 2, &[BOB], 0, 0))["ok"], true);
    let last = change(&mut port, "e5", "@everyone, again");
    assert_eq!(<[_; 2]>::from(last), both(&[ANN], &[]));

    // Whoever may no longer post cannot name everyone in an old message either.
    let mut muted = rights("owner", 3, &[BOB], 0, EVERYONE);
    muted["channels"][0]["overwrites"] = json!([{"type":"role","id":"mod",
        "generation":null,"allow":"0","deny":(1 << 11).to_string()}]);
    assert_eq!(port.send(muted)["ok"], true);
    port.reject(say("bob", "general", "p3", "@everyone"), "denied");
    let last = change(&mut port, "e6", "@everyone, still");
    assert_eq!(<[_; 2]>::from(last), both(&[ANN], &[]));

    // A row can begin with an edit, and goes with the last name or the message.
    forget_limits(&db);
    let parent = json!({"id":"msg-1"});
    sent(&mut port, edit("ann", "general", "msg-1", "a1", &user(BOB)));
    assert_eq!(listed(&db, &parent, "added"), [BOB]);
    sent(&mut port, edit("ann", "general", "msg-1", "a2", "`nobody`"));
    assert_eq!(rows(&db).len(), 1);
    assert_eq!(port.send(delete("bob", "general", id, "d1"))["ok"], true);
    assert!(rows(&db).is_empty());
}

/// A worker from before mentions edits messages, but not their rows. With the
/// program of such a worker this is what it really does.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_edit_by_an_older_worker_is_noted_and_put_right() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let report = || {
        let output = command(&fixture).arg("--verify").output().unwrap();
        let text = String::from_utf8(output.stdout).unwrap();
        assert_eq!(output.status.code(), Some(0), "{text}");
        text
    };
    sent(&mut port, say("ann", "general", "p1", "text"));
    let text = format!("{} @everyone", user(BOB));
    let post = |seed: &str| reply(seed, "general", "p2", &text, "msg-1");
    let message = sent(&mut port, pinging(post("owner"), true));
    let kept = rows(&db);
    assert!(!report().contains("message_mentions"));

    let binary = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_MENTIONS");
    let mut old = binary.map(|binary| {
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        sign_in(&mut old, "-2");
        // It takes the retry for what it is, and serves the channel.
        repeated(&mut old, post("owner-2"));
        let shown = old.send(page("bob-2", "general"));
        assert_eq!(shown["messages"][1], message);
        old.reject(pinging(post("owner-2"), true), "invalid");
        old.reject(with(page("bob-2", "general")), "invalid");
        sent(&mut old, say("ann-2", "general", "p3", &text));
        sent(
            &mut old,
            edit("owner-2", "general", "msg-2", "e1", "nobody"),
        );
        old
    });
    if old.is_none() {
        sent(&mut port, edit("owner", "general", "msg-2", "e1", "nobody"));
        let mentions = db.collection::<Document>("message_mentions");
        let row = doc! {"_id":kept[0].get("_id")};
        mentions.replace_one(row, &kept[0]).run().checked();
    }
    assert_eq!(rows(&db), kept);
    assert!(report().contains("left when it edited their message: 1"));
    // The names may be gone from the text. The mention of the reply stays.
    assert_eq!(seen(&mut port, "bob")[1], named(false, &[ANN], &[]));
    sent(
        &mut port,
        edit("owner", "general", "msg-2", "e2", &user(OWNER)),
    );
    assert_eq!(targets(&db, &message), [ANN]);
    assert_eq!(listed(&db, &message, "added"), [OWNER]);
    assert!(!report().contains("message_mentions"));

    if let Some(old) = &mut old {
        let kept = rows(&db);
        let gone = old.send(delete("owner-2", "general", "msg-2", "d1"));
        assert_eq!(gone["ok"], true, "{gone}");
        assert_eq!(rows(&db), kept);
        assert!(report().contains("left when it deleted their message: 1"));
    }
}

/// A page names only who is in the directory, to everyone who reads the channel.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_page_shows_who_is_mentioned() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut hidden = rights("owner", 1, &[], 0, 0);
    hidden["channels"][0]["overwrites"] = json!([{"type":"member","id":ANN,"generation":1,
        "allow":"0","deny":"1024"}]);
    assert_eq!(port.send(hidden)["ok"], true);
    let role = role_id(&mut port, "mod");
    let text = format!("{} {} <@&{role}> @everyone", user(BOB), user(ANN));
    let message = sent(&mut port, say("owner", "general", "p1", &text));
    assert!(message.get("mentions").is_none());
    sent(&mut port, say("bob", "general", "p2", "@everyone"));
    // Ann cannot read the channel, which this does not tell.
    let all = named(true, &[ANN, BOB], &["mod"]);
    assert_eq!(seen(&mut port, "bob"), [all, Value::Null]);
    port.reject(with(page("ann", "general")), "denied");

    // What an edit added is shown like the rest, also in the list of changes.
    sent(&mut port, edit("bob", "general", "msg-2", "e1", "one"));
    let since = marker(&db, "general", 1);
    let answer = sent(
        &mut port,
        edit("bob", "general", "msg-2", "e2", &user(OWNER)),
    );
    assert!(answer.get("mentions").is_none());
    let owner = named(false, &[OWNER], &[]);
    let changed = port.send(with(page_since("bob", "general", &since)));
    assert_eq!(changed["updated"][0]["mentions"], owner);
    assert_eq!(changed["messages"][1]["mentions"], owner);

    // Who does not ask gets the page from before. A name twice is refused.
    let plain = port.send(page_since("bob", "general", &since));
    let mut asked = changed;
    for list in ["messages", "updated"] {
        for message in asked[list].as_array_mut().unwrap() {
            message.as_object_mut().unwrap().remove("mentions");
        }
    }
    assert_eq!(asked, plain);
    let mut twice = page("bob", "general");
    twice["with"] = json!(["mentions", "mentions"]);
    port.reject(twice, "invalid");

    let ban = json!({"op":"ban","session":hash("owner"),"target":BOB,"request_id":"b"});
    let delete = json!({"op":"role_delete","session":hash("owner"),"role":"mod","request_id":"r"});
    for (gone, left) in [
        (kick("owner", ANN, 1, "k"), named(true, &[BOB], &["mod"])),
        (ban, named(true, &[], &["mod"])),
        (delete, named(true, &[], &[])),
    ] {
        let reply = port.send(gone);
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(seen(&mut port, "owner")[0], left);
    }
    assert_eq!(port.send(proof(ANN, "ann-3", Some(2)))["ok"], true);
    assert_eq!(seen(&mut port, "owner")[0], named(true, &[ANN], &[]));
}
