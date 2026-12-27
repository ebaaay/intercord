//! `BYPASS_SLOWMODE` in every kind of channel, against the real worker and a
//! real replica set. forum_limits.rs has the limits themselves.
use super::*;
use std::{thread, time::Duration};

/// Bit 52.
const SKIP: &str = "4503599627370496";
/// Bits 63, 52 and 0. A floating-point number would lose the last one.
const WIDE: &str = "9227875636482146305";
const SEEDS: [&str; 9] = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];

fn member(seed: &str) -> String {
    format!("m_{}", seed.repeat(43))
}

fn channel(id: &str, kind: &str, parent: Option<&str>, position: i64, mode: &str) -> Value {
    let slowmode = if kind == "category" { 0 } else { 3600 };
    let mut channel = json!({"id":id,"name":id,"type":kind,"parentId":parent,
        "position":position,"topic":null,"slowmode":slowmode,"permissionsMode":mode,
        "overwrites":[]});
    if kind == "forum" {
        let tags = forum_tags(&[("bug", "Bug", false, false)]);
        channel["forum"] = json!({"guidelines":"Be kind.","tags":tags});
    }
    channel
}

fn role_rule(id: &str, allow: &str, deny: &str) -> Value {
    json!({"type":"role","id":id,"generation":null,"allow":allow,"deny":deny})
}

fn member_rule(seed: &str, allow: &str, deny: &str) -> Value {
    json!({"type":"member","id":member(seed),"generation":1,"allow":allow,"deny":deny})
}

/// The channels `synced` and `forum-synced` follow the category. `own` and
/// `forum-own` do not.
fn roles(revision: i64, skipper: &Value) -> Value {
    let role = |id: &str, position: i64, bits: Value| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":bits})
    };
    // Messages, channels, threads and members. The first three skipped slowmode
    // in Discord until 23 February 2026.
    let manager = (1_u64 << 13 | 1 << 4 | 1 << 34 | 1 << 40).to_string();
    let assigned =
        |seed: &str, roles: Value| json!({"member":member(seed),"generation":1,"roleIds":roles});
    json!({"op":"replace_roles","session":hash("a"),"revision":revision,
    "roles":[role("everyone",0,json!("68608")),role("skipper",1,skipper.clone()),
        role("plain",2,json!("0")),role("manager",3,json!(manager)),
        role("admin",4,json!("8"))],
    "assignments":[
        assigned("b",json!(["skipper"])),assigned("d",json!(["skipper"])),
        assigned("e",json!(["plain"])),assigned("f",json!(["skipper"])),
        assigned("g",json!(["admin"])),assigned("h",json!(["manager"])),
        assigned("i",json!(["skipper","plain"]))],
    "channels":[
        {"id":"general","overwrites":[member_rule("c",SKIP,"0"),
            member_rule("d","0",SKIP),member_rule("g","0",SKIP)]},
        {"id":"category","overwrites":[role_rule("skipper","0",SKIP),
            role_rule("plain",SKIP,"0"),member_rule("c",SKIP,"0")]},
        {"id":"synced","overwrites":[]},
        {"id":"own","overwrites":[]},
        {"id":"forum-synced","overwrites":[]},
        {"id":"forum-own","overwrites":[role_rule("everyone","0",SKIP),
            member_rule("d","0",SKIP),role_rule("plain",SKIP,"0")]}]})
}

fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for seed in SEEDS {
        assert_eq!(
            port.send(proof(&member(seed), seed, Some(0)))["revision"],
            1
        );
    }
    let channels = json!([
        channel("general", "text", None, 0, "custom"),
        channel("category", "category", None, 1, "custom"),
        channel("synced", "text", Some("category"), 2, "category"),
        channel("own", "text", Some("category"), 3, "custom"),
        channel("forum-synced", "forum", Some("category"), 4, "category"),
        channel("forum-own", "forum", Some("category"), 5, "custom")
    ]);
    let saved = port.send(replace_channels("a", 0, channels));
    assert_eq!(saved, json!({"ok":true,"revision":1}));
    port
}

fn message(seed: &str, channel: &str) -> Value {
    let mut request = post(seed, "Hi");
    request["channel"] = json!(channel);
    request["nonce"] = json!(test_nonce());
    request
}

fn thread_in(seed: &str, channel: &str) -> Value {
    forum_post(seed, channel, &test_nonce(), "A title", &[], "A starter")
}

fn accepted(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    reply
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn every_level_of_overrides_decides_who_skips_slowmode() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let saved = port.send(roles(1, &json!(WIDE)));
    assert_eq!(saved, json!({"ok":true,"revision":2}));

    // Every bit survives the database, the reply and a restart.
    drop(port);
    let mut port = Port::start(&fixture);
    let session = |seed: &str| format!("{seed}-again");
    for seed in SEEDS {
        let resumed = port.send(proof(&member(seed), &session(seed), None));
        assert_eq!(resumed["active"], true);
    }
    let stored = port.send(json!({"op":"roles","session":hash("a-again")}));
    let find = |list: &str, id: &str| {
        let items = stored[list].as_array().unwrap();
        items.iter().find(|item| item["id"] == id).unwrap().clone()
    };
    assert_eq!(find("roles", "skipper")["permissions"], WIDE);
    assert_eq!(find("channels", "general")["overwrites"][0]["allow"], SKIP);

    let channels = ["general", "synced", "own", "forum-synced", "forum-own"];
    let mut wrong = vec![];
    for (seed, expected) in [
        // The owner.
        ("a", [true, true, true, true, true]),
        // The role, which the category and `forum-own` take away.
        ("b", [true, false, true, false, false]),
        // Only rules for this member.
        ("c", [true, true, false, true, false]),
        ("d", [false, false, true, false, false]),
        // A role that gets it from the category and from `forum-own`.
        ("e", [false, true, false, true, true]),
        // An administrator, although a rule takes it away.
        ("g", [true, true, true, true, true]),
        // The permissions that skipped slowmode in Discord before.
        ("h", [false, false, false, false, false]),
        // One role may, another may not: allowing wins.
        ("i", [true, true, true, true, true]),
    ] {
        let seed = session(seed);
        for (channel, skips) in channels.into_iter().zip(expected) {
            let next = if channel.starts_with("forum") {
                let first = accepted(&mut port, thread_in(&seed, channel));
                let thread = first["thread"]["id"].as_str().unwrap();
                vec![
                    thread_in(&seed, channel),
                    forum_reply(&seed, thread, &test_nonce(), "A reply"),
                ]
            } else {
                accepted(&mut port, message(&seed, channel));
                vec![message(&seed, channel)]
            };
            for request in next {
                let reply = port.send(request);
                let skipped = reply["ok"] == true;
                if !skipped {
                    let (_, slowmode) = rate_limited(&reply).unwrap();
                    assert!(slowmode, "{reply}");
                }
                if skipped != skips {
                    wrong.push(format!("{seed} in {channel}: {skipped}"));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn skipping_slowmode_leaves_the_other_limits() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    // Only the exact decimal text of a 64-bit number.
    for bits in [
        json!(4_503_599_627_370_496_u64),
        json!(4.503599627370496e15),
        json!("18446744073709551616"),
        json!("04503599627370496"),
        json!("4503599627370496n"),
    ] {
        port.reject(roles(1, &bits), "invalid");
    }
    assert_eq!(port.send(roles(1, &json!(SKIP)))["ok"], true);

    // Ten writes in ten seconds. The reason is then not slowmode.
    let burst = |port: &mut Port, request: Value| {
        let (wait, slowmode) = port.limited(request);
        assert!(!slowmode && wait <= 10_000, "{wait} {slowmode}");
    };
    for _ in 0..10 {
        accepted(&mut port, message("b", "general"));
    }
    burst(&mut port, message("b", "general"));
    let first = accepted(&mut port, thread_in("e", "forum-own"));
    let thread = first["thread"]["id"].as_str().unwrap();
    let reply = || forum_reply("e", thread, &test_nonce(), "A reply");
    for _ in 0..9 {
        accepted(&mut port, reply());
    }
    burst(&mut port, reply());
    burst(&mut port, thread_in("e", "forum-own"));

    // Two workers cannot pass that limit together.
    let mut second = Port::start(&fixture);
    let resumed = second.send(proof(&member("i"), "i-too", None));
    assert_eq!(resumed["active"], true);
    let write = |port: &mut Port, seed: &str| {
        (0..10)
            .filter(|_| port.send(message(seed, "own"))["ok"] == true)
            .count()
    };
    let written = thread::scope(|scope| {
        let one = scope.spawn(|| write(&mut port, "i"));
        let two = scope.spawn(|| write(&mut second, "i-too"));
        one.join().unwrap() + two.join().unwrap()
    });
    assert_eq!(written, 10);

    // A timeout is stronger.
    accepted(&mut port, message("f", "general"));
    accepted(&mut port, apply_timeout("a", &member("f"), 1, 60, "t-1"));
    for request in [message("f", "general"), thread_in("f", "forum-own")] {
        let refused = port.send(request);
        assert_eq!(refused["ok"], false);
        assert_ne!(refused["error"], "rate_limited");
    }

    // Taking the permission away applies slowmode at once, counted from the last
    // message. Giving it back lifts it at once.
    assert_eq!(port.send(roles(2, &json!("0")))["ok"], true);
    thread::sleep(Duration::from_secs(10));
    let (wait, slowmode) = port.limited(message("b", "general"));
    assert!(slowmode && wait > 3_500_000, "{wait} {slowmode}");
    assert_eq!(port.send(roles(3, &json!(SKIP)))["ok"], true);
    accepted(&mut port, message("b", "general"));
}
