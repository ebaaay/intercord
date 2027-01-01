//! Which link of a message gets a card, and for whom.
use super::{
    message_actions::{community, moderators, say, sent, ANN, BOB},
    *,
};

const EMBED: u64 = 1 << 14;
const SEND: u64 = 1 << 11;
const READ: u64 = 1 << 10 | 1 << 16;
const LINK: &str = "https://one.example/a";

pub fn wanted(seed: &str, message: &str) -> Value {
    json!({"op":"embed_wanted","session":hash(seed),"channel":"general","message":message})
}

fn roles(revision: i64, everyone: u64, bob: u64, rules: Value) -> Value {
    let mut request = moderators("owner", revision, &[BOB], bob, rules);
    request["roles"][0]["permissions"] = json!(everyone.to_string());
    request
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_the_author_with_the_right_hears_which_link_to_fetch() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    sent(&mut port, say("bob", "general", "p1", LINK));
    sent(&mut port, say("ann", "general", "p2", LINK));
    sent(&mut port, say("bob", "general", "p3", "no link"));
    let rule = |allow: u64, deny: u64| {
        json!([{"type":"role","id":"mod","generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()}])
    };
    let mut revision = 1;
    let mut set = |port: &mut Port, everyone: u64, bob: u64, rules: Value| {
        let changed = port.send(roles(revision, everyone, bob, rules));
        assert_eq!(changed["ok"], true, "{changed}");
        revision += 1;
    };
    for (n, (everyone, bob, rules, may)) in [
        (READ | SEND, EMBED, json!([]), true),
        (READ | SEND, 0, json!([]), false),
        (READ | SEND, 0, rule(EMBED, 0), true),
        (READ | SEND | EMBED, 0, rule(0, EMBED), false),
        // A card needs the right to post too, and the channel has to be visible.
        (READ | EMBED, 0, json!([]), false),
        (READ | SEND | EMBED, 0, rule(0, 1 << 10), false),
        (READ, 1 << 3, json!([]), true),
    ]
    .into_iter()
    .enumerate()
    {
        set(&mut port, everyone, bob, rules);
        if may {
            let reply = port.send(wanted("bob", "msg-1"));
            assert_eq!(reply, json!({"ok":true,"url":LINK}), "{n}");
        } else {
            port.reject(wanted("bob", "msg-1"), "denied");
        }
    }

    // Not for the message of somebody else, one without a link or one that is not there.
    set(&mut port, READ | SEND | EMBED, 0, json!([]));
    let nothing = json!({"ok":true});
    for message in ["msg-2", "msg-3", "msg-99"] {
        assert_eq!(port.send(wanted("bob", message)), nothing);
    }
    assert_eq!(port.send(wanted("owner", "msg-1")), nothing);
    let mut elsewhere = wanted("bob", "msg-1");
    elsewhere["channel"] = json!("nowhere");
    port.reject(elsewhere, "denied");

    // While timed out, and after a kick.
    assert_eq!(
        port.send(apply_timeout("owner", BOB, 1, 600, "t"))["ok"],
        true
    );
    port.reject(wanted("bob", "msg-1"), "denied");
    assert_eq!(port.send(kick("owner", ANN, 1, "k"))["ok"], true);
    assert_eq!(port.send(wanted("ann", "msg-2"))["error"], "unauthorized");
}
