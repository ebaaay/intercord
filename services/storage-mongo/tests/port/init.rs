//! `intercord-mongo --init` against a real server: what it creates, what it
//! refuses, and what is left when it is stopped or runs twice.
use super::fixture::OnTerminal;
use super::{
    advice, check, history, post, proof, two_communities::WORKER_RIGHTS, Checked, Fixture, Port,
    COMMUNITY, ORIGIN,
};
use intercord_storage_mongo::schema::collections;
use mongodb::{
    bson::{doc, Bson, Document},
    sync::Database,
};
use std::{
    collections::BTreeMap,
    fs,
    os::unix::fs::{symlink, PermissionsExt},
    process::{Child, Output},
    thread,
    time::{Duration, Instant},
};

const OTHER: &str = "0194ad36-298f-7b7a-aee5-a860e50fef99";
const SEEDED: [&str; 5] = [
    "chat_counters",
    "community_settings",
    "policies",
    "role_config",
    "upgrades",
];

/// Every collection and index that a community needs, by the server's names.
/// Written out by hand on purpose. The table in schema.rs drives `--init`, the
/// checks and the other tests, so an entry lost there would go unnoticed.
const EXPECTED: [(&str, &[&str]); 53] = [
    ("attachment_dimensions", &[]),
    ("attachment_nonces", &[]),
    ("attachments", &[]),
    (
        "audit",
        &["_id.origin_1__id.community_1_channel_1_actor_1_event_1_createdAt_-1"],
    ),
    ("audit_log", &[]),
    ("automod_rules", &[]),
    (
        "bans",
        &["_id.origin_1__id.community_1_discord_id_1 unique partial"],
    ),
    ("bot_tokens", &[]),
    ("bots", &[]),
    ("channel_tombstones", &[]),
    ("chat_counters", &[]),
    ("community_banners", &[]),
    ("community_emoji", &[]),
    ("community_icons", &[]),
    ("community_settings", &[]),
    ("community_stickers", &[]),
    ("forum_messages", &[]),
    ("forum_nonces", &[]),
    ("forum_threads", &[
        "_id.origin_1__id.community_1_channel_1_archived_1_archivesAt_1__id.thread_1",
        "_id.origin_1__id.community_1_channel_1_archived_1_pinned_-1_activityOrder_-1__id.thread_-1",
        "_id.origin_1__id.community_1_channel_1_archived_1_pinned_-1_createdOrder_-1__id.thread_-1",
    ]),
    ("invites", &[]),
    ("member_profiles", &[]),
    ("member_timeouts", &[]),
    (
        "members",
        &["_id.origin_1__id.community_1_discord_id_1 unique partial"],
    ),
    ("message_changes", &[]),
    ("message_embeds", &[]),
    ("message_limits", &[]),
    (
        "message_mentions",
        &["_id.origin_1__id.community_1_targets_1__id.channel_1__id.seq_1"],
    ),
    ("message_pins", &[]),
    ("message_reactions", &[]),
    (
        "message_search",
        &["_id.origin_1__id.community_1_tokens_1__id.channel_1_at_-1__id.seq_-1"],
    ),
    ("message_stickers", &[]),
    (
        "messages",
        &[
            "_id.origin_1__id.community_1__id.channel_1__id.seq_-1 partial",
            "_id.origin_1__id.community_1__id.channel_1_attachments.id_1 partial",
            "_id.origin_1__id.community_1__id.channel_1_author_1_createdAt_-1",
            "_id.origin_1__id.community_1__id.channel_1_bucket_1_messageId_-1",
        ],
    ),
    (
        "nonces",
        &["_id.origin_1__id.community_1__id.channel_1__id.author_1_seq_1"],
    ),
    ("onboarding", &[]),
    ("onboarding_answers", &[]),
    ("outbox", &[]),
    ("ownership", &[]),
    ("ownership_consents", &[]),
    ("policies", &[]),
    ("poll_votes", &[]),
    ("polls", &[]),
    ("private_audit_log", &[]),
    ("proofs", &["expires_1 expiry"]),
    ("reaction_limits", &[]),
    ("read_states", &[]),
    ("role_config", &[]),
    ("role_icons", &[]),
    ("scheduled_events", &[]),
    (
        "sign_ins",
        &["_id.origin_1__id.community_1_keys_1", "expires_1 expiry"],
    ),
    (
        "thread_members",
        &["_id.origin_1__id.community_1__id.thread_1__id.member_1"],
    ),
    ("thread_sources", &[]),
    ("upgrades", &[]),
    ("webhooks", &[]),
];

/// The names of a collection's own indexes, with the options that matter.
fn index_names(db: &Database, collection: &str) -> Vec<String> {
    let mut names = Vec::new();
    for index in db
        .run_cursor_command(doc! {"listIndexes":collection})
        .run()
        .checked()
    {
        let index = index.checked();
        let mut name = index.get_str("name").unwrap().to_owned();
        for (option, label) in [
            ("unique", " unique"),
            ("partialFilterExpression", " partial"),
            ("expireAfterSeconds", " expiry"),
        ] {
            if index.contains_key(option) {
                name += label;
            }
        }
        if name != "_id_" {
            names.push(name);
        }
    }
    names.sort();
    names
}

/// The complete text of each refusal, before and after its one variable part.
/// Driver errors can contain key material, so nothing else may appear.
const REFUSALS: &[(&str, &str)] = &[
    (
        "",
        "\nUsage: intercord-mongo --init --name <text> --join open|invite \
         [--description <text>]\n       intercord-mongo --owner-invite\n       \
         intercord-mongo --verify\n       \
         intercord-mongo --backup [--keep <number>] <directory>\n       \
         intercord-mongo --check-backup <backup> [<earlier backup>]\n       \
         intercord-mongo --restore <backup> [--accept-problems <code>]\n       \
         intercord-mongo --remove-unfinished-restore <backup> \
         [--accept-problems <code>]\n\n\
         --join applies once the owner has joined with the invite that --init shows:\n  \
         --join open    anyone can join\n  \
         --join invite  people need an invite, which the owner can create through the host",
    ),
    (
        "",
        " is missing or not valid. Use the same settings as for the worker.",
    ),
    (
        "MongoDB does not seem to be running: its socket ",
        " does not exist. Nothing was changed. Start MongoDB, or correct INTERCORD_MONGO_URI_FILE.",
    ),
    (
        "This community already has data in the collection ",
        ". Nothing in it was changed.",
    ),
    (
        "INTERCORD_ATTACHMENT_OBJECT_DIR already holds files of this community, but the database \
         does not hold its data. Restore the database, or use another directory.",
        "",
    ),
    (
        "The collection ",
        ". No community was created.",
    ),
    (
        "MongoDB refused to sign in. Check the user and password in the file that \
         INTERCORD_MONGO_URI_FILE names, and that the user exists. Nothing was changed.",
        "",
    ),
    (
        "The database user lacks a right that this command needs. No community was changed.",
        "",
    ),
    (
        "MongoDB is not available as a writable primary of the replica set intercord, or a request \
         failed. No community was changed. If MongoDB has just started, wait a few seconds. It is \
         safe to run the command again.",
        "",
    ),
    (
        "The owner invite is shown only on a terminal, so that it does not end up in a file or a \
         log. Run this command in a terminal, for example with ssh -t.",
        "",
    ),
    ("This community does not exist. Run --init.", ""),
    (
        "The stored data of this community is damaged. Nothing was changed. Run --check, and \
         restore a backup if it fails.",
        "",
    ),
    (
        "Someone has already joined this community, so it cannot get an owner invite. Nothing was \
         changed.",
        "",
    ),
];

/// A refusal says why on stderr, and nothing else there or on stdout.
#[track_caller]
pub fn refused(output: Output, reason: &str) {
    assert!(!output.status.success() && output.stdout.is_empty());
    let errors = String::from_utf8(output.stderr).unwrap();
    assert!(errors.contains(reason), "{errors}");
    let known = REFUSALS.iter().any(|(before, after)| {
        let variable = errors
            .strip_prefix(before)
            .and_then(|rest| rest.strip_suffix('\n')?.strip_suffix(after));
        variable.is_some_and(|text| {
            text.len() <= 180
                && text
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || " _-./,:".contains(c))
        })
    });
    assert!(known, "not a complete known refusal: {errors}");
}

/// Everything in the database: collections, options, indexes and rows.
pub fn contents(db: &Database) -> BTreeMap<String, Vec<Document>> {
    let list = |command: Document| -> Vec<Document> {
        db.run_cursor_command(command)
            .run()
            .checked()
            .map(|row| row.checked())
            .collect()
    };
    let mut found = BTreeMap::new();
    for entry in list(doc! {"listCollections":1}) {
        let name = entry.get_str("name").unwrap().to_owned();
        let mut all = vec![entry.clone()];
        // The server keeps view definitions where the account cannot read them.
        if entry.get_str("type") == Ok("collection") && !name.starts_with("system.") {
            all.extend(list(doc! {"listIndexes":&name}));
            all.extend(list(doc! {"find":&name,"sort":{"_id":1}}));
        }
        found.insert(name, all);
    }
    found
}

fn clear(db: &Database) {
    for name in db.list_collection_names().run().checked() {
        if !name.starts_with("system.") {
            db.collection::<Document>(&name).drop().run().checked();
        }
    }
}

/// The collections that hold a row of the fixture's community.
fn seeded(db: &Database) -> Vec<&'static str> {
    collections()
        .iter()
        .map(|collection| collection.name)
        .filter(|name| {
            let rows = db.collection::<Document>(name);
            rows.find_one(doc! {"_id.origin":ORIGIN,"_id.community":COMMUNITY})
                .run()
                .checked()
                .is_some()
        })
        .collect()
}

fn name(db: &Database) -> String {
    db.collection::<Document>("community_settings")
        .find_one(doc! {"_id":super::key()})
        .run()
        .checked()
        .unwrap()
        .get_str("name")
        .unwrap()
        .to_owned()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn creates_what_the_worker_needs() {
    let mut fixture = Fixture::empty(&[]);
    check(&fixture, false);
    // Bad arguments and settings stop it before it reaches the database.
    for (flag, value) in [("--name", "again"), ("--icon", "x")] {
        let mut cmd = fixture.init_command(COMMUNITY, "Retro Games");
        cmd.args([flag, value]);
        refused(fixture.show(cmd), "Usage:");
    }
    refused(fixture.init(COMMUNITY, "Retro\u{202e}"), "--name needs");
    refused(fixture.init("not valid", "A"), "INTERCORD_COMMUNITY_ID");
    refused(fixture.init("retro", "A"), "INTERCORD_COMMUNITY_ID");
    for (setting, value) in [
        ("INTERCORD_ORIGIN", "http://intercord.test"),
        ("INTERCORD_MONGO_URI_FILE", "uri"),
        ("INTERCORD_ATTACHMENT_OBJECT_DIR", "/nowhere"),
        ("INTERCORD_ATTACHMENT_MAX_FILES", "0"),
    ] {
        let mut cmd = fixture.init_command(COMMUNITY, "A");
        cmd.env(setting, value);
        refused(fixture.show(cmd), setting);
    }
    let uri = fs::read_to_string(fixture.dir.join("uri")).unwrap();
    let password = uri.split([':', '@']).nth(2).unwrap();
    let wrong = fixture.dir.join("wrong");
    fs::write(&wrong, uri.replace(password, &"0".repeat(64))).unwrap();
    fs::set_permissions(&wrong, fs::Permissions::from_mode(0o400)).unwrap();
    let mut cmd = fixture.init_command(COMMUNITY, "A");
    cmd.env("INTERCORD_MONGO_URI_FILE", wrong);
    refused(fixture.show(cmd), "Check the user and password");
    // Another account could replace or read files in these.
    let [link, shared] = ["link", "shared"].map(|name| fixture.dir.join(name));
    symlink(fixture.dir.join("objects"), &link).unwrap();
    fs::create_dir(&shared).unwrap();
    fs::set_permissions(&shared, fs::Permissions::from_mode(0o750)).unwrap();
    for directory in [link, shared] {
        let mut cmd = fixture.init_command(COMMUNITY, "A");
        cmd.env("INTERCORD_ATTACHMENT_OBJECT_DIR", directory);
        refused(fixture.show(cmd), "INTERCORD_ATTACHMENT_OBJECT_DIR is");
    }
    assert!(contents(&fixture.database()).is_empty());

    // The rights in the README are enough, and the worker's are not.
    fixture.grant(Some(WORKER_RIGHTS));
    refused(fixture.init(COMMUNITY, "Retro Games"), "lacks a right");
    assert!(seeded(&fixture.database()).is_empty());
    check(&fixture, false);
    let rights = [
        "find",
        "insert",
        "listCollections",
        "listIndexes",
        "createIndex",
    ];
    fixture.grant(Some(&rights));
    let output = fixture.init(COMMUNITY, "Retro Games");
    assert!(output.status.success() && output.stderr.is_empty());
    assert!(String::from_utf8(output.stdout)
        .unwrap()
        .contains("Created the community Retro Games.\n"));
    fixture.grant(Some(WORKER_RIGHTS));
    check(&fixture, true);

    let db = fixture.database();
    let found = contents(&db);
    assert!(found.keys().eq(EXPECTED.iter().map(|(name, _)| name)));
    for (name, indexes) in EXPECTED {
        assert_eq!(index_names(&db, name), indexes, "{name}");
        // The first entry describes the collection, then its index on _id.
        let rows = found[name].len() - 2 - indexes.len();
        // One for each step of `--upgrade`.
        let steps = 7 * usize::from(name == "upgrades");
        assert_eq!(rows, usize::from(SEEDED.contains(&name)) + steps, "{name}");
    }

    let member = format!("m_{}", "a".repeat(43));
    // The owner invite has its own tests.
    fixture
        .database()
        .collection::<Document>("policies")
        .update_one(
            doc! {"_id":super::key()},
            doc! {"$unset":{"owner_invite":""}},
        )
        .run()
        .checked();
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&member, "a", Some(0)))["revision"], 1);
    assert_eq!(port.send(post("a", "first"))["ok"], true);
    drop(port);
    // A crashed server leaves its socket behind, so the settings are valid.
    fixture.stop();
    refused(fixture.init(OTHER, "Other"), "MongoDB is not available");
    // A clean stop removes it.
    fs::remove_file(fixture.socket()).unwrap();
    let reason = format!("its socket {} does not exist", fixture.socket().display());
    refused(fixture.init(OTHER, "Other"), &reason);
    fixture.start();
    let before = contents(&fixture.database());
    refused(fixture.init(COMMUNITY, "Again"), "already has data");
    assert!(before == contents(&fixture.database()));
    let mut cmd = super::command(&fixture);
    cmd.env("INTERCORD_COMMUNITY_ID", OTHER)
        .args(["--init", "--name", "Other", "--join", "invite"]);
    let output = fixture.show(cmd);
    assert!(output.status.success());
    let shown = String::from_utf8(output.stdout).unwrap();
    assert!(
        shown.contains("people need an invite to join after the owner"),
        "{shown}"
    );
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&member, "b", None))["active"], true);
    assert_eq!(port.send(history("b"))["messages"][0]["content"], "first");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_worker_requires_all_but_five_entries() {
    let fixture = Fixture::create();
    let db = fixture.database();
    for (name, indexes) in EXPECTED {
        // The first join creates the ownership collection, the first ban its own,
        // the first edit or deletion the two about messages, the first reaction
        // its two, the first mention, card, pin, poll and vote their own, the first mark or departure the one for read state, and the
        // first name the one for profiles. The first moderation creates the audit log,
        // the first picture and banner, the first attached one that for dimensions, the first role icon, sticker and emoji
        // their own, the first rule the one for automatic moderation, and the first webhook and the first event
        // their own, and the first bot two. The first questions for new members and the first answer do the same.
        let later = [
            "attachment_dimensions",
            "audit_log",
            "automod_rules",
            "bans",
            "bot_tokens",
            "bots",
            "community_banners",
            "community_emoji",
            "community_icons",
            "community_stickers",
            "member_profiles",
            "message_changes",
            "message_embeds",
            "message_limits",
            "message_mentions",
            "message_pins",
            "message_reactions",
            "message_search",
            "message_stickers",
            "onboarding",
            "onboarding_answers",
            "ownership",
            "poll_votes",
            "polls",
            "private_audit_log",
            "reaction_limits",
            "read_states",
            "role_icons",
            "scheduled_events",
            "sign_ins",
            "thread_members",
            "thread_sources",
            "webhooks",
        ];
        fixture.rename(name, "elsewhere");
        if ["message_search", "sign_ins"].contains(&name) {
            assert!(advice(&fixture).contains("Run `intercord-mongo --upgrade`"));
        } else {
            check(&fixture, later.contains(&name));
        }
        fixture.rename("elsewhere", name);
        // Without those on messages, their receipts and bans, queries are only slower.
        for index in indexes {
            let index = index.split(' ').next().unwrap();
            let rows = db.collection::<Document>(name);
            let model = rows
                .list_indexes()
                .run()
                .checked()
                .map(|found| found.checked())
                .find(|found| found.options.as_ref().unwrap().name.as_deref() == Some(index))
                .unwrap();
            rows.drop_index(index).run().checked();
            if [
                "messages",
                "nonces",
                "bans",
                "forum_threads",
                "message_mentions",
                "sign_ins",
                "thread_members",
            ]
            .contains(&name)
            {
                let advice = advice(&fixture);
                assert_eq!(advice.lines().count(), 1, "{advice}");
                // The printed command makes the index that was missing.
                let keys = model.keys.iter();
                let keys = keys.map(|(field, order)| format!("\"{field}\": {order}"));
                let keys = keys.collect::<Vec<_>>().join(", ");
                let command = format!("db.{name}.createIndex({{ {keys} }}");
                let (_, options) = advice.split_once(&command).expect(&advice);
                let wanted = model.options.as_ref().unwrap();
                let partial = wanted.partial_filter_expression.as_ref();
                let partial = partial.map(|filter| {
                    let (field, rule) = filter.iter().next().unwrap();
                    let (rule, value) = rule.as_document().unwrap().iter().next().unwrap();
                    format!("partialFilterExpression: {{ \"{field}\": {{ {rule}: {value} }} }}")
                });
                let options_wanted = match (wanted.unique, partial) {
                    (Some(true), Some(partial)) => format!(", {{ unique: true, {partial} }})\n"),
                    (None, Some(partial)) => format!(", {{ {partial} }})\n"),
                    (None, None) if wanted.expire_after.is_some() => {
                        ", { expireAfterSeconds: 0 })\n".to_owned()
                    }
                    (None, None) => ")\n".to_owned(),
                    other => panic!("{other:?}"),
                };
                assert_eq!(options, options_wanted, "{advice}");
            } else if name == "message_search" {
                let advice = advice(&fixture);
                assert!(advice.contains("Run `intercord-mongo --upgrade`"));
                assert_eq!(advice.lines().count(), 1, "{advice}");
            } else {
                check(&fixture, false);
            }
            rows.create_index(model).run().checked();
        }
    }
    check(&fixture, true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn refuses_collections_the_worker_cannot_use() {
    let fixture = Fixture::empty(&[]);
    let db = fixture.database();
    let index = |name: &str, keys: Document, options: Document| {
        let mut index = doc! {"key":keys,"name":"any"};
        index.extend(options);
        doc! {"createIndexes":name,"indexes":[index]}
    };
    let row = |name: &str| doc! {"insert":name,"documents":[{"_id":"another community"}]};
    let discord = doc! {"partialFilterExpression":{"discord_id":{"$type":"string"}},"unique":true};
    let (kind, options, wrong) = (
        "it is a view or another special kind",
        "it has options, such as a validator",
        "a required index is missing although it holds data, or an index",
    );
    for (name, cause, commands) in [
        (
            "nonces",
            kind,
            vec![doc! {"create":"nonces","viewOn":"other"}],
        ),
        (
            "outbox",
            options,
            vec![doc! {"create":"outbox","capped":true,"size":4096}],
        ),
        (
            "messages",
            options,
            vec![doc! {"create":"messages","validator":{"x":1}}],
        ),
        (
            "invites",
            options,
            vec![doc! {"create":"invites","collation":{"locale":"en","strength":2}}],
        ),
        // The right fields, but kept forever.
        (
            "proofs",
            wrong,
            vec![index("proofs", doc! {"expires":1}, doc! {})],
        ),
        (
            "audit",
            wrong,
            vec![index(
                "audit",
                doc! {"_id.origin":1,"_id.community":1,"channel":1,"actor":1,"event":1,"createdAt":-1},
                doc! {"hidden":true},
            )],
        ),
        // The right options, with the keys in another order.
        (
            "members",
            wrong,
            vec![index(
                "members",
                doc! {"discord_id":1,"_id.community":1,"_id.origin":1},
                discord,
            )],
        ),
        // In use without a required index: an upgrade is the operator's task.
        ("audit", wrong, vec![row("audit")]),
    ] {
        for command in commands {
            db.run_command(command).run().checked();
        }
        let before = contents(&db);
        refused(
            fixture.init(COMMUNITY, "A"),
            &format!("The collection {name} cannot be used for a new community: {cause}"),
        );
        assert!(before == contents(&db), "{name} changed");
        clear(&db);
    }

    // Collections in use without an optional index are left as they are, and
    // empty ones get what they lack.
    db.run_command(row("messages")).run().checked();
    db.create_collection("audit").run().checked();
    let before = contents(&db)["messages"].clone();
    assert!(fixture.init(COMMUNITY, "A").status.success());
    assert_eq!(contents(&db)["messages"], before);
    // The operator is told how to add the four that `messages` lacks.
    let advice = advice(&fixture);
    let commands = advice.matches("db.messages.createIndex(").count();
    assert_eq!((commands, advice.lines().count()), (4, 4), "{advice}");
}

/// Hold the matching commands at the server after letting `skip` pass.
pub fn hold(admin: &Database, commands: &[&str], skip: i32, milliseconds: i32) -> i64 {
    hold_mode(admin, commands, doc! {"skip":skip}, milliseconds)
}

pub fn hold_mode(admin: &Database, commands: &[&str], mode: Document, milliseconds: i32) -> i64 {
    let commands: Vec<_> = commands.iter().map(|name| Bson::from(*name)).collect();
    let reply = admin
        .run_command(doc! {"configureFailPoint":"failCommand","mode":mode,
        "data":{"failCommands":commands,"blockConnection":true,"blockTimeMS":milliseconds}})
        .run()
        .checked();
    match reply.get("count") {
        Some(Bson::Int32(count)) => i64::from(*count),
        Some(Bson::Int64(count)) => *count,
        _ => panic!("no fail point"),
    }
}

pub fn release(admin: &Database) {
    admin
        .run_command(doc! {"configureFailPoint":"failCommand","mode":"off"})
        .run()
        .checked();
}

/// Wait until a command is held. False if the process ended first.
pub fn held(admin: &Database, child: &mut Child, count: i64) -> bool {
    // A restore of many rows takes a while on a slow machine.
    let deadline = Instant::now() + Duration::from_secs(120);
    while Instant::now() < deadline {
        if child.try_wait().unwrap().is_some() {
            return false;
        }
        if admin
            .run_command(doc! {"waitForFailPoint":"failCommand",
            "timesEntered":count + 1,"maxTimeMS":100})
            .run()
            .is_ok()
        {
            return true;
        }
    }
    panic!("the command neither ended nor reached the next step");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn interrupted_at_every_step() {
    // The server keeps an abandoned transaction open for 60 seconds unless told
    // otherwise. A new run waits for it.
    let server = || Fixture::empty(&["enableTestCommands=1", "transactionLifetimeLimitSeconds=2"]);
    let mut fixture = server();
    let mut db = fixture.database();
    let mut admin = fixture.admin();
    let writes = ["create", "createIndexes", "insert", "commitTransaction"];
    let mut steps = 0;
    loop {
        let count = hold(&admin, &writes, steps, 300);
        let mut run = OnTerminal::spawn(fixture.init_command(COMMUNITY, "Before"));
        let stopped = held(&admin, &mut run.child, count);
        if stopped {
            run.child.kill().unwrap();
        }
        let output = run.finish();
        assert_eq!(output.status.success(), !stopped);
        // An invite is shown only for a community that exists.
        assert_eq!(output.stdout.is_empty(), stopped);
        release(&admin);
        // The server may still carry out the step it was holding. So the
        // community is there or not, but never in part.
        let mut found = seeded(&db);
        if !found.is_empty() && found != SEEDED {
            // Saved between two of these reads. Half a community would stay.
            thread::sleep(Duration::from_secs(1));
            found = seeded(&db);
        }
        assert!(found.is_empty() || found == SEEDED, "{found:?}");
        if found.is_empty() && stopped && steps < 26 {
            check(&fixture, false);
        }

        let again = fixture.init(COMMUNITY, "After");
        check(&fixture, true);
        assert_eq!(seeded(&db), SEEDED);
        if again.status.success() {
            assert!(stopped);
            assert_eq!(name(&db), "After");
        } else {
            refused(again, "already has data");
            assert_eq!(name(&db), "Before");
        }
        if !stopped {
            break;
        }
        clear(&db);
        steps += 1;
        // Each round makes some 120 files, and the server closes dropped ones
        // late. Many systems allow it only 1,024 open files.
        if steps % 4 == 0 {
            fixture = server();
            db = fixture.database();
            admin = fixture.admin();
        }
    }
    let indexes: usize = collections().iter().map(|entry| entry.indexes.len()).sum();
    assert_eq!(
        steps as usize,
        collections().len() + indexes + SEEDED.len() + 1
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_runs_at_once() {
    // Holding the first insert lets both runs find the community absent before
    // either writes it. Without that they race through every step.
    for held in [false, true, false, true] {
        // A new server each time, for the reason in `interrupted_at_every_step`.
        let fixture = Fixture::empty(&["enableTestCommands=1"]);
        let db = fixture.database();
        let admin = fixture.admin();
        let pair = |ids: [&str; 2]| {
            let runs = [(ids[0], "One"), (ids[1], "Two")]
                .map(|(id, name)| OnTerminal::spawn(fixture.init_command(id, name)));
            runs.map(OnTerminal::finish)
        };
        if held {
            hold(&admin, &["insert"], 0, 300);
        }
        let results = pair([COMMUNITY; 2]);
        let won: Vec<_> = results.iter().map(|run| run.status.success()).collect();
        assert!(won[0] != won[1], "{won:?}");
        let [one, two] = results;
        refused(if won[0] { two } else { one }, "already has data");
        assert_eq!(name(&db), if won[0] { "One" } else { "Two" });
        assert_eq!(seeded(&db), SEEDED);
        check(&fixture, true);

        clear(&db);
        // Two communities at once are no conflict.
        let results = pair([COMMUNITY, OTHER]);
        assert!(results.iter().all(|run| run.status.success()));
        check(&fixture, true);
        for name in SEEDED {
            let rows = db.collection::<Document>(name);
            // One for each step of `--upgrade`.
            let steps = 7 * u64::from(name == "upgrades") + 1;
            assert_eq!(rows.count_documents(doc! {}).run().checked(), 2 * steps);
        }
    }
}
