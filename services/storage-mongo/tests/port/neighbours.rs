//! Commands read their own community, however many others share the database.
use super::message_actions::{delete, edit, page, say};
use super::*;
use intercord_storage_mongo::{commands, schema::collections};

/// Communities with a copy of every row, sorted before and after ours.
const NEIGHBOURS: usize = 150;
/// More than any command here needs, and less than one row per neighbour.
const MOST: i64 = 50;
const DESCRIPTION: &str = "A community for classic games, hardware and high scores.";

/// What members do for themselves. `reactions_remove` is a moderator's, but
/// Discord's audit log has no entry for it either.
const NOT_LOGGED: &str = "\
    attachment_upload consent_ownership discord_post embed_set event_interest forum_post forum_reply join leave mark_read \
    message_edit poll_create poll_end poll_vote post react reactions_remove renew resume revoke \
    thread_leave";

fn id(ch: char) -> String {
    format!("m_{}", ch.to_string().repeat(43))
}

/// Name another community in a key. Audit keys can nest it one level down.
fn moved(row: &Document, community: &str) -> Document {
    let mut row = row.clone();
    let mut key = row.get_document("_id").unwrap().clone();
    if key.contains_key("community") {
        key.insert("community", community);
    } else {
        let field = ["scope", "member"]
            .into_iter()
            .find(|field| key.contains_key(field))
            .expect("row without a community");
        let mut scope = key.get_document(field).unwrap().clone();
        assert!(scope.insert("community", community).is_some());
        key.insert(field, scope);
    }
    row.insert("_id", key);
    row
}

fn add_neighbours(db: &Database) {
    for collection in collections() {
        let rows = db.collection::<Document>(collection.name);
        let ours: Vec<_> = rows
            .find(doc! {})
            .run()
            .checked()
            .map(Checked::checked)
            .collect();
        let copies: Vec<_> = (0..NEIGHBOURS)
            .flat_map(|n| {
                let side = if n % 2 == 0 { "35" } else { "37" };
                let community = format!("0194ad{side}-298f-7b7a-aee5-{n:012x}");
                ours.iter()
                    .map(|row| moved(row, &community))
                    .collect::<Vec<_>>()
            })
            .collect();
        assert!(!copies.is_empty(), "no {} row to copy", collection.name);
        rows.insert_many(copies).run().checked();
    }
}

pub fn number(entry: &Document, field: &str) -> i64 {
    entry.get(field).map_or(0, |value| {
        value
            .as_i64()
            .or_else(|| value.as_i32().map(i64::from))
            .unwrap()
    })
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn no_command_reads_the_rows_of_other_communities() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    let mut channels = forum_channels("Read first.", forum_tags(&[("bug", "Bug", false, false)]));
    channels.as_array_mut().unwrap().extend([
        json!({"id":"talk","name":"talk","type":"voice",
            "parentId":null,"position":2,"topic":null,"slowmode":0,"overwrites":[]}),
        json!({"id":"top","name":"Top","type":"category",
            "parentId":null,"position":3,"topic":null,"slowmode":0,"overwrites":[]}),
        json!({"id":"notes","name":"notes","type":"text",
            "parentId":"top","position":4,"topic":null,"slowmode":0,"overwrites":[]}),
    ]);
    // Ann owns the community. Every collection gets a row, so that a walk over any
    // of them shows up.
    for ch in ['a', 'b', 'c', 'd', 'e', 'g', 'h'] {
        let joined = port.send(proof(&id(ch), &ch.to_string(), Some(0)));
        assert_eq!(joined["revision"], 1, "{joined}");
    }
    let mut ok = |request: Value| {
        let reply = port.send(request.clone());
        assert_eq!(reply["ok"], true, "{request}: {reply}");
        reply
    };
    let mut before = channels.clone();
    before.as_array_mut().unwrap().push(
        json!({"id":"old","name":"old","type":"text","parentId":null,"position":5,
            "topic":null,"slowmode":0,"overwrites":[]}),
    );
    ok(replace_channels("a", 0, before));
    ok(replace_channels("a", 1, channels.clone()));
    let upload = |nonce: &str, data: &str| {
        attachment_upload("b", "general", nonce, "a.txt", "text/plain", data)
    };
    let picture = attachment_upload(
        "b",
        "general",
        &test_nonce(),
        "a.png",
        "image/png",
        &png(640, 480),
    );
    let file = ok(picture)["attachment"]["id"].clone();
    let thread = ok(forum_post(
        "b",
        "help",
        &test_nonce(),
        "Title",
        &["bug"],
        "Text",
    ));
    let thread = thread["thread"]["id"].as_str().unwrap().to_owned();
    ok(forum_reply("b", &thread, &test_nonce(), "Reply"));
    let hello = ok(post("b", "Hello"))["message"]["id"].clone();
    let hello = hello.as_str().unwrap();
    ok(super::text_threads::start(
        "a",
        "general",
        &test_nonce(),
        Some(hello),
    ));
    let mut private = forum_post("b", "general", &test_nonce(), "Private", &[], "Text");
    private["visibility"] = json!("private");
    let private = ok(private)["thread"]["id"].clone();
    let id_of = private.as_str().unwrap();
    ok(forum_update(
        "a",
        id_of,
        &test_nonce(),
        None,
        None,
        Some(true),
    ));
    let in_thread = |op: &str| json!({"op":op,"session":hash("b"),"thread":private});
    let mut add = in_thread("thread_member");
    add["session"] = json!(hash("a"));
    add["member"] = json!(id('c'));
    add["generation"] = json!(1);
    add["present"] = json!(true);
    add["request_id"] = json!("t-1");
    let mut go = in_thread("thread_leave");
    go["request_id"] = json!("t-2");
    // The first edit, deletion and ban each create a collection.
    let slip = ok(say("b", "general", "slip", "Slip"))["message"]["id"].clone();
    ok(edit(
        "b",
        "general",
        hello,
        "e-1",
        &format!("Hello <@{}>", canonical(&id('a'))),
    ));
    ok(delete("b", "general", slip.as_str().unwrap(), "d-1"));
    let by_owner = |op: &str, target: char, request: &str| json!({"op":op,"session":hash("a"),"target":id(target),"request_id":request});
    let mut named = proof(&id('b'), "named", None);
    named["profile"] = json!({"global_name":"Bea"});
    ok(named);
    ok(by_owner("ban", 'g', "ban-1"));
    ok(apply_timeout("a", &id('d'), 1, 600, "timeout-1"));
    ok(automod::save(
        "a",
        0,
        "m-1",
        json!([automod::words(&["bad"])]),
    ));
    ok(json!({"op":"consent_ownership","session":hash("c"),"revision":0}));
    let invite = |code: &str| {
        json!({"op":"invite_create","session":hash("a"),"digest":hash(code),"max_age":3600,
        "max_uses":1,"request_id":code})
    };
    ok(community_icon::set("a", None, Some("one"), "p-1"));
    ok(community_banner::set("a", None, Some("one"), "p-1"));
    role_icons::add_writer(&db);
    ok(role_icons::set("a", "writer", None, Some("one"), "o-1"));
    let made = ok(invite("i-1"))["invite"]["id"].clone();
    let emoji = |name: &str| custom_emoji::add("a", name, &custom_emoji::still(name), name);
    let old = ok(emoji("old"))["emoji"].clone();
    let sticker = stickers::add("a", stickers::cat(), &custom_emoji::still("one"), "t-1");
    let sticker = ok(sticker)["sticker"].as_str().unwrap().to_owned();
    let dog = json!({"name":"Dog","tags":"dog","description":null});
    let mut with_sticker = post("b", "");
    with_sticker["nonce"] = json!(test_nonce());
    with_sticker["stickers"] = json!([sticker]);
    ok(with_sticker);
    let old = old.as_str().unwrap();

    let by = |op: &str, seed: &str| json!({"op":op,"session":hash(seed)});
    let mut again = post("b", &format!("Again <@{}> @everyone", canonical(&id('a'))));
    again["nonce"] = json!(test_nonce());
    let mut admit = by("voice_admit", "a");
    admit["channel"] = json!("talk");
    admit["seat"] = json!("listen");
    let mut consent = by("consent_ownership", "b");
    consent["revision"] = json!(0);
    let mut transfer = by("transfer_ownership", "a");
    transfer["target"] = json!(id('b'));
    transfer["target_generation"] = json!(1);
    transfer["revision"] = json!(0);
    let mut revoke = by("invite_revoke", "a");
    revoke["invite"] = made;
    revoke["request_id"] = json!("i-3");
    let mut release = by_owner("remove_timeout", 'd', "timeout-3");
    release["target_generation"] = json!(1);
    let by_manager = |op: &str, channel: &str, request: &str| json!({"op":op,"session":hash("a"),"channel":channel,"request_id":request});
    let read = |op: &str| json!({"op":op,"session":hash("a"),"channel":"notes"});
    let mut rename = by_manager("update_channel", "notes", "c-2");
    rename["changes"] = json!({"name":{"from":"notes","to":"news"}});
    let (inside, outside) = (
        json!({"parent":"top","after":null}),
        json!({"parent":null,"after":"general"}),
    );
    let mut permit = by_manager("update_channel_permissions", "notes", "c-3");
    permit["changes"] = json!([{"type":"member","id":id('b'),"from":{"allow":"0","deny":"0"},
        "to":{"allow":"0","deny":"2048"}}]);
    let mut sync = by_manager("sync_channel_permissions", "notes", "c-4");
    sync["from"] = json!([{"type":"member","id":id('b'),"allow":"0","deny":"2048"}]);
    let mut shift = by_manager("move_channel", "notes", "c-5");
    shift["from"] = inside;
    shift["to"] = outside;
    let mut remove = by_manager("delete_channel", "notes", "c-6");
    remove["name"] = json!("news");
    let reaction = json!({"op":"react","session":hash("b"),"channel":"general",
        "message":hello,"emoji":"👍","reacted":true});
    let reaction_remove = json!({"op":"reactions_remove","session":hash("a"),
        "channel":"general","message":hello,"nonce":"r-1"});
    let reactors = json!({"op":"reactors","session":hash("b"),"channel":"general",
        "message":hello,"emoji":"👍"});
    let mut seed_reaction = reaction.clone();
    seed_reaction["session"] = json!(hash("a"));
    ok(seed_reaction);
    let pin = |seed: &str, pinned: bool| {
        json!({"op":"pin","session":hash(seed),"channel":"general","message":hello,
            "pinned":pinned})
    };
    ok(pin("a", true));
    let poll = || super::polls::poll("a", "general", &test_nonce(), &["Yes", "No"]);
    let asked = ok(poll())["message"]["id"].clone();
    let asked = asked.as_str().unwrap();
    ok(super::polls::vote("b", asked, &[1]));
    let link = "https://one.example/a";
    let [carded, linked] = [(); 2].map(|()| {
        let mut linked = post("a", link);
        linked["nonce"] = json!(test_nonce());
        let linked = ok(linked)["message"]["id"].clone();
        linked.as_str().unwrap().to_owned()
    });
    let linked = linked.as_str();
    ok(super::message_embeds::pictured(
        "a",
        &carded,
        link,
        &super::message_embeds::picture(),
    ));
    let webhook = |request: &str| {
        json!({"op":"webhook_create","session":hash("a"),"channel":"general","name":"Builds",
            "request_id":request})
    };
    let hook = ok(webhook("h-1"))["webhook"].clone();
    let on_hook = |op: &str, request: &str| json!({"op":op,"session":hash("a"),"webhook":hook,"request_id":request});
    let mut rename_hook = on_hook("webhook_update", "h-3");
    rename_hook["changes"] = json!({"name":{"from":"Builds","to":"Releases"}});
    let bot = ok(bots::create("a", "Dice", &["general"]))["bot"].clone();
    let bot = bot.as_str().unwrap();
    let soon = DateTime::now().timestamp_millis() + 3_600_000;
    let party = scheduled_events::outside("Party", soon);
    let event = ok(scheduled_events::create("a", &party, "e-1"))["event"].clone();
    let event = event.as_str().unwrap();
    let mut two_roles = role_replace("a", 2, json!([]), json!([]));
    two_roles["roles"].as_array_mut().unwrap().push(
        json!({"id":"helper","name":"Helper","position":2,"color":null,"hoist":false,
            "permissions":"0"}),
    );
    channels[0]["topic"] = json!("Another topic");
    let mut shown = say("b", "general", "shown", "");
    shown["attachments"] = json!([file]);
    ok(shown);
    ok(onboarding::draft("a", COMMUNITY, "q-1", &["general"]));
    onboarding_answers::keep(&db, COMMUNITY, &id('b'));
    add_neighbours(&db);
    let with_icons = |mut request: Value| {
        request["roleIcons"] = json!(true);
        request
    };
    let mut everything = page("b", "general");
    everything["with"] = json!([
        "reactions",
        "pins",
        "mentions",
        "dimensions",
        "polls",
        "stickers",
        "embeds"
    ]);
    let requests = [
        json!({"op":"ping"}),
        json!({"op":"settings"}),
        by("auth", "b"),
        by("channels", "b"),
        with_icons(by("directory", "b")),
        with_icons(discord_guild::request("b", COMMUNITY)),
        by("ownership", "a"),
        by("roles", "a"),
        json!({"op":"read_state","session":hash("b")}),
        json!({"op":"mark_read","session":hash("b"),"revision":0,
            "marks":[{"channel":"general","message":"msg-1","unread":false}]}),
        history("b"),
        history_page("b", None),
        again,
        everything,
        json!({"op":"message_window","session":hash("b"),"channel":"general",
            "from":{"around":hello},"limit":50,"with":["reactions", "pins", "mentions", "polls", "stickers", "embeds"]}),
        json!({"op":"search","session":hash("b"),"content":"Hello","author":id('b')}),
        discord_history::page("b", COMMUNITY, "general", 4),
        discord_post::write("b", "general", "v10", "Hello"),
        super::message_embeds::picture_of("b", &carded, &super::message_embeds::picture()),
        super::message_embeds::wanted("a", linked),
        super::message_embeds::card("a", linked, link),
        reaction,
        reactors,
        reaction_remove,
        webhook("h-2"),
        json!({"op":"webhooks","session":hash("a"),"channel":"general"}),
        bots::create("a", "Third", &["general"]),
        bots::list("a"),
        bots::on("bot_renew", "a", bot),
        bots::on("bot_delete", "a", bot),
        rename_hook,
        on_hook("webhook_renew", "h-4"),
        on_hook("webhook_delete", "h-5"),
        pin("a", false),
        super::polls::vote("b", asked, &[2]),
        super::polls::end("a", asked),
        poll(),
        json!({"op":"pins","session":hash("b"),"channel":"general"}),
        scheduled_events::events("b"),
        scheduled_events::interest("b", event, true),
        scheduled_events::interested("b", event),
        scheduled_events::update("a", event, (1, "active"), &party, "e-2"),
        scheduled_events::create("a", &party, "e-3"),
        onboarding::read("b"),
        onboarding::draft("a", COMMUNITY, "q-2", &[]),
        onboarding_answers::mine("b"),
        json!({"op":"channel_read","session":hash("b"),"channel":"general"}),
        json!({"op":"channel_readers","channel":"general","sessions":[hash("a"),hash("b"),hash("c")]}),
        edit(
            "b",
            "general",
            hello,
            "e-2",
            &format!("Bye <@{}>", canonical(&id('c'))),
        ),
        delete("a", "general", hello, "d-2"),
        upload(&test_nonce(), "Yg=="),
        attachment_get("b", file.as_str().unwrap()),
        forum_list("b", "help"),
        forum_post("b", "help", &test_nonce(), "Other", &["bug"], "Text"),
        forum_reply("b", &thread, &test_nonce(), "Reply"),
        forum_thread("b", &thread),
        forum_thread_page("b", &thread, None),
        forum_update("a", &thread, &test_nonce(), Some(true), None, None),
        add,
        in_thread("thread_members"),
        go,
        observe_timeouts("a"),
        admit,
        json!({"op":"voice_review","seats":[
            {"member":id('a'),"generation":1,"channel":"talk","seat":"listen"}
        ]}),
        invite("i-2"),
        by("invites", "a"),
        revoke,
        two_roles,
        replace_channels("a", 3, channels),
        by("role_settings", "a"),
        json!({"op":"role_move","session":hash("a"),"from":["helper","writer"],"to":["writer","helper"],
            "request_id":"r-0"}),
        json!({"op":"role_create","session":hash("a"),"name":"Plans","color":null,
            "hoist":false,"permissions":"0","request_id":"r-1"}),
        json!({"op":"role_update","session":hash("a"),"role":"writer","request_id":"r-2",
            "from":{"name":"Writer"},"to":{"name":"Author"}}),
        json!({"op":"member_role","session":hash("a"),"member":id('b'),"generation":1,
            "role":"writer","give":true,"request_id":"r-1"}),
        json!({"op":"role_icon_get","session":hash("b"),"role":"writer"}),
        role_icons::set("a", "writer", Some("one"), Some("🎉"), "o-2"),
        json!({"op":"role_delete","session":hash("a"),"role":"writer","request_id":"r-3"}),
        read("channel_settings"),
        read("channel_permissions"),
        json!({"op":"create_channel","session":hash("a"),"name":"plans","type":"text",
            "parent":"top","request_id":"c-1"}),
        rename,
        permit,
        sync,
        shift,
        remove,
        by("editable_settings", "a"),
        json!({"op":"icon_get"}),
        community_icon::set("a", Some("one"), Some("two"), "p-2"),
        by("banner_get", "b"),
        community_banner::set("a", Some("one"), Some("two"), "p-2"),
        by("emojis", "b"),
        custom_emoji::get("b", old),
        emoji("new"),
        custom_emoji::rename("a", old, "old", "older", "e-3"),
        custom_emoji::remove("a", old, "e-4"),
        stickers::list("b", COMMUNITY),
        stickers::get("b", &sticker),
        stickers::add("a", stickers::cat(), &custom_emoji::still("new"), "t-2"),
        stickers::update("a", &sticker, stickers::cat(), dog, "t-3"),
        stickers::remove("a", &sticker, "t-4"),
        json!({"op":"update_settings","session":hash("a"),"revision":0,
            "from":{"name":"Retro Games","description":DESCRIPTION,"direct":true},
            "name":"Arcade","description":DESCRIPTION,"direct":true,"request_id":"s-1"}),
        proof(&id('f'), "f", Some(0)),
        proof(&id('b'), "b-2", None),
        json!({"op":"renew","session":hash("b-2"),"next":hash("b-3")}),
        apply_timeout("a", &id('c'), 1, 60, "timeout-2"),
        release,
        kick("a", &id('e'), 1, "kick-1"),
        by_owner("ban", 'h', "ban-2"),
        by("bans", "a"),
        // Fewer than there are by now, so that a page alone is not MOST.
        json!({"op":"audit_log","session":hash("a"),"limit":20}),
        by("automod_rules", "a"),
        automod::save("a", 1, "m-2", json!([automod::words(&["worse"])])),
        by_owner("unban", 'g', "unban-1"),
        consent,
        transfer,
        by("leave", "a"),
        by("revoke", "b-3"),
    ];
    // It needs seven channels. A test in `onboarding_answers.rs` looks at its reads.
    let missing = ["onboarding_answer"];
    let mut listed: Vec<_> = requests.iter().map(|r| r["op"].as_str().unwrap()).collect();
    listed.sort_unstable();
    let mut every: Vec<_> = commands().map(|command| command.op).collect();
    every.retain(|op| !missing.contains(op));
    every.sort_unstable();
    assert_eq!(listed, every, "each command needs one request in this test");

    let mut wide = vec![];
    let mut look = |op: &str, entries: &[Document]| {
        for entry in entries {
            let read = (number(entry, "docsExamined"), number(entry, "keysExamined"));
            let plan = entry.get_str("planSummary").unwrap_or_default();
            // A scan that stops at the first match can be short by luck.
            if read.0 > MOST || read.1 > MOST || plan.contains("COLLSCAN") {
                let ns = entry.get_str("ns").unwrap();
                wide.push(format!("{op} {ns} {plan}: {read:?} rows and keys"));
            }
        }
    };
    // Not a command of the gateway, but it reads by range too.
    let entries = fixture.profiled(|| super::upgrade::upgrade(&fixture));
    let read = |name: &str| {
        let ns = format!("intercord.{name}");
        entries.iter().any(|entry| entry.get_str("ns") == Ok(&ns))
    };
    assert!(["attachments", "messages", "upgrades"]
        .into_iter()
        .all(read));
    look("--upgrade", &entries);
    let (mut logged, mut not_logged) = (vec![], vec![]);
    for request in requests {
        let op = request["op"].as_str().unwrap().to_owned();
        let entries = fixture.profiled(|| {
            ok(request);
        });
        look(&op, &entries);
        let writes = |entry: &&Document| {
            ["insert", "update", "remove"].contains(&entry.get_str("op").unwrap())
        };
        let mut written = entries.iter().filter(writes).peekable();
        if written.peek().is_some() {
            let log = |entry: &Document| {
                let ns = entry.get_str("ns").unwrap();
                ["intercord.audit_log", "intercord.private_audit_log"].contains(&ns)
            };
            let list = if written.any(log) {
                &mut logged
            } else {
                &mut not_logged
            };
            list.push(op);
        }
    }
    // Each command that writes has an entry in the audit log or a place here.
    logged.sort_unstable();
    not_logged.sort_unstable();
    assert_eq!(
        logged.join(" "),
        "apply_timeout automod_save ban banner_set bot_create bot_delete bot_renew create_channel delete_channel emoji_add emoji_remove \
         emoji_rename event_create event_update forum_update icon_set invite_create \
         invite_revoke kick member_role message_delete move_channel onboarding_set pin remove_timeout \
         replace_channels replace_roles role_create role_delete role_icon_set role_move role_update \
         sticker_add sticker_remove sticker_update sync_channel_permissions thread_member transfer_ownership unban update_channel \
         update_channel_permissions update_settings webhook_create webhook_delete webhook_renew \
         webhook_update"
    );
    assert_eq!(
        not_logged.join(" "),
        NOT_LOGGED,
        "log the action or name it here"
    );
    assert!(wide.is_empty(), "{wide:#?}");
}
