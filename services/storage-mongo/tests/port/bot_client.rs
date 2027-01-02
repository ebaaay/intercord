//! The unchanged discord.js as a bot of the real gateway. See tools/bot-it.
use super::{
    bots::{create, made, on, wire_id},
    desktop::{gateway, Service},
    discord_history::{page, scoped_id},
    message_actions::{community, sign_in, BOB},
    *,
};
use std::{path::Path, process::Command};

const TOOL: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../tools/bot-it");

/// The public half of a key that signs nothing here. The members sign in at the worker.
pub(super) fn keys(host: &Fixture) {
    let mut command = Command::new("openssl");
    command
        .current_dir(&host.dir)
        .args(["genpkey", "-algorithm", "ed25519", "-out", "private"]);
    assert!(command.status().unwrap().success());
    let mut command = Command::new("openssl");
    command.current_dir(&host.dir).args([
        "pkey", "-in", "private", "-pubout", "-outform", "DER", "-out", "der",
    ]);
    assert!(command.status().unwrap().success());
    let der = fs::read(host.dir.join("der")).unwrap();
    desktop::gateway_keys(host, &der[der.len() - 32..]);
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix, Node, user namespaces and tools/bot-it"]
fn answers_each_message_once_until_its_token_ends() {
    let host = Fixture::create();
    let mut worker = community(&host);
    let bearer = format!("{}E", "a".repeat(42));
    // The gateway shows only members whose ID has the form of a real one, as Bob's has.
    assert_eq!(worker.send(proof(BOB, &bearer, None))["active"], true);
    let (bot, token) = made(&mut worker, create("owner", "Dice", &["general"]));
    // A member who knows the token of another bot signs in with its digest.
    let (_, taken) = made(&mut worker, create("owner", "Echo", &["general"]));
    assert_eq!(worker.send(proof(BOB, &taken, None))["active"], true);
    // There is another channel, and the bot must not learn of it.
    assert_eq!(
        worker.send(message_actions::say("ann", "other", "x", "Elsewhere"))["ok"],
        true
    );
    drop(worker);
    keys(&host);

    let mut command = Command::new("node");
    command
        .env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(TOOL).join("run.mjs"));
    if let Some(log) = std::env::var_os("BOT_IT_LOG") {
        command.env("BOT_IT_LOG", log);
    }
    let mut client = Service::start(command, &host.dir);
    client.expect("waiting\n", 20);
    let (service, port) = gateway(&host);
    let start = json!({"port":port, "token":token, "bot":wire_id(&bot), "member":bearer,
        "taken":taken, "channel":scoped_id(COMMUNITY, "channel", "general"),
        "name":fixture::NAME, "messages":format!("/v1/communities/{COMMUNITY}/channels/general/messages")});
    client.send(&start.to_string());
    client.expect("cuts\n", 150);
    service.finish();
    let (service, port) = gateway(&host);
    client.send(&json!({"port":port}).to_string());
    client.expect("restarted\n", 90);

    let mut other = Port::start(&host);
    sign_in(&mut other, "-2");
    made(&mut other, on("bot_renew", "owner-2", &bot));
    client.send("{}");
    client.expect("ended\n", 60);
    client.finish();
    service.finish();

    let stored = other.send(page("owner-2", COMMUNITY, "general", 50));
    let stored = stored["messages"].as_array().unwrap();
    let questions = [
        "first",
        "cut at event",
        "cut at post",
        "cut at answer",
        "after the restart",
    ];
    for question in questions {
        let asked: Vec<_> = (stored.iter())
            .filter(|message| message["content"] == question)
            .collect();
        assert_eq!(asked.len(), 1, "{question}");
        let answers = stored
            .iter()
            .filter(|message| message["message_reference"]["message_id"] == asked[0]["id"]);
        let answers: Vec<_> = answers.map(|message| message["content"].clone()).collect();
        assert_eq!(answers, [json!(format!("re {question}"))]);
    }
    assert_eq!(stored.len(), 2 * questions.len() + 1);
}
