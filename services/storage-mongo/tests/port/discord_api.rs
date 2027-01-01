//! Signed-in HTTP parity against two communities in the same replica set.
use super::{
    directory::{channel, everyone, role, set_roles},
    discord_history, mentions, message_actions as chat,
    two_communities::{start_second, SECOND},
    *,
};
use std::{
    io::{BufRead, BufReader, Write},
    process::Command,
};

const MEMBERS: [&str; 3] = [
    "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA",
    "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbA",
    "m_ccccccccccccccccccccccccccccccccccccccccccA",
];

/// The owner has a full profile, the moderator a user name. In the second
/// community the plain member joined without one.
fn profile(community: &str, actor: usize, discord_id: &str) -> Value {
    let username = format!("fixture_{}", &discord_id[16..]);
    match actor {
        0 => json!({"username":username, "global_name":format!("Owner {}", &community[24..]),
            "avatar":"0123456789abcdef".repeat(2)}),
        2 if community == SECOND => json!({}),
        _ => json!({"username":username}),
    }
}

fn prepare(port: &mut Port, community: &str, discord_ids: &[String; 3]) -> Value {
    let [owner, moderator, member] = ["dir-owner", "api-mod", "api-member"];
    for (actor, ((member, seed), id)) in MEMBERS
        .into_iter()
        .zip([owner, moderator, member])
        .zip(discord_ids)
        .enumerate()
    {
        let mut join = proof_with_discord(member, seed, Some(0), id);
        let profile = profile(community, actor, id);
        if profile != json!({}) {
            join["profile"] = profile;
        }
        assert_eq!(port.send(join)["revision"], 1);
    }
    let mut public = everyone();
    public["permissions"] = json!("101440"); // Read, send, attach and add reactions.
    set_roles(
        port,
        0,
        json!([
            public,
            role("badge", 1, Value::Null, false, "0"),
            role("mod", 2, json!("#127acd"), true, "8192")
        ]),
        &[(MEMBERS[1], &["badge", "mod"])],
        json!([{"id":"general"}]),
    );

    let mut group = channel("arcade", "category", None, 1);
    group["overwrites"] = json!([
        {"type":"role","id":"everyone","allow":"0","deny":"2048"},
        {"type":"role","id":"mod","allow":"2048","deny":"0"},
        {"type":"member","id":MEMBERS[1],"generation":1,"allow":"0","deny":"32768"}
    ]);
    let mut news = channel("news", "announcement", Some("arcade"), 2);
    news["permissionsMode"] = json!("category");
    let mut hidden = channel("secret", "text", None, 3);
    hidden["overwrites"] = json!([{"type":"role","id":"everyone","allow":"0","deny":"1024"}]);
    let mut voice = channel("voice", "voice", Some("arcade"), 4);
    voice["overwrites"] = json!([{"type":"role","id":"mod","allow":"3145728","deny":"0"}]);
    let mut forum = channel("forum", "forum", None, 5);
    forum["forum"] =
        json!({"guidelines":"Ask here","tags":forum_tags(&[("help", "Help", false, false)])});
    let mut general = channel("general", "text", None, 0);
    general["topic"] = json!(format!("History in {community}"));
    let reply = port.send(replace_channels(
        owner,
        1,
        // Not in the order of their positions.
        json!([forum, voice, general, hidden, news, group]),
    ));
    assert_eq!(reply["ok"], true, "{reply}");

    let kept = format!(
        "<@{}> <@&{}> @everyone A parent to keep",
        discord_ids[1],
        discord_history::scoped_id(community, "role", "badge")
    );
    for (seed, channel, nonce, content) in [
        (owner, "general", "api-0", kept.as_str()),
        (moderator, "general", "api-1", "A parent to delete"),
        (owner, "news", "api-6", "An announcement"),
        (owner, "secret", "api-7", "Private history"),
    ] {
        let content = format!("{content} in {community}");
        chat::sent(port, chat::say(seed, channel, nonce, &content));
    }
    chat::sent(
        port,
        mentions::pinging(
            chat::reply(member, "general", "api-2", "Live parent", "msg-1"),
            true,
        ),
    );
    chat::sent(
        port,
        chat::reply(owner, "general", "api-3", "Deleted parent", "msg-2"),
    );
    chat::sent(
        port,
        chat::edit(owner, "general", "msg-4", "api-4", "Edited reply"),
    );
    // The moderator has no right to mention everyone.
    chat::sent(
        port,
        chat::say(moderator, "general", "api-5", "Newest row @everyone"),
    );
    let pin = json!({"op":"pin","session":hash(owner),"channel":"general","message":"msg-3","pinned":true});
    assert_eq!(port.send(pin), json!({"ok":true,"changed":true}));

    let before = port.send(discord_history::page(owner, community, "general", 50));
    let parent = before["messages"][3]["id"].clone();
    assert!(parent.is_string(), "{before}");
    assert_eq!(
        port.send(chat::delete(moderator, "general", "msg-2", "api-delete"))["ok"],
        true
    );
    parent
}

#[test]
#[ignore = "requires the built gateway, pinned mongod and the Serein toolchain"]
fn member_discord_api() {
    let fixture = Fixture::create();
    assert!(fixture.open(SECOND, "Second"));
    let mut checker = Command::new("node")
        .args([
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../tools/check-member-discord-api.mjs"
            ),
            "--fixture",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("start member Discord API checker");
    let mut issuer = String::new();
    BufReader::new(checker.stdout.as_mut().unwrap())
        .read_line(&mut issuer)
        .unwrap();
    desktop::gateway_keys(
        &fixture,
        &hex::decode(issuer.trim()).expect("fixture issuer public key"),
    );
    let mut ports = [Port::start(&fixture), start_second(&fixture)];
    let mut gateways = Vec::new();
    let mut hosts = Vec::new();
    for (index, community) in [COMMUNITY, SECOND].into_iter().enumerate() {
        let discord_ids = std::array::from_fn(|actor| {
            (810_000_000_000_000_001_u64 + (index * 3 + actor) as u64).to_string()
        });
        let parent = prepare(&mut ports[index], community, &discord_ids);
        let (gateway, port) = desktop::start_gateway_with(
            &fixture,
            ORIGIN,
            "https://id.intercord.test",
            "1048576",
            false,
            community,
        );
        gateways.push(gateway);
        let people = MEMBERS
            .into_iter()
            .zip(discord_ids)
            .enumerate()
            .map(|(actor, (member, id))| {
                json!({"member":member,"profile":profile(community, actor, &id),"discordId":id})
            })
            .collect::<Vec<_>>();
        hosts.push(json!({"port":port,"community":community,"people":people,"parent":parent}));
    }
    write!(checker.stdin.take().unwrap(), "{}", json!(hosts)).unwrap();
    let output = checker.wait_with_output().unwrap();
    print!("{}", String::from_utf8_lossy(&output.stdout));
    assert!(output.status.success());
    for gateway in gateways {
        gateway.finish();
    }
}
