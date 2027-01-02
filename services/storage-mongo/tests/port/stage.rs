//! Stage channels: their seats, every way to lose one, and the upgrade step.
use super::*;

const VIEW: u64 = 1 << 10;
const CONNECT: u64 = 1 << 20;
const SPEAK: u64 = 1 << 21;
const MUTE: u64 = 1 << 22;
const ASK: u64 = 1 << 32;
const SEATS: [&str; 7] = [
    "listen", "ask", "speak", "moderate", "publish", "send", "watch",
];

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn ok(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request.clone());
    assert_eq!(reply["ok"], true, "{request}: {reply}");
    reply
}

fn create(name: &str, kind: &str, parent: Option<&str>) -> Value {
    json!({"op":"create_channel","session":hash("owner"),"name":name,"type":kind,"parent":parent,
        "request_id":test_nonce()})
}

fn made(port: &mut Port, request: Value) -> String {
    ok(port, request)["channel"].as_str().unwrap().to_owned()
}

/// What everybody may do, and what the role `crew` adds for Mia.
fn rights(port: &mut Port, everyone: u64, crew: u64) -> Value {
    let now = port.send(json!({"op":"roles","session":hash("owner")}));
    let role = |id: &str, position: u8, bits: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":bits.to_string()})
    };
    ok(
        port,
        json!({"op":"replace_roles","session":hash("owner"),"revision":now["revision"],
            "roles":[role("everyone", 0, everyone), role("crew", 1, crew)],
            "assignments":[{"member":member("mia"),"generation":1,"roleIds":["crew"]}],
            "channels":[{"id":"general","overwrites":[]}]}),
    )
}

fn forbid(channel: &str, from: u64, to: u64) -> Value {
    json!({"op":"update_channel_permissions","session":hash("owner"),"channel":channel,
        "request_id":test_nonce(),"changes":[{"type":"role","id":"everyone",
        "from":{"allow":"0","deny":from.to_string()},"to":{"allow":"0","deny":to.to_string()}}]})
}

fn setup(fixture: &Fixture) -> (Port, String) {
    let mut port = Port::start(fixture);
    for name in ["owner", "mia", "sam"] {
        assert_eq!(port.send(proof(&member(name), name, Some(0)))["ok"], true);
    }
    rights(&mut port, VIEW | 1 << 16 | CONNECT | SPEAK | ASK, MUTE);
    let stage = made(&mut port, create("Town hall", "stage", None));
    (port, stage)
}

/// Which seats a member gets now. A review of the same seats must agree.
#[track_caller]
fn seats(port: &mut Port, name: &str, channel: &str) -> Vec<&'static str> {
    let admitted = SEATS.map(|seat| {
        let reply = port
            .send(json!({"op":"voice_admit","session":hash(name),"channel":channel,"seat":seat}));
        assert!(reply["ok"] == false || reply["seat"] == *seat, "{reply}");
        (seat, reply)
    });
    let given = admitted.iter().filter(|(_, reply)| reply["ok"] == true);
    // Every answer about a stage says so, and one about a voice channel is as it always was.
    let stage = admitted[2].1["ok"] == true;
    for (_, reply) in given.clone() {
        assert_eq!(reply.get("stage"), stage.then_some(&json!(true)), "{reply}");
    }
    let given: Vec<_> = given.map(|(seat, _)| *seat).collect();
    assert_eq!(reviewed(port, name, channel), given, "{name}");
    given
}

fn reviewed(port: &mut Port, name: &str, channel: &str) -> Vec<&'static str> {
    let live = SEATS
        .map(|seat| json!({"member":member(name),"generation":1,"channel":channel,"seat":seat}));
    let reply = ok(port, json!({"op":"voice_review","seats":live}));
    let allowed = reply["allowed"].as_array().unwrap();
    let kept = SEATS.into_iter().zip(allowed);
    kept.filter(|(_, allowed)| **allowed == true)
        .map(|(seat, _)| seat)
        .collect()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_stage_has_its_own_seats_and_each_needs_its_right() {
    let fixture = Fixture::create();
    let (mut port, stage) = setup(&fixture);
    let all = ["listen", "ask", "speak", "moderate"];
    assert_eq!(seats(&mut port, "mia", &stage), all);
    // `SPEAK` opens nothing in a stage, and not even the owner publishes there.
    assert_eq!(seats(&mut port, "sam", &stage), ["listen", "ask", "speak"]);
    assert_eq!(seats(&mut port, "owner", &stage), all);
    let talk = made(&mut port, create("Talk", "voice", None));
    let in_voice = ["listen", "publish", "watch"];
    assert_eq!(seats(&mut port, "mia", &talk), in_voice);
    assert_eq!(seats(&mut port, "owner", "general"), [""; 0]);

    // The directory says the same, and the old list leaves stages out.
    let row = |port: &mut Port, name: &str| {
        let reply = ok(port, json!({"op":"directory","session":hash(name)}));
        let channels = reply["head"]["channels"].as_array().unwrap().clone();
        channels.into_iter().find(|channel| channel["id"] == *stage)
    };
    let expected = |moderates: bool| {
        json!({"id":stage,"name":"Town hall","type":"stage","categoryId":null,"topic":null,"slowmode":0,
            "canConnect":true,"canRequestToSpeak":true,"canModerateStage":moderates})
    };
    assert_eq!(row(&mut port, "mia"), Some(expected(true)));
    assert_eq!(row(&mut port, "sam"), Some(expected(false)));
    let listed = ok(&mut port, json!({"op":"channels","session":hash("mia")}));
    let listed = listed["channels"].as_array().unwrap();
    assert_eq!(listed.iter().filter(|one| one["id"] == *stage).count(), 0);
    assert_eq!(listed.iter().filter(|one| one["id"] == *talk).count(), 1);

    // Each right taken away alone. Nobody needs `SPEAK`.
    let mut before = 0;
    for (denied, left) in [
        (SPEAK, all.to_vec()),
        (ASK, vec!["listen", "speak", "moderate"]),
        (CONNECT, vec![]),
        (VIEW, vec![]),
    ] {
        let reply = ok(&mut port, forbid(&stage, before, denied));
        assert_eq!(reply["voice"], json!([stage]), "a live seat is asked about");
        assert_eq!(seats(&mut port, "mia", &stage), left);
        before = denied;
    }
    assert_eq!(row(&mut port, "sam"), None);

    // It is no text channel, for reading or for Discord's numbers.
    let read = ok(
        &mut port,
        json!({"op":"read_state","session":hash("owner")}),
    );
    assert!(!read.to_string().contains(&stage));
    port.reject(
        json!({"op":"post","session":hash("owner"),"channel":stage,"nonce":test_nonce(),"content":"Hi"}),
        "denied",
    );
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn every_lost_right_ends_a_stage_seat_as_a_voice_seat() {
    let fixture = Fixture::create();
    let (mut port, stage) = setup(&fixture);
    let talk = made(&mut port, create("Talk", "voice", None));
    let both = |port: &mut Port, name: &str| {
        let seats = [&stage, &talk]
            .map(|channel| json!({"member":member(name),"generation":1,"channel":channel,"seat":"listen"}));
        ok(port, json!({"op":"voice_review","seats":seats}))["allowed"].clone()
    };
    let live = |reply: &Value| {
        let mut ended: Vec<_> = reply["voice"].as_array().unwrap().iter().collect();
        ended.sort_by_key(|id| id.as_str());
        let mut all = [json!(stage), json!(talk)];
        all.sort_by_key(|id| id.as_str().unwrap().to_owned());
        assert_eq!(ended, all.iter().collect::<Vec<_>>());
    };

    // The moderator's right goes with the role. What she has besides it stays.
    let role = json!({"op":"member_role","session":hash("owner"),"request_id":test_nonce(),
        "member":member("mia"),"generation":1,"role":"crew","give":false});
    live(&ok(&mut port, role));
    assert_eq!(
        reviewed(&mut port, "mia", &stage),
        ["listen", "ask", "speak"]
    );
    // So does a change of what the role allows.
    let bits = |bits: u64| json!({"permissions":bits.to_string()});
    let edit = json!({"op":"role_update","session":hash("owner"),"request_id":test_nonce(),
        "role":"crew","from":bits(MUTE),"to":bits(0)});
    live(&ok(&mut port, edit));

    assert_eq!(both(&mut port, "sam"), json!([true, true]));
    ok(
        &mut port,
        apply_timeout("owner", &member("sam"), 1, 600, &test_nonce()),
    );
    assert_eq!(both(&mut port, "sam"), json!([false, false]));
    assert_eq!(seats(&mut port, "sam", &stage), [""; 0]);
    assert_eq!(both(&mut port, "mia"), json!([true, true]));
    ok(&mut port, kick("owner", &member("mia"), 1, &test_nonce()));
    assert_eq!(both(&mut port, "mia"), json!([false, false]));

    let gone = json!({"op":"delete_channel","session":hash("owner"),"channel":stage,
        "name":"Town hall","request_id":test_nonce()});
    assert_eq!(ok(&mut port, gone)["voice"], json!([stage]));
    assert_eq!(both(&mut port, "owner"), json!([false, true]));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn no_list_of_channels_adds_removes_or_retypes_a_stage() {
    let fixture = Fixture::create();
    let (mut port, stage) = setup(&fixture);
    let now = port.send(json!({"op":"roles","session":hash("owner")}));
    let revision = now["revision"].as_i64().unwrap();
    let row = |id: &str, kind: &str, position: u8| json!({"id":id,"name":id,"type":kind,"position":position});
    let general = row("general", "text", 0);
    for list in [
        // As an app sends it that has never heard of stages.
        json!([general]),
        json!([general, row(&stage, "voice", 1)]),
        json!([general, row(&stage, "stage", 1), row("other", "stage", 2)]),
    ] {
        port.reject(replace_channels("owner", revision, list), "invalid");
    }
    let same = json!([general, row(&stage, "stage", 1), row("talk", "voice", 2)]);
    ok(&mut port, replace_channels("owner", revision, same));
    for (channel, from, to) in [
        (stage.as_str(), "stage", "voice"),
        ("talk", "voice", "stage"),
    ] {
        let change = json!({"op":"update_channel","session":hash("owner"),"channel":channel,
            "changes":{"type":{"from":from,"to":to}},"request_id":test_nonce()});
        port.reject(change, "invalid");
    }
}

/// With `INTERCORD_TEST_WORKER_BEFORE_STAGES` also an older worker tries to run.
#[test]
#[ignore = "requires pinned MongoDB"]
fn stages_begin_with_the_upgrade_and_no_older_worker_runs_after_it() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let steps = db.collection::<Document>("upgrades");
    let step = doc! {"_id.upgrade":"stages"};
    let done = steps.find_one_and_delete(step.clone()).run().checked();
    assert_eq!(done.unwrap().get_i32("oldestWorker"), Ok(2));

    let mut port = Port::start(&fixture);
    for name in ["owner", "mia"] {
        assert_eq!(port.send(proof(&member(name), name, Some(0)))["ok"], true);
    }
    rights(&mut port, VIEW | CONNECT, MUTE);
    let offered = |port: &mut Port| ok(port, json!({"op":"ping"})).get("stageChannels").cloned();
    assert_eq!(offered(&mut port), None);
    port.reject(create("Too early", "stage", None), "invalid");
    let talk = made(&mut port, create("Talk", "voice", None));
    ok(&mut port, forbid(&talk, 0, ASK));

    let old = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_STAGES");
    println!("older worker: {}", old.is_some());
    let try_old = |expected: Option<i32>| {
        let Some(binary) = &old else { return };
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let output = cmd.arg("--check").output().unwrap();
        let said = String::from_utf8(output.stderr).unwrap();
        assert_eq!(output.status.code(), expected, "{said}");
        assert_eq!(
            said.contains("A newer version has upgraded"),
            expected == Some(4)
        );
    };
    // The step is optional, so an older worker and a new one agree until then.
    try_old(Some(0));
    super::upgrade::upgrade(&fixture);
    let (everyone, denied) = raised(&db);
    assert_eq!(everyone, [VIEW | CONNECT | ASK, MUTE]);
    assert_eq!(denied, [ASK], "a denied right stays denied");
    assert_eq!(offered(&mut port), Some(json!(1)));
    try_old(Some(4));
    made(&mut port, create("Town hall", "stage", None));
    check(&fixture, true);

    // Somebody takes the right away. Another run does not bring it back.
    rights(&mut port, VIEW | CONNECT, MUTE);
    super::upgrade::upgrade(&fixture);
    assert_eq!(raised(&db).0, [VIEW | CONNECT, MUTE]);
}

/// The permissions of each role, and what the overwrites deny.
fn raised(db: &Database) -> (Vec<u64>, Vec<u64>) {
    let config = db.collection::<Document>("role_config");
    let config = config.find_one(doc! {}).run().checked().unwrap();
    let numbers = |rows: &[mongodb::bson::Bson], field: &str| -> Vec<u64> {
        let read = |row: &mongodb::bson::Bson| {
            let row = row.as_document().unwrap();
            row.get_str(field).unwrap().parse().unwrap()
        };
        rows.iter().map(read).collect()
    };
    let roles = numbers(config.get_array("roles").unwrap(), "permissions");
    let channels = config.get_array("channels").unwrap().iter();
    let denied = channels
        .flat_map(|channel| {
            let rules = channel.as_document().unwrap().get_array("overwrites");
            numbers(rules.unwrap(), "deny")
        })
        .collect();
    (roles, denied)
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_request_with_discords_numbers_gets_the_hosts_own_ids() {
    let fixture = Fixture::create();
    let (mut port, stage) = setup(&fixture);
    let talk = made(&mut port, create("Talk", "voice", None));
    let number = |kind, id| super::discord_history::scoped_id(COMMUNITY, kind, id);
    let (guild, channel) = (number("community", COMMUNITY), number("channel", &stage));
    let sam = canonical(&member("sam"));
    let ask = |name: &str, seat: &str, user: Option<&str>| {
        json!({"op":"stage_state","session":hash(name),"guild":guild,"channel":channel,
            "user":user,"seat":seat})
    };
    let of = |name: &str, target: Value| json!({"ok":true,"member":member(name),"generation":1,"channel":stage,"target":target});
    let target = json!({"member":member("sam"),"generation":1});
    assert_eq!(
        port.send(ask("mia", "moderate", Some(&sam))),
        of("mia", target)
    );
    assert_eq!(port.send(ask("sam", "ask", None)), of("sam", Value::Null));
    // Without the right nobody learns whether that person is a member.
    for user in [canonical(&member("mia")), "123".into()] {
        port.reject(ask("sam", "moderate", Some(&user)), "denied");
    }
    port.reject(ask("mia", "moderate", Some("123")), "not_found");
    port.reject(ask("sam", "publish", None), "denied");
    for (field, value, error) in [
        ("guild", json!("1"), "not_found"),
        ("channel", json!("1"), "denied"),
        ("channel", json!(number("channel", &talk)), "denied"),
        ("channel", json!(stage), "invalid"),
        ("user", json!("m_x"), "invalid"),
    ] {
        let mut wrong = ask("owner", "listen", None);
        wrong[field] = value;
        port.reject(wrong, error);
    }

    ok(
        &mut port,
        apply_timeout("owner", &member("sam"), 1, 600, &test_nonce()),
    );
    port.reject(ask("sam", "listen", None), "denied");
    ok(&mut port, kick("owner", &member("mia"), 1, &test_nonce()));
    assert_eq!(
        port.send(ask("mia", "listen", None))["error"],
        "unauthorized"
    );
    let mia = canonical(&member("mia"));
    port.reject(ask("owner", "moderate", Some(&mia)), "not_found");
}
