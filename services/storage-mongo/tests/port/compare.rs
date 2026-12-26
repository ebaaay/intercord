//! The worker before and after the access policies, on two equal databases.
//! Every kind of member sends every command with many values in every field,
//! also while stored rows are missing or damaged. Removed by the next commit.
use super::*;
use intercord_storage_mongo::commands;
use std::{collections::BTreeMap, process::Command};

const OWNER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TARGET: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

struct Pair {
    hosts: [Fixture; 2],
    ports: [Port; 2],
    sent: usize,
    answers: BTreeMap<String, usize>,
}

/// Times and proof lifetimes differ between the two databases.
fn timeless(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            for (name, field) in fields {
                if ["createdAt", "activityAt", "until", "expires"].contains(&name.as_str())
                    && !field.is_null()
                {
                    *field = json!("time");
                } else {
                    timeless(field);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(timeless),
        _ => {}
    }
}

impl Pair {
    fn send(&mut self, request: &Value) -> Value {
        // Age earlier forum writes, so that the burst limit never depends on
        // which worker was a moment faster.
        if ["forum_post", "forum_reply"].contains(&request["op"].as_str().unwrap()) {
            self.change(|db| {
                db.collection::<Document>("audit")
                    .update_many(
                        doc! {"createdAt": {"$exists": true}},
                        doc! {"$set": {"createdAt": DateTime::from_millis(1)}},
                    )
                    .run()
                    .checked();
            });
        }
        let [mut old, mut new] = [0, 1].map(|side| self.ports[side].send(request.clone()));
        timeless(&mut old);
        timeless(&mut new);
        assert!(old == new, "{request}\nold {old}\nnew {new}");
        self.sent += 1;
        let answer = new["error"].as_str().unwrap_or("ok").to_owned();
        *self.answers.entry(answer).or_default() += 1;
        new
    }

    fn ok(&mut self, request: Value) -> Value {
        let reply = self.send(&request);
        assert_eq!(reply["ok"], true, "{request} {reply}");
        reply
    }

    fn change(&self, change: impl Fn(&Database)) {
        self.hosts.iter().for_each(|host| change(&host.database()));
    }

    /// Every stored row, without times.
    fn same_rows(&self) {
        let [old, new] = [0, 1].map(|side| {
            let db = self.hosts[side].database();
            let mut names = db.list_collection_names().run().checked();
            names.sort();
            names
                .into_iter()
                .filter(|name| name != "proofs")
                .map(|name| {
                    let rows = db
                        .collection::<Document>(&name)
                        .find(doc! {})
                        .run()
                        .checked();
                    let mut rows = rows
                        .map(|row| {
                            let mut row = serde_json::to_value(row.checked()).unwrap();
                            timeless(&mut row);
                            // A stored receipt is a reply inside a string.
                            if let Some(text) = row["response"].as_str() {
                                let mut reply = serde_json::from_str(text).unwrap();
                                timeless(&mut reply);
                                row["response"] = reply;
                            }
                            row.to_string()
                        })
                        .collect::<Vec<_>>();
                    rows.sort();
                    (name, rows)
                })
                .collect::<Vec<_>>()
        });
        assert!(old == new, "the two databases differ");
    }
}

fn old_worker(host: &Fixture) -> Command {
    let mut cmd = Command::new(std::env::var_os("INTERCORD_OLD_WORKER").unwrap());
    cmd.env_clear();
    host.configure(&mut cmd);
    cmd
}

#[test]
#[ignore = "needs INTERCORD_OLD_WORKER, the worker from before this change"]
fn both_workers_give_the_same_answers() {
    let hosts = [Fixture::create(), Fixture::create()];
    let ports = [
        Port::start_configured(old_worker(&hosts[0]), 8_388_608, 4),
        Port::start(&hosts[1]),
    ];
    let mut pair = Pair {
        hosts,
        ports,
        sent: 0,
        answers: BTreeMap::new(),
    };
    let people = [
        (OWNER, "owner"),
        (TARGET, "target"),
        ("m_ccccccccccccccccccccccccccccccccccccccccccc", "plain"),
        ("m_ddddddddddddddddddddddddddddddddddddddddddd", "moderator"),
        ("m_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "admin"),
        ("m_fffffffffffffffffffffffffffffffffffffffffff", "silent"),
        ("m_ggggggggggggggggggggggggggggggggggggggggggg", "timed-out"),
        ("m_hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh", "kicked"),
    ];
    for (member, seed) in people {
        pair.ok(proof(member, seed, Some(0)));
    }
    let forum = |id: &str, position: i32| {
        json!({"id":id,"name":id,"type":"forum","position":position,"forum":{
            "guidelines":"Be kind.",
            "tags":[{"id":"bug","name":"Bug","required":false,"restricted":false}]}})
    };
    pair.ok(replace_channels(
        "owner",
        0,
        json!([
            {"id":"general","name":"general","type":"text","position":0},
            forum("help", 1),
            {"id":"voice","name":"voice","type":"voice","position":2},
            {"id":"news","name":"news","type":"announcement","position":3},
            {"id":"top","name":"top","type":"category","position":4},
            {"id":"secret","name":"secret","type":"text","position":5},
            forum("secret-forum", 6),
            {"id":"secret-voice","name":"secret-voice","type":"voice","position":7}
        ]),
    ));
    let hidden =
        json!([{"type":"role","id":"everyone","generation":null,"allow":"0","deny":"1024"}]);
    let everyone = (1_u64 << 10 | 1 << 11 | 1 << 16 | 1 << 20 | 1 << 21).to_string();
    let role = |id: &str, position: i32, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    pair.ok(
        json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
             "permissions":everyone},
            role("silent", 1, 0), role("mod", 2, 1 << 40 | 1 << 1), role("admin", 3, 1 << 3)],
        "assignments":[
            {"member":people[3].0,"generation":1,"roleIds":["mod"]},
            {"member":people[4].0,"generation":1,"roleIds":["admin"]},
            {"member":people[5].0,"generation":1,"roleIds":["silent"]}],
        "channels":[
            {"id":"secret","overwrites":hidden},{"id":"secret-forum","overwrites":hidden},
            {"id":"secret-voice","overwrites":hidden},
            {"id":"general","overwrites":[{"type":"member","id":people[5].0,"generation":1,
                "allow":"0","deny":"2048"}]}]}),
    );
    let mut threads = vec![json!("thread-999")];
    for (channel, visibility) in [
        ("help", "public"),
        ("help", "private"),
        ("secret-forum", "public"),
    ] {
        let nonce = format!("{channel}-{visibility}");
        let made = forum_post_visibility(
            "owner",
            channel,
            &nonce,
            "Title",
            &["bug"],
            "Text",
            visibility,
        );
        threads.push(pair.ok(made)["thread"]["id"].clone());
    }
    let mut files = vec![json!(format!("att-{}", "0".repeat(64)))];
    for channel in ["general", "secret"] {
        let made = attachment_upload("owner", channel, channel, "a.txt", "text/plain", "YWI=");
        let made = if channel == "secret" {
            attachment_upload("owner", channel, channel, "a.txt", "text/plain", "YWJj")
        } else {
            made
        };
        files.push(pair.ok(made)["attachment"]["id"].clone());
    }
    pair.ok(json!({"op":"consent_ownership","session":hash("target"),"revision":0}));

    // End two sessions in the database only, so both workers still hold them.
    pair.change(|db| {
        db.collection::<Document>("member_timeouts")
            .insert_one(doc! {
                "_id": member_key("m_ggggggggggggggggggggggggggggggggggggggggggg"),
                "generation": 1_i64, "until": 4_102_444_800_000_i64, "revision": 0_i64,
                "requestId": "seeded"
            })
            .run()
            .checked();
    });

    let seeds = [
        "owner",
        "target",
        "plain",
        "moderator",
        "admin",
        "silent",
        "timed-out",
        "nobody",
    ];
    // These end sessions or change who may do what, so they come last.
    let late = [
        "leave",
        "revoke",
        "transfer_ownership",
        "kick",
        "replace_roles",
        "replace_channels",
    ];
    let values = |field: &str| -> Vec<Value> {
        match field {
            "channel" => [
                "general",
                "help",
                "voice",
                "news",
                "top",
                "secret",
                "secret-forum",
                "secret-voice",
                "absent",
                "bad id",
            ]
            .map(|id| json!(id))
            .to_vec(),
            "thread" => threads.clone(),
            "attachment" => files.clone(),
            "target" => people.iter().map(|person| json!(person.0)).collect(),
            "target_generation" => vec![json!(0), json!(2)],
            "archived" | "pinned" | "locked" => vec![json!(true), json!(false)],
            "visibility" => vec![json!("private"), json!("other")],
            "seat" => vec![json!("listen")],
            "revision" => vec![json!(-1), json!(2), json!(7)],
            "before" => vec![json!(1), json!(0)],
            "sort" | "title" | "content" | "nonce" | "request_id" | "cursor" | "tag" | "tags" => {
                vec![json!(""), json!("other")]
            }
            _ => vec![],
        }
    };
    let mut nonce = 0;
    let round = |pair: &mut Pair, ops: &dyn Fn(&str) -> bool, nonce: &mut i32, wide: bool| {
        for command in commands().filter(|command| ops(command.op)) {
            let mut plain = (command.example)();
            for (field, usable) in [("thread", &threads), ("attachment", &files)] {
                if plain.get(field).is_some() {
                    plain[field] = usable[1].clone();
                }
            }
            if plain.get("cursor").is_some() {
                plain.as_object_mut().unwrap().remove("cursor");
            }
            let mut bodies = vec![plain.clone()];
            if wide {
                for field in plain.as_object().unwrap().keys() {
                    for value in values(field) {
                        let mut body = plain.clone();
                        body[field] = value;
                        bodies.push(body.clone());
                        // A second thread or channel matters with each switch.
                        if ["channel", "thread"].contains(&field.as_str())
                            && body.get("archived").is_some()
                        {
                            body["archived"] = json!(false);
                            bodies.push(body);
                        }
                    }
                }
            }
            for body in bodies {
                for seed in seeds {
                    let mut body = body.clone();
                    if body.get("session").is_some() {
                        body["session"] = json!(hash(seed));
                    }
                    pair.send(&body);
                    // A fresh nonce reaches the write, the same one the replay.
                    for field in ["nonce", "request_id"] {
                        if body.get(field).is_some() && body[field] != "" {
                            *nonce += 1;
                            body[field] = json!(format!("fresh-{nonce}"));
                            pair.send(&body);
                            pair.send(&body);
                        }
                    }
                }
            }
        }
    };
    let early = |op: &str| !late.contains(&op) && op != "apply_timeout";
    round(&mut pair, &early, &mut nonce, true);
    pair.same_rows();

    // The same commands while stored rows are missing or damaged.
    let scope = key();
    type Damage<'a> = (&'a str, Document, Option<Document>);
    let damage: Vec<Damage<'_>> = vec![
        ("ownership", doc! {"_id": &scope}, None),
        (
            "ownership",
            doc! {"_id": &scope},
            Some(doc! {"generation": "one"}),
        ),
        (
            "ownership",
            doc! {"_id": &scope},
            Some(doc! {"generation": 2_i64}),
        ),
        ("role_config", doc! {"_id": &scope}, None),
        (
            "role_config",
            doc! {"_id": &scope},
            Some(doc! {"revision": "x"}),
        ),
        ("policies", doc! {"_id": &scope}, None),
        ("chat_counters", doc! {"_id": &scope}, None),
        (
            "members",
            doc! {"_id": member_key(people[5].0)},
            Some(doc! {"generation": "x"}),
        ),
        ("members", doc! {"_id": member_key(people[2].0)}, None),
        ("member_timeouts", doc! {}, Some(doc! {"until": "x"})),
    ];
    for (collection, row, set) in damage {
        let kept = pair.hosts.each_ref().map(|host| {
            let rows = host.database().collection::<Document>(collection);
            let kept = rows.find_one(row.clone()).run().checked().unwrap();
            match &set {
                None => drop(rows.delete_one(row.clone()).run().checked()),
                Some(set) => drop(
                    rows.update_one(row.clone(), doc! {"$set": set.clone()})
                        .run()
                        .checked(),
                ),
            }
            kept
        });
        round(&mut pair, &|op| op != "revoke", &mut nonce, false);
        for (host, kept) in pair.hosts.iter().zip(kept) {
            let rows = host.database().collection::<Document>(collection);
            let id = doc! {"_id": kept.get("_id").unwrap().clone()};
            rows.replace_one(id, kept).upsert(true).run().checked();
        }
    }
    pair.same_rows();

    for op in ["apply_timeout", "replace_channels", "replace_roles", "kick"] {
        round(&mut pair, &|name| name == op, &mut nonce, true);
    }
    pair.same_rows();
    // Transfer with consent, an exact repeat from both sides, then sign out.
    for (member, seed) in people {
        pair.send(&proof(member, seed, None));
        pair.send(&proof(member, &format!("{seed}-again"), Some(1)));
    }
    for generation in [1, 2, 3] {
        pair.send(&json!({"op":"consent_ownership","session":hash("target"),"revision":0}));
        for seed in ["plain", "owner", "owner", "target", "owner-again"] {
            for revision in [0, 1] {
                pair.send(
                    &json!({"op":"transfer_ownership","session":hash(seed),"target":TARGET,
                    "target_generation":generation,"revision":revision}),
                );
            }
        }
    }
    round(&mut pair, &|op| op == "leave", &mut nonce, true);
    round(&mut pair, &|op| op == "auth", &mut nonce, false);
    round(&mut pair, &|op| op == "revoke", &mut nonce, true);
    round(&mut pair, &|_| true, &mut nonce, false);
    pair.same_rows();
    println!("{} requests, same answers: {:?}", pair.sent, pair.answers);
    for answer in [
        "ok",
        "denied",
        "unauthorized",
        "invalid",
        "conflict",
        "not_found",
        "unavailable",
    ] {
        assert!(
            pair.answers.contains_key(answer),
            "no request was answered {answer}"
        );
    }
}
