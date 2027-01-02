//! Voice channels and admission.
use super::*;

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn voice_channels_are_listed_without_message_history() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&owner, "voice-owner", Some(0)))["revision"],
        1
    );
    assert_eq!(
        port.send(proof(&member, "voice-member", Some(0)))["revision"],
        1
    );
    let (view, history, connect) = (1_u64 << 10, 1_u64 << 16, 1_u64 << 20);
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("voice-owner"),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
                "permissions":(68_608 | connect).to_string()}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok":true,"revision":1})
    );
    let channel = |id: &str, kind: &str, parent: Option<&str>, position: u16, deny: u64| {
        json!({"id":id,"name":id,"type":kind,"parentId":parent,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom",
            "overwrites":[{"type":"role","id":"everyone","generation":null,
                "allow":"0","deny":deny.to_string()}]})
    };
    let channels = json!([
        channel("general", "text", None, 0, 0),
        channel("lounge", "category", None, 1, 0),
        channel("voice", "voice", Some("lounge"), 2, history),
        channel("muted", "voice", Some("lounge"), 3, history | connect),
        channel("private", "category", None, 4, 0),
        channel("hidden", "voice", Some("private"), 5, view),
        channel("unread", "text", Some("private"), 6, history)
    ]);
    assert_eq!(
        port.send(replace_channels("voice-owner", 1, channels)),
        json!({"ok":true,"revision":2})
    );
    let directory = port.send(json!({"op":"channels","session":hash("voice-member")}));
    let channels = directory["channels"].as_array().unwrap();
    let ids = channels
        .iter()
        .map(|channel| channel["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["general", "lounge", "voice", "muted"]);
    assert_eq!(channels[2]["canConnect"], true);
    assert_eq!(channels[3]["canConnect"], false);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn voice_admission_checks_one_snapshot() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let (owner, speaker, listener) = (id('a'), id('b'), id('c'));
    let mut port = Port::start(&fixture);
    // Moderation goes through a second worker. The first one keeps its
    // in-memory session, so only durable state can deny it.
    let mut other = Port::start(&fixture);
    for (member, seed) in [
        (&owner, "va-owner"),
        (&speaker, "va-speaker"),
        (&listener, "va-listener"),
    ] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(
        other.send(proof(&owner, "va-moderator", None))["active"],
        true
    );

    let (view, connect, speak) = (1_u64 << 10, 1_u64 << 20, 1_u64 << 21);
    let role = |id: &str, position: u16, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let replace_roles = |revision: i64, speakers: Value| {
        json!({
            "op":"replace_roles","session":hash("va-owner"),"revision":revision,
            "roles":[role("everyone", 0, 68_608 | connect), role("speakers", 1, speak)],
            "assignments":speakers,"channels":[{"id":"general","overwrites":[]}]
        })
    };
    assert_eq!(
        port.send(replace_roles(
            0,
            json!([{"member":speaker,"generation":1,"roleIds":["speakers"]}])
        )),
        json!({"ok":true,"revision":1})
    );
    let channel = |id: &str, kind: &str, position: u16, deny: u64| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom",
            "overwrites":[{"type":"role","id":"everyone","generation":null,
                "allow":"0","deny":deny.to_string()}]})
    };
    let catalog = |deny: u64| {
        json!([
            channel("general", "text", 0, 0),
            channel("lounge", "category", 1, 0),
            channel("voice", "voice", 2, deny),
            channel("hidden", "voice", 3, view)
        ])
    };
    assert_eq!(
        port.send(replace_channels("va-owner", 1, catalog(0))),
        json!({"ok":true,"revision":2})
    );

    let admit = |seed: &str, channel: &str, seat: &str| json!({"op":"voice_admit","session":hash(seed),"channel":channel,"seat":seat});
    let allowed = |port: &mut Port, seed: &str, member: &str, generation: i64, seat: &str| {
        let mut reply = port.send(admit(seed, "voice", seat));
        let expires = reply["expires"].take().as_i64().unwrap();
        let remaining = expires - DateTime::now().timestamp_millis();
        assert!((1..=900_000).contains(&remaining));
        assert_eq!(
            reply,
            json!({"ok":true,"member":member,"generation":generation,
                "channel":"voice","seat":seat,"expires":null})
        );
    };
    allowed(&mut port, "va-speaker", &speaker, 1, "publish");
    allowed(&mut port, "va-speaker", &speaker, 1, "listen");
    allowed(&mut port, "va-listener", &listener, 1, "listen");

    // SPEAK is separate from CONNECT, and a denial keeps the session.
    port.reject(admit("va-listener", "voice", "publish"), "denied");
    port.reject(admit("va-listener", "hidden", "listen"), "denied");
    allowed(&mut port, "va-listener", &listener, 1, "listen");
    // The owner bypasses a channel deny, but never the channel kind.
    assert_eq!(
        port.send(admit("va-owner", "hidden", "publish"))["generation"],
        1
    );
    for (seed, channel) in [
        ("va-owner", "general"),
        ("va-owner", "lounge"),
        ("va-owner", "missing"),
        ("va-speaker", "general"),
    ] {
        port.reject(admit(seed, channel, "listen"), "denied");
    }
    port.reject(admit("va-speaker", "bad/id", "listen"), "invalid");
    port.reject(admit("va-speaker", "voice", "stage"), "invalid");
    // The seats of a stage are none of a voice channel, also for the owner.
    for seat in ["ask", "speak", "moderate"] {
        port.reject(admit("va-owner", "voice", seat), "denied");
    }
    port.reject(admit("va-unknown", "voice", "listen"), "unauthorized");

    // Ownership that names another generation of the same member does not give
    // this one the owner's bypass.
    let db = fixture.database();
    let ownership = db.collection::<Document>("ownership");
    let bind_owner = |generation: i64| {
        let result = ownership
            .update_one(
                doc! {"_id": key(), "member": &owner},
                doc! {"$set": {"generation": generation}},
            )
            .run()
            .checked();
        assert_eq!(result.modified_count, 1);
    };
    bind_owner(2);
    port.reject(admit("va-owner", "voice", "listen"), "denied");
    port.reject(admit("va-owner", "hidden", "publish"), "denied");
    bind_owner(1);
    allowed(&mut port, "va-owner", &owner, 1, "publish");

    let question = |member: &str, generation: i64, seat: &str| json!({"member":member,"generation":generation,"channel":"voice","seat":seat});
    let review = |port: &mut Port, expected: [bool; 4]| {
        let seats = [
            question(&owner, 1, "publish"),
            question(&speaker, 1, "publish"),
            question(&speaker, 1, "listen"),
            question(&listener, 1, "listen"),
        ];
        assert_eq!(
            port.send(json!({"op":"voice_review","seats":seats})),
            json!({"ok":true,"allowed":expected})
        );
    };
    review(&mut port, [true, true, true, true]);

    // A channel deny and a removed role apply to the next admission.
    assert_eq!(
        port.send(replace_channels("va-owner", 2, catalog(connect))),
        json!({"ok":true,"revision":3})
    );
    port.reject(admit("va-listener", "voice", "listen"), "denied");
    review(&mut other, [true, false, false, false]);
    assert_eq!(
        port.send(replace_channels("va-owner", 3, catalog(0))),
        json!({"ok":true,"revision":4})
    );
    allowed(&mut port, "va-speaker", &speaker, 1, "publish");
    assert_eq!(
        port.send(replace_roles(4, json!([]))),
        json!({"ok":true,"revision":5})
    );
    port.reject(admit("va-speaker", "voice", "publish"), "denied");
    review(&mut other, [true, false, true, true]);
    allowed(&mut port, "va-speaker", &speaker, 1, "listen");

    // Hold the first read of a renewal while the second worker commits a timeout.
    let renewal = fixture.during(
        "find",
        || port.send(admit("va-listener", "voice", "listen")),
        || {
            assert_eq!(
                other.send(apply_timeout("va-moderator", &listener, 1, 600, "va-t"))["ok"],
                true
            );
        },
    );
    assert_eq!(renewal, json!({"ok":false,"error":"denied"}));
    review(&mut port, [true, false, true, false]);

    // A kick racing a fresh admission ends generation 1, even after rejoin.
    let admission = fixture.during(
        "find",
        || port.send(admit("va-speaker", "voice", "listen")),
        || {
            assert_eq!(
                other.send(kick("va-moderator", &speaker, 1, "va-k"))["revision"],
                2
            );
        },
    );
    assert_eq!(
        admission,
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    assert_eq!(
        other.send(proof(&speaker, "va-rejoined", Some(2)))["revision"],
        3
    );
    port.reject(
        admit("va-speaker", "voice", "listen"),
        "unauthorized: kicked",
    );
    allowed(&mut other, "va-rejoined", &speaker, 3, "listen");
    drop(port);
    let mut restarted = Port::start(&fixture);
    review(&mut restarted, [true, false, false, false]);

    let active = json!({"op":"voice_review","seats":[question(&speaker, 3, "listen")]});
    assert_eq!(restarted.send(active)["allowed"], json!([true]));
    let general = channel("general", "text", 0, 0);
    assert_eq!(
        other.send(replace_channels("va-moderator", 5, json!([general])))["ok"],
        true
    );
    review(&mut restarted, [false; 4]);
}

// The voice socket asks by the ID of its sign-in, because the bearer changes during a call.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_call_is_admitted_by_its_sign_in_until_that_ends() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let mut port = Port::start(&fixture);
    for (ch, seed) in [('a', "vs-owner"), ('b', "vs-caller"), ('c', "vs-kicked")] {
        assert_eq!(port.send(proof(&id(ch), seed, Some(0)))["revision"], 1);
    }
    assert_eq!(
        port.send(json!({
            "op":"replace_roles","session":hash("vs-owner"),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
                "permissions":(68_608_u64 | 1 << 20 | 1 << 21).to_string()}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]
        })),
        json!({"ok":true,"revision":1})
    );
    let channel = |id: &str, kind: &str, position: u16| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom","overwrites":[]})
    };
    let channels = json!([channel("general", "text", 0), channel("voice", "voice", 1)]);
    assert_eq!(
        port.send(replace_channels("vs-owner", 1, channels)),
        json!({"ok":true,"revision":2})
    );

    let sign_in = |port: &mut Port, seed: &str| {
        port.send(json!({"op":"auth","session":hash(seed)}))["sign_in"].clone()
    };
    let admit =
        |by: &Value| json!({"op":"voice_admit","session":by,"channel":"voice","seat":"publish"});
    let caller = sign_in(&mut port, "vs-caller");
    let kicked = sign_in(&mut port, "vs-kicked");
    assert_eq!(port.send(admit(&caller))["member"], json!(id('b')));
    assert_eq!(port.send(admit(&kicked))["member"], json!(id('c')));

    let next = json!({"op":"renew","session":hash("vs-caller"),"next":hash("vs-caller-2")});
    assert_eq!(port.send(next)["active"], true);
    assert_eq!(port.send(admit(&caller))["member"], json!(id('b')));
    let sign_out = json!({"op":"revoke","session":hash("vs-caller-2")});
    assert_eq!(port.send(sign_out)["ended"], true);
    port.reject(admit(&caller), "unauthorized");

    assert_eq!(
        port.send(kick("vs-owner", &id('c'), 1, &test_nonce()))["ok"],
        true
    );
    assert_eq!(port.send(admit(&kicked))["error"], "unauthorized");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn members_of_a_new_community_may_talk_in_its_voice_channels() {
    let fixture = Fixture::empty(&[]);
    assert!(fixture
        .init(super::COMMUNITY, "Retro Games")
        .status
        .success());
    // The owner invite has its own tests.
    fixture
        .database()
        .collection::<Document>("policies")
        .update_one(doc! {}, doc! {"$unset":{"owner_invite":""}})
        .run()
        .checked();
    let mut port = Port::start(&fixture);
    for (ch, seed) in [("a", "vn-owner"), ("b", "vn-member")] {
        let id = format!("m_{}", ch.repeat(43));
        assert_eq!(port.send(proof(&id, seed, Some(0)))["revision"], 1);
    }
    let channel = |id: &str, kind: &str, position: u16, deny: u64| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom",
            "overwrites":[{"type":"role","id":"everyone","generation":null,
                "allow":"0","deny":deny.to_string()}]})
    };
    let channels = json!([
        channel("general", "text", 0, 0),
        channel("voice", "voice", 1, 0),
        channel("stage", "voice", 2, 1 << 21),
        channel("crew", "voice", 3, 1 << 20)
    ]);
    assert_eq!(
        port.send(replace_channels("vn-owner", 0, channels))["ok"],
        true
    );
    let listed = port.send(json!({"op":"channels","session":hash("vn-member")}));
    for (index, connect, speak) in [(1, true, true), (2, true, false), (3, false, false)] {
        let row = &listed["channels"][index];
        assert_eq!(
            (&row["canConnect"], &row["canSpeak"]),
            (&json!(connect), &json!(speak))
        );
    }
    let sign_in = port.send(json!({"op":"auth","session":hash("vn-member")}))["sign_in"].clone();
    let admit = |channel: &str, seat: &str| json!({"op":"voice_admit","session":sign_in,"channel":channel,"seat":seat});
    assert_eq!(port.send(admit("voice", "publish"))["seat"], "publish");
    assert_eq!(port.send(admit("stage", "listen"))["seat"], "listen");
    port.reject(admit("stage", "publish"), "denied");
    port.reject(admit("crew", "listen"), "denied");
    // A camera or screen does not need the right to speak.
    assert_eq!(port.send(admit("voice", "send"))["seat"], "send");
    assert_eq!(port.send(admit("stage", "send"))["seat"], "send");
    assert_eq!(port.send(admit("stage", "watch"))["seat"], "watch");
    port.reject(admit("crew", "send"), "denied");
    port.reject(admit("crew", "watch"), "denied");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_picture_needs_every_right_at_admission_and_at_review() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let mut port = Port::start(&fixture);
    for (ch, seed) in [('a', "vp-owner"), ('b', "vp-member")] {
        assert_eq!(port.send(proof(&id(ch), seed, Some(0)))["revision"], 1);
    }
    let (stream, view, connect) = (1_u64 << 9, 1_u64 << 10, 1_u64 << 20);
    let rights = |port: &mut Port, revision: i64, bits: u64| {
        let roles = json!({
            "op":"replace_roles","session":hash("vp-owner"),"revision":revision,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
                "permissions":bits.to_string()}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]
        });
        assert_eq!(port.send(roles)["ok"], true);
    };
    let channel = |id: &str, kind: &str, position: u16| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,
            "topic":null,"slowmode":0,"permissionsMode":"custom","overwrites":[]})
    };
    let channels = json!([channel("general", "text", 0), channel("voice", "voice", 1)]);
    let replaced = port.send(replace_channels("vp-owner", 0, channels));
    assert_eq!(replaced["ok"], true);

    let admit = |seat: &str, channel: &str| json!({"op":"voice_admit","session":hash("vp-member"),"channel":channel,"seat":seat});
    let question = |seat: &str, channel: &str| json!({"member":id('b'),"generation":1,"channel":channel,"seat":seat});
    let check = |port: &mut Port, send: bool, watch: bool| {
        for (seat, allowed) in [("send", send), ("watch", watch)] {
            let reply = port.send(admit(seat, "voice"));
            assert_eq!(reply["ok"], allowed, "{seat}: {reply}");
            if allowed {
                assert_eq!(
                    (&reply["seat"], &reply["generation"]),
                    (&json!(seat), &json!(1))
                );
            } else {
                assert_eq!(reply["error"], "denied");
            }
        }
        let review = json!({"op":"voice_review","seats":[question("send", "voice"), question("watch", "voice")]});
        assert_eq!(port.send(review)["allowed"], json!([send, watch]));
    };
    // What the directory says of this channel, and of no other one.
    let told = |port: &mut Port, asked: bool| {
        let mut question = json!({"op":"directory","session":hash("vp-member")});
        if asked {
            question["streamRights"] = json!(true);
        }
        let reply = port.send(question);
        let channels = reply["head"]["channels"].as_array().unwrap();
        let other = |channel: &&Value| channel["id"] != "voice" && !channel["canStream"].is_null();
        assert_eq!(channels.iter().filter(other).count(), 0);
        let channel = channels.iter().find(|channel| channel["id"] == "voice");
        channel.map(|channel| channel.get("canStream").cloned())
    };
    for (revision, (bits, send, watch)) in (1..).zip([
        (view | connect | stream, true, true),
        (view | connect, false, true),
        (view | stream, false, false),
        (connect | stream, false, false),
        // The right to speak does not replace it.
        (view | connect | 1 << 21, false, true),
        (view | connect | stream, true, true),
    ]) {
        rights(&mut port, revision, bits);
        check(&mut port, send, watch);
        // The directory says the same, but only to a gateway that asks.
        let visible = bits & view != 0;
        assert_eq!(told(&mut port, true), visible.then(|| Some(json!(send))));
        assert_eq!(told(&mut port, false), visible.then_some(None));
    }
    port.reject(admit("send", "general"), "denied");
    let timeout = apply_timeout("vp-owner", &id('b'), 1, 600, &test_nonce());
    assert_eq!(port.send(timeout)["ok"], true);
    check(&mut port, false, false);
    assert_eq!(told(&mut port, true), Some(Some(json!(false))));
}
