//! What roles and members may do in single channels, with the real worker.
use super::attachment_permission::{accepted, file_id, post_with, upload_to, ATTACH};
use super::*;
use std::{sync::Barrier, thread, time::Duration};

const VIEW: u64 = 1 << 10;
const SEND: u64 = 1 << 11;
const CONNECT: u64 = 1 << 20;
const MEMBER: u64 = 68_608;
const MANAGE_CHANNELS: u64 = 1 << 4;
const MANAGE_ROLES: u64 = 1 << 28;
const MANAGER: u64 = MEMBER | MANAGE_CHANNELS | MANAGE_ROLES;
const NONE: (u64, u64) = (0, 0);

fn member(name: &str) -> String {
    format!("m_{name:_<43}")
}

fn role(id: &str) -> (&str, &str) {
    ("role", id)
}

type Edit<'a> = ((&'a str, &'a str), (u64, u64), (u64, u64));

fn edit(seed: &str, channel: &str, edits: &[Edit]) -> Value {
    let bits =
        |(allow, deny): (u64, u64)| json!({"allow":allow.to_string(),"deny":deny.to_string()});
    let changes: Vec<_> = edits
        .iter()
        .map(
            |((kind, id), from, to)| json!({"type":kind,"id":id,"from":bits(*from),"to":bits(*to)}),
        )
        .collect();
    json!({"op":"update_channel_permissions","session":hash(seed),"channel":channel,
        "changes":changes,"request_id":test_nonce()})
}

fn rule((kind, id): (&str, &str), (allow, deny): (u64, u64)) -> Value {
    json!({"type":kind,"id":id,"allow":allow.to_string(),"deny":deny.to_string()})
}

fn sync(seed: &str, channel: &str, from: &[Value]) -> Value {
    json!({"op":"sync_channel_permissions","session":hash(seed),"channel":channel,"from":from,
        "request_id":test_nonce()})
}

fn read(seed: &str, channel: &str) -> Value {
    json!({"op":"channel_permissions","session":hash(seed),"channel":channel})
}

fn rules(port: &mut Port, seed: &str, channel: &str) -> (bool, Value) {
    let reply = port.send(read(seed, channel));
    assert_eq!(reply["ok"], true, "{reply}");
    (reply["synced"] == true, reply["rules"].clone())
}

#[track_caller]
fn done(reply: &Value) {
    let saved = ["ok", "retry", "changed"].map(|field| reply[field].clone());
    assert_eq!(saved, [json!(true), json!(false), json!(true)], "{reply}");
}

fn failed(error: &str) -> Value {
    json!({"ok":false,"error":error})
}

fn sees(port: &mut Port, seed: &str, channel: &str) -> bool {
    let reply = port.send(json!({"op":"directory","session":hash(seed)}));
    let channels = reply["head"]["channels"].as_array().unwrap();
    channels.iter().any(|shown| shown["id"] == channel)
}

fn can(port: &mut Port, seed: &str) -> bool {
    let reply = port.send(json!({"op":"directory","session":hash(seed)}));
    reply["head"]["can"]["managePermissions"] == true
}

fn says(port: &mut Port, seed: &str, channel: &str) -> bool {
    let mut message = post(seed, "hello");
    message["channel"] = json!(channel);
    port.send(message)["ok"] == true
}

fn revision(db: &Database) -> i64 {
    let row = db
        .collection::<Document>("role_config")
        .find_one(doc! {"_id":key()})
        .run()
        .checked()
        .unwrap();
    row.get_i64("revision").unwrap()
}

fn receipts(db: &Database) -> u64 {
    db.collection::<Document>("audit")
        .count_documents(doc! {"event":"channel_changed"})
        .run()
        .checked()
}

/// The save limit counts ten seconds. Later changes in a test are not about it.
fn forget_the_limit(db: &Database) {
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
    top: String,
    help: String,
}

/// Ann owns the community and is on the first worker. Bob is on the second and
/// has the role `lead` with these permissions. `help` is in the category `top`.
fn host(lead: u64) -> Host {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    for (port, name) in [(&mut one, "ann"), (&mut two, "bob")] {
        assert_eq!(
            port.send(proof(&member(name), name, Some(0)))["revision"],
            1
        );
    }
    let mut create = |name: &str, kind: &str, parent: Option<&str>| {
        let reply = one.send(
            json!({"op":"create_channel","session":hash("ann"),"name":name,
            "type":kind,"parent":parent,"request_id":test_nonce()}),
        );
        done(&reply);
        reply["channel"].as_str().unwrap().to_owned()
    };
    let top = create("Top", "category", None);
    let help = create("help", "text", Some(&top));
    let mut host = Host {
        fixture,
        db,
        one,
        two,
        top,
        help,
    };
    host.permit(lead);
    host
}

impl Host {
    /// Replace the roles, and with them every overwrite.
    fn permit(&mut self, lead: u64) {
        let role = |id: &str, position: u8, bits: u64| {
            json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
                "permissions":bits.to_string()})
        };
        let reply = self
            .one
            .send(json!({"op":"replace_roles","session":hash("ann"),
            "revision":revision(&self.db),
            "roles":[role("everyone", 0, MEMBER),role("lead", 1, lead),role("guest", 2, 0)],
            "assignments":[{"member":member("bob"),"generation":1,"roleIds":["lead"]}],
            "channels":[{"id":"general","overwrites":[]}]}));
        assert_eq!(reply["ok"], true, "{reply}");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn permissions_take_effect_at_once_and_survive_a_crash() {
    let Host {
        mut fixture,
        db,
        mut one,
        mut two,
        top,
        help,
    } = host(0);
    let bob = member("bob");
    let everyone = role("everyone");
    assert!(sees(&mut two, "bob", &help));
    // The category hides what is synchronized with it, on the other worker too.
    done(&one.send(edit("ann", &top, &[(everyone, NONE, (0, VIEW))])));
    assert!(!sees(&mut two, "bob", &help));
    assert!(!says(&mut two, "bob", &help));
    let hidden = json!([rule(everyone, (0, VIEW))]);
    assert_eq!(rules(&mut one, "ann", &help), (true, hidden.clone()));

    // One rule for Bob in the channel. The category's rule comes along, and the
    // channel is on its own from now on.
    let person = ("member", bob.as_str());
    done(&one.send(edit("ann", &help, &[(person, NONE, (VIEW, SEND))])));
    let own = [rule(person, (VIEW, SEND)), rule(everyone, (0, VIEW))];
    assert_eq!(rules(&mut one, "ann", &help), (false, json!(own)));
    assert_eq!(rules(&mut one, "ann", &top), (false, hidden.clone()));
    assert!(sees(&mut two, "bob", &help));
    assert!(!says(&mut two, "bob", &help));
    done(&one.send(edit("ann", &help, &[(person, (VIEW, SEND), (VIEW, 0))])));
    assert!(says(&mut two, "bob", &help));

    drop((one, two, db));
    fixture.stop();
    fixture.start();
    let db = fixture.database();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    for (port, name) in [(&mut one, "ann"), (&mut two, "bob")] {
        let again = port.send(proof(&member(name), &format!("{name}-2"), None));
        assert_eq!(again["active"], true);
    }
    let own = [rule(person, (VIEW, 0)), rule(everyone, (0, VIEW))];
    assert_eq!(rules(&mut one, "ann-2", &help), (false, json!(own)));
    assert!(sees(&mut two, "bob-2", &help));

    // Back to the category's rules, but only for who knows what gets lost.
    one.reject(sync("ann-2", &help, &own[..1]), "conflict");
    one.reject(sync("ann-2", &top, &[rule(everyone, (0, VIEW))]), "invalid");
    done(&one.send(sync("ann-2", &help, &own)));
    assert_eq!(rules(&mut one, "ann-2", &help), (true, hidden));
    assert!(!sees(&mut two, "bob-2", &help));
    done(&one.send(edit("ann-2", &top, &[(everyone, (0, VIEW), NONE)])));
    assert_eq!(rules(&mut one, "ann-2", &help), (true, json!([])));
    assert!(sees(&mut two, "bob-2", &help));
    // The two creations and five changes, each once.
    assert_eq!(receipts(&db), 7);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn members_change_only_what_they_may_do_themselves() {
    let mut host = host(MANAGER);
    let everyone = role("everyone");
    let help = host.help.clone();
    let steps = |channel: &str| {
        [
            read("bob", channel),
            edit("bob", channel, &[(everyone, NONE, (0, SEND))]),
            sync("bob", channel, &[]),
        ]
    };
    // Neither right is enough alone, nor every other one together.
    for bits in [
        0,
        MANAGE_CHANNELS,
        MANAGE_ROLES,
        !(MANAGE_CHANNELS | 1 << 3),
        !(MANAGE_ROLES | 1 << 3),
    ] {
        host.permit(bits);
        assert!(!can(&mut host.two, "bob"));
        for request in steps(&help) {
            assert_eq!(host.two.send(request), failed("denied"), "{bits}");
        }
    }

    host.permit(MANAGER);
    let Host {
        db,
        mut one,
        mut two,
        top,
        ..
    } = host;
    assert!(can(&mut two, "bob"));
    let shown = two.send(read("bob", &help));
    assert_eq!(shown["own"], MANAGER.to_string());
    let base = json!([{"id":"everyone","permissions":MEMBER.to_string()},
        {"id":"lead","permissions":MANAGER.to_string()},{"id":"guest","permissions":"0"}]);
    assert_eq!(shown["roles"], base);

    // Bob may not connect, so he can neither allow nor deny it, for anybody.
    let bob = member("bob");
    let at = revision(&db);
    for (target, to) in [
        (role("lead"), (CONNECT, 0)),
        (everyone, (0, CONNECT)),
        (everyone, (SEND | CONNECT, 0)),
        (("member", bob.as_str()), (CONNECT, 0)),
    ] {
        two.reject(edit("bob", &help, &[(target, NONE, to)]), "denied");
    }
    assert_eq!(revision(&db), at);
    // What he has himself is fine, and the owner's rule beside it stays.
    done(&one.send(edit("ann", &help, &[(role("guest"), NONE, (CONNECT, 0))])));
    let both = (CONNECT, SEND);
    done(&two.send(edit("bob", &help, &[(role("guest"), (CONNECT, 0), both)])));
    // Removing the rule or synchronizing would take the other right away.
    two.reject(
        edit("bob", &help, &[(role("guest"), both, (0, SEND))]),
        "denied",
    );
    two.reject(sync("bob", &help, &[rule(role("guest"), both)]), "denied");

    // A right that the channel takes from Bob is no longer his to give.
    done(&one.send(edit("ann", &help, &[(role("lead"), NONE, (0, SEND))])));
    two.reject(
        edit("bob", &help, &[(role("lead"), (0, SEND), NONE)]),
        "denied",
    );

    // A hidden category is still listed for the channel in it that Bob sees. He
    // has no say about it.
    done(&one.send(edit("ann", &top, &[(everyone, NONE, (0, VIEW))])));
    for request in steps(&top) {
        assert_eq!(two.send(request), failed("not_found"));
    }
    // What he cannot see at all does not exist for him.
    done(&one.send(edit("ann", &help, &[(everyone, NONE, (0, VIEW))])));
    for request in steps(&top).into_iter().chain(steps(&help)) {
        assert_eq!(two.send(request), failed("not_found"));
    }

    // What nobody may do, not even the owner. The last three count only for the
    // whole community.
    let guest = role("guest");
    for to in [
        (1 << 3, 0),
        (0, 1 << 3),
        (SEND, SEND),
        (MANAGE_CHANNELS, 0),
        (0, MANAGE_ROLES),
    ] {
        one.reject(edit("ann", "general", &[(guest, NONE, to)]), "invalid");
    }
    let twice = [(guest, NONE, (SEND, 0)), (guest, NONE, (0, SEND))];
    one.reject(edit("ann", "general", &twice), "invalid");
    one.reject(edit("ann", "general", &[]), "invalid");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn two_people_keep_each_others_rules_or_hear_of_them() {
    let Host {
        fixture: _fixture,
        db,
        mut one,
        mut two,
        help,
        ..
    } = host(MANAGER);
    let (everyone, guest) = (role("everyone"), role("guest"));
    let mut together = |first: Value, second: Value| {
        let start = Barrier::new(2);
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
    // Different roles in one channel, at the same time.
    for reply in together(
        edit("ann", &help, &[(everyone, NONE, (0, CONNECT))]),
        edit("bob", &help, &[(guest, NONE, (SEND, 0))]),
    ) {
        done(&reply);
    }
    // The same role: one wins, the other hears of it.
    let replies = together(
        edit("ann", &help, &[(guest, (SEND, 0), (VIEW, 0))]),
        edit("bob", &help, &[(guest, (SEND, 0), (0, VIEW))]),
    );
    let winner = replies
        .iter()
        .position(|reply| reply["ok"] == true)
        .unwrap();
    assert_eq!(replies[1 - winner], failed("conflict"));
    let now = [(VIEW, 0), (0, VIEW)][winner];
    let mut expected = vec![rule(everyone, (0, CONNECT)), rule(guest, now)];
    assert_eq!(rules(&mut one, "ann", &help), (false, json!(expected)));

    // One stale rule refuses the whole request.
    let at = revision(&db);
    let mixed = [(everyone, (0, CONNECT), NONE), (guest, NONE, (SEND, 0))];
    one.reject(edit("ann", &help, &mixed), "conflict");
    // Roles and people that are not there.
    one.reject(
        edit("ann", &help, &[(role("gone"), NONE, (SEND, 0))]),
        "conflict",
    );
    let nobody = member("eve");
    let nobody = ("member", nobody.as_str());
    one.reject(edit("ann", &help, &[(nobody, NONE, (SEND, 0))]), "conflict");
    one.reject(sync("ann", &help, &expected[1..]), "conflict");
    // As many rules as there are now, but another one or for somebody else.
    for other in [rule(everyone, (0, VIEW)), rule(role("lead"), (0, CONNECT))] {
        one.reject(
            sync("ann", &help, &[other, expected[1].clone()]),
            "conflict",
        );
    }
    // What is already so writes nothing.
    let same = one.send(edit("ann", &help, &[(guest, NONE, now)]));
    assert_eq!(
        (&same["ok"], &same["changed"]),
        (&json!(true), &json!(false))
    );
    assert_eq!(revision(&db), at);

    // A repeated request is done once, and nobody can change it.
    let mut same = edit("ann", &help, &[(guest, now, NONE)]);
    done(&one.send(same.clone()));
    assert_eq!(one.send(same.clone())["retry"], true);
    same["changes"][0]["to"]["allow"] = json!(SEND.to_string());
    one.reject(same, "conflict");
    expected.pop();
    done(&one.send(sync("ann", &help, &expected)));

    // The limit is the one of all channel changes together.
    forget_the_limit(&db);
    for n in 0..10 {
        let (from, to) = if n % 2 == 0 {
            (NONE, (0, SEND))
        } else {
            ((0, SEND), NONE)
        };
        done(&one.send(edit("ann", &help, &[(guest, from, to)])));
    }
    let refused = one.send(edit("ann", &help, &[(guest, NONE, (0, SEND))]));
    assert_eq!(refused["error"], "rate_limited", "{refused}");
}

/// Whether the member may attach files. The directory, an upload and a post with
/// a file that is uploaded already must agree.
#[track_caller]
fn attaches(port: &mut Port, seed: &str, channel: &str, file: &str) -> bool {
    let reply = port.send(json!({"op":"directory","session":hash(seed)}));
    let channels = reply["head"]["channels"].as_array().unwrap();
    let shown = channels.iter().find(|shown| shown["id"] == channel);
    let shown = shown.unwrap()["canAttach"] == true;
    let upload = port.send(upload_to(seed, channel, &test_nonce(), "YQ=="));
    let post = port.send(post_with(seed, channel, &test_nonce(), file));
    for reply in [&upload, &post] {
        assert_eq!(reply["ok"], shown, "{reply}");
        assert!(shown || *reply == failed("denied"), "{reply}");
    }
    shown
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_rule_about_files_works_at_once() {
    let mut host = host(ATTACH);
    let (top, help) = (host.top.clone(), host.help.clone());
    let (everyone, lead, bob) = (role("everyone"), role("lead"), member("bob"));
    let person = ("member", bob.as_str());
    let (allow, deny) = ((ATTACH, 0), (0, ATTACH));
    let upload = upload_to("bob", &help, &test_nonce(), "Yg==");
    let file = file_id(&accepted(&mut host.two, upload));
    assert!(attaches(&mut host.two, "bob", &help, &file));

    // A category, a channel, a role and a member, always changed on the other worker.
    for (channel, target, from, to, allowed) in [
        (&top, everyone, NONE, deny, false),
        (&top, lead, NONE, allow, true),
        (&top, lead, allow, NONE, false),
        (&help, person, NONE, allow, true),
        (&help, person, allow, deny, false),
        (&help, person, deny, NONE, false),
        (&help, everyone, deny, NONE, true),
        (&help, lead, NONE, deny, false),
    ] {
        forget_the_limit(&host.db);
        done(&host.one.send(edit("ann", channel, &[(target, from, to)])));
        assert_eq!(attaches(&mut host.two, "bob", &help, &file), allowed);
        // Text needs no right to attach files.
        assert!(says(&mut host.two, "bob", &help));
    }
    // Back to the category, which denies everyone, and then to one that does not.
    forget_the_limit(&host.db);
    done(&host.one.send(sync("ann", &help, &[rule(lead, deny)])));
    assert!(!attaches(&mut host.two, "bob", &help, &file));
    done(&host.one.send(edit("ann", &top, &[(everyone, deny, NONE)])));
    assert!(attaches(&mut host.two, "bob", &help, &file));

    // Who may not attach files can neither give that right nor take it.
    host.permit(MANAGER);
    forget_the_limit(&host.db);
    for to in [allow, deny] {
        for target in [everyone, lead, person] {
            let request = edit("bob", &help, &[(target, NONE, to)]);
            host.two.reject(request, "denied");
        }
    }
    done(&host.one.send(edit("ann", &help, &[(everyone, NONE, deny)])));
    let own = [rule(everyone, deny)];
    host.two.reject(sync("bob", &help, &own), "denied");
    host.permit(MANAGER | ATTACH);
    forget_the_limit(&host.db);
    done(&host.one.send(sync("ann", &help, &own)));
    done(&host.two.send(edit("bob", &help, &[(everyone, NONE, deny)])));
    // This took the right from Bob as well, so he cannot bring it back.
    host.two.reject(sync("bob", &help, &own), "denied");
}

/// The gateway ends the calls in the voice channels that a change names.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_change_names_the_voice_channels_where_someone_may_have_lost_a_right() {
    let Host {
        fixture: _fixture,
        mut one,
        top,
        ..
    } = host(0);
    let mut create = |name: &str, parent: Option<&str>| {
        let reply = one.send(
            json!({"op":"create_channel","session":hash("ann"),"name":name,
            "type":"voice","parent":parent,"request_id":test_nonce()}),
        );
        assert_eq!(reply["voice"], json!([]));
        reply["channel"].as_str().unwrap().to_owned()
    };
    let (follows, own, other) = (
        create("follows", Some(&top)),
        create("own", Some(&top)),
        create("other", None),
    );
    let everyone = role("everyone");
    let hide = |channel: &str| edit("ann", channel, &[(everyone, NONE, (0, CONNECT))]);
    let request = hide(&own);
    assert_eq!(one.send(request.clone())["voice"], json!([own]));
    assert_eq!(one.send(request)["voice"], json!([]));
    // The category decides only about the channel that follows it.
    assert_eq!(one.send(hide(&top))["voice"], json!([follows]));
    assert_eq!(one.send(hide(&other))["voice"], json!([other]));
    // The same rules from another place change nothing for a call.
    let back = one.send(sync("ann", &own, &[rule(everyone, (0, CONNECT))]));
    assert_eq!(
        (&back["changed"], &back["voice"]),
        (&json!(true), &json!([]))
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_private_channel_is_never_public_and_its_maker_keeps_it() {
    let mut host = host(MANAGE_CHANNELS);
    let top = host.top.clone();
    let private = |seed: &str, parent: Option<&str>| {
        json!({"op":"create_channel","session":hash(seed),"name":"desk","type":"text",
            "parent":parent,"private":true,"request_id":test_nonce()})
    };
    // It sets rules, so it needs both rights.
    host.two.reject(private("bob", None), "denied");
    host.permit(MANAGER);
    let cat = proof(&member("cat"), "cat", Some(0));
    assert_eq!(host.one.send(cat)["revision"], 1);
    let everyone = rule(role("everyone"), (0, VIEW));
    for parent in [None, Some(top.as_str())] {
        let made = host.two.send(private("bob", parent));
        done(&made);
        let id = made["channel"].as_str().unwrap();
        let bob = member("bob");
        let maker = rule(("member", bob.as_str()), (VIEW, 0));
        assert_eq!(
            rules(&mut host.one, "ann", id),
            (false, json!([maker, everyone]))
        );
        assert!(sees(&mut host.two, "bob", id) && !sees(&mut host.one, "cat", id));
    }
    // The owner sees everything without a rule.
    let made = host.one.send(private("ann", None));
    let id = made["channel"].as_str().unwrap().to_owned();
    assert_eq!(rules(&mut host.one, "ann", &id), (false, json!([everyone])));
    assert!(!sees(&mut host.two, "bob", &id));
}

/// A change that began while the member still had the right must not commit
/// after the right is gone.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_rule_cannot_outlive_the_right_to_make_it() {
    let mut host = host(MANAGER);
    let help = host.help.clone();
    let before = receipts(&host.db);
    let mut two = std::mem::replace(&mut host.two, Port::start(&host.fixture));
    // Bob's request has passed the check and waits before it looks for a receipt.
    host.fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands": ["find"], "namespace": "intercord.audit",
        "blockConnection": true, "blockTimeMS": 1_500},
    );
    let late = thread::scope(|scope| {
        let request = edit("bob", &help, &[(role("everyone"), NONE, (0, SEND))]);
        let late = scope.spawn(move || two.send(request));
        thread::sleep(Duration::from_millis(500));
        host.permit(MEMBER);
        assert!(!late.is_finished());
        late.join().unwrap()
    });
    assert_eq!(late, failed("denied"));
    assert_eq!(receipts(&host.db), before);
    assert_eq!(rules(&mut host.one, "ann", &help), (true, json!([])));
}
