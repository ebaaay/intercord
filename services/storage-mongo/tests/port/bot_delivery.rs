//! What a connected bot is told, with the real gateway, worker and MongoDB: nothing from
//! a channel or a thread that it may not read, and each message as it is at that moment.
use super::{
    bot_client::keys,
    bots::{create, made},
    desktop::{gateway, Service},
    discord_history::scoped_id,
    message_actions::{community, delete, edit, say, sent, sign_in, BOB},
    *,
};
use std::process::Command;

const SCRIPT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../tools/bot-it/delivery.mjs"
);

/// Hides a channel from this bot with a rule of its own, or shows it again.
fn hide(port: &mut Port, channel: &str, bot: &str, hidden: bool) {
    let bits = |hidden: bool| json!({"allow":"0","deny":if hidden { "1024" } else { "0" }});
    let change = json!({"type":"member","id":bot,"from":bits(!hidden),"to":bits(hidden)});
    let reply = port.send(
        json!({"op":"update_channel_permissions","session":hash("owner-2"),"channel":channel,
        "changes":[change],"request_id":test_nonce()}),
    );
    assert_eq!(reply["ok"], true, "{reply}");
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix, Node and tools/bot-it"]
fn follows_the_rights_and_the_text_of_the_moment() {
    let host = Fixture::create();
    let mut port = community(&host);
    let bearer = format!("{}E", "a".repeat(42));
    assert_eq!(port.send(proof(BOB, &bearer, None))["active"], true);
    let (bot, token) = made(&mut port, create("owner", "Dice", &["general", "slow"]));
    sign_in(&mut port, "-2");
    hide(&mut port, "slow", &bot, true);
    keys(&host);

    let mut command = Command::new("node");
    command.env_clear().current_dir(&host.dir).arg(SCRIPT);
    let mut client = Service::start(command, &host.dir);
    let (service, number) = gateway(&host);
    let start = json!({"port":number, "token":token, "member":bearer,
        "channel":scoped_id(COMMUNITY, "channel", "general"),
        "messages":format!("/v1/communities/{COMMUNITY}/channels/general/messages")});
    client.send(&start.to_string());
    client.expect("ready\n", 60);

    sent(&mut port, say("owner-2", "other", "x1", "not given"));
    sent(&mut port, say("owner-2", "slow", "x2", "hidden by a rule"));
    for visibility in ["public", "private"] {
        let mut thread = forum_post("owner-2", "general", &test_nonce(), "Title", &[], "In it");
        if visibility == "private" {
            thread["visibility"] = json!(visibility);
        }
        let thread = port.send(thread);
        assert_eq!(thread["ok"], true, "{thread}");
        let id = thread["thread"]["id"].as_str().unwrap().to_owned();
        let reply = port.send(forum_reply("owner-2", &id, &test_nonce(), "Also in it"));
        assert_eq!(reply["ok"], true, "{reply}");
    }
    client.send("{}");
    client.expect("hidden\naway\n", 60);

    let draft = sent(&mut port, say("ann-2", "general", "e1", "draft"));
    let gone = sent(&mut port, say("ann-2", "general", "e2", "gone"));
    sent(&mut port, say("ann-2", "general", "e3", "last"));
    let id = |message: &Value| message["id"].as_str().unwrap().to_owned();
    let changes = [
        edit("ann-2", "general", &id(&draft), "e4", "final"),
        delete("ann-2", "general", &id(&gone), "e5"),
    ];
    for change in changes {
        let reply = port.send(change);
        assert_eq!(reply["ok"], true, "{reply}");
    }
    client.send("{}");
    client.expect("edited\n", 60);

    hide(&mut port, "general", &bot, true);
    sent(&mut port, say("ann-2", "general", "c1", "while closed"));
    client.send("{}");
    client.expect("closed\n", 30);
    hide(&mut port, "general", &bot, false);
    client.send("{}");
    client.expect("opened\n", 60);
    client.finish();
    service.finish();
}
