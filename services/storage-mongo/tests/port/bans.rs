//! Bans: who may, what they end, and that no way in gets past one.
use super::*;

const ROLES: [(&str, u16, u64); 5] = [
    ("everyone", 0, 68_608),
    ("helper", 1, 0),
    // KICK_MEMBERS and MODERATE_MEMBERS, but not BAN_MEMBERS.
    ("mod", 2, 1 << 1 | 1 << 40),
    ("banner", 3, 1 << 2),
    ("admin", 4, 1 << 3),
];

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn ban(seed: &str, target: &str, request_id: &str) -> Value {
    json!({"op":"ban","session":hash(seed),"target":target,"request_id":request_id})
}

fn unban(seed: &str, target: &str, request_id: &str) -> Value {
    json!({"op":"unban","session":hash(seed),"target":target,"request_id":request_id})
}

fn bans(seed: &str) -> Value {
    json!({"op":"bans","session":hash(seed)})
}

fn because(mut request: Value, reason: &str) -> Value {
    request["reason"] = json!(reason);
    request
}

/// A proof from before they carried the Discord ID.
fn without_discord_id(mut proof: Value) -> Value {
    proof.as_object_mut().unwrap().remove("discord_id");
    proof
}

fn refused(error: &str) -> Value {
    json!({"ok": false, "error": error})
}

fn done(target: &str, retry: bool) -> Value {
    json!({"ok": true, "member": target, "retry": retry})
}

fn assign(port: &mut Port, assignments: &[(&str, &str)]) {
    let current = port.send(json!({"op":"roles","session":hash("owner")}));
    let roles = ROLES
        .iter()
        .map(|(id, position, permissions)| {
            json!({"id":id,"name":if *id == "everyone" { "@everyone" } else { id },
                "position":position,"color":null,"hoist":false,
                "permissions":permissions.to_string()})
        })
        .collect::<Vec<_>>();
    let assignments = assignments
        .iter()
        .map(|(name, role)| json!({"member":member(name),"generation":1,"roleIds":[role]}))
        .collect::<Vec<_>>();
    let reply = port.send(json!({
        "op":"replace_roles","session":hash("owner"),"revision":current["revision"],
        "roles":roles,"assignments":assignments,
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(reply["ok"], true, "{reply}");
}

fn start(fixture: &Fixture, names: &[&str]) -> Port {
    let mut port = Port::start(fixture);
    for name in names {
        let joined = port.send(proof(&member(name), name, Some(0)));
        assert_eq!(joined["revision"], 1, "{name}: {joined}");
    }
    port
}

fn invite(db: &Database, code: &str) {
    let mut id = key();
    id.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes: hex::decode(hash(code)).unwrap(),
        },
    );
    db.collection::<Document>("invites")
        .insert_one(doc! {"_id": id, "remaining": 1_i32, "revoked": false,
        "expires": DateTime::now().timestamp_millis() + 3_600_000})
        .run()
        .checked();
}

fn count(db: &Database, name: &str, filter: Document) -> u64 {
    db.collection::<Document>(name)
        .count_documents(filter)
        .run()
        .checked()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn only_a_higher_rank_with_the_permission_can_ban() {
    let fixture = Fixture::create();
    let names = [
        "owner", "mod", "banner", "peer", "admin", "helper", "plain", "left",
    ];
    let mut port = start(&fixture, &names);
    let db = fixture.database();
    assign(
        &mut port,
        &[
            ("mod", "mod"),
            ("banner", "banner"),
            ("peer", "banner"),
            ("admin", "admin"),
            ("helper", "helper"),
        ],
    );
    for (actor, target) in [
        ("plain", "helper"),
        ("mod", "helper"),
        ("banner", "peer"),
        ("banner", "admin"),
        ("banner", "banner"),
        ("banner", "owner"),
        ("admin", "owner"),
        ("owner", "owner"),
        ("banner", "nobody"),
    ] {
        assert_eq!(
            port.send(ban(actor, &member(target), &test_nonce())),
            refused("denied"),
            "{actor} on {target}"
        );
    }
    for actor in ["plain", "mod"] {
        port.reject(bans(actor), "denied");
        port.reject(unban(actor, &member("helper"), &test_nonce()), "denied");
    }
    assert_eq!(count(&db, "bans", doc! {}), 0);

    // Rank alone decides for an administrator, unlike for a timeout.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("left")}))["ok"],
        true
    );
    for (actor, target) in [
        ("banner", "helper"),
        ("owner", "admin"),
        // Someone who already left can be banned too.
        ("banner", "left"),
    ] {
        let id = member(target);
        let reply = port.send(ban(actor, &id, &test_nonce()));
        assert_eq!(reply, done(&id, false), "{actor} on {target}");
    }
    let listed = port.send(bans("banner"));
    assert_eq!(listed["more"], false);
    let rows = listed["bans"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["member"], member("admin"));
    assert_eq!(rows[0]["by"], member("owner"));
    assert_eq!(rows[0]["discordId"], canonical(&member("admin")));
    assert_eq!(rows[0]["reason"], Value::Null);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_ban_ends_the_membership_and_refuses_every_way_back() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "target", "plain"]);
    let mut other = Port::start(&fixture);
    let db = fixture.database();
    let target = member("target");
    assert_eq!(other.send(proof(&target, "phone", None))["active"], true);
    assert_eq!(
        port.send(json!({"op":"consent_ownership","session":hash("target"),"revision":0}))["ok"],
        true
    );

    let request = because(ban("owner", &target, "ban-1"), "Spam");
    assert_eq!(port.send(request.clone()), done(&target, false));
    // Sessions end at once on this worker and on another one.
    port.reject(history("target"), "unauthorized");
    other.reject(history("phone"), "unauthorized");
    assert_eq!(count(&db, "ownership_consents", doc! {}), 0);
    let mut departed = member_key(&target);
    departed = doc! {"_id.member": departed, "event": "banned"};
    assert_eq!(count(&db, "audit", departed), 1);
    let receipt = db
        .collection::<Document>("audit")
        .find_one(doc! {"_id.event": "member_banned"})
        .run()
        .checked()
        .unwrap();
    assert_eq!(receipt.len(), 9);
    assert!(receipt.get_datetime("createdAt").is_ok());
    assert_eq!(receipt.get_str("reason"), Ok("Spam"));
    assert_eq!(receipt.get_i64("revision"), Ok(2));

    // Open joining, an invite, a plain sign-in, an old proof without a Discord
    // ID, and another member key for the same Discord account. The invite is
    // not spent, and somebody else can still use it.
    invite(&db, "invite");
    let row = |name: &str| {
        db.collection::<Document>(name)
            .find_one(doc! {"_id": member_key(&target)})
            .run()
            .checked()
    };
    let before = (row("members"), row("bans"));
    let mut invited = proof(&target, "invited", Some(2));
    invited["invite"] = json!(hash("invite"));
    let renamed = member("renamed");
    let discord_id = canonical(&target);
    for attempt in [
        proof(&target, "direct", Some(2)),
        invited,
        proof(&target, "again", None),
        without_discord_id(proof(&target, "legacy", Some(2))),
        without_discord_id(proof(&target, "legacy-2", None)),
        proof_with_discord(&renamed, "renamed", Some(0), &discord_id),
        proof_with_discord(&renamed, "renamed-2", None, &discord_id),
    ] {
        for port in [&mut port, &mut other] {
            let mut attempt = attempt.clone();
            attempt["proof"] = json!(hash(&test_nonce()));
            assert_eq!(port.send(attempt.clone()), refused("banned"), "{attempt}");
        }
    }
    assert_eq!((row("members"), row("bans")), before);
    assert_eq!(count(&db, "members", doc! {"_id.member": &renamed}), 0);
    // A proof that was already used says nothing about the ban.
    let used = proof(&target, "used", None);
    port.reject(used.clone(), "banned");
    port.reject(used, "denied");
    let mut guest = proof(&member("guest"), "guest", Some(0));
    guest["invite"] = json!(hash("invite"));
    assert_eq!(port.send(guest)["revision"], 1);

    // An exact retry repeats the answer. Another request finds them banned.
    assert_eq!(port.send(request.clone()), done(&target, true));
    port.reject(ban("owner", &target, "ban-1"), "conflict");
    port.reject(ban("owner", &member("plain"), "ban-1"), "conflict");
    port.reject(ban("owner", &target, "ban-2"), "conflict");

    // It holds after a restart, until someone lifts it.
    drop(port);
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    port.reject(proof(&target, "restarted", Some(2)), "banned");
    let lift = because(unban("owner-2", &target, "lift-1"), "Appealed");
    assert_eq!(port.send(lift.clone()), done(&target, false));
    assert_eq!(port.send(lift.clone()), done(&target, true));
    port.reject(unban("owner-2", &target, "lift-2"), "conflict");
    assert_eq!(port.send(bans("owner-2"))["bans"], json!([]));

    // Nothing comes back by itself: they join again, as a plain member.
    let resumed = port.send(proof(&target, "resumed", None));
    assert_eq!(
        (resumed["active"].clone(), resumed["revision"].clone()),
        (json!(false), json!(2))
    );
    assert_eq!(port.send(proof(&target, "back", Some(2)))["revision"], 3);
    // Late retries of the old requests neither ban them again nor end this.
    let retry = because(ban("owner-2", &target, "ban-1"), "Spam");
    assert_eq!(port.send(retry), done(&target, true));
    assert_eq!(port.send(lift), done(&target, true));
    assert_eq!(port.send(history("back"))["ok"], true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_ban_and_a_join_at_the_same_time_leave_nobody_inside() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let names = ["owner", "joiner", "banned", "invited"];
    let mut left = start(&fixture, &names);
    let mut right = Port::start(&fixture);
    let db = fixture.database();
    let admin = server_admin(&fixture);
    invite(&db, "invite");
    for name in &names[1..] {
        let leave = json!({"op":"leave","session":hash(name)});
        assert_eq!(left.send(leave)["ok"], true);
    }
    let [joiner, banned, invited] = ["joiner", "banned", "invited"].map(member);

    // The ban is being saved when they try to join, openly or with an invite.
    let mut with_invite = proof(&invited, "invited-2", Some(2));
    with_invite["invite"] = json!(hash("invite"));
    for (target, join) in [
        (&banned, proof(&banned, "banned-2", Some(2))),
        (&invited, with_invite),
    ] {
        let (first, second, met) = while_committing(
            &admin,
            (&mut left, ban("owner", target, &test_nonce())),
            (&mut right, join),
        );
        assert_eq!(first, done(target, false));
        assert_eq!((second, met), (refused("banned"), true));
    }

    // The join is being saved when they are banned: the ban ends it.
    let (first, second, met) = while_committing(
        &admin,
        (&mut right, proof(&joiner, "joiner-2", Some(2))),
        (&mut left, ban("owner", &joiner, &test_nonce())),
    );
    assert_eq!(first["revision"], 3, "{first}");
    assert_eq!((second, met), (done(&joiner, false), true));
    right.reject(history("joiner-2"), "unauthorized");
    let active = doc! {"_id.member": {"$ne": member("owner")}, "active": true};
    assert_eq!(count(&db, "members", active), 0);
    assert_eq!(count(&db, "bans", doc! {}), 3);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_role_change_that_is_being_saved_stops_a_ban() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let mut left = start(&fixture, &["owner", "banner", "here", "gone"]);
    let mut right = Port::start(&fixture);
    let db = fixture.database();
    let admin = server_admin(&fixture);
    assert_eq!(
        left.send(json!({"op":"leave","session":hash("gone")}))["ok"],
        true
    );
    assert_eq!(
        right.send(proof(&member("banner"), "banner-2", None))["active"],
        true
    );
    // Lifting a ban needs the same right, up to the same moment.
    let lifted = member("lifted");
    assert_eq!(left.send(proof(&lifted, "lifted", Some(0)))["revision"], 1);
    let request = ban("owner", &lifted, &test_nonce());
    assert_eq!(left.send(request), done(&lifted, false));
    for request in [
        ban("banner-2", &member("here"), &test_nonce()),
        ban("banner-2", &member("gone"), &test_nonce()),
        unban("banner-2", &lifted, &test_nonce()),
    ] {
        assign(&mut left, &[("banner", "banner")]);
        let current = left.send(json!({"op":"roles","session":hash("owner")}));
        let demote = json!({"op":"replace_roles","session":hash("owner"),
            "revision":current["revision"],
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,
                "hoist":false,"permissions":"68608"}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
        let (demoted, reply, met) =
            while_committing(&admin, (&mut left, demote), (&mut right, request.clone()));
        assert_eq!(demoted["ok"], true, "{demoted}");
        assert_eq!((reply, met), (refused("denied"), true), "{request}");
    }
    // Nor does a moderator lift one while they are being banned themselves.
    assign(&mut left, &[("banner", "banner")]);
    let banner = member("banner");
    let (first, second, met) = while_committing(
        &admin,
        (&mut left, ban("owner", &banner, &test_nonce())),
        (&mut right, unban("banner-2", &lifted, &test_nonce())),
    );
    assert_eq!(first, done(&banner, false));
    assert_eq!((second, met), (refused("unauthorized"), true));
    assert_eq!(count(&db, "bans", doc! {}), 2);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn bans_are_listed_in_pages_and_stay_in_their_community() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner"]);
    let db = fixture.database();
    let name = |index: usize| member(&format!("b{index:03}"));
    let row = |community: &str, id: &str, discord_id: String| {
        doc! {"_id": {"origin": ORIGIN, "community": community, "member": id},
        "actor": member("owner"), "createdAt": 1_800_000_000_000_i64, "discord_id": discord_id}
    };
    // Another community on the same database has banned the owner and more.
    const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";
    let mut rows = (0..205)
        .map(|index| row(COMMUNITY, &name(index), (1_000 + index).to_string()))
        .collect::<Vec<_>>();
    rows.push({
        let mut foreign = row(OTHER, &member("owner"), canonical(&member("owner")));
        foreign.insert("actor", member("somebody"));
        foreign
    });
    rows.push(row(OTHER, &member("guest"), canonical(&member("guest"))));
    db.collection::<Document>("bans")
        .insert_many(rows)
        .run()
        .checked();
    assert_eq!(
        port.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    assert_eq!(
        port.send(proof(&member("guest"), "guest", Some(0)))["revision"],
        1
    );

    let mut seen = vec![];
    let mut request = bans("owner");
    for (length, more) in [(100, true), (100, true), (5, false)] {
        let page = port.send(request.clone());
        let rows = page["bans"].as_array().unwrap();
        assert_eq!((rows.len(), page["more"].clone()), (length, json!(more)));
        seen.extend(
            rows.iter()
                .map(|row| row["member"].as_str().unwrap().to_owned()),
        );
        request["after"] = json!(seen.last().unwrap());
    }
    assert_eq!(seen, (0..205).map(name).collect::<Vec<_>>());
    for bad in [json!("guest"), json!(null), json!(1)] {
        let mut request = bans("owner");
        request["after"] = bad;
        port.reject(request, "invalid");
    }

    // A sign-in reads one ban at most, however many there are.
    let reads = fixture.profiled_reads("bans", || {
        let banned = proof_with_discord(&member("other-key"), "other", Some(0), "1100");
        port.reject(banned, "banned");
        let reply = port.send(proof(&member("free"), "free", Some(0)));
        assert_eq!(reply["revision"], 1);
    });
    let by_discord_id = |read: &&Document| {
        let command = read.get_document("command").unwrap();
        let filter = command.get_document("filter").unwrap();
        filter.contains_key("discord_id")
    };
    assert_eq!(reads.iter().filter(by_discord_id).count(), 2);
    for read in &reads {
        let docs = read.get("docsExamined").unwrap();
        let docs = docs
            .as_i64()
            .or_else(|| docs.as_i32().map(i64::from))
            .unwrap();
        assert!(docs <= 1, "read {docs} rows: {:?}", read.get("planSummary"));
    }

    // A damaged row stops the list and the sign-in, and never reads as no ban.
    db.collection::<Document>("bans")
        .update_one(
            doc! {"_id": member_key(&name(0))},
            doc! {"$set": {"extra": true}},
        )
        .run()
        .checked();
    port.reject(bans("owner"), "unavailable");
    let damaged = proof_with_discord(&name(0), "damaged", Some(0), "1000");
    port.reject(damaged, "unavailable");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_database_from_before_bans_needs_no_preparation() {
    let fixture = Fixture::create();
    let db = fixture.database();
    db.collection::<Document>("bans").drop().run().checked();
    check(&fixture, true);
    let mut left = start(&fixture, &["owner", "one", "two", "plain"]);
    let mut right = Port::start(&fixture);
    assert_eq!(
        right.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    assert_eq!(left.send(bans("owner"))["bans"], json!([]));
    left.reject(unban("owner", &member("one"), "none"), "conflict");
    assert!(!db
        .list_collection_names()
        .run()
        .checked()
        .contains(&"bans".to_owned()));

    // Two first bans at once: both create the collection, and both count.
    let [one, two] = ["one", "two"].map(member);
    let barrier = std::sync::Barrier::new(2);
    let (first, second) = std::thread::scope(|scope| {
        let running = scope.spawn(|| {
            barrier.wait();
            left.send(ban("owner", &one, "one"))
        });
        barrier.wait();
        let second = right.send(ban("owner-2", &two, "two"));
        (running.join().unwrap(), second)
    });
    assert_eq!((first, second), (done(&one, false), done(&two, false)));
    for target in [&one, &two] {
        left.reject(proof(target, &test_nonce(), Some(2)), "banned");
        let renamed = proof_with_discord(
            &member("renamed"),
            &test_nonce(),
            Some(0),
            &canonical(target),
        );
        right.reject(renamed, "banned");
    }
    assert_eq!(
        left.send(proof(&member("plain"), "plain-2", None))["active"],
        true
    );
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_timeout_outlasts_a_ban_and_its_removal() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "target"]);
    let db = fixture.database();
    let target = member("target");
    let timeout = || {
        db.collection::<Document>("member_timeouts")
            .find_one(doc! {})
            .run()
            .checked()
            .expect("a timeout")
    };
    let applied = port.send(apply_timeout("owner", &target, 1, 3_600, "timeout"));
    assert_eq!(applied["ok"], true, "{applied}");
    let stored = timeout();

    assert_eq!(
        port.send(ban("owner", &target, "ban")),
        done(&target, false)
    );
    assert_eq!(timeout(), stored);
    assert_eq!(
        port.send(unban("owner", &target, "unban")),
        done(&target, false)
    );
    assert_eq!(timeout(), stored);
    // They join again and still have to wait. Then a moderator ends it.
    assert_eq!(port.send(proof(&target, "back", Some(2)))["revision"], 3);
    port.reject(history("back"), "unauthorized");
    port.reject(proof(&target, "waiting", None), "denied");
    let end = json!({"op":"remove_timeout","session":hash("owner"),"target":target,
        "target_generation":3,"request_id":"end"});
    let ended = port.send(end);
    assert_eq!(ended["ok"], true, "{ended}");
    assert_eq!(port.send(history("back"))["ok"], true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn check_reports_bans_that_were_lost() {
    let fixture = Fixture::create();
    let names = ["owner", "one", "two", "free"];
    let mut port = start(&fixture, &names);
    let db = fixture.database();
    let [one, two, free] = ["one", "two", "free"].map(member);
    for (request, target) in [
        (ban("owner", &one, "1"), &one),
        (ban("owner", &two, "2"), &two),
        (unban("owner", &two, "3"), &two),
        (ban("owner", &two, "4"), &two),
        (ban("owner", &free, "5"), &free),
        (unban("owner", &free, "6"), &free),
    ] {
        assert_eq!(port.send(request), done(target, false));
    }
    drop(port);
    check(&fixture, true);

    // One lost row is enough, and so is the whole collection, which the worker
    // itself takes for a community without bans.
    let bans = db.collection::<Document>("bans");
    for target in [&one, &two] {
        let id = doc! {"_id": member_key(target)};
        let row = bans.find_one_and_delete(id).run().checked().unwrap();
        check(&fixture, false);
        bans.insert_one(row).run().checked();
        check(&fixture, true);
    }
    fixture.rename("bans", "elsewhere");
    check(&fixture, false);
    // Another community's bans explain nothing here.
    let mut foreign = member_key(&one);
    foreign.insert("community", "0194ad36-298f-7b7a-aee5-a860e50fef24");
    let elsewhere = db.collection::<Document>("elsewhere");
    let mut row = elsewhere.find_one(doc! {}).run().checked().unwrap();
    row.insert("_id", foreign);
    bans.insert_one(row).run().checked();
    check(&fixture, false);
    bans.drop().run().checked();
    fixture.rename("elsewhere", "bans");
    check(&fixture, true);

    // Damage counts as well.
    let one = doc! {"_id": member_key(&one)};
    bans.update_one(one, doc! {"$set": {"extra": true}})
        .run()
        .checked();
    check(&fixture, false);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_ban_ends_the_invites_that_the_person_made() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "admin", "helper"]);
    let db = fixture.database();
    assign(&mut port, &[("admin", "admin"), ("helper", "admin")]);
    let make = |port: &mut Port, seed: &str| {
        let reply = port.send(json!({"op":"invite_create","session":hash(seed),
            "digest":hash(&format!("{seed}-code")),"max_age":3600,"max_uses":5,
            "request_id":seed}));
        assert_eq!(reply["ok"], true, "{reply}");
    };
    for seed in ["owner", "admin", "helper"] {
        make(&mut port, seed);
    }
    db.collection::<Document>("policies")
        .update_one(doc! {"_id": key()}, doc! {"$set": {"direct": false}})
        .run()
        .checked();
    let invites = db.collection::<Document>("invites");
    let left_over = invites
        .find_one(doc! {"inviter": member("helper")})
        .run()
        .checked()
        .unwrap();

    let admin = member("admin");
    assert_eq!(port.send(ban("owner", &admin, "1")), done(&admin, false));
    // An older worker does not end the invites of someone who leaves.
    let helper = member("helper");
    let leave = json!({"op":"leave","session":hash("helper")});
    assert_eq!(port.send(leave)["ok"], true);
    invites.insert_one(left_over).run().checked();
    assert_eq!(port.send(ban("owner", &helper, "2")), done(&helper, false));

    for (inviter, joins) in [("admin", false), ("helper", false), ("owner", true)] {
        let mut request = proof(&member("friend"), &test_nonce(), Some(0));
        request["invite"] = json!(hash(&format!("{inviter}-code")));
        let reply = port.send(request);
        assert_eq!(reply["ok"], joins, "{inviter}: {reply}");
    }
    // Nor does somebody else's invite let a banned person in.
    let mut request = proof(&admin, "back", Some(2));
    request["invite"] = json!(hash("owner-code"));
    port.reject(request, "banned");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_unban_finds_a_ban_whose_commit_is_still_open() {
    let fixture = Fixture::create();
    let mut left = start(&fixture, &["owner", "same", "other"]);
    let mut right = Port::start(&fixture);
    assert_eq!(
        right.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    for (name, seed) in [("same", "owner"), ("other", "owner-2")] {
        let target = member(name);
        undecided(&fixture, &mut left, ban("owner", &target, name));
        let port = if name == "same" {
            &mut left
        } else {
            &mut right
        };
        let (reply, _) = within(port, 5_000, unban(seed, &target, &format!("undo-{name}")));
        assert_eq!(reply, done(&target, false), "{name}");
    }
    assert_eq!(count(&fixture.database(), "bans", doc! {}), 0);
    // Both made it into the record, in this order for each person.
    check(&fixture, true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_ban_finds_an_unban_whose_commit_is_still_open() {
    let fixture = Fixture::create();
    let mut left = start(&fixture, &["owner", "same", "other"]);
    let mut right = Port::start(&fixture);
    assert_eq!(
        right.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    for (name, seed) in [("same", "owner"), ("other", "owner-2")] {
        let target = member(name);
        assert_eq!(left.send(ban("owner", &target, name)), done(&target, false));
        let lift = unban("owner", &target, &format!("undo-{name}"));
        undecided(&fixture, &mut left, lift);
        let port = if name == "same" {
            &mut left
        } else {
            &mut right
        };
        let (reply, _) = within(port, 5_000, ban(seed, &target, &format!("again-{name}")));
        assert_eq!(reply, done(&target, false), "{name}");
        port.reject(proof(&target, &test_nonce(), Some(2)), "banned");
    }
    assert_eq!(count(&fixture.database(), "bans", doc! {}), 2);
    check(&fixture, true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_discord_account_that_never_was_here_can_be_banned() {
    let fixture = Fixture::create();
    let names = ["owner", "banner", "admin", "here", "gone"];
    let mut port = start(&fixture, &names);
    let db = fixture.database();
    assign(&mut port, &[("banner", "banner"), ("admin", "admin")]);
    let leave = json!({"op":"leave","session":hash("gone")});
    assert_eq!(port.send(leave)["ok"], true);
    let account = |name: &str| format!("d_{}", canonical(&member(name)));

    // The right and the rank count, also when a member is named by Discord ID.
    port.reject(ban("here", &account("stranger"), "1"), "denied");
    for protected in ["owner", "banner", "admin"] {
        port.reject(ban("banner", &account(protected), protected), "denied");
    }
    for bad in ["d_", "d_0", "d_01", "d_18446744073709551616", "x_1", "1"] {
        port.reject(ban("banner", bad, "bad"), "invalid");
        port.reject(unban("banner", bad, "bad"), "invalid");
    }
    port.reject(kick("owner", &account("here"), 1, "kick"), "invalid");
    assert_eq!(count(&db, "bans", doc! {}), 0);

    let stranger = account("stranger");
    let request = because(ban("banner", &stranger, "stranger"), "Raid");
    assert_eq!(port.send(request.clone()), done(&stranger, false));
    assert_eq!(port.send(request), done(&stranger, true));
    port.reject(ban("banner", &stranger, "again"), "conflict");
    let join = proof(&member("stranger"), "stranger", Some(0));
    port.reject(join, "banned");
    assert_eq!(
        port.send(proof(&member("other"), "other", Some(0)))["revision"],
        1
    );

    // A known person is banned as the member they are or were.
    for name in ["here", "gone"] {
        let reply = port.send(ban("banner", &account(name), name));
        assert_eq!(reply, done(&account(name), false));
        port.reject(ban("banner", &member(name), &test_nonce()), "conflict");
        port.reject(proof(&member(name), &test_nonce(), Some(2)), "banned");
    }
    port.reject(history("here"), "unauthorized");
    let listed = port.send(bans("banner"));
    let keys: Vec<_> = listed["bans"].as_array().unwrap().iter().collect();
    let keys: Vec<_> = keys
        .iter()
        .map(|ban| ban["member"].as_str().unwrap())
        .collect();
    assert_eq!(keys, [stranger.as_str(), &member("gone"), &member("here")]);
    assert_eq!(listed["bans"][0]["discordId"], stranger[2..]);
    let mut rest = bans("banner");
    rest["after"] = json!(stranger);
    assert_eq!(port.send(rest)["bans"].as_array().unwrap().len(), 2);
    check(&fixture, true);

    for name in ["stranger", "here", "gone"] {
        let lift = unban("banner", &account(name), name);
        assert_eq!(port.send(lift.clone()), done(&account(name), false));
        assert_eq!(port.send(lift), done(&account(name), true));
        port.reject(unban("banner", &account(name), &test_nonce()), "conflict");
    }
    assert_eq!(count(&db, "bans", doc! {}), 0);
    let join = proof(&member("stranger"), "stranger-2", Some(0));
    assert_eq!(port.send(join)["revision"], 1);
    check(&fixture, true);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn check_passes_again_once_a_lost_ban_was_made_and_lifted_again() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "target"]);
    let db = fixture.database();
    let target = member("target");
    let lose = || {
        let rows = db.collection::<Document>("bans");
        let lost = rows.delete_many(doc! {}).run().checked();
        assert_eq!(lost.deleted_count, 1);
        check(&fixture, false);
    };
    assert_eq!(port.send(ban("owner", &target, "1")), done(&target, false));
    lose();
    assert_eq!(port.send(ban("owner", &target, "2")), done(&target, false));
    check(&fixture, true);
    assert_eq!(
        port.send(unban("owner", &target, "3")),
        done(&target, false)
    );
    check(&fixture, true);
    // The next loss still shows.
    assert_eq!(port.send(ban("owner", &target, "4")), done(&target, false));
    lose();
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_ban_learns_a_discord_id_that_is_being_stored() {
    let mut fixture = Fixture::create();
    fixture.stop();
    fixture.start_with(&["--setParameter", "enableTestCommands=1"]);
    let mut left = start(&fixture, &["owner"]);
    let mut right = Port::start(&fixture);
    let admin = server_admin(&fixture);
    assert_eq!(
        right.send(proof(&member("owner"), "owner-2", None))["active"],
        true
    );
    // They joined with an old proof and left. Now they sign in with a new one.
    let target = member("target");
    let old = without_discord_id(proof(&target, "old", Some(0)));
    assert_eq!(left.send(old)["revision"], 1);
    let leave = json!({"op":"leave","session":hash("old")});
    assert_eq!(left.send(leave)["ok"], true);
    let (first, second, met) = while_committing(
        &admin,
        (&mut left, proof(&target, "new", None)),
        (&mut right, ban("owner-2", &target, "ban")),
    );
    assert_eq!(first["active"], false, "{first}");
    assert_eq!((second, met), (done(&target, false), true));
    let listed = right.send(bans("owner-2"));
    assert_eq!(listed["bans"][0]["discordId"], canonical(&target));
    let renamed = proof_with_discord(&member("renamed"), "renamed", Some(0), &canonical(&target));
    right.reject(renamed, "banned");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn asking_for_nothing_leaves_the_shared_counter_alone() {
    let fixture = Fixture::create();
    let mut port = start(&fixture, &["owner", "banned", "free"]);
    let db = fixture.database();
    let [banned, free] = ["banned", "free"].map(member);
    assert_eq!(port.send(ban("owner", &banned, "1")), done(&banned, false));
    let counters = || {
        let counters = db.collection::<Document>("chat_counters");
        counters.find_one(doc! {}).run().checked().unwrap()
    };
    let before = counters();
    port.reject(ban("owner", &banned, "2"), "conflict");
    port.reject(unban("owner", &free, "3"), "conflict");
    let end = json!({"op":"remove_timeout","session":hash("owner"),"target":free,
        "target_generation":1,"request_id":"4"});
    port.reject(end, "conflict");
    assert_eq!(counters(), before);
}
