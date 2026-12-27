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
    port.reject(admit("va-speaker", "voice", "speak"), "invalid");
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

    // A channel deny and a removed role apply to the next admission.
    assert_eq!(
        port.send(replace_channels("va-owner", 2, catalog(connect))),
        json!({"ok":true,"revision":3})
    );
    port.reject(admit("va-listener", "voice", "listen"), "denied");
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
    allowed(&mut port, "va-speaker", &speaker, 1, "listen");

    // A timeout committed elsewhere denies a session this worker still holds.
    assert_eq!(
        other.send(apply_timeout("va-moderator", &listener, 1, 600, "va-t"))["ok"],
        true
    );
    port.reject(admit("va-listener", "voice", "listen"), "unauthorized");

    // A kick ends generation 1. A rejoin does not revive its old session, and
    // the new session is admitted under the new generation.
    assert_eq!(
        other.send(kick("va-moderator", &speaker, 1, "va-k"))["revision"],
        2
    );
    port.reject(admit("va-speaker", "voice", "listen"), "unauthorized");
    assert_eq!(
        other.send(proof(&speaker, "va-rejoined", Some(2)))["revision"],
        3
    );
    port.reject(admit("va-speaker", "voice", "listen"), "unauthorized");
    allowed(&mut other, "va-rejoined", &speaker, 3, "listen");
}

/// The seats of a call as the gateway knows them.
struct Call {
    /// Session, member, generation, channel and kind.
    seats: Vec<(&'static str, String, i64, &'static str, &'static str)>,
}

impl Call {
    fn review(&self) -> Value {
        let seat = |(_, member, generation, channel, seat): &(_, _, _, _, _)| json!({"member":member,"generation":generation,"channel":channel,"seat":seat});
        json!({"op":"voice_review","seats":self.seats.iter().map(seat).collect::<Vec<_>>()})
    }

    /// The sessions that may stay. A fresh admission must decide the same.
    fn staying(&self, port: &mut Port) -> Vec<&'static str> {
        let reply = port.send(self.review());
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply.as_object().unwrap().len(), 2);
        let allowed = reply["allowed"].as_array().unwrap();
        assert_eq!(allowed.len(), self.seats.len());
        let mut staying = vec![];
        for (allowed, (seed, _, _, channel, seat)) in allowed.iter().zip(&self.seats) {
            let admitted = port.send(
                json!({"op":"voice_admit","session":hash(seed),"channel":channel,"seat":seat}),
            );
            assert_eq!(admitted["ok"], *allowed, "{seed} {channel}: {admitted}");
            if *allowed == true {
                staying.push(*seed);
            }
        }
        staying
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_review_names_exactly_the_seats_that_lost_their_right() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let [owner, speaker, listener, bystander, staff] = ['a', 'b', 'c', 'd', 'e'].map(id);
    // The gateway's worker holds the sessions and is asked. The changes come
    // through another one, so only the database can tell the first.
    let mut port = Port::start(&fixture);
    let mut other = Port::start(&fixture);
    for (member, seed) in [
        (&owner, "vr-owner"),
        (&speaker, "vr-speaker"),
        (&listener, "vr-listener"),
        (&bystander, "vr-bystander"),
        (&staff, "vr-staff"),
    ] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(
        other.send(proof(&owner, "vr-elsewhere", None))["active"],
        true
    );

    let (connect, speak, administrator) = (1_u64 << 20, 1_u64 << 21, 1_u64 << 3);
    let roles = |revision: i64, held: &[(&String, &str)]| {
        let role = |id: &str, position: u16, permissions: u64| {
            json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
                "permissions":permissions.to_string()})
        };
        let held = held
            .iter()
            .map(|(member, role)| json!({"member":member,"generation":1,"roleIds":[role]}))
            .collect::<Vec<_>>();
        json!({"op":"replace_roles","session":hash("vr-elsewhere"),"revision":revision,
            "roles":[role("everyone", 0, 68_608 | connect), role("speakers", 1, speak),
                role("staff", 2, administrator)],
            "assignments":held,"channels":[{"id":"general","overwrites":[]}]})
    };
    let channels = |revision: i64, lounge: &str, denied: u64| {
        let channel = |id: &str, kind: &str, position: u16, deny: u64| {
            json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,
                "topic":null,"slowmode":0,"permissionsMode":"custom",
                "overwrites":[{"type":"role","id":"everyone","generation":null,
                    "allow":"0","deny":deny.to_string()}]})
        };
        replace_channels(
            "vr-elsewhere",
            revision,
            json!([
                channel("general", "text", 0, 0),
                channel("lounge", lounge, 1, denied),
                channel("quiet", "voice", 2, 0)
            ]),
        )
    };
    let saved = |other: &mut Port, change: Value| {
        let reply = other.send(change.clone());
        assert_eq!(reply["ok"], true, "{reply} for {change}");
    };
    let held = [(&speaker, "speakers"), (&staff, "staff")];
    saved(&mut other, roles(0, &held));
    saved(&mut other, channels(1, "voice", 0));

    let mut call = Call {
        seats: vec![
            ("vr-owner", owner.clone(), 1, "lounge", "publish"),
            ("vr-speaker", speaker.clone(), 1, "lounge", "publish"),
            ("vr-listener", listener.clone(), 1, "lounge", "listen"),
            ("vr-bystander", bystander.clone(), 1, "quiet", "listen"),
            ("vr-staff", staff.clone(), 1, "lounge", "publish"),
        ],
    };
    let everyone = [
        "vr-owner",
        "vr-speaker",
        "vr-listener",
        "vr-bystander",
        "vr-staff",
    ];
    assert_eq!(call.staying(&mut port), everyone);

    // Closing one channel ends the seats there, except for those who may enter
    // anyway. The other channel does not notice.
    saved(&mut other, channels(2, "voice", connect));
    assert_eq!(
        call.staying(&mut port),
        ["vr-owner", "vr-bystander", "vr-staff"]
    );
    // A voice channel that became a text channel has no seats at all.
    saved(&mut other, channels(3, "text", 0));
    assert_eq!(call.staying(&mut port), ["vr-bystander"]);
    saved(&mut other, channels(4, "voice", 0));
    assert_eq!(call.staying(&mut port), everyone);

    // One member loses the role to speak, and only their seat ends.
    saved(&mut other, roles(5, &[(&staff, "staff")]));
    assert_eq!(
        call.staying(&mut port),
        ["vr-owner", "vr-listener", "vr-bystander", "vr-staff"]
    );
    saved(&mut other, roles(6, &held));

    // A timeout ends one seat and comes back with a lost exemption.
    saved(
        &mut other,
        apply_timeout("vr-elsewhere", &listener, 1, 600, "vr-timeout"),
    );
    assert_eq!(
        call.staying(&mut port),
        ["vr-owner", "vr-speaker", "vr-bystander", "vr-staff"]
    );
    saved(
        &mut other,
        roles(
            7,
            &[
                (&speaker, "speakers"),
                (&listener, "staff"),
                (&staff, "staff"),
            ],
        ),
    );
    assert_eq!(call.staying(&mut port), everyone);
    saved(&mut other, roles(8, &held));
    assert_eq!(
        call.staying(&mut port),
        ["vr-owner", "vr-speaker", "vr-bystander", "vr-staff"]
    );

    // A kick ends the seats of that generation. The next one has its own, and a
    // timeout from before still holds.
    for (member, reason) in [(&speaker, "vr-kick-1"), (&listener, "vr-kick-2")] {
        saved(&mut other, kick("vr-elsewhere", member, 1, reason));
    }
    assert_eq!(
        call.staying(&mut port),
        ["vr-owner", "vr-bystander", "vr-staff"]
    );
    for (member, seed) in [(&speaker, "vr-speaker-3"), (&listener, "vr-listener-3")] {
        assert_eq!(port.send(proof(member, seed, Some(2)))["revision"], 3);
        call.seats
            .push((seed, member.clone(), 3, "quiet", "listen"));
    }
    assert_eq!(
        call.staying(&mut port),
        ["vr-owner", "vr-bystander", "vr-staff", "vr-speaker-3"]
    );

    // Leaving ends the seat of whoever left.
    saved(
        &mut port,
        json!({"op":"leave","session":hash("vr-bystander")}),
    );
    assert_eq!(
        call.staying(&mut port),
        ["vr-owner", "vr-staff", "vr-speaker-3"]
    );

    // The former owner keeps only what everyone may do.
    // The kick took a role away, which counts as a change of the roles too.
    saved(&mut other, channels(10, "voice", connect));
    let consent = json!({"op":"consent_ownership","session":hash("vr-staff"),"revision":0});
    saved(&mut port, consent);
    saved(
        &mut other,
        json!({"op":"transfer_ownership","session":hash("vr-elsewhere"),"target":staff,
            "target_generation":1,"revision":0,"request_id":"vr-transfer"}),
    );
    assert_eq!(call.staying(&mut port), ["vr-staff", "vr-speaker-3"]);

    // Seats that nobody can have.
    let quiet = |member: &str, generation: i64, channel: &str| {
        json!({"op":"voice_review","seats":[
            {"member":member,"generation":generation,"channel":channel,"seat":"listen"},
            {"member":speaker,"generation":3,"channel":"quiet","seat":"listen"}]})
    };
    for (member, generation, channel) in [
        (speaker.as_str(), 2, "quiet"),
        (&speaker, 4, "quiet"),
        (&speaker, 3, "general"),
        (&speaker, 3, "missing"),
        (&id('z'), 1, "quiet"),
        ("m_short", 1, "quiet"),
        ("", 1, "quiet"),
    ] {
        assert_eq!(
            port.send(quiet(member, generation, channel)),
            json!({"ok":true,"allowed":[false,true]}),
            "{member} {generation} {channel}"
        );
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_timed_out_member_gets_no_seat_by_being_kicked_and_joining_again() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let (owner, target) = (id('a'), id('b'));
    let mut port = Port::start(&fixture);
    for (member, seed) in [(&owner, "vt-owner"), (&target, "vt-target")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let channels = json!([
        {"id":"general","name":"general","type":"text","parentId":null,"position":0,
            "topic":null,"slowmode":0,"overwrites":[]},
        {"id":"voice","name":"voice","type":"voice","parentId":null,"position":1,
            "topic":null,"slowmode":0,"overwrites":[]}
    ]);
    let revision = port.send(replace_channels("vt-owner", 0, channels))["revision"].clone();
    let roles = json!({"op":"replace_roles","session":hash("vt-owner"),"revision":revision,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
            "permissions":(68_608_u64 | 1 << 20).to_string()}],
        "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
    assert_eq!(port.send(roles)["ok"], true);
    let admit = |seed: &str| json!({"op":"voice_admit","session":hash(seed),"channel":"voice","seat":"listen"});
    assert_eq!(port.send(admit("vt-target"))["generation"], 1);

    let applied = port.send(apply_timeout("vt-owner", &target, 1, 6, "vt-timeout"));
    let until = applied["until"].as_i64().unwrap();
    port.reject(admit("vt-target"), "unauthorized");
    for (generation, seed) in [(1, "vt-back"), (3, "vt-back-again")] {
        let reason = format!("vt-kick-{generation}");
        assert_eq!(
            port.send(kick("vt-owner", &target, generation, &reason))["revision"],
            generation + 1
        );
        let joined = port.send(proof(&target, seed, Some(generation + 1)));
        assert_eq!(joined["revision"], generation + 2);
        port.reject(admit(seed), "unauthorized");
    }
    let remaining = until - DateTime::now().timestamp_millis();
    assert!(remaining > 0, "the refusals must come before the end");
    std::thread::sleep(std::time::Duration::from_millis(remaining as u64 + 50));
    assert_eq!(port.send(admit("vt-back-again"))["generation"], 5);
}
