//! Incoming webhooks: rights, limits, tokens, retries, races and what ends them.
use super::{
    message_actions::{community, moderators, sign_in, ANN, BOB, OWNER},
    *,
};
use mongodb::bson::Bson;

const VIEW: u64 = 1 << 10;
const WEBHOOKS: u64 = 1 << 29;

fn create(seed: &str, channel: &str, name: &str) -> Value {
    json!({"op":"webhook_create","session":hash(seed),"channel":channel,"name":name,
        "request_id":test_nonce()})
}

fn update(seed: &str, webhook: &str, changes: Value) -> Value {
    json!({"op":"webhook_update","session":hash(seed),"webhook":webhook,"changes":changes,
        "request_id":test_nonce()})
}

fn rename(seed: &str, webhook: &str, from: &str, to: &str) -> Value {
    update(seed, webhook, json!({"name":{"from":from,"to":to}}))
}

fn shift(seed: &str, webhook: &str, from: &str, to: &str) -> Value {
    update(seed, webhook, json!({"channel":{"from":from,"to":to}}))
}

fn on(op: &str, seed: &str, webhook: &str) -> Value {
    json!({"op":op,"session":hash(seed),"webhook":webhook,"request_id":test_nonce()})
}

fn list(seed: &str, channel: &str) -> Value {
    json!({"op":"webhooks","session":hash(seed),"channel":channel})
}

/// The ID and the token of a new webhook.
#[track_caller]
fn made(port: &mut Port, request: Value) -> (String, String) {
    let reply = port.send(request);
    assert_eq!(reply["changed"], true, "{reply}");
    let text = |field: &str| reply[field].as_str().unwrap().to_owned();
    (text("webhook"), text("token"))
}

#[track_caller]
fn done(port: &mut Port, request: Value) {
    let reply = port.send(request);
    let saved = ["ok", "retry", "changed"].map(|field| reply[field].clone());
    assert_eq!(saved, [json!(true), json!(false), json!(true)], "{reply}");
}

/// The names in one channel, oldest first.
#[track_caller]
fn names(port: &mut Port, seed: &str, channel: &str) -> Vec<String> {
    let reply = port.send(list(seed, channel));
    let webhooks = reply["webhooks"].as_array().expect("a list").iter();
    webhooks
        .map(|webhook| webhook["name"].as_str().unwrap().to_owned())
        .collect()
}

fn stored(db: &Database, id: &str) -> Option<Document> {
    let rows = db.collection::<Document>("webhooks");
    rows.find_one(doc! {"_id.webhook":id}).run().checked()
}

fn digest(db: &Database, id: &str) -> Vec<u8> {
    let row = stored(db, id).unwrap();
    row.get_binary_generic("digest").unwrap().clone()
}

/// The limit on fast changes counts ten seconds.
fn forget_the_limit(db: &Database) {
    db.collection::<Document>("audit")
        .update_many(
            doc! {"event":"webhook_changed"},
            doc! {"$set":{"createdAt":DateTime::from_millis(0)}},
        )
        .run()
        .checked();
}

/// Everything that the database holds, as text.
fn everything(db: &Database) -> String {
    let mut text = String::new();
    for name in db.list_collection_names().run().checked() {
        for row in db
            .collection::<Document>(&name)
            .find(doc! {})
            .run()
            .checked()
        {
            text += &row.checked().to_string();
        }
    }
    text
}

fn two_workers(fixture: &Fixture) -> (Port, Port) {
    let port = community(fixture);
    let mut other = Port::start(fixture);
    sign_in(&mut other, "-2");
    (port, other)
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn webhooks_are_made_changed_and_deleted_and_the_token_is_shown_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    assert_eq!(names(&mut port, "owner", "general"), [""; 0]);

    let first = create("owner", "general", "Builds");
    let (id, token) = made(&mut port, first.clone());
    let (other, other_token) = made(&mut port, create("owner", "general", "Builds"));
    assert!(id != other && token != other_token);
    // 256 bits in base64, and only their digest is stored.
    assert_eq!(token.len(), 43);
    assert_eq!(digest(&db, &id), Sha256::digest(token.as_bytes()).to_vec());
    let seen = port.send(list("owner", "general"));
    let entry = &seen["webhooks"][0];
    let created = entry["createdAt"].clone();
    assert!(created.as_str().unwrap().ends_with('Z'));
    assert_eq!(
        *entry,
        json!({"id":id,"channel":"general","name":"Builds","creator":OWNER,"createdAt":created})
    );

    // The same request again makes no other one and shows no token. The same ID
    // for something else, or from somebody else, is a conflict.
    let repeated = json!({"ok":true,"webhook":id,"retry":true,"changed":false,"token":null});
    assert_eq!(port.send(first.clone()), repeated);
    let mut another = first.clone();
    another["name"] = json!("Other");
    port.reject(another, "conflict");

    // A new token ends the old one, and a repeat changes nothing.
    let renew = on("webhook_renew", "owner", &id);
    let (same, renewed) = made(&mut port, renew.clone());
    assert_eq!(same, id);
    assert_ne!(renewed, token);
    let now = Sha256::digest(renewed.as_bytes()).to_vec();
    assert_eq!(digest(&db, &id), now);
    assert_eq!(port.send(renew), repeated);
    assert_eq!(digest(&db, &id), now);

    // An edit names what the member saw.
    let renamed = rename("owner", &id, "Builds", "Releases");
    done(&mut port, renamed.clone());
    let repeated = json!({"ok":true,"webhook":id,"retry":true,"changed":false});
    assert_eq!(port.send(renamed), repeated);
    port.reject(rename("owner", &id, "Builds", "Other"), "conflict");
    let already = port.send(rename("owner", &id, "Builds", "Releases"));
    assert_eq!(
        (&already["changed"], &already["retry"]),
        (&json!(false), &json!(false))
    );
    port.reject(shift("owner", &id, "slow", "other"), "conflict");
    done(&mut port, shift("owner", &id, "general", "other"));
    assert_eq!(names(&mut port, "owner", "general"), ["Builds"]);
    assert_eq!(names(&mut port, "owner", "other"), ["Releases"]);
    // Neither changes the token.
    assert_eq!(digest(&db, &id), now);

    // All of it is still there after a restart.
    drop(port);
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-3");
    assert_eq!(names(&mut port, "owner-3", "other"), ["Releases"]);
    let mut again = first;
    again["session"] = json!(hash("ann-3"));
    port.reject(again, "denied");

    let delete = on("webhook_delete", "owner-3", &id);
    done(&mut port, delete.clone());
    assert_eq!(port.send(delete), repeated);
    assert!(stored(&db, &id).is_none());
    for request in [
        on("webhook_delete", "owner-3", &id),
        on("webhook_renew", "owner-3", &id),
        rename("owner-3", &id, "Releases", "Back"),
    ] {
        port.reject(request, "not_found");
    }

    let log = json!({"op":"audit_log","session":hash("owner-3"),"limit":7});
    let log = port.send(log);
    let entries: Vec<_> = log["entries"].as_array().unwrap().iter().collect();
    let about = |entry: &Value| (entry["action"].clone(), entry["changes"].clone());
    let changes: Vec<_> = entries
        .iter()
        .filter(|entry| entry["target"] == id.as_str())
        .map(|entry| about(entry))
        .collect();
    assert_eq!(
        changes,
        [
            (
                json!(52),
                json!([{"key":"name","old":"Releases"},{"key":"channel_id","old":"other"}])
            ),
            (
                json!(51),
                json!([{"key":"channel_id","old":"general","new":"other"}])
            ),
            (
                json!(51),
                json!([{"key":"name","old":"Builds","new":"Releases"}])
            ),
            (json!(51), json!([{"key":"token_renewed","new":true}])),
            (
                json!(50),
                json!([{"key":"name","new":"Builds"},{"key":"channel_id","new":"general"}])
            ),
        ]
    );
    assert!(entries.iter().all(|entry| entry["actor"] == OWNER));

    // No row holds a token, neither here nor in a receipt or the log.
    let all = everything(&db);
    for token in [token, renewed, other_token] {
        assert!(!all.contains(&token));
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_the_right_in_the_channel_manages_its_webhooks() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let (general, _) = made(&mut port, create("owner", "general", "General"));
    let (other, _) = made(&mut port, create("owner", "other", "Other"));

    let mut revision = 1;
    let mut roles = |port: &mut Port, given: u64, rules: Value| {
        let reply = port.send(moderators("owner", revision, &[BOB], given, rules));
        assert_eq!(reply["ok"], true, "{reply}");
        revision += 1;
    };
    let rule = |allow: u64, deny: u64| {
        json!([{"type":"role","id":"mod","generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()}])
    };
    let every_other = !(WEBHOOKS | 1 << 3) & ((1 << 53) - 1);
    // Bob's role, the rule in "general", and where he may manage webhooks.
    for (given, rules, in_general, in_other) in [
        (0, json!([]), false, false),
        (every_other, json!([]), false, false),
        (WEBHOOKS, json!([]), true, true),
        (1 << 3, json!([]), true, true),
        (0, rule(WEBHOOKS, 0), true, false),
        (WEBHOOKS, rule(0, WEBHOOKS), false, true),
        // Nobody manages what they cannot see.
        (WEBHOOKS, rule(0, VIEW), false, true),
    ] {
        roles(&mut port, given, rules.clone());
        forget_the_limit(&db);
        let what = format!("{given} {rules}");
        for (channel, id, name, may) in [
            ("general", &general, "General", in_general),
            ("other", &other, "Other", in_other),
        ] {
            // One who may manage some webhooks learns nothing about the others.
            let hidden = if in_general || in_other {
                "not_found"
            } else {
                "denied"
            };
            for (request, refusal) in [
                (list("bob", channel), "denied"),
                (create("bob", channel, "New"), "denied"),
                (rename("bob", id, name, name), hidden),
                (on("webhook_renew", "bob", id), hidden),
            ] {
                let reply = port.send(request.clone());
                assert_eq!(reply["ok"], may, "{what}: {request} {reply}");
                assert!(
                    may || reply["error"] == refusal,
                    "{what}: {request} {reply}"
                );
                if may && request["op"] == "webhook_create" {
                    done(
                        &mut port,
                        on("webhook_delete", "bob", reply["webhook"].as_str().unwrap()),
                    );
                }
            }
            if !may {
                port.reject(on("webhook_delete", "bob", id), hidden);
            }
            // Without a role there is nothing at all.
            port.reject(list("ann", channel), "denied");
            port.reject(on("webhook_delete", "ann", id), "denied");
        }
        // A move needs the right in both channels.
        forget_the_limit(&db);
        let reply = port.send(shift("bob", &other, "other", "general"));
        assert_eq!(reply["ok"], in_general && in_other, "{what}: {reply}");
        if reply["ok"] == true {
            done(&mut port, shift("bob", &other, "general", "other"));
        }
    }

    // A channel that is gone answers like a hidden one. One of another kind
    // takes no webhook.
    let channels = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"other","name":"other","type":"announcement","position":1},
        {"id":"slow","name":"slow","type":"text","position":2},
        {"id":"talk","name":"talk","type":"voice","position":3},
        {"id":"top","name":"top","type":"category","position":4}
    ]);
    let changed = port.send(replace_channels("owner", revision, channels));
    assert_eq!(changed["ok"], true, "{changed}");
    forget_the_limit(&db);
    port.reject(list("owner", "nowhere"), "denied");
    for channel in ["talk", "top", "nowhere"] {
        port.reject(create("owner", channel, "New"), "denied");
        port.reject(shift("owner", &general, "general", channel), "denied");
        port.reject(list("ann", channel), "denied");
    }
    // An announcement channel takes them, and kept the one it had.
    made(&mut port, create("owner", "other", "News"));
    assert_eq!(names(&mut port, "owner", "other"), ["Other", "News"]);

    let long = "n".repeat(81);
    for bad in [
        create("owner", "general", ""),
        create("owner", "general", " Builds"),
        create("owner", "general", "a\nb"),
        create("owner", "general", &long),
        create("owner", "general", "Discord news"),
        rename("owner", &general, "General", "Ask CLYDE"),
        create("owner", "gen eral", "Builds"),
        rename("owner", &general, "General", &long),
        update("owner", &general, json!({})),
        update("owner", &general, json!({"name":null})),
        shift("owner", &general, "general", "gen eral"),
        on("webhook_renew", "owner", "webhook-1"),
        on("webhook_delete", "owner", &general.to_uppercase()),
        list("owner", ""),
    ] {
        port.reject(bad, "invalid");
    }
    made(&mut port, create("owner", "general", &long[..80]));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_channel_has_fifteen_webhooks_and_changes_are_limited() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut one, mut two) = two_workers(&fixture);
    let mut id = String::new();
    for n in 0..10 {
        (id, _) = made(&mut one, create("owner", "general", &format!("w{n}")));
    }
    // Ten changes in ten seconds, whichever they are and on every worker.
    let (wait, slowmode) = two.limited(create("owner-2", "other", "fast"));
    assert!((1..=10_000).contains(&wait) && !slowmode, "{wait}");
    for request in [
        rename("owner-2", &id, "w9", "fast"),
        on("webhook_renew", "owner-2", &id),
        on("webhook_delete", "owner-2", &id),
    ] {
        two.limited(request);
    }
    forget_the_limit(&db);
    for n in 10..14 {
        made(&mut one, create("owner", "general", &format!("w{n}")));
    }
    let (spare, _) = made(&mut one, create("owner", "other", "spare"));
    // Two at once cannot both take the last place.
    let (first, second, met) = while_committing(
        &server_admin(&fixture),
        (&mut one, create("owner", "general", "last")),
        (&mut two, create("owner-2", "general", "too many")),
    );
    assert_eq!((&first["ok"], met), (&json!(true), true), "{first}");
    assert_eq!(second, json!({"ok":false,"error":"too_many"}));
    assert_eq!(names(&mut two, "owner-2", "general").len(), 15);

    one.reject(shift("owner", &spare, "other", "general"), "too_many");
    // Other channels have their own places, and one that ends frees its own.
    done(&mut one, shift("owner", &spare, "other", "slow"));
    let last = first["webhook"].as_str().unwrap();
    done(&mut one, on("webhook_delete", "owner", last));
    done(&mut one, shift("owner", &spare, "slow", "general"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_webhook_outlives_its_maker_and_ends_with_its_channel() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let given = moderators("owner", 1, &[ANN, BOB], WEBHOOKS, json!([]));
    assert_eq!(port.send(given)["ok"], true);
    let (kept, _) = made(&mut port, create("ann", "general", "Kept"));
    let (gone, _) = made(&mut port, create("bob", "other", "Gone"));
    let (moved, _) = made(&mut port, create("bob", "other", "Moved"));
    let before = digest(&db, &kept);

    // As in Discord, it belongs to the channel. Its maker is still named, so
    // that somebody can renew a token that they know.
    assert_eq!(port.send(kick("owner", ANN, 1, "kick"))["ok"], true);
    assert_eq!(port.send(list("ann", "general"))["error"], "unauthorized");
    let seen = port.send(list("bob", "general"));
    assert_eq!(seen["webhooks"][0]["creator"], ANN, "{seen}");
    assert_eq!(digest(&db, &kept), before);
    made(&mut port, on("webhook_renew", "bob", &kept));
    assert_ne!(digest(&db, &kept), before);

    // The right does not work during a timeout, and the webhooks stay.
    let timeout = apply_timeout("owner", BOB, 1, 600, "t");
    assert_eq!(port.send(timeout)["ok"], true);
    for request in [
        list("bob", "general"),
        create("bob", "general", "New"),
        on("webhook_renew", "bob", &kept),
        on("webhook_delete", "bob", &kept),
        rename("bob", &kept, "Kept", "New"),
    ] {
        port.reject(request, "denied");
    }

    done(&mut port, shift("owner", &moved, "other", "general"));
    let delete = json!({"op":"delete_channel","session":hash("owner"),"channel":"other",
        "name":"other","request_id":"delete"});
    assert_eq!(port.send(delete)["ok"], true);
    assert!(stored(&db, &gone).is_none());
    port.reject(on("webhook_renew", "owner", &gone), "not_found");
    assert_eq!(names(&mut port, "owner", "general"), ["Kept", "Moved"]);

    // The same if the owner replaces the whole list.
    let (short, _) = made(&mut port, create("owner", "slow", "Short"));
    let config = db.collection::<Document>("role_config");
    let config = config.find_one(doc! {}).run().checked().unwrap();
    let general = json!([{"id":"general","name":"general","type":"text","position":0}]);
    let revision = config.get_i64("revision").unwrap();
    let reply = port.send(replace_channels("owner", revision, general));
    assert_eq!(reply["ok"], true, "{reply}");
    assert!(stored(&db, &short).is_none());
    assert_eq!(names(&mut port, "owner", "general"), ["Kept", "Moved"]);

    // A channel that becomes another kind keeps its webhooks. They can still be
    // seen, changed, moved away and deleted, but no other gets in.
    let becomes = |port: &mut Port, revision: i64, kind: &str| {
        let channels = json!([
            {"id":"general","name":"general","type":"text","position":0},
            {"id":"fresh","name":"fresh","type":kind,"position":1}
        ]);
        let reply = port.send(replace_channels("owner", revision, channels));
        assert_eq!(reply["ok"], true, "{kind}: {reply}");
    };
    becomes(&mut port, revision + 1, "text");
    forget_the_limit(&db);
    let (stays, _) = made(&mut port, create("owner", "fresh", "Stays"));
    let (leaves, _) = made(&mut port, create("owner", "fresh", "Leaves"));
    let (ends, _) = made(&mut port, create("owner", "fresh", "Ends"));
    for (kind, revision) in ["voice", "category"].into_iter().zip(revision + 2..) {
        becomes(&mut port, revision, kind);
        forget_the_limit(&db);
        let here = names(&mut port, "owner", "fresh");
        assert_eq!(here, ["Stays", "Leaves", "Ends"], "{kind}");
        let before = digest(&db, &stays);
        made(&mut port, on("webhook_renew", "owner", &stays));
        assert_ne!(digest(&db, &stays), before, "{kind}");
        done(&mut port, rename("owner", &stays, "Stays", "Other"));
        done(&mut port, rename("owner", &stays, "Other", "Stays"));
        port.reject(create("owner", "fresh", "New"), "denied");
        port.reject(shift("owner", &kept, "general", "fresh"), "denied");
    }
    done(&mut port, shift("owner", &leaves, "fresh", "general"));
    done(&mut port, on("webhook_delete", "owner", &ends));
    assert_eq!(names(&mut port, "owner", "fresh"), ["Stays"]);
    let here = names(&mut port, "owner", "general");
    assert_eq!(here, ["Kept", "Moved", "Leaves"]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_change_meets_others_at_the_same_moment() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut one, mut two) = two_workers(&fixture);
    let given = moderators("owner", 1, &[BOB], WEBHOOKS, json!([]));
    assert_eq!(one.send(given)["ok"], true);
    let (id, _) = made(&mut one, create("owner", "general", "Builds"));
    let before = digest(&db, &id);

    // The channel goes while a webhook is made in it, or moved to it.
    let delete = |channel: &str| {
        json!({"op":"delete_channel","session":hash("owner"),"channel":channel,"name":channel,
            "request_id":test_nonce()})
    };
    for (channel, request) in [
        ("other", create("bob-2", "other", "Late")),
        ("slow", shift("bob-2", &id, "general", "slow")),
    ] {
        let (deleted, late, met) = while_committing(
            &server_admin(&fixture),
            (&mut one, delete(channel)),
            (&mut two, request),
        );
        assert_eq!((&deleted["ok"], met), (&json!(true), true), "{deleted}");
        assert_eq!(late, json!({"ok":false,"error":"denied"}), "{channel}");
    }
    let rows = db.collection::<Document>("webhooks");
    assert_eq!(rows.count_documents(doc! {}).run().checked(), 1);

    // Bob is kicked while he asks for a new token.
    let (kicked, late, met) = while_committing(
        &server_admin(&fixture),
        (&mut one, kick("owner", BOB, 1, "kick")),
        (&mut two, on("webhook_renew", "bob-2", &id)),
    );
    assert_eq!((&kicked["ok"], met), (&json!(true), true), "{kicked}");
    assert_eq!(late["error"], "unauthorized", "{late}");
    assert_eq!(digest(&db, &id), before);

    // Of two edits of what both saw, only one counts.
    let (first, second, met) = while_committing(
        &server_admin(&fixture),
        (&mut one, rename("owner", &id, "Builds", "One")),
        (&mut two, rename("owner-2", &id, "Builds", "Two")),
    );
    assert_eq!((&first["changed"], met), (&json!(true), true), "{first}");
    assert_eq!(second, json!({"ok":false,"error":"conflict"}));

    // A change, its receipt and its entry are saved together or not at all.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands":["insert"],"namespace":"intercord.audit_log","errorCode":8000},
    );
    one.reject(on("webhook_renew", "owner", &id), "unavailable");
    fixture.fail_commands("off", doc! {});
    assert_eq!(digest(&db, &id), before);

    // Nobody learned that this commit took effect, so nobody has the token. The
    // repeat finds the webhook and says so, and a new token helps.
    let request = create("owner", "general", "Unknown");
    undecided(&fixture, &mut one, request.clone());
    let (reply, _) = within(&mut one, HELD_MS, request);
    assert_eq!(
        (&reply["retry"], &reply["token"]),
        (&json!(true), &Value::Null),
        "{reply}"
    );
    assert_eq!(names(&mut one, "owner", "general"), ["One", "Unknown"]);
    made(
        &mut one,
        on("webhook_renew", "owner", reply["webhook"].as_str().unwrap()),
    );

    // A row that cannot be read closes the list instead of hiding a webhook.
    fixture.skip_final_check("it damages a webhook");
    let damage = doc! {"$set":{"digest":Bson::Null}};
    rows.update_one(doc! {"_id.webhook":&id}, damage)
        .run()
        .checked();
    one.reject(list("owner", "general"), "unavailable");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_right_that_ends_at_the_same_moment_gives_no_token() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut one, mut two) = two_workers(&fixture);
    let (id, _) = made(&mut one, create("owner", "general", "Builds"));
    let before = digest(&db, &id);
    let revision = || {
        let config = db.collection::<Document>("role_config");
        let config = config.find_one(doc! {}).run().checked().unwrap();
        config.get_i64("revision").unwrap()
    };
    let role = |given: u64| moderators("owner", revision(), &[BOB], given, json!([]));
    let mut meet = |change: &dyn Fn() -> Value, request: Value| {
        assert_eq!(one.send(role(WEBHOOKS))["ok"], true);
        let admin = server_admin(&fixture);
        let (taken, late, met) =
            while_committing(&admin, (&mut one, change()), (&mut two, request.clone()));
        assert_eq!((&taken["ok"], met), (&json!(true), true), "{taken}");
        assert_eq!(late, json!({"ok":false,"error":"denied"}), "{request}");
    };

    for request in [
        create("bob-2", "general", "Late"),
        on("webhook_renew", "bob-2", &id),
        shift("bob-2", &id, "general", "slow"),
        on("webhook_delete", "bob-2", &id),
    ] {
        meet(&|| role(0), request);
    }
    // Only the target of the move takes the right.
    let closed = || {
        let mut closed = role(WEBHOOKS);
        closed["channels"][2]["overwrites"] = json!([{"type":"role","id":"mod",
            "generation":null,"allow":"0","deny":WEBHOOKS.to_string()}]);
        closed
    };
    meet(&closed, shift("bob-2", &id, "general", "slow"));
    let timeout = || apply_timeout("owner", BOB, 1, 600, "t");
    meet(&timeout, on("webhook_renew", "bob-2", &id));

    assert_eq!(digest(&db, &id), before);
    assert_eq!(names(&mut one, "owner", "general"), ["Builds"]);
    let rows = db.collection::<Document>("webhooks");
    assert_eq!(rows.count_documents(doc! {}).run().checked(), 1);
}
