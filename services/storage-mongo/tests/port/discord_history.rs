use super::{mentions, message_actions as chat, two_communities, *};

pub(super) fn scoped_id(community: &str, kind: &str, local: &str) -> String {
    let body = json!(["intercord-id-v1", ORIGIN, community, kind, local]);
    let digest = Sha256::digest(body.to_string());
    ((u64::from_be_bytes(digest[..8].try_into().unwrap()) >> 4) + 1).to_string()
}

pub fn page(seed: &str, community: &str, channel: &str, limit: i64) -> Value {
    json!({"op":"discord_messages", "session":hash(seed),
        "channel":scoped_id(community, "channel", channel), "limit":limit})
}

fn general(seed: &str, before: Option<&Value>) -> Value {
    let mut request = page(seed, COMMUNITY, "general", 4);
    if let Some(before) = before {
        request["before"] = before.clone();
    }
    request
}

/// Date a message, and its receipt as well: a later `--verify` compares their days.
fn stamp(db: &Database, community: &str, channel: &str, seq: i64, at: DateTime) {
    let day = at.timestamp_millis().div_euclid(86_400_000);
    let message = doc! {"_id":{"origin":ORIGIN,"community":community,"channel":channel,"seq":seq}};
    let receipt = doc! {"_id.origin":ORIGIN, "_id.community":community, "_id.channel":channel,
    "seq":seq};
    for (name, row, set) in [
        ("messages", message, doc! {"createdAt":at, "bucket":day}),
        ("nonces", receipt, doc! {"bucket":day}),
    ] {
        let rows = db.collection::<Document>(name);
        let found = rows.update_one(row, doc! {"$set":set}).run().checked();
        assert_eq!(found.matched_count, 1, "{name}");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn projection_and_deleted_cursor() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = chat::community(&fixture);
    for seq in 1..=10 {
        let name = format!("p{seq}");
        let mut post = chat::say("ann", "general", &name, &name);
        if seq == 10 {
            post["replyTo"] = json!("msg-7");
        }
        chat::sent(&mut port, post);
    }
    chat::sent(
        &mut port,
        chat::edit("ann", "general", "msg-10", "e10", "edited"),
    );
    stamp(
        &db,
        COMMUNITY,
        "general",
        7,
        DateTime::from_millis(1_700_000_000_000),
    );
    let full = port.send(page("bob", COMMUNITY, "general", 50));
    let v1 = port.send(chat::page("bob", "general"));
    let all = full["messages"].as_array().unwrap();
    assert_eq!(all.len(), 10);
    for (discord, local) in all
        .iter()
        .zip(v1["messages"].as_array().unwrap().iter().rev())
    {
        assert_eq!(discord["intercord_id"], local["id"], "page order");
        assert_eq!(discord["content"], local["content"], "page text");
        assert_eq!(discord["timestamp"], local["createdAt"], "creation time");
        assert_eq!(discord["edited_timestamp"], local["editedAt"], "edit time");
    }
    let first = port.send(general("bob", None));
    let first = first["messages"].as_array().unwrap();
    assert_eq!(first.len(), 4, "page size");
    let cursor = &first[3]["id"];
    let wrong_time = cursor.as_str().unwrap().parse::<u64>().unwrap() + (1 << 22);
    port.reject(
        general("bob", Some(&json!(wrong_time.to_string()))),
        "not_found",
    );
    let reference = &first[0]["message_reference"];
    assert_eq!(reference["message_id"], *cursor, "live parent ID");
    assert_eq!(reference["intercord_id"], "msg-7");
    assert_eq!(first[0]["type"], 19);
    assert!(first[0].get("referenced_message").is_none());
    let head = port.send(general("bob", Some(cursor)));
    assert_eq!(head["messages"], json!(all[4..8]), "page cursor");
    assert_eq!(
        port.send(chat::delete("ann", "general", "msg-7", "d7"))["ok"],
        true
    );
    let after = port.send(general("bob", None));
    assert_eq!(
        after["messages"][0]["message_reference"]["message_id"], *cursor,
        "deleted parent ID"
    );
    assert_eq!(
        after["messages"][0].get("referenced_message"),
        Some(&Value::Null)
    );
    assert_eq!(
        port.send(general("bob", Some(cursor))),
        head,
        "deleted cursor"
    );
    let tail = port.send(general("bob", Some(&head["messages"][3]["id"])));
    assert_eq!(tail["messages"], json!(all[8..]));
    assert_eq!(
        port.send(general("bob", Some(&tail["messages"][1]["id"])))["messages"],
        json!([])
    );
    port.reject(
        general("bob", Some(&json!("18446744073709551615"))),
        "not_found",
    );

    // Simulate a deletion by an old worker. Its original cursor still works.
    db.collection::<Document>("messages")
        .update_one(
            doc! {"_id":chat::row(&db, "general", 7).get_document("_id").unwrap()},
            doc! {"$unset":{"createdAt":""}},
        )
        .run()
        .checked();
    assert_eq!(
        port.send(general("bob", Some(cursor))),
        head,
        "legacy deleted cursor"
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn channel_rights_on_each_page() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (member, seed) in [(chat::OWNER, "owner"), (chat::BOB, "bob")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let mut channels = forum_channels("Read first", forum_tags(&[("bug", "Bug", false, false)]));
    channels.as_array_mut().unwrap().extend([
        json!({"id":"hidden","name":"Hidden","type":"text","position":2,
            "overwrites":[{"type":"role","id":"everyone","generation":null,"allow":"0","deny":"1024"}]}),
        json!({"id":"voice","name":"Voice","type":"voice","position":3}),
        json!({"id":"category","name":"Category","type":"category","position":4}),
        json!({"id":"no-history","name":"No history","type":"text","position":5,
            "overwrites":[{"type":"role","id":"everyone","generation":null,"allow":"0","deny":"65536"}]}),
    ]);
    let answer = port.send(replace_channels("owner", 0, channels));
    assert_eq!(answer["ok"], true, "{answer}");
    let mut read =
        |channel| port.send_raw(&serde_json::to_vec(&page("bob", COMMUNITY, channel, 4)).unwrap());
    let denial = read("missing");
    assert_eq!(
        serde_json::from_slice::<Value>(&denial).unwrap(),
        json!({"ok":false,"error":"denied"})
    );
    let unequal: Vec<_> = ["hidden", "voice", "help", "category", "no-history"]
        .into_iter()
        .filter(|channel| read(channel) != denial)
        .collect();
    assert!(unequal.is_empty(), "channel access {unequal:?}");
    // The time of an answer must not tell a hidden channel from an absent one.
    let mut cost = |channel| {
        let mut reads: Vec<_> = fixture
            .profiled(|| drop(read(channel)))
            .into_iter()
            .filter(|entry| entry.get_str("op") == Ok("query"))
            .map(|entry| entry.get_str("ns").unwrap().to_owned())
            .collect();
        reads.sort();
        reads
    };
    let hidden = cost("hidden");
    assert!(hidden.contains(&"intercord.ownership".to_owned()));
    assert_eq!(cost("missing"), hidden, "reads for an absent channel");
    let mut roles = role_replace(
        "owner",
        1,
        json!([{"member":chat::BOB,"generation":1,"roleIds":["writer"]}]),
        json!([]),
    );
    roles["roles"][0]["permissions"] = json!("1024");
    roles["roles"][1]["permissions"] = json!("65536");
    assert_eq!(port.send(roles.clone())["ok"], true);
    chat::sent(
        &mut port,
        chat::say("owner", "general", "rights-1", "history"),
    );
    let open = port.send(general("bob", None));
    let cursor = open["messages"][0]["id"].clone();
    assert!(cursor.is_string(), "{open}");
    let mut other = Port::start(&fixture);
    assert_eq!(
        other.send(proof(chat::OWNER, "elsewhere", None))["active"],
        true
    );
    roles["session"] = json!(hash("elsewhere"));
    roles["revision"] = json!(2);
    roles["assignments"] = json!([]);
    assert_eq!(other.send(roles.clone())["ok"], true);
    assert_eq!(
        port.send(general("bob", Some(&cursor))),
        json!({"ok":false,"error":"denied"}),
        "revoked between pages"
    );
    roles["revision"] = json!(3);
    roles["roles"][0]["permissions"] = json!("66560");
    assert_eq!(other.send(roles)["ok"], true);
    assert_eq!(port.send(general("bob", None))["messages"][0]["id"], cursor);
    assert_eq!(
        other.send(kick("elsewhere", chat::BOB, 1, "kicked"))["ok"],
        true
    );
    assert_eq!(
        port.send(general("bob", None)),
        json!({"ok":false,"error":"unauthorized","because":"kicked"}),
        "kicked session"
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn departed_author_keeps_discord_id() {
    let fixture = Fixture::create();
    let mut port = chat::community(&fixture);
    chat::sent(&mut port, chat::say("ann", "general", "departed", "kept"));
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("ann")}))["ok"],
        true
    );
    assert_eq!(
        port.send(general("bob", None))["messages"][0]["author"],
        json!({
            "id":canonical(chat::ANN), "username":chat::ANN, "global_name":null,
            "avatar":null, "discriminator":"0", "intercord_id":chat::ANN
        }),
        "departed author"
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn scoped_ids_at_same_millisecond() {
    let fixture = Fixture::create();
    let mut port = chat::community(&fixture);
    assert!(fixture.open(two_communities::SECOND, "Second"));
    let mut second = two_communities::start_second(&fixture);
    assert_eq!(
        second.send(proof(chat::OWNER, "second", Some(0)))["active"],
        true
    );
    let db = fixture.database();
    let at = DateTime::now();
    let mut ids = std::collections::BTreeSet::new();
    for (seed, community, channel) in [
        ("owner", COMMUNITY, "general"),
        ("owner", COMMUNITY, "other"),
        ("second", two_communities::SECOND, "general"),
    ] {
        let worker = if community == COMMUNITY {
            &mut port
        } else {
            &mut second
        };
        chat::sent(
            worker,
            chat::say(seed, channel, &format!("{seed}-{channel}"), "same"),
        );
        stamp(&db, community, channel, 1, at);
        let answer = worker.send(page(seed, community, channel, 4));
        let message = &answer["messages"][0];
        assert_eq!(message["intercord_id"], "msg-1", "{answer}");
        assert!(
            ids.insert(message["id"].as_str().unwrap().to_owned()),
            "message ID collision"
        );
        assert_eq!(
            message["channel_id"],
            scoped_id(community, "channel", channel)
        );
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn clock_back_keeps_ids_rising() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = chat::community(&fixture);
    chat::sent(&mut port, chat::say("ann", "general", "earlier", "earlier"));
    let future = DateTime::from_millis(DateTime::now().timestamp_millis() + 30_000);
    stamp(&db, COMMUNITY, "general", 1, future);
    chat::sent(&mut port, chat::say("bob", "general", "later", "later"));
    let answer = port.send(general("bob", None));
    let messages = answer["messages"].as_array().unwrap();
    let id = |index: usize| {
        messages[index]["id"]
            .as_str()
            .unwrap()
            .parse::<u64>()
            .unwrap()
    };
    assert!(id(0) > id(1), "clock setback changed ID order");
    assert_eq!(messages[0]["timestamp"], messages[1]["timestamp"]);

    let far = DateTime::from_millis(DateTime::now().timestamp_millis() + 120_000);
    stamp(&db, COMMUNITY, "general", 2, far);
    chat::sent(
        &mut port,
        chat::say("ann", "general", "real-clock", "latest"),
    );
    let latest = port.send(general("bob", None));
    let page = latest["messages"].as_array().unwrap();
    assert_eq!(page[0]["intercord_id"], "msg-3");
    assert!(
        page[0]["timestamp"].as_str() < page[1]["timestamp"].as_str(),
        "large clock gap"
    );
    assert_eq!(
        port.send(general("bob", Some(&page[0]["id"])))["messages"],
        json!(page[1..])
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn pinned_messages_say_so_in_both_pages() {
    let fixture = Fixture::create();
    let mut port = chat::community(&fixture);
    for name in ["one", "two", "three"] {
        chat::sent(&mut port, chat::say("ann", "general", name, name));
    }
    let mut check = |pinned: bool, expected: [bool; 3]| {
        let pin = json!({"op":"pin","session":hash("owner"),"channel":"general",
            "message":"msg-2","pinned":pinned});
        assert_eq!(port.send(pin), json!({"ok":true,"changed":true}));
        let mut local = chat::page("bob", "general");
        local["with"] = json!(["pins"]);
        let local = port.send(local);
        let local = local["messages"].as_array().unwrap().iter().rev();
        let local: Vec<_> = local.map(|row| row["pinned"] == true).collect();
        assert_eq!(local, expected, "message_page");
        let discord = port.send(page("bob", COMMUNITY, "general", 50));
        let discord = discord["messages"].as_array().unwrap().iter();
        let discord: Vec<_> = discord.map(|row| row["pinned"] == true).collect();
        assert_eq!(discord, expected, "discord_messages");
    };
    check(true, [false, true, false]);
    check(false, [false; 3]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn mentions_are_those_of_the_v1_page_and_only_if_asked() {
    let fixture = Fixture::create();
    let mut port = chat::community(&fixture);
    let rights = mentions::rights("owner", 1, &[], 0, 0);
    assert_eq!(port.send(rights)["ok"], true);
    let role = mentions::role_id(&mut port, "mod");
    let text = format!(
        "{} {} <@&{role}> @everyone",
        mentions::user(chat::BOB),
        mentions::user(chat::ANN)
    );
    chat::sent(&mut port, chat::say("owner", "general", "m1", &text));
    // Ann may not mention everyone. Her reply mentions the owner.
    let reply = chat::reply("ann", "general", "m2", "@everyone", "msg-1");
    chat::sent(&mut port, mentions::pinging(reply, true));
    chat::sent(&mut port, chat::say("ann", "general", "m3", "nobody"));

    let person = |member: &str| {
        json!({"id":canonical(member), "username":member, "global_name":null, "avatar":null,
            "discriminator":"0", "intercord_id":member})
    };
    let check = |port: &mut Port, members: &[&str], roles: &[&str]| {
        let mut local = chat::page("owner", "general");
        local["with"] = json!(["mentions"]);
        let local = port.send(local);
        let expected = json!({"everyone":true, "members":members, "roles":roles});
        assert_eq!(local["messages"][0]["mentions"], expected, "message_page");

        let mut request = page("owner", COMMUNITY, "general", 50);
        let plain = port.send(request.clone());
        request["mentions"] = json!(true);
        let mut asked = port.send(request);
        let fields = |row: &Value| {
            ["mentions", "mention_roles", "mention_everyone"].map(|name| row[name].clone())
        };
        let people: Vec<_> = members.iter().map(|member| person(member)).collect();
        let roles: Vec<_> = (roles.iter())
            .map(|role| scoped_id(COMMUNITY, "role", role))
            .collect();
        let rows = asked["messages"].as_array_mut().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(fields(&rows[0]), [json!([]), json!([]), json!(false)]);
        let owner = json!([person(chat::OWNER)]);
        assert_eq!(fields(&rows[1]), [owner, json!([]), json!(false)]);
        assert_eq!(fields(&rows[2]), [json!(people), json!(roles), json!(true)]);
        // An older gateway does not ask and accepts only empty fields.
        for row in rows {
            row["mentions"] = json!([]);
            row["mention_roles"] = json!([]);
            row["mention_everyone"] = json!(false);
        }
        assert_eq!(plain, asked);
    };
    check(&mut port, &[chat::ANN, chat::BOB], &["mod"]);
    // Who has left and a deleted role are no longer named, as on the v1 page.
    let gone = port.send(kick("owner", chat::BOB, 1, "k"));
    assert_eq!(gone["ok"], true, "{gone}");
    check(&mut port, &[chat::ANN], &["mod"]);
    let gone = port.send(
        json!({"op":"role_delete","session":hash("owner"),"role":"mod",
        "request_id":"r"}),
    );
    assert_eq!(gone["ok"], true, "{gone}");
    check(&mut port, &[chat::ANN], &[]);

    let mut denied = page("bob", COMMUNITY, "general", 50);
    denied["mentions"] = json!(true);
    assert_eq!(port.send(denied.clone())["error"], "unauthorized");
    denied["mentions"] = json!(["members"]);
    port.reject(denied, "invalid");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn after_gives_the_next_messages_newest_first() {
    let fixture = Fixture::create();
    let mut port = chat::community(&fixture);
    for n in 1..=9 {
        chat::sent(
            &mut port,
            chat::say("ann", "general", &format!("p{n}"), &n.to_string()),
        );
    }
    let every = port.send(page("bob", COMMUNITY, "general", 50))["messages"].clone();
    let every = every.as_array().unwrap();
    let id = |n: usize| every[9 - n]["id"].clone();
    let after = |id: Value, limit: i64| {
        let mut request = page("bob", COMMUNITY, "general", limit);
        request["after"] = id;
        request
    };
    let texts = |port: &mut Port, request: Value| {
        let reply = port.send(request);
        let messages = reply["messages"].as_array().expect("messages").clone();
        messages
            .iter()
            .map(|one| one["content"].as_str().unwrap().to_owned())
            .collect::<String>()
    };
    // The next ones, not the last ones.
    assert_eq!(texts(&mut port, after(id(2), 3)), "543");
    assert_eq!(texts(&mut port, after(id(5), 3)), "876");
    assert_eq!(texts(&mut port, after(id(7), 50)), "98");
    assert_eq!(texts(&mut port, after(id(9), 50)), "");
    // Deleted ones are left out, and one still says where to go on.
    for message in ["msg-3", "msg-5", "msg-9"] {
        assert_eq!(
            port.send(chat::delete("ann", "general", message, message))["ok"],
            true
        );
    }
    assert_eq!(texts(&mut port, after(id(2), 3)), "764");
    assert_eq!(texts(&mut port, after(id(5), 1)), "6");
    assert_eq!(texts(&mut port, after(id(9), 50)), "");
    chat::sent(&mut port, chat::say("bob", "general", "p10", "new"));
    assert_eq!(texts(&mut port, after(id(9), 50)), "new");

    port.reject(after(json!("1"), 5), "not_found");
    port.reject(after(json!("0"), 5), "invalid");
    let other = scoped_id(COMMUNITY, "channel", "other");
    let mut elsewhere = after(id(2), 5);
    elsewhere["channel"] = json!(other);
    port.reject(elsewhere, "not_found");
    let mut both = after(id(2), 5);
    both["before"] = id(7);
    assert_eq!(texts(&mut port, both.clone()), "64");
    both["before"] = json!("1");
    port.reject(both, "not_found");
    port.reject(after(Value::Null, 5), "invalid");
    port.reject(after(id(2), 51), "invalid");
}
