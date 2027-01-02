//! Bots: who makes them, their tokens and retries.
use super::{
    message_actions::{community, moderators, sign_in, BOB, OWNER},
    *,
};

pub fn create(seed: &str, name: &str, channels: &[&str]) -> Value {
    json!({"op":"bot_create","session":hash(seed),"name":name,"permissions":"68608",
        "channels":channels,"request_id":test_nonce()})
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
fn only_the_owner_manages_bots() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    // Every permission that a number can name, with administrator among them.
    let all = moderators("owner", 1, &[BOB], (1 << 53) - 1, json!([]));
    assert_eq!(port.send(all)["ok"], true);
    made(&mut port, create("owner", "Dice", &["general"]));
    for seed in ["ann", "bob"] {
        for request in [list(seed), create(seed, "Mine", &["general"])] {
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
