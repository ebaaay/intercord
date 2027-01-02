//! Two workers, one database. Each worker serves its own community, so every
//! row and every credential must stay on its side.
use super::{
    apply_timeout, attachment_get, attachment_upload, automod, bots, canonical, check, command,
    community_banner, community_icon, custom_emoji, forum_channels, forum_list, forum_post,
    forum_reply, forum_tags, forum_thread, forum_thread_page, forum_update, hash, init, kick,
    message_embeds, number, onboarding, onboarding_answers, png, polls, post, proof,
    proof_with_discord, renumber, replace_channels, role_icons, role_replace, scheduled_events,
    set_counter, stickers, test_nonce, Checked, Fixture, Port, COMMUNITY, ORIGIN,
};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, DateTime, Document, RawDocumentBuf},
    sync::Database,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, process::Stdio};

pub const SECOND: &str = "0194ad36-298f-7b7a-aee5-a860e50fef24";
/// Never served. It only fills the member collection.
const THIRD: &str = "0194ad36-298f-7b7a-aee5-a860e50fef25";
/// Created at the end, beside the others.
const FOURTH: &str = "0194ad36-298f-7b7a-aee5-a860e50fef26";
const HOUR: i64 = 3_600_000;

/// What the README says the worker's account needs.
pub const WORKER_RIGHTS: &[&str] = &[
    "find",
    "insert",
    "update",
    "remove",
    "listCollections",
    "listIndexes",
];

/// Everything a community stores. The second community must have a row in each,
/// or an unchanged snapshot would say nothing about that collection.
const COLLECTIONS: [&str; 53] = [
    "attachment_dimensions",
    "attachment_nonces",
    "attachments",
    "audit",
    "audit_log",
    "automod_rules",
    "bans",
    "bot_tokens",
    "bots",
    "channel_tombstones",
    "chat_counters",
    "community_banners",
    "community_emoji",
    "community_icons",
    "community_settings",
    "community_stickers",
    "forum_messages",
    "forum_nonces",
    "forum_threads",
    "invites",
    "member_profiles",
    "member_timeouts",
    "members",
    "message_changes",
    "message_embeds",
    "message_limits",
    "message_mentions",
    "message_pins",
    "message_reactions",
    "message_search",
    "message_stickers",
    "messages",
    "nonces",
    "onboarding",
    "onboarding_answers",
    "outbox",
    "ownership",
    "ownership_consents",
    "policies",
    "poll_votes",
    "polls",
    "private_audit_log",
    "proofs",
    "reaction_limits",
    "read_states",
    "role_config",
    "role_icons",
    "scheduled_events",
    "sign_ins",
    "thread_members",
    "thread_sources",
    "upgrades",
    "webhooks",
];

type Rows = BTreeMap<String, Vec<RawDocumentBuf>>;

fn scope(community: &str) -> Document {
    doc! {"origin":ORIGIN,"community":community}
}

/// A full community next door must not use up anyone else's member limit.
fn fill_third(db: &Database) {
    let rows = (0..256).map(|n| {
        let mut id = scope(THIRD);
        id.insert("member", format!("m_{n:043}"));
        doc! {"_id":id,"active":false,"generation":2_i64}
    });
    db.collection::<Document>("members")
        .insert_many(rows)
        .run()
        .checked();
}

/// One counter of the first and second community.
fn counts(db: &Database, collection: &str, field: &str) -> (i64, i64) {
    let read = |community| {
        db.collection::<Document>(collection)
            .find_one(doc! {"_id":scope(community)})
            .run()
            .checked()
            .unwrap()
            .get_i64(field)
            .unwrap()
    };
    (read(COMMUNITY), read(SECOND))
}

pub fn start_second(host: &Fixture) -> Port {
    let mut cmd = command(host);
    cmd.env("INTERCORD_COMMUNITY_ID", SECOND)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut port = Port(cmd.spawn().unwrap());
    assert_eq!(port.send(json!({"op":"ping"}))["communityId"], SECOND);
    assert_eq!(port.send(json!({"op":"settings"}))["name"], "Second");
    port
}

fn seed_invite(db: &Database, community: &str, code: &str) {
    let mut id = scope(community);
    id.insert(
        "digest",
        Binary {
            subtype: BinarySubtype::Generic,
            bytes: Sha256::digest(code.as_bytes()).to_vec(),
        },
    );
    db.collection::<Document>("invites")
        .insert_one(doc! {"_id":id,"revoked":false,"remaining":2_i32,
        "expires":DateTime::now().timestamp_millis() + HOUR})
        .run()
        .checked();
}

fn uses_left(db: &Database, community: &str) -> i32 {
    db.collection::<Document>("invites")
        .find_one(doc! {"_id.community":community})
        .run()
        .checked()
        .unwrap()
        .get_i32("remaining")
        .unwrap()
}

/// The community named in a row's key. Audit keys can nest it one level down.
/// A key that names none fails, so no row can escape the comparison.
fn community_of(row: &Document) -> String {
    let id = row.get_document("_id").unwrap();
    [
        Some(id),
        id.get_document("scope").ok(),
        id.get_document("member").ok(),
    ]
    .into_iter()
    .flatten()
    .find_map(|key| key.get_str("community").ok())
    .expect("row without a community")
    .to_owned()
}

/// The raw BSON of every row and the bytes of every object file that belong to
/// one community.
fn snapshot(host: &Fixture, db: &Database, community: &str) -> Rows {
    let mut out = Rows::new();
    for name in db.list_collection_names().run().checked() {
        let cursor = db
            .collection::<RawDocumentBuf>(&name)
            .find(doc! {})
            .sort(doc! {"_id":1})
            .run()
            .checked();
        for row in cursor {
            let row = row.checked();
            let parsed = Document::try_from(row.as_ref()).unwrap();
            if community_of(&parsed) == community {
                out.entry(name.clone()).or_default().push(row);
            }
        }
    }
    let prefix = hex::encode(Sha256::digest(format!("{ORIGIN}\0{community}")));
    let mut objects = Document::new();
    let mut files: Vec<_> = fs::read_dir(host.dir.join("objects"))
        .unwrap()
        .map(|file| file.unwrap().path())
        .collect();
    files.sort();
    for path in files {
        let name = path.file_name().unwrap().to_str().unwrap();
        if name.starts_with(&prefix) {
            objects.insert(name, hex::encode(fs::read(&path).unwrap()));
        }
    }
    assert!(!objects.is_empty(), "no object files for {community}");
    out.insert(
        "object files".into(),
        vec![RawDocumentBuf::from_document(&objects).unwrap()],
    );
    out
}

/// Name the collection that changed instead of printing its rows.
fn assert_unchanged(before: &Rows, after: &Rows) {
    assert!(before.keys().eq(after.keys()), "collections changed");
    for (name, rows) in before {
        assert!(after[name] == *rows, "{name} changed");
    }
}

/// MongoDB deletes spent proofs once they expire. Keep them for the test.
pub(super) fn keep_proofs(db: &Database) {
    db.collection::<Document>("proofs")
        .update_many(
            doc! {},
            doc! {"$set":{"expires":DateTime::from_millis(
                DateTime::now().timestamp_millis() + HOUR
            )}},
        )
        .run()
        .checked();
}

fn say(seed: &str, channel: &str, nonce: &str, content: &str) -> Value {
    let mut body = post(seed, content);
    body["channel"] = json!(channel);
    body["nonce"] = json!(nonce);
    body
}

fn change(op: &str, seed: &str, channel: &str, message: &str, nonce: &str) -> Value {
    let mut body = json!({"op":op,"session":hash(seed),"channel":channel,"message":message,
        "nonce":nonce});
    if op == "message_edit" {
        body["content"] = json!("edited");
    }
    body
}

fn react(seed: &str, channel: &str, message: &str, reacted: bool) -> Value {
    json!({"op":"react","session":hash(seed),"channel":channel,"message":message,
        "emoji":"👍","reacted":reacted})
}

fn read(seed: &str, channel: &str) -> Value {
    json!({"op":"history","session":hash(seed),"channel":channel})
}

fn mark(seed: &str, revision: i64, message: &str) -> Value {
    json!({"op":"mark_read","session":hash(seed),"revision":revision,
        "marks":[{"channel":"news","message":message,"unread":false}]})
}
fn ban(seed: &str, target: &str) -> Value {
    json!({"op":"ban","session":hash(seed),"target":target,"request_id":"request"})
}

fn owned(op: &str, seed: &str) -> Value {
    json!({"op":op,"session":hash(seed)})
}

fn consent(seed: &str, revision: i64) -> Value {
    json!({"op":"consent_ownership","session":hash(seed),"revision":revision})
}

fn transfer(seed: &str, target: &str, revision: i64) -> Value {
    json!({"op":"transfer_ownership","session":hash(seed),"target":target,
        "target_generation":1,"revision":revision})
}

fn invited(mut join: Value, code: &str) -> Value {
    join["invite"] = json!(hash(code));
    join
}

const DESCRIPTION: &str = "A community for classic games, hardware and high scores.";

/// The first save of a community that starts with this name.
fn settings(seed: &str, from: &str, name: &str, request: &str) -> Value {
    json!({"op":"update_settings","session":hash(seed),"revision":0,
        "from":{"name":from,"description":DESCRIPTION,"direct":true},
        "name":name,"description":null,"direct":false,"request_id":request})
}

/// Back to what every worker of this community expects at its start.
fn restored(seed: &str, from: &str, name: &str) -> Value {
    json!({"op":"update_settings","session":hash(seed),"revision":1,
        "from":{"name":from,"description":null,"direct":false},
        "name":name,"description":DESCRIPTION,"direct":true,"request_id":"request-2"})
}

fn pin(seed: &str, channel: &str, message: &str, pinned: bool) -> Value {
    json!({"op":"pin","session":hash(seed),"channel":channel,"message":message,"pinned":pinned})
}

fn webhook(seed: &str) -> Value {
    json!({"op":"webhook_create","session":hash(seed),"channel":"news","name":"Builds",
        "request_id":"webhook"})
}

/// The same channel IDs for both communities.
fn catalog(slowmode: u32, extra: &[&str]) -> Value {
    let mut channels = forum_channels("Read first.", forum_tags(&[("bug", "Bug", false, false)]));
    let list = channels.as_array_mut().unwrap();
    for (id, slowmode) in [("slow", slowmode)]
        .into_iter()
        .chain(extra.iter().map(|id| (*id, 0)))
    {
        let position = list.len();
        list.push(json!({"id":id,"name":id,"type":"text","parentId":null,
            "position":position,"topic":null,"slowmode":slowmode,"overwrites":[]}));
    }
    channels
}

#[track_caller]
fn posted(port: &mut Port, request: Value, id: &str) {
    let reply = port.send(request);
    assert_eq!(reply["replay"], false, "{reply}");
    assert_eq!(reply["message"]["id"], id);
}

#[track_caller]
fn contents(port: &mut Port, seed: &str, channel: &str, expected: &[&str]) {
    let reply = port.send(read(seed, channel));
    let found: Vec<_> = reply["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["content"].as_str().unwrap())
        .collect();
    assert_eq!(found, expected);
}

/// Everything the owner may do is refused to `member`, whose roles grant no
/// moderation. `target` is an ordinary member who has consented, and both
/// revisions are current, so nothing but the missing ownership is in the way.
#[track_caller]
fn not_owner(
    port: &mut Port,
    (seed, member): (&str, &str),
    revision: i64,
    target: &str,
    transfer_at: i64,
) {
    let keep_role = json!([{"member":member,"generation":1,"roleIds":["writer"]}]);
    for request in [
        owned("roles", seed),
        role_replace(seed, revision, keep_role, json!([])),
        replace_channels(seed, revision, catalog(0, &[])),
        transfer(seed, target, transfer_at),
        apply_timeout(seed, target, 1, 60, "not-owner"),
        kick(seed, target, 1, "not-owner"),
        owned("timeouts", seed),
        owned("editable_settings", seed),
        settings(seed, "Retro Games", "Not owner", "not-owner"),
    ] {
        let op = request["op"].clone();
        assert_eq!(
            port.send(request),
            json!({"ok":false,"error":"denied"}),
            "{op}"
        );
    }
}

/// A session is unknown to the other community's worker.
#[track_caller]
fn foreign_session(port: &mut Port, seed: &str) {
    for request in [
        read(seed, "general"),
        say(seed, "general", &test_nonce(), "foreign"),
        mark(seed, 0, "msg-1"),
        owned("read_state", seed),
        change("message_edit", seed, "general", "msg-1", &test_nonce()),
        change("message_delete", seed, "general", "msg-1", &test_nonce()),
        react(seed, "general", "msg-1", true),
        pin(seed, "general", "msg-1", true),
        json!({"op":"pins","session":hash(seed),"channel":"general"}),
        webhook(seed),
        bots::list(seed),
        bots::create(seed, "Foreign", &["general"]),
        json!({"op":"webhooks","session":hash(seed),"channel":"news"}),
        owned("emojis", seed),
        custom_emoji::add(seed, "retro", &custom_emoji::still("x"), "foreign"),
        stickers::list(seed, COMMUNITY),
        owned("banner_get", seed),
        community_banner::set(seed, Some("same"), None, "foreign"),
        stickers::add(seed, stickers::cat(), &custom_emoji::still("x"), "foreign"),
        owned("events", seed),
        scheduled_events::interest(seed, "e-1", true),
        onboarding::read(seed),
        onboarding_answers::mine(seed),
        owned("auth", seed),
        owned("channels", seed),
        owned("ownership", seed),
        owned("roles", seed),
        owned("editable_settings", seed),
        owned("leave", seed),
        forum_list(seed, "help"),
    ] {
        let op = request["op"].clone();
        let reply = port.send(request);
        assert_eq!(reply["error"], "unauthorized", "{op}");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn communities_sharing_a_database_stay_separate() {
    let fixture = Fixture::create();
    let db = fixture.database();
    assert!(fixture.open(SECOND, "Second"));
    // Everything below needs no more than the README says the worker needs.
    fixture.grant(Some(WORKER_RIGHTS));
    fill_third(&db);
    seed_invite(&db, COMMUNITY, "invite-one");
    seed_invite(&db, SECOND, "invite-two");
    // Named so both communities can use the same nonce.
    let [n1, n2, n3, n4, n5, s1, s2, s3, o1, c1, t1, r1, r2, r3, u1, f1, f2] =
        std::array::from_fn(|_| test_nonce());
    let mut one = Port::start(&fixture);
    let mut two = start_second(&fixture);

    // Ann, Bob, Dan and Eve have one member ID in both communities, so only the
    // community in each key separates their rows. The issuer gives a person a
    // different member ID in each community, as Cara has here.
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let (ann, bob, dan, eve) = (id('a'), id('b'), id('d'), id('f'));
    let (cara_one, cara_two) = (id('c'), id('e'));
    let cara = canonical("cara");

    // Joining the first community does not make anyone a member of the second.
    for (member, seed) in [(&ann, "ann-1"), (&bob, "bob-1"), (&dan, "dan-1")] {
        assert_eq!(one.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(
        two.send(proof(&bob, "bob-early", None)),
        json!({"ok":true,"active":false,"member":bob,"revision":0})
    );
    two.reject(read("bob-early", "general"), "unauthorized");
    for (member, seed) in [(&ann, "ann-2"), (&bob, "bob-2"), (&dan, "dan-2")] {
        assert_eq!(two.send(proof(member, seed, Some(0)))["revision"], 1);
    }

    // An invite works only in the community that issued it.
    let join_one = |seed| proof_with_discord(&cara_one, seed, Some(0), &cara);
    let join_two = |seed| proof_with_discord(&cara_two, seed, Some(0), &cara);
    one.reject(invited(join_one("cara-x1"), "invite-two"), "denied");
    two.reject(invited(join_two("cara-x2"), "invite-one"), "denied");
    assert_eq!((uses_left(&db, COMMUNITY), uses_left(&db, SECOND)), (2, 2));

    // Each community joins once while both have counted the same number of
    // joins, so a write that finds the wrong counter shows up.
    let joins = || counts(&db, "policies", "joins");
    assert_eq!(joins(), (3, 3));
    assert_eq!(
        two.send(invited(join_two("cara-2"), "invite-two"))["revision"],
        1
    );
    assert_eq!((uses_left(&db, COMMUNITY), uses_left(&db, SECOND)), (2, 1));
    assert_eq!(joins(), (3, 4));
    assert_eq!(
        one.send(invited(join_one("cara-1"), "invite-one"))["revision"],
        1
    );
    assert_eq!((uses_left(&db, COMMUNITY), uses_left(&db, SECOND)), (1, 1));
    assert_eq!(joins(), (4, 4));
    assert_eq!(one.send(proof(&eve, "eve-1", Some(0)))["revision"], 1);
    assert_eq!(joins(), (5, 4));
    assert_eq!(two.send(proof(&eve, "eve-2", Some(0)))["revision"], 1);
    assert_eq!(joins(), (5, 5));

    // So does the identity a person resumes with.
    let resume_one = |seed| proof_with_discord(&cara_one, seed, None, &cara);
    let resume_two = |seed| proof_with_discord(&cara_two, seed, None, &cara);
    one.reject(resume_two("cara-y1"), "conflict");
    two.reject(resume_one("cara-y2"), "conflict");
    one.reject(read("cara-y1", "general"), "unauthorized");
    two.reject(read("cara-y2", "general"), "unauthorized");
    for seed in ["ann-1", "bob-1", "cara-1"] {
        foreign_session(&mut two, seed);
    }
    for seed in ["ann-2", "bob-2", "cara-2"] {
        foreign_session(&mut one, seed);
    }

    // Both use the same channel IDs. Only the second has removed "old".
    assert_eq!(
        one.send(replace_channels("ann-1", 0, catalog(3600, &["news"])))["revision"],
        1
    );
    for (revision, extra) in [(0, &["news", "old"][..]), (1, &["news"])] {
        assert_eq!(
            two.send(replace_channels("ann-2", revision, catalog(3600, extra)))["revision"],
            revision + 1
        );
    }

    // Both first threads get the ID that an older worker gave them. Each
    // community also writes while the counters are equal and while the thread
    // revisions are equal, as with the joins above.
    let written = || counts(&db, "chat_counters", "next");
    assert_eq!(written(), (0, 0));
    let open = |port: &mut Port, community: &str, seed: &str, title: &str| {
        let reply = port.send(forum_post(seed, "help", &t1, title, &["bug"], title));
        assert_eq!(reply["ok"], true, "{reply}");
        let created = number(&reply["thread"]["id"]);
        renumber(&db, community, created, 1);
        renumber(&db, community, created + 1, 2);
        set_counter(&db, community, 2);
    };
    let thread = "thread-1";
    open(&mut two, SECOND, "ann-2", "Two");
    assert_eq!(written(), (0, 2));
    open(&mut one, COMMUNITY, "ann-1", "One");
    assert_eq!(written(), (2, 2));
    let answer = |port: &mut Port, seed: &str, nonce: &str, content: &str| {
        let reply = port.send(forum_reply(seed, thread, nonce, content));
        assert_eq!(reply["replay"], false, "{reply}");
    };
    answer(&mut two, "bob-2", &r1, "two reply");
    let (one_next, two_next) = written();
    assert!(one_next == 2 && two_next > 2);
    set_counter(&db, COMMUNITY, two_next);
    answer(&mut one, "bob-1", &r1, "one reply");
    let one_next = written().0;
    assert!(one_next > two_next && written().1 == two_next);
    set_counter(&db, SECOND, one_next);
    answer(&mut one, "bob-1", &r2, "one again");
    assert!(written().0 > one_next && written().1 == one_next);
    let read_threads = |one: &mut Port, two: &mut Port, seeds: [&str; 2], one_thread: &[&str]| {
        for (port, seed, expected) in [
            (one, seeds[0], one_thread),
            (two, seeds[1], &["Two", "two reply"][..]),
        ] {
            let reply = port.send(forum_thread(seed, thread));
            assert_eq!(reply["thread"]["title"], expected[0], "{reply}");
            let found: Vec<_> = reply["messages"]
                .as_array()
                .unwrap()
                .iter()
                .map(|message| message["content"].as_str().unwrap())
                .collect();
            assert_eq!(found, expected);
            let page = port.send(forum_thread_page(seed, thread, None));
            assert_eq!(page["starter"], reply["messages"][0]);
            assert_eq!(
                page["messages"].as_array().unwrap()[..],
                reply["messages"].as_array().unwrap()[1..]
            );
            let list = port.send(forum_list(seed, "help"));
            assert_eq!(list["threads"].as_array().unwrap().len(), 1);
        }
    };
    let mut one_thread = vec!["One", "one reply", "one again"];
    read_threads(&mut one, &mut two, ["bob-1", "bob-2"], &one_thread);

    // The same author, channel and nonce in both: separate messages, sequences
    // and receipts.
    posted(&mut one, say("ann-1", "general", &n1, "one a"), "msg-1");
    posted(&mut one, say("bob-1", "general", &n1, "one b"), "msg-2");
    posted(&mut one, say("ann-1", "general", &n2, "one c"), "msg-3");
    posted(&mut two, say("ann-2", "general", &n1, "two a"), "msg-1");
    let source = |seed| super::text_threads::start(seed, "general", &n1, Some("msg-1"));
    assert_eq!(one.send(source("ann-1"))["thread"]["sourceId"], "msg-1");
    assert_eq!(two.send(source("ann-2"))["thread"]["sourceId"], "msg-1");
    // Bob's private thread, and what the owner does there.
    for (port, bob, owner) in [(&mut one, "bob-1", "ann-1"), (&mut two, "bob-2", "ann-2")] {
        let mut private = super::text_threads::start(bob, "general", &n2, None);
        private["visibility"] = json!("private");
        let private = port.send(private);
        assert_eq!(private["ok"], true, "{private}");
        let add = json!({"op":"thread_member","session":hash(owner),"request_id":"request",
            "thread":private["thread"]["id"],"member":ann,"generation":1,"present":true});
        assert_eq!(port.send(add), json!({"ok":true,"changed":true}));
    }
    posted(&mut one, say("ann-1", "general", &n3, "one d"), "msg-4");
    posted(&mut two, say("bob-2", "general", &n1, "two b"), "msg-2");
    posted(&mut two, say("ann-2", "news", &n1, "two news"), "msg-1");
    let receipts = |one: &mut Port, two: &mut Port, ann_one: &str, ann_two: &str| {
        for (port, seed, own, other) in [
            (one, ann_one, "one a", "two a"),
            (two, ann_two, "two a", "one a"),
        ] {
            let reply = port.send(say(seed, "general", &n1, own));
            assert_eq!(reply["replay"], true, "{reply}");
            assert_eq!(reply["message"]["id"], "msg-1");
            port.reject(say(seed, "general", &n1, other), "conflict");
        }
    };
    receipts(&mut one, &mut two, "ann-1", "ann-2");
    contents(
        &mut one,
        "bob-1",
        "general",
        &["one a", "one b", "one c", "one d"],
    );
    contents(&mut two, "bob-2", "general", &["two a", "two b"]);

    // Bob's wait in one community does not hold up the other.
    posted(&mut one, say("bob-1", "slow", &s1, "one slow"), "msg-1");
    posted(&mut two, say("bob-2", "slow", &s1, "two slow"), "msg-1");
    one.reject(say("bob-1", "slow", &s2, "again"), "rate_limited");
    two.reject(say("bob-2", "slow", &s2, "again"), "rate_limited");
    posted(&mut one, say("ann-1", "slow", &s1, "owner"), "msg-2");

    // Ten quick messages use up Bob's allowance in the first community only.
    let hello = format!("<@{cara}>");
    for n in 1..=10 {
        let burst = say("bob-1", "news", &test_nonce(), &hello);
        posted(&mut one, burst, &format!("msg-{n}"));
    }
    one.reject(
        say("bob-1", "news", &test_nonce(), "too many"),
        "rate_limited",
    );
    posted(&mut two, say("bob-2", "news", &n2, &hello), "msg-2");

    // The same upload gets its own file ID in each.
    let upload = |seed, nonce, data| {
        attachment_upload(seed, "general", nonce, "hello.txt", "text/plain", data)
    };
    let shared_file = one.send(upload("ann-1", &f1, "aGVsbG8="));
    let other_file = two.send(upload("ann-2", &f1, "aGVsbG8="));
    assert_eq!(
        (&shared_file["ok"], &other_file["ok"]),
        (&json!(true), &json!(true))
    );
    assert_ne!(
        other_file["attachment"]["id"],
        shared_file["attachment"]["id"]
    );
    // The same request about another picture. Each keeps the size of its own.
    let picture = test_nonce();
    for (port, seed, width) in [(&mut one, "ann-1", 640), (&mut two, "ann-2", 641)] {
        let data = png(width, 480);
        let request = attachment_upload(seed, "general", &picture, "p.png", "image/png", &data);
        assert_eq!(port.send(request)["ok"], true);
    }
    for (community, width) in [(COMMUNITY, 640), (SECOND, 641)] {
        let rows = db.collection::<Document>("attachment_dimensions");
        let row = rows.find_one(doc! {"_id.community":community}).run();
        assert_eq!(row.checked().unwrap().get_i32("width"), Ok(width));
    }
    let only_one = one.send(upload("ann-1", &f2, "b25lIG9ubHk="))["attachment"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut borrowed = say("ann-2", "general", &test_nonce(), "file");
    borrowed["attachments"] = json!([only_one]);
    two.reject(borrowed, "invalid");
    two.reject(attachment_get("ann-2", &only_one), "denied");
    one.reject(attachment_get("bob-1", &only_one), "denied");

    // Dan is timed out in the second community only. Bob and Cara agree to own
    // it, but Ann keeps it for now.
    assert_eq!(
        two.send(apply_timeout("ann-2", &dan, 1, 3600, "request"))["ok"],
        true
    );
    two.reject(say("dan-2", "general", &test_nonce(), "no"), "denied");
    assert_eq!(one.send(read("dan-1", "general"))["ok"], true);
    // Gus is banned there, and stays a member here.
    let gus = format!("m_{}", "g".repeat(43));
    for (port, seed) in [(&mut one, "gus-1"), (&mut two, "gus-2")] {
        assert_eq!(port.send(proof(&gus, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(two.send(ban("ann-2", &gus))["ok"], true);
    two.reject(proof(&gus, "gus-4", Some(2)), "banned");
    assert_eq!(one.send(read("gus-1", "general"))["ok"], true);
    assert_eq!(one.send(proof(&gus, "gus-3", None))["active"], true);
    assert_eq!(one.send(owned("bans", "ann-1"))["bans"], json!([]));
    for seed in ["bob-2", "cara-2"] {
        assert_eq!(two.send(consent(seed, 0))["ok"], true);
    }

    // The same picture in both, and the same icon of the same role.
    role_icons::add_writer(&db);
    for (port, seed) in [(&mut one, "ann-1"), (&mut two, "ann-2")] {
        let picture = community_icon::set(seed, None, Some("same"), "picture");
        assert_eq!(port.send(picture)["changed"], true);
        let banner = community_banner::set(seed, None, Some("same"), "banner");
        assert_eq!(port.send(banner)["changed"], true);
        let icon = role_icons::set(seed, "writer", None, Some("same"), "icon");
        assert_eq!(port.send(icon)["changed"], true);
    }

    // The same emoji in both, under IDs of their own.
    let picture = custom_emoji::still("same");
    let [emoji_one, emoji_two] = [(&mut one, "ann-1"), (&mut two, "ann-2")].map(|(port, seed)| {
        let added = port.send(custom_emoji::add(seed, "retro", &picture, "emoji"));
        assert_eq!(added["changed"], true, "{added}");
        added["emoji"].as_str().unwrap().to_owned()
    });
    two.reject(custom_emoji::get("ann-2", &emoji_one), "not_found");
    let remove = custom_emoji::remove("ann-1", &emoji_two, "emoji-2");
    one.reject(remove, "not_found");

    // The same for a sticker.
    let dog = json!({"name":"Dog","tags":"dog","description":null});
    let [sticker_one, sticker_two] =
        [(&mut one, "ann-1"), (&mut two, "ann-2")].map(|(port, seed)| {
            stickers::added(port, stickers::add(seed, stickers::cat(), &picture, "s"))
        });
    two.reject(stickers::get("ann-2", &sticker_one), "not_found");
    let remove = stickers::remove("ann-1", &sticker_two, "s-2");
    one.reject(remove, "not_found");

    // Bob reads the same channel in both.
    assert_eq!(two.send(mark("bob-2", 0, "msg-2"))["revision"], 1);
    // Bob changes messages of the same channel, number and nonce in both.
    let [edit, delete, last]: [String; 3] = std::array::from_fn(|_| test_nonce());
    let edited = change("message_edit", "bob-2", "news", "msg-2", &edit);
    assert_eq!(two.send(edited)["ok"], true);
    for reply in [
        two.send(react("ann-2", "news", "msg-1", true)),
        one.send(react("ann-1", "news", "msg-1", true)),
        one.send(react("ann-1", "general", "msg-1", true)),
    ] {
        assert_eq!(reply["reactions"][0]["count"], 1, "{reply}");
    }

    // The same rule in both, about another word.
    for (port, seed, word) in [(&mut one, "ann-1", "north"), (&mut two, "ann-2", "south")] {
        let saved = port.send(automod::save(
            seed,
            0,
            "rules",
            json!([automod::words(&[word])]),
        ));
        assert_eq!(saved["revision"], 1, "{saved}");
    }

    // Only the first one's is broken.
    for (port, seed) in [(&mut one, "bob-1"), (&mut two, "bob-2")] {
        let reply = port.send(say(seed, "news", &test_nonce(), &format!("north {hello}")));
        assert_eq!(reply["ok"], seed == "bob-2", "{reply}");
    }

    // And a bot of the same name.
    let [bot_one, bot_two] = [(&mut one, "ann-1"), (&mut two, "ann-2")]
        .map(|(port, seed)| bots::made(port, bots::create(seed, "Dice", &["general"])).0);
    assert_ne!(bot_one, bot_two);

    // Ann makes the same webhook in both.
    let [hook_one, hook_two] = [(&mut one, "ann-1"), (&mut two, "ann-2")].map(|(port, seed)| {
        let made = port.send(webhook(seed));
        assert_eq!(made["changed"], true, "{made}");
        made["webhook"].clone()
    });
    assert_ne!(hook_one, hook_two);
    // One of the first community's stays when the other is deleted.
    let mut another = webhook("ann-1");
    another["request_id"] = json!("another");
    another["channel"] = json!("general");
    assert_eq!(one.send(another)["changed"], true);

    // Both pin the message with the same number.
    for reply in [
        two.send(pin("ann-2", "news", "msg-1", true)),
        one.send(pin("ann-1", "general", "msg-1", true)),
        one.send(pin("ann-1", "news", "msg-1", true)),
    ] {
        assert_eq!(reply["changed"], true, "{reply}");
    }

    // Both have a poll with the same number, and one vote in each.
    for (port, seed) in [(&mut two, "ann-2"), (&mut one, "ann-1")] {
        let asked = port.send(polls::poll(seed, "general", &test_nonce(), &["Yes", "No"]));
        assert_eq!(asked["ok"], true, "{asked}");
        let message = asked["message"]["id"].as_str().unwrap();
        let voted = port.send(polls::vote(seed, message, &[1]));
        assert_eq!(voted["poll"]["voters"], 1, "{voted}");
        // And a card with the same number.
        let link = "https://one.example/a";
        let mut linked = post(seed, link);
        linked["nonce"] = json!(test_nonce());
        let linked = port.send(linked);
        let message = linked["message"]["id"].as_str().unwrap();
        let card = port.send(message_embeds::card(seed, message, link));
        assert_eq!(card["stored"], true, "{card}");
    }

    // And a message with the sticker of its own community only.
    for (port, seed, here, there) in [
        (&mut one, "ann-1", &sticker_one, &sticker_two),
        (&mut two, "ann-2", &sticker_two, &sticker_one),
    ] {
        let mut post = say(seed, "news", &test_nonce(), "");
        post["stickers"] = json!([there]);
        port.reject(post.clone(), "invalid");
        post["stickers"] = json!([here]);
        assert_eq!(port.send(post)["message"]["stickers"][0]["id"], **here);
    }

    // The same request makes another event in each, and Bob looks forward to both.
    let party = scheduled_events::outside("Party", DateTime::now().timestamp_millis() + 3_600_000);
    let [event_one, event_two] = [(&mut one, "1"), (&mut two, "2")].map(|(port, n)| {
        let request = scheduled_events::create(&format!("ann-{n}"), &party, "party");
        let event = scheduled_events::created(port, request);
        let interest = scheduled_events::interest(&format!("bob-{n}"), &event, true);
        assert_eq!(port.send(interest)["changed"], true);
        event
    });
    assert_ne!(event_one, event_two);
    one.reject(
        scheduled_events::interested("ann-1", &event_two),
        "not_found",
    );

    // Each has questions of its own, and Bob has answered in both.
    for (port, n, community) in [(&mut one, "1", COMMUNITY), (&mut two, "2", SECOND)] {
        let request = onboarding::draft(&format!("ann-{n}"), community, "draft", &["general"]);
        let reply = port.send(request);
        assert_eq!(reply["changed"], true, "{reply}");
        onboarding_answers::keep(&db, community, &bob);
    }

    keep_proofs(&db);
    let second = snapshot(&fixture, &db, SECOND);
    for name in COLLECTIONS {
        assert!(second.contains_key(name), "no {name} rows to compare");
    }
    let observe = |port: &mut Port, seed: &str| {
        [
            port.send(owned("ownership", seed)),
            port.send(owned("roles", seed)),
            port.send(owned("channels", seed)),
            port.send(read(seed, "general")),
            port.send(read(seed, "news")),
            port.send(forum_list(seed, "help")),
            port.send(forum_thread(seed, thread)),
            port.send(owned("timeouts", seed)),
        ]
    };
    let second_view = observe(&mut two, "ann-2");
    assert!(second_view.iter().all(|reply| reply["ok"] == true));
    // Ordered by member ID.
    let moderated = |port: &mut Port, seed: &str| {
        let reply = port.send(owned("timeouts", seed));
        ["members", "timeouts"].map(|list| {
            reply[list]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["member"].as_str().unwrap().to_owned())
                .filter(|member| ![&bot_one, &bot_two].contains(&member))
                .collect::<Vec<_>>()
        })
    };
    let everyone = [&ann, &bob, &dan, &cara_two, &eve].map(String::clone);
    assert_eq!(
        moderated(&mut two, "ann-2"),
        [everyone.to_vec(), vec![dan.clone()]]
    );

    let gone = one.send(react("ann-1", "news", "msg-1", false));
    assert_eq!(
        (&gone["changed"], &gone["reactions"]),
        (&json!(true), &json!([]))
    );
    let gone = one.send(pin("ann-1", "news", "msg-1", false));
    assert_eq!(gone["changed"], true, "{gone}");
    let unhook = |webhook: &Value| {
        json!({"op":"webhook_delete","session":hash("ann-1"),"webhook":webhook,
            "request_id":"unhook"})
    };
    one.reject(unhook(&hook_two), "not_found");
    assert_eq!(one.send(unhook(&hook_one))["changed"], true);
    let kept = two.send(json!({"op":"webhooks","session":hash("ann-2"),"channel":"news"}));
    assert_eq!(kept["webhooks"][0]["id"], hook_two, "{kept}");
    let uninterested = scheduled_events::interest("bob-1", &event_one, false);
    assert_eq!(one.send(uninterested)["changed"], true);
    let cancel = (1, "cancelled");
    let cancel = scheduled_events::update("ann-1", &event_one, cancel, &party, "cancel");
    assert_eq!(one.send(cancel)["revision"], 2);
    let fewer = onboarding::draft("ann-1", COMMUNITY, "fewer", &[]);
    assert_eq!(one.send(fewer)["changed"], true);
    let other = onboarding::draft("ann-1", SECOND, "other", &[]);
    one.reject(other, "not_found");
    // Its row went with the end, so another event takes its place.
    scheduled_events::created(&mut one, scheduled_events::create("ann-1", &party, "next"));
    let mut seen = json!({"op":"message_page","session":hash("ann-2"),"channel":"news"});
    seen["with"] = json!(["reactions", "pins", "mentions"]);
    let seen = two.send(seen);
    let first = &seen["messages"][0];
    assert_eq!(first["pinned"], true);
    assert_eq!(
        seen["messages"][2]["mentions"]["members"],
        json!([cara_two])
    );
    // The same Discord account is another member here.
    let mentions = db.collection::<Document>("message_mentions");
    for (community, cara) in [(COMMUNITY, &cara_one), (SECOND, &cara_two)] {
        let row = mentions.find_one(doc! {"_id.community":community}).run();
        let row = row.checked().unwrap();
        assert_eq!(row.get_array("targets").unwrap(), &[cara.as_str().into()]);
    }
    assert_eq!(
        first["reactions"],
        json!([{"emoji":"👍","count":1,"me":true}])
    );

    // His marks in the first do not count in the second, nor the other way.
    assert_eq!(
        one.send(owned("read_state", "bob-1"))["positions"],
        json!([])
    );
    for (revision, message) in [(0, "msg-1"), (1, "msg-10")] {
        let reply = one.send(mark("bob-1", revision, message));
        assert_eq!(reply["revision"], revision + 1, "{reply}");
    }
    assert_eq!(
        two.send(owned("read_state", "bob-2")),
        json!({"ok":true,"revision":1,"positions":[{"channel":"news","message":"msg-2"}]})
    );
    for (op, message, nonce) in [
        ("message_edit", "msg-2", &edit),
        ("message_delete", "msg-2", &delete),
        ("message_delete", "msg-10", &last),
    ] {
        let reply = one.send(change(op, "bob-1", "news", message, nonce));
        assert_eq!(
            (&reply["ok"], &reply["replay"]),
            (&json!(true), &json!(false))
        );
    }

    // Ownership of the first community moves from Ann to Bob.
    // Bob already consented in the second community with the identical ID and generation.
    let before_foreign_consent = snapshot(&fixture, &db, COMMUNITY);
    assert_eq!(
        one.send(transfer("ann-1", &bob, 0)),
        json!({"ok":false,"error":"denied"}),
        "Other-community consent must be refused for the identical recipient"
    );
    assert_unchanged(&before_foreign_consent, &snapshot(&fixture, &db, COMMUNITY));
    assert_unchanged(&second, &snapshot(&fixture, &db, SECOND));
    assert_eq!(one.send(consent("cara-1", 0))["ok"], true);
    not_owner(&mut one, ("bob-1", &bob), 1, &cara_one, 0);
    assert_eq!(one.send(consent("bob-1", 0))["ok"], true);
    assert_eq!(
        one.send(transfer("ann-1", &bob, 0)),
        json!({"ok":true,"member":bob,"revision":1,"retry":false})
    );
    for seed in ["cara-1", "eve-1"] {
        assert_eq!(one.send(consent(seed, 1))["ok"], true);
    }
    not_owner(&mut one, ("ann-1", &ann), 1, &cara_one, 1);
    one.reject(say("ann-1", "slow", &s3, "waits now"), "rate_limited");

    // Bob uses each owner-only action, and the first community changes in
    // every way the second could notice.
    assert_eq!(one.send(owned("roles", "bob-1"))["revision"], 1);
    let writers = json!([
        {"member":ann,"generation":1,"roleIds":["writer"]},
        {"member":bob,"generation":1,"roleIds":["writer"]}
    ]);
    assert_eq!(
        one.send(role_replace("bob-1", 1, writers, json!([]))),
        json!({"ok":true,"revision":2})
    );
    one.reject(say("cara-1", "general", &c1, "no role"), "denied");
    // Removing "news" and creating "old" is the reverse of the second.
    assert_eq!(
        one.send(replace_channels("bob-1", 2, catalog(0, &["old"]))),
        json!({"ok":true,"revision":3})
    );
    posted(&mut one, say("ann-1", "slow", &s3, "no wait"), "msg-3");
    posted(&mut one, say("bob-1", "old", &o1, "one old"), "msg-1");
    let mut with_file = say("ann-1", "general", &n4, "one e");
    with_file["attachments"] = json!([only_one]);
    posted(&mut one, with_file, "msg-7");
    assert_eq!(one.send(attachment_get("bob-1", &only_one))["ok"], true);
    for request in [
        forum_reply("ann-1", thread, &r3, "one last"),
        forum_update("bob-1", thread, &u1, Some(true), Some(true), None),
        apply_timeout("bob-1", &dan, 1, 60, "request"),
        kick("bob-1", &dan, 1, "request"),
        settings("bob-1", "Retro Games", "First", "request"),
        restored("bob-1", "First", "Retro Games"),
        community_icon::set("bob-1", Some("same"), None, "picture-2"),
        community_icon::set("bob-1", None, Some("other"), "picture-3"),
        community_banner::set("bob-1", Some("same"), Some("other"), "banner-2"),
        custom_emoji::remove("bob-1", &emoji_one, "emoji-2"),
        custom_emoji::add("bob-1", "other", &picture, "emoji-3"),
        stickers::remove("bob-1", &sticker_one, "s-2"),
        stickers::add("bob-1", stickers::cat(), &picture, "s-3"),
        role_icons::set("bob-1", "writer", Some("same"), None, "icon-2"),
        role_icons::set("bob-1", "writer", None, Some("🎉"), "icon-3"),
        ban("bob-1", &gus),
    ] {
        let reply = one.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    }
    let everyone = [&ann, &bob, &cara_one, &eve].map(String::clone);
    assert_eq!(moderated(&mut one, "bob-1"), [everyone.to_vec(), vec![]]);

    let second_after = snapshot(&fixture, &db, SECOND);
    assert_unchanged(&second, &second_after);
    assert_eq!(observe(&mut two, "ann-2"), second_view);
    not_owner(&mut two, ("bob-2", &bob), 2, &cara_two, 0);

    // Restart both workers. Everyone stays signed in, each in their community.
    drop(one);
    drop(two);
    let mut one = Port::start(&fixture);
    let mut two = start_second(&fixture);
    assert_eq!(one.send(read("ann-1", "general"))["ok"], true);
    assert_eq!(two.send(read("ann-2", "general"))["ok"], true);
    one.reject(read("ann-2", "general"), "unauthorized");
    two.reject(read("ann-1", "general"), "unauthorized");
    assert_unchanged(&second, &snapshot(&fixture, &db, SECOND));

    one.reject(resume_two("cara-z1"), "conflict");
    two.reject(resume_one("cara-z2"), "conflict");
    for (port, tag) in [(&mut one, "3"), (&mut two, "4")] {
        for (member, name) in [(&ann, "ann"), (&bob, "bob")] {
            let reply = port.send(proof(member, &format!("{name}-{tag}"), None));
            assert_eq!(reply["active"], true, "{reply}");
        }
    }
    assert_eq!(one.send(resume_one("cara-3"))["active"], true);
    assert_eq!(two.send(resume_two("cara-4"))["active"], true);
    // Dan was kicked from the first community and is timed out in the second.
    let kicked = one.send(proof(&dan, "dan-3", None));
    assert_eq!(
        (&kicked["active"], &kicked["revision"]),
        (&json!(false), &json!(2))
    );
    assert_eq!(two.send(proof(&dan, "dan-4", None))["active"], true);
    two.reject(say("dan-4", "general", &test_nonce(), "no"), "denied");
    for seed in ["ann-3", "bob-3", "cara-3"] {
        foreign_session(&mut two, seed);
    }
    for seed in ["ann-4", "bob-4", "cara-4"] {
        foreign_session(&mut one, seed);
    }

    assert_eq!(observe(&mut two, "ann-4"), second_view);
    not_owner(&mut one, ("ann-3", &ann), 3, &cara_one, 1);
    not_owner(&mut two, ("bob-4", &bob), 2, &cara_two, 0);
    assert_eq!(one.send(owned("roles", "bob-3"))["revision"], 3);
    receipts(&mut one, &mut two, "ann-3", "ann-4");
    two.reject(say("bob-4", "slow", &s2, "again"), "rate_limited");
    two.reject(attachment_get("ann-4", &only_one), "denied");
    one_thread.push("one last");
    read_threads(&mut one, &mut two, ["ann-3", "ann-4"], &one_thread);

    // Ann still runs the second community, and nothing she does there reaches
    // the first.
    keep_proofs(&db);
    let first = snapshot(&fixture, &db, COMMUNITY);
    posted(&mut two, say("ann-4", "slow", &s3, "owner"), "msg-2");
    posted(&mut two, say("cara-4", "general", &c1, "two c"), "msg-5");
    let deleted = change("message_delete", "ann-4", "general", "msg-5", &delete);
    assert_eq!(two.send(deleted)["ok"], true);
    assert_eq!(
        two.send(role_replace("ann-4", 2, json!([]), json!([]))),
        json!({"ok":true,"revision":3})
    );
    assert_eq!(
        two.send(replace_channels("ann-4", 3, catalog(5, &["news"]))),
        json!({"ok":true,"revision":4})
    );
    // Eve belongs to both and has consented only in the first. The second times
    // her out and removes her.
    for request in [
        apply_timeout("ann-4", &eve, 1, 60, "eve"),
        kick("ann-4", &eve, 1, "request"),
        settings("ann-4", "Second", "Second again", "request"),
        restored("ann-4", "Second again", "Second"),
        community_icon::set("ann-4", Some("same"), None, "picture-2"),
        community_icon::set("ann-4", None, Some("same"), "picture-3"),
        community_banner::set("ann-4", Some("same"), Some("other"), "banner-2"),
        custom_emoji::rename("ann-4", &emoji_two, "retro", "arcade", "emoji-2"),
        stickers::update("ann-4", &sticker_two, stickers::cat(), dog, "s-2"),
        role_icons::set("ann-4", "writer", Some("same"), None, "icon-2"),
        role_icons::set("ann-4", "writer", None, Some("same"), "icon-3"),
    ] {
        let reply = two.send(request);
        assert_eq!(reply["ok"], true, "{reply}");
    }
    // Bob's consent from before the first transfer was not spent by it.
    let accepted = |retry| json!({"ok":true,"member":bob,"revision":1,"retry":retry});
    assert_eq!(two.send(transfer("ann-4", &bob, 0)), accepted(false));
    assert_eq!(two.send(transfer("ann-4", &bob, 0)), accepted(true));
    // A retry needs the audit row of its own community. The first has one for
    // the same people and revision.
    let audit = db.collection::<Document>("audit");
    let row = audit
        .find_one_and_delete(doc! {"_id":{"scope":scope(SECOND),"revision":1_i64}})
        .run()
        .checked()
        .unwrap();
    two.reject(transfer("ann-4", &bob, 0), "denied");
    audit.insert_one(row).run().checked();
    assert_unchanged(&first, &snapshot(&fixture, &db, COMMUNITY));

    // The new owner of the first community can also pass it on.
    let second = snapshot(&fixture, &db, SECOND);
    posted(&mut one, say("ann-3", "general", &n5, "one f"), "msg-8");
    assert_eq!(one.send(transfer("bob-3", &cara_one, 1))["revision"], 2);
    assert_eq!(one.send(consent("ann-3", 2))["ok"], true);
    not_owner(&mut one, ("bob-3", &bob), 3, &ann, 2);
    assert_eq!(one.send(owned("roles", "cara-3"))["ok"], true);
    assert_unchanged(&second, &snapshot(&fixture, &db, SECOND));

    // Another community joins them without touching a row of either.
    drop(one);
    drop(two);
    keep_proofs(&db);
    let before = [COMMUNITY, SECOND].map(|id| snapshot(&fixture, &db, id));
    fixture.grant(None);
    for id in [COMMUNITY, SECOND, THIRD] {
        init::refused(fixture.init(id, "Again"), "already ");
    }
    assert!(fixture.init(FOURTH, "Fourth").status.success());
    for (id, before) in [COMMUNITY, SECOND].into_iter().zip(&before) {
        assert_unchanged(before, &snapshot(&fixture, &db, id));
    }
    check(&fixture, true);
    drop(start_second(&fixture));

    // Any one row of a community is enough to refuse it.
    for name in COLLECTIONS {
        db.collection::<Document>(name)
            .delete_many(doc! {})
            .run()
            .checked();
    }
    init::refused(fixture.init(SECOND, "Again"), "already holds files");
    let without_files = || {
        let mut cmd = fixture.init_command(SECOND, "Again");
        cmd.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
        fixture.show(cmd)
    };
    for name in COLLECTIONS {
        // The audit log has several kinds of keys.
        for row in &before[1][name] {
            let rows = db.collection::<RawDocumentBuf>(name);
            rows.insert_one(row).run().checked();
            init::refused(without_files(), &format!("in the collection {name}."));
            rows.delete_many(doc! {}).run().checked();
        }
    }
    // The other community's rows do not stand in its way.
    for name in COLLECTIONS {
        db.collection::<RawDocumentBuf>(name)
            .insert_many(&before[0][name])
            .run()
            .checked();
    }
    assert!(without_files().status.success());
    assert_unchanged(&before[0], &snapshot(&fixture, &db, COMMUNITY));
}
