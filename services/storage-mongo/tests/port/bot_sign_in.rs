//! What a bot's token opens, what it never opens, and when it ends.
use super::{
    bots::{create, done, made, on, wire_id},
    discord_history::{page, scoped_id},
    message_actions::{community, moderators, say, sent, sign_in, ANN, BOB, OWNER},
    *,
};
use intercord_storage_mongo::{commands, Access};

const EVERYTHING: u64 = (1 << 53) - 1;

fn auth(token: &str) -> Value {
    json!({"op":"auth","session":hash(token)})
}

fn guild(seed: &str) -> Value {
    let mut request = discord_guild::request(seed, COMMUNITY);
    request["bots"] = json!(true);
    request
}

/// The token works on none of these workers, for anything.
#[track_caller]
fn over(workers: &mut [&mut Port], token: &str) {
    for worker in workers {
        for request in [
            auth(token),
            guild(token),
            page(token, COMMUNITY, "general", 4),
        ] {
            worker.reject(request, "unauthorized");
        }
    }
}

fn two_workers(fixture: &Fixture) -> (Port, Port) {
    let port = community(fixture);
    let mut other = Port::start(fixture);
    sign_in(&mut other, "-2");
    (port, other)
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_token_works_everywhere_until_it_is_replaced_or_the_bot_is_gone() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut one, mut two) = two_workers(&fixture);
    let (bot, token) = made(&mut one, create("owner", "Dice", &["general"]));
    for worker in [&mut one, &mut two] {
        let now = DateTime::now().timestamp_millis();
        let seen = worker.send(auth(&token));
        let until = seen["expires"].as_i64().unwrap() - now;
        assert!((890_000..=910_000).contains(&until), "{seen}");
        assert_eq!(
            seen,
            json!({"ok":true,"member":bot,"active":true,"revision":1,"expires":seen["expires"],
                "sign_in":hash(&token),"bot":true})
        );
        assert_eq!(worker.send(guild(&token))["ok"], true);
    }
    // One that nobody made, and the parts of one that somebody did.
    let secret = token.rsplit('.').next().unwrap();
    let wrong = token.replace(secret, &"A".repeat(43));
    for wrong in [
        &*wrong,
        secret,
        &token[..token.len() - 1],
        &bot,
        "",
        &hash(&token),
    ] {
        over(&mut [&mut one, &mut two], wrong);
    }
    // A member who knows the token can take its digest for their own sign-in. Then
    // it is theirs, with their rights, and `auth` does not call it a bot.
    assert_eq!(one.send(proof(BOB, &token, None))["active"], true);
    let person = one.send(auth(&token));
    assert_eq!(
        (&person["member"], person.get("bot")),
        (&json!(BOB), None),
        "{person}"
    );
    let out = json!({"op":"revoke","session":hash(&token)});
    assert_eq!(one.send(out), json!({"ok":true,"ended":true}));
    assert_eq!(one.send(auth(&token))["bot"], true);
    // That of a bot next door.
    assert!(fixture.open(two_communities::SECOND, "Second"));
    let mut second = two_communities::start_second(&fixture);
    assert_eq!(second.send(proof(OWNER, "next", Some(0)))["active"], true);
    let channels = json!([{"id":"general","name":"general","type":"text","position":0}]);
    assert_eq!(
        second.send(replace_channels("next", 0, channels))["ok"],
        true
    );
    let (_, foreign) = made(&mut second, create("next", "Dice", &["general"]));
    assert_eq!(second.send(auth(&foreign))["ok"], true);
    over(&mut [&mut one], &foreign);
    over(&mut [&mut second], &token);

    // A restart ends nothing, and no sign-in of a person is needed for it.
    db.collection::<Document>("sign_ins")
        .delete_many(doc! {})
        .run()
        .checked();
    drop(one);
    let mut one = Port::start(&fixture);
    assert_eq!(one.send(auth(&token))["member"], bot.as_str());

    // A new token ends the old one for both workers at once, and for good.
    let mut owner = Port::start(&fixture);
    sign_in(&mut owner, "-3");
    let renew = on("bot_renew", "owner-3", &bot);
    let (same, renewed) = made(&mut owner, renew.clone());
    assert_eq!(same, bot);
    assert!(renewed != token && renewed.starts_with(&format!("icb1.{}.", wire_id(&bot))));
    over(&mut [&mut one, &mut two, &mut owner], &token);
    let repeated = json!({"ok":true,"bot":bot,"id":wire_id(&bot),"retry":true,
        "changed":false,"token":null});
    assert_eq!(owner.send(renew), repeated);
    assert_eq!(two.send(auth(&renewed))["ok"], true);
    drop(two);
    let mut two = Port::start(&fixture);
    over(&mut [&mut one, &mut two], &token);

    // So does the end of the bot, whoever brings it about.
    done(&mut owner, on("bot_delete", "owner-3", &bot));
    over(&mut [&mut one, &mut two, &mut owner], &renewed);
    for request in [
        on("bot_renew", "owner-3", &bot),
        on("bot_renew", "owner-3", ANN),
    ] {
        owner.reject(request, "not_found");
    }
    let given = moderators("owner-3", 1, &[BOB], 1 << 1 | 1 << 2, json!([]));
    assert_eq!(owner.send(given)["ok"], true);
    let kicked = |bot: &str| kick("bob-3", bot, 1, "kick");
    let banned =
        |bot: &str| json!({"op":"ban","session":hash("bob-3"),"target":bot,"request_id":"ban"});
    for end in [&kicked as &dyn Fn(&str) -> Value, &banned] {
        let (bot, token) = made(&mut owner, create("owner-3", "Next", &["general"]));
        assert_eq!(one.send(auth(&token))["ok"], true);
        assert_eq!(owner.send(end(&bot))["ok"], true);
        over(&mut [&mut one, &mut two, &mut owner], &token);
    }
    drop((one, two));
    over(&mut [&mut Port::start(&fixture)], &renewed);

    let log = json!({"op":"audit_log","session":hash("owner-3"),"action":81,"limit":50});
    let log = owner.send(log);
    let entry = &log["entries"][0];
    assert_eq!(
        [&entry["target"], &entry["changes"]],
        [&json!(bot), &json!([{"key":"token_renewed","new":true}])]
    );
    assert!(log["entries"].as_array().unwrap().len() == 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_bot_may_use_these_commands_and_no_other() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let (bot, token) = made(&mut port, create("owner", "Dice", &["general"]));
    // Its role gives it everything, as far as roles can.
    let mut given = moderators("owner", 1, &[&bot], EVERYTHING, json!([]));
    given["roles"][0]["permissions"] = json!(EVERYTHING.to_string());
    assert_eq!(port.send(given)["ok"], true);
    let mut closed = 0;
    for command in commands() {
        let signed_in = [Access::Member, Access::Permission, Access::Owner];
        if !signed_in.contains(&command.access) || command.for_bots {
            continue;
        }
        let mut request = (command.example)();
        request["session"] = json!(hash(&token));
        let reply = port.send(request);
        let refused = json!({"ok":false,"error":"unauthorized"});
        assert_eq!(reply, refused, "{}", command.op);
        closed += 1;
    }
    assert!(closed > 80, "{closed}");
    // Nobody can sign it out or renew it with what they know of it.
    let out = json!({"op":"revoke","session":hash(&token)});
    assert_eq!(port.send(out), json!({"ok":true}));
    assert_eq!(port.send(auth(&token))["ok"], true);
    // The gateway's own questions do not count it among those who read.
    let readers = json!({"op":"channel_readers","channel":"general",
        "sessions":[hash(&token),hash("ann")]});
    assert_eq!(port.send(readers)["allowed"], json!([false, true]));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_bot_has_only_its_own_channels_and_rights() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let channels = json!([
        {"id":"group","name":"group","type":"category","position":0},
        {"id":"closed","name":"closed","type":"category","position":1},
        {"id":"general","name":"general","type":"text","position":2,"parentId":"group",
            "permissionsMode":"category"},
        {"id":"other","name":"other","type":"text","position":3,"parentId":"closed"},
        {"id":"slow","name":"slow","type":"text","position":4}
    ]);
    let changed = port.send(replace_channels("owner", 1, channels));
    assert_eq!(changed["ok"], true, "{changed}");
    let request = create("owner", "Dice", &["general", "slow"]);
    let (bot, token) = made(&mut port, request);
    let roles = |revision: i64, everyone: u64, rules: [Value; 2]| {
        let [group, general] = rules;
        json!({"op":"replace_roles","session":hash("owner"),"revision":revision,
            "roles":[
                {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
                    "permissions":everyone.to_string()},
                {"id":"mod","name":"Mod","position":1,"color":null,"hoist":false,
                    "permissions":EVERYTHING.to_string()}],
            "assignments":[{"member":bot,"generation":1,"roleIds":["mod"]}],
            "channels":[{"id":"group","overwrites":group},{"id":"closed","overwrites":[]},
                {"id":"other","overwrites":[]},{"id":"general","overwrites":general},
                {"id":"slow","overwrites":[]}]})
    };
    // And a rule of the category allows all that a rule can. Another one is about
    // Ann, whom the bot does not see.
    let allows = json!([{"type":"member","id":bot,"generation":1,
        "allow":(EVERYTHING & !(1 << 3)).to_string(),"deny":"0"},
        {"type":"member","id":ANN,"generation":1,"allow":"0","deny":"2048"}]);
    let set = port.send(roles(2, 68_608, [allows, json!([])]));
    assert_eq!(set["ok"], true, "{set}");
    for channel in ["general", "other", "slow"] {
        sent(&mut port, say("owner", channel, channel, channel));
    }

    // What it was not given is the same as what is not there.
    let mut raw = |request: &Value| port.send_raw(&serde_json::to_vec(request).unwrap());
    let missing = raw(&page(&token, COMMUNITY, "nowhere", 4));
    assert_eq!(
        serde_json::from_slice::<Value>(&missing).unwrap(),
        json!({"ok":false,"error":"denied"})
    );
    for channel in ["other", "closed", "group"] {
        assert_eq!(
            raw(&page(&token, COMMUNITY, channel, 4)),
            missing,
            "{channel}"
        );
    }
    for channel in ["general", "slow"] {
        let read = port.send(page(&token, COMMUNITY, channel, 4));
        assert_eq!(read["messages"][0]["content"], channel, "{read}");
    }

    let shown = port.send(guild(&token))["guild"].clone();
    let list = |list: &str, field: &str| {
        let rows = shown[list].as_array().unwrap().iter();
        rows.map(|row| row[field].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        list("channels", "intercord_id"),
        ["group", "general", "slow"]
    );
    // Neither a role nor a rule shows a right that it was not given.
    assert_eq!(list("roles", "permissions"), ["68608", "68608"]);
    for channel in &shown["channels"].as_array().unwrap()[..2] {
        let rules = &channel["permission_overwrites"];
        assert_eq!(rules[0]["allow"], "68608", "{channel}");
        assert_eq!(rules.as_array().unwrap().len(), 1, "{channel}");
    }
    // It sees itself, and of the others only who owns the community.
    let me = json!({"id":wire_id(&bot),"username":bot,"global_name":"Dice","avatar":null,
        "discriminator":"0","intercord_id":bot,"bot":true});
    let members = shown["members"].as_array().unwrap();
    assert_eq!(members.len(), 1, "{shown}");
    assert_eq!(members[0]["user"], me);
    assert_eq!(shown["owner_id"], canonical(OWNER));
    let text = shown.to_string();
    for hidden in [
        "closed",
        "other",
        &scoped_id(COMMUNITY, "channel", "other"),
        ANN,
        &canonical(ANN),
    ] {
        assert!(!text.contains(hidden), "{hidden}: {text}");
    }
    // Others see everybody, and the mark only if they ask.
    let count = |port: &mut Port, request: Value| {
        let shown = port.send(request)["guild"]["members"].clone();
        let members = shown.as_array().unwrap().clone();
        let marked = members
            .iter()
            .filter(|row| row["user"].get("bot").is_some());
        (members.len(), marked.count())
    };
    assert_eq!(count(&mut port, guild("ann")), (4, 1));
    let plain = discord_guild::request("ann", COMMUNITY);
    assert_eq!(count(&mut port, plain), (4, 0));

    // A rule against it counts, also one that its category has.
    let hides = json!([{"type":"member","id":bot,"generation":1,"allow":"0","deny":"1024"}]);
    let set = port.send(roles(3, 68_608, [hides.clone(), json!([])]));
    assert_eq!(set["ok"], true, "{set}");
    port.reject(page(&token, COMMUNITY, "general", 4), "denied");
    assert_eq!(port.send(page(&token, COMMUNITY, "slow", 4))["ok"], true);
    // A timed-out bot still reads, like a person.
    let rest = json!([{"type":"role","id":"everyone","generation":null,"allow":"0","deny":"0"}]);
    let mut plain = roles(4, 68_608, [rest, json!([])]);
    plain["assignments"] = json!([]);
    assert_eq!(port.send(plain)["ok"], true);
    assert_eq!(
        port.send(apply_timeout("owner", &bot, 1, 600, "t"))["ok"],
        true
    );
    assert_eq!(port.send(page(&token, COMMUNITY, "general", 4))["ok"], true);
    // And still only its own channels.
    port.reject(page(&token, COMMUNITY, "other", 4), "denied");
    assert!(!port.send(guild(&token)).to_string().contains("other"));
}
