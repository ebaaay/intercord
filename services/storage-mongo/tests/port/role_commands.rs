//! The scoped role commands with a real worker and replica set.
use super::{invites::during, *};
use intercord_storage::roles::{
    ADMINISTRATOR, CONNECT, KICK_MEMBERS, MANAGE_ROLES, SPEAK, VIEW_CHANNEL,
};

const UNKNOWN: u64 = 1 << 63;

#[test]
#[ignore = "requires pinned MongoDB and Phoenix dependencies"]
fn gateway_reviews_only_voice_seats_that_lost_access_after_role_changes() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    use std::process::Command;

    let fixture = Fixture::create();
    // A new community lets everybody connect and speak. Here only the roles may.
    let rows = fixture.database().collection::<Document>("role_config");
    let row = rows.find_one(doc! {}).run().checked().unwrap();
    let everyone = row.get_array("roles").unwrap()[0].as_document().unwrap();
    assert_eq!(everyone.get_str("id").unwrap(), "everyone");
    let bits: u64 = everyone.get_str("permissions").unwrap().parse().unwrap();
    let quiet = (bits & !(CONNECT | SPEAK)).to_string();
    rows.update_one(doc! {}, doc! {"$set":{"roles.0.permissions":quiet}})
        .run()
        .checked();
    let tokens = [1, 2, 3].map(|n| URL_SAFE_NO_PAD.encode([n; 32]));
    let members = [4, 5, 6].map(|n| format!("m_{}", URL_SAFE_NO_PAD.encode([n; 32])));
    let joins: Vec<_> = members
        .iter()
        .zip(&tokens)
        .map(|(id, token)| proof(id, token, Some(0)))
        .collect();
    let input = fixture.dir.join("role-gateway.json");
    fs::write(&input, json!({"tokens":tokens,"joins":joins}).to_string()).unwrap();
    let mut mix = Command::new("mix");
    fixture.configure(&mut mix);
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args([
            "run",
            "--no-start",
            concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port/role_gateway.exs"),
        ])
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(input)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn member(seed: &str) -> String {
    format!("m_{seed:_<43}")
}
fn command(seed: &str, op: &str) -> Value {
    json!({"session":hash(seed),"op":op})
}
fn create(seed: &str, bits: u64) -> Value {
    json!({"op":"role_create","session":hash(seed),"request_id":test_nonce(),"name":"New",
        "color":null,"hoist":false,"permissions":bits.to_string()})
}
fn update(seed: &str, role: &str, from: Value, to: Value) -> Value {
    json!({"op":"role_update","session":hash(seed),"request_id":test_nonce(),"role":role,
        "from":from,"to":to})
}
fn delete(seed: &str, role: &str) -> Value {
    json!({"op":"role_delete","session":hash(seed),"request_id":test_nonce(),"role":role})
}

#[track_caller]
fn ok(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request.clone());
    assert_eq!(reply["ok"], true, "{request}: {reply}");
    reply
}

fn configure(port: &mut Port, owner: &str, everyone: u64, middle: u64) {
    let old = ok(port, command(owner, "roles"));
    let role = |id: &str, position, bits: u64| {
        json!({"id":id,"position":position,"name":id,
        "hoist":false,"color":null,"permissions":bits.to_string()})
    };
    let assign = |seed, id| json!({"member":member(seed),"generation":1,"roleIds":[id]});
    ok(
        port,
        json!({"op":"replace_roles","session":hash(owner),"revision":old["revision"],
        "roles":[role("everyone",0,everyone | 66560),role("low",1,MANAGE_ROLES | UNKNOWN),
            role("middle",2,middle), role("high",3,MANAGE_ROLES),role("admin",4,ADMINISTRATOR),
            role("protected",249,KICK_MEMBERS)],
        "assignments":[assign("low","low"),assign("middle","middle"),assign("high","high"),
            assign("admin","admin"),assign("muted","middle")],
        "channels":[{"id":"general","overwrites":[{"type":"role","id":"low","allow":"2048","deny":"0"},
            {"type":"member","id":member("none"),"generation":1,"allow":"268435456","deny":"0"}]}]}),
    );
}

fn start() -> (Fixture, Port) {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for seed in ["owner", "none", "low", "middle", "high", "admin", "muted"] {
        assert_eq!(
            ok(&mut port, proof(&member(seed), seed, Some(0)))["revision"],
            1
        );
    }
    configure(&mut port, "owner", 0, MANAGE_ROLES);
    (fixture, port)
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn rank_and_permissions_are_checked_for_every_role_command() {
    let (fixture, mut port) = start();
    let audit = fixture.database().collection::<Document>("audit");
    ok(
        &mut port,
        apply_timeout("owner", &member("muted"), 1, 600, "mute"),
    );
    for (seed, top) in [
        ("owner", 250),
        ("admin", 4),
        ("high", 3),
        ("middle", 2),
        ("low", 1),
        ("none", -1),
        ("muted", -1),
        ("everyone-only", 0),
    ] {
        let seed = if top == 0 {
            configure(&mut port, "owner", MANAGE_ROLES, MANAGE_ROLES);
            "none"
        } else {
            seed
        };
        let settings = command(seed, "role_settings");
        if top >= 0 {
            let reply = ok(&mut port, settings);
            for (role, position) in reply["roles"]
                .as_array()
                .unwrap()
                .iter()
                .zip([249, 4, 3, 2, 1, 0])
            {
                assert_eq!(
                    (role["position"].as_i64(), &role["editable"]),
                    (Some(position), &json!(position < top))
                );
            }
            assert_eq!(ok(&mut port, create(seed, 0))["role"]["position"], 1);
            configure(
                &mut port,
                "owner",
                if top == 0 { MANAGE_ROLES } else { 0 },
                MANAGE_ROLES,
            );
        } else {
            port.reject(settings, "denied");
            port.reject(create(seed, 0), "denied");
        }
        for (role, position) in [
            ("everyone", 0),
            ("low", 1),
            ("middle", 2),
            ("high", 3),
            ("admin", 4),
            ("protected", 249),
        ] {
            let patch = update(seed, role, json!({"hoist":false}), json!({"hoist":true}));
            if position < top {
                assert_eq!(ok(&mut port, patch)["role"]["hoist"], true);
            } else {
                port.reject(patch, "denied");
            }
            let remove = delete(seed, role);
            if position != 0 && position < top {
                ok(&mut port, remove);
                configure(&mut port, "owner", 0, MANAGE_ROLES);
                // This matrix isolates hierarchy. The receipt test checks the burst limit.
                audit
                    .update_many(
                        doc! {"event":"role_changed"},
                        doc! {"$set":{"createdAt":DateTime::from_millis(0)}},
                    )
                    .run()
                    .checked();
            } else {
                port.reject(remove, "denied");
            }
        }
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn role_edits_keep_unknown_bits_and_bind_receipts_across_restart() {
    let (fixture, mut port) = start();
    let bits = |bits: u64| json!({"permissions":bits.to_string()});
    port.reject(create("middle", KICK_MEMBERS), "denied");
    port.reject(create("owner", UNKNOWN), "denied");
    port.reject(
        update(
            "middle",
            "low",
            bits(MANAGE_ROLES | UNKNOWN),
            bits(MANAGE_ROLES | UNKNOWN | KICK_MEMBERS),
        ),
        "denied",
    );
    ok(
        &mut port,
        update(
            "owner",
            "low",
            bits(MANAGE_ROLES | UNKNOWN),
            bits(MANAGE_ROLES | UNKNOWN | KICK_MEMBERS),
        ),
    );
    port.reject(
        update(
            "middle",
            "low",
            bits(MANAGE_ROLES | UNKNOWN | KICK_MEMBERS),
            bits(MANAGE_ROLES | UNKNOWN),
        ),
        "denied",
    );
    port.reject(
        update(
            "owner",
            "low",
            bits(MANAGE_ROLES | UNKNOWN | KICK_MEMBERS),
            bits(MANAGE_ROLES),
        ),
        "denied",
    );
    port.reject(
        update(
            "owner",
            "everyone",
            json!({"name":"everyone"}),
            json!({"name":"else"}),
        ),
        "denied",
    );
    port.reject(
        update(
            "middle",
            "low",
            json!({"name":"older"}),
            json!({"name":"newer"}),
        ),
        "conflict",
    );

    let make = create("middle", 0);
    let made = ok(&mut port, make.clone())["role"].clone();
    let rename = update(
        "middle",
        "low",
        json!({"name":"low"}),
        json!({"name":"Guide"}),
    );
    let guide = ok(&mut port, rename.clone())["role"].clone();
    assert_eq!(
        guide["permissions"],
        (MANAGE_ROLES | UNKNOWN | KICK_MEMBERS).to_string()
    );
    ok(&mut port, post("low", "before"));
    let remove = delete("middle", "low");
    ok(&mut port, remove.clone());
    port.reject(post("low", "after"), "denied");

    drop(port);
    let mut port = Port::start(&fixture);
    for seed in ["owner", "middle"] {
        ok(&mut port, proof(&member(seed), &format!("{seed}-2"), None));
    }
    for (mut request, result) in [(make, made), (rename, guide), (remove, Value::Null)] {
        request["session"] = json!(hash("middle-2"));
        let reply = ok(&mut port, request.clone());
        assert_eq!(
            [&reply["changed"], &reply["retry"], &reply["role"]],
            [&json!(false), &json!(true), &result]
        );
        let mut different = delete("middle-2", "high");
        different["request_id"] = request["request_id"].clone();
        port.reject(different, "conflict");
    }
    let stored = ok(&mut port, command("owner-2", "roles"));
    assert!(stored["roles"]
        .as_array()
        .unwrap()
        .iter()
        .all(|role| role["id"] != "low"));
    assert!(stored["assignments"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["member"] != member("low")));
    assert_eq!(
        stored["channels"][0]["overwrites"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let hoist = json!({"hoist":false});
    let same = update("middle-2", "everyone", hoist.clone(), hoist);
    assert_eq!(ok(&mut port, same.clone())["changed"], false);
    assert_eq!(ok(&mut port, same)["retry"], true);
    for _ in 0..6 {
        ok(&mut port, create("middle-2", 0));
    }
    port.reject(create("middle-2", 0), "rate_limited");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn demotion_during_a_role_edit_prevents_it_from_committing() {
    let (fixture, mut owner) = start();
    let mut editor = Port::start(&fixture);
    ok(&mut editor, proof(&member("middle"), "m2", None));
    let edit = update("m2", "low", json!({"name":"low"}), json!({"name":"late"}));
    let reply = during(&fixture, "find", "audit", &mut editor, edit, || {
        configure(&mut owner, "owner", 0, 0);
    });
    assert_eq!(reply, json!({"ok":false,"error":"denied"}));
    let stored = ok(&mut owner, command("owner", "roles"));
    assert_eq!(stored["revision"], 2);
    assert_eq!(stored["roles"][1]["name"], "low");

    // A timeout writes the fence but does not replace role_config.
    configure(&mut owner, "owner", 0, MANAGE_ROLES);
    let edit = update("m2", "low", json!({"name":"low"}), json!({"name":"late"}));
    let reply = during(&fixture, "find", "audit", &mut editor, edit, || {
        ok(
            &mut owner,
            apply_timeout("owner", &member("middle"), 1, 600, "while-editing"),
        );
    });
    assert_eq!(reply, json!({"ok":false,"error":"denied"}));
    assert_eq!(ok(&mut owner, command("owner", "roles"))["revision"], 3);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn role_moves_preserve_protected_positions_and_reject_stale_orders() {
    let (_fixture, mut port) = start();
    let from = ["protected", "admin", "high", "middle", "low"];
    let move_to = |to: &[&str]| {
        json!({"op":"role_move","session":hash("admin"),
        "request_id":test_nonce(),"from":from,"to":to})
    };
    for to in [
        ["protected", "high", "admin", "low", "middle"],
        ["admin", "protected", "high", "low", "middle"],
        ["protected", "admin", "everyone", "low", "middle"],
    ] {
        port.reject(move_to(&to), "denied");
    }
    port.reject(
        move_to(&["protected", "admin", "high", "low", "low"]),
        "invalid",
    );
    let order = ["protected", "admin", "high", "low", "middle"];
    let update = move_to(&order);
    let reply = ok(&mut port, update.clone());
    assert_eq!(
        reply,
        json!({"ok":true,"retry":false,"changed":true,"voice":[]})
    );
    assert_eq!(ok(&mut port, update)["retry"], true);
    port.reject(move_to(&order), "conflict");
    let listed = ok(&mut port, command("admin", "role_settings"));
    for (role, (id, position)) in listed["roles"]
        .as_array()
        .unwrap()
        .iter()
        .zip(order.into_iter().zip([249, 4, 3, 2, 1]))
    {
        assert_eq!(
            (&role["id"], &role["position"]),
            (&json!(id), &json!(position))
        );
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn role_deltas_bind_the_target_generation_and_take_effect_on_the_next_request() {
    let (fixture, mut port) = start();
    let bits = |bits: u64| json!({"permissions":bits.to_string()});
    ok(
        &mut port,
        update(
            "owner",
            "low",
            bits(MANAGE_ROLES | UNKNOWN),
            bits(MANAGE_ROLES | UNKNOWN | KICK_MEMBERS | CONNECT),
        ),
    );
    ok(
        &mut port,
        replace_channels(
            "owner",
            2,
            json!([
                {"id":"general","name":"general","type":"text","position":0},
                {"id":"talk","name":"Talk","type":"voice","position":1}
            ]),
        ),
    );
    assert_eq!(
        ok(&mut port, command("middle", "directory"))["head"]["can"]["kick"],
        false
    );
    let mut second = Port::start(&fixture);
    ok(&mut second, proof(&member("high"), "h2", None));
    for _ in 0..10 {
        ok(&mut port, create("middle", 0));
    }
    port.reject(create("middle", 0), "rate_limited");
    let assign = |role: &str, generation: i64, give: bool| {
        json!({"op":"member_role","session":hash("middle"),"request_id":test_nonce(),
            "member":member("high"),"generation":generation,"role":role,"give":give})
    };
    for role in ["everyone", "middle", "high"] {
        port.reject(assign(role, 1, true), "denied");
    }
    let grant = assign("low", 1, true);
    let given = ok(&mut port, grant.clone());
    assert_eq!(given["changed"], true);
    assert_eq!(given["voice"], json!(["talk"]));
    assert_eq!(ok(&mut port, grant.clone())["retry"], true);
    assert_eq!(ok(&mut port, assign("low", 1, true))["changed"], false);
    assert_eq!(
        ok(&mut second, command("h2", "directory"))["head"]["can"]["kick"],
        true
    );
    ok(&mut second, post("h2", "before"));
    let taken = ok(&mut port, assign("low", 1, false));
    assert_eq!(taken["changed"], true);
    assert_eq!(taken["voice"], json!(["talk"]));
    let mut post_again = post("h2", "after");
    post_again["nonce"] = json!(test_nonce());
    second.reject(post_again, "denied");
    let stale = assign("low", 1, true);
    ok(&mut second, command("h2", "leave"));
    port.reject(stale.clone(), "conflict");
    assert_eq!(
        ok(&mut second, proof(&member("high"), "h3", Some(2)))["revision"],
        3
    );
    port.reject(stale, "conflict");
    port.reject(grant, "conflict");
    let mut back = post("h3", "back");
    back["nonce"] = json!(test_nonce());
    second.reject(back.clone(), "denied");
    assert_eq!(ok(&mut port, assign("low", 3, true))["changed"], true);
    ok(&mut second, back);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_role_name_cannot_fill_the_directory_with_spaces() {
    let (_fixture, mut port) = start();
    let padded = format!("New{}", " ".repeat(1 << 20));
    let mut role = create("middle", 0);
    role["name"] = json!(padded);
    port.reject(role, "invalid");
    let from = json!({"name":"low"});
    let rename = update("middle", "low", from, json!({"name":padded}));
    port.reject(rename, "invalid");
    ok(&mut port, command("none", "directory"));
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_role_change_names_the_calls_to_end_and_opens_no_private_channel() {
    let (_fixture, mut port) = start();
    let revision = ok(&mut port, command("owner", "roles"))["revision"].clone();
    let rule = |id: &str, allow: u64, deny: u64| json!({"type":"role","id":id,"allow":allow.to_string(),"deny":deny.to_string()});
    let private = json!([
        rule("everyone", 0, VIEW_CHANNEL),
        rule("low", VIEW_CHANNEL, 0)
    ]);
    ok(
        &mut port,
        json!({"op":"replace_channels","session":hash("owner"),"revision":revision,"channels":[
            {"id":"general","name":"general","type":"text","position":0},
            {"id":"staff","name":"Staff","type":"category","position":1,"overwrites":private},
            {"id":"synced","name":"synced","type":"text","position":2,"parentId":"staff",
                "permissionsMode":"category"},
            {"id":"own","name":"own","type":"text","position":3,"overwrites":private},
            {"id":"call","name":"Call","type":"voice","position":4,"parentId":"staff",
                "permissionsMode":"category"}]}),
    );
    let sees = |port: &mut Port, seed| {
        let list = ok(port, command(seed, "directory"))["head"].clone();
        let channels = list["channels"].as_array().unwrap();
        channels
            .iter()
            .map(|channel| channel["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let every = ["general", "staff", "synced", "own", "call"];
    assert_eq!(sees(&mut port, "low"), every);
    assert_eq!(sees(&mut port, "none"), ["general"]);

    // Only a change of rights can end a call.
    assert_eq!(ok(&mut port, create("owner", 0))["voice"], json!([]));
    let rename = update(
        "owner",
        "low",
        json!({"name":"low"}),
        json!({"name":"Guide"}),
    );
    assert_eq!(ok(&mut port, rename)["voice"], json!([]));
    let bits = |bits: u64| json!({"permissions":bits.to_string()});
    let (old, new) = (bits(MANAGE_ROLES | UNKNOWN), bits(UNKNOWN));
    let demote = update("owner", "low", old, new);
    assert_eq!(ok(&mut port, demote)["voice"], json!(["call"]));

    // Another member cannot use the receipt, not even for the same content.
    let remove = delete("middle", "low");
    assert_eq!(ok(&mut port, remove.clone())["voice"], json!(["call"]));
    let mut other = remove;
    other["session"] = json!(hash("admin"));
    port.reject(other, "conflict");
    for seed in ["low", "none", "middle"] {
        assert_eq!(sees(&mut port, seed), ["general"], "{seed}");
    }
}
