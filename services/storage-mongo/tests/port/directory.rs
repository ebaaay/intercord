//! The member directory. `View` folds each answer as a client does.
use super::two_communities::{start_second, SECOND};
use super::*;
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

const DIGEST: usize = 16;
const NOTHING: &str = "AAAAAAAAAAAAAAAA";
const LETTERS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

struct View {
    seed: &'static str,
    held: Vec<String>,
    head: Value,
    latest: Value,
    buckets: BTreeMap<usize, Vec<Value>>,
    /// Whether to ask for names and pictures.
    profiles: bool,
    /// Bytes of JSON in the last `sync`, and the number of calls it took.
    bytes: usize,
    calls: usize,
}

#[derive(Debug, PartialEq, Default)]
struct Received {
    head: bool,
    latest: bool,
    buckets: Vec<usize>,
}

impl View {
    fn new(seed: &'static str) -> Self {
        Self {
            seed,
            held: vec![NOTHING.to_owned(); 66],
            head: Value::Null,
            latest: Value::Null,
            buckets: BTreeMap::new(),
            profiles: false,
            bytes: 0,
            calls: 0,
        }
    }

    fn request(&self) -> Value {
        let mut request = json!({"op":"directory","session":hash(self.seed)});
        if self.held.iter().any(|digest| digest != NOTHING) {
            request["known"] = json!(self.held.concat());
        }
        if self.profiles {
            request["profiles"] = json!(true);
        }
        request
    }

    /// Ask until nothing is missing, and report which sections arrived.
    fn sync(&mut self, port: &mut Port) -> Received {
        let mut received = Received::default();
        (self.bytes, self.calls) = (0, 0);
        loop {
            let reply = port.send(self.request());
            assert_eq!(
                (&reply["ok"], &reply["version"]),
                (&json!(true), &json!(1)),
                "{reply}"
            );
            self.bytes += reply.to_string().len();
            self.calls += 1;
            if reply["unchanged"] == true {
                assert_eq!(reply.as_object().unwrap().len(), 3);
                return received;
            }
            let digests = reply["digests"].as_str().unwrap();
            assert_eq!(digests.len(), 66 * DIGEST);
            let now = (0..66)
                .map(|n| digests[n * DIGEST..(n + 1) * DIGEST].to_owned())
                .collect::<Vec<_>>();
            assert_ne!(now, self.held, "an unchanged directory was sent again");
            // Exactly the sections that differ, apart from pages left for later.
            assert_eq!(reply.get("head").is_some(), now[0] != self.held[0]);
            assert_eq!(reply.get("latest").is_some(), now[1] != self.held[1]);
            if let Some(head) = reply.get("head") {
                self.head = head.clone();
                received.head = true;
                self.held[0] = now[0].clone();
            }
            if let Some(latest) = reply.get("latest") {
                self.latest = latest.clone();
                received.latest = true;
                self.held[1] = now[1].clone();
            }
            for page in reply["buckets"].as_array().unwrap() {
                let index = page["index"].as_u64().unwrap() as usize;
                assert_ne!(now[index + 2], self.held[index + 2]);
                let members = page["members"].as_array().unwrap().clone();
                assert!(!members.is_empty());
                for member in &members {
                    let id = member["id"].as_str().unwrap();
                    assert_eq!(LETTERS.find(&id[2..3]), Some(index));
                }
                self.buckets.insert(index, members);
                self.held[index + 2] = now[index + 2].clone();
                received.buckets.push(index);
            }
            for index in 0..64 {
                if now[index + 2] == NOTHING && self.held[index + 2] != NOTHING {
                    self.buckets.remove(&index);
                    self.held[index + 2] = NOTHING.to_owned();
                    received.buckets.push(index);
                }
            }
            if self.held == now {
                return received;
            }
            assert!(self.calls < 20, "the directory does not converge");
        }
    }

    fn members(&self) -> Vec<&Value> {
        self.buckets.values().flatten().collect()
    }

    fn member(&self, id: &str) -> Option<&Value> {
        self.members().into_iter().find(|member| member["id"] == id)
    }

    fn channels(&self) -> Vec<&str> {
        self.head["channels"]
            .as_array()
            .unwrap()
            .iter()
            .map(|channel| channel["id"].as_str().unwrap())
            .collect()
    }

    fn text(&self) -> String {
        json!([self.head, self.latest, self.members()]).to_string()
    }
}

fn id(letter: &str) -> String {
    format!("m_{}", letter.repeat(43))
}

fn join(port: &mut Port, member: &str, seed: &str) {
    assert_eq!(port.send(proof(member, seed, Some(0)))["active"], true);
}

pub(super) fn role(id: &str, position: u16, color: Value, hoist: bool, permissions: &str) -> Value {
    json!({"id":id,"name":format!("Role {id}"),"position":position,"color":color,"hoist":hoist,
        "permissions":permissions})
}

pub(super) fn everyone() -> Value {
    json!({"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
        "permissions":"68608"})
}

pub(super) fn set_roles(
    port: &mut Port,
    revision: i64,
    roles: Value,
    assignments: &[(&str, &[&str])],
    channels: Value,
) {
    let assignments = assignments
        .iter()
        .map(|(member, roles)| json!({"member":member,"generation":1,"roleIds":roles}))
        .collect::<Vec<_>>();
    let command = json!({"op":"replace_roles","session":hash("dir-owner"),"revision":revision,
        "roles":roles,"assignments":assignments,"channels":channels});
    assert_eq!(
        port.send(command),
        json!({"ok":true,"revision":revision + 1})
    );
}

pub(super) fn channel(id: &str, kind: &str, parent: Option<&str>, position: u16) -> Value {
    json!({"id":id,"name":id,"type":kind,"parentId":parent,"position":position,"topic":null,
        "slowmode":0,"permissionsMode":"custom","overwrites":[]})
}

fn hidden(mut channel: Value) -> Value {
    channel["overwrites"] =
        json!([{"type":"role","id":"everyone","generation":null,"allow":"0","deny":"1024"}]);
    channel
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn changes_reach_two_connected_members() {
    let fixture = Fixture::create();
    let (owner, member) = (id("a"), id("b"));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "dir-owner");
    join(&mut port, &member, "dir-member");
    let (mut a, mut b) = (View::new("dir-owner"), View::new("dir-member"));
    for view in [&mut a, &mut b] {
        view.sync(&mut port);
        assert_eq!(view.members().len(), 2);
        assert_eq!(view.head["owner"], json!(owner));
        // The Discord ID is the one that the sign-in proof carried.
        let row = view.member(&member).unwrap();
        assert_eq!(row["discordId"], json!(canonical(&member)));
        assert_eq!(row["roleIds"], json!([]));
        assert_eq!(view.sync(&mut port), Received::default());
        assert!(view.bytes < 64);
    }

    // A new role changes the head only. Its assignment changes one section.
    let general = json!([{"id":"general","overwrites":[]}]);
    let red = role("red", 1, json!("#ff0000"), true, "0");
    let top = role("top", 2, Value::Null, false, "2048");
    set_roles(
        &mut port,
        0,
        json!([everyone(), red, top]),
        &[],
        general.clone(),
    );
    for view in [&mut a, &mut b] {
        let received = view.sync(&mut port);
        assert_eq!((received.head, received.buckets), (true, vec![]));
        let red = &view.head["roles"][1];
        assert_eq!(
            (&red["name"], &red["color"], &red["hoist"], &red["position"]),
            (
                &json!("Role red"),
                &json!("#ff0000"),
                &json!(true),
                &json!(1)
            )
        );
    }
    let assigned: &[(&str, &[&str])] = &[(&member, &["red", "top"])];
    set_roles(
        &mut port,
        1,
        json!([everyone(), red, top]),
        assigned,
        general.clone(),
    );
    let section = LETTERS.find('b').unwrap();
    for view in [&mut a, &mut b] {
        assert_eq!(view.sync(&mut port).buckets, vec![section]);
        // Highest role first, whatever order the change used.
        assert_eq!(
            view.member(&member).unwrap()["roleIds"],
            json!(["top", "red"])
        );
    }

    let blue = role("red", 1, json!("#0000ff"), true, "0");
    set_roles(
        &mut port,
        2,
        json!([everyone(), blue, top]),
        assigned,
        general.clone(),
    );
    for view in [&mut a, &mut b] {
        let received = view.sync(&mut port);
        assert_eq!((received.head, received.buckets), (true, vec![]));
        assert_eq!(view.head["roles"][1]["color"], "#0000ff");
    }

    // Categories are entries of their own, and channels name one by its ID.
    let channels = json!([
        channel("games", "category", None, 0),
        channel("arcade", "text", Some("games"), 1),
        channel("general", "text", None, 2)
    ]);
    assert_eq!(
        port.send(replace_channels("dir-owner", 3, channels))["revision"],
        4
    );
    for view in [&mut a, &mut b] {
        view.sync(&mut port);
        assert_eq!(view.channels(), ["games", "arcade", "general"]);
        assert_eq!(
            view.head["channels"][0],
            json!({"id":"games","name":"games","type":"category"})
        );
        assert_eq!(view.head["channels"][1]["categoryId"], "games");
        assert_eq!(view.head["channels"][2]["categoryId"], Value::Null);
    }

    // A message moves the latest message and nothing else.
    assert_eq!(port.send(post("dir-member", "hello"))["ok"], true);
    for view in [&mut a, &mut b] {
        let received = view.sync(&mut port);
        assert_eq!(
            received,
            Received {
                latest: true,
                ..Default::default()
            }
        );
        assert_eq!(view.latest, json!({"general":"msg-1"}));
    }

    // Digests depend on stored state only, so a restart sends nothing again.
    drop(port);
    let mut port = Port::start(&fixture);
    for (view, id, seed) in [
        (&mut a, &owner, "dir-owner"),
        (&mut b, &member, "dir-member"),
    ] {
        assert_eq!(
            port.send(proof(id, &format!("{seed}-2"), None))["active"],
            true
        );
        let mut request = view.request();
        request["session"] = json!(hash(&format!("{seed}-2")));
        assert_eq!(
            port.send(request),
            json!({"ok":true,"version":1,"unchanged":true})
        );
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn each_viewer_receives_only_what_they_may_see() {
    let fixture = Fixture::create();
    let (owner, member, helper) = (id("a"), id("b"), id("c"));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "dir-owner");
    join(&mut port, &member, "dir-member");
    join(&mut port, &helper, "dir-helper");
    let helpers = role("helper", 1, Value::Null, false, "16");
    let roles = json!([everyone(), helpers]);
    let assigned: &[(&str, &[&str])] = &[(&helper, &["helper"])];
    let general = json!([{"id":"general","overwrites":[]}]);
    set_roles(&mut port, 0, roles, assigned, general);

    let mut secret = hidden(channel("vault", "text", Some("staff"), 2));
    secret["topic"] = json!("payroll");
    let catalog = |secret: &Value| {
        json!([
            channel("general", "text", None, 0),
            hidden(channel("staff", "category", None, 1)),
            secret,
            channel("empty", "category", None, 3),
            channel("mixed", "category", None, 4),
            hidden(channel("inner", "voice", Some("mixed"), 5))
        ])
    };
    let reply = port.send(replace_channels("dir-owner", 1, catalog(&secret)));
    assert_eq!(reply["revision"], 2);
    let mut in_vault = post("dir-owner", "secret");
    in_vault["channel"] = json!("vault");
    assert_eq!(port.send(in_vault.clone())["ok"], true);

    let (mut a, mut b, mut c) = (
        View::new("dir-owner"),
        View::new("dir-member"),
        View::new("dir-helper"),
    );
    a.sync(&mut port);
    b.sync(&mut port);
    c.sync(&mut port);

    // The owner sees everything, including what only the owner can change.
    let all = ["general", "staff", "vault", "empty", "mixed", "inner"];
    assert_eq!(a.channels(), all);
    assert_eq!(a.latest, json!({"vault":"msg-1"}));
    assert_eq!(a.head["revision"], 2);
    assert_eq!(a.head["roles"][1]["permissions"], "16");
    assert_eq!(a.member(&member).unwrap()["generation"], 1);
    assert_eq!(
        a.head["can"],
        json!({"manageCommunity":true,"manageRoles":true,"editRoles":true,"viewAuditLog":true,"manageChannels":true,"editChannels":true,"managePermissions":true,"moderate":true,"kick":true,"ban":true})
    );

    // Managing channels shows an empty category, but not a hidden one.
    assert_eq!(c.channels(), ["general", "empty", "mixed"]);
    assert_eq!(b.channels(), ["general"]);
    let none = json!({"manageCommunity":false,"manageRoles":false,"editRoles":false,"viewAuditLog":false,"manageChannels":false,"editChannels":false,"managePermissions":false,"moderate":false,"kick":false,"ban":false});
    let mut channels = none.clone();
    channels["editChannels"] = json!(true);
    for (view, can) in [(&b, none), (&c, channels)] {
        assert_eq!(view.head["can"], can);
        assert_eq!(view.latest, json!({}));
        assert_eq!(view.members().len(), 3);
        for word in [
            "vault",
            "staff",
            "payroll",
            "inner",
            "permissions",
            "generation",
            "revision",
        ] {
            assert!(!view.text().contains(word), "{word} was sent");
        }
        // Everyone sees which roles exist and who has them, as in Discord.
        assert_eq!(view.head["roles"].as_array().unwrap().len(), 2);
        assert_eq!(view.member(&helper).unwrap()["roleIds"], json!(["helper"]));
    }

    // A change that a viewer cannot see does not even show that it happened.
    secret["topic"] = json!("new payroll");
    let reply = port.send(replace_channels("dir-owner", 2, catalog(&secret)));
    assert_eq!(reply["revision"], 3);
    in_vault["nonce"] = json!("second");
    assert_eq!(port.send(in_vault)["ok"], true);
    assert_eq!(b.sync(&mut port), Received::default());
    assert_eq!(c.sync(&mut port), Received::default());
    let received = a.sync(&mut port);
    assert!(received.head && received.latest);

    // Hiding a channel removes it for a member who is connected.
    let mut closed = catalog(&secret);
    closed[3] = channel("lobby", "text", None, 3);
    let reply = port.send(replace_channels("dir-owner", 3, closed.clone()));
    assert_eq!(reply["revision"], 4);
    b.sync(&mut port);
    assert_eq!(b.channels(), ["general", "lobby"]);
    closed[3] = hidden(channel("lobby", "text", None, 3));
    let reply = port.send(replace_channels("dir-owner", 4, closed));
    assert_eq!(reply["revision"], 5);
    b.sync(&mut port);
    assert_eq!(b.channels(), ["general"]);
    assert!(!b.text().contains("lobby"));

    // The older command follows the same rules and has no member scan either.
    let old = port.send(json!({"op":"channels","session":hash("dir-member")}));
    assert!(!old.to_string().contains("vault"));

    // No session, no directory. A digest is not a credential.
    let mut stranger = a.request();
    stranger["session"] = json!(hash("dir-nobody"));
    port.reject(stranger, "unauthorized");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn departed_members_disappear() {
    let fixture = Fixture::create();
    let (owner, member, other) = (id("a"), id("b"), id("c"));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "dir-owner");
    join(&mut port, &member, "dir-member");
    join(&mut port, &other, "dir-other");
    assert_eq!(port.send(post("dir-member", "still here"))["ok"], true);
    let (mut a, mut c) = (View::new("dir-owner"), View::new("dir-other"));
    a.sync(&mut port);
    c.sync(&mut port);
    assert_eq!(a.members().len(), 3);

    assert_eq!(
        port.send(kick("dir-owner", &member, 1, "kick-1"))["ok"],
        true
    );
    let section = LETTERS.find('b').unwrap();
    for view in [&mut a, &mut c] {
        assert_eq!(view.sync(&mut port).buckets, vec![section]);
        assert!(view.member(&member).is_none() && view.members().len() == 2);
    }
    port.reject(View::new("dir-member").request(), "unauthorized: kicked");
    // Neither the ended nor the inactive generation can get a role or override.
    let helper = json!([everyone(), role("helper", 1, Value::Null, false, "0")]);
    for generation in [1, 2] {
        let assignment = json!([{"member":member,"generation":generation,"roleIds":["helper"]}]);
        let overwrite = json!([{"type":"member","id":member,"generation":generation,
            "allow":"0","deny":"0"}]);
        for (assignments, overwrites) in [(assignment, json!([])), (json!([]), overwrite)] {
            let command = json!({"op":"replace_roles","session":hash("dir-owner"),"revision":0,
                "roles":helper,"assignments":assignments,
                "channels":[{"id":"general","overwrites":overwrites}]});
            port.reject(command, "invalid");
        }
    }
    // The history page still names the author, so the message stays readable.
    let page = port.send(history_page("dir-owner", None));
    assert_eq!(page["authors"], json!([member]));
    // The older command no longer adds authors from history to the roster.
    let old = port.send(json!({"op":"channels","session":hash("dir-owner")}));
    assert_eq!(old["members"], json!([owner, other]));

    // A rejoin shows the member again, and leaving removes them again.
    assert_eq!(
        port.send(proof(&member, "dir-member-2", Some(2)))["active"],
        true
    );
    assert_eq!(a.sync(&mut port).buckets, vec![section]);
    assert_eq!(a.member(&member).unwrap()["generation"], 3);
    let leave = json!({"op":"leave","session":hash("dir-member-2")});
    assert_eq!(port.send(leave)["ok"], true);
    a.sync(&mut port);
    assert!(a.member(&member).is_none());
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_first_discord_binding_reaches_members_who_are_connected() {
    let fixture = Fixture::create();
    let (owner, older) = (id("a"), id("b"));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "dir-owner");
    let mut unbound = proof(&older, "dir-older", Some(0));
    unbound.as_object_mut().unwrap().remove("discord_id");
    assert_eq!(port.send(unbound)["active"], true);
    let mut a = View::new("dir-owner");
    a.sync(&mut port);
    // Nothing was proven, so nothing is claimed.
    assert!(a.member(&older).unwrap().get("discordId").is_none());
    assert_eq!(
        port.send(proof(&older, "dir-older-2", None))["active"],
        true
    );
    a.sync(&mut port);
    assert_eq!(
        a.member(&older).unwrap()["discordId"],
        json!(canonical(&older))
    );
}

/// Transactions that the server has not yet committed or aborted.
fn open_transactions(admin: &Database) -> i64 {
    let status = admin.run_command(doc! {"serverStatus": 1}).run().checked();
    let transactions = status.get_document("transactions").unwrap();
    transactions.get_i64("currentOpen").unwrap()
}

/// How often the next directory read of this worker goes to the database for
/// what the cache holds: the whole member list, or the newest messages.
fn cache_misses(fixture: &Fixture, port: &mut Port, collection: &str) -> usize {
    fixture
        .profiled_reads(collection, || {
            View::new("dir-owner").sync(port);
        })
        .iter()
        .filter(|read| {
            // One member is read by key, the whole list by a range.
            collection != "members"
                || read
                    .get_document("command")
                    .and_then(|command| command.get_document("filter"))
                    .and_then(|filter| filter.get_document("_id"))
                    .is_ok_and(|key| key.contains_key("$gte"))
        })
        .count()
}

/// A read that passed its deadline still runs and ends late. What it read must
/// never hide what happened in between, whatever it leaves in the cache.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn late_reads_do_not_hide_newer_changes() {
    let fixture = Fixture::create();
    let admin = server_admin(&fixture);
    let mut port = Port::start(&fixture);
    let owner = id("a");
    join(&mut port, &owner, "dir-owner");
    let unbound = |member: &str, seed: &str, revision| {
        let mut request = proof(member, seed, revision);
        request.as_object_mut().unwrap().remove("discord_id");
        request
    };
    for (letter, seed) in [("b", "dir-b"), ("c", "dir-c")] {
        let joined = port.send(unbound(&id(letter), seed, Some(0)));
        assert_eq!(joined["active"], true);
    }
    let roles = |revision: i64, held: &[&str]| {
        let red = role("red", 1, json!("#ff0000"), true, "0");
        json!({"op":"replace_roles","session":hash("dir-owner"),"revision":revision,
            "roles":[everyone(), red],
            "assignments":[{"member":id("b"),"generation":1,"roleIds":held}],
            "channels":[{"id":"general","overwrites":[]}]})
    };
    let post = json!({"op":"post","session":hash("dir-owner"),"channel":"general",
        "nonce":"late-post","content":"x"});
    // A field of a member, or the newest message of a channel.
    let shown = |view: &View, of: &str, field: &str| match field {
        "latest" => view.latest[of].clone(),
        _ => view
            .member(&id(of))
            .map_or(Value::Null, |member| member[field].clone()),
    };
    let mut view = View::new("dir-owner");
    let bound = |letter: &str| json!(canonical(&id(letter)));
    // Each change, what the directory must say from then on, a session for a
    // worker without a cache, and what this worker has to read again once the
    // late read has put its older answer in the cache.
    let changes = [
        // No counter moves for these two. The second one finds a filled cache.
        // A sign-in makes the worker drop the late read.
        (
            proof(&id("b"), "dir-b-2", None),
            "b",
            "discordId",
            bound("b"),
            "fresh-1",
            None,
        ),
        (
            proof(&id("c"), "dir-c-2", None),
            "c",
            "discordId",
            bound("c"),
            "fresh-2",
            None,
        ),
        (
            proof(&id("d"), "dir-d", Some(0)),
            "d",
            "discordId",
            bound("d"),
            "fresh-3",
            None,
        ),
        // Roles are computed again from memory, so no read shows this.
        (
            roles(0, &["red"]),
            "b",
            "roleIds",
            json!(["red"]),
            "fresh-4",
            None,
        ),
        (roles(1, &[]), "b", "roleIds", json!([]), "fresh-5", None),
        (
            kick("dir-owner", &id("d"), 1, "late-1"),
            "d",
            "id",
            Value::Null,
            "fresh-6",
            Some("members"),
        ),
        (
            post,
            "general",
            "latest",
            json!("msg-1"),
            "fresh-7",
            Some("messages"),
        ),
    ];
    for (change, of, field, expected, seed, read_again) in changes {
        if let Some(collection) = read_again {
            // Without a working cache the count below would prove nothing.
            assert_eq!(cache_misses(&fixture, &mut port, collection), 0, "{seed}");
        }
        // One read has its answer from the database and waits to end. Only one:
        // a command keeps its place for a moment after its answer, so reads
        // that fill all but one place can get the next command refused.
        fixture.fail_commands(
            doc! {"times": 1},
            doc! {"failCommands": ["commitTransaction"], "blockConnection": true,
            "blockTimeMS": 1_500},
        );
        let read = json!({"within_ms":250,"command":
            {"op":"directory","session":hash("dir-owner")}});
        let late = port.send(read);
        assert_eq!(late, json!({"ok":false,"error":"unknown"}), "{seed}");

        let done = port.send(change);
        assert!(done["ok"] == true || done["active"] == true, "{done}");
        view.sync(&mut port);
        assert_eq!(shown(&view, of, field), expected, "{seed}");
        assert_eq!(
            open_transactions(&admin),
            1,
            "{seed}: the late read did not overlap the change"
        );

        // The late read ends here, and the cache holds what it left.
        std::thread::sleep(Duration::from_millis(1_800));
        assert_eq!(open_transactions(&admin), 0, "{seed}");
        if let Some(collection) = read_again {
            assert_eq!(
                cache_misses(&fixture, &mut port, collection),
                1,
                "{seed}: the late read did not reach the cache"
            );
        }
        let mut fresh = Port::start(&fixture);
        assert_eq!(fresh.send(proof(&owner, seed, None))["active"], true);
        for (seed, port) in [("dir-owner", &mut port), (seed, &mut fresh)] {
            let mut again = View::new(seed);
            again.sync(port);
            assert_eq!(shown(&again, of, field), expected, "{seed}");
            assert_eq!(again.held, view.held, "{seed}");
        }
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn communities_with_the_same_ids_do_not_mix() {
    let fixture = Fixture::create();
    assert!(fixture.open(SECOND, "Second"));
    let (owner, member) = (id("a"), id("b"));
    let mut first = Port::start(&fixture);
    let mut second = start_second(&fixture);
    // The same people in both, and one more in the second.
    for port in [&mut first, &mut second] {
        join(port, &owner, "dir-owner");
        join(port, &member, "dir-member");
    }
    join(&mut second, &id("c"), "dir-other");
    let (mut a, mut b) = (View::new("dir-owner"), View::new("dir-owner"));
    a.sync(&mut first);
    b.sync(&mut second);
    assert_eq!((a.members().len(), b.members().len()), (2, 3));

    // Equal rows, different digests: what one host sent is never taken as held
    // by the other.
    let section = LETTERS.find('b').unwrap();
    assert_eq!(a.buckets[&section], b.buckets[&section]);
    for section in 0..66 {
        assert!(a.held[section] == NOTHING || a.held[section] != b.held[section]);
    }
    let general = json!([{"id":"general","overwrites":[]}]);
    let red = role("red", 1, json!("#ff0000"), true, "0");
    set_roles(
        &mut first,
        0,
        json!([everyone(), red]),
        &[(&member, &["red"])],
        general,
    );
    a.sync(&mut first);
    assert_eq!(a.member(&member).unwrap()["roleIds"], json!(["red"]));
    assert_eq!(b.sync(&mut second), Received::default());
    assert_eq!(
        first.send(kick("dir-owner", &member, 1, "kick-1"))["ok"],
        true
    );
    a.sync(&mut first);
    assert_eq!(b.sync(&mut second), Received::default());
    assert!(a.member(&member).is_none() && b.member(&member).is_some());
}

/// `canSend`, `canAttach` and `canReact` must say what the commands do, whoever
/// may post or react where.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn both_directories_agree_with_the_commands() {
    let fixture = Fixture::create();
    let (owner, member, helper) = (id("a"), id("b"), id("c"));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "dir-owner");
    join(&mut port, &member, "dir-member");
    join(&mut port, &helper, "dir-helper");
    // Manage messages, which decides who may announce, attach files and add reactions.
    let roles = json!([everyone(), role("helper", 1, Value::Null, false, "41024")]);
    let general = json!([{"id":"general","overwrites":[]}]);
    set_roles(&mut port, 0, roles, &[(&helper, &["helper"])], general);
    let mut quiet = channel("quiet", "text", None, 1);
    quiet["overwrites"] =
        json!([{"type":"role","id":"everyone","generation":null,"allow":"64","deny":"2048"}]);
    let mut news = channel("news", "announcement", None, 2);
    news["overwrites"] =
        json!([{"type":"role","id":"helper","generation":null,"allow":"0","deny":"64"}]);
    let channels = json!([channel("general", "text", None, 0), quiet, news]);
    let reply = port.send(replace_channels("dir-owner", 1, channels));
    assert_eq!(reply["revision"], 2);
    let posts = ["general", "quiet", "news"].map(|name| {
        let mut message = post("dir-owner", "react to this");
        message["channel"] = json!(name);
        message["nonce"] = json!(test_nonce());
        port.send(message)["message"]["id"].clone()
    });
    let mut may_react = Vec::new();
    for (seed, emoji) in [
        ("dir-owner", "🍇"),
        ("dir-member", "🍈"),
        ("dir-helper", "🍉"),
    ] {
        let mut view = View::new(seed);
        view.sync(&mut port);
        let older = port.send(json!({"op":"channels","session":hash(seed)}));
        for n in 0..3 {
            let (new, old) = (&view.head["channels"][n], &older["channels"][n]);
            for field in ["id", "canSend", "canAttach"] {
                assert_eq!(new[field], old[field], "{field}");
            }
            let mut upload = super::attachment_permission::upload_to(
                seed,
                new["id"].as_str().unwrap(),
                &test_nonce(),
                "aGVsbG8=",
            );
            upload["session"] = json!(hash(seed));
            let reply = port.send(upload);
            assert_eq!(reply["ok"], new["canAttach"], "{seed} in {}", new["id"]);
            let mut message = post(seed, "hello");
            message["channel"] = new["id"].clone();
            let reply = port.send(message);
            assert_eq!(reply["ok"], new["canSend"], "{seed} in {}", new["id"]);
            // The emoji is new to the message.
            let reply = port.send(
                json!({"op":"react","session":hash(seed),"channel":new["id"],
                "message":posts[n],"emoji":emoji,"reacted":true}),
            );
            assert_eq!(reply["ok"], new["canReact"], "{seed} in {}", new["id"]);
            may_react.push(new["canReact"] == true);
        }
    }
    // The owner everywhere, a member only where the channel allows it, and the
    // helper by their role, except where the channel denies it.
    let expected = [true, true, true, false, true, false, true, true, false];
    assert_eq!(may_react, expected);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn members_who_may_act_on_others_receive_generations() {
    let fixture = Fixture::create();
    let (owner, member) = (id("a"), id("b"));
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "dir-owner");
    join(&mut port, &member, "dir-member");
    let mut view = View::new("dir-member");
    // Kick, time out, administrator, ban, and three that act on nobody. A ban
    // names a person and not a membership, so it needs no generation.
    let cases = [
        ("2", true, false, true, false),
        ("1099511627776", true, true, false, false),
        ("8", true, true, true, true),
        ("4", false, false, false, true),
        ("16", false, false, false, false),
        ("32", false, false, false, false),
        // Manage roles, alone and with manage channels.
        ("268435456", true, false, false, false),
        ("268435472", true, false, false, false),
        ("8192", false, false, false, false),
        // View the audit log.
        ("128", false, false, false, false),
    ];
    for (revision, (bits, generations, moderate, kick, ban)) in (0..).zip(cases) {
        let roles = json!([everyone(), role("helper", 1, Value::Null, false, bits)]);
        let general = json!([{"id":"general","overwrites":[]}]);
        set_roles(
            &mut port,
            revision,
            roles,
            &[(&member, &["helper"])],
            general,
        );
        view.sync(&mut port);
        // The community's settings need one of these two.
        let community = ["8", "32"].contains(&bits);
        let channels = ["8", "16", "268435472"].contains(&bits);
        let permissions = ["8", "268435472"].contains(&bits);
        let audit = ["8", "128"].contains(&bits);
        let edit_roles = ["8", "268435456", "268435472"].contains(&bits);
        // An older client refuses the directory if `manageChannels` is true and
        // the revision is missing.
        assert_eq!(view.head.get("revision"), None);
        assert_eq!(
            view.head["can"],
            json!({"manageCommunity":community,"manageRoles":false,"editRoles":edit_roles,"viewAuditLog":audit,"manageChannels":false,"editChannels":channels,"managePermissions":permissions,"moderate":moderate,"kick":kick,"ban":ban}),
            "{bits}"
        );
        for person in view.members() {
            assert_eq!(person.get("generation").is_some(), generations, "{bits}");
        }
        // Which roles make an administrator, but no other permission.
        for role in view.head["roles"].as_array().unwrap() {
            let administrator = role["id"] == "helper" && bits == "8";
            let expected = (moderate || kick || ban).then_some(json!(administrator));
            assert_eq!(role.get("administrator"), expected.as_ref(), "{bits}");
            assert!(role.get("permissions").is_none(), "{bits}");
        }
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_large_list_arrives_in_pages_and_one_member_too_many_is_refused() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds members by hand");
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    join(&mut port, &id("a"), "dir-owner");
    fill(&db, 4_999);
    let mut view = View::new("dir-owner");
    let first = port.send(view.request());
    let pages = first["buckets"].to_string().len();
    // Full, but not over the 512 KiB of members that one answer may carry.
    assert!((480 * 1024..=513 * 1024).contains(&pages), "{pages}");
    assert!(first["buckets"].as_array().unwrap().len() < 64);
    view.sync(&mut port);
    assert_eq!((view.calls, view.members().len()), (2, 5_000));
    assert_eq!(view.sync(&mut port), Received::default());

    fill_one(&db, &id("b"));
    port.reject(view.request(), "unavailable");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_widest_names_of_the_largest_list_fit_what_the_gateway_and_client_accept() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds members and their names by hand");
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    join(&mut port, &id("a"), "dir-owner");
    fill(&db, 4_999);
    let members: Vec<Document> = db
        .collection::<Document>("members")
        .find(doc! {})
        .run()
        .checked()
        .map(Checked::checked)
        .collect();
    let profiles = members.iter().map(|member| {
        doc! {"_id":member.get_document("_id").unwrap().clone(),
        "generation":member.get_i64("generation").unwrap(), "username":"a".repeat(32),
        "global_name":"\u{1f7e9}".repeat(32), "avatar":format!("a_{}", "0".repeat(32))}
    });
    db.collection::<Document>("member_profiles")
        .insert_many(profiles)
        .run()
        .checked();

    let mut view = View::new("dir-owner");
    view.profiles = true;
    view.sync(&mut port);
    assert_eq!(view.members().len(), 5_000);
    assert!(view
        .members()
        .iter()
        .all(|row| row["global_name"].is_string()));
    // The gateway takes 5 MiB in one answer, so even all pages in one would fit.
    // The client asks at most 16 times.
    assert!(view.bytes < 5 * 1024 * 1024, "{} bytes", view.bytes);
    assert!(view.calls <= 16, "{} calls", view.calls);
}

/// Active members written straight to the database, because joining 2,000
/// times is slow and the admission limit is lower.
pub(super) fn fill(db: &Database, count: usize) {
    let rows = (0..count).map(|n| {
        let digest = Sha256::digest(format!("filler {n}").as_bytes());
        let letter = LETTERS.as_bytes()[usize::from(digest[0]) % 64] as char;
        let id = format!("m_{letter}{}", &hex::encode(digest)[..42]);
        doc! {"_id":member_key(&id),"active":true,"generation":1_i64,
        "receipt":{"previous":0_i64,"direct":true},"discord_id":canonical(&id)}
    });
    db.collection::<Document>("members")
        .insert_many(rows)
        .run()
        .checked();
}

fn median(mut times: Vec<Duration>) -> Duration {
    times.sort();
    times[times.len() / 2]
}

/// Prints the cost with `--nocapture`. The assertions are on bytes and calls,
/// which do not depend on the machine.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn cost_with_many_members_and_channels() {
    for count in [256, 2_000] {
        let fixture = Fixture::create();
        fixture.skip_final_check("it adds members and messages by hand");
        let db = fixture.database();
        let (owner, member) = (id("a"), id("b"));
        let mut port = Port::start(&fixture);
        join(&mut port, &owner, "dir-owner");
        join(&mut port, &member, "dir-member");
        fill(&db, count - 2);
        let channels = (0..50)
            .map(|n| match n {
                0 => channel("general", "text", None, 0),
                n => channel(&format!("channel-{n}"), "text", None, n),
            })
            .collect::<Vec<_>>();
        let reply = port.send(replace_channels("dir-owner", 0, json!(channels)));
        assert_eq!(reply["revision"], 1);
        for n in 0..50 {
            let name = match n {
                0 => "general".to_owned(),
                n => format!("channel-{n}"),
            };
            let rows = (1..=50_i64).map(|seq| {
                let mut key = key();
                key.insert("channel", &name);
                key.insert("seq", seq);
                doc! {"_id":key,"author":&owner,"content":"filler","createdAt":DateTime::now(),
                "messageId":seq.to_string(),"bucket":1_i64}
            });
            db.collection::<Document>("messages")
                .insert_many(rows)
                .run()
                .checked();
        }

        let mut view = View::new("dir-member");
        let start = Instant::now();
        view.sync(&mut port);
        let (first, first_bytes) = (start.elapsed(), view.bytes);
        assert_eq!(view.members().len(), count);
        assert!(view.calls <= 2);

        let start = Instant::now();
        let mut other = View::new("dir-owner");
        other.sync(&mut port);
        let second = start.elapsed();

        let unchanged = (0..50).map(|_| {
            let start = Instant::now();
            assert_eq!(view.sync(&mut port), Received::default());
            assert!(view.bytes < 64 && view.calls == 1);
            start.elapsed()
        });
        let unchanged = median(unchanged.collect());

        let mut newcomers = "defghijklm".chars();
        let mut bytes = 0;
        let joined = (0..10).map(|n| {
            let id = id(&newcomers.next().unwrap().to_string());
            // Not a sign-in: the admission limit is lower than this list.
            fill_one(&db, &id);
            let start = Instant::now();
            assert_eq!(view.sync(&mut port).buckets.len(), 1);
            assert_eq!(view.members().len(), count + n + 1);
            bytes = bytes.max(view.bytes);
            start.elapsed()
        });
        let joined = median(joined.collect());
        // One join must not send the list again.
        assert!(bytes < 1_200 + first_bytes / 16, "{bytes} of {first_bytes}");
        println!(
            "{count} members, 50 channels: first read {first:?} and {first_bytes} bytes, \
             another viewer {second:?}, unchanged {unchanged:?}, after a join {joined:?} and {bytes} bytes"
        );
    }
}

/// What a join stores, including the counter.
fn fill_one(db: &Database, id: &str) {
    db.collection::<Document>("members")
        .insert_one(doc! {"_id":member_key(id),"active":true,"generation":1_i64,
        "receipt":{"previous":0_i64,"direct":true},"discord_id":canonical(id)})
        .run()
        .checked();
    db.collection::<Document>("policies")
        .update_one(doc! {"_id":key()}, doc! {"$inc":{"joins":1}})
        .run()
        .checked();
}
