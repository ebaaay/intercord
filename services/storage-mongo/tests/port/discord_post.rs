//! Posting with Discord's IDs.
use super::{
    bots::{create, made, on, wire_id},
    discord_history::{page, scoped_id},
    message_actions::{
        community, delete, edit, forget_limits, moderators, named, reply, say, sent, sign_in, ANN,
        BOB,
    },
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
