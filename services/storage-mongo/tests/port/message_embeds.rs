//! The card below a message with a link: who gets one, what removes it, races and
//! what an older worker leaves.
use super::{
    message_actions::{
        community, delete, edit, forget_limits, marker, moderators, page, page_since, say, sent,
        sign_in, ANN, BOB,
    },
    message_reactions::{backdate, while_reading},
    message_stickers,
    polls::poll_of,
    stickers, *,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::thread;

const EMBED: u64 = 1 << 14;
const SEND: u64 = 1 << 11;
const READ: u64 = 1 << 10 | 1 << 16;
const LINK: &str = "https://one.example/a";
const OTHER: &str = "https://two.example/b";

pub fn wanted(seed: &str, message: &str) -> Value {
    json!({"op":"embed_wanted","session":hash(seed),"channel":"general","message":message})
}

pub fn card(seed: &str, message: &str, url: &str) -> Value {
    json!({"op":"embed_set","session":hash(seed),"channel":"general","message":message,
        "url":url,"title":"<b>Title</b>","description":"Text","site":"One"})
}

/// A small picture that has its header only.
pub fn picture() -> String {
    png(128, 72)
}

pub fn pictured(seed: &str, message: &str, url: &str, data: &str) -> Value {
    with(card(seed, message, url), "image", json!({"data":data}))
}

pub fn picture_of(seed: &str, message: &str, data: &str) -> Value {
    let bytes = STANDARD.decode(data).unwrap();
    let name = &hex::encode(Sha256::digest(&bytes))[..32];
    json!({"op":"embed_picture","session":hash(seed),"channel":"general","message":message,
        "hash":name})
}

fn shown(url: &str) -> Value {
    json!([{"type":"link","url":url,"title":"<b>Title</b>","description":"Text",
        "provider":{"name":"One"}}])
}

fn with(mut request: Value, field: &str, to: Value) -> Value {
    request[field] = to;
    request
}

fn embeds(request: Value) -> Value {
    with(request, "with", json!(["embeds"]))
}

fn rows(db: &Database) -> Vec<Document> {
    let rows = db.collection::<Document>("message_embeds");
    let rows = rows.find(doc! {}).run();
    rows.checked().map(Checked::checked).collect()
}

fn roles(revision: i64, everyone: u64, bob: u64, rules: Value) -> Value {
    let mut request = moderators("owner", revision, &[BOB], bob, rules);
    request["roles"][0]["permissions"] = json!(everyone.to_string());
    request
}

/// Everyone may show cards, and two workers serve the community.
fn open(fixture: &Fixture) -> (Port, Port) {
    let mut port = community(fixture);
    let changed = port.send(roles(1, READ | SEND | EMBED, 0, json!([])));
    assert_eq!(changed["ok"], true, "{changed}");
    let mut other = Port::start(fixture);
    sign_in(&mut other, "-2");
    (port, other)
}

/// Neither asking for the link nor setting a card works, and nothing is stored.
#[track_caller]
fn refused(db: &Database, port: &mut Port, seed: &str, message: &str) {
    let before = rows(db);
    for (request, none) in [
        (wanted(seed, message), json!({"ok":true})),
        (card(seed, message, LINK), json!({"ok":true,"stored":false})),
    ] {
        let reply = port.send(request);
        assert!(
            reply == none || reply["error"] == "denied" || reply["error"] == "unauthorized",
            "{reply}"
        );
    }
    assert_eq!(rows(db), before);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_the_author_with_the_right_gets_a_card() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("bob", "general", "p1", LINK));
    sent(&mut port, say("ann", "general", "p2", LINK));
    sent(&mut port, say("bob", "general", "p3", "no link"));
    let rule = |allow: u64, deny: u64| {
        json!([{"type":"role","id":"mod","generation":null,"allow":allow.to_string(),
            "deny":deny.to_string()}])
    };
    let mut revision = 1;
    let mut set = |port: &mut Port, everyone: u64, bob: u64, rules: Value| {
        let changed = port.send(roles(revision, everyone, bob, rules));
        assert_eq!(changed["ok"], true, "{changed}");
        revision += 1;
    };
    for (n, (everyone, bob, rules, may)) in [
        (READ | SEND, EMBED, json!([]), true),
        (READ | SEND, 0, json!([]), false),
        (READ | SEND, 0, rule(EMBED, 0), true),
        (READ | SEND | EMBED, 0, rule(0, EMBED), false),
        // A card needs the right to post too, and the channel has to be visible.
        (READ | EMBED, 0, json!([]), false),
        (READ | SEND | EMBED, 0, rule(0, 1 << 10), false),
        (READ, 1 << 3, json!([]), true),
    ]
    .into_iter()
    .enumerate()
    {
        set(&mut port, everyone, bob, rules);
        if may {
            let reply = port.send(wanted("bob", "msg-1"));
            assert_eq!(reply, json!({"ok":true,"url":LINK}), "{n}");
        } else {
            refused(&db, &mut port, "bob", "msg-1");
            port.reject(wanted("bob", "msg-1"), "denied");
            port.reject(card("bob", "msg-1", LINK), "denied");
        }
    }

    // Not for the message of somebody else, one without a link or one that is not there.
    set(&mut port, READ | SEND | EMBED, 0, json!([]));
    for message in ["msg-2", "msg-3", "msg-99"] {
        refused(&db, &mut port, "bob", message);
    }
    refused(&db, &mut port, "owner", "msg-1");
    // Nor for a question, whose answers take its place.
    let question = port.send(poll_of("owner", "general", "q", LINK, &["a", "b"]));
    assert_eq!(question["message"]["id"], "msg-4", "{question}");
    refused(&db, &mut port, "owner", "msg-4");
    port.reject(
        with(wanted("bob", "msg-1"), "channel", json!("nowhere")),
        "denied",
    );
    // Only the link of the message, and only text that can be shown.
    for request in [
        card("bob", "msg-1", OTHER),
        card("bob", "msg-1", "https://one.example/A"),
    ] {
        assert_eq!(port.send(request), json!({"ok":true,"stored":false}));
    }
    for (field, value) in [
        ("url", json!("http://one.example/a")),
        ("url", json!("https://one.example/a b")),
        ("title", json!("")),
        ("title", json!("a\u{202e}b")),
        ("title", json!(" a")),
        ("title", json!("a".repeat(257))),
        ("description", json!("a\nb")),
        ("description", json!("a".repeat(513))),
        ("site", json!("a".repeat(101))),
        ("site", json!(null)),
    ] {
        port.reject(with(card("bob", "msg-1", LINK), field, value), "invalid");
    }
    let mut empty = card("bob", "msg-1", LINK);
    for field in ["title", "description", "site"] {
        empty.as_object_mut().unwrap().remove(field);
    }
    port.reject(empty, "invalid");
    assert_eq!(rows(&db).len(), 0);

    // While timed out, and after a kick.
    assert_eq!(
        port.send(apply_timeout("owner", BOB, 1, 600, "t"))["ok"],
        true
    );
    refused(&db, &mut port, "bob", "msg-1");
    assert_eq!(port.send(kick("owner", ANN, 1, "k"))["ok"], true);
    refused(&db, &mut port, "ann", "msg-2");
    assert_eq!(rows(&db).len(), 0);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_card_follows_its_message() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    sent(
        &mut port,
        say("ann", "general", "p1", &format!("See {LINK}.")),
    );
    let before = port.send(page("bob", "general"));
    let reply = port.send(card("ann", "msg-1", LINK));
    assert_eq!(reply, json!({"ok":true,"stored":true}));
    // A second answer of the site changes nothing.
    assert_eq!(port.send(wanted("ann", "msg-1")), json!({"ok":true}));
    let again = with(card("ann", "msg-1", LINK), "title", json!("Another"));
    assert_eq!(port.send(again), json!({"ok":true,"stored":false}));

    // Whoever asks for cards gets it, also after being away. It is no edit.
    let seen = other.send(embeds(page_since("bob-2", "general", "0")));
    for list in ["messages", "updated"] {
        assert_eq!(seen[list][0]["embeds"], shown(LINK), "{list}");
        assert!(seen[list][0].get("editedAt").is_none());
    }
    let mut plain = port.send(page("bob", "general"));
    assert_eq!(plain["change"], marker(&db, "general", 1));
    plain["change"] = before["change"].clone();
    assert_eq!(plain, before);

    // An edit around the link keeps the card, and another link removes it.
    sent(
        &mut port,
        edit("ann", "general", "msg-1", "e1", &format!("Look: {LINK}")),
    );
    let seen = port.send(embeds(page("bob", "general")));
    assert_eq!(seen["messages"][0]["embeds"], shown(LINK));
    sent(
        &mut port,
        edit("ann", "general", "msg-1", "e2", &format!("{OTHER} {LINK}")),
    );
    assert_eq!(rows(&db).len(), 0);
    let seen = port.send(embeds(page("bob", "general")));
    assert!(seen["messages"][0].get("embeds").is_none());
    assert_eq!(port.send(wanted("ann", "msg-1"))["url"], OTHER);
    assert_eq!(port.send(card("ann", "msg-1", LINK))["stored"], false);
    assert_eq!(port.send(card("ann", "msg-1", OTHER))["stored"], true);
    let seen = port.send(embeds(page("bob", "general")));
    assert_eq!(seen["messages"][0]["embeds"], shown(OTHER));

    // So does a link that is hidden now, and a deletion.
    sent(
        &mut port,
        edit("ann", "general", "msg-1", "e3", &format!("<{OTHER}>")),
    );
    assert_eq!(rows(&db).len(), 0);
    assert_eq!(port.send(wanted("ann", "msg-1")), json!({"ok":true}));
    sent(&mut port, edit("ann", "general", "msg-1", "e4", OTHER));
    assert_eq!(port.send(card("ann", "msg-1", OTHER))["stored"], true);
    let gone = port.send(delete("owner", "general", "msg-1", "d"));
    assert_eq!(gone["ok"], true, "{gone}");
    assert_eq!(rows(&db).len(), 0);
    refused(&db, &mut port, "ann", "msg-1");

    // Whoever loses the channel gets neither the page nor the card.
    sent(&mut port, say("ann", "general", "p2", LINK));
    assert_eq!(port.send(card("ann", "msg-2", LINK))["stored"], true);
    let hidden = json!([{"type":"role","id":"mod","generation":null,"allow":"0","deny":"1024"}]);
    let changed = port.send(roles(2, READ | SEND | EMBED, 0, hidden));
    assert_eq!(changed["ok"], true, "{changed}");
    port.reject(embeds(page("bob", "general")), "denied");
    let seen = port.send(embeds(page("ann", "general")));
    assert_eq!(seen["messages"][0]["embeds"], shown(LINK));
}

/// A message can have both. The name of a sticker is no text, so it has no link.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_message_has_a_card_and_stickers() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, _) = open(&fixture);
    let words = json!({"name":LINK,"tags":"cat","description":null});
    let add = stickers::add("owner", words, &custom_emoji::still("1"), "add-1");
    let id = stickers::added(&mut port, add);
    let stuck = json!([{"id":id,"name":LINK}]);
    sent(&mut port, message_stickers::send("ann", "p1", LINK, &[&id]));
    assert_eq!(port.send(wanted("ann", "msg-1"))["url"], LINK);
    assert_eq!(port.send(card("ann", "msg-1", LINK))["stored"], true);
    let both = |request| with(request, "with", json!(["stickers", "embeds"]));
    let around = json!({"op":"message_window","session":hash("bob"),"channel":"general",
        "from":{"around":"msg-1"},"limit":50});
    for request in [page("bob", "general"), around] {
        let seen = port.send(both(request));
        let message = &seen["messages"][0];
        assert_eq!(message["content"], LINK, "{seen}");
        assert_eq!(message["stickers"], stuck);
        assert_eq!(message["embeds"], shown(LINK));
    }
    // Pins and results of a search have the stickers, and no cards yet.
    let pin = json!({"op":"pin","session":hash("owner"),"channel":"general","message":"msg-1",
        "pinned":true});
    assert_eq!(port.send(pin)["ok"], true);
    let pins = json!({"op":"pins","session":hash("bob"),"channel":"general","stickers":true});
    let search = json!({"op":"search","session":hash("bob"),"content":"example",
        "stickers":true});
    for (list, place) in [(pins, "/pins/0/message"), (search, "/messages/0")] {
        let list = port.send(list);
        let message = list.pointer(place).unwrap();
        assert_eq!(message["content"], LINK, "{list}");
        assert_eq!(message["stickers"], stuck);
        assert!(message.get("embeds").is_none());
    }

    // An edit that leaves only the sticker takes the card away, also when the name
    // that stands in for the text looks like the same link.
    let alone = edit("ann", "general", "msg-1", "e1", "");
    let alone = sent(&mut port, with(alone, "stickers", json!(true)));
    assert_eq!(
        (&alone["content"], &alone["stickers"]),
        (&json!(""), &stuck)
    );
    assert_eq!(rows(&db).len(), 0);
    refused(&db, &mut port, "ann", "msg-1");
    // Neither has one that never had a text.
    sent(&mut port, message_stickers::send("ann", "p2", "", &[&id]));
    refused(&db, &mut port, "ann", "msg-2");

    // A deletion takes both.
    sent(&mut port, edit("ann", "general", "msg-1", "e2", LINK));
    assert_eq!(port.send(card("ann", "msg-1", LINK))["stored"], true);
    let gone = port.send(delete("owner", "general", "msg-1", "d"));
    assert_eq!(gone["ok"], true, "{gone}");
    assert_eq!(rows(&db).len(), 0);
    assert_eq!(custom_emoji::count(&db, "message_stickers", doc! {}), 1);
}

/// An edit, a deletion or the loss of a right that comes between the check and the
/// write of a card, and a card that comes between those of an edit or deletion.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn no_card_comes_back_after_a_change() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    let post = |port: &mut Port, n: i64| {
        // More than ten posts in ten seconds on a fast machine.
        backdate(&db);
        sent(port, say("ann", "general", &format!("p{n}"), LINK));
        forget_limits(&db);
        format!("msg-{n}")
    };
    let change = |id: &str, n: i64| {
        if n % 2 == 0 {
            edit("ann-2", "general", id, &format!("c{n}"), "no link")
        } else {
            delete("ann-2", "general", id, &format!("c{n}"))
        }
    };
    for n in 1..=2 {
        let id = post(&mut port, n);
        let mut waiting = while_reading(&fixture, "message_embeds", (&mut port, &mut other));
        let late = waiting(card("ann", &id, LINK), change(&id, n));
        assert_eq!(late, json!({"ok":true,"stored":false}), "{n}");
        assert_eq!(rows(&db).len(), 0, "{n}");
    }
    for n in 3..=4 {
        let id = post(&mut port, n);
        let mut waiting = while_reading(&fixture, "messages", (&mut other, &mut port));
        let reply = waiting(change(&id, n), card("ann", &id, LINK));
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(rows(&db).len(), 0, "{n}");
    }
    // Both at once, without a pause that decides who is first.
    for n in 5..=16 {
        let id = post(&mut port, n);
        thread::scope(|scope| {
            let port = &mut port;
            let set = scope.spawn(|| port.send(card("ann", &id, LINK)));
            let changed = other.send(change(&id, n));
            assert_eq!(changed["ok"], true, "{changed}");
            assert_eq!(set.join().unwrap()["ok"], true);
        });
        assert_eq!(rows(&db).len(), 0, "{n}");
    }
    let id = post(&mut port, 17);
    let mut waiting = while_reading(&fixture, "message_embeds", (&mut port, &mut other));
    let late = waiting(card("ann", &id, LINK), roles_of("owner-2", 2, READ | SEND));
    assert_eq!(late["error"], "denied", "{late}");
    assert_eq!(rows(&db).len(), 0);
    drop(waiting);

    // So do a hidden channel, a timeout and a kick, in this order because each
    // leaves less to the author.
    let hidden = json!([{"type":"role","id":"everyone","generation":null,"allow":"0",
        "deny":"1024"}]);
    let hide = with(
        roles(4, READ | SEND | EMBED, 0, hidden),
        "session",
        json!(hash("owner-2")),
    );
    for (n, change) in [
        (18, hide),
        (19, apply_timeout("owner-2", ANN, 1, 600, "t")),
        (20, kick("owner-2", ANN, 1, "k")),
    ] {
        if n < 20 {
            let open = roles_of("owner", n * 2 - 33, READ | SEND | EMBED);
            assert_eq!(port.send(open)["ok"], true);
        } else {
            let ended = json!({"op":"remove_timeout","session":hash("owner"),"target":ANN,
                "target_generation":1,"request_id":"r"});
            assert_eq!(port.send(ended)["ok"], true);
        }
        let id = post(&mut port, n);
        let mut waiting = while_reading(&fixture, "message_embeds", (&mut port, &mut other));
        let late = waiting(card("ann", &id, LINK), change);
        assert_eq!(late["ok"], false, "{n}: {late}");
        assert_eq!(rows(&db).len(), 0, "{n}");
    }
}

fn roles_of(seed: &str, revision: i64, everyone: u64) -> Value {
    with(
        roles(revision, everyone, 0, json!([])),
        "session",
        json!(hash(seed)),
    )
}

/// An older worker edits and deletes without removing the card. A row that no
/// worker writes is not shown either, and closes nothing.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_card_that_was_left_behind_is_not_shown() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it restores and damages rows by hand");
    let db = fixture.database();
    let (mut port, _other) = open(&fixture);
    let collection = db.collection::<Document>("message_embeds");
    for n in 1..=2 {
        sent(&mut port, say("ann", "general", &format!("p{n}"), LINK));
        let set = pictured("ann", &format!("msg-{n}"), LINK, &picture());
        assert_eq!(port.send(set)["stored"], true);
    }
    let kept = rows(&db);
    sent(&mut port, edit("ann", "general", "msg-1", "e", OTHER));
    let gone = port.send(delete("ann", "general", "msg-2", "d"));
    assert_eq!(gone["ok"], true, "{gone}");
    collection.insert_many(&kept).run().checked();
    let report = || {
        let output = command(&fixture).arg("--verify").output().unwrap();
        String::from_utf8(output.stdout).unwrap()
    };
    let note =
        "Note message_embeds: cards that an older worker left when it deleted their message: 1";
    assert!(report().contains(note), "{}", report());
    let seen = port.send(embeds(page("bob", "general")));
    assert_eq!(seen["messages"].as_array().unwrap().len(), 1);
    assert!(seen["messages"][0].get("embeds").is_none());
    for message in ["msg-1", "msg-2"] {
        port.reject(picture_of("bob", message, &picture()), "not_found");
    }
    // The new link still gets its card.
    assert_eq!(port.send(wanted("ann", "msg-1"))["url"], OTHER);
    assert_eq!(port.send(card("ann", "msg-1", OTHER))["stored"], true);
    assert_eq!(
        port.send(embeds(page("bob", "general")))["messages"][0]["embeds"],
        shown(OTHER)
    );

    let first = doc! {"_id.seq":1_i64};
    for damage in [
        doc! {"title":"a\nb"},
        doc! {"title":1},
        doc! {"more":1},
        doc! {"url":LINK},
    ] {
        let good = collection.find_one(first.clone()).run().checked().unwrap();
        let broken = collection.update_one(first.clone(), doc! {"$set":&damage});
        assert_eq!(broken.run().checked().modified_count, 1);
        let seen = port.send(embeds(page("bob", "general")));
        assert_eq!(seen["ok"], true, "{seen}");
        assert!(seen["messages"][0].get("embeds").is_none(), "{damage}");
        if !damage.contains_key("url") {
            let unreadable = "PROBLEM message_embeds: rows that the worker cannot read: 1";
            assert!(report().contains(unreadable), "{damage}");
        }
        collection.replace_one(first.clone(), good).run().checked();
    }
    db.collection::<Document>("messages")
        .delete_one(doc! {"_id.seq":2_i64})
        .run()
        .checked();
    let problem = "PROBLEM message_embeds: cards of a message that is gone: 1";
    assert!(report().contains(problem), "{}", report());
}

/// The picture is open to whoever can read the message, as long as it has this card.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_picture_follows_its_card_and_the_channel() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it damages a picture by hand");
    let db = fixture.database();
    let (mut port, mut other) = open(&fixture);
    sent(&mut port, say("ann", "general", "p1", LINK));
    let refuse = |port: &mut Port, data: String| {
        port.reject(pictured("ann", "msg-1", LINK, &data), "invalid");
    };
    let bytes = |size: usize| {
        let mut bytes = STANDARD.decode(png(128, 128)).unwrap();
        bytes.resize(size, 0);
        STANDARD.encode(bytes)
    };
    for data in [
        String::new(),
        "not base64".into(),
        STANDARD.encode("GIF89a"),
        png(129, 1),
        png(1, 129),
        png(0, 1),
        bytes(70 * 1024 + 1),
        bytes(200 * 1024),
    ] {
        refuse(&mut port, data);
    }
    assert_eq!(rows(&db).len(), 0);
    let largest = bytes(70 * 1024);
    let set = port.send(pictured("ann", "msg-1", LINK, &largest));
    assert_eq!(set["stored"], true, "{set}");

    // A page names it and holds nothing of it.
    let seen = other.send(embeds(page("bob-2", "general")));
    let of = |data: &str| picture_of("bob", "msg-1", data);
    let name = of(&largest)["hash"].clone();
    let thumbnail = json!({"hash":name,"width":128,"height":128});
    assert_eq!(seen["messages"][0]["embeds"][0]["thumbnail"], thumbnail);
    assert!(seen.to_string().len() < 2_000);
    let whole = json!({"ok":true,"type":"image/png","data":largest});
    assert_eq!(port.send(of(&largest)), whole);
    for wrong in [
        of(&picture()),
        with(of(&largest), "message", json!("msg-2")),
    ] {
        port.reject(wrong, "not_found");
    }
    port.reject(with(of(&largest), "hash", json!("../x")), "invalid");
    port.reject(
        with(of(&largest), "session", json!(hash("nobody"))),
        "unauthorized",
    );

    // One that differs from its hash is not shown, and --verify says so.
    let collection = db.collection::<Document>("message_embeds");
    let good = rows(&db).remove(0);
    let other_bytes = Binary {
        subtype: BinarySubtype::Generic,
        bytes: STANDARD.decode(picture()).unwrap(),
    };
    let damage = doc! {"$set":{"image.data":other_bytes}};
    collection.update_one(doc! {}, damage).run().checked();
    port.reject(of(&largest), "not_found");
    let report = command(&fixture).arg("--verify").output().unwrap();
    let report = String::from_utf8(report.stdout).unwrap();
    assert!(report.contains("PROBLEM message_embeds: rows that the worker cannot read: 1"));
    collection.replace_one(doc! {}, good).run().checked();

    // Hidden, and open again. While timed out a member still reads.
    let rights = |revision, deny: &str| {
        let rule = json!([{"type":"role","id":"mod","generation":null,"allow":"0","deny":deny}]);
        roles(revision, READ | SEND | EMBED, 0, rule)
    };
    assert_eq!(port.send(rights(2, "1024"))["ok"], true);
    port.reject(of(&largest), "denied");
    other.reject(picture_of("bob-2", "msg-1", &largest), "denied");
    assert_eq!(port.send(rights(3, "0"))["ok"], true);
    assert_eq!(
        port.send(apply_timeout("owner", BOB, 1, 600, "t"))["ok"],
        true
    );
    assert_eq!(port.send(of(&largest)), whole);

    // Another card, a deletion and a kick close it.
    sent(&mut port, edit("ann", "general", "msg-1", "e", OTHER));
    port.reject(of(&largest), "not_found");
    assert_eq!(
        port.send(pictured("ann", "msg-1", OTHER, &picture()))["stored"],
        true
    );
    port.reject(of(&largest), "not_found");
    assert_eq!(port.send(of(&picture()))["ok"], true);
    sent(&mut port, say("ann", "general", "p2", LINK));
    assert_eq!(
        port.send(pictured("ann", "msg-2", LINK, &picture()))["stored"],
        true
    );
    let gone = port.send(delete("ann", "general", "msg-1", "d"));
    assert_eq!(gone["ok"], true, "{gone}");
    port.reject(of(&picture()), "not_found");
    assert_eq!(port.send(kick("owner", BOB, 1, "k"))["ok"], true);
    let kicked = port.send(picture_of("bob", "msg-2", &picture()));
    assert_eq!(kicked["error"], "unauthorized", "{kicked}");
}
