//! `intercord-mongo --verify` against a real server: a community with a row in
//! every collection is sound, also while it is in use, and each kind of damage
//! to it is found.
use super::{
    channel_commands::forget_the_limit,
    message_actions::{delete, edit, reply, say},
    two_communities::keep_proofs,
    *,
};
use intercord_storage_mongo::schema::collections;
use mongodb::bson::{Bson, RawDocumentBuf};
use std::{os::unix::fs::PermissionsExt, path::PathBuf, process::Output, sync::atomic};

const CONTENT: &str = "a private message";
/// The least that `--verify` needs.
pub const RIGHTS: &[&str] = &["find", "listCollections", "listIndexes"];

const DESCRIPTION: &str = "A community for classic games, hardware and high scores.";

/// Give an upload the ID that workers from before files had their own did.
fn name_by_content(db: &Database, file: &Value) -> Value {
    let file = file.as_str().unwrap();
    let uploads = db.collection::<Document>("attachments");
    let mut row = uploads
        .find_one_and_delete(doc! {"_id.attachment":file})
        .run()
        .checked()
        .unwrap();
    let old = format!("att-{}", row.get_str("sha256").unwrap());
    row.get_document_mut("_id")
        .unwrap()
        .insert("attachment", &old);
    uploads.insert_one(row).run().checked();
    let receipts = db.collection::<Document>("attachment_nonces");
    let renamed = receipts
        .update_one(doc! {"attachment":file}, doc! {"$set":{"attachment":&old}})
        .run()
        .checked();
    assert_eq!(renamed.modified_count, 1);
    old.into()
}

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

/// A community with a row in every collection, and with each way to change one.
/// Ann made it, Bob owns it now, Dan was kicked and Eve left. Frank is banned,
/// after his timeout was removed. Gus was banned and may join again.
pub fn populate(fixture: &Fixture) -> Port {
    let db = fixture.database();
    let [ann, bob, cara, dan, eve] = ['a', 'b', 'c', 'd', 'e'].map(member);
    let mut invite = key();
    let digest = Sha256::digest(b"an invite").to_vec();
    invite.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes: digest,
        },
    );
    db.collection::<Document>("invites")
        .insert_one(doc! {"_id":invite,"revoked":false,"remaining":2_i32,
        "expires":DateTime::now().timestamp_millis() + 3_600_000})
        .run()
        .checked();

    // The first upload is stored in the database, because this worker has no
    // directory for files. Its ID is as old as that.
    let mut without_files = command(fixture);
    without_files.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    let mut port = Port::spawn(without_files);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    send(proof(&ann, "early", Some(0)));
    let inline = attachment_upload(
        "early",
        "general",
        &test_nonce(),
        "a.txt",
        "text/plain",
        "YQ==",
    );
    let inline = send(inline)["attachment"]["id"].clone();
    let inline = name_by_content(&db, &inline);
    send(attachment_upload(
        "early",
        "general",
        &test_nonce(),
        "p.png",
        "image/png",
        &png(640, 480),
    ));
    drop(port);
    // An upload in a channel where nobody has posted yet.
    sound(fixture);

    let mut port = Port::start(fixture);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    send(proof(&ann, "ann", None));
    for (id, seed) in [(&bob, "bob"), (&dan, "dan"), (&eve, "eve")] {
        send(proof(id, seed, Some(0)));
    }
    let mut join = proof(&cara, "cara", Some(0));
    join["invite"] = json!(hash("an invite"));
    send(join);
    // A private thread of a text channel, while everybody may start one.
    let mut hidden = forum_post("bob", "general", &test_nonce(), "Private", &[], CONTENT);
    hidden["visibility"] = json!("private");
    let hidden = send(hidden)["thread"]["id"].clone();
    // Eve leaves, joins again and leaves.
    send(json!({"op":"leave","session":hash("eve")}));
    send(proof(&eve, "eve-2", Some(2)));
    send(json!({"op":"leave","session":hash("eve-2")}));

    let tags = || forum_tags(&[("bug", "Bug", false, false)]);
    let mut catalog = forum_channels("Read first.", tags());
    catalog.as_array_mut().unwrap().push(json!({
        "id":"old","name":"old","type":"text","parentId":null,"position":2,
        "topic":null,"slowmode":0,"overwrites":[]}));
    send(replace_channels("ann", 0, catalog));
    let mut old = post("bob", CONTENT);
    old["channel"] = json!("old");
    send(old);
    send(replace_channels(
        "ann",
        1,
        forum_channels("Read first.", tags()),
    ));
    send(role_replace(
        "ann",
        2,
        json!([{"member":bob,"generation":1,"roleIds":["writer"]},
               {"member":dan,"generation":1,"roleIds":["writer"]},
               {"member":cara,"generation":1,"roleIds":["writer"]}]),
        json!([]),
    ));

    // The same file twice.
    let file = attachment_upload(
        "bob",
        "general",
        &test_nonce(),
        "b.txt",
        "text/plain",
        "aGVsbG8=",
    );
    let file = send(file)["attachment"]["id"].clone();
    let mut scoped = attachment_upload(
        "cara",
        "general",
        &test_nonce(),
        "c.txt",
        "text/plain",
        "aGVsbG8=",
    );
    scoped["scoped"] = json!(true);
    send(scoped);
    let source = send(post("ann", CONTENT))["message"]["id"].clone();
    send(super::text_threads::start(
        "ann",
        "general",
        &test_nonce(),
        source.as_str(),
    ));
    for (seed, file) in [("bob", file), ("ann", inline)] {
        let mut with_file = post(seed, "");
        with_file["nonce"] = json!(test_nonce());
        with_file["attachments"] = json!([file]);
        send(with_file);
    }

    // Two polls: bob and cara vote in both, once for two answers, and one ends.
    for (multiple, choices) in [(false, [&[1][..], &[2]]), (true, [&[1, 3], &[3]])] {
        let mut asked = super::polls::poll("ann", "general", &test_nonce(), &["a", "b", "c"]);
        asked["multiple"] = json!(multiple);
        let message = send(asked)["message"]["id"].as_str().unwrap().to_owned();
        for (seed, answers) in ["bob", "cara"].into_iter().zip(choices) {
            send(super::polls::vote(seed, &message, answers));
        }
        if multiple {
            send(super::polls::end("ann", &message));
        }
    }

    // A message with a card, whose change left no receipt.
    let link = "https://one.example/a";
    let linked = send(say("ann", "general", "v8", link))["message"]["id"].clone();
    let picture = message_embeds::picture();
    let linked = linked.as_str().unwrap();
    send(message_embeds::pictured("ann", linked, link, &picture));
    // The last change in this channel is one that left a receipt.
    let last = send(say("ann", "general", "v9", "A draft"))["message"]["id"].clone();
    send(edit(
        "ann",
        "general",
        last.as_str().unwrap(),
        "v10",
        "A text",
    ));

    let thread = send(forum_post(
        "ann",
        "help",
        &test_nonce(),
        "A bug",
        &["bug"],
        CONTENT,
    ));
    let thread = thread["thread"]["id"].as_str().unwrap().to_owned();
    send(forum_reply("bob", &thread, &test_nonce(), CONTENT));
    send(forum_reply("cara", &thread, &test_nonce(), CONTENT));
    send(forum_update(
        "ann",
        &thread,
        &test_nonce(),
        Some(true),
        None,
        None,
    ));
    send(forum_update(
        "ann",
        &thread,
        &test_nonce(),
        None,
        Some(true),
        None,
    ));
    send(forum_post_visibility(
        "bob",
        "help",
        &test_nonce(),
        "Private",
        &["bug"],
        CONTENT,
        "private",
    ));

    // The owner brings a guest into the private thread and closes invitations.
    send(
        json!({"op":"thread_member","session":hash("ann"),"thread":hidden,"member":cara,
        "generation":1,"present":true,"request_id":"guest"}),
    );
    send(
        json!({"op":"forum_update","session":hash("ann"),"thread":hidden,"invitable":false,
        "nonce":test_nonce()}),
    );
    let hidden = hidden.as_str().unwrap();
    send(forum_reply("ann", hidden, &test_nonce(), CONTENT));

    // One channel is deleted. In the other one, messages are answered, edited
    // and deleted, by their author and by the owner.
    let create = |name: &str| {
        json!({"op":"create_channel","session":hash("ann"),"name":name,"type":"text",
        "parent":null,"request_id":name})
    };
    let gone = send(create("gone"))["channel"].clone();
    let webhook = |channel: &str, name: &str| {
        json!({"op":"webhook_create","session":hash("ann"),"channel":channel,"name":name,
        "request_id":name})
    };
    // It goes with its channel.
    send(webhook(gone.as_str().unwrap(), "Short"));
    send(
        json!({"op":"delete_channel","session":hash("ann"),"channel":gone,"name":"gone",
        "request_id":"delete-gone"}),
    );
    let news = send(create("news"))["channel"].as_str().unwrap().to_owned();
    send(say("bob", &news, "v1", CONTENT));
    let mut answer = reply("cara", &news, "v2", CONTENT, "msg-1");
    answer["mentionAuthor"] = json!(true);
    send(answer);
    let edited = format!("an edited message for <@{}>", canonical(&cara));
    send(edit("bob", &news, "msg-1", "v3", &edited));
    let draft = attachment_upload(
        "bob",
        &news,
        &test_nonce(),
        "d.txt",
        "text/plain",
        "aGVsbG8=",
    );
    let mut with_file = say("bob", &news, "v4", "");
    with_file["attachments"] = json!([send(draft)["attachment"]["id"]]);
    send(with_file);
    send(delete("bob", &news, "msg-3", "v5"));
    send(say("cara", &news, "v6", CONTENT));
    // Reactions: three members' on one message, some that the owner takes away,
    // and a request that finds nothing. Another one goes with its message.
    let react = |seed: &str, message: &str, emoji: &str| {
        json!({"op":"react","session":hash(seed),"channel":news,"message":message,
        "emoji":emoji,"reacted":true})
    };
    for (seed, emoji) in [("ann", "👍"), ("bob", "👍"), ("cara", "👍"), ("ann", "🎉")] {
        send(react(seed, "msg-2", emoji));
    }
    send(react("ann", "msg-4", "👍"));
    for (nonce, emoji) in [("w1", "👍"), ("w2", "👍"), ("w3", "🎉")] {
        send(
            json!({"op":"reactions_remove","session":hash("ann"),"channel":news,"message":"msg-2",
            "nonce":super::message_actions::named(nonce),"emoji":emoji,"member":cara}),
        );
    }
    // Two pins stay, one of them after it was taken away. One goes with its message.
    let pin = |message: &str, pinned: bool| json!({"op":"pin","session":hash("ann"),"channel":news,"message":message,"pinned":pinned});
    for message in ["msg-1", "msg-2", "msg-4"] {
        send(pin(message, true));
    }
    send(pin("msg-2", false));
    send(pin("msg-2", true));
    send(delete("ann", &news, "msg-4", "v7"));
    send(
        json!({"op":"mark_read","session":hash("bob"),"revision":0,"marks":[
        {"channel":news,"message":"msg-2","unread":false},
        {"channel":"general","message":"msg-1","unread":true}]}),
    );
    for (revision, from, to) in [(0, "Games", "Arcade"), (1, "Arcade", "Games")] {
        send(
            json!({"op":"update_settings","session":hash("ann"),"revision":revision,
            "from":{"name":format!("Retro {from}"),"description":DESCRIPTION,"direct":true},
            "name":format!("Retro {to}"),"description":DESCRIPTION,"direct":true,"request_id":to}),
        );
    }

    for (from, to) in [(None, "first"), (Some("first"), "second")] {
        send(super::community_icon::set("ann", from, Some(to), to));
        send(super::community_banner::set("ann", from, Some(to), to));
    }

    // One emoji is renamed, and another one is removed.
    let picture = super::custom_emoji::still("one");
    let add = |name: &str| super::custom_emoji::add("ann", name, &picture, name);
    let kept = send(add("kept"))["emoji"].clone();
    let gone = send(add("gone"))["emoji"].clone();
    for request in [
        super::custom_emoji::rename("ann", kept.as_str().unwrap(), "kept", "named", "e-1"),
        super::custom_emoji::remove("ann", gone.as_str().unwrap(), "e-2"),
    ] {
        send(request);
    }

    // The same for stickers.
    use super::stickers::{self, cat, remove, update};
    let kept = send(stickers::add("ann", cat(), &picture, "s-1"))["sticker"].clone();
    let gone = send(stickers::add("ann", cat(), &picture, "s-2"))["sticker"].clone();
    let dog = json!({"name":"Dog","tags":"dog","description":null});
    send(update("ann", kept.as_str().unwrap(), cat(), dog, "s-3"));
    // Two messages with both of them, before one is removed.
    for (nonce, text) in [("s1", ""), ("s2", "Look")] {
        let mut post = say("bob", &news, nonce, text);
        post["stickers"] = json!([kept, gone]);
        send(post);
    }
    send(remove("ann", gone.as_str().unwrap(), "s-4"));

    let mut named = proof(&bob, "bob-named", None);
    named["profile"] = json!({"username":"bob.b","global_name":"Bob the Builder"});
    send(named);

    // One role is made and renamed, and another one is deleted.
    let helper = send(role_create("ann", "Helper", "1"))["role"].clone();
    send(role_update("ann", &helper, json!({"name":"Guide"}), "2"));
    let other = send(role_create("ann", "Other", "3"))["role"].clone();
    // One gets a picture and then an emoji. The other one's goes with its role.
    for (role, from, to, request) in [
        (&helper, None, "guide", "8"),
        (&helper, Some("guide"), "🎉", "9"),
        (&other, None, "other", "10"),
    ] {
        let role = role["id"].as_str().unwrap();
        send(super::role_icons::set("ann", role, from, Some(to), request));
    }
    send(role_delete("ann", &other, "4"));

    // The roles change places, and Cara gets one of them and loses it again.
    let order = |from: [&str; 2], to: [&str; 2], request: &str| json!({"op":"role_move","session":hash("ann"),"request_id":request,"from":from,"to":to});
    let guide = helper["id"].as_str().unwrap();
    send(order(["writer", guide], [guide, "writer"], "5"));
    for (give, request) in [(true, "6"), (false, "7")] {
        send(
            json!({"op":"member_role","session":hash("ann"),"request_id":request,"member":cara,
            "generation":1,"role":guide,"give":give}),
        );
    }

    // Two saves of the rules for automatic moderation. A message is refused below.
    for (revision, word) in [(0, "bad"), (1, "worse")] {
        let rules = json!([super::automod::words(&[word])]);
        send(super::automod::save("ann", revision, word, rules));
    }

    // Two webhooks stay, one of them with another name and channel. One is
    // deleted.
    send(webhook("general", "Builds"));
    let moved = send(webhook("general", "Alerts"))["webhook"].clone();
    send(
        json!({"op":"webhook_update","session":hash("ann"),"webhook":moved,"request_id":"moved",
        "changes":{"name":{"from":"Alerts","to":"Alarms"},"channel":{"from":"general","to":news}}}),
    );
    let ended = send(webhook("general", "Ended"))["webhook"].clone();
    send(json!({"op":"webhook_delete","session":hash("ann"),"webhook":ended,"request_id":"ended"}));

    // A bot that stays, and one that was removed.
    let dice = send(bots::create("ann", "Dice", &["general"]))["bot"].clone();
    send(bots::on("bot_renew", "ann", dice.as_str().unwrap()));
    let ended = send(bots::create("ann", "Ended", &["general", &news]))["bot"].clone();
    send(bots::on("bot_delete", "ann", ended.as_str().unwrap()));

    // An event that somebody changed and two look forward to, and one that was cancelled.
    let party = scheduled_events::outside("Party", DateTime::now().timestamp_millis() + 86_400_000);
    let event = send(scheduled_events::create("ann", &party, "event-1"))["event"].clone();
    let event = event.as_str().unwrap();
    let gone = send(scheduled_events::create("ann", &party, "event-2"))["event"].clone();
    let gone = gone.as_str().unwrap();
    let mut later = party.clone();
    later["end"] = json!(party["end"].as_i64().unwrap() + 1);
    for request in [
        scheduled_events::update("ann", event, (1, "scheduled"), &later, "event-3"),
        scheduled_events::interest("bob", event, true),
        scheduled_events::interest("cara", event, true),
        scheduled_events::update("ann", gone, (1, "cancelled"), &party, "event-4"),
    ] {
        send(request);
    }

    // Questions for new members that were saved twice, and what Bob answered.
    send(super::onboarding::draft(
        "ann",
        COMMUNITY,
        "draft-1",
        &["general"],
    ));
    send(super::onboarding::draft("ann", COMMUNITY, "draft-2", &[]));
    super::onboarding_answers::keep(&db, COMMUNITY, &bob);

    // One invite that works, and one that was revoked.
    for request in ["keep", "drop"] {
        send(
            json!({"op":"invite_create","session":hash("ann"),"digest":hash(request),
            "max_age":3600,"max_uses":2,"request_id":request}),
        );
    }
    let revoked = db.collection::<Document>("audit");
    let revoked = revoked
        .find_one(doc! {"event":"invite_created","_id.request":"drop"})
        .run()
        .checked()
        .unwrap();
    send(
        json!({"op":"invite_revoke","session":hash("ann"),"invite":revoked.get_str("invite").unwrap(),
        "request_id":"revoke"}),
    );

    send(apply_timeout("ann", &dan, 1, 3600, "first"));
    send(apply_timeout("ann", &dan, 1, 7200, "second"));
    send(kick("ann", &dan, 1, "kick"));
    let [frank, gus] = ['f', 'g'].map(member);
    for (id, seed) in [(&frank, "frank"), (&gus, "gus")] {
        send(proof(id, seed, Some(0)));
    }
    send(apply_timeout("ann", &frank, 1, 3600, "third"));
    send(
        json!({"op":"remove_timeout","session":hash("ann"),"target":frank,"target_generation":1,
        "request_id":"calm"}),
    );
    let ban = |op: &str, target: &str, request: &str| json!({"op":op,"session":hash("ann"),"target":target,"reason":"spam","request_id":request});
    send(ban("ban", &frank, "ban-1"));
    send(ban("ban", &gus, "ban-2"));
    send(ban("unban", &gus, "unban"));
    for seed in ["bob", "cara"] {
        send(json!({"op":"consent_ownership","session":hash(seed),"revision":0}));
    }
    send(
        json!({"op":"transfer_ownership","session":hash("ann"),"target":bob,
        "target_generation":1,"revision":0,"request_id":"handover"}),
    );
    port.reject(say("cara", &news, "v8", "Worse!"), "blocked");
    keep_proofs(&db);
    port
}

fn role_create(seed: &str, name: &str, request: &str) -> Value {
    json!({"op":"role_create","session":hash(seed),"request_id":request,"name":name,"color":null,
        "hoist":false,"permissions":"1024"})
}

/// Change these fields of a role as the worker showed it.
fn role_update(seed: &str, role: &Value, to: Value, request: &str) -> Value {
    let from: serde_json::Map<_, _> = to
        .as_object()
        .unwrap()
        .keys()
        .map(|field| (field.clone(), role[field].clone()))
        .collect();
    json!({"op":"role_update","session":hash(seed),"request_id":request,"role":role["id"],
        "from":from,"to":to})
}

fn role_delete(seed: &str, role: &Value, request: &str) -> Value {
    json!({"op":"role_delete","session":hash(seed),"request_id":request,"role":role["id"]})
}

fn verify(fixture: &Fixture) -> Output {
    command(fixture).arg("--verify").output().unwrap()
}

#[track_caller]
fn sound(fixture: &Fixture) -> String {
    let output = verify(fixture);
    let report = String::from_utf8(output.stdout).unwrap();
    let errors = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.code(), Some(0), "{report}{errors}");
    assert!(report.ends_with("No problems found.\n") && errors.is_empty());
    report
}

/// The check finds this problem, and prints nothing about whose data it is.
#[track_caller]
fn damaged(fixture: &Fixture, problem: &str) {
    let output = verify(fixture);
    let report = String::from_utf8(output.stdout).unwrap();
    assert!(output.stderr.is_empty());
    assert_eq!(
        output.status.code(),
        Some(1),
        "expected {problem}\n{report}"
    );
    assert!(
        report.contains(&format!("PROBLEM {problem}")),
        "expected {problem}\n{report}"
    );
    assert!(!report.contains("No problems"));
    for private in [
        "m_a", "m_b", "m_c", "m_d", "m_e", "m_f", "m_g", "spam", "Builder", CONTENT, "general",
        "news", "Retro", ".txt", "0194",
    ] {
        assert!(!report.contains(private), "{report}");
    }
}

/// The check could not say anything.
#[track_caller]
fn unchecked(output: Output, reason: &str) {
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let errors = String::from_utf8(output.stderr).unwrap();
    assert!(errors.contains(reason), "{errors}");
    assert!(errors.ends_with("\nThe community was not checked.\n"));
}

/// Change some rows, look for the problem, and put every row back.
#[track_caller]
fn spoil(
    fixture: &Fixture,
    db: &Database,
    name: &str,
    problem: &str,
    change: impl Fn(&mut Vec<Document>),
) {
    let rows = db.collection::<Document>(name);
    let read = || {
        rows.find(doc! {})
            .sort(doc! {"_id":1})
            .run()
            .checked()
            .map(|r| r.checked())
    };
    let before: Vec<_> = read().collect();
    let mut after = before.clone();
    change(&mut after);
    // Documents are equal in any order of their fields, but their text is not.
    let changed = format!("{after:?}") != format!("{before:?}");
    assert!(changed, "{problem}: nothing changed");
    let store = |list: &Vec<Document>| {
        rows.delete_many(doc! {}).run().checked();
        if !list.is_empty() {
            rows.insert_many(list).run().checked();
        }
    };
    store(&after);
    damaged(fixture, problem);
    store(&before);
}

/// The same for each matching row on its own.
#[track_caller]
pub fn spoil_each(
    fixture: &Fixture,
    db: &Database,
    name: &str,
    problem: &str,
    matching: impl Fn(&Document) -> bool,
    change: impl Fn(&mut Document),
) {
    let rows = db.collection::<Document>(name);
    let rows = rows.find(doc! {}).sort(doc! {"_id":1}).run().checked();
    let rows = rows.map(|row| row.checked()).enumerate();
    let places: Vec<_> = rows.filter(|(_, row)| matching(row)).collect();
    assert!(!places.is_empty(), "{problem}: no row matches");
    for (place, _) in places {
        spoil(fixture, db, name, problem, |rows| change(&mut rows[place]));
    }
}

fn files(fixture: &Fixture) -> Vec<PathBuf> {
    let mut files: Vec<_> = fs::read_dir(fixture.dir.join("objects"))
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect();
    files.sort();
    files
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_in_use_is_sound() {
    let fixture = Fixture::empty(&[]);
    unchecked(verify(&fixture), "This community does not exist.");
    assert!(fixture.open(COMMUNITY, "Retro Games"));
    // Nobody has joined yet.
    assert!(sound(&fixture).starts_with("Checked 13 rows and 0 attachment files."));
    let mut port = populate(&fixture);
    let db = fixture.database();
    for collection in collections() {
        assert!(
            db.collection::<Document>(collection.name)
                .find_one(doc! {})
                .run()
                .checked()
                .is_some(),
            "no row in {}",
            collection.name
        );
    }

    // It reads and writes nothing else, and needs only the right to read.
    let before = init::contents(&db);
    let objects: Vec<_> = files(&fixture)
        .iter()
        .map(|f| fs::read(f).unwrap())
        .collect();
    fixture.grant(Some(RIGHTS));
    let report = sound(&fixture);
    assert!(report.contains("and 1 attachment files."), "{report}");
    fixture.grant(None);
    assert!(init::contents(&db) == before);
    assert!(
        objects
            == files(&fixture)
                .iter()
                .map(|f| fs::read(f).unwrap())
                .collect::<Vec<_>>()
    );

    // Another community in the same database is not part of it.
    let other = "0194ad36-298f-7b7a-aee5-a860e50fef99";
    assert!(fixture.open(other, "Other"));
    db.collection::<Document>("policies")
        .update_one(doc! {"_id.community":other}, doc! {"$set":{"joins":"x"}})
        .run()
        .checked();
    assert_eq!(sound(&fixture), report);

    // Every write is seen whole or not at all, also beside two workers.
    let done = atomic::AtomicBool::new(false);
    let mut other = Port::start(&fixture);
    assert_eq!(other.send(proof(&member('c'), "cara-2", None))["ok"], true);
    let written = std::thread::scope(|scope| {
        scope.spawn(|| {
            while !done.load(atomic::Ordering::Relaxed) {
                let mut message = post("cara-2", CONTENT);
                message["nonce"] = json!(test_nonce());
                let reply = other.send(message);
                assert!(reply["ok"] == true || reply["error"] == "rate_limited");
                let Some(id) = reply["message"]["id"].as_str() else {
                    continue;
                };
                for (round, change) in [
                    edit("cara-2", "general", id, "", "an edited message"),
                    json!({"op":"mark_read","session":hash("cara-2"),"revision":0,
                        "marks":[{"channel":"general","message":id,"unread":false}]}),
                    delete("cara-2", "general", id, ""),
                ]
                .into_iter()
                .enumerate()
                {
                    let mut change = change;
                    if round != 1 {
                        change["nonce"] = json!(test_nonce());
                    }
                    let reply = other.send(change);
                    assert!(
                        reply["ok"] == true || reply["error"] == "rate_limited",
                        "{reply}"
                    );
                }
            }
        });
        let writer = scope.spawn(|| {
            let (mut written, mut generation) = (0, 4);
            while !done.load(atomic::Ordering::Relaxed) {
                let seed = test_nonce();
                let thread = forum_post("bob", "help", &seed, "New", &["bug"], CONTENT);
                // Joining and leaving has no limit, unlike posting.
                written += u32::from(port.send(thread)["ok"] == true);
                assert_eq!(
                    port.send(proof(&member('e'), &seed, Some(generation)))["ok"],
                    true
                );
                assert_eq!(
                    port.send(json!({"op":"leave","session":hash(&seed)}))["ok"],
                    true
                );
                generation += 2;
            }
            written
        });
        for _ in 0..15 {
            sound(&fixture);
        }
        done.store(true, atomic::Ordering::Relaxed);
        writer.join().unwrap()
    });
    assert!(written > 0);
    sound(&fixture);
    drop(other);

    // Forum numbers may also be as large as Discord's IDs, with gaps.
    let counter = db.collection::<Document>("chat_counters");
    let large = doc! {"$set":{"next":1_500_000_000_000_000_000_i64}};
    let changed = counter.update_one(doc! {"_id":key()}, large).run();
    assert_eq!(changed.checked().modified_count, 1);
    let mut port = Port::start(&fixture);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    // Neither has used up a limit above.
    send(proof(&member('c'), "cara-3", None));
    send(proof(&member('b'), "bob-3", None));
    let new = forum_post("cara-3", "help", &test_nonce(), "Later", &["bug"], CONTENT);
    let thread = send(new)["thread"]["id"].as_str().unwrap().to_owned();
    let number: i64 = thread.strip_prefix("thread-").unwrap().parse().unwrap();
    assert!(number > 1_500_000_000_000_000_000, "{thread}");
    send(forum_reply("cara-3", &thread, &test_nonce(), CONTENT));
    let mut message = post("bob-3", CONTENT);
    message["nonce"] = json!(test_nonce());
    send(message);
    sound(&fixture);

    // The counter no longer counts, so only its number tells that a message is
    // gone together with its receipt.
    let lose = |name: &str, field: &str| {
        let rows = db.collection::<Document>(name);
        let place = doc! {"_id.channel":"general", field:2_i64};
        let found = rows.find(place.clone()).run().checked();
        let found: Vec<_> = found.map(Checked::checked).collect();
        assert_eq!(found.len(), 1);
        rows.delete_many(place).run().checked();
        found
    };
    let (message, receipt) = (lose("messages", "_id.seq"), lose("nonces", "seq"));
    damaged(
        &fixture,
        "messages: channels with a gap between messages: 1",
    );
    for (name, rows) in [("messages", message), ("nonces", receipt)] {
        db.collection::<Document>(name)
            .insert_many(rows)
            .run()
            .checked();
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn each_kind_of_damage_is_found() {
    let mut fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    drop(populate(&fixture));
    let db = fixture.database();
    sound(&fixture);

    // A row that the worker cannot read, and a collection that lost its rows.
    // Nothing else records proofs, consents or unused invites.
    for collection in collections().iter().map(|collection| collection.name) {
        // Later versions may add fields to a finished upgrade. See below.
        if collection == "upgrades" {
            continue;
        }
        let unreadable = format!("{collection}: rows that the worker cannot read: 1\n");
        spoil(&fixture, &db, collection, &unreadable, |rows| {
            rows[0].insert("extra", 1);
        });
        let unrecorded = [
            "attachment_dimensions",
            "audit_log",
            "bot_tokens",
            "community_banners",
            "community_icons",
            "invites",
            "member_profiles",
            "message_limits",
            "message_mentions",
            "message_search",
            "message_stickers",
            "onboarding_answers",
            "ownership_consents",
            "private_audit_log",
            "proofs",
            "reaction_limits",
            "read_states",
            "role_icons",
            "sign_ins",
            // The host can fetch the page again.
            "message_embeds",
        ];
        // Reactions come and go, so nothing says that all of them are lost.
        // The word index is made anew from the messages.
        let derived = ["message_reactions", "message_search"];
        if !unrecorded.contains(&collection) && !derived.contains(&collection) {
            spoil(&fixture, &db, collection, "", |rows| rows.clear());
        }
        // The same for one row, whichever it is.
        let count = db
            .collection::<Document>(collection)
            .count_documents(doc! {})
            .run()
            .checked();
        let rows = db.collection::<Document>(collection);
        for row in 0..count {
            let found = rows
                .find_one(doc! {})
                .sort(doc! {"_id":1})
                .skip(row)
                .run()
                .checked();
            // A departure can change the roles without an audit row, so a lost
            // one cannot be told apart. An invite that is gone was also used up
            // or expired, if nothing says that it was revoked.
            let found = found.unwrap();
            // A transfer may have no receipt, and an upload in the database can
            // be older than upload receipts.
            let inline = format!("att-{}", hash("a"));
            if unrecorded.contains(&collection)
                || found.get_str("event") == Ok("roles")
                || found.get_str("event") == Ok("ownership_transfer_receipt")
                || found.get_str("event") == Ok("invite_revoked")
                || found.get_str("event") == Ok("settings_changed")
                || found.get_str("event") == Ok("channel_changed")
                || found.get_str("event") == Ok("role_changed")
                // A bot's new token.
                || found.get_str("action") == Ok("renewed")
                // This webhook went with its channel.
                || found.get_document("_id").unwrap().get_str("request") == Ok("Short")
                || found.get_str("event") == Ok("member_role_changed")
                // A picture that was replaced since. Losing its row is a note.
                || found.get_str("event") == Ok("icon_changed") && found.is_null("before")
                || found.get_str("event") == Ok("banner_changed") && found.is_null("before")
                || found.get_str("event") == Ok("role_icon_changed") && found.is_null("before")
                // Only the message counter showed these, before forum numbers
                // followed the clock.
                || found.get_str("event") == Ok("reactions_removed")
                || found.get_str("kind") == Ok("reactions")
                // A file that was withdrawn is in no message.
                || found.get_bool("revoked") == Ok(true)
                || found.get_str("attachment") == Ok(&inline)
            {
                continue;
            }
            spoil(&fixture, &db, collection, "", |rows| {
                rows.remove(row as usize);
            });
        }
    }

    let set = |field: &'static str, value: Bson| {
        move |rows: &mut Vec<Document>| {
            rows[0].insert(field, value.clone());
        }
    };
    let ann = member('a');
    let in_general =
        |row: &Document| row.get_document("_id").unwrap().get_str("channel") == Ok("general");
    for (collection, problem, field, value) in [
        (
            "audit_log",
            "audit_log: actions that this version does not know: 1",
            "action",
            99.into(),
        ),
        (
            "audit_log",
            "audit_log: rows that the worker cannot read: 1",
            "createdAt",
            DateTime::from_millis(0).into(),
        ),
        (
            "policies",
            "audit: joins or bans that are missing",
            "joins",
            99_i64.into(),
        ),
        (
            "policies",
            "policies: a join count lower",
            "joins",
            1_i64.into(),
        ),
        (
            "chat_counters",
            "chat_counters: a counter lower",
            "next",
            3_i64.into(),
        ),
        // More than the rows, but the next forum number would be one in use.
        (
            "chat_counters",
            "chat_counters: a counter lower",
            "next",
            1_000_i64.into(),
        ),
        (
            "ownership",
            "ownership: an owner who is not the last",
            "member",
            ann.into(),
        ),
        (
            "ownership",
            "ownership: an owner who is not an active",
            "generation",
            2_i64.into(),
        ),
        (
            "ownership",
            "ownership: an owner older",
            "revision",
            0_i64.into(),
        ),
        (
            "ownership",
            "audit: ownership transfers",
            "revision",
            2_i64.into(),
        ),
        (
            "ownership_consents",
            "ownership_consents: consents newer",
            "revision",
            9_i64.into(),
        ),
        (
            "ownership_consents",
            "ownership_consents: consents of someone",
            "generation",
            3_i64.into(),
        ),
        (
            "role_config",
            "role_config: a revision older",
            "revision",
            1_i64.into(),
        ),
        (
            "role_config",
            "role_config: roles or channels",
            "roles",
            Bson::Array(vec![]),
        ),
        (
            "member_timeouts",
            "member_timeouts: timeouts that differ",
            "until",
            9_i64.into(),
        ),
        (
            "messages",
            "messages: messages that differ",
            "content",
            "changed".into(),
        ),
        (
            "messages",
            "messages: rows that the worker",
            "bucket",
            1_i64.into(),
        ),
        (
            "nonces",
            "messages: messages that differ",
            "hash",
            hash("x").into(),
        ),
        (
            "nonces",
            "nonces: messages with two receipts",
            "seq",
            0_i64.into(),
        ),
        (
            "forum_threads",
            "forum_threads: threads with replies",
            "revision",
            9_i64.into(),
        ),
        (
            "forum_threads",
            "forum_threads: threads in an unknown",
            "channel",
            "gone".into(),
        ),
        (
            "attachments",
            "attachments: files whose content",
            "data",
            "Yg==".into(),
        ),
        (
            "attachment_nonces",
            "attachments: uploads that differ",
            "hash",
            hash("x").into(),
        ),
        (
            "audit",
            "audit: events that this version",
            "event",
            "new".into(),
        ),
        (
            "outbox",
            "outbox: events that this version",
            "type",
            "new".into(),
        ),
        (
            "outbox",
            "outbox: forum writes that differ",
            "actor",
            member('c').into(),
        ),
    ] {
        match (collection, field) {
            // The inline upload, whichever place it has.
            ("attachments", _) => spoil(&fixture, &db, collection, problem, |rows| {
                let row = rows
                    .iter_mut()
                    .find(|row| row.contains_key("data"))
                    .unwrap();
                row.insert(field, value.clone());
            }),
            // Two receipts for one message.
            ("nonces", "seq") => spoil(&fixture, &db, collection, problem, |rows| {
                let mut copy = rows.iter().find(|row| in_general(row)).unwrap().clone();
                let mut id = copy.get_document("_id").unwrap().clone();
                id.insert("nonce", "another");
                copy.insert("_id", id);
                rows.push(copy);
            }),
            // Messages there were never edited or deleted.
            ("messages" | "nonces", _) => spoil(&fixture, &db, collection, problem, |rows| {
                let row = rows.iter_mut().find(|row| in_general(row)).unwrap();
                row.insert(field, value.clone());
            }),
            _ => spoil(&fixture, &db, collection, problem, set(field, value)),
        }
    }
    // Rows of someone or something that is gone.
    spoil(&fixture, &db, "members", "members: members older", |rows| {
        let eve = rows
            .iter_mut()
            .find(|row| row.get_i64("generation") == Ok(4))
            .unwrap();
        eve.insert("generation", 2_i64);
    });
    spoil(
        &fixture,
        &db,
        "members",
        "members: members whose last",
        |rows| {
            let eve = rows
                .iter_mut()
                .find(|row| row.get_i64("generation") == Ok(4))
                .unwrap();
            eve.insert("active", true);
            eve.insert("receipt", doc! {"previous":3_i64,"direct":true});
        },
    );
    spoil(
        &fixture,
        &db,
        "members",
        "messages: messages of an unknown",
        |rows| {
            rows.retain(|row| {
                row.get_document("_id").unwrap().get_str("member") != Ok(&member('b'))
            });
        },
    );
    spoil(
        &fixture,
        &db,
        "channel_tombstones",
        "messages: messages in an unknown",
        Vec::clear,
    );
    spoil(
        &fixture,
        &db,
        "channel_tombstones",
        "channel_tombstones: removed channels",
        |rows| {
            let mut id = key();
            id.insert("channel", "general");
            rows.push(doc! {"_id":id,"revision":1_i64});
        },
    );
    spoil(
        &fixture,
        &db,
        "forum_messages",
        "forum_messages: replies",
        |rows| {
            rows.retain(|row| row.get_bool("starter") == Ok(true));
        },
    );
    spoil(
        &fixture,
        &db,
        "forum_messages",
        "forum_messages: messages that differ",
        |rows| {
            rows[0].insert("author", member('c'));
        },
    );

    // What upgrades did. The worker refuses to start as well.
    let upgrades = db.collection::<Document>("upgrades");
    let steps = upgrades.find(doc! {}).run().checked();
    let mut steps: Vec<_> = steps.map(Checked::checked).collect();
    let finished = steps.remove(0);
    let change = |row: Option<Document>| {
        upgrades.delete_many(doc! {}).run().checked();
        if let Some(row) = row {
            upgrades.insert_one(row).run().checked();
            upgrades.insert_many(&steps).run().checked();
        }
        verify(&fixture)
    };
    let output = change(None);
    assert_eq!(output.status.code(), Some(2));
    let report = String::from_utf8(output.stdout).unwrap();
    assert!(
        report.contains("NOT CHECKED upgrades: what --upgrade changes")
            && !report.contains("PROBLEM"),
        "{report}"
    );
    let mut newer = finished.clone();
    newer.insert("oldestWorker", 99);
    unchecked(change(Some(newer)), "A newer version has upgraded");
    let mut broken = finished.clone();
    broken.insert("oldestWorker", "1");
    assert_eq!(change(Some(broken)).status.code(), Some(1));
    damaged(&fixture, "upgrades: rows that the worker cannot read: 1");
    let mut later = finished.clone();
    later.insert("note", "new");
    change(Some(later));
    sound(&fixture);
    change(Some(finished));

    // Files.
    let [file] = &files(&fixture)[..] else {
        panic!("expected one file");
    };
    let bytes = fs::read(file).unwrap();
    let mode = |mode| fs::set_permissions(file, fs::Permissions::from_mode(mode)).unwrap();
    fs::remove_file(file).unwrap();
    damaged(&fixture, "attachments: files that are missing: 1");
    for content in [&b"hellp"[..], b"hell", b""] {
        fs::write(file, content).unwrap();
        mode(0o600);
        damaged(
            &fixture,
            "attachments: files that are damaged or not private: 1",
        );
    }
    fs::write(file, &bytes).unwrap();
    mode(0o644);
    damaged(
        &fixture,
        "attachments: files that are damaged or not private: 1",
    );
    mode(0o600);
    let stray = file.with_file_name(
        file.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .replace("-2", "-3"),
    );
    fs::write(&stray, "stray").unwrap();
    assert!(sound(&fixture).contains("Note attachments: files without an upload"));
    fs::remove_file(&stray).unwrap();
    // An upload during the check has a file, but no row in the snapshot.
    let report = fixture.during(
        "listIndexes",
        || sound(&fixture),
        || fs::write(&stray, "new").unwrap(),
    );
    assert!(!report.contains("without an upload"), "{report}");
    fs::remove_file(stray).unwrap();
    let mut blind = command(&fixture);
    blind
        .env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR")
        .arg("--verify");
    let blind = blind.output().unwrap();
    assert_eq!(blind.status.code(), Some(2));
    let report = String::from_utf8(blind.stdout).unwrap();
    assert!(
        report.contains("NOT CHECKED attachments: files, because") && !report.contains("PROBLEM"),
        "{report}"
    );
    assert!(String::from_utf8(blind.stderr)
        .unwrap()
        .contains("not checked completely"));

    // Collections and indexes.
    let mut id = key();
    id.insert("poll", "p1");
    let unknown = db.collection::<Document>("stickers");
    unknown
        .insert_many([
            doc! {"_id":{"origin":"https://other.test","community":COMMUNITY,"poll":"p1"}},
            doc! {"_id":{"scope":{"origin":ORIGIN,"community":"other"},"poll":"p1"}},
        ])
        .run()
        .checked();
    sound(&fixture);
    // It can also name its community in another way, or not in its key.
    for row in [
        doc! {"_id":id},
        doc! {"_id":{"poll":"p1","of":key()}},
        doc! {"_id":"p1"},
        doc! {"community":COMMUNITY},
    ] {
        let added = unknown.insert_one(row).run().checked().inserted_id;
        damaged(&fixture, "other collections: collections that this version");
        unknown.delete_one(doc! {"_id":added}).run().checked();
    }
    unknown.drop().run().checked();
    fixture.rename("invites", "kept");
    damaged(&fixture, "invites: the collection is missing");
    fixture.rename("kept", "invites");
    let indexes = |name: &str| {
        let rows = db.collection::<Document>(name);
        let names = rows.list_index_names().run().checked();
        rows.drop_index(names.last().unwrap()).run().checked();
    };
    indexes("messages");
    assert!(sound(&fixture).contains("Note messages: an index that saves time is missing: 1"));
    indexes("audit");
    damaged(&fixture, "audit: a needed index is missing or wrong: 1");

    // Nothing to say.
    let mut cmd = command(&fixture);
    unchecked(
        cmd.args(["--verify", "now"]).output().unwrap(),
        "takes no arguments",
    );
    let unknown = command(&fixture).arg("--verfy").output().unwrap();
    assert_eq!(unknown.status.code(), Some(2));
    assert!(unknown.stdout.is_empty());
    let errors = String::from_utf8(unknown.stderr).unwrap();
    assert!(errors.starts_with("Unknown command.\nUsage: "), "{errors}");
    // MongoDB forgot the moment that the check reads, between two collections.
    fixture.fail_commands(
        doc! {"skip":5},
        doc! {"failCommands":["find"],"errorCode":239},
    );
    unchecked(
        verify(&fixture),
        "minSnapshotHistoryWindowInSeconds: 600 })",
    );
    fixture.fail_commands("off", doc! {});
    let mut cmd = command(&fixture);
    cmd.env("INTERCORD_ORIGIN", "http://intercord.test")
        .arg("--verify");
    unchecked(cmd.output().unwrap(), "INTERCORD_ORIGIN");
    fixture.grant(Some(&["listCollections", "listIndexes"]));
    unchecked(verify(&fixture), "lacks a right");
    fixture.grant(None);
    fixture.stop();
    unchecked(verify(&fixture), "The community was not checked.");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn changed_details_are_found() {
    let fixture = Fixture::create();
    drop(populate(&fixture));
    let db = fixture.database();
    let each = |name: &str,
                problem: &str,
                matching: &dyn Fn(&Document) -> bool,
                change: &dyn Fn(&mut Document)| {
        spoil_each(&fixture, &db, name, problem, matching, change);
    };
    let all = |_: &Document| true;
    let set = |field: &'static str, value: Bson| {
        move |row: &mut Document| {
            row.insert(field, value.clone());
        }
    };
    let set_key = |field: &'static str, value: &str| {
        let value = value.to_owned();
        move |row: &mut Document| {
            let key = row.get_document_mut("_id").unwrap();
            key.insert(field, value.clone());
        }
    };
    let flip = |field: &'static str| {
        move |row: &mut Document| {
            let value = row.get_bool(field).unwrap();
            row.insert(field, !value);
        }
    };
    let later = |field: &'static str| {
        move |row: &mut Document| {
            let time = row.get_datetime(field).unwrap().timestamp_millis();
            row.insert(field, DateTime::from_millis(time + 1));
        }
    };
    let event = |name: &'static str| {
        move |row: &Document| row.get_str("event").or(row.get_str("type")) == Ok(name)
    };
    let operation = |name: &'static str| {
        move |row: &Document| row.get_document("_id").unwrap().get_str("operation") == Ok(name)
    };

    // The fields of a key have one order. The first two name the community.
    for collection in [
        "attachment_nonces",
        "audit",
        "forum_messages",
        "forum_nonces",
        "message_changes",
        "message_limits",
        "message_mentions",
        "message_pins",
        "message_reactions",
        "message_search",
        "messages",
        "nonces",
        "outbox",
        "poll_votes",
        "polls",
    ] {
        let problem = format!("{collection}: rows that the worker cannot read: 1");
        let long = |row: &Document| row.get_document("_id").unwrap().len() > 3;
        each(collection, &problem, &long, &|row| {
            let key = row.get_document("_id").unwrap().clone();
            let mut fields: Vec<_> = key.into_iter().collect();
            fields[2..].reverse();
            row.insert("_id", Document::from_iter(fields));
        });
    }

    let source = db
        .collection::<Document>("thread_sources")
        .find_one(doc! {})
        .run()
        .checked()
        .unwrap();
    let key = source.get_document("_id").unwrap();
    spoil(
        &fixture,
        &db,
        "messages",
        "thread_sources: source links without their thread or message",
        |rows| {
            rows.retain(|row| row.get_document("_id") != Ok(key));
        },
    );

    // Forum text, and threads. Bob's thread is private.
    let text = "forum_messages: messages that differ from their receipt";
    each("forum_messages", text, &all, &set("content", "x".into()));
    each("forum_messages", text, &all, &later("createdAt"));
    let thread = "forum_threads: threads that differ from their receipts";
    let forum = |row: &Document| !row.contains_key("source");
    each("forum_threads", thread, &all, &set("title", "x".into()));
    each(
        "forum_threads",
        thread,
        &forum,
        &set("tags", Bson::Array(vec![])),
    );
    each("forum_threads", thread, &forum, &|row| {
        let private = row.get_str("visibility") == Ok("private");
        row.insert("visibility", if private { "public" } else { "private" });
    });
    for field in ["pinned", "locked", "archived"] {
        let problem = "forum_threads: threads that differ from their last update";
        each("forum_threads", problem, &forum, &flip(field));
        let updated = event("forum_thread_updated");
        for name in ["audit", "outbox"] {
            let problem = "outbox: forum writes that differ from the audit history";
            each(name, problem, &updated, &flip(field));
        }
    }
    let activity = "forum_threads: threads with replies or updates missing";
    each("forum_threads", activity, &all, &later("activityAt"));
    // Each kind of row that is gone, and whoever wrote the others.
    let starter = |row: &Document| row.get_bool("starter") == Ok(true);
    let of_forum = |row: &Document| {
        row.get_str("event")
            .is_ok_and(|event| event.starts_with("forum_"))
    };
    let posted = |row: &Document| !operation("update")(row);
    let bobs =
        |row: &Document| row.get_document("_id").unwrap().get_str("member") == Ok(&member('b'));
    for (name, problem, lost) in [
        (
            "forum_messages",
            "forum_messages: first messages that are missing: 4",
            &starter as &dyn Fn(&Document) -> bool,
        ),
        (
            "forum_threads",
            "forum_threads: threads that are missing",
            &all,
        ),
        ("audit", "audit: forum writes that are missing", &of_forum),
        ("outbox", "outbox: forum writes that are missing", &all),
        (
            "forum_nonces",
            "forum_nonces: forum writes without a receipt",
            &posted,
        ),
        (
            "members",
            "forum_threads: threads of an unknown member: 2",
            &bobs,
        ),
        (
            "members",
            "forum_messages: messages of an unknown member",
            &bobs,
        ),
    ] {
        spoil(&fixture, &db, name, problem, |rows| {
            rows.retain(|row| !lost(row))
        });
    }
    // Threads that are gone with all their messages are still in the history.
    let messages = db.collection::<Document>("forum_messages");
    let found = messages.find(doc! {}).run().checked();
    let kept: Vec<_> = found.map(Checked::checked).collect();
    messages.delete_many(doc! {}).run().checked();
    let missing = "forum_threads: threads that are missing";
    spoil(&fixture, &db, "forum_threads", missing, Vec::clear);
    messages.insert_many(kept).run().checked();
    let author = "forum_messages: messages that differ from their thread: 1";
    each(
        "forum_messages",
        author,
        &starter,
        &set("author", member('c').into()),
    );

    // Forum receipts, audit rows and outbox rows.
    let request = "forum_nonces: receipts that differ from their request";
    each(
        "forum_nonces",
        request,
        &all,
        &set("hash", hash("x").into()),
    );
    let unreadable = "forum_nonces: rows that the worker cannot read";
    each(
        "forum_nonces",
        unreadable,
        &all,
        &set_key("target", "thread-9"),
    );
    let update = "forum_nonces: updates that differ from their receipt";
    for (name, problem) in [
        ("post", unreadable),
        ("reply", unreadable),
        ("update", update),
    ] {
        let author = set_key("author", &member('e'));
        each("forum_nonces", problem, &operation(name), &author);
    }
    for (name, problem) in [
        ("post", "forum_nonces: forum writes with two receipts"),
        ("reply", "forum_nonces: forum writes with two receipts"),
        ("update", update),
    ] {
        spoil(&fixture, &db, "forum_nonces", problem, |rows| {
            let mut copy = rows
                .iter()
                .find(|row| operation(name)(row))
                .unwrap()
                .clone();
            set_key("nonce", "another")(&mut copy);
            rows.push(copy);
        });
    }
    for name in ["audit", "outbox"] {
        for event in [
            event("forum_post_created"),
            event("forum_reply_created"),
            event("forum_thread_updated"),
        ] {
            let problem = format!("{name}: forum writes that differ from their thread");
            each(name, &problem, &event, &set("channel", "gone".into()));
            each(name, &problem, &event, &|row| {
                let private = row.get_str("visibility") == Ok("private");
                row.insert("visibility", if private { "public" } else { "private" });
            });
        }
    }
    for name in ["audit", "outbox"] {
        for event in [event("forum_post_created"), event("forum_reply_created")] {
            let problem = format!("{name}: forum writes that differ from their thread");
            each(name, &problem, &event, &set("actor", member('e').into()));
        }
    }
    let unreadable = "outbox: rows that the worker cannot read";
    for name in ["forum_post_created", "forum_reply_created"] {
        each(
            "outbox",
            unreadable,
            &event(name),
            &set("order", 99_i64.into()),
        );
    }
    let reply = event("forum_reply_created");
    each(
        "outbox",
        unreadable,
        &reply,
        &set("messageId", "fmsg-99".into()),
    );

    // Uploads: two in files, one of them with an ID of its own.
    let whole = |row: &Document| row.contains_key("filename");
    let waiting = ["c.txt", "p.png"];
    let posted =
        |row: &Document| whole(row) && !waiting.contains(&row.get_str("filename").unwrap());
    let shown = "attachments: uploads that differ from their message";
    each("attachments", shown, &posted, &set("filename", "x".into()));
    each(
        "attachments",
        shown,
        &posted,
        &set("author", member('c').into()),
    );
    let author = "attachments: uploads of an unknown member";
    each(
        "attachments",
        author,
        &whole,
        &set("author", member('z').into()),
    );
    let channel = "attachments: uploads in an unknown channel";
    each(
        "attachments",
        channel,
        &whole,
        &set("channel", "gone".into()),
    );
    let receipt = "attachments: uploads that differ from their receipt";
    each(
        "attachments",
        receipt,
        &whole,
        &set("contentType", "text/html".into()),
    );
    each(
        "attachments",
        receipt,
        &whole,
        &set("nonce", "another".into()),
    );
    each(
        "attachment_nonces",
        receipt,
        &all,
        &set("hash", hash("x").into()),
    );
    each(
        "attachment_nonces",
        receipt,
        &all,
        &set_key("nonce", "another"),
    );
    let own = |row: &Document| row.get_str("filename") == Ok("c.txt");
    let uploads = db.collection::<Document>("attachments");
    let kept = uploads.find_one(doc! {"filename":"c.txt"}).run().checked();
    let kept = kept.unwrap();
    let id = kept.get_document("_id").unwrap().clone();
    let (old, new) = (
        id.get_str("attachment").unwrap().to_owned(),
        format!("att-{}", hash("x")),
    );
    assert!(own(&kept));
    let mut moved = kept.clone();
    set_key("attachment", &new)(&mut moved);
    uploads.insert_one(&moved).run().checked();
    uploads.delete_one(doc! {"_id":&id}).run().checked();
    each(
        "attachment_nonces",
        receipt,
        &|row| row.get_str("attachment") == Ok(&old),
        &set("attachment", new.clone().into()),
    );
    let moved = moved.get_document("_id").unwrap();
    uploads.delete_one(doc! {"_id":moved}).run().checked();
    uploads.insert_one(&kept).run().checked();

    // Messages, members and moderation.
    let differs = "messages: messages that differ from their receipt";
    let described = |row: &Document| row.contains_key("hash") && row.contains_key("bucket");
    each("nonces", differs, &described, &set("bucket", 1_i64.into()));
    let live = |row: &Document| row.contains_key("author");
    each("messages", differs, &live, &|row| {
        row.insert("createdAt", DateTime::from_millis(86_400_000));
        row.insert("bucket", 1_i64);
    });
    changed_messages(&fixture, &db);
    changed_settings(&fixture, &db);
    changed_events(&fixture, &db);
    changed_onboarding(&fixture, &db);
    let role = event("role_changed");
    let unreadable = "audit: rows that the worker cannot read: 1";
    for (field, value) in [
        ("intent", Bson::from("x")),
        ("actor", "x".into()),
        ("before", 1.into()),
        ("after", doc! {"id":"x"}.into()),
        ("extra", 1.into()),
    ] {
        each("audit", unreadable, &role, &set(field, value));
    }
    for action in ["created", "updated", "deleted"] {
        let others = |row: &Document| {
            role(row) && ![Ok(action), Ok("moved")].contains(&row.get_str("action"))
        };
        each("audit", unreadable, &others, &set("action", action.into()));
    }
    // A later version may do more with roles.
    let unknown = "audit: events that this version does not know: 1";
    let moved = |row: &Document| row.get_str("action") == Ok("moved");
    for ids in [
        vec!["writer"],
        vec!["writer", "writer"],
        vec!["writer", "everyone"],
    ] {
        each("audit", unreadable, &moved, &set("after", ids.into()));
    }
    let assigned = event("member_role_changed");
    for (field, value) in [
        ("held", Bson::from(1)),
        ("role", "everyone".into()),
        ("generation", 2_i64.into()),
        ("member", member('b').into()),
    ] {
        each("audit", unreadable, &assigned, &|row| {
            let after = row.get_document_mut("after").unwrap();
            after.insert(field, value.clone());
        });
    }
    each("audit", unknown, &assigned, &set("action", "lent".into()));
    let gone = "audit: actions by or on someone who was not a member, or still was one";
    each("audit", gone, &assigned, &|row| {
        for field in ["before", "after"] {
            let state = row.get_document_mut(field).unwrap();
            state.insert("generation", 2_i64);
        }
    });
    each("audit", unknown, &role, &set("action", "merged".into()));
    let missing = "audit: timeouts that are missing";
    each("audit", missing, &|row| row.contains_key("until"), &|row| {
        let revision = row.get_i64("revision").unwrap();
        row.insert("revision", revision + 5);
    });
    spoil(&fixture, &db, "audit", missing, |rows| {
        rows.retain(|row| !row.contains_key("until") || row.get_i64("revision") != Ok(0));
    });
    let transfer = event("ownership_transfer_receipt");
    let differs = "audit: transfer receipts that differ from their transfer";
    each(
        "audit",
        differs,
        &transfer,
        &set("targetGeneration", 2_i64.into()),
    );
    each(
        "audit",
        differs,
        &transfer,
        &set("expectedRevision", 1_i64.into()),
    );
    each(
        "audit",
        differs,
        &transfer,
        &set("actor", member('c').into()),
    );
    spoil(
        &fixture,
        &db,
        "audit",
        "audit: ownership transfers with two",
        |rows| {
            let mut copy = rows.iter().find(|row| transfer(row)).unwrap().clone();
            set_key("request", "another")(&mut copy);
            rows.push(copy);
        },
    );
    let made = |row: &Document| row.contains_key("maxUses");
    let differs = "invites: invites that differ from the audit history";
    each("invites", differs, &made, &set("maxUses", 9_i32.into()));
    each(
        "invites",
        differs,
        &made,
        &set("inviter", member('b').into()),
    );
    each("invites", differs, &made, &set("expires", 9_i64.into()));
    let created = event("invite_created");
    each("invites", differs, &made, &later("createdAt"));
    let ended = event("invite_revoked");
    let unreadable = "audit: rows that the worker cannot read: 1";
    for (field, value) in [
        ("invite", Bson::from("x")),
        ("actor", "x".into()),
        ("actorGeneration", 0_i64.into()),
        ("maxAge", 1_i64.into()),
        ("maxUses", 0_i32.into()),
    ] {
        each("audit", unreadable, &created, &set(field, value));
    }
    for (field, value) in [("invite", "x"), ("actor", "x"), ("inviter", "x")] {
        each("audit", unreadable, &ended, &set(field, value.into()));
    }
    let posted = event("forum_post_created");
    each("audit", unreadable, &posted, &set("starterId", "x".into()));
    let unmade = "audit: new invites that are missing";
    spoil(&fixture, &db, "audit", unmade, |rows| {
        rows.retain(|row| !created(row))
    });
    // An invite from before it was revoked, and one whose maker has left.
    let back = "invites: invites that were revoked or replaced";
    let revoked = db.collection::<Document>("audit");
    let revoked = revoked.find_one(doc! {"event":"invite_revoked"}).run();
    let revoked = revoked
        .checked()
        .unwrap()
        .get_str("invite")
        .unwrap()
        .to_owned();
    each("invites", back, &made, &set("id", revoked.into()));
    let gone = "invites: invites of someone who has left";
    let kept = |row: &Document| {
        created(row) && row.get_document("_id").unwrap().get_str("request") == Ok("keep")
    };
    each("audit", gone, &kept, &set("actorGeneration", 9_i64.into()));
    // Webhooks, compared with the requests that changed them.
    {
        let differs = "webhooks: webhooks that differ from the audit history: 1";
        each("webhooks", differs, &all, &set("name", "Other".into()));
        each("webhooks", differs, &all, &set("channel", "help".into()));
        // The list would send people to the tokens of the wrong member.
        each(
            "webhooks",
            differs,
            &all,
            &set("creator", member('b').into()),
        );
        // An old row came back, with a name and channel that it once had.
        let renamed = |row: &Document| row.get_str("name") == Ok("Alarms");
        each("webhooks", differs, &renamed, &|row| {
            row.insert("name", "Alerts");
            row.insert("channel", "general");
        });
        let unknown = "webhooks: webhooks by an unknown member: 1";
        each(
            "webhooks",
            unknown,
            &all,
            &set("creator", member('z').into()),
        );
        let unreadable_hook = "webhooks: rows that the worker cannot read: 1";
        for (field, value) in [
            ("name", Bson::from(" ")),
            ("creator", "x".into()),
            ("digest", "x".into()),
            (
                "digest",
                Binary {
                    subtype: BinarySubtype::Generic,
                    bytes: vec![7; 31],
                }
                .into(),
            ),
            ("createdAt", 1.into()),
        ] {
            each("webhooks", unreadable_hook, &all, &set(field, value));
        }
        let full = "webhooks: channels with more than 15 webhooks: 1";
        spoil(&fixture, &db, "webhooks", full, |rows| {
            for n in 0..15 {
                let mut another = rows[0].clone();
                set_key("webhook", &format!("webhook-{n:032x}"))(&mut another);
                rows.push(another);
            }
        });
        let missing = "webhooks: webhooks that are missing: 2";
        spoil(&fixture, &db, "webhooks", missing, |rows| rows.clear());
        let hooks = db.collection::<Document>("audit");
        let hooked = |action: &str| {
            let row = hooks.find_one(doc! {"event":"webhook_changed","action":action});
            row.run().checked().unwrap()
        };
        let ended = hooked("deleted").get_str("target").unwrap().to_owned();
        spoil(
            &fixture,
            &db,
            "webhooks",
            "webhooks: webhooks that were deleted: 1",
            |rows| {
                let mut back = rows[0].clone();
                set_key("webhook", &ended)(&mut back);
                rows.push(back);
            },
        );
        let lost = "audit: changes of webhooks that are missing: 1";
        spoil(&fixture, &db, "audit", lost, |rows| {
            rows.retain(|row| row.get_document("_id").unwrap().get_str("request") != Ok("Builds"));
        });
        // Only a renewal is left of a webhook that works. It was not deleted.
        let builds = |row: &Document| {
            row.get_str("event") == Ok("webhook_changed")
                && row.get_document("_id").unwrap().get_str("request") == Ok("Builds")
        };
        each("audit", lost, &builds, &|row| {
            row.insert("action", "renewed");
            row.insert("before", row.get("after").unwrap().clone());
        });
        let gone = hooks.find_one(doc! {"event":"webhook_changed","_id.request":"Short"});
        let gone = gone.run().checked().unwrap();
        let row = gone.get_document("after").unwrap();
        let left = doc! {"_id":{"origin":ORIGIN,"community":COMMUNITY,
            "webhook":gone.get_str("target").unwrap()},
        "channel":row.get_str("channel").unwrap(),"name":"Short",
        "digest":Binary { subtype: BinarySubtype::Generic, bytes: vec![7; 32] },
        "creator":member('a'),"createdAt":DateTime::now()};
        let rows = db.collection::<Document>("webhooks");
        rows.insert_one(&left).run().checked();
        assert!(sound(&fixture).contains("Note webhooks: webhooks that an older worker left"));
        let left = doc! {"_id":left.get("_id")};
        assert_eq!(rows.delete_one(left).run().checked().deleted_count, 1);
    }

    let differs = "bans: bans that differ from their receipt";
    each("bans", differs, &all, &set("actor", member('c').into()));
    each("bans", differs, &all, &set("reason", "other".into()));
    // The name that Bob's sign-in told.
    let left =
        "Note member_profiles: names of an earlier membership, which an older worker left: 1";
    let names = db.collection::<Document>("member_profiles");
    let mut old = names.find_one(doc! {}).run().checked().unwrap();
    old.insert("_id", super::member_key(&member('e')));
    old.insert("generation", 3_i64);
    names.insert_one(&old).run().checked();
    assert!(sound(&fixture).contains(left));
    names
        .delete_one(doc! {"_id":old.get("_id")})
        .run()
        .checked();
    let never = "member_profiles: names from a time without a membership: 1";
    each("member_profiles", never, &all, &|row| {
        row.insert("_id", super::member_key(&member('e')));
        row.insert("generation", 2_i64);
    });
    let newer = "members: members older than their name: 1";
    each(
        "member_profiles",
        newer,
        &all,
        &set("generation", 9_i64.into()),
    );
    let unknown = "members: members who are missing: 1";
    each("member_profiles", unknown, &all, &|row| {
        row.insert("_id", super::member_key(&member('z')));
    });
    let unreadable = "member_profiles: rows that the worker cannot read: 1";
    each(
        "member_profiles",
        unreadable,
        &all,
        &set("username", "Not One".into()),
    );
    let other = "bans: bans with another Discord ID than the member";
    each("bans", other, &all, &set("discord_id", "1".into()));
    let frank =
        |row: &Document| row.get_document("_id").unwrap().get_str("member") == Ok(&member('f'));
    let active = "bans: bans of someone who is a member";
    each("members", active, &frank, &|row| {
        row.insert("active", true);
        row.insert("receipt", doc! {"previous":1_i64,"direct":true});
    });
    let lifted = event("member_unbanned");
    spoil(
        &fixture,
        &db,
        "audit",
        "bans: bans that are missing",
        |rows| {
            rows.retain(|row| !lifted(row));
        },
    );
    let departure = "audit: bans without their departure";
    each(
        "audit",
        departure,
        &event("banned"),
        &set("event", "left".into()),
    );
    let removed = event("timeout_removed");
    each("audit", missing, &removed, &set("revision", 7_i64.into()));
    let longer = "member_timeouts: timeouts that differ from their receipt";
    each("member_timeouts", longer, &frank, &|row| {
        let until = row.get_i64("until").unwrap();
        row.insert("until", until + 7_200_000);
    });
    let kicked = event("kicked");
    let departure = "audit: kicks without their departure";
    each("audit", departure, &kicked, &set("event", "left".into()));
    let revision = "role_config: a revision older than a removed channel";
    each(
        "channel_tombstones",
        revision,
        &all,
        &set("revision", 99_i64.into()),
    );
    let dan = member('d');
    spoil(
        &fixture,
        &db,
        "members",
        "members: members who are missing",
        |rows| {
            rows.retain(|row| row.get_document("_id").unwrap().get_str("member") != Ok(&dan));
        },
    );

    // Text that is not UTF-8 in one row does not hide what else is wrong.
    for (collection, field) in [("community_settings", "name"), ("messages", "content")] {
        let rows = db.collection::<Document>(collection);
        let kept = rows.find_one(doc! {}).run().checked().unwrap();
        let mut broken = kept.clone();
        broken.insert(field, "cut here");
        let mut bytes = mongodb::bson::to_vec(&broken).unwrap();
        let place = bytes.windows(8).position(|part| part == b"cut here");
        bytes[place.unwrap() + 7] = 0xc3;
        rows.delete_one(doc! {"_id":kept.get("_id")})
            .run()
            .checked();
        db.collection::<RawDocumentBuf>(collection)
            .insert_one(RawDocumentBuf::from_bytes(bytes).unwrap())
            .run()
            .checked();
        let problem = format!("{collection}: rows that the worker cannot read: 1");
        damaged(&fixture, &problem);
        let missing = "channel_tombstones: removed channels that are missing";
        spoil(&fixture, &db, "channel_tombstones", missing, Vec::clear);
        spoil(&fixture, &db, "channel_tombstones", &problem, Vec::clear);
        rows.delete_one(doc! {"_id":kept.get("_id")})
            .run()
            .checked();
        rows.insert_one(&kept).run().checked();
    }

    // Neither does a file that cannot be opened, or a missing collection.
    let [file] = &files(&fixture)[..] else {
        panic!("expected one file");
    };
    let mode = |mode| fs::set_permissions(file, fs::Permissions::from_mode(mode)).unwrap();
    mode(0o000);
    let closed = "attachments: files that cannot be opened or read: 1";
    damaged(&fixture, closed);
    spoil(&fixture, &db, "channel_tombstones", closed, Vec::clear);
    mode(0o600);
    let blind = || {
        let mut blind = command(&fixture);
        blind.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
        blind.arg("--verify").output().unwrap()
    };
    fixture.rename("invites", "kept");
    let both = blind();
    assert_eq!(both.status.code(), Some(1));
    let report = String::from_utf8(both.stdout).unwrap();
    assert!(report.contains("PROBLEM invites: the collection is missing"));
    assert!(report.contains("NOT CHECKED attachments"));
    fixture.rename("kept", "invites");
    sound(&fixture);
}

/// Edits, deletions, files that they withdraw and what members have read.
fn changed_messages(fixture: &Fixture, db: &Database) {
    let gone = |row: &Document| row.contains_key("deletedAt");
    let edited = |row: &Document| row.contains_key("editedAt");
    let kind = |name: &'static str| move |row: &Document| row.get_str("kind") == Ok(name);

    // A later version may keep the time at which a deleted message was written.
    // Its receipt knows the day.
    let messages = db.collection::<Document>("messages");
    let time = |millis: i64| {
        let time = doc! {"$set":{"createdAt":DateTime::from_millis(millis)}};
        let changed = messages.update_many(doc! {"deletedAt":{"$exists":true}}, time);
        assert_eq!(changed.run().checked().matched_count, 2);
    };
    let days = |by: i64| DateTime::now().timestamp_millis() + by * 86_400_000;
    let kept = messages.find_one(doc! {"deletedAt":{"$exists":true}});
    let kept = kept.run().checked().unwrap();
    let day = db.collection::<Document>("nonces");
    let day = day
        .find_one(
            doc! {"_id.channel":kept.get_document("_id").unwrap().get_str("channel").unwrap(),
            "bucket":{"$exists":true}},
        )
        .run()
        .checked()
        .unwrap();
    time(day.get_i64("bucket").unwrap() * 86_400_000);
    sound(fixture);
    time(days(-3));
    damaged(
        fixture,
        "messages: messages that differ from their receipt: 2",
    );
    let unknown = doc! {"$unset":{"createdAt":""}};
    messages
        .update_many(doc! {"deletedAt":{"$exists":true}}, unknown)
        .run()
        .checked();
    sound(fixture);

    let text = "messages: messages that differ from their last edit: 1";
    spoil_each(fixture, db, "messages", text, edited, |row| {
        row.insert("content", "another text");
    });
    spoil_each(fixture, db, "nonces", text, kind("edit"), |row| {
        row.insert("hash", hash("x"));
    });
    // An older copy of a message that was deleted since.
    let back = "messages: deleted messages that exist again";
    spoil_each(fixture, db, "messages", back, gone, |row| {
        let id = row.get("_id").cloned();
        *row = doc! {"_id":id,"author":member('c'),"content":CONTENT,"createdAt":DateTime::now()};
    });
    // The first message of a channel that has more.
    let gap = "messages: channels with a gap between messages: 1";
    spoil(fixture, db, "messages", gap, |rows| {
        rows.remove(0);
    });
    // The author's own deletion has no other trace, so it can have been a
    // moderator's whose record is lost too.
    let deletion = "nonces: deletions without a receipt: 1";
    let unknown = "audit: deletions that nothing says who asked for: 1";
    for (author, problem) in [('a', deletion), ('b', unknown)] {
        spoil(fixture, db, "nonces", problem, |rows| {
            let of = |row: &Document| {
                row.get_document("_id").unwrap().get_str("author") == Ok(&member(author))
            };
            let place = rows.iter().position(|row| kind("delete")(row) && of(row));
            rows.remove(place.unwrap());
        });
    }
    // The hash of a deleted text would confirm a guess at it.
    let still = "nonces: receipts that still describe a deleted message: 1";
    let bare = |row: &Document| !row.contains_key("kind") && !row.contains_key("hash");
    spoil_each(fixture, db, "nonces", still, bare, |row| {
        row.insert("hash", hash("x"));
    });
    let moderator = "audit: deletions by a moderator that are missing or differ: 1";
    let deleted = |row: &Document| row.get_str("event") == Ok("message_deleted");
    for field in ["actor", "target"] {
        spoil_each(fixture, db, "audit", moderator, deleted, |row| {
            row.insert(field, member('e'));
        });
    }
    let log = "message_changes: channels with a gap between changes: 1";
    spoil(fixture, db, "message_changes", log, |rows| {
        rows.remove(0);
    });
    let log = "message_changes: deletions that are missing or not the last";
    spoil_each(fixture, db, "message_changes", log, kind("delete"), |row| {
        row.insert("kind", "update");
    });

    // Reactions of members, and the row that counts them.
    let counts = |row: &Document| row.get_document("_id").unwrap().get_str("member") == Ok("");
    let differ = "message_reactions: counts that differ from who reacted: 1";
    spoil_each(fixture, db, "message_reactions", differ, counts, |row| {
        let emojis = row.get_array_mut("emojis").unwrap();
        emojis[0].as_document_mut().unwrap().insert("count", 9_i64);
    });
    // An older worker leaves them when it deletes a message, and nobody sees
    // them. No worker writes reactions to a message that never was.
    let reactions = db.collection::<Document>("message_reactions");
    let counted = reactions.find_one(doc! {"_id.member":""}).run().checked();
    let mut left = counted.unwrap();
    left.get_document_mut("_id").unwrap().insert("seq", 4_i64);
    let mut own = left.clone();
    own.get_document_mut("_id")
        .unwrap()
        .insert("member", member('a'));
    left.insert("emojis", vec![doc! {"emoji":"👍","count":1_i64}]);
    own.insert("emojis", vec![doc! {"emoji":"👍","at":DateTime::now()}]);
    reactions.insert_many([&left, &own]).run().checked();
    let note = "Note message_reactions: reactions that an older worker left";
    assert!(sound(fixture).contains(note));
    for row in [&left, &own] {
        let row = doc! {"_id":row.get("_id")};
        assert_eq!(reactions.delete_one(row).run().checked().deleted_count, 1);
    }
    let gone = "messages: messages that are missing at the end of a channel";
    spoil_each(
        fixture,
        db,
        "message_reactions",
        gone,
        |_| true,
        |row| {
            row.get_document_mut("_id").unwrap().insert("seq", 40_i64);
        },
    );
    let unknown = "message_reactions: reactions of an unknown member: 1";
    spoil_each(
        fixture,
        db,
        "message_reactions",
        unknown,
        |row| !counts(row),
        |row| {
            row.get_document_mut("_id")
                .unwrap()
                .insert("member", member('z'));
        },
    );
    let receipt = "nonces: removed reactions without a receipt: 1";
    let removed = |row: &Document| row.get_str("event") == Ok("reactions_removed");
    spoil_each(fixture, db, "audit", receipt, removed, |row| {
        row.insert("seq", 1_i64);
    });

    // Pins, compared with the messages, the members and each other.
    let pins = "message_pins";
    let unreadable = "rows that the worker cannot read";
    for (problem, field, value) in [
        ("pins by an unknown member", "by", member('z').into()),
        (unreadable, "by", Bson::from("x")),
        (unreadable, "at", 1.into()),
        (unreadable, "more", 1.into()),
    ] {
        let problem = format!("{pins}: {problem}: 1");
        let change = |row: &mut Document| {
            row.insert(field, value.clone());
        };
        spoil_each(fixture, db, pins, &problem, |_| true, change);
    }
    let gone = "message_pins: pins of a message that is gone: 1";
    let change = |row: &mut Document| {
        row.get_document_mut("_id").unwrap().insert("seq", 40_i64);
    };
    spoil_each(fixture, db, pins, gone, |_| true, change);
    let same = "message_pins: pins of one channel with the same time: 1";
    spoil(fixture, db, pins, same, |rows| {
        let at = *rows[0].get_datetime("at").unwrap();
        rows[1].insert("at", at);
    });
    let lost = "message_pins: pins that are missing: 2";
    spoil(fixture, db, pins, lost, |rows| rows.clear());
    let back = "message_pins: pins that were taken away: 1";
    spoil(fixture, db, "audit_log", back, |rows| {
        // The one entry of a pin that is there becomes one of its end.
        let first = |row: &&mut Document| {
            let change = row.get_array("changes").map(|changes| &changes[0]);
            row.get_i32("action") == Ok(74)
                && change
                    .is_ok_and(|change| change.as_document().unwrap().get_str("new") == Ok("msg-1"))
        };
        let row = rows.iter_mut().find(first).unwrap();
        row.insert("action", 75);
        let change = row.get_array_mut("changes").unwrap()[0].as_document_mut();
        let change = change.unwrap();
        let id = change.remove("new").unwrap();
        change.insert("old", id);
    });
    let rows = db.collection::<Document>(pins);
    let mut left = rows.find_one(doc! {}).run().checked().unwrap();
    left.get_document_mut("_id").unwrap().insert("seq", 4_i64);
    left.insert("at", DateTime::now());
    rows.insert_one(&left).run().checked();
    assert!(sound(fixture).contains("Note message_pins: pins that an older worker left"));
    let left = doc! {"_id":left.get("_id")};
    assert_eq!(rows.delete_one(left).run().checked().deleted_count, 1);

    // Mentions: a reply's, and one that an edit added.
    let (mentions, ann, zoe) = ("message_mentions", member('a'), member('z'));
    for (problem, field, value) in [
        ("mentions that name another author", "author", ann.into()),
        ("mentions of an unknown member", "targets", vec![zoe].into()),
        (unreadable, "author", Bson::from("x")),
        (unreadable, "targets", vec!["here"].into()),
        (unreadable, "targets", vec!["everyone", "everyone"].into()),
        (unreadable, "targets", vec!["role:"].into()),
        (unreadable, "added", Vec::<String>::new().into()),
        (unreadable, "edited", 1.into()),
        (unreadable, "reply", member('a').into()),
        (unreadable, "more", 1.into()),
    ] {
        let problem = format!("{mentions}: {problem}: 1");
        let change = |row: &mut Document| {
            row.remove("reply");
            row.insert(field, value.clone());
        };
        spoil_each(fixture, db, mentions, &problem, |_| true, change);
    }
    let unknown = "message_mentions: mentions of an unknown member: 1";
    let edited = |row: &Document| row.contains_key("added");
    spoil_each(fixture, db, mentions, unknown, edited, |row| {
        row.insert("added", vec![member('z')]);
    });
    let gone = "message_mentions: mentions of a message that is gone: 1";
    let change = |row: &mut Document| {
        row.get_document_mut("_id").unwrap().insert("seq", 40_i64);
    };
    spoil_each(fixture, db, mentions, gone, |_| true, change);

    let gone = "attachment_dimensions: dimensions of a file that is gone: 1";
    spoil(fixture, db, "attachment_dimensions", gone, |rows| {
        let id = rows[0].get_document_mut("_id").unwrap();
        id.insert("attachment", format!("att-{}", hash("x")));
    });

    // Polls: the counts, the votes and the message with the question.
    let (polls, votes) = ("polls", "poll_votes");
    let each = |name: &str, problem: &str, change: &dyn Fn(&mut Document)| {
        spoil_each(fixture, db, name, problem, |_| true, change);
    };
    each(
        polls,
        "polls: counts that differ from the votes: 1",
        &|row| {
            let counts = row.get_array_mut("counts").unwrap();
            counts.rotate_left(1);
        },
    );
    each(
        polls,
        "polls: polls that differ from their message: 1",
        &|row| {
            row.insert("question", "Another one?");
        },
    );
    let renumber = |row: &mut Document| {
        row.get_document_mut("_id").unwrap().insert("seq", 40_i64);
    };
    each(
        polls,
        "polls: polls of a message that is gone: 1",
        &renumber,
    );
    each(polls, "poll_votes: votes without their poll: 1", &renumber);
    each(votes, "poll_votes: votes without their poll: 1", &renumber);
    each(
        votes,
        "poll_votes: votes that the poll does not allow: 1",
        &|row| {
            row.insert("answers", vec![1, 4]);
        },
    );
    each(votes, "poll_votes: votes of an unknown member: 1", &|row| {
        row.get_document_mut("_id")
            .unwrap()
            .insert("member", member('z'));
    });
    for (name, field, value) in [
        (polls, "voters", Bson::from(9_i64)),
        (polls, "endedAt", 1.into()),
        (votes, "answers", Vec::<i32>::new().into()),
        (votes, "at", 1.into()),
        (votes, "more", 1.into()),
    ] {
        let problem = format!("{name}: {unreadable}: 1");
        each(name, &problem, &|row| {
            row.insert(field, value.clone());
        });
    }

    // Files that a deletion withdrew, and who may open the others.
    let withdrawn = |row: &Document| row.get_bool("revoked") == Ok(true);
    let receipt = "attachment_nonces: receipts of withdrawn files: 1";
    let uploads = db.collection::<Document>("attachments");
    let file = uploads.find_one(doc! {"revoked":true}).run().checked();
    let file = file.unwrap().get_document("_id").unwrap().clone();
    let file = file.get_str("attachment").unwrap().to_owned();
    spoil(fixture, db, "attachment_nonces", receipt, |rows| {
        rows[0].insert("attachment", &file);
    });
    let shown = "attachments: withdrawn files that a message shows: 1";
    spoil(fixture, db, "messages", shown, |rows| {
        let mut files = rows.iter_mut();
        let message = files.find(|row| row.contains_key("attachments"));
        let files = message.unwrap().get_array_mut("attachments").unwrap();
        files[0].as_document_mut().unwrap().insert("id", &file);
    });
    spoil_each(
        fixture,
        db,
        "attachments",
        "attachments: rows that the worker cannot read: 1",
        withdrawn,
        |row| {
            row.insert("filename", 1);
        },
    );
    let state = |name: &'static str| move |row: &Document| row.get_str("state") == Ok(name);
    let open = "attachments: open files that no message shows: 1";
    spoil_each(fixture, db, "attachments", open, state("pending"), |row| {
        row.insert("state", "attached");
    });
    // No hash covers the files of an edited message, but the file itself still
    // says that a message shows it.
    let messages = db.collection::<Document>("messages");
    let edited = doc! {"author":member('b'),"attachments":{"$exists":true}};
    let edited = messages.find_one(edited).run().checked().unwrap();
    let place = edited.get_document("_id").unwrap().clone();
    let message = format!("msg-{}", place.get_i64("seq").unwrap());
    let mut port = Port::start(fixture);
    for request in [
        proof(&member('b'), "bob-files", None),
        edit("bob-files", "general", &message, "files", "with a file"),
    ] {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    }
    drop(port);
    sound(fixture);
    let this = |row: &Document| row.get_document("_id") == Ok(&place);
    spoil_each(fixture, db, "messages", open, this, |row| {
        row.remove("attachments");
    });
    // As an older worker leaves them, until the next --upgrade.
    let attached = doc! {"state":"attached"};
    let closed = uploads.update_many(attached, doc! {"$unset":{"state":""}});
    assert_eq!(closed.run().checked().modified_count, 2);
    let note = "Note attachments: files that only their uploader can open until --upgrade runs";
    assert!(sound(fixture).contains(note));
    super::upgrade::upgrade(fixture);
    assert!(!sound(fixture).contains(note));

    let bob =
        |row: &Document| row.get_document("_id").unwrap().get_str("member") == Ok(&member('b'));
    let unwritten = "messages: messages that were read and are missing: 1";
    spoil_each(fixture, db, "read_states", unwritten, bob, |row| {
        let channels = row.get_document_mut("channels").unwrap();
        let general = channels.get_document_mut("general").unwrap();
        general.insert("read", 99_i64);
    });
    let older = "members: members older than what they have read: 1";
    spoil_each(fixture, db, "read_states", older, bob, |row| {
        row.insert("generation", 9_i64);
    });
    let left = "read_states: what someone read who has left";
    let others = |row: &Document| !bob(row);
    spoil_each(fixture, db, "read_states", left, others, |row| {
        row.insert("revision", 1_i64);
    });
}

/// Events, compared with their receipts, the members and the channels.
fn changed_events(fixture: &Fixture, db: &Database) {
    let events = "scheduled_events";
    let unreadable = "rows that the worker cannot read";
    let zoe = || Bson::from(vec![member('z')]);
    for (problem, field, value) in [
        (
            "events that name an unknown member",
            "creator",
            member('z').into(),
        ),
        ("events that name an unknown member", "interested", zoe()),
        (
            "events that differ from their last change",
            "revision",
            1_i64.into(),
        ),
        (
            "events that differ from their last change",
            "status",
            "active".into(),
        ),
        (unreadable, "status", "completed".into()),
        (unreadable, "creator", "x".into()),
        (unreadable, "revision", 2.into()),
        (
            unreadable,
            "interested",
            vec![member('c'), member('b')].into(),
        ),
    ] {
        let problem = format!("{events}: {problem}: 1");
        spoil(fixture, db, events, &problem, |rows| {
            rows[0].insert(field, value.clone());
        });
    }
    let detail = |problem: &str, changes: &[(&str, Bson)]| {
        let problem = format!("{events}: {problem}: 1");
        spoil(fixture, db, events, &problem, |rows| {
            let details = rows[0].get_document_mut("details").unwrap();
            for (field, value) in changes {
                details.insert(*field, value.clone());
            }
        });
    };
    let differ = "events that differ from their last change";
    detail(differ, &[("name", "Another party".into())]);
    detail(unreadable, &[("channel", "nowhere".into())]);
    let elsewhere = [("channel", "nowhere".into()), ("location", Bson::Null)];
    detail("events in an unknown channel", &elsewhere);
    let missing = "scheduled_events: events that are missing: 1";
    spoil(fixture, db, events, missing, Vec::clear);
    let gap = "audit: changes of events that are missing: 1";
    spoil(fixture, db, "audit", gap, |rows| {
        rows.retain(|row| row.get_document("_id").unwrap().get_str("request") != Ok("event-1"));
    });
}

/// The questions, compared with their receipts, and the answers with the members.
fn changed_onboarding(fixture: &Fixture, db: &Database) {
    let unreadable = "rows that the worker cannot read";
    let questions = "onboarding";
    let setup = |problem: &str, field: &str, to: Bson| {
        let problem = format!("{questions}: {problem}: 1");
        spoil(fixture, db, questions, &problem, |rows| {
            let setup = rows[0].get_document_mut("setup").unwrap();
            setup.insert(field, to.clone());
        });
    };
    let differ = "questions that differ from their last change";
    setup(differ, "enabled", true.into());
    setup(differ, "defaults", vec!["one"].into());
    setup(unreadable, "defaults", vec!["one", "one"].into());
    setup(unreadable, "enabled", 1.into());
    setup(unreadable, "more", 1.into());
    for (problem, revision) in [(differ, 1_i64), (unreadable, 0)] {
        let problem = format!("{questions}: {problem}: 1");
        spoil(fixture, db, questions, &problem, |rows| {
            rows[0].insert("revision", revision);
        });
    }
    spoil(
        fixture,
        db,
        questions,
        &format!("{questions}: {differ}: 1"),
        Vec::clear,
    );
    let gap = "audit: changes of the onboarding that are missing: 1";
    spoil(fixture, db, "audit", gap, |rows| {
        rows.retain(|row| row.get_document("_id").unwrap().get_str("request") != Ok("draft-1"));
    });

    let answers = "onboarding_answers";
    for (problem, field, to) in [
        (
            "answers of an unknown membership",
            "generation",
            2_i64.into(),
        ),
        (unreadable, "generation", Bson::Int64(0)),
        (unreadable, "revision", Bson::Int64(0)),
        (unreadable, "more", true.into()),
    ] {
        let problem = format!("{answers}: {problem}: 1");
        spoil(fixture, db, answers, &problem, |rows| {
            rows[0].insert(field, to.clone());
        });
    }
}

/// Settings and channels that members saved.
fn changed_settings(fixture: &Fixture, db: &Database) {
    let older = "community_settings: settings older than the audit history: 1";
    spoil(fixture, db, "community_settings", older, |rows| {
        rows[0].insert("revision", 0_i64);
    });
    let settings = db.collection::<Document>("community_settings");
    let name = |name: &str| {
        let named = settings.update_one(doc! {}, doc! {"$set":{"name":name}});
        assert_eq!(named.run().checked().modified_count, 1);
    };
    name("By hand");
    assert!(sound(fixture).contains("Note community_settings: values that differ from the last"));
    name("Re\u{202e}tro");
    assert!(sound(fixture).contains("Note community_settings: values that clients cannot show"));
    name("Retro Games");
    assert!(!sound(fixture).contains("community_settings"));
    spoil(
        fixture,
        db,
        "role_config",
        "role_config: channels that are missing: 1",
        |rows| {
            let channels = rows[0].get_array_mut("channels").unwrap();
            channels.pop();
        },
    );
    spoil(
        fixture,
        db,
        "channel_tombstones",
        "channel_tombstones: removed channels that are missing: 1",
        Vec::clear,
    );
}

/// Without a request that replaces all roles or channels, each change of one
/// says what must be there.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn single_role_changes_are_compared() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    let ann = member('a');
    let mut send = |request: Value| {
        let reply = port.send(request.clone());
        assert_eq!(reply["ok"], true, "{request}: {reply}");
        reply
    };
    send(proof(&ann, "ann", Some(0)));
    let helper = send(role_create("ann", "Helper", "1"))["role"].clone();
    let other = send(role_create("ann", "Other", "2"))["role"].clone();
    send(role_update(
        "ann",
        &helper,
        json!({"name":"Guide","permissions":"3072"}),
        "3",
    ));
    // Neither a new order nor who has a role says anything about the roles.
    let (up, down) = (&other["id"], &helper["id"]);
    let kept_order = send(json!({"op":"roles","session":hash("ann")}));
    let mut order: Vec<_> = kept_order["roles"].as_array().unwrap().clone();
    order.sort_by_key(|role| std::cmp::Reverse(role["position"].as_i64().unwrap()));
    let order: Vec<_> = order
        .iter()
        .map(|role| &role["id"])
        .filter(|id| *id != "everyone")
        .collect();
    assert!(order.contains(&up) && order.contains(&down));
    let turned: Vec<_> = order.iter().rev().collect();
    send(
        json!({"op":"role_move","session":hash("ann"),"request_id":"m1","from":order,"to":turned}),
    );
    send(
        json!({"op":"role_move","session":hash("ann"),"request_id":"m2","from":turned,"to":turned}),
    );
    for request in ["g1", "g2"] {
        send(
            json!({"op":"member_role","session":hash("ann"),"request_id":request,"member":ann,
            "generation":1,"role":helper["id"],"give":true}),
        );
    }
    // Nothing changes, so only the request is recorded.
    let everyone = json!({"id":"everyone","hoist":false});
    send(role_update("ann", &everyone, json!({"hoist":false}), "4"));
    send(
        json!({"op":"create_channel","session":hash("ann"),"name":"news","type":"text",
        "parent":null,"request_id":"5"}),
    );
    let stored = db.collection::<Document>("role_config");
    let kept = stored.find_one(doc! {}).run().checked().unwrap();
    send(role_delete("ann", &other, "6"));
    sound(&fixture);

    let roles = |rows: &mut Vec<Document>, change: &dyn Fn(&mut Vec<Bson>)| {
        change(rows[0].get_array_mut("roles").unwrap());
    };
    let is = |role: &Bson, id: &Value| {
        role.as_document().unwrap().get_str("id") == Ok(id.as_str().unwrap())
    };
    let config = |problem: &str, change: &dyn Fn(&mut Vec<Bson>)| {
        spoil(&fixture, &db, "role_config", problem, |rows| {
            roles(rows, change)
        });
    };
    config("role_config: roles that are missing: 1", &|roles| {
        roles.retain(|role| !is(role, &helper["id"]));
    });
    let old = kept.get_array("roles").unwrap();
    let old = old.iter().find(|role| is(role, &other["id"])).unwrap();
    config("role_config: deleted roles that exist: 1", &|roles| {
        let mut back = old.clone();
        back.as_document_mut().unwrap().insert("position", 9);
        roles.push(back);
    });
    for (field, value) in [
        ("name", Bson::from("Admin")),
        ("permissions", "8".into()),
        ("hoist", true.into()),
        ("color", "#123456".into()),
    ] {
        config(
            "role_config: roles that differ from the audit history: 1",
            &|roles| {
                let role = roles
                    .iter_mut()
                    .find(|role| is(role, &helper["id"]))
                    .unwrap();
                role.as_document_mut().unwrap().insert(field, value.clone());
            },
        );
    }
    let lost = "audit: changes of roles or channels that are missing: 1";
    spoil(&fixture, &db, "audit", lost, |rows| {
        let place = rows
            .iter()
            .position(|row| row.get_str("event") == Ok("roles"));
        rows.remove(place.unwrap());
    });

    // The owner may still replace all roles, and then nobody can tell. Another
    // role with the same ID and a deleted one that is back are no damage.
    let everyone = json!({"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
        "permissions":"68608"});
    let mut again = helper.clone();
    again["name"] = json!("Changed");
    let mut back = other.clone();
    back["position"] = json!(5);
    let news = kept.get_array("channels").unwrap().iter().map(|channel| {
        json!({"id":channel.as_document().unwrap().get_str("id").unwrap(),"overwrites":[]})
    });
    send(json!({"op":"replace_roles","session":hash("ann"),
        "revision":kept.get_i64("revision").unwrap() + 1,"roles":[everyone, again, back],
        "assignments":[{"member":ann,"generation":1,"roleIds":[helper["id"]]}],"channels":news.collect::<Vec<_>>()}));
    sound(&fixture);
}

/// Each channel is as its last change left it, also after a change of something
/// else that left no row for the channel.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn single_channel_changes_are_compared() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    let bob = member('b');
    let mut send = |mut request: Value| {
        if request["op"] != "join" && request.get("session").is_none() {
            request["session"] = json!(hash("ann"));
        }
        if request.get("request_id") == Some(&Value::Null) {
            request["request_id"] = json!(test_nonce());
        }
        forget_the_limit(&db);
        let reply = port.send(request.clone());
        assert_eq!(reply["ok"], true, "{request}: {reply}");
        reply
    };
    send(proof(&member('a'), "ann", Some(0)));
    send(proof(&bob, "bob", Some(0)));
    let helper = send(role_create("ann", "Helper", "role"))["role"].clone();
    let make = |name: &str, kind: &str, parent: &Value| {
        let mut request = json!({"op":"create_channel","name":name,"type":kind,"parent":parent,
            "request_id":null});
        if kind == "forum" {
            request["forum"] = json!({"guidelines":"Read.",
                "tags":[{"id":"bug","name":"Bug","required":false,"restricted":false}]});
        }
        request
    };
    // Hides a channel from this role or member, or shows it again.
    let hide = |channel: &Value, kind: &str, id: &Value, hidden: bool| {
        let deny = |hidden: bool| json!({"allow":"0","deny":if hidden { "1024" } else { "0" }});
        json!({"op":"update_channel_permissions","channel":channel,"request_id":null,
            "changes":[{"type":kind,"id":id,"from":deny(!hidden),"to":deny(hidden)}]})
    };
    let change = |channel: &Value, field: &str, from: Value, to: Value| {
        json!({"op":"update_channel","channel":channel,"request_id":null,
            "changes":{field:{"from":from,"to":to}}})
    };
    let (none, everyone) = (Value::Null, json!("everyone"));
    let general = json!("general");
    // The start of `general` is not known, and here it is also the end.
    send(change(&general, "name", json!("general"), json!("lobby")));
    send(change(&general, "name", json!("lobby"), json!("general")));
    // Public at first, in between and never again.
    let secret = send(make("secret", "text", &none))["channel"].clone();
    for hidden in [true, false, true] {
        send(hide(&secret, "role", &everyone, hidden));
    }
    send(change(&secret, "topic", none.clone(), json!("Plans")));
    let old = send(make("old", "category", &none))["channel"].clone();
    let kept = send(make("kept", "category", &none))["channel"].clone();
    let [left, moved] =
        ["left", "moved"].map(|name| send(make(name, "text", &old))["channel"].clone());
    let help = send(make("help", "forum", &kept))["channel"].clone();
    for category in [&old, &kept] {
        send(hide(category, "role", &everyone, true));
    }
    for channel in [&old, &secret] {
        send(hide(channel, "member", &json!(bob), true));
        send(hide(channel, "role", &helper["id"], true));
    }
    send(
        json!({"op":"move_channel","channel":moved,"request_id":null,
        "from":{"parent":old,"after":left},"to":{"parent":kept,"after":null}}),
    );
    sound(&fixture);
    // Nothing of this has a row that names the channels it changes.
    send(json!({"op":"leave","session":hash("bob")}));
    sound(&fixture);
    send(json!({"op":"delete_channel","channel":old,"name":"old","request_id":null}));
    sound(&fixture);
    send(role_delete("ann", &helper, "gone"));
    send(proof(&bob, "bob-2", Some(2)));
    sound(&fixture);

    let text = |value: &str| Bson::from(value);
    let nothing = Bson::Array(vec![]);
    let forum = |guidelines: &str, tag: &str| {
        Bson::from(doc! {"guidelines":guidelines, "tags":[
        {"id":"bug","name":tag,"required":false,"restricted":false}]})
    };
    for (channel, field, value) in [
        (&secret, "overwrites", nothing.clone()),
        (&secret, "name", text("open")),
        (&secret, "topic", Bson::Null),
        (&secret, "slowmode", 5_i64.into()),
        (&secret, "type", text("voice")),
        (&secret, "parentId", kept.as_str().unwrap().into()),
        (&left, "overwrites", nothing.clone()),
        (&moved, "overwrites", nothing.clone()),
        (&kept, "overwrites", nothing),
        (&help, "permissionsMode", text("custom")),
        (&help, "forum", forum("Read.", "Bugs")),
        (&help, "forum", forum("Write.", "Bug")),
        (&general, "name", text("open")),
    ] {
        let problem = "role_config: channels that differ from the audit history: 1";
        spoil(&fixture, &db, "role_config", problem, |rows| {
            let channels = rows[0].get_array_mut("channels").unwrap().iter_mut();
            let mut channels = channels.map(|row| row.as_document_mut().unwrap());
            let row = channels.find(|row| row.get_str("id").ok() == channel.as_str());
            row.unwrap().insert(field, value.clone());
        });
    }

    // Without a word about each change, nothing can be compared. The report must
    // say so, also about a private channel that became public.
    let note = "Note role_config: changes that the audit history does not describe, so roles and \
                channels were not compared with it: ";
    assert!(!sound(&fixture).contains(note));
    let config = db.collection::<Document>("role_config");
    let open = |fixture: &Fixture, count: u8| {
        let kept = config.find_one(doc! {}).run().checked().unwrap();
        let public = doc! {"$set":{"channels.$[secret].overwrites":[]}};
        let changed = config.update_one(doc! {}, public);
        let changed = changed.array_filters([doc! {"secret.id":secret.as_str().unwrap()}]);
        assert_eq!(changed.run().checked().modified_count, 1);
        assert!(sound(fixture).contains(&format!("{note}{count}\n")));
        config.replace_one(doc! {}, kept).run().checked();
    };
    let audit = db.collection::<Document>("audit");
    let lost = audit.find_one_and_delete(doc! {"event":"channel_changed","action":"updated"});
    let lost = lost.run().checked().unwrap();
    open(&fixture, 1);
    audit.insert_one(lost).run().checked();
    assert!(!sound(&fixture).contains(note));
    // As before the upgrades that grant ATTACH_FILES and EMBED_LINKS.
    let old = doc! {"$set":{"roles.$[].permissions":"68608"}};
    config.update_one(doc! {}, old).run().checked();
    db.collection::<Document>("upgrades")
        .delete_many(doc! {})
        .run()
        .checked();
    super::upgrade::upgrade(&fixture);
    open(&fixture, 2);

    // Whoever replaces all channels leaves no word about what changed.
    let revision = send(json!({"op":"roles"}))["revision"].as_i64().unwrap();
    send(replace_channels(
        "ann",
        revision,
        json!([{"id":"general","overwrites":[]}]),
    ));
    assert!(sound(&fixture).contains(&format!("{note}3\n")));
}

/// Rows that parse, one by one, and that no command could have left together.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn impossible_moderation_is_found() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    let [ann, bob, gus] = ['a', 'b', 'g'].map(member);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
        reply
    };
    for (id, seed) in [(&ann, "ann"), (&bob, "bob"), (&gus, "gus")] {
        send(proof(id, seed, Some(0)));
    }
    send(role_create("ann", "Helper", "role"));
    // Gus is banned, comes back, is kicked, comes back and is banned again.
    let ban = |op: &str, reason: &str, request: &str| json!({"op":op,"session":hash("ann"),"target":gus,"reason":reason,"request_id":request});
    send(apply_timeout("ann", &gus, 1, 3600, "quiet"));
    send(ban("ban", "first", "ban-1"));
    send(ban("unban", "sorry", "lift"));
    send(proof(&gus, "gus-2", Some(2)));
    send(kick("ann", &gus, 3, "kick"));
    send(proof(&gus, "gus-3", Some(4)));
    send(ban("ban", "second", "ban-2"));
    // Bob gets the community and gives it back.
    for (revision, from, to, target) in [(0, "ann", "bob", &bob), (1, "bob", "ann", &ann)] {
        send(json!({"op":"consent_ownership","session":hash(to),"revision":revision}));
        send(
            json!({"op":"transfer_ownership","session":hash(from),"target":target,
            "target_generation":1,"revision":revision}),
        );
    }
    // Bob leaves, so his last membership ended.
    send(json!({"op":"leave","session":hash("bob")}));
    sound(&fixture);

    let event = |name: &'static str| move |row: &Document| row.get_str("event") == Ok(name);
    // The ban as it was the first time.
    spoil(
        &fixture,
        &db,
        "bans",
        "bans: bans that differ from their receipt: 1",
        |rows| {
            rows[0].insert("reason", "first");
        },
    );
    // Nobody acts before they join or after they left, and nobody can be kicked
    // or timed out then.
    let gone = "audit: actions by or on someone who was not a member, or still was one: 1";
    for name in [
        "timeout_applied",
        "member_kicked",
        "member_banned",
        "member_unbanned",
        "role_changed",
    ] {
        spoil_each(&fixture, &db, "audit", gone, event(name), |row| {
            row.insert("actorGeneration", 9_i64);
        });
        if name != "role_changed" {
            spoil_each(&fixture, &db, "audit", gone, event(name), |row| {
                row.insert("actor", bob.clone());
                row.insert("actorGeneration", 2_i64);
            });
        }
    }
    spoil_each(
        &fixture,
        &db,
        "audit",
        gone,
        event("timeout_applied"),
        |row| {
            row.insert("targetGeneration", 2_i64);
        },
    );
    // Lifting the ban of someone who was a member at that time.
    spoil_each(
        &fixture,
        &db,
        "audit",
        gone,
        event("member_unbanned"),
        |row| {
            row.insert("targetGeneration", 1_i64);
            row.insert("revision", 1_i64);
        },
    );
    // One departure has one cause.
    for (name, problem) in [
        ("member_kicked", "audit: kicks with two receipts: 1"),
        ("member_banned", "audit: bans with two receipts: 1"),
    ] {
        spoil(&fixture, &db, "audit", problem, |rows| {
            let mut copy = rows.iter().find(|row| event(name)(row)).unwrap().clone();
            copy.get_document_mut("_id")
                .unwrap()
                .insert("request", "copy");
            rows.push(copy);
        });
    }
    // The owner gives away what they got.
    let chain = "audit: ownership transfers that do not follow each other: 1";
    spoil(&fixture, &db, "audit", chain, |rows| {
        let second = |row: &&mut Document| {
            event("ownership_transferred")(row) && row.get_str("from") == Ok(&bob)
        };
        rows.iter_mut()
            .find(second)
            .unwrap()
            .insert("from", ann.clone());
    });
}

/// Earlier workers stored less. The worker still accepts that, so it is no
/// damage, but the same shape elsewhere is.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn older_data_is_not_damage() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    let db = fixture.database();
    let [ann, bob] = ['a', 'b'].map(member);
    let mut without_files = command(&fixture);
    without_files.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
    let mut port = Port::spawn(without_files);
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    };
    send(proof(&ann, "ann", Some(0)));
    send(proof(&bob, "bob", Some(0)));

    // Before #161, a removed channel left nothing behind.
    let channel = |id: &str, position: i64| {
        json!({"id":id,"name":id,"type":"text","parentId":null,"position":position,
        "topic":null,"slowmode":0,"overwrites":[]})
    };
    let in_old = |nonce: &str| {
        let mut message = post("ann", CONTENT);
        message["channel"] = json!("old");
        message["nonce"] = json!(nonce);
        message
    };
    let catalog = json!([channel("general", 0), channel("old", 1)]);
    send(replace_channels("ann", 0, catalog.clone()));
    send(in_old("first"));
    // What belongs to its messages is no more damage than they are.
    send(edit("ann", "old", "msg-1", "old-edit", CONTENT));
    send(json!({"op":"mark_read","session":hash("ann"),"revision":0,
        "marks":[{"channel":"old","message":"msg-1","unread":false}]}));
    send(replace_channels("ann", 1, json!([channel("general", 0)])));
    let removed = db.collection::<Document>("channel_tombstones");
    removed.delete_many(doc! {}).run().checked();
    let channel_note = "Note messages: older data, removed channels without a record of it: 1";
    assert!(sound(&fixture).contains(channel_note));

    // Before #173, an upload had no receipt. It was in the database, under the
    // SHA-256 of its content.
    let mut upload = |data: &str| {
        let upload =
            attachment_upload("ann", "general", &test_nonce(), "a.txt", "text/plain", data);
        let reply = port.send(upload);
        assert_eq!(reply["ok"], true, "{reply}");
        reply["attachment"]["id"].clone()
    };
    let receipts = db.collection::<Document>("attachment_nonces");
    let forget = |file: &Value| {
        let lost = receipts.delete_one(doc! {"attachment":file.as_str().unwrap()});
        assert_eq!(lost.run().checked().deleted_count, 1);
    };
    let old = ["YQ==", "Yg==", "Yw=="].map(|data| name_by_content(&db, &upload(data)));
    forget(&old[1]);
    forget(&old[2]);
    let upload_note = "Note attachments: older data, uploads without a receipt: ";
    let report = sound(&fixture);
    // The first one has a receipt, because a worker from #173 to #265 added it
    // when it saw the same request again. The later ones are no newer for that.
    assert!(report.contains(&format!("{upload_note}2")) && report.contains(channel_note));
    // Every upload with an ID of its own has one, and so has each later upload.
    let own = upload("ZA==");
    assert!(sound(&fixture).contains(&format!("{upload_note}2")));
    let late = name_by_content(&db, &upload("ZQ=="));
    sound(&fixture);
    let kept = receipts.find(doc! {}).run().checked();
    let kept: Vec<_> = kept.map(Checked::checked).collect();
    for file in [&own, &late] {
        forget(file);
        damaged(&fixture, "attachment_nonces: uploads without a receipt: 1");
        receipts.delete_many(doc! {}).run().checked();
        receipts.insert_many(&kept).run().checked();
    }
    let mut send = |request: Value| {
        let reply = port.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    };

    // Before #207, timeouts started again from zero when a member came back.
    send(apply_timeout("ann", &bob, 1, 3600, "one"));
    send(kick("ann", &bob, 1, "kick"));
    send(proof(&bob, "bob-2", Some(2)));
    send(apply_timeout("ann", &bob, 3, 3600, "two"));
    let restart = |revision: i64| {
        for (name, filter) in [
            (
                "audit",
                doc! {"event":"timeout_applied","targetGeneration":3_i64},
            ),
            ("member_timeouts", doc! {}),
        ] {
            db.collection::<Document>(name)
                .update_one(filter, doc! {"$set":{"revision":revision}})
                .run()
                .checked();
        }
    };
    assert!(!sound(&fixture).contains("timeouts numbered"));
    restart(0);
    let timeout_note =
        "Note member_timeouts: older data, timeouts numbered from zero after joining again: 1";
    assert!(sound(&fixture).contains(timeout_note));
    restart(2);
    damaged(&fixture, "audit: timeouts that are missing: 1");
    restart(1);

    // Uploads are newer than the record of a removed channel, so a message that
    // was posted after one cannot be that old.
    send(replace_channels("ann", 2, catalog));
    send(in_old("second"));
    sound(&fixture);
    send(replace_channels("ann", 3, json!([channel("general", 0)])));
    sound(&fixture);
    removed.delete_many(doc! {}).run().checked();
    damaged(&fixture, "messages: messages in an unknown channel: 2");
    // No forum number shows here that the counter is too low.
    let counter = db.collection::<Document>("chat_counters");
    let low = counter.update_one(doc! {}, doc! {"$set":{"next":1_i64}});
    assert_eq!(low.run().checked().modified_count, 1);
    damaged(
        &fixture,
        "chat_counters: a counter lower than the rows it counted: 1",
    );
}
