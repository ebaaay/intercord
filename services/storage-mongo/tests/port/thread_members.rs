//! Private threads of text channels and who is in them, with real MongoDB
//! transactions and two workers.
use super::mentions::{role_id, user};
use super::message_actions::{page, say, ANN, BOB, OWNER};
use super::*;
use std::{
    process::{Command, Output},
    time::{Duration, Instant},
};

/// Everybody has these. Only "starter" opens private threads.
const EVERYONE: u64 = 1 << 10 | 1 << 11 | 1 << 16 | 1 << 35 | 1 << 38;
const VIEW: u64 = 1 << 10;
const REPLY: u64 = 1 << 38;
const PRIVATE: u64 = 1 << 36;
const MANAGE: u64 = 1 << 34;
const AUDIT: u64 = 1 << 7;
const MENTION: u64 = 1 << 17;

fn person(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

#[track_caller]
fn ok(port: &mut Port, request: Value) -> Value {
    let answer = port.send(request);
    assert_eq!(answer["ok"], true, "{answer}");
    answer
}

/// Give the roles of this test, and channels with these overwrites.
fn rights(revision: i64, mods: &[(&str, i64)], starters: &[(&str, i64)], rules: Value) -> Value {
    let role = |id: &str, position: i32, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let mut assigned: Vec<_> = mods.iter().map(|held| (held, "mod")).collect();
    assigned.extend(starters.iter().map(|held| (held, "starter")));
    assigned.sort_unstable();
    let assigned: Vec<_> = assigned
        .into_iter()
        .map(|((member, generation), role)| {
            json!({"member":member,"generation":generation,"roleIds":[role]})
        })
        .collect();
    json!({"op":"replace_roles","session":hash("owner"),"revision":revision,
        "roles":[role("everyone", 0, EVERYONE), role("starter", 1, PRIVATE), role("mod", 2, MANAGE)],
        "assignments":assigned, "channels":[{"id":"general","overwrites":rules}]})
}

/// The owner, Ann who may start private threads, Bob, and Cara, who only reads
/// along and is in nothing. The channels "general", "help" and "news".
fn setup(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    let cara = person('d');
    for (seed, member) in [
        ("owner", OWNER),
        ("ann", ANN),
        ("bob", BOB),
        ("cara", cara.as_str()),
    ] {
        ok(&mut port, proof(member, seed, Some(0)));
    }
    let mut channels = forum_channels("Help", forum_tags(&[("bug", "Bug", false, false)]));
    let list = channels.as_array_mut().unwrap();
    list.push(json!({"id":"news","name":"news","type":"announcement","position":2}));
    ok(&mut port, replace_channels("owner", 0, channels));
    ok(&mut port, rights(1, &[], &[(ANN, 1)], json!([])));
    port
}

fn private(seed: &str, content: &str) -> Value {
    let nonce = test_nonce();
    forum_post_visibility(seed, "general", &nonce, "Secret", &[], content, "private")
}

#[track_caller]
fn open(port: &mut Port, seed: &str) -> String {
    let post = ok(port, private(seed, "Secret starter"));
    post["thread"]["id"].as_str().unwrap().to_owned()
}

fn change(seed: &str, thread: &str, member: &str, present: bool) -> Value {
    change_at(seed, thread, (member, 1), present)
}

fn change_at(seed: &str, thread: &str, (member, generation): (&str, i64), present: bool) -> Value {
    json!({"op":"thread_member","session":hash(seed),"thread":thread,"member":member,
        "generation":generation,"present":present,"request_id":test_nonce()})
}

fn members(seed: &str, thread: &str) -> Value {
    json!({"op":"thread_members","session":hash(seed),"thread":thread})
}

fn leave(seed: &str, thread: &str) -> Value {
    json!({"op":"thread_leave","session":hash(seed),"thread":thread,"request_id":test_nonce()})
}

fn invitable(seed: &str, thread: &str, value: bool) -> Value {
    json!({"op":"forum_update","session":hash(seed),"thread":thread,"invitable":value,
        "nonce":test_nonce()})
}

fn listed(port: &mut Port, seed: &str) -> Vec<String> {
    thread_ids(&ok(
        port,
        forum_list_visibility(seed, "general", "private", None, None, None, None),
    ))
}

#[track_caller]
fn inside(port: &mut Port, seed: &str, thread: &str) -> Vec<String> {
    let answer = ok(port, members(seed, thread));
    let mut found: Vec<_> = answer["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap().to_owned())
        .collect();
    found.sort_unstable();
    found
}

/// Nothing that a member can ask shows them this thread.
#[track_caller]
fn shut_out(port: &mut Port, seed: &str, thread: &str) {
    for request in [
        forum_thread(seed, thread),
        forum_thread_page(seed, thread, None),
        members(seed, thread),
        leave(seed, thread),
        forum_reply(seed, thread, &test_nonce(), "Let me in"),
        forum_update(seed, thread, &test_nonce(), None, None, Some(true)),
        change(seed, thread, BOB, true),
        change(seed, thread, BOB, false),
    ] {
        port.reject(request, "not_found");
    }
    assert!(!listed(port, seed).contains(&thread.to_owned()));
}

fn verified(fixture: &Fixture) -> Output {
    command(fixture).arg("--verify").output().unwrap()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn private_threads_over_http() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    // The gateway takes only IDs that stand for 32 bytes.
    let people = ["owner", "ann", "bob", "cara"];
    let people = people.map(|name| (name, format!("m_{}A", &hash(name)[..42])));
    for (name, member) in &people {
        ok(&mut port, proof(member, name, Some(0)));
    }
    let channels = forum_channels("Help", forum_tags(&[("bug", "Bug", false, false)]));
    ok(&mut port, replace_channels("owner", 0, channels));
    ok(&mut port, rights(1, &[], &[(&people[1].1, 1)], json!([])));
    drop(port);
    let people = people.iter().map(|(name, member)| {
        let token = format!("{}A", &hash(&format!("gateway-{name}"))[..42]);
        let resume = proof(member, &token, None);
        let person = json!({"resume":resume, "token":token, "member":member});
        ((*name).to_owned(), person)
    });
    let people: serde_json::Map<_, _> = people.collect();
    let file = fixture.dir.join("people.json");
    fs::write(&file, json!({ "people": people }).to_string()).unwrap();
    let mut mix = Command::new("mix");
    fixture.configure(&mut mix);
    let script = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port/thread_members.exs");
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args(["run", "--no-start", script])
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(&file)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_outsider_gets_the_same_answers_with_and_without_a_private_thread() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    ok(&mut port, say("owner", "general", "seen", "Hello"));
    ok(
        &mut port,
        super::text_threads::start("ann", "general", &test_nonce(), None),
    );
    // Cara may read the audit log, which is not a right to see private threads.
    let rule = json!([{"type":"member","id":person('d'),"generation":1,
        "allow":PRIVATE.to_string(),"deny":"0"}]);
    let mut request = rights(2, &[], &[(ANN, 1)], rule);
    request["roles"][0]["permissions"] = json!((EVERYONE | AUDIT).to_string());
    ok(&mut port, request);

    let ask = |port: &mut Port, thread: &str| {
        let mut asked = vec![
            page("cara", "general"),
            json!({"op":"directory","session":hash("cara")}),
            json!({"op":"channels","session":hash("cara")}),
            json!({"op":"read_state","session":hash("cara")}),
            json!({"op":"audit_log","session":hash("cara"),"limit":50}),
            json!({"op":"search","session":hash("cara"),"content":"Secret"}),
        ];
        for visibility in ["public", "private"] {
            for archived in [false, true] {
                let mut list = forum_list_archived("cara", "general", archived, Some(1), None);
                list["visibility"] = json!(visibility);
                asked.push(list);
            }
        }
        for mut request in [
            forum_thread("cara", thread),
            forum_thread_page("cara", thread, Some(1 << 60)),
            members("cara", thread),
            leave("cara", thread),
            change("cara", thread, &person('d'), true),
            change("cara", thread, BOB, false),
            forum_reply("cara", thread, "same", "Text"),
            forum_update("cara", thread, "same", None, None, Some(true)),
            invitable("cara", thread, false),
        ] {
            if request.get("nonce").is_some() {
                request["nonce"] = json!("same");
            }
            asked.push(request);
        }
        let answers: Vec<_> = asked
            .into_iter()
            .map(|request| port.send(request))
            .collect();
        answers
    };
    let missing = "thread-9000000000000000000";
    let before = ask(&mut port, missing);
    assert_eq!(before[6]["threads"].as_array().unwrap().len(), 1);

    let id = open(&mut port, "ann");
    assert_eq!(ask(&mut port, &id), before);
    ok(&mut port, change("ann", &id, BOB, true));
    let answer = format!("Hello {}", user(OWNER));
    ok(&mut port, forum_reply("bob", &id, &test_nonce(), &answer));
    ok(
        &mut port,
        forum_update("owner", &id, &test_nonce(), None, Some(true), Some(true)),
    );
    ok(&mut port, change("owner", &id, BOB, false));
    assert_eq!(ask(&mut port, &id), before);
    assert_eq!(ask(&mut port, missing), before);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn who_may_start_invite_remove_and_leave() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let cara = person('d');
    port.reject(private("bob", "No right"), "denied");
    for (field, value) in [("source", json!("msg-1")), ("tags", json!(["bug"]))] {
        let mut request = private("ann", "Text");
        request[field] = value;
        port.reject(request, "invalid");
    }
    let mut public = super::text_threads::start("ann", "general", &test_nonce(), None);
    let mut news = private("owner", "Text");
    news["channel"] = json!("news");
    port.reject(news, "invalid");
    let open_thread = ok(&mut port, public.clone());
    let open_thread = open_thread["thread"]["id"].as_str().unwrap().to_owned();
    public["nonce"] = json!(test_nonce());
    public["invitable"] = json!(true);
    port.reject(public, "invalid");
    for request in [
        change("ann", &open_thread, BOB, true),
        members("ann", &open_thread),
        leave("ann", &open_thread),
        invitable("ann", &open_thread, true),
    ] {
        port.reject(request, "invalid");
    }
    port.reject(change("bob", &open_thread, BOB, true), "denied");

    let post = private("ann", "Secret starter");
    let made = ok(&mut port, post.clone());
    assert_eq!(made["thread"]["invitable"], true);
    assert_eq!(made["thread"]["visibility"], "private");
    let id = made["thread"]["id"].as_str().unwrap().to_owned();
    assert_eq!(inside(&mut port, "ann", &id), [ANN]);
    for seed in ["bob", "cara"] {
        shut_out(&mut port, seed, &id);
    }
    // The owner sees every thread without being in it.
    assert_eq!(listed(&mut port, "owner"), [id.as_str()]);
    assert_eq!(ok(&mut port, leave("owner", &id))["changed"], false);

    // Everybody in it may add others, but only some may remove them.
    let added = ok(&mut port, change("ann", &id, BOB, true));
    assert_eq!(added, json!({"ok":true,"changed":true}));
    assert_eq!(
        ok(&mut port, change("ann", &id, BOB, true))["changed"],
        false
    );
    assert_eq!(listed(&mut port, "bob"), [id.as_str()]);
    ok(&mut port, forum_reply("bob", &id, &test_nonce(), "Thanks"));
    let seen = ok(&mut port, members("bob", &id));
    assert_eq!([&seen["canAdd"], &seen["canRemove"]], [true, false]);
    ok(&mut port, change("bob", &id, &cara, true));
    port.reject(change("bob", &id, &cara, false), "denied");
    port.reject(change("bob", &id, ANN, false), "denied");
    ok(&mut port, change("ann", &id, &cara, false));
    shut_out(&mut port, "cara", &id);

    // Only a gateway that asks learns which membership an invitation is for.
    for (asks, told) in [(false, false), (true, true)] {
        let request = json!({"op":"directory","session":hash("bob"),"generations":asks});
        let answer = ok(&mut port, request);
        let people = answer["buckets"].as_array().unwrap().iter();
        let mut people = people.flat_map(|bucket| bucket["members"].as_array().unwrap());
        assert!(people.all(|person| person.get("generation").is_some() == told));
    }

    // `invitable` is for moderators to change, and its author still invites.
    port.reject(invitable("ann", &id, false), "denied");
    ok(&mut port, invitable("owner", &id, false));
    port.reject(change("bob", &id, &cara, true), "denied");
    ok(&mut port, change("ann", &id, &cara, true));
    // Somebody else, an earlier membership, and nobody.
    port.reject(change("ann", &id, &person('e'), true), "not_found");
    port.reject(change_at("ann", &id, (&cara, 7), false), "conflict");
    let mut unnamed = change("ann", &id, &cara, false);
    unnamed.as_object_mut().unwrap().remove("generation");
    port.reject(unnamed, "invalid");
    ok(&mut port, change("ann", &id, &cara, false));

    // A locked thread keeps its members, but everybody may leave.
    let lock = |locked| forum_update("owner", &id, &test_nonce(), None, Some(locked), None);
    ok(&mut port, lock(true));
    port.reject(change("ann", &id, &cara, true), "denied");
    port.reject(change("ann", &id, BOB, false), "denied");
    ok(&mut port, change("owner", &id, &cara, true));
    assert_eq!(ok(&mut port, leave("cara", &id))["changed"], true);
    shut_out(&mut port, "cara", &id);
    ok(&mut port, lock(false));

    // Timed out, one reads on and can leave, and nothing else.
    ok(&mut port, apply_timeout("owner", BOB, 1, 600, "quiet"));
    ok(&mut port, forum_thread("bob", &id));
    port.reject(change("bob", &id, BOB, false), "denied");
    ok(&mut port, leave("bob", &id));
    port.reject(forum_thread("bob", &id), "not_found");
    ok(
        &mut port,
        json!({"op":"remove_timeout","session":hash("owner"),"target":BOB,
            "target_generation":1,"request_id":"speak"}),
    );
    shut_out(&mut port, "bob", &id);

    // The author can leave too, and then has no way back alone.
    ok(&mut port, leave("ann", &id));
    shut_out(&mut port, "ann", &id);
    port.reject(post, "not_found");
    // `MANAGE_THREADS` alone shows it, and no other right does.
    ok(&mut port, rights(2, &[(&cara, 1)], &[(ANN, 1)], json!([])));
    ok(&mut port, forum_thread("cara", &id));
    assert_eq!(listed(&mut port, "cara"), [id.as_str()]);
    ok(&mut port, change("cara", &id, ANN, true));
    ok(&mut port, rights(3, &[], &[(ANN, 1)], json!([])));
    shut_out(&mut port, "cara", &id);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_invite_meets_a_departure_or_a_lost_right() {
    let fixture = Fixture::create();
    let mut left = setup(&fixture);
    let id = open(&mut left, "ann");
    let mut right = Port::start(&fixture);
    for (member, seed) in [(OWNER, "owner-2"), (BOB, "bob-1")] {
        ok(&mut right, proof(member, seed, None));
    }
    let admin = server_admin(&fixture);
    let is_in =
        |port: &mut Port, member: &str| inside(port, "owner-2", &id).contains(&member.to_owned());
    let ban = json!({"op":"ban","session":hash("owner-2"),"target":BOB,"request_id":"ban"});
    let unban = json!({"op":"unban","session":hash("owner-2"),"target":BOB,"request_id":"unban"});
    let mut generation = 1;
    for (step, first) in [true, false, true, false, true, false]
        .into_iter()
        .enumerate()
    {
        let session = format!("bob-{generation}");
        let goes = match step / 2 {
            0 => kick("owner-2", BOB, generation, &format!("kick-{step}")),
            1 => json!({"op":"leave","session":hash(&session)}),
            _ if first => ban.clone(),
            _ => {
                let mut again = ban.clone();
                again["request_id"] = json!("ban-again");
                again
            }
        };
        let invite = change_at("ann", &id, (BOB, generation), true);
        let (written, late, met) = if first {
            while_committing(&admin, (&mut left, invite), (&mut right, goes))
        } else {
            while_committing(&admin, (&mut right, goes), (&mut left, invite))
        };
        assert!(met && written["ok"] == true, "{step} {written} {late}");
        if first {
            assert_eq!(late["ok"], true, "{step} {late}");
        } else {
            assert_eq!(late["error"], "not_found", "{step} {late}");
        }
        assert!(!is_in(&mut right, BOB), "{step}");
        // Coming back gives nothing back.
        if step == 4 {
            ok(&mut right, unban.clone());
        } else if step == 5 {
            break;
        }
        generation += 2;
        let session = format!("bob-{generation}");
        ok(&mut right, proof(BOB, &session, Some(generation - 1)));
        shut_out(&mut right, &session, &id);
    }

    // The inviter is removed while they invite.
    let cara = person('d');
    let current = right.send(json!({"op":"roles","session":hash("owner-2")}));
    let current = current["revision"].as_i64().unwrap();
    let mut request = rights(current, &[], &[(ANN, 1)], json!([]));
    request["session"] = json!(hash("owner-2"));
    ok(&mut right, request);
    let out = change("owner-2", &id, ANN, false);
    let invite = change("ann", &id, &cara, true);
    let (written, late, met) = while_committing(&admin, (&mut right, out), (&mut left, invite));
    assert!(met && written["ok"] == true, "{written} {late}");
    assert_eq!(late["error"], "not_found");
    assert!(!is_in(&mut right, &cara));
    ok(&mut right, change("owner-2", &id, ANN, true));

    // The inviter loses the right, or the guest the channel, at that moment.
    let blocked = json!([{"type":"member","id":cara,"generation":1,"allow":"0",
        "deny":VIEW.to_string()}]);
    let mute = json!([{"type":"member","id":ANN,"generation":1,"allow":"0",
        "deny":REPLY.to_string()}]);
    for (revision, rules, expected) in [(0, blocked, "not_found"), (1, mute, "denied")] {
        let current = right.send(json!({"op":"roles","session":hash("owner-2")}));
        let current = current["revision"].as_i64().unwrap();
        // Both have every right until then.
        let mut request = rights(current, &[], &[(ANN, 1)], json!([]));
        request["session"] = json!(hash("owner-2"));
        ok(&mut right, request);
        let mut request = rights(current + 1, &[], &[(ANN, 1)], rules);
        request["session"] = json!(hash("owner-2"));
        let invite = change("ann", &id, &cara, true);
        let (written, late, met) =
            while_committing(&admin, (&mut right, request), (&mut left, invite));
        assert!(met && written["ok"] == true, "{revision} {written} {late}");
        assert_eq!(late["error"], expected, "{revision} {late}");
        assert!(!is_in(&mut right, &cara));
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_new_membership_and_a_hidden_channel_end_access() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let id = open(&mut port, "ann");
    ok(&mut port, change("ann", &id, BOB, true));
    // Without the channel there is no thread, and with it there is again.
    let hidden = json!([{"type":"member","id":BOB,"generation":1,"allow":"0",
        "deny":VIEW.to_string()}]);
    ok(&mut port, rights(2, &[], &[(ANN, 1)], hidden));
    port.reject(forum_thread("bob", &id), "not_found");
    assert_eq!(
        port.send(forum_list_visibility(
            "bob", "general", "private", None, None, None, None
        )),
        port.send(forum_list("bob", "missing"))
    );
    port.reject(members("bob", &id), "not_found");
    ok(&mut port, rights(3, &[], &[(ANN, 1)], json!([])));
    ok(&mut port, forum_thread("bob", &id));

    // Their rows are still there for a while, and count for nothing.
    for (member, seed) in [(ANN, "ann"), (BOB, "bob")] {
        ok(&mut port, json!({"op":"leave","session":hash(seed)}));
        let again = format!("{seed}-again");
        ok(&mut port, proof(member, &again, Some(2)));
        shut_out(&mut port, &again, &id);
    }
    assert_eq!(inside(&mut port, "owner", &id), [""; 0]);
    // The old row does not stand in the way of a new invitation.
    port.reject(change("owner", &id, BOB, true), "conflict");
    ok(&mut port, change_at("owner", &id, (BOB, 3), true));
    ok(&mut port, forum_thread("bob-again", &id));
    assert_eq!(inside(&mut port, "owner", &id), [BOB]);
    let report = String::from_utf8(verified(&fixture).stdout).unwrap();
    assert!(
        report.contains("which the worker removes in parts"),
        "{report}"
    );
    ok(&mut port, change_at("owner", &id, (ANN, 3), true));

    // One worker's answer holds for another one, and after a restart.
    drop(port);
    let mut port = Port::start(&fixture);
    ok(&mut port, proof(BOB, "bob-3", None));
    ok(&mut port, proof(&person('d'), "cara-3", None));
    ok(&mut port, forum_thread("bob-3", &id));
    shut_out(&mut port, "cara-3", &id);

    // The worker from before this change, if there is one here.
    if let Some(binary) = std::env::var_os("INTERCORD_TEST_PUBLIC_THREADS_WORKER") {
        let mut cmd = Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        for (member, seed) in [(BOB, "bob-old"), (&person('d'), "cara-old")] {
            ok(&mut old, proof(member, seed, None));
            old.reject(forum_thread(seed, &id), "unavailable");
            old.reject(forum_thread_page(seed, &id, None), "unavailable");
            old.reject(forum_reply(seed, &id, &test_nonce(), "Text"), "unavailable");
            let list = ok(&mut old, forum_list(seed, "general"));
            assert_eq!(thread_ids(&list), [""; 0]);
            let list = forum_list_visibility(seed, "general", "private", None, None, None, None);
            old.reject(list, "invalid");
        }
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn rows_of_a_departed_member_are_removed_in_parts() {
    let fixture = Fixture::create();
    fixture.skip_final_check("the many threads are not stored");
    let mut port = setup(&fixture);
    let id = open(&mut port, "ann");
    ok(&mut port, change("ann", &id, BOB, true));
    let db = fixture.database();
    let rows = db.collection::<Document>("thread_members");
    let row = rows.find_one(doc! {"_id.member":BOB}).run().checked();
    let row = row.unwrap();
    let many = (1..=2_500).map(|n| {
        let mut row = row.clone();
        let key = row.get_document_mut("_id").unwrap();
        key.insert("thread", format!("thread-{n}"));
        row
    });
    rows.insert_many(many).run().checked();
    let left = |generation: i64| {
        let of = doc! {"_id.member":BOB, "generation":generation};
        rows.count_documents(of).run().checked()
    };
    let wait = |generation: i64, until: u64, seconds: u64| {
        let end = Instant::now() + Duration::from_secs(seconds);
        while left(generation) > until && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(50));
        }
        left(generation)
    };
    let refuse = |mode: mongodb::bson::Bson| {
        let what = doc! {"failCommands":["delete"], "namespace":"intercord.thread_members",
        "errorCode":8000};
        fixture.fail_commands(mode, what);
    };
    // The departure does not need them gone.
    refuse("alwaysOn".into());
    ok(&mut port, kick("owner", BOB, 1, "kick"));
    assert_eq!(left(1), 2_501);
    ok(&mut port, proof(BOB, "bob-3", Some(2)));
    shut_out(&mut port, "bob-3", &id);
    assert_eq!(listed(&mut port, "bob-3"), [""; 0]);
    assert_eq!(inside(&mut port, "ann", &id), [ANN]);
    ok(&mut port, change_at("ann", &id, (BOB, 3), true));
    ok(&mut port, forum_thread("bob-3", &id));
    drop(port);

    // A worker that starts removes them. One part goes, then it is interrupted
    // and goes on in the next round. What came since stays.
    refuse(doc! {"skip":1}.into());
    let mut port = Port::start(&fixture);
    assert_eq!(wait(1, 1_500, 20), 1_500);
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(left(1), 1_500);
    refuse("off".into());
    assert_eq!(wait(1, 0, 90), 0);
    assert_eq!(left(3), 1);
    ok(&mut port, proof(BOB, "bob-4", None));
    ok(&mut port, forum_thread("bob-4", &id));

    // Without a restart too.
    ok(&mut port, json!({"op":"leave","session":hash("bob-4")}));
    assert_eq!(wait(3, 0, 90), 0);
    ok(&mut port, proof(ANN, "ann-4", None));
    assert_eq!(inside(&mut port, "ann-4", &id), [ANN]);
}

/// The rows of somebody whose own row is damaged stay, and only those.
#[test]
#[ignore = "requires pinned MongoDB"]
fn a_damaged_member_does_not_keep_the_rows_of_others() {
    let fixture = Fixture::create();
    fixture.skip_final_check("a damaged row");
    let mut port = setup(&fixture);
    let id = open(&mut port, "ann");
    let cara = person('d');
    for member in [BOB, cara.as_str()] {
        ok(&mut port, change("ann", &id, member, true));
        ok(&mut port, kick("owner", member, 1, &test_nonce()));
    }
    drop(port);
    let db = fixture.database();
    // Bob comes before Cara.
    let damage = doc! {"$set":{"generation":"2"}};
    let members = db.collection::<Document>("members");
    let bob = members.update_one(doc! {"_id.member":BOB}, damage);
    assert_eq!(bob.run().checked().modified_count, 1);

    let _port = Port::start(&fixture);
    let rows = db.collection::<Document>("thread_members");
    let left = |member: &str| {
        let of = doc! {"_id.member":member};
        rows.count_documents(of).run().checked()
    };
    let end = Instant::now() + Duration::from_secs(20);
    while left(&cara) > 0 && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!((left(&cara), left(BOB)), (0, 1));
}

/// Between a departure and the end of the removal, a backup holds the rows too.
#[test]
#[ignore = "requires pinned MongoDB"]
fn rows_of_an_earlier_membership_give_nothing_after_a_restore() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let id = open(&mut port, "ann");
    ok(&mut port, change("ann", &id, BOB, true));
    ok(&mut port, kick("owner", BOB, 1, "kick"));
    ok(&mut port, proof(BOB, "bob-3", Some(2)));
    let note = "members of an earlier membership, which the worker removes in parts: 1";
    let output = verified(&fixture);
    let said = String::from_utf8(output.stdout).unwrap();
    assert!(output.status.success() && said.contains(note), "{said}");
    let target = super::backup::target(&fixture);
    let (backup, manifest) = super::backup::saved(&fixture, &target);
    assert_eq!(manifest["sound"], true);

    let place = Fixture::empty(&[]);
    let restored = super::restore::restore(&place, &backup).output().unwrap();
    let said = super::backup::said(&restored);
    assert!(restored.status.success(), "{said}");
    let db = place.database();
    let rows = db.collection::<Document>("thread_members");
    assert_eq!(rows.count_documents(doc! {}).run().checked(), 2);
    let mut port = Port::start(&place);
    for (member, seed) in [(BOB, "bob-new"), (ANN, "ann-new")] {
        ok(&mut port, proof(member, seed, None));
    }
    shut_out(&mut port, "bob-new", &id);
    assert_eq!(inside(&mut port, "ann-new", &id), [ANN]);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_mention_invites_as_in_discord() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let [cara, dora] = [person('d'), person('e')];
    ok(&mut port, proof(&dora, "dora", Some(0)));
    let hidden = json!([{"type":"member","id":dora,"generation":1,"allow":"0",
        "deny":VIEW.to_string()}]);
    ok(
        &mut port,
        rights(2, &[(&cara, 1), (&dora, 1)], &[(ANN, 1)], hidden.clone()),
    );
    // The first message invites, but nobody who cannot read the channel, and a
    // name in code is no mention.
    let text = format!("{} {} `{}`", user(BOB), user(&dora), user(&cara));
    let post = private("ann", &text);
    let first = ok(&mut port, post.clone());
    let id = first["thread"]["id"].as_str().unwrap().to_owned();
    assert_eq!(inside(&mut port, "ann", &id), [ANN, BOB]);
    ok(&mut port, forum_thread("bob", &id));
    // A retry of the same message does not invite again.
    ok(&mut port, change("ann", &id, BOB, false));
    assert_eq!(ok(&mut port, post)["replay"], true);
    shut_out(&mut port, "bob", &id);

    // So does a reply. Roles and everyone need the right to mention them.
    let role = format!("<@&{}>", role_id(&mut port, "mod"));
    let answer = |seed: &str, text: &str| forum_reply(seed, &id, &test_nonce(), text);
    ok(&mut port, answer("ann", &user(BOB)));
    ok(&mut port, answer("bob", &format!("{role} @everyone")));
    assert_eq!(inside(&mut port, "ann", &id), [ANN, BOB]);
    let mut all = rights(3, &[(&cara, 1), (&dora, 1)], &[(ANN, 1)], hidden);
    all["roles"][0]["permissions"] = json!((EVERYONE | MENTION).to_string());
    ok(&mut port, all);
    ok(&mut port, answer("bob", "@everyone"));
    assert_eq!(inside(&mut port, "ann", &id), [ANN, BOB]);
    ok(&mut port, answer("bob", &role));
    assert_eq!(inside(&mut port, "ann", &id), [ANN, BOB, cara.as_str()]);

    // Whoever may not invite does not do it with a mention either.
    ok(&mut port, change("ann", &id, &cara, false));
    ok(&mut port, invitable("owner", &id, false));
    ok(&mut port, answer("bob", &user(&cara)));
    assert_eq!(inside(&mut port, "ann", &id), [ANN, BOB]);
    ok(&mut port, answer("ann", &user(&cara)));
    assert_eq!(inside(&mut port, "ann", &id), [ANN, BOB, cara.as_str()]);
    // A mention in a public thread or a channel adds nobody anywhere.
    let public = super::text_threads::start("ann", "general", &test_nonce(), None);
    let public = ok(&mut port, public)["thread"]["id"].clone();
    let text = user(BOB);
    let in_public = forum_reply("ann", public.as_str().unwrap(), &test_nonce(), &text);
    ok(&mut port, in_public);
    assert_counts(&fixture.database(), &[("thread_members", 3)]);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_private_thread_has_room_for_100() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let id = open(&mut port, "ann");
    let guest = |n: usize| format!("m_{n:043}");
    let mut names = Vec::new();
    for n in 0..100 {
        ok(&mut port, proof(&guest(n), &format!("guest-{n}"), Some(0)));
        names.push(guest(n));
    }
    // The owner has no limit on such changes, and Ann has the usual one.
    for name in &names[..98] {
        ok(&mut port, change("owner", &id, name, true));
    }
    let mut roles = rights(2, &[], &[(ANN, 1)], json!([]));
    roles["roles"][0]["permissions"] = json!((EVERYONE | MENTION).to_string());
    let extra = [BOB, names[98].as_str()]
        .map(|member| json!({"member":member,"generation":1,"roleIds":["mod"]}));
    let assigned = roles["assignments"].as_array_mut().unwrap();
    assigned.extend(extra);
    assigned.sort_by_key(|entry| entry["member"].to_string());
    ok(&mut port, roles);
    // Two do not fit any more, so the role adds nobody. One does.
    let role = format!("<@&{}>", role_id(&mut port, "mod"));
    let answer = |text: &str| forum_reply("ann", &id, &test_nonce(), text);
    ok(&mut port, answer(&role));
    assert_eq!(inside(&mut port, "ann", &id).len(), 99);
    ok(&mut port, change("owner", &id, &names[98], true));
    port.reject(change("owner", &id, &names[99], true), "too_many");
    let db = fixture.database();
    let rows = db.collection::<Document>("thread_members");
    let report = || {
        let output = verified(&fixture);
        (
            output.status.success(),
            String::from_utf8(output.stdout).unwrap(),
        )
    };
    let mut extra = rows.find_one(doc! {}).run().checked().unwrap();
    let key = extra.get_document_mut("_id").unwrap();
    key.insert("member", &names[99]);
    rows.insert_one(&extra).run().checked();
    let (sound, said) = report();
    assert!(
        !sound && said.contains("threads with more than 100 members"),
        "{said}"
    );
    rows.delete_one(doc! {"_id":extra.get("_id")})
        .run()
        .checked();
    ok(&mut port, answer(&user(&names[99])));
    assert_eq!(inside(&mut port, "ann", &id).len(), 100);
    ok(&mut port, change("ann", &id, &names[0], false));
    ok(&mut port, change("ann", &id, &names[99], true));

    for name in &names[1..9] {
        ok(&mut port, change("ann", &id, name, false));
    }
    port.limited(change("ann", &id, &names[9], false));

    // Without its index, and with it again after the upgrade.
    rows.drop_indexes().run().checked();
    assert_eq!(inside(&mut port, "ann", &id).len(), 92);
    db.collection::<Document>("upgrades")
        .delete_one(doc! {"_id.upgrade":"thread-members"})
        .run()
        .checked();
    super::upgrade::upgrade(&fixture);
    assert_eq!(rows.list_indexes().run().checked().count(), 2);

    // Each kind of damage has a name.
    let audit = db.collection::<Document>("audit");
    let ann = doc! {"_id.member":ANN};
    let one = rows.find_one(ann.clone()).run().checked().unwrap();
    let missing = "thread_members: members who are missing";
    let differs = "thread_members: members who differ from the audit history";
    rows.delete_one(ann.clone()).run().checked();
    let (sound, said) = report();
    assert!(!sound && said.contains(missing), "{said}");
    let damage: [(&str, mongodb::bson::Bson, &str); 8] = [
        (
            "_id.thread",
            "thread-1".into(),
            "a private thread that is missing",
        ),
        (
            "_id.channel",
            "news".into(),
            "a private thread that is missing",
        ),
        ("_id.member", person('z').into(), differs),
        ("_id.member", BOB.into(), differs),
        ("by", BOB.into(), differs),
        ("by", "nobody".into(), "rows that the worker cannot read"),
        ("generation", 9_i64.into(), differs),
        ("addedAt", DateTime::from_millis(1).into(), differs),
    ];
    for (field, value, problem) in damage {
        let mut bad = one.clone();
        match field.strip_prefix("_id.") {
            Some(part) => bad.get_document_mut("_id").unwrap().insert(part, value),
            None => bad.insert(field, value),
        };
        rows.insert_one(&bad).run().checked();
        let (sound, said) = report();
        assert!(!sound && said.contains(problem), "{field} {said}");
        rows.delete_one(doc! {"_id":bad.get("_id")}).run().checked();
    }
    rows.insert_one(&one).run().checked();
    for (action, problem) in [
        (
            "started",
            "audit: private threads whose author never came in",
        ),
        ("added", differs),
        // The last word on somebody who is out is gone.
        ("removed", missing),
    ] {
        let lost = doc! {"event":"thread_member_changed","action":action};
        let newest = audit.find_one_and_delete(lost).sort(doc! {"order":-1});
        let lost = newest.run().checked().unwrap();
        let (sound, said) = report();
        assert!(!sound && said.contains(problem), "{action} {said}");
        audit.insert_one(lost).run().checked();
    }
    assert!(report().0);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn private_threads_have_limits_and_pages_of_their_own() {
    let fixture = Fixture::create();
    fixture.skip_final_check("synthetic open threads have no receipts");
    let mut port = setup(&fixture);
    let id = open(&mut port, "ann");
    let update = |thread: &str, archived| {
        forum_update("ann", thread, &test_nonce(), None, None, Some(archived))
    };
    ok(&mut port, update(&id, true));
    let db = fixture.database();
    let threads = db.collection::<Document>("forum_threads");
    let sample = threads.find_one(doc! {}).run().checked().unwrap();
    // The other private threads of the channel, of somebody else and of Ann.
    let copies = |author: &str, numbers: std::ops::Range<i64>| {
        threads
            .insert_many(numbers.map(|n| {
                let mut row = sample.clone();
                row.extend(doc! {"archived":false, "author":author});
                let key = row.get_document_mut("_id").unwrap();
                key.insert("thread", format!("thread-{n}"));
                row
            }))
            .run()
            .checked();
    };
    copies(&person('z'), 1..1101);
    copies(ANN, 2000..2099);
    // Bob is at the limit, which is only about the threads that Bob starts.
    copies(BOB, 3000..3100);
    let rows = db.collection::<Document>("thread_members");
    let row = rows.find_one(doc! {}).run().checked().unwrap();
    let enter = |member: &str, numbers: Vec<i64>| {
        rows.insert_many(numbers.into_iter().map(|n| {
            let mut row = row.clone();
            let key = row.get_document_mut("_id").unwrap();
            key.extend(doc! {"member":member, "thread":format!("thread-{n}")});
            row
        }))
        .run()
        .checked();
    };
    enter(ANN, (2000..2099).collect());
    enter(BOB, (3000..3100).collect());
    // Nobody else notices them: a public thread has room, and Bob's first page
    // reads only the threads that he is in.
    let public = super::text_threads::start("bob", "general", &test_nonce(), None);
    ok(&mut port, public);
    ok(&mut port, change("ann", &id, BOB, true));
    let mut archive = forum_list_archived("bob", "general", true, None, None);
    archive["visibility"] = json!("private");
    let reads = fixture.profiled_reads("forum_threads", || {
        assert_eq!(thread_ids(&port.send(archive.clone())), [id.as_str()]);
    });
    for read in reads {
        let examined = read.get("docsExamined").unwrap();
        let examined = examined.as_i64().or(examined.as_i32().map(i64::from));
        assert!(examined.unwrap() <= 2, "{read}");
    }
    // Ann has room for one more.
    let last = open(&mut port, "ann");
    port.reject(private("ann", "Text"), "too_many");
    port.reject(update(&id, false), "too_many");
    ok(&mut port, forum_reply("bob", &id, &test_nonce(), "Reopens"));
    let made_up = doc! {"_id.member":BOB, "_id.thread":{"$regex":"^thread-3[0-9]{3}$"}};
    assert_eq!(rows.delete_many(made_up).run().checked().deleted_count, 100);
    ok(&mut port, update(&last, true));
    ok(&mut port, update(&id, true));

    // Two pages, with a cursor that opens nothing for anybody else.
    ok(&mut port, forum_reply("bob", &id, &test_nonce(), "Again"));
    let second = open(&mut port, "owner");
    ok(&mut port, change("owner", &second, BOB, true));
    let list = |seed: &str, cursor: Option<&str>| {
        forum_list_visibility(seed, "general", "private", None, None, Some(1), cursor)
    };
    let first = ok(&mut port, list("bob", None));
    assert_eq!(thread_ids(&first), [second.as_str()]);
    let cursor = first["nextCursor"].as_str().unwrap();
    let next = ok(&mut port, list("bob", Some(cursor)));
    assert_eq!(thread_ids(&next), [id.as_str()]);
    assert_eq!(next["nextCursor"], Value::Null);
    let other = ok(&mut port, list("cara", Some(cursor)));
    assert_eq!(other, port.send(list("cara", None)));
    assert_eq!(thread_ids(&other), [""; 0]);

    // More than a thousand memberships between the two. Neither gets lost, and
    // the order is right across them. Those threads are not stored.
    let number = |id: &str| id.strip_prefix("thread-").unwrap().parse::<i64>().unwrap();
    let from = number(&id) + 1;
    assert!(from + 1100 < number(&second));
    enter(BOB, (from..from + 1100).collect());
    assert_eq!(listed(&mut port, "bob"), [&second, &id].map(String::as_str));
    let first = ok(&mut port, list("bob", None));
    let next = ok(&mut port, list("bob", first["nextCursor"].as_str()));
    assert_eq!(thread_ids(&next), [id.as_str()]);

    // An author has places for the threads that they are in.
    let update = forum_update("owner", &id, &test_nonce(), None, None, Some(true));
    ok(&mut port, update);
    let newest = open(&mut port, "ann");
    port.reject(private("ann", "Text"), "too_many");
    ok(&mut port, leave("ann", &newest));
    open(&mut port, "ann");
    port.reject(private("ann", "Text"), "too_many");
    ok(&mut port, json!({"op":"leave","session":hash("ann")}));
    ok(&mut port, proof(ANN, "ann-3", Some(2)));
    let current = port.send(json!({"op":"roles","session":hash("owner")}));
    let current = current["revision"].as_i64().unwrap();
    ok(&mut port, rights(current, &[], &[(ANN, 3)], json!([])));
    open(&mut port, "ann-3");
}

/// What a request with this ID did first is its answer from then on.
#[test]
#[ignore = "requires pinned MongoDB"]
fn a_late_repeat_changes_nothing() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let made = private("ann", "Secret starter");
    let id = ok(&mut port, made.clone())["thread"]["id"].clone();
    let id = id.as_str().unwrap();
    let mut other = made;
    other["invitable"] = json!(false);
    port.reject(other, "conflict");
    let mut closed = invitable("owner", id, false);
    ok(&mut port, closed.clone());
    assert_eq!(ok(&mut port, closed.clone())["replay"], true);
    closed["invitable"] = json!(true);
    port.reject(closed, "conflict");

    let add = change("ann", id, BOB, true);
    let again = change("ann", id, BOB, true);
    assert_eq!(ok(&mut port, add.clone())["changed"], true);
    assert_eq!(ok(&mut port, again.clone())["changed"], false);
    // Everybody may take themselves out, also with this command.
    ok(&mut port, change("bob", id, BOB, false));
    assert_eq!(ok(&mut port, add.clone())["changed"], true);
    assert_eq!(ok(&mut port, again)["changed"], false);
    shut_out(&mut port, "bob", id);
    let mut other = add;
    other["present"] = json!(false);
    port.reject(other, "conflict");

    ok(&mut port, change("ann", id, BOB, true));
    let go = leave("bob", id);
    ok(&mut port, go.clone());
    port.reject(go.clone(), "not_found");
    ok(&mut port, change("ann", id, BOB, true));
    assert_eq!(ok(&mut port, go)["changed"], true);
    ok(&mut port, forum_thread("bob", id));

    // Each change has one row that says who, whom and how.
    let audit = fixture.database().collection::<Document>("audit");
    let rows = audit
        .find(doc! {"event":"thread_member_changed","order":{"$exists":true}})
        .sort(doc! {"order":1})
        .run()
        .checked();
    let rows: Vec<_> = rows
        .map(|row| {
            let row = row.checked();
            assert_eq!(row.get_str("thread"), Ok(id));
            let text = |field: &str| row.get_str(field).unwrap().to_owned();
            [text("action"), text("actor"), text("member")]
        })
        .collect();
    let expected = [
        ["started", ANN, ANN],
        ["added", ANN, BOB],
        ["removed", BOB, BOB],
        ["added", ANN, BOB],
        ["left", BOB, BOB],
        ["added", ANN, BOB],
    ];
    assert_eq!(rows, expected);
}

/// All pages of the audit log, one entry at a time, with every answer.
fn log(port: &mut Port, seed: &str, field: Option<(&str, Value)>) -> Vec<Value> {
    let mut request = json!({"op":"audit_log","session":hash(seed),"limit":1});
    if let Some((field, value)) = field {
        request[field] = value;
    }
    let mut pages = Vec::new();
    loop {
        let page = ok(port, request.clone());
        let next = page["next"].clone();
        pages.push(page);
        if next.is_null() {
            return pages;
        }
        request["before"] = next;
    }
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn what_moderators_do_is_logged_for_those_who_see_the_thread() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    let [cara, dora] = [person('d'), person('e')];
    ok(&mut port, proof(&dora, "dora", Some(0)));
    let grant = |revision: i64, mods: &[(&str, i64)], rules: Value| {
        let mut request = rights(revision, mods, &[(ANN, 1)], rules);
        request["roles"][0]["permissions"] = json!((EVERYONE | AUDIT).to_string());
        request
    };
    ok(&mut port, grant(2, &[(&cara, 1)], json!([])));
    let id = open(&mut port, "ann");
    let public = super::text_threads::start("ann", "general", &test_nonce(), None);
    let public = ok(&mut port, public)["thread"]["id"].clone();
    let public = public.as_str().unwrap();
    let close =
        |thread: &str, value| forum_update("cara", thread, &test_nonce(), None, None, Some(value));
    let pages = |port: &mut Port, seed: &str| {
        [
            log(port, seed, None),
            log(port, seed, Some(("action", json!(111)))),
            log(port, seed, Some(("actor", json!(cara)))),
        ]
    };
    // An entry that everybody sees, before and after those that not all do.
    ok(&mut port, close(public, true));
    ok(&mut port, change("ann", &id, BOB, true));
    ok(&mut port, change("ann", &id, BOB, false));
    let mention = format!("Hello {}", user(BOB));
    ok(&mut port, forum_reply("ann", &id, &test_nonce(), &mention));
    let archive = |value| forum_update("ann", &id, &test_nonce(), None, None, Some(value));
    ok(&mut port, archive(true));
    ok(&mut port, archive(false));
    let before = pages(&mut port, "dora");
    assert_eq!(pages(&mut port, "bob"), before, "the author's own changes");
    ok(&mut port, change("cara", &id, &cara, true));
    ok(&mut port, change("cara", &id, &cara, true));
    ok(&mut port, change("cara", &id, BOB, false));
    let mention = format!("Back to {}", user(BOB));
    ok(&mut port, forum_reply("cara", &id, &test_nonce(), &mention));
    ok(&mut port, invitable("cara", &id, false));
    ok(&mut port, close(&id, true));
    let lock = forum_update("cara", &id, &test_nonce(), None, Some(true), None);
    ok(&mut port, lock);
    assert_eq!(pages(&mut port, "dora"), before);
    ok(&mut port, close(public, false));

    // Dora sees one more, and the page before it ends as it did.
    let outside = pages(&mut port, "dora");
    for (now, then) in outside.iter().zip(&before) {
        assert_eq!(now.len(), then.len() + 1);
        assert_eq!(now[1..], then[..]);
    }
    let said = |pages: &[Value]| -> Vec<Value> {
        let entries = pages
            .iter()
            .flat_map(|page| page["entries"].as_array().unwrap());
        entries
            .map(|entry| json!([entry["target"], entry["changes"]]))
            .collect()
    };
    let expected = [
        json!([public, [{"key":"archived","old":true,"new":false}]]),
        json!([id, [{"key":"locked","old":false,"new":true}]]),
        json!([id, [{"key":"archived","old":false,"new":true}]]),
        json!([id, [{"key":"invitable","old":true,"new":false}]]),
        json!([id, [{"key":"member","new":BOB}]]),
        json!([id, [{"key":"member","old":BOB}]]),
        json!([id, [{"key":"member","new":cara}]]),
        json!([public, [{"key":"archived","old":false,"new":true}]]),
    ];
    // Its members and every moderator see all of them, in order.
    for seed in ["ann", "bob", "cara", "owner"] {
        let [all, threads, by_cara] = pages(&mut port, seed);
        assert_eq!(said(&all)[..8], expected, "{seed}");
        assert_eq!(said(&threads), expected, "{seed}");
        assert_eq!(said(&by_cara), expected, "{seed}");
    }

    // Whoever loses the thread or its channel loses its entries.
    ok(&mut port, leave("bob", &id));
    assert_eq!(pages(&mut port, "bob"), outside);
    let hidden = json!([{"type":"member","id":ANN,"generation":1,"allow":"0",
        "deny":VIEW.to_string()}]);
    ok(&mut port, grant(3, &[], hidden));
    for seed in ["ann", "dora"] {
        let threads = log(&mut port, seed, Some(("action", json!(111))));
        assert_eq!(threads, outside[1], "{seed}");
    }
    // Cara is in it, and needs no other right to see them.
    let threads = log(&mut port, "cara", Some(("action", json!(111))));
    assert_eq!(said(&threads), expected);
    ok(&mut port, leave("cara", &id));
    let threads = log(&mut port, "cara", Some(("action", json!(111))));
    assert_eq!(threads, outside[1]);

    // A worker from before this change does not know of them at all.
    if let Some(binary) = std::env::var_os("INTERCORD_TEST_PUBLIC_THREADS_WORKER") {
        let mut cmd = Command::new(binary);
        fixture.configure(&mut cmd);
        let mut old = Port::spawn(cmd);
        ok(&mut old, proof(OWNER, "owner-old", None));
        let threads = log(&mut old, "owner-old", Some(("action", json!(111))));
        assert_eq!(threads, outside[1]);
    }
}

/// The numbers and times of the log are those of Discord's IDs.
fn dated(row: &Document, millis: i64) -> Document {
    let mut row = row.clone();
    let key = row.get_document_mut("_id").unwrap();
    key.insert("entry", (millis - 1_420_070_400_000) << 22);
    row.insert("createdAt", DateTime::from_millis(millis));
    row
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn the_log_of_private_threads_has_whole_pages_and_an_end() {
    let fixture = Fixture::create();
    let mut port = setup(&fixture);
    // Everybody reads the log. Bob is in one of two threads in one channel.
    let mut request = rights(2, &[], &[(ANN, 1)], json!([]));
    request["roles"][0]["permissions"] = json!((EVERYONE | AUDIT).to_string());
    ok(&mut port, request);
    let [own, other] = [open(&mut port, "ann"), open(&mut port, "ann")];
    ok(&mut port, change("ann", &own, BOB, true));
    let threads = Some(("action", json!(111)));
    let empty = log(&mut port, "bob", threads.clone());
    let lock =
        |thread: &str, value| forum_update("owner", thread, &test_nonce(), None, Some(value), None);
    for value in [true, false, true] {
        ok(&mut port, lock(&other, value));
    }
    assert_eq!(log(&mut port, "bob", threads.clone()), empty);
    let entries = |pages: &[Value]| -> Vec<Value> {
        let entries = pages.iter();
        let entries = entries.flat_map(|page| page["entries"].as_array().unwrap());
        entries.map(|entry| entry["target"].clone()).collect()
    };
    // Every page is whole, also if only such entries are left.
    for value in [true, false, true] {
        ok(&mut port, lock(&own, value));
    }
    let found = log(&mut port, "bob", threads.clone());
    assert_eq!(entries(&found), [own.as_str(); 3]);
    assert_eq!(entries(&log(&mut port, "owner", threads.clone())).len(), 6);
    let large = json!({"op":"audit_log","session":hash("bob"),"limit":50,"action":111});
    let large = ok(&mut port, large);
    assert_eq!(entries(&[large]), [own.as_str(); 3]);
    let db = fixture.database();
    let public = db.collection::<Document>("audit_log");
    public.delete_many(doc! {}).run().checked();
    assert_eq!(log(&mut port, "bob", None).len(), 3);

    // Newer entries of somebody else do not hide the older ones of one actor.
    let logs = db.collection::<Document>("private_audit_log");
    let newest = logs.find_one(doc! {}).sort(doc! {"_id":-1}).run().checked();
    let newest = newest.unwrap();
    let now = newest.get_datetime("createdAt").unwrap().timestamp_millis();
    logs.insert_many((1..=5).map(|n| {
        let mut row = dated(&newest, now + n);
        row.insert("actor", person('d'));
        row
    }))
    .run()
    .checked();
    let by_owner = log(&mut port, "bob", Some(("actor", json!(OWNER))));
    let of_thread = entries(&by_owner);
    let of_thread = of_thread.iter().filter(|target| **target == own.as_str());
    assert_eq!(of_thread.count(), 3);

    // Each entry must name a thread.
    let mut bad = dated(&newest, now + 6);
    bad.insert("target", "general");
    logs.insert_one(&bad).run().checked();
    let output = verified(&fixture);
    let said = String::from_utf8(output.stdout).unwrap();
    let problem = "private_audit_log: rows that the worker cannot read: 1";
    assert!(!output.status.success() && said.contains(problem), "{said}");

    // After 45 days nobody sees them, and any other entry removes some.
    logs.delete_many(doc! {}).run().checked();
    let day = 24 * 60 * 60 * 1_000;
    let old = (0..25).map(|n| dated(&newest, now - 46 * day + n));
    let rows: Vec<_> = old.chain([dated(&newest, now - 44 * day)]).collect();
    logs.insert_many(rows).run().checked();
    for seed in ["owner", "bob"] {
        assert_eq!(
            entries(&log(&mut port, seed, threads.clone())),
            [own.as_str()]
        );
    }
    let public = super::text_threads::start("ann", "general", &test_nonce(), None);
    let public = ok(&mut port, public)["thread"]["id"].clone();
    let public = public.as_str().unwrap();
    for (value, left) in [(true, 6), (false, 1), (true, 1)] {
        let close = forum_update("owner", public, &test_nonce(), None, None, Some(value));
        ok(&mut port, close);
        assert_eq!(logs.count_documents(doc! {}).run().checked(), left);
    }
}
