//! Stickers in messages: posts, pages, edits, deletions, races and old workers.
use super::{
    automod::{save, words},
    custom_emoji::{count, still, verified},
    message_actions::{community, delete, page, repeated, row, say, sent, sign_in},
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

    // Whoever does not ask reads names, and no field that it does not know.
    let plain = port.send(page("owner", "general"))["messages"].clone();
    assert_eq!(plain[0]["content"], ":Retro cat: :Dog:");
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
    let mut lost = all[0].clone();
    lost.get_document_mut("_id").unwrap().insert("seq", 9_i64);
    rows.insert_one(lost).run().checked();
    let gone = "PROBLEM message_stickers: stickers of a message that is gone: 1";
    verified(&fixture, 1, gone);
}
