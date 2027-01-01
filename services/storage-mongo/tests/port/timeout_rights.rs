//! What a member may still do during a timeout, command by command.
use super::{invites::during, *};
use intercord_storage_mongo::{commands, Access};

const OWNER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MUTED: &str = "m_ddddddddddddddddddddddddddddddddddddddddddd";
/// The target in the commands' examples.
const TARGET: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
/// Every permission except `ADMINISTRATOR`, which would exempt them.
const ALL_BUT_ADMINISTRATOR: u64 = (1 << 53) - 1 - (1 << 3);

fn session(op: &str, seed: &str) -> Value {
    json!({"op":op,"session":hash(seed)})
}

fn say(seed: &str) -> Value {
    let mut message = post(seed, "Hello");
    message["nonce"] = json!(test_nonce());
    message
}

fn messages(fixture: &Fixture) -> u64 {
    let db = fixture.database();
    let rows = db.collection::<Document>("messages");
    rows.count_documents(doc! {}).run().checked()
}

/// Two workers. The owner and the member have a session on each, and the member
/// holds every right that a role can give besides `ADMINISTRATOR`.
fn start(fixture: &Fixture) -> (Port, Port) {
    let mut left = Port::start(fixture);
    for (member, seed) in [(OWNER, "owner"), (MUTED, "muted"), (TARGET, "target")] {
        assert_eq!(left.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let catalog = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"help","name":"help","type":"forum","position":1,"forum":{"guidelines":"Be kind.",
            "tags":[{"id":"bug","name":"Bug","required":false,"restricted":false}]}},
        {"id":"voice","name":"voice","type":"voice","position":2},
        {"id":"secret","name":"secret","type":"text","position":3}
    ]);
    assert_eq!(left.send(replace_channels("owner", 0, catalog))["ok"], true);
    let role = |id: &str, position: i32, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let roles = json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[role("everyone", 0, 1 << 10 | 1 << 16), role("mod", 1, ALL_BUT_ADMINISTRATOR)],
        "assignments":[{"member":MUTED,"generation":1,"roleIds":["mod"]}],
        "channels":[
            {"id":"general","overwrites":[{"type":"role","id":"mod","allow":"2048","deny":"0"}]},
            {"id":"secret","overwrites":[{"type":"role","id":"everyone","allow":"0","deny":"1024"},
                {"type":"role","id":"mod","allow":"3072","deny":"0"}]}]});
    assert_eq!(left.send(roles)["ok"], true);
    let mut right = Port::start(fixture);
    for (member, seed) in [(OWNER, "owner-2"), (MUTED, "muted-2")] {
        assert_eq!(right.send(proof(member, seed, None))["active"], true);
    }
    (left, right)
}

/// Every registered command, also one that somebody adds later: it is refused
/// unless its type says otherwise, and then it has to work.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn every_command_during_a_timeout() {
    let fixture = Fixture::create();
    let (mut port, mut other) = start(&fixture);
    // Their own message, one of somebody else, a thread and a file in use.
    assert_eq!(port.send(say("muted"))["message"]["id"], "msg-1");
    assert_eq!(port.send(say("owner"))["message"]["id"], "msg-2");
    let opened = forum_post("owner", "help", &test_nonce(), "Title", &[], "Text");
    let thread = port.send(opened)["thread"]["id"].clone();
    let mut opened = forum_post("muted", "general", &test_nonce(), "Title", &[], "Text");
    opened["visibility"] = json!("private");
    let own = port.send(opened)["thread"]["id"].clone();
    assert!(own.is_string());
    let link = "https://one.example/a";
    let mut linked = say("owner");
    linked["content"] = json!(link);
    let linked = port.send(linked)["message"]["id"].clone();
    let linked = linked.as_str().unwrap();
    let small = message_embeds::picture();
    let card = port.send(message_embeds::pictured("owner", linked, link, &small));
    assert_eq!(card["stored"], true, "{card}");
    let upload = attachment_upload(
        "owner",
        "general",
        &test_nonce(),
        "a.txt",
        "text/plain",
        "YWI=",
    );
    let file = port.send(upload)["attachment"]["id"].clone();
    let mut with_file = say("owner");
    with_file["attachments"] = json!([file]);
    assert_eq!(port.send(with_file)["ok"], true);

    let picture = super::custom_emoji::still("one");
    let added = port.send(super::custom_emoji::add(
        "owner", "retro", &picture, "emoji",
    ));
    let emoji = added["emoji"].clone();

    let add = super::stickers::add("owner", super::stickers::cat(), &picture, "sticker");
    let sticker = super::stickers::added(&mut port, add);

    let event = scheduled_events::outside("Party", DateTime::now().timestamp_millis() + 3_600_000);
    let event = scheduled_events::create("owner", &event, "party");
    let event = json!(scheduled_events::created(&mut port, event));

    let head = |port: &mut Port| port.send(session("directory", "muted"))["head"].clone();
    let before = head(&mut port);
    assert!(before.get("timedOutUntil").is_none());
    assert_eq!(before["can"]["ban"], true);

    // From another worker, so this one learns it from the database.
    let applied = other.send(apply_timeout("owner-2", MUTED, 1, 600, "timeout"));
    assert_eq!(applied["ok"], true, "{applied}");

    // They see the same channels, and nothing offers them more than that.
    let during = head(&mut port);
    assert_eq!(during["timedOutUntil"], applied["until"]);
    for (name, right) in during["can"].as_object().unwrap() {
        assert_eq!(right, false, "{name}");
    }
    let ids = |head: &Value| {
        let channels = head["channels"].as_array().unwrap().iter();
        channels
            .map(|entry| entry["id"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(ids(&during), ids(&before));
    assert_eq!(ids(&during).len(), 4);
    // Older clients read the same rights from `channels`.
    let older = port.send(session("channels", "muted"));
    let listed = [&during, &older].map(|answer| answer["channels"].as_array().unwrap());
    assert_eq!(listed[1].len(), 4);
    for channel in listed.into_iter().flatten() {
        for (name, value) in channel.as_object().unwrap() {
            assert!(!name.starts_with("can") || value == false, "{channel}");
        }
    }
    // Nobody else reads about it there.
    let others = port.send(session("directory", "target"));
    assert!(others["head"].get("timedOutUntil").is_none());

    // Not somebody else's message, and not the archive, although both belong to
    // a command that works.
    let delete = |message: &str| {
        json!({"op":"message_delete","session":hash("muted"),"channel":"general",
        "message":message,"nonce":test_nonce()})
    };
    port.reject(delete("msg-2"), "denied");
    port.reject(
        forum_list_archived("muted", "help", true, None, None),
        "denied",
    );
    let page = json!({"op":"message_page","session":hash("muted"),"channel":"general"});
    assert_eq!(port.send(page)["canManage"], false);

    let mut wrong = vec![];
    let mut works = vec![];
    for command in commands() {
        if matches!(
            command.access,
            Access::Public | Access::Gateway | Access::Proof | Access::SignOut
        ) || ["renew", "leave"].contains(&command.op)
        {
            continue;
        }
        let mut request = (command.example)();
        for (field, value) in [
            ("thread", &thread),
            ("attachment", &file),
            ("event", &event),
        ] {
            if request.get(field).is_some() {
                request[field] = value.clone();
            }
        }
        // Who is in a thread, and leaving it, is only about private ones.
        if command.op.starts_with("thread_") {
            request["thread"] = own.clone();
        }
        if command.op == "emoji_get" {
            request["emoji"] = emoji.clone();
        }
        if command.op == "sticker_get" {
            request["sticker"] = json!(sticker);
        }
        if command.op == "embed_picture" {
            request = message_embeds::picture_of("muted", linked, &small);
        }
        // The example asks for the archive.
        if command.op == "forum_list" {
            request = forum_list("muted", "help");
        }
        // The example asks for the right to post.
        if command.op == "channel_read" {
            request.as_object_mut().unwrap().remove("post");
        }
        if command.op == "discord_messages" {
            request = discord_history::page("muted", COMMUNITY, "general", 4);
        }
        if request.get("guild").is_some() {
            request["guild"] = discord_guild::request("muted", COMMUNITY)["guild"].clone();
        }
        // The command can remove an own reaction, and msg-1 was deleted above.
        if command.op == "react" {
            request["reacted"] = json!(false);
        }
        if matches!(command.op, "react" | "reactors") {
            request["message"] = json!("msg-2");
        }
        if command.op.starts_with("onboarding") && command.during_timeout {
            request["guild"] = json!(discord_guild::id(COMMUNITY));
        }
        request["session"] = json!(hash("muted"));
        let reply = port.send(request);
        // There are no questions here. `onboarding_answers.rs` has some.
        if command.op == "onboarding_answer" {
            assert_eq!(reply, json!({"ok":false,"error":"conflict"}));
            works.push(command.op);
            continue;
        }
        if command.op == "discord_messages" {
            let file_row = &reply["messages"][0]["attachments"][0];
            assert_eq!(file_row["intercord_id"], file);
            assert_eq!(
                file_row["url"],
                format!(
                    "{ORIGIN}/v1/communities/{COMMUNITY}/attachments/{}",
                    file.as_str().unwrap()
                )
            );
        }
        let expected = if command.during_timeout {
            works.push(command.op);
            reply["ok"] == true
        } else {
            reply == json!({"ok":false,"error":"denied"})
        };
        if !expected {
            wrong.push(format!("{} {reply}", command.op));
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");
    assert_eq!(works.len(), 36, "{works:?}");

    // The session renews, and they may leave. Coming back does not help.
    let mut renew = session("renew", "muted");
    renew["next"] = json!(hash("muted-next"));
    assert_eq!(port.send(renew)["active"], true);
    assert_eq!(port.send(session("leave", "muted-next"))["ok"], true);
    assert_eq!(port.send(proof(MUTED, "back", Some(2)))["revision"], 3);
    assert_read_only(&mut port, "back");
}

/// The timeout commits on one worker after the other has begun with the post and
/// read that there is none. `invites.rs` does the same with a new invite.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_timeout_that_starts_during_a_request_stops_it() {
    let fixture = Fixture::create();
    let (mut left, mut right) = start(&fixture);
    let own = left.send(say("muted"))["message"]["id"].clone();
    let edit = json!({"op":"message_edit","session":hash("muted"),"channel":"general",
        "message":own,"nonce":test_nonce(),"content":"changed"});
    let open = forum_post("muted", "help", &test_nonce(), "Title", &[], "Text");
    let kick_one = kick("muted", TARGET, 1, "kick");
    for (step, request) in [say("muted"), edit, open, kick_one].into_iter().enumerate() {
        let op = request["op"].clone();
        let reply = during(&fixture, "find", "role_config", &mut left, request, || {
            let timeout = apply_timeout("owner-2", MUTED, 1, 600, &format!("start-{step}"));
            assert_eq!(right.send(timeout)["ok"], true, "{op}");
        });
        assert_eq!(reply, json!({"ok":false,"error":"denied"}), "{op}");
        let end = json!({"op":"remove_timeout","session":hash("owner-2"),"target":MUTED,
            "target_generation":1,"request_id":format!("end-{step}")});
        assert_eq!(right.send(end)["ok"], true, "{op}");
    }
    assert_eq!(messages(&fixture), 1);
    // The member they tried to kick is still here.
    assert_eq!(left.send(session("auth", "target"))["active"], true);
    assert_eq!(left.send(say("muted"))["ok"], true);
}

/// The other way round: a request that waits until the timeout is over counts,
/// and one that read a running timeout is refused although it was just lifted.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_timeout_that_ends_during_a_request() {
    let fixture = Fixture::create();
    let (mut left, mut right) = start(&fixture);
    let brief = apply_timeout("owner-2", MUTED, 1, 2, "brief");
    assert_eq!(right.send(brief)["ok"], true);
    left.reject(say("muted"), "denied");
    let reply = during(
        &fixture,
        "find",
        "member_timeouts",
        &mut left,
        say("muted"),
        || {},
    );
    assert_eq!(reply["ok"], true, "{reply}");

    let long = apply_timeout("owner-2", MUTED, 1, 600, "long");
    assert_eq!(right.send(long)["ok"], true);
    let late = say("muted");
    let held = late.clone();
    let reply = during(&fixture, "find", "role_config", &mut left, held, || {
        let end = json!({"op":"remove_timeout","session":hash("owner-2"),"target":MUTED,
            "target_generation":1,"request_id":"end"});
        assert_eq!(right.send(end)["ok"], true);
    });
    assert_eq!(reply, json!({"ok":false,"error":"denied"}));
    assert_eq!(messages(&fixture), 1);
    // The same request, repeated on the same session.
    assert_eq!(left.send(late)["ok"], true);
}

/// A row that an older worker has written needs no upgrade.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_timeout_from_an_older_version_keeps_running() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds a timeout by hand");
    let (left, right) = start(&fixture);
    drop((left, right));
    let until = DateTime::now().timestamp_millis() + 600_000;
    fixture
        .database()
        .collection::<Document>("member_timeouts")
        .insert_one(
            doc! {"_id": member_key(MUTED), "generation": 1_i64, "until": until,
            "revision": 0_i64, "requestId": "from-before"},
        )
        .run()
        .checked();
    check(&fixture, true);
    let mut port = Port::start(&fixture);
    // A proof works once, so this sign-in has another one.
    assert_eq!(port.send(proof(MUTED, "muted-3", None))["active"], true);
    let head = port.send(session("directory", "muted-3"))["head"].clone();
    assert_eq!(head["timedOutUntil"], until);
    assert_read_only(&mut port, "muted-3");
    port.reject(
        json!({"op":"voice_admit","session":hash("muted-3"),"channel":"voice","seat":"listen"}),
        "denied",
    );
}
