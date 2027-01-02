//! Bots: who makes and removes them, their tokens, limits, retries and races.
use super::{
    message_actions::{community, moderators, sign_in, ANN, BOB, OWNER},
    *,
};

pub fn create(seed: &str, name: &str, channels: &[&str]) -> Value {
    json!({"op":"bot_create","session":hash(seed),"name":name,"permissions":"68608",
        "channels":channels,"request_id":test_nonce()})
}

pub fn on(op: &str, seed: &str, bot: &str) -> Value {
    json!({"op":op,"session":hash(seed),"bot":bot,"request_id":test_nonce()})
}

pub fn list(seed: &str) -> Value {
    json!({"op":"bots","session":hash(seed)})
}

/// The member ID and the token of a new bot, or of one with a new token.
#[track_caller]
pub fn made(port: &mut Port, request: Value) -> (String, String) {
    let reply = port.send(request);
    assert_eq!(reply["changed"], true, "{reply}");
    let text = |field: &str| reply[field].as_str().unwrap().to_owned();
    (text("bot"), text("token"))
}

#[track_caller]
pub fn done(port: &mut Port, request: Value) {
    let reply = port.send(request);
    let saved = ["ok", "retry", "changed"].map(|field| reply[field].clone());
    assert_eq!(saved, [json!(true), json!(false), json!(true)], "{reply}");
}

/// The ID that Discord's routes show for a member without a Discord account.
pub fn wire_id(member: &str) -> String {
    let body = json!(["intercord-id-v1", ORIGIN, COMMUNITY, "user", member]);
    let digest = Sha256::digest(body.to_string());
    ((u64::from_be_bytes(digest[..8].try_into().unwrap()) >> 11) + 1).to_string()
}

/// The entries of this kind in the audit log, newest first.
fn logged(port: &mut Port, seed: &str, action: i32) -> Value {
    let log = json!({"op":"audit_log","session":hash(seed),"action":action,"limit":50});
    port.send(log)["entries"].clone()
}

#[track_caller]
fn names(port: &mut Port, seed: &str) -> Vec<String> {
    let reply = port.send(list(seed));
    let bots = reply["bots"].as_array().expect("a list").iter();
    bots.map(|bot| bot["name"].as_str().unwrap().to_owned())
        .collect()
}

fn digest(db: &Database, bot: &str) -> Option<Vec<u8>> {
    let rows = db.collection::<Document>("bot_tokens");
    let row = rows
        .find_one(doc! {"_id":member_key(bot)})
        .run()
        .checked()?;
    Some(row.get_binary_generic("digest").unwrap().clone())
}

/// The limit on fast changes counts ten seconds.
fn forget_the_limit(db: &Database) {
    let rows = db.collection::<Document>("audit");
    let past = doc! {"$set":{"createdAt":DateTime::from_millis(0)}};
    rows.update_many(doc! {"event":"bot_changed"}, past)
        .run()
        .checked();
}

/// Everything that the database holds, as text.
fn everything(db: &Database) -> String {
    let mut text = String::new();
    for name in db.list_collection_names().run().checked() {
        let rows = db.collection::<Document>(&name);
        for row in rows.find(doc! {}).run().checked() {
            text += &row.checked().to_string();
        }
    }
    text
}

fn two_workers(fixture: &Fixture) -> (Port, Port) {
    let port = community(fixture);
    let mut other = Port::start(fixture);
    sign_in(&mut other, "-2");
    (port, other)
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_owner_makes_bots_and_the_token_is_shown_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    assert_eq!(names(&mut port, "owner"), [""; 0]);

    let first = create("owner", "Dice", &["general", "slow"]);
    let (bot, token) = made(&mut port, first.clone());
    let (other, other_token) = made(&mut port, create("owner", "Dice", &["other"]));
    assert!(bot != other && token != other_token);
    let id = wire_id(&bot);
    // Below every ID that Discord gives, so it is nobody else's.
    assert!(id.parse::<u64>().unwrap() <= 1 << 53);
    let secret = token
        .strip_prefix(&format!("icb1.{id}."))
        .expect("the form");
    assert_eq!(secret.len(), 43);
    assert_eq!(
        digest(&db, &bot),
        Some(Sha256::digest(token.as_bytes()).to_vec())
    );
    let seen = port.send(list("owner"));
    let created = seen["bots"][0]["createdAt"].clone();
    assert!(created.as_str().unwrap().ends_with('Z'));
    assert_eq!(
        seen["bots"][0],
        json!({"bot":bot,"id":id,"name":"Dice","permissions":"68608",
            "channels":["general","slow"],"creator":OWNER,"createdAt":created})
    );

    // It is a member with that name.
    let mut directory = json!({"op":"directory","session":hash("ann"),"profiles":true});
    directory = port.send(directory);
    let text = directory.to_string();
    assert!(text.contains(&bot) && text.contains("\"global_name\":\"Dice\""));
    assert_counts(&db, &[("members", 5)]);

    // The same request again makes no other one and shows no token. The same ID
    // for something else is a conflict.
    let repeated = json!({"ok":true,"bot":bot,"id":id,"retry":true,"changed":false,
        "token":null});
    assert_eq!(port.send(first.clone()), repeated);
    for (field, value) in [
        ("name", json!("Other")),
        ("permissions", json!("66560")),
        ("channels", json!(["general"])),
    ] {
        let mut another = first.clone();
        another[field] = value;
        port.reject(another, "conflict");
    }

    // All of it is still there after a restart. A channel that is gone is not
    // listed any more.
    drop(port);
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-3");
    let gone = json!({"op":"delete_channel","session":hash("owner-3"),"channel":"slow",
        "name":"slow","request_id":"gone"});
    assert_eq!(port.send(gone)["ok"], true);
    let seen = port.send(list("owner-3"));
    assert_eq!(seen["bots"][0]["channels"], json!(["general"]));

    let entry = logged(&mut port, "owner-3", 28);
    assert_eq!(entry[1]["target"], bot.as_str());
    assert_eq!(
        entry[1]["changes"],
        json!([{"key":"name","new":"Dice"},{"key":"permissions","new":"68608"},
            {"key":"channel_id","new":"general"},{"key":"channel_id","new":"slow"}])
    );

    // No row holds a token, neither here nor in a receipt or the log.
    let all = everything(&db);
    for token in [token, other_token] {
        let secret = token.rsplit('.').next().unwrap();
        assert!(!all.contains(secret));
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_owner_removes_bots_and_their_tokens() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let (bot, _) = made(&mut port, create("owner", "Dice", &["general"]));
    let (other, _) = made(&mut port, create("owner", "Dice", &["general"]));
    let delete = on("bot_delete", "owner", &bot);
    done(&mut port, delete.clone());
    let repeated = json!({"ok":true,"bot":bot,"id":wire_id(&bot),"retry":true,"changed":false});
    assert_eq!(port.send(delete), repeated);
    assert_eq!(digest(&db, &bot), None);
    assert!(digest(&db, &other).is_some());
    for request in [
        on("bot_delete", "owner", &bot),
        on("bot_delete", "owner", ANN),
    ] {
        port.reject(request, "not_found");
    }
    port.reject(on("bot_delete", "owner", "m_1"), "invalid");
    port.reject(on("bot_delete", "ann", &other), "denied");
    let left = port.send(list("owner"))["bots"].clone();
    assert_eq!(left.as_array().unwrap().len(), 1);
    assert_eq!(left[0]["bot"], other.as_str());
    let entry = logged(&mut port, "owner", 82);
    assert_eq!(entry[0]["target"], bot.as_str());
    assert_eq!(entry[0]["changes"], json!([{"key":"name","old":"Dice"}]));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_the_owner_manages_bots() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    // Every permission that a number can name, with administrator among them.
    let all = moderators("owner", 1, &[BOB], (1 << 53) - 1, json!([]));
    assert_eq!(port.send(all)["ok"], true);
    let (bot, _) = made(&mut port, create("owner", "Dice", &["general"]));
    for seed in ["ann", "bob"] {
        for request in [
            list(seed),
            create(seed, "Mine", &["general"]),
            on("bot_renew", seed, &bot),
            on("bot_delete", seed, &bot),
        ] {
            port.reject(request, "denied");
        }
    }

    let with = |field: &str, value: Value| {
        let mut request = create("owner", "Dice", &["general"]);
        request[field] = value;
        request
    };
    let many: Vec<_> = (0..11).map(|n| format!("c{n}")).collect();
    for bad in [
        with("name", json!("")),
        with("name", json!("a\nb")),
        with("name", json!("n".repeat(33))),
        with("name", json!("Discord helper")),
        with("name", json!("CLYDE")),
        with("name", json!("\u{2800}")),
        with("channels", json!([])),
        with("channels", json!(many)),
        with("channels", json!(["general", "general"])),
        with("channels", json!(["gen eral"])),
        // Nothing beyond reading and sending, and nothing without seeing.
        with("permissions", json!("68616")),
        with("permissions", json!("101376")),
        with("permissions", json!("76800")),
        with("permissions", json!("67584x")),
        with("permissions", json!("068608")),
        with("permissions", json!("67584000000000000000000")),
        with("permissions", json!("2048")),
        with("permissions", json!("0")),
        with("permissions", json!(68608)),
    ] {
        port.reject(bad, "invalid");
    }

    // Only text channels that are there.
    let channels = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"news","name":"news","type":"announcement","position":1},
        {"id":"talk","name":"talk","type":"voice","position":2},
        {"id":"top","name":"top","type":"category","position":3}
    ]);
    let changed = port.send(replace_channels("owner", 2, channels));
    assert_eq!(changed["ok"], true, "{changed}");
    for channel in ["nowhere", "other", "news", "talk", "top"] {
        let request = create("owner", "Dice", &["general", channel]);
        port.reject(request, "not_found");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_has_five_bots_and_they_count_as_members() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut one, mut two) = two_workers(&fixture);
    let mut last = String::new();
    for n in 0..4 {
        let request = create("owner", &format!("b{n}"), &["general"]);
        (last, _) = made(&mut one, request);
    }
    // Two at once cannot both take the last place.
    let (first, second, met) = while_committing(
        &server_admin(&fixture),
        (&mut one, create("owner", "last", &["general"])),
        (&mut two, create("owner-2", "too many", &["general"])),
    );
    assert_eq!((&first["ok"], met), (&json!(true), true), "{first}");
    assert_eq!(second, json!({"ok":false,"error":"too_many"}));
    assert_eq!(names(&mut two, "owner-2"), ["b0", "b1", "b2", "b3", "last"]);
    // A kick and a ban end one as well, and each frees its place.
    assert_eq!(one.send(kick("owner", &last, 1, "k"))["ok"], true);
    let bot = first["bot"].as_str().unwrap();
    let ban = json!({"op":"ban","session":hash("owner"),"target":bot,"request_id":"b"});
    assert_eq!(one.send(ban)["ok"], true);
    assert_eq!(digest(&db, &last).or(digest(&db, bot)), None);
    assert_eq!(names(&mut two, "owner-2"), ["b0", "b1", "b2"]);
    one.reject(on("bot_delete", "owner", &last), "not_found");
    made(&mut two, create("owner-2", "b4", &["general"]));

    // Ten changes in ten seconds, on every worker.
    for n in 0..4 {
        let (bot, _) = made(&mut one, create("owner", &format!("c{n}"), &["general"]));
        if n < 3 {
            forget_the_limit(&db);
            done(&mut one, on("bot_delete", "owner", &bot));
        }
    }
    forget_the_limit(&db);
    assert_eq!(names(&mut one, "owner").len(), 5);

    let first = one.send(list("owner"))["bots"][0]["bot"].clone();
    done(&mut one, on("bot_delete", "owner", first.as_str().unwrap()));
    forget_the_limit(&db);
    for _ in 0..5 {
        let (bot, _) = made(&mut one, create("owner", "again", &["general"]));
        done(&mut one, on("bot_delete", "owner", &bot));
    }
    // However long that took on a slow machine.
    let now = doc! {"$set":{"createdAt":DateTime::now()}};
    let last = doc! {"event":"bot_changed","createdAt":{"$gt":DateTime::from_millis(0)}};
    let changes = db.collection::<Document>("audit");
    let counted = changes.update_many(last, now).run().checked();
    assert_eq!(counted.matched_count, 10);
    let next = one.send(list("owner"))["bots"][0]["bot"].clone();
    let next = next.as_str().unwrap();
    for request in [
        create("owner-2", "fast", &["general"]),
        on("bot_renew", "owner-2", next),
        on("bot_delete", "owner-2", next),
    ] {
        assert!(!two.limited(request).1);
    }
    forget_the_limit(&db);
    made(&mut two, create("owner-2", "slow", &["general"]));

    // Whoever was a member once keeps a row, and so does a bot.
    let rows = db.collection::<Document>("members");
    let here = rows.count_documents(doc! {}).run().checked();
    let fill = (here..256).map(|n| {
        doc! {"_id":member_key(&format!("m_{n:043}")),"active":false,"generation":0_i64}
    });
    rows.insert_many(fill).run().checked();
    fixture.skip_final_check("it adds members by hand");
    let first = one.send(list("owner"))["bots"][0]["bot"].clone();
    done(&mut one, on("bot_delete", "owner", first.as_str().unwrap()));
    one.reject(create("owner", "full", &["general"]), "too_many");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_change_of_a_bot_is_saved_whole_and_meets_others() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut one, mut two) = two_workers(&fixture);

    // The community gets a new owner while the old one makes a bot.
    let consent = json!({"op":"consent_ownership","session":hash("ann"),"revision":0});
    assert_eq!(one.send(consent)["ok"], true);
    let transfer = json!({"op":"transfer_ownership","session":hash("owner"),"target":ANN,
        "target_generation":1,"revision":0,"request_id":"handover"});
    let (moved, late, met) = while_committing(
        &server_admin(&fixture),
        (&mut one, transfer),
        (&mut two, create("owner-2", "Late", &["general"])),
    );
    assert_eq!((&moved["ok"], met), (&json!(true), true), "{moved}");
    assert_eq!(late, json!({"ok":false,"error":"denied"}));
    assert_counts(&db, &[("bots", 0), ("bot_tokens", 0), ("members", 3)]);

    // A bot, its token, receipt and entry are saved together or not at all.
    for collection in ["bots", "bot_tokens", "audit_log"] {
        let writes = ["insert", "update"];
        let namespace = format!("intercord.{collection}");
        fixture.fail_commands(
            doc! {"times": 1},
            doc! {"failCommands":writes.to_vec(),"namespace":namespace,"errorCode":8000},
        );
        one.reject(create("ann", "Half", &["general"]), "unavailable");
        fixture.fail_commands("off", doc! {});
    }
    assert_counts(&db, &[("bots", 0), ("bot_tokens", 0), ("members", 3)]);

    // Nobody learned that this commit took effect, so nobody has the token. The
    // repeat finds the bot and says so.
    let request = create("ann", "Unknown", &["general"]);
    undecided(&fixture, &mut one, request.clone());
    let (reply, _) = within(&mut one, HELD_MS, request);
    assert_eq!(
        (&reply["retry"], &reply["token"]),
        (&json!(true), &Value::Null),
        "{reply}"
    );
    let bot = reply["bot"].as_str().unwrap();
    assert_eq!(names(&mut two, "ann-2"), ["Unknown"]);

    // Of two that remove it, one finds it gone.
    let (first, second, met) = while_committing(
        &server_admin(&fixture),
        (&mut one, on("bot_delete", "ann", bot)),
        (&mut two, on("bot_delete", "ann-2", bot)),
    );
    assert_eq!((&first["changed"], met), (&json!(true), true), "{first}");
    assert_eq!(second, json!({"ok":false,"error":"not_found"}));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn verify_finds_damaged_bots() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let (bot, _) = made(&mut port, create("owner", "Dice", &["general"]));
    let (ended, _) = made(&mut port, create("owner", "Ended", &["general"]));
    done(&mut port, on("bot_delete", "owner", &ended));
    let verify = |code: i32, expected: &str| {
        let output = command(&fixture).arg("--verify").output().unwrap();
        let report = String::from_utf8(output.stdout).unwrap();
        assert_eq!(output.status.code(), Some(code), "{expected}\n{report}");
        assert!(report.contains(expected), "{expected}\n{report}");
    };
    verify(0, "No problems found.");
    let change = |name: &str, row: Document, update: Document, code: i32, expected: &str| {
        let rows = db.collection::<Document>(name);
        let before = rows.find_one(row.clone()).run().checked().unwrap();
        if update.is_empty() {
            rows.delete_one(row.clone()).run().checked();
        } else {
            rows.update_one(row, update).run().checked();
        }
        verify(code, expected);
        let id = doc! {"_id":before.get_document("_id").unwrap()};
        let put = rows.replace_one(id, before).upsert(true);
        put.run().checked();
    };
    let of = |bot: &str| doc! {"_id":member_key(bot)};
    let receipt =
        |action: &str, bot: &str| doc! {"event":"bot_changed","action":action,"target":bot};
    let differs = "PROBLEM bots: bots that differ from the audit history: 1";
    for set in [
        doc! {"name":"Other"},
        doc! {"permissions":1024_i64},
        doc! {"channels":["general","other"]},
        doc! {"creator":BOB},
    ] {
        change("bots", of(&bot), doc! {"$set":set}, 1, differs);
    }
    let unreadable = "PROBLEM bots: rows that the worker cannot read: 1";
    for set in [
        doc! {"permissions":8_i64},
        doc! {"permissions":1 << 10},
        doc! {"channels":[]},
        doc! {"name":" "},
        doc! {"more":1},
    ] {
        change("bots", of(&bot), doc! {"$set":set}, 1, unreadable);
    }
    let bad_token = "PROBLEM bot_tokens: rows that the worker cannot read: 1";
    change(
        "bot_tokens",
        of(&bot),
        doc! {"$set":{"digest":"x"}},
        1,
        bad_token,
    );
    let none = doc! {};
    for gone in [&bot, &ended] {
        let missing = "PROBLEM bots: bots that are missing: 1";
        change("bots", of(gone), none.clone(), 1, missing);
        let unasked = "PROBLEM audit: requests for bots that are missing: 1";
        change("audit", receipt("created", gone), none.clone(), 1, unasked);
    }
    let unsaid = "PROBLEM audit: removals of bots that are missing: 1";
    change("audit", receipt("deleted", &ended), none.clone(), 1, unsaid);
    let tokenless = "Note bots: bots without a token, as after a restore. Each needs a new one: 1";
    change("bot_tokens", of(&bot), none, 0, tokenless);
    // As an older worker leaves it when it kicks a bot, and for a person.
    let tokens = db.collection::<Document>("bot_tokens");
    let mut token = tokens.find_one(of(&bot)).run().checked().unwrap();
    for (member, code, expected) in [
        (&*ended, 0, "Note bot_tokens: tokens of former members"),
        (
            ANN,
            1,
            "PROBLEM bot_tokens: tokens of nobody who is a bot: 1",
        ),
    ] {
        token.insert("_id", member_key(member));
        tokens.insert_one(&token).run().checked();
        verify(code, expected);
        tokens.delete_one(of(member)).run().checked();
    }
    verify(0, "No problems found.");
    // Rows of members that no command leaves like that.
    let again = doc! {"active":true,"generation":3_i64,"receipt":{"previous":2_i64,"direct":true}};
    for (bot, set, expected) in [
        (&bot, None, "PROBLEM bots: bots that are no members: 1"),
        (
            &bot,
            Some(doc! {"discord_id":"99999999999999999"}),
            "PROBLEM bots: bots that are people: 1",
        ),
        (
            &bot,
            Some(again.clone()),
            "PROBLEM bots: bots that joined again: 1",
        ),
        (
            &ended,
            Some(again),
            "PROBLEM bots: bots that were removed but are members: 1",
        ),
    ] {
        let update = set.map_or(doc! {}, |set| doc! {"$set":set});
        change("members", of(bot), update, 1, expected);
    }
    for name in ["bots", "members"] {
        let rows = db.collection::<Document>(name);
        let mut row = rows.find_one(of(&bot)).run().checked().unwrap();
        for n in 0..5 {
            row.insert("_id", member_key(&format!("m_{n:043}")));
            rows.insert_one(&row).run().checked();
        }
    }
    verify(1, "PROBLEM bots: more than 5 bots at once: 1");
}
