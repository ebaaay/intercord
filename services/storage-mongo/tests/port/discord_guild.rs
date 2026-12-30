use super::{
    directory::{channel, everyone, fill, role, set_roles},
    discord_history::scoped_id,
    message_actions as chat, two_communities, *,
};

pub(super) fn id(community: &str) -> String {
    scoped_id(community, "community", community)
}

pub(super) fn request(seed: &str, community: &str) -> Value {
    json!({"op":"discord_guild","session":hash(seed),"guild":id(community)})
}

fn snapshot(port: &mut Port, seed: &str, community: &str) -> Value {
    let answer = port.send(request(seed, community));
    assert_eq!(answer["ok"], true, "{answer}");
    answer["guild"].clone()
}

fn by_local<'a>(guild: &'a Value, list: &str, id: &str) -> &'a Value {
    guild[list]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["intercord_id"] == id)
        .unwrap()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn snapshot_projects_only_the_viewers_channels() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (member, seed) in [(chat::OWNER, "dir-owner"), (chat::BOB, "bob")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let roles = json!([
        everyone(),
        role("helper", 1, json!("#123456"), true, "2048"),
        role("top", 2, Value::Null, false, "0")
    ]);
    set_roles(
        &mut port,
        0,
        roles.clone(),
        &[(chat::BOB, &["helper"])],
        json!([{"id":"general"}]),
    );
    let mut channels = [
        channel("hidden-group", "category", None, 0),
        channel("secret", "text", Some("hidden-group"), 1),
        channel("general", "text", None, 2),
        channel("public-group", "category", None, 3),
        channel("news", "announcement", Some("public-group"), 4),
    ];
    let deny = |id: &str, bits: &str| json!({"type":"role","id":id,"allow":"0","deny":bits});
    channels[0]["overwrites"] = json!([deny("everyone", "1024")]);
    channels[1]["permissionsMode"] = json!("category");
    channels[3]["overwrites"] = json!([deny("helper", "2048"), {"type":"member","id":chat::BOB,"generation":1,"allow":"2048","deny":"0"}]);
    channels[4]["permissionsMode"] = json!("category");
    let put = |port: &mut Port, revision, rows: &[Value]| {
        let reply = port.send(replace_channels("dir-owner", revision, json!(rows)));
        assert_eq!(reply["ok"], true, "{reply}");
    };
    put(&mut port, 1, &channels);
    let owner = snapshot(&mut port, "dir-owner", COMMUNITY);
    let visible = snapshot(&mut port, "bob", COMMUNITY);
    assert_eq!(visible["owner_id"], canonical(chat::OWNER));
    assert_eq!(visible["intercord_version"], 1);
    assert_eq!(
        visible["channels"].as_array().unwrap().len(),
        3,
        "visible count"
    );
    let body = visible.to_string();
    for hidden in ["hidden-group", "secret"] {
        assert!(
            !body.contains(hidden)
                && !body.contains(by_local(&owner, "channels", hidden)["id"].as_str().unwrap())
        );
    }
    assert_eq!(visible["channels"][0]["position"], 0);
    assert_eq!(
        visible["channels"][2]["parent_id"],
        visible["channels"][1]["id"]
    );
    assert_eq!(visible["roles"][0]["intercord_id"], "top");
    let helper = &visible["roles"][1];
    assert_eq!(
        (
            helper["color"].as_u64(),
            helper["hoist"].as_bool(),
            helper["permissions"].as_str()
        ),
        (Some(0x123456), Some(true), Some("2048"))
    );
    assert_eq!(helper["intercord_color"], "#123456");
    let overrides = &visible["channels"][2]["permission_overwrites"];
    assert_eq!(
        overrides, &visible["channels"][1]["permission_overwrites"],
        "synced overwrites"
    );
    assert_eq!(
        overrides,
        &json!([{"id":helper["id"],"type":0,"allow":"0","deny":"2048"},
        {"id":canonical(chat::BOB),"type":1,"allow":"2048","deny":"0"}])
    );
    chat::sent(
        &mut port,
        chat::say("dir-owner", "secret", "hidden-post", "not shared"),
    );
    assert_eq!(
        snapshot(&mut port, "bob", COMMUNITY),
        visible,
        "hidden post"
    );
    channels[1]["name"] = json!("renamed-private");
    put(&mut port, 2, &channels);
    assert_eq!(
        snapshot(&mut port, "bob", COMMUNITY),
        visible,
        "hidden rename"
    );
    channels[0]["overwrites"] = json!([deny("everyone", "3072")]);
    put(&mut port, 3, &channels);
    assert_eq!(
        snapshot(&mut port, "bob", COMMUNITY),
        visible,
        "hidden overwrite"
    );
    chat::sent(
        &mut port,
        chat::say("dir-owner", "general", "visible-post", "shared"),
    );
    let posted = snapshot(&mut port, "bob", COMMUNITY);
    let history = port.send(discord_history::page("bob", COMMUNITY, "general", 1));
    assert_eq!(
        posted["channels"][0]["last_message_id"],
        history["messages"][0]["id"]
    );
    assert_ne!(
        posted["intercord_snapshot"], visible["intercord_snapshot"],
        "visible post"
    );
    assert_eq!(
        port.send(chat::delete("dir-owner", "general", "msg-1", "gone"))["ok"],
        true
    );
    assert!(snapshot(&mut port, "bob", COMMUNITY)["channels"][0]["last_message_id"].is_null());
    channels[2]["parentId"] = json!("public-group");
    put(&mut port, 4, &channels);
    let moved = snapshot(&mut port, "bob", COMMUNITY);
    assert_eq!(
        moved["channels"][0]["parent_id"],
        moved["channels"][1]["id"]
    );
    set_roles(&mut port, 5, roles, &[], json!([{"id":"general"}]));
    let changed = snapshot(&mut port, "bob", COMMUNITY);
    assert_ne!(changed["intercord_snapshot"], moved["intercord_snapshot"]);
    assert!(changed["members"]
        .as_array()
        .unwrap()
        .iter()
        .all(|member| member["roles"] == json!([])));
    assert_eq!(
        port.send(kick("dir-owner", chat::BOB, 1, "end"))["ok"],
        true
    );
    port.reject(request("bob", COMMUNITY), "unauthorized: kicked");
    assert_eq!(
        snapshot(&mut port, "dir-owner", COMMUNITY)["members"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    assert!(fixture.open(two_communities::SECOND, "Second"));
    let mut other = two_communities::start_second(&fixture);
    let mut named = proof(chat::OWNER, "second", Some(0));
    named["profile"] = json!({"global_name":"Ann"});
    assert_eq!(other.send(named)["active"], true);
    other.reject(request("second", COMMUNITY), "not_found");
    let second = snapshot(&mut other, "second", two_communities::SECOND);
    assert_eq!(second["owner_id"], visible["owner_id"]);
    assert_eq!(second["roles"][0]["id"], second["id"]);
    assert_ne!(second["id"], visible["id"]);
    assert_ne!(second["channels"][0]["id"], visible["channels"][0]["id"]);
    // The name is of this membership only.
    assert_eq!(second["members"][0]["user"]["global_name"], "Ann");
    fixture
        .database()
        .collection::<Document>("member_profiles")
        .update_one(
            doc! {"_id.community": two_communities::SECOND},
            doc! {"$set": {"generation": 2_i64}},
        )
        .run()
        .checked();
    let earlier = snapshot(&mut other, "second", two_communities::SECOND);
    assert!(earlier["members"][0]["user"]["global_name"].is_null());
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_timeout_takes_what_only_a_channel_manager_sees() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (member, seed) in [(chat::OWNER, "dir-owner"), (chat::BOB, "bob")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    set_roles(
        &mut port,
        0,
        json!([everyone(), role("mod", 1, Value::Null, false, "16")]),
        &[(chat::BOB, &["mod"])],
        json!([{"id":"general"}]),
    );
    let channels = json!([
        channel("empty", "category", None, 0),
        channel("general", "text", None, 1)
    ]);
    let reply = port.send(replace_channels("dir-owner", 1, channels));
    assert_eq!(reply["ok"], true, "{reply}");
    let seen = |port: &mut Port| {
        let guild = snapshot(port, "bob", COMMUNITY);
        let rows = guild["channels"].as_array().unwrap().iter();
        rows.map(|row| row["intercord_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(seen(&mut port), ["empty", "general"]);
    let timeout = port.send(apply_timeout("dir-owner", chat::BOB, 1, 600, "timeout-1"));
    assert_eq!(timeout["ok"], true, "{timeout}");
    assert_eq!(seen(&mut port), ["general"]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn wide_snapshot_preserves_the_callers_permissions() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds members by hand");
    let mut port = Port::start(&fixture);
    for (member, seed) in [(chat::OWNER, "dir-owner"), (chat::BOB, "bob")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    fill(&fixture.database(), 254);
    let mut roles = vec![everyone()];
    roles.extend((1..250).map(|n| role(&format!("r{n}"), n, Value::Null, false, "0")));
    set_roles(
        &mut port,
        0,
        json!(roles),
        &[(chat::BOB, &["r1"])],
        json!([{"id":"general"}]),
    );
    let mut channels = vec![channel("group", "category", None, 0)];
    for n in 1..200 {
        let mut row = channel(
            &if n == 1 {
                "general".into()
            } else {
                format!("c{n}")
            },
            "text",
            Some("group"),
            n,
        );
        row["permissionsMode"] = json!("category");
        channels.push(row);
    }
    let overwrite = |kind: &str, id: &Value, allow: &str, deny: &str| {
        let generation = (kind == "member").then_some(1);
        json!({"type":kind,"id":id,"generation":generation,"allow":allow,"deny":deny})
    };
    let own = [
        overwrite("role", &json!("everyone"), "0", "2048"),
        overwrite("role", &json!("r1"), "2048", "0"),
        overwrite("member", &json!(chat::BOB), "32768", "0"),
    ];
    let unrelated = overwrite("role", &json!("r2"), "2048", "0");
    let mut all = [own.as_slice(), &[unrelated]].concat();
    channels[0]["overwrites"] = json!(all);
    channels[199]["overwrites"] = json!(all);
    channels[199]["parentId"] = Value::Null;
    channels[199]["permissionsMode"] = json!("custom");
    assert_eq!(
        port.send(replace_channels("dir-owner", 1, json!(channels)))["ok"],
        true
    );
    let full = snapshot(&mut port, "bob", COMMUNITY);
    assert_eq!(full["intercord_overwrites"], "all");
    for (field, count) in [("members", 256), ("roles", 250), ("channels", 200)] {
        assert_eq!(full[field].as_array().unwrap().len(), count);
    }
    assert_eq!(
        full["channels"][199]["permission_overwrites"]
            .as_array()
            .unwrap()
            .len(),
        4,
        "ordinary snapshot keeps other roles"
    );
    all.extend(
        roles[3..]
            .iter()
            .map(|role| overwrite("role", &role["id"], "2048", "0")),
    );
    all.extend(
        full["members"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| &row["user"]["intercord_id"])
            .filter(|id| **id != chat::BOB)
            .map(|id| overwrite("member", id, "2048", "0")),
    );
    channels[0]["overwrites"] = json!(all);
    assert_eq!(
        port.send(replace_channels("dir-owner", 2, json!(channels)))["ok"],
        true
    );
    let reduced = snapshot(&mut port, "bob", COMMUNITY);
    assert!(reduced.to_string().len() < 5 * 1024 * 1024);
    assert_eq!(reduced["intercord_overwrites"], "own");
    assert_eq!(reduced["members"], full["members"]);
    assert_eq!(reduced["roles"], full["roles"]);
    let v1 = port.send(json!({"op":"directory","session":hash("bob")}));
    let actual = v1["head"]["channels"].as_array().unwrap();
    let reduced = reduced["channels"].as_array().unwrap();
    assert_eq!(reduced.len(), actual.len());
    for (channel, actual) in reduced.iter().zip(actual) {
        let overwrites = channel["permission_overwrites"].as_array().unwrap();
        assert_eq!(overwrites.len(), 3, "reduced overwrite count");
        let bits = |row: &Value, field: &str| row[field].as_str().unwrap().parse::<u64>().unwrap();
        let effective = overwrites.iter().fold(68_608, |bits_now, row| {
            (bits_now & !bits(row, "deny")) | bits(row, "allow")
        });
        if channel["type"] == 0 {
            let name = actual["id"].as_str().unwrap();
            let read = port.send(json!({"op":"channel_read","session":hash("bob"),"channel":name}));
            assert_eq!(read["ok"], effective & 66_560 == 66_560);
            assert_eq!(actual["canSend"], effective & 68_608 == 68_608);
            assert_eq!(actual["canAttach"], effective & 101_376 == 101_376);
        }
    }
    assert_eq!(
        port.send(json!({"op":"ping"}))["discordApi"]["guildId"],
        id(COMMUNITY)
    );
}
