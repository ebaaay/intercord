//! What a bot's token opens, what it never opens, and when it ends.
use super::{
    backup::{saved, target},
    bots::{create, done, list, made, on, wire_id},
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

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn without_stored_sign_ins_a_token_ends_all_the_same() {
    let fixture = Fixture::create();
    let db = fixture.database();
    // As before the upgrade that stores the sign-ins of people.
    db.collection::<Document>("sign_ins").drop().run().checked();
    let mut one = community(&fixture);
    let mut two = Port::start(&fixture);
    sign_in(&mut two, "-2");
    let (bot, token) = made(&mut one, create("owner", "Dice", &["general"]));
    assert_eq!(two.send(auth(&token))["ok"], true);
    let (_, renewed) = made(&mut one, on("bot_renew", "owner", &bot));
    over(&mut [&mut one, &mut two], &token);
    assert_eq!(two.send(auth(&renewed))["ok"], true);
    done(&mut two, on("bot_delete", "owner-2", &bot));
    over(&mut [&mut one, &mut two], &renewed);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_restored_backup_lets_no_bot_in() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let (kept, old) = made(&mut port, create("owner", "Kept", &["general"]));
    let (_, gone) = made(&mut port, create("owner", "Gone", &["general"]));
    let (backup, _) = saved(&fixture, &target(&fixture));
    let digests = [&old, &gone].map(|token| Sha256::digest(token.as_bytes()).to_vec());
    for file in fs::read_dir(backup.join("rows")).unwrap() {
        let bytes = fs::read(file.unwrap().path()).unwrap();
        for digest in &digests {
            let mut parts = bytes.windows(32);
            assert!(!parts.any(|part| part == digest.as_slice()));
        }
    }
    drop(port);
    let place = Fixture::empty(&[]);
    let output = restore::restore(&place, &backup).output().unwrap();
    assert!(output.status.success(), "{}", backup::said(&output));
    let mut port = Port::start(&place);
    over(&mut [&mut port], &old);
    over(&mut [&mut port], &gone);
    // Both are there as bots. The owner gives one a new token.
    sign_in(&mut port, "-2");
    let bots = port.send(list("owner-2"))["bots"].clone();
    assert_eq!(bots.as_array().unwrap().len(), 2, "{bots}");
    let (_, new) = made(&mut port, on("bot_renew", "owner-2", &kept));
    assert_eq!(port.send(auth(&new))["member"], kept.as_str());
    over(&mut [&mut port], &old);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_damaged_bot_gets_nothing() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let (bot, token) = made(&mut port, create("owner", "Dice", &["general"]));
    let id = doc! {"_id":member_key(&bot)};
    let bots = db.collection::<Document>("bots");
    let row = bots.find_one(id.clone()).run().checked().unwrap();
    for spoil in [
        doc! {"$set":{"permissions":8_i64}},
        doc! {"$unset":{"channels":""}},
    ] {
        bots.update_one(id.clone(), spoil).run().checked();
        for request in [auth(&token), page(&token, COMMUNITY, "general", 4)] {
            port.reject(request, "unavailable");
        }
        bots.replace_one(id.clone(), &row).run().checked();
    }
    bots.delete_one(id).run().checked();
    port.reject(auth(&token), "unavailable");
    bots.insert_one(&row).run().checked();
    assert_eq!(port.send(auth(&token))["ok"], true);

    // New members are asked questions. A bot is not.
    let questions = onboarding::draft("owner", COMMUNITY, "draft", &["general"]);
    assert_eq!(port.send(questions)["ok"], true);
    let asks = doc! {"$set":{"setup.enabled":true}};
    let rows = db.collection::<Document>("onboarding");
    let changed = rows.update_one(doc! {}, asks).run().checked();
    assert_eq!(changed.matched_count, 1);
    made(&mut port, create("owner", "Later", &["general"]));
    assert_counts(&db, &[("onboarding_answers", 0), ("bots", 2)]);
    let person = proof(&format!("m_{}", "q".repeat(43)), "new", Some(0));
    assert_eq!(port.send(person)["ok"], true);
    assert_counts(&db, &[("onboarding_answers", 1)]);
}

/// As an older worker leaves it, which knows no tokens. With the program of
/// such a worker in `INTERCORD_TEST_WORKER_BEFORE_BOTS`, one does that itself.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_worker_from_before_bots_lets_none_in_and_ends_one() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let (bot, token) = made(&mut port, create("owner", "Dice", &["general"]));
    sent(&mut port, say("ann", "general", "p1", "before"));
    let tokens = db.collection::<Document>("bot_tokens");
    let id = doc! {"_id":member_key(&bot)};
    let row = tokens.find_one(id.clone()).run().checked().unwrap();
    let binary = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_BOTS");
    println!("older worker: {}", binary.is_some());
    if let Some(binary) = binary {
        let mut cmd = std::process::Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        assert!(old.send(json!({"op":"ping"})).get("bots").is_none());
        // No command of it takes the token, also after it worked elsewhere.
        assert_eq!(port.send(auth(&token))["ok"], true);
        for request in [
            auth(&token),
            discord_guild::request(&token, COMMUNITY),
            page(&token, COMMUNITY, "general", 4),
        ] {
            old.reject(request, "unauthorized");
        }
        for command in commands().filter(|command| {
            [Access::Member, Access::Permission, Access::Owner].contains(&command.access)
        }) {
            let mut request = (command.example)();
            request["session"] = json!(hash(&token));
            let reply = old.send(request);
            let refusals = [json!("unauthorized"), json!("invalid"), json!("denied")];
            assert!(
                refusals.contains(&reply["error"]),
                "{}: {reply}",
                command.op
            );
        }
        // To others the bot is a member like any other.
        sign_in(&mut old, "-3");
        let theirs = old.send(discord_guild::request("ann-3", COMMUNITY));
        assert_eq!(theirs["guild"]["members"].as_array().unwrap().len(), 4);
        assert_eq!(old.send(kick("owner-3", &bot, 1, "kick"))["ok"], true);
        assert!(tokens.find_one(id).run().checked().is_some());
    } else {
        assert_eq!(port.send(kick("owner", &bot, 1, "kick"))["ok"], true);
        tokens.insert_one(&row).run().checked();
    }
    let kicked = json!({"ok":false,"error":"unauthorized","because":"kicked"});
    let mut restarted = Port::start(&fixture);
    for worker in [&mut port, &mut restarted] {
        assert_eq!(worker.send(auth(&token)), kicked);
        assert_eq!(worker.send(page(&token, COMMUNITY, "general", 4)), kicked);
    }
    assert_eq!(port.send(list("owner"))["bots"], json!([]));
    let output = command(&fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(output.stdout).unwrap();
    assert!(
        report.contains("Note bot_tokens: tokens of former members"),
        "{report}"
    );
}
