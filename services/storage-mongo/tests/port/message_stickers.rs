//! Stickers in messages: posts, pages, edits, deletions, races and old workers.
use super::{
    automod::{save, words},
    custom_emoji::{count, still, verified},
    message_actions::{
        community, delete, edit, page, page_since, repeated, reply, row, say, sent, sign_in,
    },
    stickers::{add, added, cat, remove, update},
    *,
};

fn with(mut request: Value, field: &str, to: Value) -> Value {
    request[field] = to;
    request
}

pub fn send(seed: &str, name: &str, content: &str, stickers: &[&str]) -> Value {
    with(
        say(seed, "general", name, content),
        "stickers",
        json!(stickers),
    )
}

fn item(id: &str, name: &str) -> Value {
    json!({"id":id,"name":name})
}

/// The messages of "general", with their stickers.
#[track_caller]
fn seen(port: &mut Port, seed: &str) -> Vec<Value> {
    let page = port.send(with(page(seed, "general"), "with", json!(["stickers"])));
    assert_eq!(page["ok"], true, "{page}");
    page["messages"].as_array().unwrap().clone()
}

/// A community with two stickers of the owner, who posts as "owner".
fn open(fixture: &Fixture) -> (Port, [String; 2]) {
    let mut port = community(fixture);
    let one = added(&mut port, add("owner", cat(), &still("1"), "add-1"));
    let words = json!({"name":"Dog","tags":"dog","description":null});
    let two = added(&mut port, add("owner", words, &still("2"), "add-2"));
    (port, [one, two])
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_message_has_up_to_three_stickers_and_is_posted_once() {
    let fixture = Fixture::create();
    let (mut port, [one, two]) = open(&fixture);
    let both = json!([item(&one, "Retro cat"), item(&two, "Dog")]);

    // Alone, and with a text.
    let alone = send("bob", "p1", "", &[&one, &two]);
    let message = sent(&mut port, alone.clone());
    assert_eq!(
        (&message["content"], &message["stickers"]),
        (&json!(""), &both)
    );
    let stored = row(&fixture.database(), "general", 1);
    assert_eq!(stored.get_str("content"), Ok(":Retro cat: :Dog:"));
    let text = send("bob", "p2", "Look", &[&two]);
    let message = sent(&mut port, text.clone());
    assert_eq!(message["content"], "Look");
    assert_eq!(message["stickers"], json!([item(&two, "Dog")]));

    // The same nonce again, and with something else.
    assert_eq!(
        repeated(&mut port, alone.clone())["message"]["stickers"],
        both
    );
    for other in [
        send("bob", "p1", "", &[&two, &one]),
        send("bob", "p1", "", &[&one]),
        send("bob", "p1", "Look", &[&one, &two]),
        send("bob", "p2", "Look", &[]),
        say("bob", "general", "p1", ":Retro cat: :Dog:"),
    ] {
        port.reject(other, "conflict");
    }
    // A plain post does not become one with a sticker.
    sent(&mut port, say("bob", "general", "p3", "Plain"));
    port.reject(send("bob", "p3", "Plain", &[&one]), "conflict");

    for bad in [
        send("bob", "p4", "", &[]),
        send("bob", "p4", "", &["1"]),
        send("bob", "p4", "", &[&one, "1"]),
        send("bob", "p4", "", &[&one, &one]),
        send("bob", "p4", "", &[&one, &two, "3", "4"]),
        send("bob", "p4", " ", &[&one]),
    ] {
        port.reject(bad, "invalid");
    }
    assert_eq!(count(&fixture.database(), "message_stickers", doc! {}), 2);

    // A renamed or removed sticker leaves the messages and their requests alone.
    let words = json!({"name":"Cow","tags":"cow","description":null});
    let renamed = update("owner", &one, cat(), words, "s-1");
    assert_eq!(port.send(renamed)["ok"], true);
    assert_eq!(port.send(remove("owner", &two, "s-2"))["ok"], true);
    port.reject(send("bob", "p4", "", &[&two]), "invalid");
    assert_eq!(
        repeated(&mut port, alone.clone())["message"]["stickers"],
        both
    );
    assert_eq!(seen(&mut port, "owner")[0]["stickers"], both);

    // Whoever does not ask reads names, and no field that it does not know.
    let plain = port.send(page("owner", "general"))["messages"].clone();
    assert_eq!(plain[0]["content"], ":Retro cat: :Dog:");
    assert!(plain[0].get("stickers").is_none(), "{plain}");
    assert_eq!(port.send(history("owner"))["messages"][0], plain[0]);

    // A deletion takes the row, and the nonce does not bring it back.
    sent_deletion(&mut port, "msg-1");
    assert_eq!(count(&fixture.database(), "message_stickers", doc! {}), 1);
    port.reject(alone, "not_found");
}

#[track_caller]
fn sent_deletion(port: &mut Port, message: &str) {
    let gone = port.send(delete("bob", "general", message, "gone"));
    assert_eq!(gone["ok"], true, "{gone}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn every_list_shows_stickers_to_whoever_asks() {
    let fixture = Fixture::create();
    let (mut port, [one, _]) = open(&fixture);
    let cat = json!([item(&one, "Retro cat")]);
    sent(&mut port, send("bob", "p1", "", &[&one]));
    let since = port.send(page("owner", "general"))["change"].clone();
    let answer = with(
        reply("bob", "general", "p2", "", "msg-1"),
        "stickers",
        json!([one]),
    );
    let answer = with(answer, "mentionAuthor", json!(true));
    assert_eq!(sent(&mut port, answer)["replyTo"], "msg-1");
    let pin = json!({"op":"pin","session":hash("owner"),"channel":"general","message":"msg-1",
        "pinned":true});
    assert_eq!(port.send(pin)["ok"], true);

    // Each list with and without the question.
    let owner = |op: &str| json!({"op":op,"session":hash("owner")});
    let pins = with(owner("pins"), "channel", json!("general"));
    let search = with(owner("search"), "content", json!("retro"));
    for (list, place) in [(pins, "/pins/0/message"), (search, "/messages/1")] {
        let plain = port.send(list.clone());
        let plain = plain.pointer(place).unwrap();
        assert_eq!(plain["content"], ":Retro cat:", "{plain}");
        assert!(plain.get("stickers").is_none());
        let shown = port.send(with(list, "stickers", json!(true)));
        let shown = shown.pointer(place).unwrap();
        assert_eq!((&shown["content"], &shown["stickers"]), (&json!(""), &cat));
    }
    // What changed since the client read last, which is the pinned message.
    let since = page_since("owner", "general", since.as_str().unwrap());
    let changed = port.send(with(since, "with", json!(["stickers"])));
    assert_eq!(changed["updated"][0]["stickers"], cat);
    assert_eq!(changed["updated"][0]["content"], "");

    let discord = discord_history::page("owner", COMMUNITY, "general", 2);
    let plain = port.send(discord.clone())["messages"].clone();
    assert_eq!(plain[1]["content"], ":Retro cat:");
    assert!(plain[1].get("sticker_items").is_none());
    let shown = port.send(with(discord, "stickers", json!(true)))["messages"].clone();
    for message in shown.as_array().unwrap() {
        assert_eq!(message["content"], "");
        let items = json!([{"id":one,"name":"Retro cat","format_type":1}]);
        assert_eq!(message["sticker_items"], items);
    }
    assert_eq!(shown[0]["type"], 19);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_edit_changes_the_text_and_never_the_stickers() {
    let fixture = Fixture::create();
    let (mut port, [one, _]) = open(&fixture);
    let cat = json!([item(&one, "Retro cat")]);
    sent(&mut port, send("bob", "p1", "", &[&one]));
    let knows = |name: &str, content: &str| {
        let request = edit("bob", "general", "msg-1", name, content);
        with(request, "stickers", json!(true))
    };
    for (name, content) in [("e1", "Look"), ("e2", "")] {
        let message = sent(&mut port, knows(name, content));
        assert_eq!(
            (&message["content"], &message["stickers"]),
            (&json!(content), &cat)
        );
        assert_eq!(seen(&mut port, "owner")[0], message);
    }
    assert_eq!(
        repeated(&mut port, knows("e2", ""))["message"]["stickers"],
        cat
    );
    // Someone who does not know them cannot leave nothing, and gets no new field.
    let blind = |name: &str, content: &str| edit("bob", "general", "msg-1", name, content);
    port.reject(blind("e3", ""), "invalid");
    let message = sent(&mut port, blind("e3", "Here"));
    assert!(message.get("stickers").is_none(), "{message}");
    assert_eq!(seen(&mut port, "owner")[0]["stickers"], cat);
    // The first post is still known by its nonce.
    // Its answer has the text that was sent, for a gateway that did not ask.
    let message = repeated(&mut port, send("bob", "p1", "", &[&one]));
    assert_eq!(message["message"]["content"], "");
    let mut now = send("bob", "p1", "", &[&one]);
    now["current"] = json!(true);
    let message = repeated(&mut port, now)["message"].clone();
    assert_eq!(
        (&message["content"], &message["stickers"]),
        (&json!("Here"), &cat)
    );
    sent(&mut port, say("bob", "general", "p2", "Plain"));
    let empty = edit("bob", "general", "msg-2", "e4", "");
    port.reject(with(empty, "stickers", json!(true)), "invalid");
    // `--verify` at the end compares the last edit with what is stored.
    assert_eq!(sent(&mut port, knows("e5", ""))["content"], "");
}

/// A name is no text of the author, so it mentions nobody and breaks no rule.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_name_of_a_sticker_is_not_what_its_sender_wrote() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let db = fixture.database();
    let words_of = json!({"name":"@everyone raid","tags":"a","description":null});
    let id = added(&mut port, add("owner", words_of, &still("1"), "1"));
    let rules = save("owner", 0, "rules", json!([words(&["raid"])]));
    assert_eq!(port.send(rules)["ok"], true);
    sent(&mut port, send("owner", "p1", "", &[&id]));
    assert_eq!(count(&db, "message_mentions", doc! {}), 0);
    sent(&mut port, send("bob", "p2", "", &[&id]));
    port.reject(send("bob", "p3", "A raid", &[&id]), "blocked");
    // Neither when an edit leaves only the sticker.
    for (name, content) in [("e1", "Look"), ("e2", "")] {
        let request = edit("bob", "general", "msg-2", name, content);
        let message = sent(&mut port, with(request, "stickers", json!(true)));
        assert_eq!(message["content"], content);
    }
    // A text beside it mentions as always.
    sent(&mut port, send("owner", "p4", "@everyone", &[&id]));
    assert_eq!(count(&db, "message_mentions", doc! {}), 1);
}

/// A removal commits after the post has found the sticker.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_sticker_that_is_removed_meanwhile_is_not_sent() {
    let fixture = Fixture::create();
    let (mut port, [one, _]) = open(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    let post = send("bob", "p1", "", &[&one]);
    let gone = || {
        let reply = other.send(remove("owner-2", &one, "gone"));
        assert_eq!(reply["ok"], true, "{reply}");
    };
    let reply = invites::during(
        &fixture,
        "find",
        "community_stickers",
        &mut port,
        post,
        gone,
    );
    assert_eq!(reply["error"], "invalid", "{reply}");
    assert_eq!(count(&fixture.database(), "messages", doc! {}), 0);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn damaged_and_left_behind_stickers_are_found() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes rows by hand");
    let (mut port, [one, _]) = open(&fixture);
    let db = fixture.database();
    for name in ["p1", "p2"] {
        sent(&mut port, send("bob", name, "", &[&one]));
    }
    verified(&fixture, 0, "No problems found.");
    let rows = db.collection::<Document>("message_stickers");
    let all: Vec<_> = rows.find(doc! {}).run().checked().collect();
    let all: Vec<_> = all.into_iter().map(Checked::checked).collect();
    let id = one.parse::<i64>().unwrap();
    for (items, problem) in [
        (vec![], "rows that the worker cannot read: 1"),
        (
            vec![doc! {"id":id,"name":"a"}],
            "rows that the worker cannot read: 1",
        ),
        (
            vec![doc! {"id":5_i64,"name":"Cat"}],
            "messages with a sticker that nobody added: 1",
        ),
    ] {
        let place = doc! {"_id.seq":1_i64};
        let change = doc! {"$set":{"items":items}};
        rows.update_one(place.clone(), change).run().checked();
        verified(&fixture, 1, &format!("PROBLEM message_stickers: {problem}"));
        rows.replace_one(place, &all[0]).run().checked();
    }
    // As an older worker deletes a message, and then as nobody does.
    sent_deletion(&mut port, "msg-1");
    rows.insert_one(&all[0]).run().checked();
    let left = "stickers that an older worker left when it deleted their message: 1";
    verified(&fixture, 0, left);
    assert_eq!(seen(&mut port, "owner").len(), 1);
    let mut lost = all[0].clone();
    lost.get_document_mut("_id").unwrap().insert("seq", 9_i64);
    rows.insert_one(lost).run().checked();
    let gone = "PROBLEM message_stickers: stickers of a message that is gone: 1";
    verified(&fixture, 1, gone);
}

/// With `INTERCORD_TEST_WORKER_BEFORE_STICKERS` a worker from before them serves
/// the same channel.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_worker_from_before_stickers_serves_the_channel() {
    let fixture = Fixture::create();
    let (mut port, [one, _]) = open(&fixture);
    for name in ["p1", "p2"] {
        sent(&mut port, send("bob", name, "", &[&one]));
    }
    let banner = community_banner::set("owner", None, Some("one"), "banner");
    assert_eq!(port.send(banner)["changed"], true);
    let binary = std::env::var_os("INTERCORD_TEST_WORKER_BEFORE_STICKERS");
    println!("older worker: {}", binary.is_some());
    let Some(binary) = binary else { return };
    let mut cmd = std::process::Command::new(binary);
    fixture.configure(&mut cmd);
    let mut old = Port::spawn(cmd);
    let ping = old.send(json!({"op":"ping"}));
    assert!(ping.get("messageStickers").is_none() && ping.get("stickers").is_none());
    sign_in(&mut old, "-3");
    old.reject(send("bob-3", "p3", "", &[&one]), "invalid");
    let asks = with(page("bob-3", "general"), "with", json!(["stickers"]));
    old.reject(asks, "invalid");
    for request in [
        &history as &dyn Fn(&str) -> Value,
        &|seed| history_page(seed, None),
        &|seed| page(seed, "general"),
        &|seed| discord_history::page(seed, COMMUNITY, "general", 2),
        &|seed| json!({"op":"search","session":hash(seed),"content":"retro"}),
        &|seed| json!({"op":"directory","session":hash(seed)}),
        &|seed| discord_guild::request(seed, COMMUNITY),
    ] {
        let theirs = old.send(request("bob-3"));
        assert_eq!(theirs["ok"], true, "{theirs}");
        assert_eq!(theirs, port.send(request("bob")));
    }
    // It edits one message and deletes the other. The stickers of both stay.
    sent(&mut old, edit("bob-3", "general", "msg-1", "e", "Changed"));
    let gone = old.send(delete("bob-3", "general", "msg-2", "d"));
    assert_eq!(gone["ok"], true, "{gone}");
    let left = seen(&mut port, "bob");
    assert_eq!(left.len(), 1);
    assert_eq!(left[0]["content"], "Changed");
    assert_eq!(left[0]["stickers"], json!([item(&one, "Retro cat")]));
    let note = "stickers that an older worker left when it deleted their message: 1";
    verified(&fixture, 0, note);
}
