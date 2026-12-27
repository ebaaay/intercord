//! A command reads only the acting member's part of the roles. MongoDB selects
//! that part, so these tests compare its answers with those of the channel
//! list, which still uses the whole configuration.
use super::*;

const LETTERS: [&str; 6] = ["a", "b", "c", "d", "e", "f"];
const VIEW: u64 = 1 << 10;
const SEND: u64 = 1 << 11;
const MANAGE_MESSAGES: u64 = 1 << 13;
const HISTORY: u64 = 1 << 16;
const CONNECT: u64 = 1 << 20;
const SPEAK: u64 = 1 << 21;
const ADMINISTRATOR: u64 = 1 << 3;

struct Dice(u64);

impl Dice {
    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as usize % limit
    }

    fn one_in(&mut self, times: usize) -> bool {
        self.below(times) == 0
    }

    /// Most bits, so that many members can use a channel and many cannot.
    fn bits(&mut self, times: usize) -> u64 {
        [VIEW, HISTORY, SEND, MANAGE_MESSAGES, CONNECT, SPEAK]
            .into_iter()
            .filter(|_| !self.one_in(times))
            .fold(0, |bits, bit| bits | bit)
    }
}

fn id(letter: &str) -> String {
    format!("m_{}", letter.repeat(43))
}

/// `a` owns the community. `f` left and came back, so their generation is 3.
fn generation(letter: &str) -> i64 {
    if letter == "f" {
        3
    } else {
        1
    }
}

fn start(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for letter in LETTERS {
        assert_eq!(
            port.send(proof(&id(letter), letter, Some(0)))["revision"],
            1
        );
    }
    assert_eq!(
        port.send(json!({"op":"leave","session":hash("f")}))["ok"],
        true
    );
    assert_eq!(port.send(proof(&id("f"), "f", Some(2)))["revision"], 3);
    port
}

/// Two categories and every kind of channel, inside and outside of them.
fn channels() -> Vec<Value> {
    let tags = forum_tags(&[("bug", "Bug", false, false)]);
    let all = [
        ("one", "category", Value::Null),
        ("two", "category", Value::Null),
        ("general", "text", Value::Null),
        ("text", "text", json!("one")),
        ("news", "announcement", json!("two")),
        ("forum", "forum", json!("one")),
        ("voice", "voice", json!("two")),
        ("open-voice", "voice", Value::Null),
    ];
    all.into_iter()
        .enumerate()
        .map(|(position, (id, kind, parent))| {
            let mut channel = json!({"id":id,"name":id,"type":kind,"parentId":parent,
                "position":position,"topic":null,"slowmode":0,"permissionsMode":"custom",
                "overwrites":[]});
            if kind == "forum" {
                channel["forum"] = json!({"guidelines":"Be kind.","tags":tags});
            }
            channel
        })
        .collect()
}

fn random_overwrites(dice: &mut Dice) -> Value {
    let mut found = Vec::new();
    let mut add = |dice: &mut Dice, kind: &str, id: &str, generation: Value| {
        let allow = if dice.one_in(2) { dice.bits(2) } else { 0 };
        let deny = if dice.one_in(2) {
            dice.bits(2) & !allow
        } else {
            0
        };
        found.push(json!({"type":kind,"id":id,"generation":generation,
            "allow":allow.to_string(),"deny":deny.to_string()}));
    };
    for role in ["everyone", "red", "blue"] {
        if dice.one_in(2) {
            add(dice, "role", role, Value::Null);
        }
    }
    for letter in LETTERS {
        if dice.one_in(3) {
            add(dice, "member", &id(letter), json!(generation(letter)));
        }
    }
    json!(found)
}

/// Replace all roles and rights with random ones. Returns the new revision.
fn shuffle(port: &mut Port, dice: &mut Dice, revision: i64) -> i64 {
    let mut channels = channels();
    for channel in &mut channels {
        if channel["parentId"] != Value::Null && dice.one_in(2) {
            channel["permissionsMode"] = json!("category");
        }
    }
    let reply = port.send(replace_channels("a", revision, json!(channels)));
    assert_eq!(reply["ok"], true, "{reply}");
    let role = |id: &str, position: i64, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let administrator = if dice.one_in(3) { ADMINISTRATOR } else { 0 };
    let roles = json!([
        role("everyone", 0, dice.bits(3)),
        role("red", 1, dice.bits(3)),
        role("blue", 2, dice.bits(3) | administrator)
    ]);
    let assignments = LETTERS
        .iter()
        .filter_map(|letter| {
            let held = ["red", "blue"]
                .into_iter()
                .filter(|_| dice.one_in(2))
                .collect::<Vec<_>>();
            // The owner cannot drop their own assignment, so give them none.
            (*letter != "a" && !held.is_empty()).then(
                || json!({"member":id(letter),"generation":generation(letter),"roleIds":held}),
            )
        })
        .collect::<Vec<_>>();
    let overwrites = channels
        .iter()
        .map(|channel| {
            let own = channel["permissionsMode"] == "custom";
            let overwrites = if own {
                random_overwrites(dice)
            } else {
                json!([])
            };
            json!({"id":channel["id"],"overwrites":overwrites})
        })
        .collect::<Vec<_>>();
    let reply = port.send(json!({"op":"replace_roles","session":hash("a"),
        "revision":revision + 1,"roles":roles,"assignments":assignments,"channels":overwrites}));
    assert_eq!(reply["ok"], true, "{reply}");
    revision + 2
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn commands_agree_with_the_channel_list_for_random_roles() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let mut dice = Dice(0x5eed_0003);
    let mut revision = 0;
    let (mut yes, mut no) = ([0; 4], [0; 4]);
    for round in 0..40 {
        revision = shuffle(&mut port, &mut dice, revision);
        for letter in LETTERS {
            let session = hash(letter);
            let list = port.send(json!({"op":"channels","session":session}));
            let list = list["channels"].as_array().unwrap().clone();
            for channel in channels() {
                let (name, kind) = (channel["id"].clone(), channel["type"].as_str().unwrap());
                let entry = list.iter().find(|entry| entry["id"] == name);
                let says = |field: &str| entry.is_some_and(|entry| entry[field] == true);
                let mut check = |what: usize, expected: bool, request: Value| {
                    let reply = port.send(request);
                    // This limit applies only to those who may post.
                    let allowed = reply["ok"] == true || reply["error"] == "rate_limited";
                    assert!(allowed || reply["error"] == "denied", "{reply}");
                    assert_eq!(allowed, expected, "round {round}: {letter} {name} {reply}");
                    if allowed {
                        yes[what] += 1;
                    } else {
                        no[what] += 1;
                    }
                };
                let text = matches!(kind, "text" | "announcement");
                check(
                    0,
                    text && entry.is_some(),
                    json!({"op":"history_page","session":session,"channel":name}),
                );
                check(
                    1,
                    text && says("canSend"),
                    json!({"op":"post","session":session,"channel":name,
                        "nonce":test_nonce(),"content":"Hello"}),
                );
                check(
                    2,
                    kind == "forum" && says("canPost"),
                    forum_post(
                        letter,
                        name.as_str().unwrap(),
                        &test_nonce(),
                        "Title",
                        &[],
                        "Text",
                    ),
                );
                for (seat, field) in [("listen", "canConnect"), ("publish", "canSpeak")] {
                    check(
                        3,
                        kind == "voice" && says(field),
                        json!({"op":"voice_admit","session":session,"channel":name,"seat":seat}),
                    );
                }
            }
        }
    }
    // Both answers came often enough to mean something.
    assert!(
        yes.iter().chain(&no).all(|count| *count > 40),
        "{yes:?} {no:?}"
    );
}

/// The stored roles are broken for one member only.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_broken_entry_stops_its_member_and_every_change_but_nobody_else() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let roles = |revision: i64| {
        role_replace(
            "a",
            revision,
            json!([{"member":id("b"),"generation":1,"roleIds":["writer"]},
                {"member":id("c"),"generation":1,"roleIds":["writer"]}]),
            json!([]),
        )
    };
    assert_eq!(port.send(roles(0))["ok"], true);
    let post = |port: &mut Port, letter: &str| {
        port.send(
            json!({"op":"post","session":hash(letter),"channel":"general",
            "nonce":test_nonce(),"content":"Hello"}),
        )
    };
    assert_eq!(post(&mut port, "c")["ok"], true);
    fixture
        .database()
        .collection::<Document>("role_config")
        .update_one(doc! {}, doc! {"$set":{"assignments.0.generation":7_i64}})
        .run()
        .checked();
    assert_eq!(post(&mut port, "c")["ok"], true);
    assert_eq!(post(&mut port, "b")["error"], "unavailable");
    for request in [
        roles(1),
        apply_timeout("a", &id("c"), 1, 60, "t"),
        kick("a", &id("c"), 1, "k"),
        json!({"op":"leave","session":hash("c")}),
        json!({"op":"channels","session":hash("c")}),
        json!({"op":"directory","session":hash("c")}),
    ] {
        let op = request["op"].clone();
        assert_eq!(port.send(request)["error"], "unavailable", "{op}");
    }
}

/// Whatever the machine: a post reads one member, its author.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_post_reads_no_other_member() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let everyone = LETTERS[1..]
        .iter()
        .map(|letter| {
            json!({"member":id(letter),"generation":generation(letter),"roleIds":["writer"]})
        })
        .collect::<Vec<_>>();
    let reply = port.send(role_replace("a", 0, json!(everyone), json!([])));
    assert_eq!(reply["ok"], true, "{reply}");
    let reads = fixture.profiled_reads("members", || {
        assert_eq!(port.send(post("b", "Hello"))["ok"], true);
    });
    assert!(!reads.is_empty());
    for read in reads {
        // The author's row, and the row that has the author's Discord ID.
        assert!(read.get_i32("docsExamined").unwrap() <= 1, "{read:?}");
    }
}
