//! Creating, changing, moving and deleting single channels, with the real worker.
use super::*;
use std::{sync::Barrier, thread, time::Duration};

const MANAGE_CHANNELS: u64 = 1 << 4;
const MEMBER: u64 = 68_608;

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn request() -> String {
    test_nonce()
}

fn create(seed: &str, name: &str, kind: &str, parent: Option<&str>) -> Value {
    json!({"op":"create_channel","session":hash(seed),"name":name,"type":kind,"parent":parent,
        "request_id":request()})
}

fn update(seed: &str, channel: &str, changes: Value) -> Value {
    json!({"op":"update_channel","session":hash(seed),"channel":channel,"changes":changes,
        "request_id":request()})
}

fn rename(seed: &str, channel: &str, from: &str, to: &str) -> Value {
    update(seed, channel, json!({"name":{"from":from,"to":to}}))
}

type Place<'a> = (Option<&'a str>, Option<&'a str>);

fn move_to(seed: &str, channel: &str, from: Place, to: Place) -> Value {
    let place = |(parent, after): Place| json!({"parent":parent,"after":after});
    json!({"op":"move_channel","session":hash(seed),"channel":channel,"from":place(from),
        "to":place(to),"request_id":request()})
}

fn delete(seed: &str, channel: &str, name: &str) -> Value {
    json!({"op":"delete_channel","session":hash(seed),"channel":channel,"name":name,
        "request_id":request()})
}

fn read(seed: &str, channel: &str) -> Value {
    json!({"op":"channel_settings","session":hash(seed),"channel":channel})
}

#[track_caller]
fn done(reply: Value) -> String {
    let saved = ["ok", "retry", "changed"].map(|field| reply[field].clone());
    assert_eq!(saved, [json!(true), json!(false), json!(true)], "{reply}");
    reply["channel"].as_str().unwrap().to_owned()
}

/// A role that may post, with these permissions, held by Bob.
fn permit_role(port: &mut Port, db: &Database, bits: u64, channels: Value) {
    let role = |id: &str, position: u8, bits: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":bits.to_string()})
    };
    let reply = port.send(
        json!({"op":"replace_roles","session":hash("ann"),"revision":revision(db),
        "roles":[role("everyone", 0, MEMBER),role("lead", 1, bits)],
        "assignments":[{"member":member("bob"),"generation":1,"roleIds":["lead"]}],
        "channels":channels}),
    );
    assert_eq!(reply["ok"], true, "{reply}");
}

fn failed(error: &str) -> Value {
    json!({"ok":false,"error":error})
}

/// What a member sees, in order: a category's name, and `category/channel`.
fn tree(port: &mut Port, seed: &str) -> Vec<String> {
    let reply = port.send(json!({"op":"directory","session":hash(seed)}));
    let channels = reply["head"]["channels"].as_array().unwrap();
    let name = |id: &Value| {
        let found = channels.iter().find(|channel| channel["id"] == *id);
        found.map_or("", |channel| channel["name"].as_str().unwrap())
    };
    channels
        .iter()
        .map(|channel| match channel.get("categoryId") {
            None => name(&channel["id"]).to_owned(),
            Some(parent) => format!("{}/{}", name(parent), name(&channel["id"])),
        })
        .collect()
}

fn manages(port: &mut Port, seed: &str) -> bool {
    let reply = port.send(json!({"op":"directory","session":hash(seed)}));
    // Managers of channels learn nothing about hidden changes.
    assert_eq!(
        reply["head"].get("revision").is_some(),
        reply["head"]["can"]["manageRoles"] == true
    );
    reply["head"]["can"]["editChannels"] == true
}

fn role_config(db: &Database) -> Document {
    db.collection::<Document>("role_config")
        .find_one(doc! {"_id":key()})
        .run()
        .checked()
        .unwrap()
}

fn revision(db: &Database) -> i64 {
    role_config(db).get_i64("revision").unwrap()
}

fn stored(db: &Database, id: &str) -> Option<Document> {
    let row = role_config(db);
    let channels = row.get_array("channels").unwrap();
    // Positions stay whole and unique, whatever happens.
    let mut positions: Vec<_> = channels
        .iter()
        .map(|channel| channel.as_document().unwrap().get_i32("position").unwrap())
        .collect();
    positions.sort_unstable();
    assert!(positions.iter().copied().eq(0..channels.len() as i32));
    channels
        .iter()
        .filter_map(|channel| channel.as_document())
        .find(|channel| channel.get_str("id") == Ok(id))
        .cloned()
}

fn receipts(db: &Database) -> Vec<Document> {
    db.collection::<Document>("audit")
        .find(doc! {"event":"channel_changed"})
        .sort(doc! {"createdAt":1})
        .run()
        .checked()
        .map(|row| row.checked())
        .collect()
}

/// Gives everyone these permissions, and these roles to members.
fn permit(port: &mut Port, db: &Database, seed: &str, bits: u64, channels: Value) {
    let reply = port.send(
        json!({"op":"replace_roles","session":hash(seed),"revision":revision(db),
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
            "permissions":bits.to_string()}],
        "assignments":[],"channels":channels}),
    );
    assert_eq!(reply["ok"], true, "{reply}");
}

fn hide() -> Value {
    json!([{"type":"role","id":"everyone","generation":null,"allow":"0","deny":"1024"}])
}

/// The save limit counts ten seconds. Later changes in a test are not about it.
pub fn forget_the_limit(db: &Database) {
    db.collection::<Document>("audit")
        .update_many(
            doc! {"event":"channel_changed"},
            doc! {"$set":{"createdAt":DateTime::from_millis(0)}},
        )
        .run()
        .checked();
}

struct Host {
    fixture: Fixture,
    db: Database,
    one: Port,
    two: Port,
}

/// Ann owns the community and is on the first worker, Bob on the second.
fn host() -> Host {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    assert_eq!(
        one.send(proof(&member("ann"), "ann", Some(0)))["revision"],
        1
    );
    assert_eq!(
        two.send(proof(&member("bob"), "bob", Some(0)))["revision"],
        1
    );
    Host {
        fixture,
        db,
        one,
        two,
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn channels_are_created_changed_moved_and_deleted_and_survive_a_crash() {
    let Host {
        mut fixture,
        db,
        mut one,
        mut two,
    } = host();
    let games = done(one.send(create("ann", "Games", "category", None)));
    let work = done(one.send(create("ann", "Work", "category", None)));
    let chess = done(one.send(create("ann", "chess", "text", Some(&games))));
    let mut forum = create("ann", "Help", "forum", Some(&games));
    let tag = |name: &str, required: bool| json!({"id":"bug","name":name,"required":required,"restricted":false});
    forum["forum"] = json!({"guidelines":"Be kind.","tags":[tag("Bug", false)]});
    let help = done(one.send(forum));
    let lobby = done(one.send(create("ann", "Lobby", "voice", Some(&work))));
    // Bob's worker shows them at once, in order, and the new channel works.
    let all = [
        "/general",
        "Games",
        "Work",
        "Games/chess",
        "Games/Help",
        "Work/Lobby",
    ];
    let mut seen = tree(&mut two, "bob");
    seen.sort_unstable();
    let mut expected = all.map(str::to_owned);
    expected.sort_unstable();
    assert_eq!(seen, expected);
    let mut hello = post("bob", "hello");
    hello["channel"] = json!(chess);
    assert_eq!(two.send(hello)["ok"], true);

    forget_the_limit(&db);
    let changes = json!({
        "name":{"from":"Help","to":"Questions"},"topic":{"from":null,"to":"Ask here"},
        "slowmode":{"from":0,"to":30},"guidelines":{"from":"Be kind.","to":"Search first."},
        "tags":{"from":[tag("Bug", false)],"to":[tag("Defect", true)]}
    });
    done(one.send(update("ann", &help, changes)));
    assert_eq!(
        one.send(read("ann", &help)),
        json!({"ok":true,"id":help,"name":"Questions","type":"forum","parent":games,
            "topic":"Ask here","slowmode":30,"synced":true,
            "forum":{"guidelines":"Search first.","tags":[tag("Defect", true)]}})
    );
    let news = json!({"type":{"from":"text","to":"announcement"}});
    done(one.send(update("ann", &chess, news)));

    // Up, down, into another category, out of any, and a category itself.
    let (games_id, work_id) = (Some(games.as_str()), Some(work.as_str()));
    done(one.send(move_to(
        "ann",
        &help,
        (games_id, Some(&chess)),
        (games_id, None),
    )));
    done(one.send(move_to(
        "ann",
        &chess,
        (games_id, Some(&help)),
        (work_id, Some(&lobby)),
    )));
    done(one.send(move_to(
        "ann",
        &lobby,
        (work_id, None),
        (None, Some("general")),
    )));
    done(one.send(move_to("ann", &work, (None, Some(&games)), (None, None))));
    let order = |seen: Vec<String>| {
        let of = |prefix: &str| {
            let inside = seen.iter().filter(|name| name.starts_with(prefix));
            inside.cloned().collect::<Vec<_>>().join(" ")
        };
        [of("/"), of("Games/"), of("Work/"), {
            let categories = seen.iter().filter(|name| !name.contains('/'));
            categories.cloned().collect::<Vec<_>>().join(" ")
        }]
    };
    let moved = [
        "/general /Lobby",
        "Games/Questions",
        "Work/chess",
        "Work Games",
    ];
    assert_eq!(order(tree(&mut two, "bob")), moved);

    // Deleting a category keeps its channels. A deleted one is gone for good.
    done(one.send(delete("ann", &games, "Games")));
    done(one.send(delete("ann", &chess, "chess")));
    // Only who manages channels sees the category that is empty now.
    let left = ["/general /Lobby /Questions", "", "", ""];
    assert_eq!(order(tree(&mut two, "bob")), left);
    let all = ["/general /Lobby /Questions", "", "", "Work"];
    assert_eq!(order(tree(&mut one, "ann")), all);
    let mut late = post("bob", "late");
    late["channel"] = json!(chess);
    assert_eq!(two.send(late)["ok"], false);
    one.reject(read("ann", &chess), "not_found");

    drop((one, two, db));
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    assert_eq!(
        port.send(proof(&member("bob"), "again", None))["active"],
        true
    );
    assert_eq!(order(tree(&mut port, "again")), left);
    // Each change has one row with the member, and the channel before and after.
    let rows = receipts(&db);
    assert_eq!(rows.len(), 13);
    assert!(rows
        .iter()
        .all(|row| row.get_str("actor") == Ok(&member("ann"))));
    let gone = rows
        .iter()
        .find(|row| row.get_str("action") == Ok("deleted"))
        .unwrap();
    assert_eq!(
        gone.get_document("before").unwrap().get_str("name"),
        Ok("Games")
    );
    assert!(gone.is_null("after"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_managers_change_channels_and_only_those_they_see() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        mut two,
    } = host();
    let staff = done(one.send(create("ann", "Staff", "category", None)));
    let plans = done(one.send(create("ann", "plans", "text", Some(&staff))));
    let open = done(one.send(create("ann", "open", "text", None)));
    let hidden = json!([{"id":"general","overwrites":[]},{"id":staff,"overwrites":hide()}]);
    let every = |hidden: bool| -> Vec<Value> {
        vec![
            read("bob", if hidden { &plans } else { &open }),
            rename(
                "bob",
                if hidden { &plans } else { &open },
                if hidden { "plans" } else { "open" },
                "mine",
            ),
            if hidden {
                move_to("bob", &plans, (Some(&staff), None), (None, None))
            } else {
                move_to("bob", &open, (None, Some("general")), (None, None))
            },
            delete(
                "bob",
                if hidden { &plans } else { &open },
                if hidden { "plans" } else { "open" },
            ),
        ]
    };

    // An ordinary member, also with every other permission.
    for bits in [MEMBER, !(MANAGE_CHANNELS | 1 << 3)] {
        permit(&mut one, &db, "ann", bits, hidden.clone());
        assert!(!manages(&mut two, "bob"));
        for request in every(false)
            .into_iter()
            .chain([create("bob", "mine", "text", None)])
        {
            let op = request["op"].clone();
            assert_eq!(two.send(request), failed("denied"), "{op}");
        }
    }

    // A manager, for everything they see. The rest does not exist for them.
    permit(
        &mut one,
        &db,
        "ann",
        MEMBER | MANAGE_CHANNELS,
        hidden.clone(),
    );
    assert!(manages(&mut two, "bob"));
    let before = stored(&db, &plans);
    for request in every(true) {
        let op = request["op"].clone();
        assert_eq!(two.send(request), failed("not_found"), "{op}");
    }
    // Neither a hidden category nor a hidden neighbour can be named.
    for request in [
        create("bob", "spy", "text", Some(&staff)),
        move_to("bob", &open, (None, Some("general")), (Some(&staff), None)),
        move_to("bob", &open, (None, Some("general")), (None, Some(&plans))),
    ] {
        assert_eq!(two.send(request), failed("conflict"));
    }
    assert_eq!(stored(&db, &plans), before);
    let mine = done(two.send(create("bob", "mine", "text", None)));
    done(two.send(rename("bob", &mine, "mine", "ours")));
    done(two.send(move_to("bob", &mine, (None, Some(&open)), (None, None))));
    done(two.send(delete("bob", &open, "open")));
    // Bob's changes did not touch what he cannot see.
    assert_eq!(
        tree(&mut one, "ann"),
        ["/ours", "/general", "Staff", "Staff/plans"]
    );

    // The right ends with the next change of roles, on the other worker too.
    permit(
        &mut one,
        &db,
        "ann",
        MEMBER,
        json!([{"id":"general","overwrites":[]}]),
    );
    two.reject(rename("bob", &mine, "ours", "still mine"), "denied");
    // What nobody may do.
    one.reject(delete("ann", "general", "general"), "invalid");
    one.reject(
        update(
            "ann",
            "general",
            json!({"type":{"from":"text","to":"announcement"}}),
        ),
        "invalid",
    );
    one.reject(
        move_to("ann", &staff, (None, None), (Some(&staff), None)),
        "invalid",
    );
}

/// Nobody may see a channel because it moved or lost its category.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_private_channel_stays_private_wherever_it_goes() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        mut two,
    } = host();
    let staff = done(one.send(create("ann", "Staff", "category", None)));
    let public = done(one.send(create("ann", "Public", "category", None)));
    let plans = done(one.send(create("ann", "plans", "text", Some(&staff))));
    let notes = done(one.send(create("ann", "notes", "text", Some(&staff))));
    let chat = done(one.send(create("ann", "chat", "text", Some(&public))));
    let channels = json!([{"id":"general","overwrites":[]},{"id":staff,"overwrites":hide()}]);
    permit(&mut one, &db, "ann", MEMBER, channels);
    let shown = ["/general", "Public", "Public/chat"];
    let bob = |two: &mut Port| {
        let mut seen = tree(two, "bob");
        seen.sort_unstable();
        seen
    };
    assert_eq!(bob(&mut two), shown);

    done(one.send(move_to(
        "ann",
        &plans,
        (Some(&staff), None),
        (Some(&public), Some(&chat)),
    )));
    assert_eq!(bob(&mut two), shown);
    assert_eq!(one.send(read("ann", &plans))["synced"], false);
    done(one.send(move_to(
        "ann",
        &plans,
        (Some(&public), Some(&chat)),
        (None, Some("general")),
    )));
    assert_eq!(bob(&mut two), shown);
    done(one.send(delete("ann", &staff, "Staff")));
    assert_eq!(bob(&mut two), shown);
    assert_eq!(one.send(read("ann", &notes))["synced"], false);

    // Between categories with the same permissions, a channel stays synced.
    let second = done(one.send(create("ann", "Second", "category", None)));
    done(one.send(move_to(
        "ann",
        &chat,
        (Some(&public), None),
        (Some(&second), None),
    )));
    assert_eq!(one.send(read("ann", &chat))["synced"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_people_keep_each_others_changes_or_hear_of_them() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        mut two,
    } = host();
    let general = json!([{"id":"general","overwrites":[]}]);
    permit(&mut one, &db, "ann", MEMBER | MANAGE_CHANNELS, general);
    let a = done(one.send(create("ann", "a", "text", None)));
    let b = done(one.send(create("ann", "b", "text", None)));
    let together = |one: &mut Port, two: &mut Port, requests: [Value; 2]| {
        let start = Barrier::new(2);
        let [first, second] = requests;
        thread::scope(|scope| {
            let mine = scope.spawn(|| {
                start.wait();
                one.send(first)
            });
            start.wait();
            let theirs = two.send(second);
            [mine.join().unwrap(), theirs]
        })
    };
    let topic = |from: Value, to: &str| json!({"topic":{"from":from,"to":to}});

    // Different settings of one channel, and different channels, at once.
    for request in [
        [
            rename("ann", &a, "a", "a2"),
            update("bob", &a, topic(json!(null), "Topic")),
        ],
        [rename("ann", &a, "a2", "a3"), rename("bob", &b, "b", "b2")],
        [
            move_to("ann", &a, (None, Some("general")), (None, None)),
            update("bob", &b, topic(json!(null), "Other")),
        ],
    ] {
        for reply in together(&mut one, &mut two, request) {
            assert_eq!(reply["ok"], true, "{reply}");
        }
    }
    let row = stored(&db, &a).unwrap();
    assert_eq!(
        (row.get_str("name"), row.get_str("topic")),
        (Ok("a3"), Ok("Topic"))
    );
    assert_eq!(tree(&mut one, "ann"), ["/a3", "/general", "/b2"]);

    // The same setting: one wins, the other hears of it and changes nothing.
    let replies = together(
        &mut one,
        &mut two,
        [
            rename("ann", &a, "a3", "ann's"),
            rename("bob", &a, "a3", "bob's"),
        ],
    );
    let winner = replies
        .iter()
        .position(|reply| reply["ok"] == true)
        .unwrap();
    assert_eq!(replies[1 - winner], failed("conflict"));
    let name = ["ann's", "bob's"][winner];
    assert_eq!(stored(&db, &a).unwrap().get_str("name"), Ok(name));

    forget_the_limit(&db);
    // One stale part refuses the whole request, so nothing is half saved.
    let mixed = json!({"name":{"from":"old","to":"x"},"slowmode":{"from":0,"to":5}});
    one.reject(update("ann", &a, mixed), "conflict");
    assert_eq!(stored(&db, &a).unwrap().get_i64("slowmode"), Ok(0));
    // Where it was seen, and what it was called when someone confirmed.
    one.reject(
        move_to("ann", &a, (None, Some(&b)), (None, Some("general"))),
        "conflict",
    );
    one.reject(delete("ann", &a, "a3"), "conflict");
    done(two.send(delete("bob", &b, "b2")));
    one.reject(
        move_to("ann", &a, (None, None), (None, Some(&b))),
        "conflict",
    );
    one.reject(rename("ann", &b, "b2", "b3"), "not_found");
}

/// A category that a manager cannot view is still listed for a channel in it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_hidden_category_that_is_listed_is_not_the_managers_to_change() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        mut two,
    } = host();
    let staff = done(one.send(create("ann", "Staff", "category", None)));
    // The hidden one is above, where the place of `desk` could give it away.
    let plans = done(one.send(create("ann", "plans", "text", Some(&staff))));
    let desk = done(one.send(create("ann", "desk", "text", Some(&staff))));
    let open = done(one.send(create("ann", "open", "text", None)));
    // `desk` has its own rule that shows it.
    let show = json!([{"type":"role","id":"lead","generation":null,"allow":"1024","deny":"0"}]);
    let reply = one.send(json!({"op":"channels","session":hash("ann")}));
    let mut channels = reply["channels"].as_array().unwrap().clone();
    for channel in &mut channels {
        let id = channel["id"].as_str().unwrap().to_owned();
        let (mode, rules) = if id == desk {
            ("custom", show.clone())
        } else if id == staff {
            ("custom", hide())
        } else if id == plans {
            ("category", json!([]))
        } else {
            ("custom", json!([]))
        };
        *channel = json!({"id":id,"permissionsMode":mode,"overwrites":rules});
    }
    permit_role(
        &mut one,
        &db,
        MEMBER | MANAGE_CHANNELS,
        json!([{"id":"general","overwrites":[]}]),
    );
    let reply = one.send(json!({"op":"replace_channels","session":hash("ann"),
        "revision":revision(&db),"channels":channels}));
    assert_eq!(reply["ok"], true, "{reply}");
    let seen = tree(&mut two, "bob");
    assert!(seen.contains(&"Staff".into()) && seen.contains(&"Staff/desk".into()));
    assert!(!seen.contains(&"Staff/plans".into()));

    for request in [
        read("bob", &staff),
        rename("bob", &staff, "Staff", "Mine"),
        delete("bob", &staff, "Staff"),
        move_to("bob", &staff, (None, None), (None, None)),
    ] {
        assert_eq!(two.send(request), failed("not_found"));
    }
    // Neither a new nor another channel goes into it, nor below a hidden one.
    for request in [
        create("bob", "spy", "text", Some(&staff)),
        move_to(
            "bob",
            &open,
            (None, Some("general")),
            (Some(&staff), Some(&desk)),
        ),
        move_to(
            "bob",
            &desk,
            (Some(&staff), None),
            (Some(&staff), Some(&plans)),
        ),
        // The place that was seen must not say more than the member sees.
        move_to("bob", &desk, (Some(&staff), Some(&plans)), (None, None)),
    ] {
        assert_eq!(two.send(request), failed("conflict"));
    }
    // What he sees in it is his to change, and may leave.
    done(two.send(rename("bob", &desk, "desk", "front")));
    done(two.send(move_to("bob", &desk, (Some(&staff), None), (None, None))));
}

/// Posting in an announcement channel needs a right of its own.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_who_may_announce_can_open_an_announcement_channel_to_all() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        mut two,
    } = host();
    let news = done(one.send(create("ann", "news", "announcement", None)));
    let general = json!([{"id":"general","overwrites":[]}]);
    let kind = |from: &str, to: &str| json!({"type":{"from":from,"to":to}});
    permit_role(&mut one, &db, MEMBER | MANAGE_CHANNELS, general.clone());
    let open = kind("announcement", "text");
    two.reject(update("bob", &news, open.clone()), "denied");
    done(two.send(rename("bob", &news, "news", "updates")));
    let more = MEMBER | MANAGE_CHANNELS | 1 << 13;
    permit_role(&mut one, &db, more, general);
    done(two.send(update("bob", &news, open)));
    done(two.send(update("bob", &news, kind("text", "announcement"))));
}

/// The owner reads all rules in one answer, so all of them together are limited.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_change_cannot_store_more_than_the_community_can_read() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        ..
    } = host();
    let top = done(one.send(create("ann", "Top", "category", None)));
    let rows = db.collection::<Document>("role_config");
    let mut row = role_config(&db);
    // One category with 90 rules, and channels that follow it.
    let roles = row.get_array_mut("roles").unwrap();
    let everyone = roles[0].as_document().unwrap().clone();
    let mut rules = vec![];
    for n in 1..=90 {
        let mut role = everyone.clone();
        role.insert("id", format!("r{n}"));
        role.insert("name", format!("r{n}"));
        role.insert("position", n);
        roles.push(role.into());
        rules.push(
            doc! {"type":"role","id":format!("r{n}"),"generation":mongodb::bson::Bson::Null,
            "allow":"0","deny":"1024"},
        );
    }
    let channels = row.get_array_mut("channels").unwrap();
    let at = channels
        .iter()
        .position(|channel| channel.as_document().unwrap().get_str("id") == Ok(&top))
        .unwrap();
    let category = channels[at].as_document_mut().unwrap();
    category.insert("overwrites", rules);
    let mut child = channels[1 - at].as_document().unwrap().clone();
    child.insert("parentId", &top);
    child.insert("permissionsMode", "category");
    for n in channels.len()..200 {
        child.insert("id", format!("x{n}"));
        child.insert("name", format!("x{n}"));
        child.insert("position", n as i32);
        channels.push(child.clone().into());
    }
    rows.replace_one(doc! {"_id":key()}, row).run().checked();

    let before = revision(&db);
    let full = failed("too_many");
    assert_eq!(one.send(delete("ann", &top, "Top")), full);
    assert_eq!(one.send(create("ann", "more", "text", None)), full);
    assert_eq!(revision(&db), before);
    // With only 20 channels in it, the category can go.
    let mut row = role_config(&db);
    row.get_array_mut("channels").unwrap().truncate(22);
    rows.replace_one(doc! {"_id":key()}, row).run().checked();
    done(one.send(delete("ann", &top, "Top")));
    let roles = one.send(json!({"op":"roles","session":hash("ann")}));
    assert_eq!(roles["ok"], true);
    assert!(roles.to_string().len() < 1024 * 1024);
    // The receipt says which channels lost their category.
    let receipt = receipts(&db).pop().unwrap();
    assert_eq!(receipt.get_array("released").unwrap().len(), 20);
}

/// The first answer to a request belongs to one membership.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repeated_change_is_answered_only_for_the_same_membership() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        mut two,
    } = host();
    let lounge = done(one.send(create("ann", "Lounge", "voice", None)));
    let general = json!([{"id":"general","overwrites":[]}]);
    permit(&mut one, &db, "ann", MEMBER | MANAGE_CHANNELS, general);
    let gone = delete("bob", &lounge, "Lounge");
    let reply = two.send(gone.clone());
    // The gateway ends the calls in exactly this channel.
    assert_eq!(reply["voice"], json!([lounge]));
    let mut other = gone.clone();
    other["session"] = json!(hash("ann"));
    one.reject(other, "conflict");
    // Bob leaves and joins again.
    let leave = json!({"op":"leave","session":hash("bob")});
    assert_eq!(two.send(leave)["ok"], true);
    let state = two.send(proof(&member("bob"), "bob-2", None));
    let joined = two.send(proof(&member("bob"), "bob-3", state["revision"].as_i64()));
    assert_eq!(joined["ok"], true, "{joined}");
    let mut later = gone;
    later["session"] = json!(hash("bob-3"));
    two.reject(later, "conflict");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn tags_are_checked_like_every_other_value() {
    let Host {
        fixture: _fixture,
        mut one,
        ..
    } = host();
    let tag = |name: &str| json!({"id":"bug","name":name,"required":false,"restricted":false});
    let mut forum = create("ann", "Help", "forum", None);
    forum["forum"] = json!({"guidelines":"Be kind.","tags":[tag("Bug")]});
    let help = done(one.send(forum));
    let tags = |from: &str, to: &str| json!({"tags":{"from":[tag(from)],"to":[tag(to)]}});
    one.reject(update("ann", &help, tags("Old", "New")), "conflict");
    one.reject(update("ann", &help, tags("Bug", "\u{3164}")), "invalid");
    done(one.send(update("ann", &help, tags("Bug", "Defect"))));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repeated_request_is_done_once_and_changes_are_limited() {
    let Host {
        fixture,
        db,
        mut one,
        mut two,
    } = host();
    assert_eq!(
        two.send(proof(&member("ann"), "ann-2", None))["active"],
        true
    );
    let mut same = create("ann", "once", "text", None);
    let first = done(one.send(same.clone()));
    same["session"] = json!(hash("ann-2"));
    let again = json!({"ok":true,"channel":first,"retry":true,"changed":false,"voice":[]});
    assert_eq!(two.send(same.clone()), again);
    same["name"] = json!("other");
    two.reject(same, "conflict");

    // Repeating works after the change is no longer possible.
    let gone = delete("ann", &first, "once");
    done(one.send(gone.clone()));
    assert_eq!(one.send(gone), again);
    // Nothing to change writes nothing.
    let count = receipts(&db).len();
    for nothing in [
        rename("ann", "general", "general", "general"),
        move_to("ann", "general", (None, None), (None, None)),
    ] {
        let reply = one.send(nothing);
        assert_eq!(
            (&reply["ok"], &reply["changed"]),
            (&json!(true), &json!(false))
        );
    }
    assert_eq!(receipts(&db).len(), count);

    let mut requests = vec![];
    for n in count..10 {
        requests.push(create("ann", &format!("n{n}"), "text", None));
        done(one.send(requests[n - count].clone()));
    }
    let refused = one.send(create("ann", "too many", "text", None));
    assert_eq!(refused["error"], "rate_limited", "{refused}");
    assert_eq!(one.send(requests[0].clone())["retry"], true);
    drop(fixture);
}

/// A change that began while the member still had the right must not commit
/// after the right is gone.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_change_cannot_outlive_the_right_to_make_it() {
    let Host {
        fixture,
        db,
        mut one,
        mut two,
    } = host();
    let general = json!([{"id":"general","overwrites":[]}]);
    permit(
        &mut one,
        &db,
        "ann",
        MEMBER | MANAGE_CHANNELS,
        general.clone(),
    );
    let at = revision(&db);
    // Bob's request has passed the check and waits before it looks for a receipt.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands": ["find"], "namespace": "intercord.audit",
        "blockConnection": true, "blockTimeMS": 1_500},
    );
    let late = thread::scope(|scope| {
        let late = scope.spawn(|| two.send(create("bob", "late", "text", None)));
        thread::sleep(Duration::from_millis(500));
        permit(&mut one, &db, "ann", MEMBER, general);
        assert!(!late.is_finished());
        late.join().unwrap()
    });
    assert_eq!(late, failed("denied"));
    assert_eq!(revision(&db), at + 1);
    assert!(receipts(&db).is_empty());
}
