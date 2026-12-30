//! Forum posts, replies, lifecycle and private threads.
use super::*;

fn legacy_post_hash(channel: &str, title: &str, tags: &[&str], content: &str) -> String {
    let mut tags: Vec<&str> = tags.to_vec();
    tags.sort();
    let request = json!({
        "channel": channel,
        "content": content,
        "tags": tags,
        "title": title
    });
    hex::encode(Sha256::digest(serde_json::to_vec(&request).unwrap()))
}

fn downgrade_forum_receipt(db: &Database, nonce: &str, legacy_hash: Option<String>) {
    let nonces = db.collection::<Document>("forum_nonces");
    let row = nonces
        .find_one(doc! {"_id.nonce": nonce})
        .run()
        .checked()
        .unwrap();
    let mut response: Value = serde_json::from_str(row.get_str("response").unwrap()).unwrap();
    response
        .get_mut("thread")
        .and_then(Value::as_object_mut)
        .expect("forum receipt thread")
        .remove("visibility");
    let mut set = doc! {"response": serde_json::to_string(&response).unwrap()};
    if let Some(hash) = legacy_hash {
        set.insert("hash", hash);
    }
    nonces
        .update_one(
            doc! {"_id": row.get_document("_id").unwrap().clone()},
            doc! {"$set": set},
        )
        .run()
        .checked();
}

fn forum_catalog_fixture() -> Value {
    let chapters = forum_tags(&[
        ("bug", "Bug", false, false),
        ("question", "Question", false, false),
        ("verified", "Verified", false, true),
    ]);
    json!({
        "op":"replace_channels","session":hash("forum-owner"),"revision":1,
        "channels":forum_channels("Read the guidelines before posting.", chapters)
    })
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn durable_forum_posts_replies_and_lifecycle() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let admin = format!("m_{}", "c".repeat(43));
    let mut port = Port::start(&fixture);
    let first_post_nonce = test_nonce();
    let reply_nonce = test_nonce();
    let owner_pin_nonce = test_nonce();
    assert!(port.send(proof(&owner, "forum-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "forum-member", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&admin, "forum-admin", Some(0)))["revision"] == 1);

    // Grant one ordinary member the administrator bit; the other stays an
    // ordinary member with the default @everyone send permission.
    let roles = json!({
        "op":"replace_roles","session":hash("forum-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"admin","name":"Admin","position":1,"color":null,"hoist":false,"permissions":"8"}
        ],
        "assignments":[{"member":admin,"generation":1,"roleIds":["admin"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));

    // Forum configuration is owner-only channel metadata.
    let editor = json!({
        "op":"replace_channels","session":hash("forum-member"),"revision":1,
        "channels":forum_channels("Member edited.", forum_tags(&[("bug","Bug",false,false)]))
    });
    port.reject(editor, "denied");
    assert_eq!(
        port.send(forum_catalog_fixture()),
        json!({"ok":true,"revision":2})
    );

    // The directory carries the forum metadata, keeps canSend false for the
    // parent, and never invents a synthetic latestMessageId for a forum.
    let directory = port.send(json!({"op":"channels","session":hash("forum-member")}));
    assert_eq!(directory["revision"], 2);
    let help = directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(help["type"], "forum");
    assert_eq!(help["canSend"], false);
    assert_eq!(help["canPost"], true);
    assert_eq!(help["canModerate"], false);
    assert!(help.get("latestMessageId").is_none());
    assert_eq!(
        help["forum"],
        json!({
            "guidelines":"Read the guidelines before posting.",
            "tags":[
                {"id":"bug","name":"Bug","required":false,"restricted":false},
                {"id":"question","name":"Question","required":false,"restricted":false},
                {"id":"verified","name":"Verified","required":false,"restricted":true}
            ]
        })
    );

    // Direct text-channel primitives reject forum parents; forum commands
    // reject text channels.
    let mut legacy = post("forum-member", "legacy");
    legacy["channel"] = json!("help");
    port.reject(legacy, "denied");
    port.reject(
        json!({"op":"history","session":hash("forum-member"),"channel":"help"}),
        "denied",
    );
    port.reject(
        json!({"op":"history_page","session":hash("forum-member"),"channel":"help"}),
        "denied",
    );
    port.reject(
        forum_post(
            "forum-member",
            "general",
            &test_nonce(),
            "Title",
            &[],
            "body",
        ),
        "denied",
    );

    // A member post atomically creates host-local thread/fmsg IDs plus the
    // starter, nonce, audit and outbox rows, consuming two fence slots.
    let first = port.send(forum_post(
        "forum-member",
        "help",
        &first_post_nonce,
        "How do I fix this?",
        &["bug"],
        "The bug details.",
    ));
    assert_eq!(first["ok"], true);
    assert_eq!(first["replay"], false);
    let t1 = first["thread"]["id"].as_str().unwrap().to_owned();
    let created = number(&first["thread"]["id"]);
    let starter = format!("fmsg-{}", created + 1);
    assert_eq!(first["thread"]["channelId"], "help");
    assert_eq!(first["thread"]["title"], "How do I fix this?");
    assert_eq!(first["thread"]["authorId"], member);
    assert_eq!(first["thread"]["tags"], json!(["bug"]));
    assert_eq!(first["thread"]["starterId"], starter);
    assert_eq!(first["thread"]["pinned"], false);
    assert_eq!(first["thread"]["locked"], false);
    assert_eq!(first["thread"]["archived"], false);
    assert_eq!(first["thread"]["visibility"], "public");
    assert_eq!(first["starter"]["id"], starter);
    assert_eq!(first["starter"]["authorId"], member);
    assert_eq!(first["starter"]["content"], "The bug details.");
    assert_eq!(first["thread"]["createdAt"], first["starter"]["createdAt"]);
    assert_eq!(counter_next(&fixture.database()), created + 1);
    let db = fixture.database();
    assert_counts(
        &db,
        &[
            ("forum_threads", 1),
            ("forum_messages", 1),
            ("forum_nonces", 1),
            ("outbox", 1),
        ],
    );
    let outbox = db
        .collection::<Document>("outbox")
        .find_one(doc! {"type":"forum_post_created"})
        .run()
        .checked()
        .unwrap();
    assert_eq!(outbox.get_i64("order"), Ok(created));
    assert_eq!(outbox.get_str("thread"), Ok(t1.as_str()));
    assert_eq!(outbox.get_str("channel"), Ok("help"));
    assert_eq!(outbox.get_str("actor"), Ok(member.as_str()));
    let audit = db
        .collection::<Document>("audit")
        .find_one(doc! {"event":"forum_post_created"})
        .run()
        .checked()
        .unwrap();
    assert_eq!(audit.get_str("starterId"), Ok(starter.as_str()));
    assert_eq!(audit.get_str("visibility"), Ok("public"));

    // Exact retry returns the same receipt without new writes or fence moves.
    let retry = port.send(forum_post(
        "forum-member",
        "help",
        &first_post_nonce,
        "How do I fix this?",
        &["bug"],
        "The bug details.",
    ));
    assert_eq!(retry["replay"], true);
    assert_eq!(retry["thread"], first["thread"]);
    assert_eq!(retry["starter"], first["starter"]);
    assert_eq!(counter_next(&fixture.database()), created + 1);
    assert_counts(
        &db,
        &[
            ("forum_threads", 1),
            ("forum_messages", 1),
            ("forum_nonces", 1),
            ("outbox", 1),
        ],
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &first_post_nonce,
            "Changed title",
            &["bug"],
            "The bug details.",
        ),
        "conflict",
    );

    // A reply bumps activity and its exact retry survives locking/archiving.
    let reply = port.send(forum_reply(
        "forum-member",
        &t1,
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(reply["replay"], false);
    let replied = number(&reply["message"]["id"]);
    assert!(replied > created + 1);
    assert_eq!(reply["message"]["authorId"], member);
    assert_eq!(reply["message"]["content"], "First reply.");
    assert_eq!(reply["thread"]["id"], t1);
    assert!(
        reply["thread"]["activityAt"].as_str().unwrap()
            >= first["thread"]["activityAt"].as_str().unwrap()
    );
    assert_eq!(counter_next(&fixture.database()), replied);
    let reply_retry = port.send(forum_reply(
        "forum-member",
        &t1,
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(reply_retry["replay"], true);
    assert_eq!(reply_retry["message"], reply["message"]);
    assert_eq!(counter_next(&fixture.database()), replied);
    port.reject(
        forum_reply("forum-member", &t1, &reply_nonce, "Changed reply."),
        "conflict",
    );

    let detail = port.send(forum_thread("forum-member", &t1));
    assert_eq!(detail["thread"]["id"], t1);
    assert_eq!(
        detail["messages"],
        json!([first["starter"], reply["message"]])
    );

    // Ordinary members cannot change lifecycle; the owner and an
    // administrator can. Locked and archived threads reject fresh replies.
    port.reject(
        forum_update("forum-member", &t1, &test_nonce(), Some(true), None, None),
        "denied",
    );
    let pinned = port.send(forum_update(
        "forum-owner",
        &t1,
        &owner_pin_nonce,
        Some(true),
        None,
        None,
    ));
    assert_eq!(pinned["replay"], false);
    assert_eq!(pinned["thread"]["pinned"], true);
    assert_eq!(counter_next(&fixture.database()), replied + 1);

    let archived = port.send(forum_update(
        "forum-admin",
        &t1,
        &test_nonce(),
        None,
        None,
        Some(true),
    ));
    assert_eq!(archived["thread"]["archived"], true);
    port.reject(
        forum_reply("forum-member", &t1, &test_nonce(), "Denied."),
        "denied",
    );
    let archived_replay = port.send(forum_reply(
        "forum-member",
        &t1,
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(archived_replay["replay"], true);
    let archived_list = port.send(forum_list("forum-member", "help"));
    assert!(archived_list["threads"].as_array().unwrap().is_empty());
    assert_eq!(
        port.send(forum_thread("forum-member", &t1))["messages"],
        json!([first["starter"], reply["message"]])
    );

    let locked = port.send(forum_update(
        "forum-owner",
        &t1,
        &test_nonce(),
        None,
        Some(true),
        Some(false),
    ));
    assert_eq!(locked["thread"]["archived"], false);
    assert_eq!(locked["thread"]["locked"], true);
    port.reject(
        forum_reply("forum-member", &t1, &test_nonce(), "Denied."),
        "denied",
    );
    let unlocked = port.send(forum_update(
        "forum-owner",
        &t1,
        &test_nonce(),
        None,
        Some(false),
        None,
    ));
    assert_eq!(unlocked["thread"]["locked"], false);
    assert_eq!(counter_next(&fixture.database()), replied + 4);
    let second_reply = port.send(forum_reply(
        "forum-member",
        &t1,
        &test_nonce(),
        "Second reply.",
    ));
    let again = number(&second_reply["message"]["id"]);
    assert!(again > replied + 4);
    assert_eq!(counter_next(&fixture.database()), again);

    // Owner-configured required and restricted tags are enforced, while an
    // administrator may use restricted tags.
    let required_tags = forum_tags(&[
        ("bug", "Bug", true, false),
        ("question", "Question", false, false),
        ("verified", "Verified", false, true),
    ]);
    assert_eq!(
        port.send(replace_channels(
            "forum-owner",
            2,
            forum_channels("Read the guidelines before posting.", required_tags),
        )),
        json!({"ok":true,"revision":3})
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &test_nonce(),
            "No tag",
            &[],
            "Body.",
        ),
        "invalid",
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &test_nonce(),
            "Restricted",
            &["bug", "verified"],
            "Body.",
        ),
        "denied",
    );
    port.reject(
        forum_post(
            "forum-member",
            "help",
            &test_nonce(),
            "Unknown",
            &["nope"],
            "Body.",
        ),
        "invalid",
    );
    let second = port.send(forum_post(
        "forum-member",
        "help",
        &test_nonce(),
        "Second post",
        &["bug"],
        "Second body.",
    ));
    let t2 = second["thread"]["id"].as_str().unwrap();
    let second_created = number(&second["thread"]["id"]);
    assert!(second_created > again);
    assert_eq!(number(&second["starter"]["id"]), second_created + 1);
    let admin_post = port.send(forum_post(
        "forum-admin",
        "help",
        &test_nonce(),
        "Admin post",
        &["bug", "verified"],
        "Admin body.",
    ));
    let last = number(&admin_post["starter"]["id"]);
    assert!(last > second_created + 2);
    assert_eq!(number(&admin_post["thread"]["id"]), last - 1);
    assert_eq!(admin_post["thread"]["tags"], json!(["bug", "verified"]));

    // Channel metadata survives a role replacement that only edits overwrites.
    let role_edit = json!({
        "op":"replace_roles","session":hash("forum-owner"),"revision":3,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"admin","name":"Admin","position":1,"color":null,"hoist":false,"permissions":"8"}
        ],
        "assignments":[{"member":admin,"generation":1,"roleIds":["admin"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(role_edit), json!({"ok":true,"revision":4}));
    let roles_view = port.send(json!({"op":"roles","session":hash("forum-owner")}));
    assert_eq!(roles_view["channels"][1]["type"], "forum");
    assert_eq!(
        roles_view["channels"][1]["forum"]["guidelines"],
        "Read the guidelines before posting."
    );

    // Exactly one audit and outbox row per successful forum operation, and
    // the counter fence reflects every accepted mutation.
    assert_eq!(counter_next(&fixture.database()), last);
    assert_counts(
        &db,
        &[
            ("forum_threads", 3),
            ("forum_messages", 5),
            ("forum_nonces", 9),
            ("outbox", 9),
        ],
    );
    for event in [
        "forum_post_created",
        "forum_reply_created",
        "forum_thread_updated",
    ] {
        let expected = match event {
            "forum_post_created" => 3,
            "forum_reply_created" => 2,
            _ => 4,
        };
        assert_eq!(
            db.collection::<Document>("outbox")
                .count_documents(doc! {"type":event})
                .run()
                .checked(),
            expected
        );
        assert_eq!(
            db.collection::<Document>("audit")
                .count_documents(doc! {"event":event})
                .run()
                .checked(),
            expected
        );
    }

    // Threads persisted before visibility was introduced remain public in
    // public listings and exact reads.
    db.collection::<Document>("forum_threads")
        .update_one(doc! {"_id.thread": t2}, doc! {"$unset": {"visibility": ""}})
        .run()
        .checked();
    let legacy_list = port.send(forum_list("forum-member", "help"));
    let legacy_item = legacy_list["threads"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["thread"]["id"] == t2)
        .expect("legacy public thread must remain listed");
    assert_eq!(legacy_item["thread"]["visibility"], "public");

    // Receipts persisted before visibility was introduced remain replayable
    // for exact public retries and expose the new public visibility field.
    db.collection::<Document>("forum_threads")
        .update_one(
            doc! {"_id.thread": &t1},
            doc! {"$unset": {"visibility": ""}},
        )
        .run()
        .checked();
    downgrade_forum_receipt(
        &db,
        &first_post_nonce,
        Some(legacy_post_hash(
            "help",
            "How do I fix this?",
            &["bug"],
            "The bug details.",
        )),
    );
    downgrade_forum_receipt(&db, &reply_nonce, None);
    downgrade_forum_receipt(&db, &owner_pin_nonce, None);
    let legacy_post = port.send(forum_post(
        "forum-member",
        "help",
        &first_post_nonce,
        "How do I fix this?",
        &["bug"],
        "The bug details.",
    ));
    assert_eq!(legacy_post["replay"], true);
    assert_eq!(legacy_post["thread"], first["thread"]);
    assert_eq!(legacy_post["starter"], first["starter"]);
    port.reject(
        forum_post_visibility(
            "forum-member",
            "help",
            &first_post_nonce,
            "How do I fix this?",
            &["bug"],
            "The bug details.",
            "private",
        ),
        "conflict",
    );
    let legacy_reply = port.send(forum_reply(
        "forum-member",
        &t1,
        &reply_nonce,
        "First reply.",
    ));
    assert_eq!(legacy_reply["replay"], true);
    assert_eq!(legacy_reply["thread"], reply["thread"]);
    assert_eq!(legacy_reply["message"], reply["message"]);
    let legacy_update = port.send(forum_update(
        "forum-owner",
        &t1,
        &owner_pin_nonce,
        Some(true),
        None,
        None,
    ));
    assert_eq!(legacy_update["replay"], true);
    assert_eq!(legacy_update["thread"], pinned["thread"]);
    assert_eq!(counter_next(&fixture.database()), last);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_moderators_with_moderate_members_can_use_restricted_tags_and_lifecycle() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let moderator = format!("m_{}", "d".repeat(43));
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "mod-owner"),
        (&member, "mod-member"),
        (&moderator, "mod-moderator"),
    ] {
        let joined = port.send(proof(id, seed, Some(0)));
        assert_eq!(joined["active"], true, "join {seed}: {joined}");
        assert_eq!(joined["revision"], 1);
    }

    // Discord MODERATE_MEMBERS is bit 40. A role name alone grants nothing,
    // and this role does not carry ADMINISTRATOR or owner authority.
    let roles = json!({
        "op":"replace_roles","session":hash("mod-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"mod","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"1099511627776"}
        ],
        "assignments":[{"member":moderator,"generation":1,"roleIds":["mod"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));

    let tags = forum_tags(&[
        ("bug", "Bug", true, false),
        ("verified", "Verified", false, true),
    ]);
    assert_eq!(
        port.send(replace_channels(
            "mod-owner",
            1,
            forum_channels("Read before posting.", tags),
        )),
        json!({"ok":true,"revision":2})
    );

    let moderator_directory = port.send(json!({
        "op":"channels","session":hash("mod-moderator")
    }));
    let moderator_help = moderator_directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(moderator_help["canPost"], true);
    assert_eq!(moderator_help["canModerate"], true);

    let member_directory = port.send(json!({
        "op":"channels","session":hash("mod-member")
    }));
    let member_help = member_directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(member_help["canModerate"], false);

    // An ordinary member still cannot select a restricted tag.
    port.reject(
        forum_post(
            "mod-member",
            "help",
            &test_nonce(),
            "Member post",
            &["bug", "verified"],
            "Body.",
        ),
        "denied",
    );

    // The MODERATE_MEMBERS role is sufficient for restricted tags and every
    // lifecycle flag the directory advertises as moderatable.
    let created = port.send(forum_post(
        "mod-moderator",
        "help",
        &test_nonce(),
        "Moderator post",
        &["bug", "verified"],
        "Moderator body.",
    ));
    assert_eq!(created["ok"], true);
    assert_eq!(created["thread"]["tags"], json!(["bug", "verified"]));
    let thread = created["thread"]["id"].as_str().unwrap().to_owned();
    let updated = port.send(forum_update(
        "mod-moderator",
        &thread,
        &test_nonce(),
        Some(true),
        Some(true),
        Some(true),
    ));
    assert_eq!(updated["ok"], true);
    assert_eq!(updated["thread"]["pinned"], true);
    assert_eq!(updated["thread"]["locked"], true);
    assert_eq!(updated["thread"]["archived"], true);
    let archived_list = port.send(forum_list_archived(
        "mod-moderator",
        "help",
        true,
        None,
        None,
    ));
    assert_eq!(archived_list["threads"][0]["thread"]["id"], thread);
    assert_eq!(archived_list["threads"][0]["thread"]["archived"], true);
    port.reject(
        forum_list_archived("mod-member", "help", true, None, None),
        "denied",
    );

    // The same non-moderator is still denied lifecycle changes.
    port.reject(
        forum_update(
            "mod-member",
            &thread,
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "denied",
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_private_threads_are_author_and_moderator_only() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let author = format!("m_{}", "b".repeat(43));
    let other = format!("m_{}", "c".repeat(43));
    let moderator = format!("m_{}", "d".repeat(43));
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "private-owner"),
        (&author, "private-author"),
        (&other, "private-other"),
        (&moderator, "private-moderator"),
    ] {
        assert_eq!(
            port.send(proof(id, seed, Some(0)))["revision"],
            1,
            "join {seed}"
        );
    }

    // Grant only MODERATE_MEMBERS (bit 40); role names grant nothing.
    let roles = json!({
        "op":"replace_roles","session":hash("private-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"mod","name":"Moderator","position":1,"color":null,"hoist":false,"permissions":"1099511627776"}
        ],
        "assignments":[{"member":moderator,"generation":1,"roleIds":["mod"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));
    let tags = forum_tags(&[("bug", "Bug", false, false), ("help", "Help", false, false)]);
    assert_eq!(
        port.send(replace_channels(
            "private-owner",
            1,
            forum_channels("Private thread guidelines.", tags),
        )),
        json!({"ok":true,"revision":2})
    );

    // An ordinary member may create a private thread. Its starter, thread,
    // nonce, audit and outbox rows commit together with the visibility field.
    let private_post = test_nonce();
    let created = port.send(forum_post_visibility(
        "private-author",
        "help",
        &private_post,
        "Private plan",
        &["bug"],
        "Only the author and moderators can read this.",
        "private",
    ));
    let t1 = created["thread"]["id"].as_str().unwrap().to_owned();
    let first = number(&created["thread"]["starterId"]);
    assert_eq!(first, number(&created["thread"]["id"]) + 1);
    assert_eq!(created["thread"]["visibility"], "private");
    let stored = fixture
        .database()
        .collection::<Document>("forum_threads")
        .find_one(doc! {"_id.thread": &t1})
        .run()
        .checked()
        .unwrap();
    assert_eq!(stored.get_str("visibility"), Ok("private"));
    assert_eq!(counter_next(&fixture.database()), first);

    // Exact retry returns the private receipt; changing visibility under the
    // same nonce conflicts and increments nothing.
    let retry = port.send(forum_post_visibility(
        "private-author",
        "help",
        &private_post,
        "Private plan",
        &["bug"],
        "Only the author and moderators can read this.",
        "private",
    ));
    assert_eq!(retry["replay"], true);
    assert_eq!(retry["thread"], created["thread"]);
    assert_eq!(retry["starter"], created["starter"]);
    port.reject(
        forum_post_visibility(
            "private-author",
            "help",
            &private_post,
            "Private plan",
            &["bug"],
            "Only the author and moderators can read this.",
            "public",
        ),
        "conflict",
    );
    assert_eq!(counter_next(&fixture.database()), first);

    // A second member owns a separate private thread. Public lists never
    // expose either one, and non-moderators only list their own private rows.
    let other_created = port.send(forum_post_visibility(
        "private-other",
        "help",
        &test_nonce(),
        "Other private plan",
        &["help"],
        "A separate private thread.",
        "private",
    ));
    let t2 = other_created["thread"]["id"].as_str().unwrap().to_owned();
    let second = number(&other_created["starter"]["id"]);
    assert!(second > first + 1);
    assert_eq!(other_created["thread"]["visibility"], "private");
    assert_eq!(counter_next(&fixture.database()), second);

    assert!(port.send(forum_list("private-author", "help"))["threads"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(port.send(forum_list("private-other", "help"))["threads"]
        .as_array()
        .unwrap()
        .is_empty());
    let author_private = port.send(forum_list_visibility(
        "private-author",
        "help",
        "private",
        None,
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&author_private), vec![t1.clone()]);
    assert_eq!(
        author_private["threads"][0]["thread"]["visibility"],
        "private"
    );
    let other_private = port.send(forum_list_visibility(
        "private-other",
        "help",
        "private",
        None,
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&other_private), vec![t2.clone()]);

    // Moderator private lists cover every private thread and paginate with
    // cursors bound to visibility and archived state.
    let first_page = port.send(forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        Some("created"),
        Some(1),
        None,
    ));
    assert_eq!(thread_ids(&first_page), vec![t2.clone()]);
    let private_cursor = first_page["nextCursor"].as_str().unwrap().to_owned();
    let second_page = port.send(forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        Some("created"),
        Some(1),
        Some(&private_cursor),
    ));
    assert_eq!(thread_ids(&second_page), vec![t1.clone()]);
    assert_eq!(second_page["nextCursor"], Value::Null);
    port.reject(
        forum_list_visibility(
            "private-moderator",
            "help",
            "public",
            None,
            Some("created"),
            Some(1),
            Some(&private_cursor),
        ),
        "invalid",
    );

    // Missing or private threads return not_found to other members while the
    // author and moderator retain read, reply and moderation access.
    port.reject(forum_thread("private-other", &t1), "not_found");
    port.reject(
        forum_reply("private-other", &t1, &test_nonce(), "Denied."),
        "not_found",
    );
    port.reject(
        forum_update("private-other", &t1, &test_nonce(), Some(true), None, None),
        "not_found",
    );
    let author_detail = port.send(forum_thread("private-author", &t1));
    assert_eq!(author_detail["thread"]["visibility"], "private");
    assert_eq!(author_detail["messages"][0], created["starter"]);
    let reply = port.send(forum_reply(
        "private-author",
        &t1,
        &test_nonce(),
        "Author follow-up.",
    ));
    assert_eq!(reply["thread"]["visibility"], "private");
    let replied = number(&reply["message"]["id"]);
    assert!(replied > second);
    let reply_audit = fixture
        .database()
        .collection::<Document>("audit")
        .find_one(doc! {"event": "forum_reply_created", "thread": &t1})
        .run()
        .checked()
        .unwrap();
    assert_eq!(reply_audit.get_str("visibility"), Ok("private"));
    let moderator_detail = port.send(forum_thread("private-moderator", &t1));
    assert_eq!(moderator_detail["thread"]["id"], t1);
    assert_eq!(moderator_detail["messages"].as_array().unwrap().len(), 2);

    // Malformed visibility commands fail closed without moving the fence.
    let mut invalid_list =
        forum_list_visibility("private-author", "help", "private", None, None, None, None);
    invalid_list["visibility"] = json!("secret");
    port.reject(invalid_list, "invalid");
    let mut invalid_post = forum_post("private-other", "help", &test_nonce(), "Bad", &[], "Body");
    invalid_post["visibility"] = json!(null);
    port.reject(invalid_post, "invalid");
    assert_eq!(counter_next(&fixture.database()), replied);

    // Archived private threads are discoverable only by moderators, remain
    // readable by their author by exact ID, and cannot cross list cursors.
    let moderated = port.send(forum_update(
        "private-moderator",
        &t1,
        &test_nonce(),
        Some(true),
        Some(true),
        Some(true),
    ));
    assert_eq!(moderated["thread"]["visibility"], "private");
    assert_eq!(moderated["thread"]["archived"], true);
    let update_outbox = fixture
        .database()
        .collection::<Document>("outbox")
        .find_one(doc! {"type": "forum_thread_updated", "thread": &t1})
        .run()
        .checked()
        .unwrap();
    assert_eq!(update_outbox.get_str("visibility"), Ok("private"));
    port.reject(
        forum_reply("private-author", &t1, &test_nonce(), "Denied."),
        "denied",
    );
    let mut author_archived =
        forum_list_visibility("private-author", "help", "private", None, None, None, None);
    author_archived["archived"] = json!(true);
    port.reject(author_archived, "denied");
    let mut archived_private = forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        None,
        None,
        None,
    );
    archived_private["archived"] = json!(true);
    let archived_private = port.send(archived_private);
    assert_eq!(thread_ids(&archived_private), vec![t1.clone()]);
    assert_eq!(
        archived_private["threads"][0]["thread"]["visibility"],
        "private"
    );
    assert_eq!(archived_private["threads"][0]["thread"]["archived"], true);
    let mut cross_cursor = forum_list_visibility(
        "private-moderator",
        "help",
        "private",
        None,
        Some("created"),
        Some(1),
        Some(&private_cursor),
    );
    cross_cursor["archived"] = json!(true);
    port.reject(cross_cursor, "invalid");
    assert_eq!(
        port.send(forum_thread("private-author", &t1))["thread"]["archived"],
        true
    );
    port.reject(forum_thread("private-other", &t1), "not_found");
    assert_eq!(counter_next(&fixture.database()), replied + 1);

    // Worker restart preserves visibility and the author/moderator boundary.
    drop(port);
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&author, "private-author-restart", None))["active"] == true);
    assert!(port.send(proof(&other, "private-other-restart", None))["active"] == true);
    assert!(port.send(proof(&moderator, "private-moderator-restart", None))["active"] == true);
    let recovered = port.send(forum_thread("private-author-restart", &t1));
    assert_eq!(recovered["thread"]["visibility"], "private");
    assert_eq!(recovered["messages"].as_array().unwrap().len(), 2);
    port.reject(forum_thread("private-other-restart", &t1), "not_found");
    let other_after_restart = port.send(forum_list_visibility(
        "private-other-restart",
        "help",
        "private",
        None,
        None,
        None,
        None,
    ));
    assert_eq!(thread_ids(&other_after_restart), vec![t2.clone()]);
    let mut archived_after_restart = forum_list_visibility(
        "private-moderator-restart",
        "help",
        "private",
        None,
        None,
        None,
        None,
    );
    archived_after_restart["archived"] = json!(true);
    assert_eq!(
        thread_ids(&port.send(archived_after_restart)),
        vec![t1.clone()]
    );
    assert_eq!(counter_next(&fixture.database()), replied + 1);
    assert_counts(
        &fixture.database(),
        &[
            ("forum_threads", 2),
            ("forum_messages", 3),
            ("forum_nonces", 4),
        ],
    );

    // A community moderator must still pass the parent channel checks. Even
    // when MODERATE_MEMBERS remains assigned, a channel overwrite denying view
    // blocks both private listings and direct thread updates.
    assert!(port.send(proof(&owner, "private-owner-restart", None))["active"] == true);
    let denied_tags = forum_tags(&[("bug", "Bug", false, false), ("help", "Help", false, false)]);
    let mut denied_channels = forum_channels("Private thread guidelines.", denied_tags);
    denied_channels[1]["overwrites"] = json!([{
        "type":"member","id":&moderator,"generation":1,"allow":"0","deny":"1024"
    }]);
    assert_eq!(
        port.send(replace_channels(
            "private-owner-restart",
            2,
            denied_channels
        )),
        json!({"ok":true,"revision":3})
    );
    port.reject(
        forum_list_visibility(
            "private-moderator-restart",
            "help",
            "private",
            None,
            None,
            None,
            None,
        ),
        "denied",
    );
    port.reject(
        forum_update(
            "private-moderator-restart",
            &t1,
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "not_found",
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn forum_restart_generation_and_binding_enforcement() {
    // These requests are repeated exactly later, so each keeps one nonce.
    let (restart_post, restart_reply, restart_pin) = (test_nonce(), test_nonce(), test_nonce());
    let mut fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let member = format!("m_{}", "b".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "forum-owner", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&member, "forum-member", Some(0)))["revision"] == 1);

    // Grant the member the administrator bit at generation 1.
    let roles = json!({
        "op":"replace_roles","session":hash("forum-owner"),"revision":0,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"},
            {"id":"admin","name":"Admin","position":1,"color":null,"hoist":false,"permissions":"8"}
        ],
        "assignments":[{"member":member,"generation":1,"roleIds":["admin"]}],
        "channels":[{"id":"general","overwrites":[]}]
    });
    assert_eq!(port.send(roles), json!({"ok":true,"revision":1}));
    let tags = forum_tags(&[("bug", "Bug", false, false)]);
    assert_eq!(
        port.send(replace_channels(
            "forum-owner",
            1,
            forum_channels("Persistence guidelines.", tags.clone())
        )),
        json!({"ok":true,"revision":2})
    );

    // Administrator status does not extend to owner-only channel metadata.
    port.reject(
        replace_channels(
            "forum-member",
            2,
            forum_channels("Administrator edited.", tags),
        ),
        "denied",
    );

    let created = port.send(forum_post(
        "forum-member",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    let t1 = created["thread"]["id"].as_str().unwrap().to_owned();
    assert_eq!(
        number(&created["starter"]["id"]),
        number(&created["thread"]["id"]) + 1
    );
    let reply = port.send(forum_reply(
        "forum-member",
        &t1,
        &restart_reply,
        "Persisted reply body.",
    ));
    let replied = number(&reply["message"]["id"]);
    assert!(replied > number(&created["starter"]["id"]));
    let pinned = port.send(forum_update(
        "forum-member",
        &t1,
        &restart_pin,
        Some(true),
        None,
        None,
    ));
    assert_eq!(pinned["thread"]["pinned"], true);
    assert_eq!(counter_next(&fixture.database()), replied + 1);
    let detail = port.send(forum_thread("forum-member", &t1));
    assert_eq!(
        detail["messages"],
        json!([created["starter"], reply["message"]])
    );

    // Worker replacement with MongoDB still running loses grants but not
    // durable forum state, nonces, audit/outbox rows, or the counter fence.
    drop(port);
    let mut port = Port::start(&fixture);
    port.reject(forum_thread("forum-member", &t1), "unauthorized");
    port.reject(forum_list("forum-member", "help"), "unauthorized");
    assert!(port.send(proof(&owner, "forum-owner-restart", None))["active"] == true);
    assert!(port.send(proof(&member, "forum-member-restart", None))["active"] == true);
    assert_eq!(port.send(forum_thread("forum-member-restart", &t1)), detail);
    let post_replay = port.send(forum_post(
        "forum-member-restart",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    assert_eq!(post_replay["replay"], true);
    assert_eq!(post_replay["thread"], created["thread"]);
    assert_eq!(post_replay["starter"], created["starter"]);
    let reply_replay = port.send(forum_reply(
        "forum-member-restart",
        &t1,
        &restart_reply,
        "Persisted reply body.",
    ));
    assert_eq!(reply_replay["replay"], true);
    assert_eq!(reply_replay["message"], reply["message"]);
    let pin_replay = port.send(forum_update(
        "forum-member-restart",
        &t1,
        &restart_pin,
        Some(true),
        None,
        None,
    ));
    assert_eq!(pin_replay["replay"], true);
    assert_eq!(pin_replay["thread"], pinned["thread"]);
    assert_eq!(counter_next(&fixture.database()), replied + 1);
    let fresh_reply = port.send(forum_reply(
        "forum-member-restart",
        &t1,
        &test_nonce(),
        "After worker restart.",
    ));
    let last = number(&fresh_reply["message"]["id"]);
    assert!(last > replied + 1);
    assert_eq!(counter_next(&fixture.database()), last);

    // A deliberate mongod crash and restart recovers the committed state.
    drop(port);
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    assert_counts(
        &db,
        &[
            ("forum_threads", 1),
            ("forum_messages", 3),
            ("forum_nonces", 4),
            ("outbox", 4),
        ],
    );
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&owner, "forum-owner-crash", None))["active"] == true);
    assert!(port.send(proof(&member, "forum-member-crash", None))["active"] == true);
    let recovered = port.send(forum_thread("forum-member-crash", &t1));
    assert_eq!(recovered["thread"]["pinned"], true);
    assert_eq!(recovered["messages"].as_array().unwrap().len(), 3);
    assert_eq!(recovered["messages"][0], created["starter"]);
    assert_eq!(recovered["messages"][1], reply["message"]);
    assert_eq!(recovered["messages"][2], fresh_reply["message"]);
    let crash_replay = port.send(forum_post(
        "forum-member-crash",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    assert_eq!(crash_replay["replay"], true);
    assert_eq!(crash_replay["thread"], created["thread"]);
    let directory = port.send(json!({"op":"channels","session":hash("forum-member-crash")}));
    let help = directory["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "help")
        .unwrap();
    assert_eq!(help["forum"]["guidelines"], "Persistence guidelines.");
    assert_eq!(help["canSend"], false);
    assert_eq!(help["canPost"], true);
    assert!(help.get("latestMessageId").is_none());
    assert_eq!(counter_next(&fixture.database()), last);

    // Departure advances the generation and revokes the old session. The
    // administrator role was bound to generation 1, so the rejoined member
    // is an ordinary member who can no longer perform lifecycle actions.
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("forum-member-crash")}))["ok"],
        true
    );
    port.reject(forum_list("forum-member-crash", "help"), "unauthorized");
    port.reject(forum_thread("forum-member-crash", &t1), "unauthorized");
    port.reject(
        forum_reply("forum-member-crash", &t1, &test_nonce(), "Denied."),
        "unauthorized",
    );
    port.reject(
        forum_update(
            "forum-member-crash",
            &t1,
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "unauthorized",
    );
    assert_eq!(
        port.send(proof(&member, "forum-member-departed", None)),
        json!({"ok":true,"active":false,"member":member,"revision":2})
    );
    assert!(port.send(proof(&member, "forum-member-rejoin", Some(2)))["revision"] == 3);
    port.reject(
        forum_update(
            "forum-member-rejoin",
            &t1,
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "denied",
    );
    assert_eq!(
        port.send(forum_thread("forum-member-rejoin", &t1))["messages"],
        recovered["messages"]
    );
    let rejoin_replay = port.send(forum_post(
        "forum-member-rejoin",
        "help",
        &restart_post,
        "Persisted post",
        &["bug"],
        "Persisted starter body.",
    ));
    assert_eq!(rejoin_replay["replay"], true);
    assert_eq!(rejoin_replay["thread"], created["thread"]);
    assert_eq!(counter_next(&fixture.database()), last);

    // A grant is not authority by itself: removing the persisted canonical
    // Discord binding invalidates reads, writes, lifecycle, and replay.
    db.collection::<Document>("members")
        .update_one(
            doc! {"_id": member_key(&member)},
            doc! {"$unset": {"discord_id": ""}},
        )
        .run()
        .checked();
    port.reject(forum_list("forum-member-rejoin", "help"), "unauthorized");
    port.reject(forum_thread("forum-member-rejoin", &t1), "unauthorized");
    port.reject(
        forum_reply("forum-member-rejoin", &t1, &test_nonce(), "Denied."),
        "unauthorized",
    );
    port.reject(
        forum_update(
            "forum-member-rejoin",
            &t1,
            &test_nonce(),
            Some(false),
            None,
            None,
        ),
        "unauthorized",
    );
    port.reject(
        forum_post(
            "forum-member-rejoin",
            "help",
            &restart_post,
            "Persisted post",
            &["bug"],
            "Persisted starter body.",
        ),
        "unauthorized",
    );
    assert!(port.send(proof(&member, "forum-member-restore", None))["active"] == true);
    assert_eq!(
        port.send(forum_thread("forum-member-rejoin", &t1))["thread"]["id"],
        t1
    );
}
