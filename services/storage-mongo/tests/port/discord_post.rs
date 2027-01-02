//! Posting with Discord's IDs.
use super::{
    bots::{create, made, on, wire_id},
    discord_history::{page, scoped_id},
    mentions::{rights, role_id, rows, user},
    message_actions::{
        community, delete, edit, forget_limits, moderators, named, reply, say, sent, sign_in, ANN,
        BOB, OWNER,
    },
    message_reactions::backdate,
    *,
};

/// With the nonce that goes by this name.
pub fn write(seed: &str, channel: &str, name: &str, content: &str) -> Value {
    json!({"op":"discord_post","session":hash(seed),"content":content,
        "channel":scoped_id(COMMUNITY, "channel", channel),"nonce":named(name)})
}

fn answering(mut request: Value, message: &Value, mention: bool) -> Value {
    request["replyTo"] = message["id"].clone();
    request["mentionAuthor"] = json!(mention);
    request
}

/// As a page gives it to a gateway that knows all fields.
fn all(seed: &str, limit: i64) -> Value {
    let mut request = page(seed, COMMUNITY, "general", limit);
    for field in ["mentions", "stickers", "bots"] {
        request[field] = json!(true);
    }
    request
}

#[track_caller]
fn posted(port: &mut Port, request: Value, replay: bool) -> Value {
    let reply = port.send(request);
    let found = [&reply["ok"], &reply["replay"]];
    assert_eq!(found, [&json!(true), &json!(replay)], "{reply}");
    reply["message"].clone()
}

fn messages(db: &Database) -> u64 {
    let rows = db.collection::<Document>("messages");
    rows.count_documents(doc! {}).run().checked()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_post_is_the_message_of_the_page_and_a_repeat_is_the_first_one() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let (bot, token) = made(&mut port, create("owner", "Dice", &["general"]));
    sent(&mut port, say("ann", "general", "p1", "roll"));
    let asked = port.send(all("ann", 1))["messages"][0].clone();
    assert_eq!(asked["author"].get("bot"), None, "{asked}");

    // Discord's nonces can be any text of up to 25 characters.
    let odd = format!("{} 🎲 \"§\"", test_nonce());
    let odd = |mut request: Value| {
        request["nonce"] = json!(odd);
        request
    };
    let answer = odd(write(&token, "general", "", "four"));
    let answer = answering(answer, &asked, true);
    let first = posted(&mut port, answer.clone(), false);
    assert_eq!(first["author"]["id"], wire_id(&bot));
    assert_eq!(first["author"]["bot"], true);
    assert_eq!(first["content"], "four");
    assert_eq!(first["type"], 19);
    assert_eq!(first["message_reference"]["message_id"], asked["id"]);
    assert_eq!(first["mentions"][0]["id"], canonical(ANN));
    assert_eq!(port.send(all("ann", 1))["messages"][0], first);
    // A page for an older gateway has no mark.
    let plain = port.send(page("ann", COMMUNITY, "general", 1));
    assert!(plain["messages"][0]["author"].get("bot").is_none());

    // The same nonce gives the first message, as in Discord also for another
    // text, and after a restart.
    drop(port);
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-2");
    for content in ["four", "five"] {
        let again = odd(write(&token, "general", "", content));
        assert_eq!(posted(&mut port, again, true), first);
    }
    assert_eq!(messages(&db), 2);
    // It is this member's in this channel.
    posted(&mut port, odd(write("ann-2", "general", "", "mine")), false);
    posted(&mut port, odd(write("ann-2", "other", "", "mine")), false);
    sent(&mut port, edit("ann-2", "general", "msg-3", "e", "changed"));
    let again = posted(&mut port, odd(write("ann-2", "general", "", "mine")), true);
    assert_eq!(again["content"], "changed");

    // A message that was deleted does not come back.
    let gone = delete("owner-2", "general", "msg-2", "d");
    assert_eq!(port.send(gone)["ok"], true);
    port.reject(answer.clone(), "not_found");
    assert_eq!(
        port.send(all("ann-2", 50))["messages"]
            .as_array()
            .unwrap()
            .len(),
        2
    );

    // Also once the message that it answered is gone.
    let gone = delete("owner-2", "general", "msg-1", "d1");
    assert_eq!(port.send(gone)["ok"], true);
    port.reject(answer, "not_found");

    // An answer to nothing is a wrong request.
    for id in [first["id"].clone(), json!("1"), json!("99999999999999999")] {
        let to = json!({"id":id});
        let request = answering(write(&token, "general", "n2", "x"), &to, false);
        port.reject(request, "invalid");
    }
    let with = |field: &str, value: Value| {
        let mut request = write(&token, "general", "n3", "x");
        request[field] = value;
        request
    };
    for bad in [
        with("nonce", json!(String::new())),
        with("nonce", json!(format!("{:ü<26}", test_nonce()))),
        with("nonce", json!(test_nonce() + "\n")),
        with("nonce", json!(7)),
        with("content", json!("")),
        with("content", json!("x".repeat(2001))),
        with("channel", json!("general")),
        with("replyTo", json!("msg-1")),
        with("mentionAuthor", json!(true)),
        with("attachments", json!([])),
    ] {
        port.reject(bad, "invalid");
    }
    // Only who asks for it mentions the author.
    let to = port.send(all("ann-2", 1))["messages"][0].clone();
    let quiet = answering(write(&token, "general", "quiet", "psst"), &to, false);
    let quiet = posted(&mut port, quiet, false);
    assert_eq!(
        (&quiet["type"], &quiet["mentions"]),
        (&json!(19), &json!([])),
        "{quiet}"
    );
    let mut longest = write(&token, "general", "", &"🎲".repeat(2000));
    let nonce = test_nonce();
    let rest = 25 - nonce.len();
    longest["nonce"] = json!(nonce + &"ü".repeat(rest));
    posted(&mut port, longest, false);
}

/// Whom the message with this row mentions, by what is stored.
fn stored(db: &Database, message: &Value) -> Vec<String> {
    let seq = message["intercord_id"].as_str().unwrap();
    let seq: i64 = seq.strip_prefix("msg-").unwrap().parse().unwrap();
    let row = rows(db).into_iter().find(|row| {
        let key = row.get_document("_id").unwrap();
        key.get_i64("seq") == Ok(seq)
    });
    let row = row.unwrap_or_default();
    let list = row.get_array("targets").into_iter().flatten();
    list.map(|target| target.as_str().unwrap().to_owned())
        .collect()
}

fn allowing(mut request: Value, allowed: Value) -> Value {
    request["allowed_mentions"] = allowed;
    request
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn allowed_mentions_notify_nobody_else() {
    const EVERYONE: u64 = 1 << 17;
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let (_, token) = made(&mut port, create("owner", "Dice", &["general"]));
    let right = rights("owner", 1, &[BOB], 0, EVERYONE);
    assert_eq!(port.send(right)["ok"], true);
    let role = role_id(&mut port, "mod");
    let [ann, bob] = [ANN, BOB].map(canonical);
    let text = format!("{} <@!{bob}> <@&{role}> @everyone", user(ANN));
    let (all_kinds, group) = (json!(["users", "roles", "everyone"]), "role:mod");

    // Bob may mention roles and everyone, and gets what the field lets through.
    for (allowed, expected) in [
        (None, &["everyone", ANN, group][..]),
        (Some(json!({})), &[]),
        (Some(json!({"parse":[]})), &[]),
        // As libraries write what they do not set.
        (
            Some(json!({"parse":null,"users":null,"roles":null,"replied_user":null})),
            &[],
        ),
        (Some(json!({"parse":all_kinds})), &["everyone", ANN, group]),
        (Some(json!({"parse":["users"]})), &[ANN]),
        (Some(json!({"parse":["roles"]})), &[group]),
        (Some(json!({"parse":["everyone"]})), &["everyone"]),
        // An empty list beside all of its kind says nothing.
        (
            Some(json!({"parse":["users","roles"],"users":[],"roles":[]})),
            &[ANN, group],
        ),
        (Some(json!({"users":[ann]})), &[ANN]),
        (Some(json!({"roles":[role]})), &[group]),
        (
            Some(json!({"parse":["everyone"],"users":[ann],"roles":[role]})),
            &["everyone", ANN, group],
        ),
        // One kind is not the other, and whoever is not in the text is not mentioned.
        (Some(json!({"users":[role],"roles":[ann]})), &[]),
        (
            Some(json!({"users":[canonical(OWNER),"1","1"],"parse":["roles"]})),
            &[group],
        ),
    ] {
        // Ten messages in ten seconds are the limit.
        backdate(&db);
        let mut request = write("bob", "general", &test_nonce(), &text);
        if let Some(allowed) = &allowed {
            request = allowing(request, allowed.clone());
        }
        let message = posted(&mut port, request, false);
        // Nobody notifies themselves.
        let found: Vec<_> = stored(&db, &message)
            .into_iter()
            .filter(|target| target != BOB)
            .collect();
        assert_eq!(found, expected, "{allowed:?}");
        assert_eq!(message["content"], text);
        let shown = message["mentions"].as_array().unwrap();
        let has = |name: &str| expected.contains(&name);
        assert_eq!(shown.iter().any(|person| person["id"] == ann), has(ANN));
        assert_eq!(message["mention_everyone"], has("everyone"), "{message}");
        let roles = message["mention_roles"].as_array().unwrap();
        assert_eq!(roles.len(), usize::from(has(group)), "{message}");
    }

    // It gives no right: neither to a bot nor to a member without it.
    backdate(&db);
    for seed in [&token, "ann"] {
        let request = write(seed, "general", "rights", &text);
        let request = allowing(request, json!({"parse":["everyone"],"roles":[role]}));
        let message = posted(&mut port, request, false);
        assert_eq!(stored(&db, &message), [""; 0], "{message}");
    }

    // Ann and Bob have read everything so far. A bot repeats what Ann wrote, and no
    // mention waits for either of them.
    let latest = port.send(all("ann", 1))["messages"][0]["intercord_id"].clone();
    for seed in ["ann", "bob"] {
        let read = json!({"op":"mark_read","session":hash(seed),"revision":0,
            "marks":[{"channel":"general","message":latest,"unread":false}]});
        assert_eq!(port.send(read)["ok"], true);
    }
    let waiting = |port: &mut Port| {
        ["ann", "bob"].map(|seed| {
            let asked = json!({"op":"read_state","session":hash(seed),"mentions":true});
            port.send(asked)["positions"][0]["mentions"].clone()
        })
    };
    let echo = write(&token, "general", "echo", &text);
    let echo = allowing(echo, json!({"parse":[]}));
    let message = posted(&mut port, echo.clone(), false);
    assert_eq!(message["mentions"], json!([]));
    assert_eq!(message["author"]["bot"], true);
    assert_eq!(waiting(&mut port), [0, 0]);
    // The repeat is the first message, whatever it allows now.
    let loud = allowing(echo, json!({"parse":["users"]}));
    assert_eq!(posted(&mut port, loud, true), message);
    assert_eq!(stored(&db, &message), [""; 0]);
    // And the same text without the field does notify them.
    posted(&mut port, write(&token, "general", "loud", &text), false);
    assert_eq!(waiting(&mut port), [1, 1]);

    // `replied_user` alone says whether an answer notifies its author.
    let question = json!({"id":message["id"]});
    let asked = posted(&mut port, write("ann", "general", "q", "roll"), false);
    for (allowed, mentions) in [
        (json!({}), false),
        (json!({"parse":["users"]}), false),
        (json!({"parse":["users"],"replied_user":false}), false),
        (json!({"replied_user":true}), true),
    ] {
        let mut request = allowing(write(&token, "general", &test_nonce(), "four"), allowed);
        request["replyTo"] = asked["id"].clone();
        let answer = posted(&mut port, request, false);
        let expected: &[&str] = if mentions { &[ANN] } else { &[] };
        assert_eq!(stored(&db, &answer), expected, "{answer}");
        assert_eq!(answer["type"], 19);
    }
    // Libraries also send it for a message that answers nothing.
    let plain = write(&token, "general", "plain", "hi");
    posted(
        &mut port,
        allowing(plain, json!({"replied_user":true})),
        false,
    );

    // A later edit mentions whom the text names, as in Discord, and notifies nobody.
    let quiet = allowing(
        write("bob", "general", "quiet", "x"),
        json!({"parse":["users"]}),
    );
    let quiet = posted(&mut port, quiet, false);
    let id = quiet["intercord_id"].as_str().unwrap();
    sent(&mut port, edit("bob", "general", id, "e1", &user(ANN)));
    assert_eq!(stored(&db, &quiet), [""; 0]);

    // What contradicts itself or cannot be read is refused, and stores nothing.
    let count = messages(&db);
    let many = |count: u64| (1..=count).map(|id| id.to_string()).collect::<Vec<_>>();
    for bad in [
        json!(null),
        json!([]),
        json!("users"),
        json!({"parse":["users"],"users":[ann]}),
        json!({"parse":["roles"],"roles":[role]}),
        json!({"parse":["here"]}),
        json!({"parse":["Users"]}),
        json!({"parse":"users"}),
        json!({"users":["ann"]}),
        json!({"users":["0"]}),
        json!({"users":[1]}),
        json!({"roles":["mod"]}),
        json!({"users":many(101)}),
        json!({"roles":many(101)}),
        json!({"replied_user":"true"}),
        json!({"replied_user":1}),
        json!({"repliedUser":true}),
    ] {
        let request = allowing(write(&token, "general", "bad", "x"), bad);
        port.reject(request, "invalid");
    }
    let mut both = allowing(
        write(&token, "general", "bad", "x"),
        json!({"parse":["users"]}),
    );
    both["replyTo"] = question["id"].clone();
    both["mentionAuthor"] = json!(true);
    port.reject(both.clone(), "invalid");
    assert_eq!(messages(&db), count);
    both["allowed_mentions"] = json!({"replied_user":true,"users":many(100)});
    posted(&mut port, both, false);
    // Only this command has the field.
    let mut other = say("ann", "general", "other", "x");
    other["allowed_mentions"] = json!({"parse":[]});
    port.reject(other, "invalid");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_bot_posts_only_what_it_was_given() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let (bot, token) = made(&mut port, create("owner", "Dice", &["general", "slow"]));
    let mut reading = create("owner", "Reader", &["general"]);
    reading["permissions"] = json!("66560");
    let (reader, silent) = made(&mut port, reading);
    // Both have a role with every right.
    let everything = (1 << 53) - 1;
    let roles = moderators("owner", 1, &[&bot, &reader], everything, json!([]));
    assert_eq!(port.send(roles)["ok"], true);
    port.reject(write(&silent, "general", "n1", "x"), "denied");
    assert_eq!(port.send(all(&silent, 4))["ok"], true);
    let mut raw = |channel: &str| {
        let request = write(&token, channel, "n1", "x");
        port.send_raw(&serde_json::to_vec(&request).unwrap())
    };
    assert_eq!(raw("other"), raw("nowhere"));
    assert_eq!(
        serde_json::from_slice::<Value>(&raw("other")).unwrap(),
        json!({"ok":false,"error":"denied"})
    );

    // Its text notifies no role and not everybody.
    let role = scoped_id(COMMUNITY, "role", "mod");
    let text = format!("@everyone <@&{role}> <@{}>", canonical(BOB));
    let loud = posted(&mut port, write(&token, "general", "n2", &text), false);
    assert_eq!(loud["mention_everyone"], false, "{loud}");
    assert_eq!(loud["mention_roles"], json!([]));
    assert_eq!(loud["mentions"][0]["id"], canonical(BOB));
    // Its channel's slowmode and the rules on words count for it.
    posted(&mut port, write(&token, "slow", "n3", "one"), false);
    let (_, slowmode) = port.limited(write(&token, "slow", "n4", "two"));
    assert!(slowmode);
    let rules = automod::save("owner", 0, "rules", json!([automod::words(&["apple"])]));
    assert_eq!(port.send(rules)["ok"], true);
    port.reject(write(&token, "general", "n5", "an apple"), "blocked");
    // The owner's text is above the rules, so the word alone is not it.
    posted(
        &mut port,
        write("owner", "general", "n6", "an apple"),
        false,
    );
    // Ten messages in ten seconds.
    forget_limits(&db);
    let before = messages(&db);
    let mut limited = None;
    for n in 0..11 {
        let reply = port.send(write(&token, "general", &format!("b{n}"), "fast"));
        limited = limited.or(rate_limited(&reply));
    }
    assert!(limited.is_some_and(|(_, slowmode)| !slowmode));
    assert!(messages(&db) - before <= 10);

    // A timed-out bot reads and is silent.
    let plain = moderators("owner", 2, &[], 0, json!([]));
    assert_eq!(port.send(plain)["ok"], true);
    assert_eq!(
        port.send(apply_timeout("owner", &bot, 1, 600, "t"))["ok"],
        true
    );
    port.reject(write(&token, "general", "n7", "x"), "denied");
    assert_eq!(port.send(all(&token, 4))["ok"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_post_meets_the_end_of_the_token_and_itself() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut one = community(&fixture);
    let mut two = Port::start(&fixture);
    sign_in(&mut two, "-2");
    let (bot, mut token) = made(&mut one, create("owner", "Dice", &["general", "other"]));
    sent(&mut one, say("ann", "general", "p1", "roll"));
    let question = two.send(all(&token, 1))["messages"][0].clone();

    // The same answer twice at once, as after a lost connection: one message.
    let answer = answering(write(&token, "general", "r1", "four"), &question, false);
    let (first, second, met) = while_committing(
        &server_admin(&fixture),
        (&mut one, answer.clone()),
        (&mut two, answer.clone()),
    );
    assert_eq!((&first["replay"], met), (&json!(false), true), "{first}");
    assert_eq!(second["replay"], true, "{second}");
    assert_eq!(first["message"], second["message"]);
    assert_eq!(messages(&db), 2);
    // Nobody learned of this one. The repeat finds it.
    let lost = write(&token, "other", "r2", "five");
    undecided(&fixture, &mut one, lost.clone());
    let (found, _) = within(&mut one, HELD_MS, lost);
    assert_eq!(found["replay"], true, "{found}");
    assert_eq!(messages(&db), 3);

    // The bot has read the question, and its token ends before it answers.
    let ends: [&dyn Fn() -> Value; 2] = [&|| on("bot_renew", "owner", &bot), &|| {
        on("bot_delete", "owner", &bot)
    }];
    for end in ends {
        assert_eq!(two.send(all(&token, 1))["ok"], true);
        let late = write(&token, "general", &test_nonce(), "late");
        let (ended, refused, met) =
            while_committing(&server_admin(&fixture), (&mut one, end()), (&mut two, late));
        assert_eq!((&ended["changed"], met), (&json!(true), true), "{ended}");
        assert_eq!(refused, json!({"ok":false,"error":"unauthorized"}));
        // Also the answer to a message that was posted before.
        two.reject(answer.clone(), "unauthorized");
        if let Some(new) = ended["token"].as_str() {
            token = new.to_owned();
        }
    }
    assert_eq!(messages(&db), 3);

    // What it wrote stays, and still says that it was a bot.
    let kept = two.send(all("ann-2", 1))["messages"][0].clone();
    assert_eq!(kept["author"]["bot"], true, "{kept}");
    assert_eq!(kept["author"]["id"], wire_id(&bot));
    // A new bot with its name is somebody else.
    let (_, next) = made(&mut one, create("owner", "Dice", &["general"]));
    posted(&mut two, write(&next, "general", "r1", "mine"), false);
    sent(&mut one, reply("ann", "general", "p2", "thanks", "msg-3"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn repeats_that_allow_something_else_meet() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut one = community(&fixture);
    let mut two = Port::start(&fixture);
    sign_in(&mut two, "-2");
    let (_, token) = made(&mut one, create("owner", "Dice", &["general"]));
    let (quiet, loud) = (json!({"parse":[]}), json!({"parse":["users"]}));
    for (name, first, second, expected) in [
        ("quiet", &quiet, &loud, &[][..]),
        ("loud", &loud, &quiet, &[ANN][..]),
    ] {
        let request =
            |allowed: &Value| allowing(write(&token, "general", name, &user(ANN)), allowed.clone());
        let (first, second, met) = while_committing(
            &server_admin(&fixture),
            (&mut one, request(first)),
            (&mut two, request(second)),
        );
        assert_eq!((&first["replay"], met), (&json!(false), true), "{first}");
        assert_eq!(second["replay"], true, "{second}");
        assert_eq!(first["message"], second["message"]);
        assert_eq!(stored(&db, &first["message"]), expected);
    }
    assert_eq!(messages(&db), 2);
}
