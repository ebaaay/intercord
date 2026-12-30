//! Replying to, editing and deleting messages, and catching up on it.
use super::*;
use std::{
    collections::BTreeMap,
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

pub const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
pub const ANN: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
pub const BOB: &str = "m_ccccccccccccccccccccccccccccccccccccccccccc";

/// The nonce that goes by this name in a test. No name, no nonce.
pub fn named(name: &str) -> String {
    static KNOWN: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());
    if name.is_empty() {
        return String::new();
    }
    let mut known = KNOWN.lock().unwrap();
    known
        .entry(name.to_owned())
        .or_insert_with(test_nonce)
        .clone()
}

pub fn say(seed: &str, channel: &str, name: &str, content: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":channel,"nonce":named(name),"content":content})
}

pub fn reply(seed: &str, channel: &str, name: &str, content: &str, parent: &str) -> Value {
    let mut body = say(seed, channel, name, content);
    body["replyTo"] = json!(parent);
    body
}

pub fn edit(seed: &str, channel: &str, message: &str, name: &str, content: &str) -> Value {
    json!({"op":"message_edit","session":hash(seed),"channel":channel,"message":message,
        "nonce":named(name),"content":content})
}

pub fn delete(seed: &str, channel: &str, message: &str, name: &str) -> Value {
    json!({"op":"message_delete","session":hash(seed),"channel":channel,"message":message,
        "nonce":named(name)})
}

pub fn page(seed: &str, channel: &str) -> Value {
    json!({"op":"message_page","session":hash(seed),"channel":channel})
}

/// The marker of one change, as the worker gives it to a client.
pub fn marker(db: &Database, channel: &str, change: i64) -> String {
    let mut id = key();
    id.insert("channel", channel);
    id.insert("change", change);
    let changes = db.collection::<Document>("message_changes");
    let row = changes.find_one(doc! {"_id":id}).run().checked().unwrap();
    format!("{change}.{}", row.get_object_id("mark").unwrap())
}

pub fn page_since(seed: &str, channel: &str, since: impl Into<String>) -> Value {
    let mut body = page(seed, channel);
    body["since"] = json!(since.into());
    body
}

pub fn sign_in(port: &mut Port, tag: &str) {
    for (member, name) in [(OWNER, "owner"), (ANN, "ann"), (BOB, "bob")] {
        let reply = port.send(proof(member, &format!("{name}{tag}"), None));
        assert_eq!(reply["active"], true, "{reply}");
    }
}

/// Three members and the channels "general", "other" and "slow".
pub fn community(fixture: &Fixture) -> Port {
    let mut port = Port::start(fixture);
    for (member, seed) in [(OWNER, "owner"), (ANN, "ann"), (BOB, "bob")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let channels = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"other","name":"other","type":"text","position":1},
        {"id":"slow","name":"slow","type":"text","position":2,"slowmode":3600}
    ]);
    assert_eq!(
        port.send(replace_channels("owner", 0, channels))["ok"],
        true
    );
    port
}

/// Everyone may post. `mods` also have a role with these permissions.
pub fn moderators(
    seed: &str,
    revision: i64,
    mods: &[&str],
    permissions: u64,
    general: Value,
) -> Value {
    let assignments: Vec<_> = mods
        .iter()
        .map(|member| json!({"member":member,"generation":1,"roleIds":["mod"]}))
        .collect();
    json!({"op":"replace_roles","session":hash(seed),"revision":revision,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
                "permissions":"68608"},
            {"id":"mod","name":"Mod","position":1,"color":null,"hoist":false,
                "permissions":permissions.to_string()}],
        "assignments":assignments,
        "channels":[{"id":"general","overwrites":general}, {"id":"other","overwrites":[]},
            {"id":"slow","overwrites":[]}]})
}

#[track_caller]
pub fn sent(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["replay"], false, "{reply}");
    reply["message"].clone()
}

#[track_caller]
pub fn repeated(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["replay"], true, "{reply}");
    reply
}

pub fn ids(messages: &Value) -> Vec<&str> {
    let messages = messages.as_array().unwrap().iter();
    messages.map(|m| m["id"].as_str().unwrap()).collect()
}

pub fn row(db: &Database, channel: &str, seq: i64) -> Document {
    let mut id = key();
    id.insert("channel", channel);
    id.insert("seq", seq);
    db.collection::<Document>("messages")
        .find_one(doc! {"_id":id})
        .run()
        .checked()
        .unwrap()
}

pub fn deletions(db: &Database) -> Vec<Document> {
    db.collection::<Document>("audit")
        .find(doc! {"event":"message_deleted"})
        .run()
        .checked()
        .map(Checked::checked)
        .collect()
}

/// Move everything a member did in every channel into the past.
pub fn forget_limits(db: &Database) {
    db.collection::<Document>("message_limits")
        .delete_many(doc! {})
        .run()
        .checked();
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn authors_edit_and_delete_their_own_messages() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");

    let first = sent(&mut port, say("ann", "general", "p1", "first draft"));
    assert_eq!(first["id"], "msg-1");
    assert!(first.get("editedAt").is_none());
    sent(&mut port, say("ann", "general", "p2", "secret text"));

    // An edit changes the text and says so. The other worker sees it at once.
    let edited = sent(&mut port, edit("ann", "general", "msg-1", "e1", "second"));
    assert_eq!(edited["content"], "second");
    assert_eq!(edited["createdAt"], first["createdAt"]);
    assert!(edited["editedAt"].as_str() >= first["createdAt"].as_str());
    let seen = other.send(page("bob-2", "general"));
    assert_eq!(seen["messages"][0], edited);

    // Nobody else may edit it, not even the owner.
    for seed in ["bob", "owner"] {
        port.reject(edit(seed, "general", "msg-1", "e1", "forged"), "denied");
    }

    // A repeated request writes nothing, also through the other worker. A late
    // copy of an old edit does not undo a newer one.
    let repeat = edit("ann-2", "general", "msg-1", "e1", "second");
    assert_eq!(repeated(&mut other, repeat.clone())["message"], edited);
    let third = sent(&mut port, edit("ann", "general", "msg-1", "e2", "third"));
    assert_eq!(repeated(&mut other, repeat)["message"], third);
    // The post's own retry returns the current text as well, if the gateway asks
    // for it. An older one expects what it sent, and no new field.
    let mut post = say("ann", "general", "p1", "first draft");
    assert_eq!(repeated(&mut port, post.clone())["message"], first);
    post["current"] = json!(true);
    assert_eq!(repeated(&mut port, post)["message"], third);

    // One nonce is one request, whatever its kind.
    for request in [
        edit("ann", "general", "msg-1", "e1", "changed"),
        edit("ann", "general", "msg-2", "e1", "second"),
        edit("ann", "general", "msg-1", "p1", "first draft"),
        delete("ann", "general", "msg-1", "e1"),
        delete("ann", "general", "msg-1", "p1"),
        say("ann", "general", "e1", "second"),
        say("ann", "general", "p1", "third"),
    ] {
        port.reject(request, "conflict");
    }

    for bad in [
        edit("ann", "general", "msg-1", "x1", " \n"),
        edit("ann", "general", "msg-1", "x1", ""),
        edit("ann", "general", "msg-1", "x1", &"x".repeat(2001)),
        edit("ann", "general", "msg-1", "x1", "a\u{0}b"),
        edit("ann", "general", "msg-01", "x1", "text"),
        edit("ann", "general", "msg-0", "x1", "text"),
        edit("ann", "general", "msg-+1", "x1", "text"),
        edit("ann", "general", "1", "x1", "text"),
        edit("ann", "general", "msg-9223372036854775808", "x1", "text"),
        edit("ann", "general", "msg-1", "", "text"),
        delete("ann", "general", "guest-1", "x1"),
        delete("ann", "gen eral", "msg-1", "x1"),
    ] {
        port.reject(bad, "invalid");
    }
    for seq in ["msg-3", "msg-9223372036854775807"] {
        port.reject(edit("ann", "general", seq, "x1", "text"), "not_found");
        port.reject(delete("ann", "general", seq, "x1"), "not_found");
    }

    // Delete the newest message. Only its number stays.
    port.reject(delete("bob", "general", "msg-2", "d1"), "denied");
    let request = delete("ann", "general", "msg-2", "d1");
    assert_eq!(
        port.send(request.clone()),
        json!({"ok":true,"id":"msg-2","replay":false})
    );
    let left = row(&db, "general", 2);
    assert_eq!(
        left.keys().collect::<Vec<_>>(),
        ["_id", "deletedAt", "createdAt"]
    );
    let mut nonce = key();
    for (name, value) in [
        ("channel", "general"),
        ("author", ANN),
        ("nonce", &named("p2")),
    ] {
        nonce.insert(name, value);
    }
    let receipt = db
        .collection::<Document>("nonces")
        .find_one(doc! {"_id":nonce})
        .run()
        .checked()
        .unwrap();
    assert!(!receipt.contains_key("hash"));
    // The author's own deletion is not a moderation event.
    assert!(deletions(&db).is_empty());

    // Its number is not used again, and nothing brings it back.
    assert_eq!(
        repeated(&mut other, delete("ann-2", "general", "msg-2", "d1")),
        json!({"ok":true,"id":"msg-2","replay":true})
    );
    for gone in [
        say("ann", "general", "p2", "secret text"),
        say("ann", "general", "p2", "another text"),
        edit("ann", "general", "msg-2", "e3", "back"),
        delete("ann", "general", "msg-2", "d2"),
        delete("owner", "general", "msg-2", "d2"),
    ] {
        port.reject(gone, "not_found");
    }
    let next = sent(&mut other, say("bob-2", "general", "p3", "after"));
    assert_eq!(next["id"], "msg-3");

    drop(port);
    drop(other);
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-3");
    let after = port.send(page("bob-3", "general"));
    assert_eq!(after["messages"], json!([third, next]));
    assert_eq!(after["authors"], json!([ANN, BOB]));
    repeated(&mut port, delete("ann-3", "general", "msg-2", "d1"));
    port.reject(say("ann-3", "general", "p2", "secret text"), "not_found");
    // The directory names the newest message that still exists.
    sent(&mut port, say("ann-3", "general", "p4", "last"));
    assert_eq!(
        port.send(delete("ann-3", "general", "msg-4", "d4"))["ok"],
        true
    );
    let channels = port.send(json!({"op":"channels","session":hash("ann-3")}));
    assert_eq!(channels["channels"][0]["latestMessageId"], "msg-3");
    // The directory keeps what it read, until a message goes.
    let latest = |port: &mut Port| {
        let directory = port.send(json!({"op":"directory","session":hash("ann-3")}));
        directory["latest"]["general"].clone()
    };
    assert_eq!(latest(&mut port), "msg-3");
    let last = delete("bob-3", "general", "msg-3", "d5");
    assert_eq!(port.send(last)["ok"], true);
    assert_eq!(latest(&mut port), "msg-1");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn moderators_delete_but_never_edit() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    for n in 1..=8 {
        let author = if n == 3 { "owner" } else { "ann" };
        let request = say(author, "general", &format!("p{n}"), "text");
        sent(&mut port, request);
    }
    let manage = 1 << 13;

    port.reject(delete("bob", "general", "msg-1", "d1"), "denied");
    let granted = moderators("owner", 1, &[BOB], manage, json!([]));
    assert_eq!(port.send(granted)["ok"], true);
    let may_manage = |port: &mut Port| {
        ["owner", "ann", "bob"].map(|seed| port.send(page(seed, "general"))["canManage"] == true)
    };
    assert_eq!(may_manage(&mut port), [true, false, true]);
    let request = delete("bob", "general", "msg-1", "d1");
    assert_eq!(port.send(request.clone())["replay"], false);
    repeated(&mut port, request.clone());
    let audit = deletions(&db);
    assert_eq!(audit.len(), 1);
    let fields = ["actor", "target", "channel"].map(|name| audit[0].get_str(name).unwrap());
    assert_eq!(fields, [BOB, ANN, "general"]);
    assert_eq!(audit[0].get_i64("seq"), Ok(1));
    assert_eq!(audit[0].get_i64("actorGeneration"), Ok(1));
    assert!(audit[0].get_datetime("createdAt").is_ok());
    assert_eq!(audit[0].len(), 8);
    port.reject(edit("bob", "general", "msg-2", "e1", "forged"), "denied");

    // Rank does not protect a message, not even the owner's.
    assert_eq!(
        port.send(delete("bob", "general", "msg-3", "d3"))["ok"],
        true
    );
    // The owner needs no role, and a moderator's own message is not audited.
    assert_eq!(
        port.send(delete("owner", "general", "msg-4", "d4"))["ok"],
        true
    );
    sent(&mut port, say("bob", "general", "own", "mine"));
    assert_eq!(
        port.send(delete("bob", "general", "msg-9", "d9"))["ok"],
        true
    );
    assert_eq!(deletions(&db).len(), 3);

    // The channel can take the permission away, and then only there.
    let overwrite = json!([{"type":"role","id":"mod","generation":null,"allow":"0",
        "deny":manage.to_string()}]);
    let denied = moderators("owner", 2, &[BOB], manage, overwrite);
    assert_eq!(port.send(denied)["ok"], true);
    port.reject(delete("bob", "general", "msg-5", "d5"), "denied");
    assert_eq!(may_manage(&mut port), [true, false, false]);
    sent(&mut port, say("ann", "other", "o1", "text"));
    assert_eq!(port.send(delete("bob", "other", "msg-1", "d1"))["ok"], true);

    // Taking the role away counts at once, in this session. What was done
    // before still answers the same.
    let removed = moderators("owner", 3, &[], manage, json!([]));
    assert_eq!(port.send(removed)["ok"], true);
    port.reject(delete("bob", "general", "msg-5", "d5"), "denied");
    repeated(&mut port, request);

    // The author may still correct and remove a message where they may no
    // longer post, but not where they cannot read.
    let send = 1 << 11;
    let muted = json!([{"type":"role","id":"everyone","generation":null,"allow":"0",
        "deny":send.to_string()}]);
    let request = moderators("owner", 4, &[], manage, muted);
    assert_eq!(port.send(request)["ok"], true);
    port.reject(say("ann", "general", "p9", "text"), "denied");
    sent(&mut port, edit("ann", "general", "msg-5", "e5", "fixed"));
    assert_eq!(
        port.send(delete("ann", "general", "msg-5", "d5"))["ok"],
        true
    );
    let history = 1 << 16;
    let hidden = json!([{"type":"role","id":"everyone","generation":null,"allow":"0",
        "deny":history.to_string()}]);
    let request = moderators("owner", 5, &[BOB], manage, hidden);
    assert_eq!(port.send(request)["ok"], true);
    for request in [
        page("ann", "general"),
        edit("ann", "general", "msg-6", "e6", "text"),
        delete("ann", "general", "msg-6", "d6"),
        delete("bob", "general", "msg-6", "d6"),
    ] {
        port.reject(request, "denied");
    }

    // A kick ends it all.
    assert_eq!(port.send(kick("owner", ANN, 1, "k"))["ok"], true);
    port.reject(
        delete("ann", "other", "msg-1", "d9"),
        "unauthorized: kicked",
    );
    assert_eq!(deletions(&db).len(), 4);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn replies_name_a_message_in_the_same_channel() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "question"));
    let mut request = reply("bob", "general", "r1", "answer", "msg-1");
    request["current"] = json!(true);
    let answer = sent(&mut port, request.clone());
    assert_eq!(answer["replyTo"], "msg-1");
    assert!(answer.get("parentDeleted").is_none());
    assert_eq!(repeated(&mut port, request.clone())["message"], answer);

    // The parent belongs to the request.
    for request in [
        say("bob", "general", "r1", "answer"),
        reply("bob", "general", "r1", "answer", "msg-2"),
    ] {
        port.reject(request, "conflict");
    }
    // "other" has no message 1, and nobody can answer a later message.
    port.reject(reply("bob", "other", "r2", "answer", "msg-1"), "not_found");
    port.reject(reply("bob", "general", "r2", "a", "msg-3"), "not_found");
    for bad in [json!(null), json!(1), json!("msg-0"), json!("fmsg-1")] {
        let mut request = say("bob", "general", "r2", "answer");
        request["replyTo"] = bad;
        port.reject(request, "invalid");
    }

    // A reply survives its parent, without the text it answered.
    sent(&mut port, reply("ann", "general", "r3", "more", "msg-2"));
    assert_eq!(
        port.send(delete("ann", "general", "msg-1", "d1"))["ok"],
        true
    );
    let orphan = |mut message: Value| {
        message["parentDeleted"] = json!(true);
        message
    };
    let seen = port.send(page("ann", "general"));
    assert_eq!(ids(&seen["messages"]), ["msg-2", "msg-3"]);
    assert_eq!(seen["messages"][0], orphan(answer.clone()));
    assert!(seen["messages"][1].get("parentDeleted").is_none());
    assert_eq!(repeated(&mut port, request)["message"], orphan(answer));
    let edited = sent(&mut port, edit("bob", "general", "msg-2", "e1", "still"));
    assert_eq!(edited["parentDeleted"], true);

    // Nobody can answer a deleted message.
    port.reject(reply("bob", "general", "r4", "late", "msg-1"), "not_found");
    sent(&mut port, say("bob", "general", "r4", "late"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn deleting_gives_no_new_allowance() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);

    // Slowmode still counts a post that its author or a moderator deleted, and
    // after a restart. Edits and deletions neither wait nor start a new wait.
    sent(&mut port, say("ann", "slow", "s1", "one"));
    sent(&mut port, say("bob", "slow", "s1", "two"));
    sent(&mut port, edit("ann", "slow", "msg-1", "e1", "edited"));
    for request in [
        delete("ann", "slow", "msg-1", "d1"),
        delete("owner", "slow", "msg-2", "d2"),
    ] {
        assert_eq!(port.send(request)["ok"], true);
    }
    drop(port);
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-2");
    for seed in ["ann-2", "bob-2"] {
        port.reject(say(seed, "slow", "s2", "again"), "rate_limited");
    }

    // Ten posts in ten seconds, also when some were deleted.
    for n in 0..10 {
        sent(&mut port, say("ann-2", "general", &format!("b{n}"), "text"));
        if n < 4 {
            let id = format!("msg-{}", n + 1);
            let request = delete("ann-2", "general", &id, &format!("x{n}"));
            assert_eq!(port.send(request)["ok"], true);
        }
    }
    port.reject(say("ann-2", "general", "b10", "text"), "rate_limited");
    sent(&mut port, say("bob-2", "general", "b10", "text"));

    // Ten edits and deletions in ten seconds. Exact retries are free, others
    // have their own allowance, and a refused request changes nothing.
    for n in 0..6 {
        let request = edit(
            "ann-2",
            "general",
            "msg-5",
            &format!("e{n}"),
            &format!("{n}"),
        );
        sent(&mut port, request);
    }
    for request in [
        edit("ann-2", "general", "msg-5", "e6", "too many"),
        delete("ann-2", "general", "msg-5", "x9"),
    ] {
        port.reject(request, "rate_limited");
    }
    repeated(&mut port, edit("ann-2", "general", "msg-5", "e5", "5"));
    sent(&mut port, edit("bob-2", "general", "msg-11", "e1", "fine"));
    assert_eq!(row(&db, "general", 5).get_str("content"), Ok("5"));

    // The limit ends with its ten seconds.
    let past = DateTime::from_millis(DateTime::now().timestamp_millis() - 10_001);
    db.collection::<Document>("message_limits")
        .update_many(
            doc! {"_id.channel":"general"},
            doc! {"$set":{"changes.$[]":past}},
        )
        .run()
        .checked();
    sent(&mut port, edit("ann-2", "general", "msg-5", "e6", "again"));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_client_that_was_away_finds_every_change() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages and changes by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let now = DateTime::now().timestamp_millis();
    let rows = (1_i64..=130).map(|seq| {
        let mut id = key();
        id.insert("channel", "general");
        id.insert("seq", seq);
        let mut row = doc! {"_id":id,"author":ANN,"content":format!("text {seq}"),
        "createdAt":DateTime::from_millis(now - 1_000_000 + seq)};
        if seq == 60 {
            row.insert("replyTo", 55_i64);
        }
        row
    });
    db.collection::<Document>("messages")
        .insert_many(rows)
        .run()
        .checked();

    // Nothing changed yet. Old rows need none of the new fields.
    let newest = port.send(page("bob", "general"));
    assert_eq!(newest["change"], "0");
    assert_eq!(newest["nextBefore"], 81);
    let mut older = page("bob", "general");
    older["before"] = json!(81);
    let older = port.send(older);
    assert_eq!(ids(&older["messages"]).first(), Some(&"msg-31"));
    assert_eq!(older["change"], "0");
    let still = port.send(page_since("bob", "general", "0"));
    assert_eq!(
        (&still["updated"], &still["deleted"], &still["reset"]),
        (&json!([]), &json!([]), &json!(false))
    );

    // Changes in the pages that a client scrolled back to, and in the newest
    // page. Two workers make them, and one message changes twice.
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, edit("ann", "general", "msg-40", "e1", "edited"));
    sent(
        &mut other,
        edit("ann-2", "general", "msg-50", "e2", "short"),
    );
    assert_eq!(
        port.send(delete("ann", "general", "msg-50", "d1"))["ok"],
        true
    );
    assert_eq!(
        other.send(delete("owner-2", "general", "msg-55", "d2"))["ok"],
        true
    );
    sent(
        &mut other,
        edit("ann-2", "general", "msg-60", "e3", "reply"),
    );
    assert_eq!(
        port.send(delete("ann", "general", "msg-120", "d3"))["ok"],
        true
    );
    sent(&mut port, say("ann", "other", "p1", "elsewhere"));
    sent(&mut port, edit("ann", "other", "msg-1", "e1", "elsewhere"));

    drop(port);
    let mut port = Port::start(&fixture);
    sign_in(&mut port, "-3");
    let back = port.send(page_since("bob-3", "general", "0"));
    let at = |change| marker(&db, "general", change);
    assert_eq!(back["change"], at(6));
    assert_eq!(back["reset"], false);
    assert_eq!(back["deleted"], json!(["msg-50", "msg-55", "msg-120"]));
    assert_eq!(ids(&back["updated"]), ["msg-40", "msg-60"]);
    assert_eq!(back["updated"][0]["content"], "edited");
    assert_eq!(back["updated"][1]["parentDeleted"], true);
    assert!(!ids(&back["messages"]).contains(&"msg-120"));
    assert_eq!(back["messages"].as_array().unwrap().len(), 50);
    // Only what came after the number that the client names.
    let partly = port.send(page_since("bob-3", "general", at(3)));
    assert_eq!(partly["deleted"], json!(["msg-55", "msg-120"]));
    assert_eq!(ids(&partly["updated"]), ["msg-60"]);
    let current = port.send(page_since("bob-3", "general", at(6)));
    assert_eq!(current["updated"], json!([]));
    assert_eq!(current["deleted"], json!([]));

    // A change that is not in the log means starting again. So do too many
    // changes, or too much text.
    let other = marker(&db, "other", 1);
    for unknown in [
        at(6).replacen("6.", "7.", 1),
        at(6).replacen("6.", "5.", 1),
        // Channels do not share their changes.
        other,
    ] {
        let unknown = port.send(page_since("bob-3", "general", unknown));
        assert_eq!(unknown["reset"], true);
        assert_eq!(unknown["change"], at(6));
        assert_eq!(unknown["updated"], json!([]));
        assert_eq!(unknown["deleted"], json!([]));
    }
    let changes = db.collection::<Document>("message_changes");
    let add = |numbers: std::ops::RangeInclusive<i64>| {
        let rows = numbers.map(|change| {
            let mut id = key();
            id.insert("channel", "general");
            id.insert("change", change);
            doc! {"_id":id,"seq":1 + change % 70,"kind":"update",
            "mark":mongodb::bson::oid::ObjectId::new(),"createdAt":DateTime::now()}
        });
        changes.insert_many(rows).run().checked();
    };
    add(7..=106);
    let hundred = port.send(page_since("bob-3", "general", at(6)));
    assert_eq!(hundred["reset"], false);
    assert_eq!(hundred["change"], at(106));
    let more = port.send(page_since("bob-3", "general", at(5)));
    assert_eq!(more["reset"], true);
    assert_eq!(more["updated"], json!([]));
    assert_eq!(more["deleted"], json!([]));
    db.collection::<Document>("messages")
        .update_many(
            doc! {"_id.channel":"general","deletedAt":{"$exists":false}},
            doc! {"$set":{"content":"🟩".repeat(2000)}},
        )
        .run()
        .checked();
    let large = port.send(page_since("bob-3", "general", at(6)));
    assert_eq!(large["reset"], true);

    // An older page can bring the changes as well.
    let mut both = page_since("bob-3", "general", at(106));
    both["before"] = json!(50);
    assert_eq!(port.send(both)["reset"], false);
    let mut zero = page("bob-3", "general");
    zero["before"] = json!(0);
    let mut number = page("bob-3", "general");
    number["since"] = json!(1);
    let [short, spelled] = ["8.0a", "00"].map(|bad| page_since("bob-3", "general", bad));
    for bad in [zero, number, short, spelled] {
        port.reject(bad, "invalid");
    }
}

/// A gateway from before this version sends the old commands and refuses a
/// whole page that has a field it does not know.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn older_gateways_get_their_old_answers() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds and damages messages by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let now = DateTime::now().timestamp_millis();
    let rows = (1_i64..=70).map(|seq| {
        let mut id = key();
        id.insert("channel", "general");
        id.insert("seq", seq);
        doc! {"_id":id,"author":ANN,"content":"text",
        "createdAt":DateTime::from_millis(now - 1_000_000 + seq)}
    });
    db.collection::<Document>("messages")
        .insert_many(rows)
        .run()
        .checked();
    sent(&mut port, reply("bob", "general", "r1", "answer", "msg-69"));
    sent(&mut port, edit("bob", "general", "msg-71", "e1", "edited"));
    for seq in [30, 69, 70] {
        let request = delete("ann", "general", &format!("msg-{seq}"), &format!("d{seq}"));
        assert_eq!(port.send(request)["ok"], true);
    }

    let mut last_page = history_page("ann", None);
    let first = port.send(last_page.clone());
    let legacy = port.send(history("ann"));
    assert_eq!(legacy["messages"], first["messages"]);
    let messages = first["messages"].as_array().unwrap();
    // The page is full although three messages are gone, or the old gateway
    // would refuse its cursor.
    assert_eq!(messages.len(), 50);
    assert_eq!(first["nextBefore"], 19);
    assert_eq!(messages[0]["id"], "msg-19");
    assert_eq!(messages[49]["content"], "edited");
    for message in messages {
        let mut fields: Vec<_> = message.as_object().unwrap().keys().collect();
        fields.sort();
        assert_eq!(fields, ["authorId", "content", "createdAt", "id"]);
    }
    last_page["before"] = json!(19);
    let second = port.send(last_page);
    assert_eq!(second["messages"].as_array().unwrap().len(), 18);
    assert_eq!(second["nextBefore"], Value::Null);

    // Malformed new fields close the channel instead of hiding something.
    let messages = db.collection::<Document>("messages");
    let mut id = key();
    id.insert("channel", "general");
    id.insert("seq", 71_i64);
    let good = row(&db, "general", 71);
    for (name, bad) in [
        ("replyTo", json!(71)),
        ("replyTo", json!(0)),
        ("replyTo", json!("msg-1")),
        ("editedAt", json!("yesterday")),
        ("deletedAt", json!(1)),
        ("extra", json!(1)),
    ] {
        let mut row = good.clone();
        row.insert(name, mongodb::bson::to_bson(&bad).unwrap());
        messages.replace_one(doc! {"_id":&id}, row).run().checked();
        let request = if name == "deletedAt" {
            delete("bob", "general", "msg-71", "x")
        } else {
            page("ann", "general")
        };
        port.reject(request, "unavailable");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn deleting_a_message_withdraws_its_files() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let mut upload = |name: &str| {
        let data = if name == "f1" { "b25l" } else { "dHdv" };
        let mut request =
            attachment_upload("ann", "general", &named(name), "a.txt", "text/plain", data);
        request["scoped"] = json!(true);
        let reply = port.send(request);
        reply["attachment"]["id"].as_str().unwrap().to_owned()
    };
    let (one, two) = (upload("f1"), upload("f2"));
    let with = |name: &str, files: Value| {
        let mut request = say("ann", "general", name, "");
        request["attachments"] = files;
        request
    };
    sent(&mut port, with("p1", json!([one, two])));
    sent(&mut port, with("p2", json!([two])));

    // Text can be added to files and taken away again. The files stay.
    let text = sent(&mut port, edit("ann", "general", "msg-1", "e1", "text"));
    assert_eq!(text["attachments"].as_array().unwrap().len(), 2);
    let empty = sent(&mut port, edit("ann", "general", "msg-1", "e2", ""));
    assert_eq!(empty["content"], "");
    repeated(&mut port, with("p1", json!([one, two])));

    // The second message still shows the second file.
    assert_eq!(
        port.send(delete("ann", "general", "msg-1", "d1"))["ok"],
        true
    );
    let mut again = attachment_upload(
        "ann",
        "general",
        &named("f1"),
        "a.txt",
        "text/plain",
        "b25l",
    );
    again["scoped"] = json!(true);
    port.reject(again, "denied");
    for seed in ["ann", "bob", "owner"] {
        port.reject(attachment_get(seed, &one), "denied");
        assert_eq!(port.send(attachment_get(seed, &two))["ok"], true);
    }
    port.reject(with("p3", json!([one])), "invalid");
    assert_eq!(
        port.send(delete("owner", "general", "msg-2", "d2"))["ok"],
        true
    );
    port.reject(attachment_get("ann", &two), "denied");
}

/// Two workers at once: an edit never brings a deleted message back, and a
/// message is deleted, counted and audited once.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn concurrent_changes_agree() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    for n in 1..=8 {
        let id = format!("msg-{n}");
        sent(&mut port, say("ann", "general", &format!("p{n}"), "text"));
        let (first, second) = thread::scope(|scope| {
            // The author changes it through one worker while the owner deletes
            // it through the other.
            let author = if n % 2 == 0 {
                edit("ann", "general", &id, "race", "edited")
            } else {
                delete("ann", "general", &id, "race")
            };
            let mut author = author;
            author["nonce"] = json!(format!("a{n}"));
            let port = &mut port;
            let first = scope.spawn(move || port.send(author));
            let owner = delete("owner-2", "general", &id, &format!("o{n}"));
            let second = other.send(owner);
            (first.join().unwrap(), second)
        });
        for reply in [&first, &second] {
            assert!(
                reply["ok"] == true || reply["error"] == "not_found",
                "{reply}"
            );
        }
        if n % 2 == 0 {
            assert_eq!(second["ok"], true);
        } else {
            // Exactly one of them deleted it.
            assert_ne!(first["ok"], second["ok"]);
        }
        let left = row(&db, "general", n);
        assert_eq!(
            left.keys().collect::<Vec<_>>(),
            ["_id", "deletedAt", "createdAt"]
        );
        let audited = deletions(&db)
            .iter()
            .filter(|row| row.get_i64("seq") == Ok(n))
            .count();
        assert_eq!(audited, usize::from(second["ok"] == true));
        forget_limits(&db);
    }
    let seen = port.send(page_since("ann", "general", "0"));
    assert_eq!(seen["messages"], json!([]));
    // One number for each change, without gaps.
    let numbers = db
        .collection::<Document>("message_changes")
        .count_documents(doc! {})
        .run()
        .checked();
    assert_eq!(seen["change"], marker(&db, "general", numbers as i64));
}

/// Every check reads the roles and members as they are, also when another
/// worker changed them.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_lost_permission_stops_a_deletion_on_the_other_worker() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    let manage = 1 << 13;
    let granted = moderators("owner", 1, &[BOB], manage, json!([]));
    assert_eq!(port.send(granted)["ok"], true);
    sent(&mut port, say("ann", "general", "p1", "one"));
    sent(&mut port, say("ann", "general", "p2", "two"));
    assert_eq!(
        other.send(delete("bob-2", "general", "msg-1", "d1"))["ok"],
        true
    );

    // Each change writes the counter that kicks and role changes also write, so
    // that two of them at once conflict and one checks again. A repeated or
    // refused request writes nothing.
    let mut fence = counter_next(&db);
    let mut moves = |port: &mut Port, request: Value, by: i64| {
        port.send(request);
        fence += by;
        assert_eq!(counter_next(&db), fence);
    };
    sent(&mut port, say("ann", "general", "p3", "three"));
    moves(&mut port, page("ann", "general"), 1);
    let change = edit("ann", "general", "msg-3", "e1", "changed");
    moves(&mut port, change.clone(), 1);
    moves(&mut port, change, 0);
    moves(
        &mut port,
        edit("bob", "general", "msg-3", "e1", "forged"),
        0,
    );
    let removal = delete("ann", "general", "msg-3", "d3");
    moves(&mut port, removal.clone(), 1);
    moves(&mut port, removal, 0);

    let removed = moderators("owner", 2, &[], manage, json!([]));
    assert_eq!(port.send(removed)["ok"], true);
    other.reject(delete("bob-2", "general", "msg-2", "d2"), "denied");
    assert_eq!(port.send(kick("owner", BOB, 1, "k"))["ok"], true);
    other.reject(
        delete("bob-2", "general", "msg-2", "d2"),
        "unauthorized: kicked",
    );
    assert_eq!(row(&db, "general", 2).get_str("content"), Ok("two"));
    assert_eq!(deletions(&db).len(), 1);
}

/// A database from before this version has neither collection. MongoDB creates
/// them with the first rows, also when two workers write those at once.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_first_change_needs_no_preparation() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it drops the log of changes");
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "one"));
    sent(&mut port, say("bob", "general", "p2", "two"));
    for round in 0..4 {
        for name in ["message_changes", "message_limits"] {
            db.collection::<Document>(name).drop().run().checked();
        }
        check(&fixture, true);
        assert_eq!(port.send(page("ann", "general"))["change"], "0");
        let name = format!("e{round}");
        let (first, second) = thread::scope(|scope| {
            let port = &mut port;
            let first = edit("ann", "general", "msg-1", &name, &name);
            let first = scope.spawn(move || port.send(first));
            let second = other.send(edit("bob-2", "general", "msg-2", &name, &name));
            (first.join().unwrap(), second)
        });
        assert_eq!(first["message"]["content"], name.as_str(), "{first}");
        assert_eq!(second["message"]["content"], name.as_str(), "{second}");
        let seen = port.send(page_since("ann", "general", "0"));
        assert_eq!(ids(&seen["updated"]), ["msg-1", "msg-2"]);
        assert_eq!(seen["change"], marker(&db, "general", 2));
    }
}

/// After a restore, the numbers pass the one that a client knew.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_restored_log_does_not_pass_for_the_old_one() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it removes changes by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    let change = |port: &mut Port, name: &str| {
        forget_limits(&db);
        sent(port, edit("ann", "general", "msg-1", name, name));
    };
    for n in 1..=8 {
        change(&mut port, &format!("before {n}").replace(' ', "-"));
    }
    let known = port.send(page("bob", "general"))["change"].clone();
    let known = known.as_str().unwrap();
    let old = marker(&db, "general", 3);

    // Back to change 3, and then six new ones.
    let changes = db.collection::<Document>("message_changes");
    let later = doc! {"_id.channel":"general", "_id.change":{"$gt":3_i64}};
    changes.delete_many(later).run().checked();
    let missing = port.send(page_since("bob", "general", known));
    assert_eq!(missing["reset"], true);
    for n in 1..=6 {
        change(&mut port, &format!("after-{n}"));
    }
    let passed = port.send(page_since("bob", "general", known));
    assert_eq!(passed["reset"], true);
    assert_eq!(passed["change"], marker(&db, "general", 9));
    // What the backup held is still known.
    assert_eq!(port.send(page_since("bob", "general", old))["reset"], false);
}

/// One page is one moment. The reads wait here while others change the channel.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_page_and_its_changes_are_one_snapshot() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    sign_in(&mut other, "-2");
    sent(&mut port, say("ann", "general", "p1", "one"));
    sent(&mut port, edit("ann", "general", "msg-1", "e1", "before"));
    let mut before = port.send(page_since("bob", "general", "0"));
    for (round, slow) in ["messages", "message_changes"].into_iter().enumerate() {
        // The transaction has its snapshot. Its first read of this collection
        // waits, and the edit is saved meanwhile.
        fixture.fail_commands(
            doc! {"times":1},
            doc! {"failCommands":["find"], "namespace":format!("intercord.{slow}"),
            "blockConnection":true, "blockTimeMS":2_500},
        );
        let started = Instant::now();
        let name = format!("s{round}");
        let during = thread::scope(|scope| {
            let port = &mut port;
            let held = scope.spawn(move || port.send(page_since("bob", "general", "0")));
            thread::sleep(Duration::from_millis(500));
            let edited = other.send(edit("ann-2", "general", "msg-1", &name, "after"));
            assert_eq!(edited["replay"], false, "{edited}");
            assert!(
                started.elapsed().as_millis() < 2_400,
                "the edit came too late"
            );
            held.join().unwrap()
        });
        assert!(started.elapsed().as_millis() >= 2_500, "nothing waited");
        assert_eq!(during, before);
        sent(
            &mut port,
            edit("ann", "general", "msg-1", &(name + "b"), "before"),
        );
        before = port.send(page_since("bob", "general", "0"));
    }
}

/// What a channel hides, and what holds no messages, takes no changes either.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn channels_without_readable_messages_refuse_every_action() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "other", "p1", "text"));
    sent(&mut port, say("ann", "other", "p2", "second"));
    sent(&mut port, edit("ann", "other", "msg-1", "e1", "edited"));
    let (view, send, manage) = (1 << 10, 1 << 11, 1 << 13);
    let requests = |seed: &str| {
        [
            page(seed, "other"),
            edit(seed, "other", "msg-1", "e2", "late"),
            // Not even an earlier request is confirmed.
            edit(seed, "other", "msg-1", "e1", "edited"),
            delete(seed, "other", "msg-1", "d1"),
            reply(seed, "other", "r1", "answer", "msg-1"),
        ]
    };
    let overwrite = |deny: i64| {
        json!([{"type":"role","id":"everyone","generation":null,"allow":"0",
            "deny":deny.to_string()}])
    };
    let hide_other = |revision: i64, mods: &[&str], overwrites: Value| {
        let mut request = moderators("owner", revision, mods, manage, json!([]));
        request["channels"][1]["overwrites"] = overwrites;
        request
    };
    let hidden = hide_other(1, &[BOB], overwrite(view));
    assert_eq!(port.send(hidden)["ok"], true);
    for request in requests("ann").into_iter().chain(requests("bob")) {
        port.reject(request, "denied");
    }

    // The author corrects and removes an announcement, and nobody else edits.
    let channels = |kind: &str| {
        let mut changing = json!({"id":"other","name":"other","type":kind,"position":0});
        if kind == "forum" {
            changing["forum"] = json!({"guidelines":"Be kind.",
                "tags":[{"id":"bug","name":"Bug","required":false,"restricted":false}]});
        }
        json!([changing, {"id":"general","name":"general","type":"text","position":1}])
    };
    let open = hide_other(2, &[], overwrite(send));
    assert_eq!(port.send(open)["ok"], true);
    let mut revision = 3;
    let mut turn_into = |port: &mut Port, kind: &str| {
        let reply = port.send(replace_channels("owner", revision, channels(kind)));
        assert_eq!(reply["ok"], true, "{kind}: {reply}");
        revision += 1;
    };
    turn_into(&mut port, "announcement");
    sent(&mut port, edit("ann", "other", "msg-1", "e3", "news"));
    port.reject(edit("bob", "other", "msg-1", "e3", "forged"), "denied");
    port.reject(delete("bob", "other", "msg-1", "d3"), "denied");

    assert_eq!(port.send(delete("ann", "other", "msg-2", "d4"))["ok"], true);

    // A forum keeps its settings, so it comes last.
    for kind in ["voice", "category", "forum"] {
        turn_into(&mut port, kind);
        for request in requests("owner").into_iter().chain(requests("ann")) {
            let op = request["op"].clone();
            let reply = port.send(request);
            assert_eq!(reply["error"], "denied", "{op} in {kind}");
        }
    }
    assert_eq!(row(&db, "other", 1).get_str("content"), Ok("news"));
}

/// A hash confirms a guessed text, so no request keeps one for a deleted
/// message, whoever deleted it.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn no_receipt_keeps_a_hash_of_a_deleted_text() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let hashed = || {
        let nonces = db.collection::<Document>("nonces");
        let rows = nonces.find(doc! {"hash":{"$exists":true}}).run().checked();
        let mut found: Vec<_> = rows
            .map(|row| {
                let id = row.checked();
                let id = id.get_document("_id").unwrap();
                let nonce = id.get_str("nonce").unwrap();
                let names = ["p1", "p2", "e1", "e2"];
                let name = names.into_iter().find(|name| named(name) == nonce);
                format!("{}/{}", id.get_str("channel").unwrap(), name.unwrap())
            })
            .collect();
        found.sort();
        found
    };
    for channel in ["general", "other"] {
        sent(&mut port, say("ann", channel, "p1", "one"));
        sent(&mut port, say("ann", channel, "p2", "two"));
        sent(&mut port, edit("ann", channel, "msg-1", "e1", "first"));
        sent(&mut port, edit("ann", channel, "msg-1", "e2", "second"));
    }
    // With and without the index that finds them.
    assert_eq!(
        port.send(delete("owner", "general", "msg-1", "d1"))["ok"],
        true
    );
    db.collection::<Document>("nonces")
        .drop_indexes()
        .run()
        .checked();
    assert_eq!(port.send(delete("ann", "other", "msg-1", "d1"))["ok"], true);
    assert_eq!(hashed(), ["general/p2", "other/p2"]);
    // The requests are known, but their message is gone.
    for channel in ["general", "other"] {
        for request in [
            say("ann", channel, "p1", "one"),
            edit("ann", channel, "msg-1", "e1", "first"),
            edit("ann", channel, "msg-1", "e2", "second"),
        ] {
            port.reject(request, "not_found");
        }
    }
}

/// The bytes of a file do not tell whether someone else has, or had, it here.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_deleted_file_leaves_nothing_to_find() {
    for inline in [false, true] {
        let fixture = Fixture::create();
        let db = fixture.database();
        let mut port = community(&fixture);
        if inline {
            drop(port);
            let mut cmd = command(&fixture);
            cmd.env_remove("INTERCORD_ATTACHMENT_OBJECT_DIR");
            port = Port::start_configured(cmd, 8_388_608, 4);
            sign_in(&mut port, "-2");
        }
        let [ann, bob] = if inline {
            ["ann-2", "bob-2"]
        } else {
            ["ann", "bob"]
        };
        let upload = |seed: &str, name: &str| {
            attachment_upload(
                seed,
                "general",
                &named(name),
                "plans.txt",
                "text/x-plans",
                "c2VjcmV0",
            )
        };
        let file = port.send(upload(ann, "f1"))["attachment"]["id"].clone();
        let mut request = say(ann, "general", "p1", "");
        request["attachments"] = json!([file]);
        sent(&mut port, request);
        // While the file is there, and after it is gone, Bob learns nothing.
        for (name, seed) in [("f1", bob), ("f2", ann)] {
            assert_eq!(port.send(upload(seed, name))["replay"], false);
        }
        assert_eq!(port.send(delete(ann, "general", "msg-1", "d1"))["ok"], true);
        assert_eq!(port.send(upload(bob, "f3"))["replay"], false);
        port.reject(upload(ann, "f1"), "denied");

        let mut id = key();
        id.insert("attachment", file.as_str().unwrap());
        let left = db
            .collection::<Document>("attachments")
            .find_one(doc! {"_id":id})
            .run()
            .checked()
            .unwrap();
        let mut fields: Vec<_> = left.keys().map(String::as_str).collect();
        fields.sort_unstable();
        // The clean-up of object storage needs to know which object, whose it
        // was and how large it is.
        let object = [
            "_id",
            "author",
            "channel",
            "createdAt",
            "revoked",
            "sha256",
            "size",
            "storage",
        ];
        if inline {
            assert_eq!(fields, ["_id", "revoked"]);
        } else {
            assert_eq!(fields, object);
        }
        let receipt = doc! {"_id.member":ANN, "_id.nonce":named("f1")};
        let receipts = db.collection::<Document>("attachment_nonces");
        assert_eq!(receipts.count_documents(receipt).run().checked(), 0);
    }
}

/// Deleted messages stay in the collection for good. Nobody pays for them.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn deleted_messages_do_not_slow_down_the_others() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds messages by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    let now = DateTime::now().timestamp_millis();
    let channel_key = |name: &str, value: mongodb::bson::Bson| {
        let mut id = key();
        id.insert("channel", "general");
        id.insert(name, value);
        id
    };
    // Sixty messages, then 3,000 deleted ones, and 3,000 receipts of Ann's.
    let rows = (1_i64..=3_060).map(|seq| {
        let id = channel_key("seq", seq.into());
        let at = DateTime::from_millis(now - 100_000_000 + seq);
        if seq > 60 {
            return doc! {"_id":id, "deletedAt":at};
        }
        doc! {"_id":id, "author":ANN, "content":"text", "createdAt":at}
    });
    db.collection::<Document>("messages")
        .insert_many(rows)
        .run()
        .checked();
    let receipts = (1_i64..=3_000).map(|n| {
        let mut id = channel_key("author", ANN.into());
        id.insert("nonce", format!("old-{n}"));
        doc! {"_id":id, "seq":n, "hash":"0".repeat(64)}
    });
    db.collection::<Document>("nonces")
        .insert_many(receipts)
        .run()
        .checked();

    // Without the indexes, as on a host that was only upgraded, the answers are
    // the same.
    let messages = db.collection::<Document>("messages");
    let requests = || {
        let mut older = page("bob", "general");
        older["before"] = json!(11);
        [
            page("bob", "general"),
            older,
            history("bob"),
            history_page("bob", None),
            json!({"op":"channels","session":hash("bob")}),
        ]
    };
    let with = requests().map(|request| port.send(request));
    assert_eq!(ids(&with[0]["messages"]).last(), Some(&"msg-60"));
    assert_eq!(with[0]["nextBefore"], 11);
    assert_eq!(ids(&with[1]["messages"]).len(), 10);
    assert_eq!(with[4]["channels"][0]["latestMessageId"], "msg-60");
    let live = "_id.origin_1__id.community_1__id.channel_1__id.seq_-1";
    let index = messages
        .list_indexes()
        .run()
        .checked()
        .map(Checked::checked)
        .find(|index| index.options.as_ref().unwrap().name.as_deref() == Some(live))
        .unwrap();
    messages.drop_index(live).run().checked();
    assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);
    let reads = fixture.profiled_reads("messages", || {
        assert_eq!(requests().map(|request| port.send(request)), with);
    });
    assert!(reads.len() >= 5);
    // They walk along the index on `_id`, and never sort the whole channel.
    for read in &reads {
        assert!(!read.contains_key("hasSortStage"), "{read}");
        assert_eq!(read.get_str("planSummary"), Ok("IXSCAN { _id: 1 }"));
    }
    messages.create_index(index).run().checked();
    assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);

    let reads = fixture.profiled_reads("messages", || {
        assert_eq!(requests().map(|request| port.send(request)), with);
    });
    assert!(reads.len() >= 5);
    for read in &reads {
        let examined = ["keysExamined", "docsExamined"].map(|name| {
            let count = read.get(name).unwrap();
            count.as_i64().or(count.as_i32().map(i64::from)).unwrap()
        });
        assert!(examined.iter().all(|count| *count <= 120), "{read}");
    }

    // A deletion finds the message's receipts, not all of the author's.
    fixture.profiled_reads("nonces", || {
        assert_eq!(
            port.send(delete("ann", "general", "msg-60", "d1"))["ok"],
            true
        );
    });
    let updates = fixture.profiled_updates("nonces");
    assert_eq!(updates.len(), 1);
    let examined = updates[0].get("keysExamined").unwrap();
    let examined = examined.as_i64().or(examined.as_i32().map(i64::from));
    assert!(examined.unwrap() <= 5, "{}", updates[0]);
    // Nor does it read all of the author's messages to see who shows a file.
    let file = doc! {"id":format!("att-{}", "a".repeat(64)), "filename":"a.txt",
    "contentType":"text/plain", "size":1_i64, "sha256":"b".repeat(64)};
    let rows = (1_i64..=3_000).map(|seq| {
        let mut id = channel_key("seq", seq.into());
        id.insert("channel", "other");
        let at = DateTime::from_millis(now - 100_000_000 + seq);
        let mut row = doc! {"_id":id, "author":ANN, "content":"text", "createdAt":at};
        if seq == 5 {
            row.insert("attachments", vec![file.clone()]);
        }
        row
    });
    messages.insert_many(rows).run().checked();
    let reads = fixture.profiled_reads("messages", || {
        assert_eq!(port.send(delete("ann", "other", "msg-5", "d2"))["ok"], true);
    });
    assert!(!reads.is_empty());
    for read in &reads {
        let examined = read.get("docsExamined").unwrap();
        let examined = examined.as_i64().or(examined.as_i32().map(i64::from));
        assert!(examined.unwrap() <= 5, "{read}");
    }

    // A post after them takes the next number.
    let next = sent(&mut port, say("bob", "general", "next", "text"));
    assert_eq!(next["id"], "msg-3061");
}

/// The server names an index as soon as its build starts. A worker that used it
/// then would read the whole channel for each page.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_index_counts_only_once_it_is_built() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    let messages = db.collection::<Document>("messages");
    let live = "_id.origin_1__id.community_1__id.channel_1__id.seq_-1";
    let index = messages
        .list_indexes()
        .run()
        .checked()
        .map(Checked::checked)
        .find(|index| index.options.as_ref().unwrap().name.as_deref() == Some(live))
        .unwrap();
    messages.drop_index(live).run().checked();
    let plan = |port: &mut Port| {
        assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);
        let reads = fixture.profiled_reads("messages", || {
            assert_eq!(
                ids(&port.send(page("bob", "general"))["messages"]),
                ["msg-1"]
            );
        });
        let read = &reads[0];
        let sorted = read.contains_key("hasSortStage");
        (read.get_str("planSummary").unwrap().to_owned(), sorted)
    };
    let hold = "hangAfterStartingIndexBuild";
    fixture.fail_point(hold, "alwaysOn", doc! {});
    let (named, unfinished, during) = thread::scope(|scope| {
        let build = scope.spawn(|| messages.create_index(index).run().checked());
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut named = false;
        while !named && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
            let names = messages.list_index_names().run().checked();
            named = names.iter().any(|name| name == live);
        }
        // Judge it only after the build may go on, or a failure would wait for
        // the build for ever.
        let during = thread::scope(|scope| scope.spawn(|| plan(&mut port)).join());
        let unfinished = !build.is_finished();
        fixture.fail_point(hold, "off", doc! {});
        build.join().unwrap();
        (named, unfinished, during)
    });
    assert!(named && unfinished, "the build was not held");
    // Along the index on `_id`, without sorting the whole channel.
    assert_eq!(during.unwrap(), ("IXSCAN { _id: 1 }".to_owned(), false));
    assert!(plan(&mut port).0.contains("_id.seq: -1"));
}

/// Every member who reads a channel gets its marks. They must not tell what
/// happened elsewhere, not even how much.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_mark_of_a_change_is_random() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    for n in 1..=8 {
        let name = format!("e{n}");
        sent(&mut port, edit("ann", "general", "msg-1", &name, &name));
    }
    let rows = db.collection::<Document>("message_changes");
    let marks: Vec<_> = rows
        .find(doc! {})
        .sort(doc! {"_id":1})
        .run()
        .checked()
        .map(|row| row.checked().get_object_id("mark").unwrap().bytes())
        .collect();
    assert_eq!(marks.len(), 8);
    // A time, a process or a counter would repeat a byte in most of them.
    for place in 0..12 {
        let values: std::collections::BTreeSet<_> = marks.iter().map(|mark| mark[place]).collect();
        assert!(values.len() >= 4, "byte {place}: {marks:?}");
    }
    let counted = |mark: &[u8; 12]| u32::from_be_bytes([0, mark[9], mark[10], mark[11]]);
    for pair in marks.windows(2) {
        let step = counted(&pair[1]).wrapping_sub(counted(&pair[0])) & 0xff_ffff;
        assert!(step > 100, "the marks count: {marks:?}");
    }
}

/// The message was written by a worker whose clock is an hour ahead.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_edit_never_looks_older_than_its_message() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes when a message was written by hand");
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "text"));
    let ahead = DateTime::from_millis(DateTime::now().timestamp_millis() + 3_600_000);
    db.collection::<Document>("messages")
        .update_one(doc! {}, doc! {"$set":{"createdAt":ahead}})
        .run()
        .checked();
    let edited = sent(&mut port, edit("ann", "general", "msg-1", "e1", "changed"));
    assert_eq!(edited["editedAt"], edited["createdAt"]);
    assert_eq!(
        port.send(page("bob", "general"))["messages"],
        json!([edited])
    );
}

/// The gateway has given up on these. What it was told must stay true.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_change_past_its_deadline_is_all_or_nothing() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    for n in 1..=3 {
        sent(
            &mut port,
            say("ann", "general", &format!("p{n}"), "original"),
        );
    }
    let block = |mode: Document, command: &str, collection: Option<&str>, ms: i64| {
        let mut data = doc! {"failCommands":[command], "blockConnection":true, "blockTimeMS":ms};
        if let Some(collection) = collection {
            data.insert("namespace", format!("intercord.{collection}"));
        }
        fixture.fail_commands(mode, data);
    };
    let count = |name: &str| {
        let rows = db.collection::<Document>(name);
        rows.count_documents(doc! {}).run().checked()
    };
    let once = || doc! {"times":1};

    // Too late before its commit: nothing is stored, now or later, and the same
    // request may be sent again.
    for (n, request) in [
        edit("ann", "general", "msg-1", "e1", "late"),
        delete("ann", "general", "msg-2", "d1"),
    ]
    .into_iter()
    .enumerate()
    {
        block(once(), "find", Some("message_changes"), 1_500);
        let (reply, _) = within(&mut port, 500, request.clone());
        assert_eq!(reply, json!({"ok":false,"error":"unavailable"}));
        thread::sleep(Duration::from_millis(1_800));
        assert_eq!(count("message_changes"), n as u64);
        assert!(row(&db, "general", n as i64 + 1).contains_key("author"));
        assert_eq!(port.send(request)["replay"], false);
        assert_eq!(count("message_changes"), n as u64 + 1);
    }

    // Too late during its commit: the outcome is unknown. The same request, sent
    // while the first still waits, finds what it did and does nothing more.
    let (edited, deleted) = (
        edit("ann", "general", "msg-1", "e2", "committed"),
        delete("ann", "general", "msg-3", "d2"),
    );
    for (n, request) in [edited, deleted].into_iter().enumerate() {
        block(once(), "commitTransaction", None, 1_500);
        let (reply, _) = within(&mut port, 500, request.clone());
        assert_eq!(reply, json!({"ok":false,"error":"unknown"}));
        let (reply, _) = within(&mut port, 5_000, request);
        assert_eq!(
            (&reply["ok"], &reply["replay"]),
            (&json!(true), &json!(true)),
            "{reply}"
        );
        assert_eq!(count("message_changes"), n as u64 + 3);
    }
    assert!(!row(&db, "general", 3).contains_key("author"));

    // Another edit of the same message, while the commit of the first is open.
    // The later request wins, and each has its place in the log.
    block(once(), "commitTransaction", None, 1_500);
    let first = edit("ann", "general", "msg-1", "e3", "first");
    assert_eq!(within(&mut port, 500, first.clone()).0["error"], "unknown");
    let second = edit("ann", "general", "msg-1", "e4", "second");
    let (reply, _) = within(&mut port, 5_000, second);
    assert_eq!(reply["message"]["content"], "second", "{reply}");
    assert_eq!(reply["replay"], false);
    let late = repeated(&mut port, first);
    assert_eq!(late["message"]["content"], "second");
    assert_eq!(count("message_changes"), 6);

    // The author is kicked while the commit is open. Whichever counts first,
    // the text that Ann reads is the one in the log, and Ann is out.
    block(once(), "commitTransaction", None, 1_500);
    let last = edit("ann", "general", "msg-1", "e5", "last");
    assert_eq!(within(&mut port, 500, last.clone()).0["error"], "unknown");
    let (reply, _) = within(&mut port, 5_000, kick("owner", ANN, 1, "kick"));
    assert_eq!(reply["ok"], true, "{reply}");
    port.reject(last, "unauthorized: kicked");
    port.reject(
        edit("ann", "general", "msg-1", "e6", "after"),
        "unauthorized: kicked",
    );
    assert_eq!(row(&db, "general", 1).get_str("content"), Ok("last"));
    assert_eq!(count("message_changes"), 7);
}

/// Ten changes under a clock that was an hour ahead.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_clock_that_was_ahead_does_not_keep_the_limit() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "slow", "p1", "text"));
    sent(&mut port, edit("ann", "slow", "msg-1", "e0", "text 0"));
    let ahead = DateTime::from_millis(DateTime::now().timestamp_millis() + 36_000_000);
    db.collection::<Document>("message_limits")
        .update_many(
            doc! {},
            doc! {"$set":{"changes":vec![ahead; 10], "posts":[ahead]}},
        )
        .run()
        .checked();
    for n in 1..=10 {
        sent(
            &mut port,
            edit(
                "ann",
                "slow",
                "msg-1",
                &format!("e{n}"),
                &format!("text {n}"),
            ),
        );
    }
    // The real ten count now, and the reply says how long to wait.
    let refused = port.send(edit("ann", "slow", "msg-1", "e11", "text 11"));
    let (wait, slowmode) = rate_limited(&refused).unwrap();
    assert!((1..=10_000).contains(&wait) && !slowmode, "{refused}");
    // Slowmode still counts a post that was deleted, and names its hour.
    forget_limits(&db);
    assert_eq!(port.send(delete("ann", "slow", "msg-1", "d1"))["ok"], true);
    let refused = port.send(say("ann", "slow", "p2", "again"));
    let (wait, slowmode) = rate_limited(&refused).unwrap();
    assert!(
        (3_500_000..=3_600_000).contains(&wait) && slowmode,
        "{refused}"
    );
}

/// The gateway asks this before it tells others that a member is typing.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn channel_read_also_says_who_may_post() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let (mut port, mut other) = (Port::start(&fixture), Port::start(&fixture));
    for (person, seed) in [('a', "owner"), ('b', "plain"), ('c', "muted")] {
        assert_eq!(port.send(proof(&id(person), seed, Some(0)))["revision"], 1);
    }
    assert_eq!(other.send(proof(&id('a'), "owner-2", None))["active"], true);
    let (view, post) = (1_u64 << 10, 1_u64 << 11);
    let channel = |id: &str, kind: &str, position: u16, deny: u64| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,"topic":null,
            "slowmode":0,"permissionsMode":"custom","overwrites":[{"type":"role","id":"everyone",
            "generation":null,"allow":"0","deny":deny.to_string()}]})
    };
    let catalog = |deny: u64| {
        json!([
            channel("general", "text", 0, deny),
            channel("rules", "text", 1, post),
            channel("news", "announcement", 2, 0),
            channel("staff", "text", 3, view),
            channel("talk", "voice", 4, 0)
        ])
    };
    assert_eq!(
        port.send(replace_channels("owner", 0, catalog(0)))["ok"],
        true
    );
    let ask = |port: &mut Port, seed: &str, channel: &str, post: bool| {
        let mut request = json!({"op":"channel_read","session":hash(seed),"channel":channel});
        if post {
            request["post"] = json!(true);
        }
        port.send(request)["ok"] == true
    };
    // Who may read, and who may post.
    for (seed, channel, read, write) in [
        ("owner", "general", true, true),
        ("owner", "news", true, true),
        ("owner", "staff", true, true),
        ("plain", "general", true, true),
        ("plain", "rules", true, false),
        ("plain", "news", true, false),
        ("plain", "staff", false, false),
        ("plain", "talk", false, false),
        ("plain", "missing", false, false),
        ("nobody", "general", false, false),
    ] {
        assert_eq!(
            ask(&mut port, seed, channel, false),
            read,
            "{seed} {channel}"
        );
        assert_eq!(
            ask(&mut port, seed, channel, true),
            write,
            "{seed} {channel}"
        );
    }

    // Changes through another worker count at once.
    let timeout = apply_timeout("owner-2", &id('c'), 1, 600, "t-1");
    assert!(ask(&mut port, "muted", "general", true));
    assert_eq!(other.send(timeout)["ok"], true);
    assert!(ask(&mut port, "muted", "general", false));
    let request =
        json!({"op":"channel_read","session":hash("muted"),"channel":"general","post":true});
    port.reject(request, "denied");
    assert_eq!(
        other.send(replace_channels("owner-2", 1, catalog(post)))["ok"],
        true
    );
    assert!(ask(&mut port, "plain", "general", false));
    assert!(!ask(&mut port, "plain", "general", true));
    assert_eq!(other.send(kick("owner-2", &id('b'), 1, "k-1"))["ok"], true);
    let request =
        json!({"op":"channel_read","session":hash("plain"),"channel":"general","post":true});
    port.reject(request, "unauthorized: kicked");
    for post in [json!(null), json!("yes")] {
        let request =
            json!({"op":"channel_read","session":hash("owner"),"channel":"general","post":post});
        port.reject(request, "invalid");
    }
}
