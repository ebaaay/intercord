//! Replying to, editing and deleting messages, and catching up on it.
use super::*;
use std::thread;

const OWNER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ANN: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const BOB: &str = "m_ccccccccccccccccccccccccccccccccccccccccccc";

fn say(seed: &str, channel: &str, nonce: &str, content: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":channel,"nonce":nonce,"content":content})
}

fn reply(seed: &str, channel: &str, nonce: &str, content: &str, parent: &str) -> Value {
    let mut body = say(seed, channel, nonce, content);
    body["replyTo"] = json!(parent);
    body
}

fn edit(seed: &str, channel: &str, message: &str, nonce: &str, content: &str) -> Value {
    json!({"op":"message_edit","session":hash(seed),"channel":channel,"message":message,
        "nonce":nonce,"content":content})
}

fn delete(seed: &str, channel: &str, message: &str, nonce: &str) -> Value {
    json!({"op":"message_delete","session":hash(seed),"channel":channel,"message":message,
        "nonce":nonce})
}

fn page(seed: &str, channel: &str) -> Value {
    json!({"op":"message_page","session":hash(seed),"channel":channel})
}

fn page_since(seed: &str, channel: &str, since: i64) -> Value {
    let mut body = page(seed, channel);
    body["since"] = json!(since);
    body
}

fn sign_in(port: &mut Port, tag: &str) {
    for (member, name) in [(OWNER, "owner"), (ANN, "ann"), (BOB, "bob")] {
        let reply = port.send(proof(member, &format!("{name}{tag}"), None));
        assert_eq!(reply["active"], true, "{reply}");
    }
}

/// Three members and the channels "general", "other" and "slow".
fn community(fixture: &Fixture) -> Port {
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
fn moderators(seed: &str, revision: i64, mods: &[&str], permissions: u64, general: Value) -> Value {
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
fn sent(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["replay"], false, "{reply}");
    reply["message"].clone()
}

#[track_caller]
fn repeated(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(reply["replay"], true, "{reply}");
    reply
}

fn ids(messages: &Value) -> Vec<&str> {
    let messages = messages.as_array().unwrap().iter();
    messages.map(|m| m["id"].as_str().unwrap()).collect()
}

fn row(db: &Database, channel: &str, seq: i64) -> Document {
    let mut id = key();
    id.insert("channel", channel);
    id.insert("seq", seq);
    db.collection::<Document>("messages")
        .find_one(doc! {"_id":id})
        .run()
        .checked()
        .unwrap()
}

fn deletions(db: &Database) -> Vec<Document> {
    db.collection::<Document>("audit")
        .find(doc! {"event":"message_deleted"})
        .run()
        .checked()
        .map(Checked::checked)
        .collect()
}

/// Move everything a member did in every channel into the past.
fn forget_limits(db: &Database) {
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
    // The post's own retry returns the current text as well.
    let post = say("ann", "general", "p1", "first draft");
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
    assert_eq!(left.keys().collect::<Vec<_>>(), ["_id", "deletedAt"]);
    let mut nonce = key();
    for (name, value) in [("channel", "general"), ("author", ANN), ("nonce", "p2")] {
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
    port.reject(delete("ann", "other", "msg-1", "d9"), "unauthorized");
    assert_eq!(deletions(&db).len(), 4);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn replies_name_a_message_in_the_same_channel() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    sent(&mut port, say("ann", "general", "p1", "question"));
    let request = reply("bob", "general", "r1", "answer", "msg-1");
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
    assert_eq!(newest["change"], 0);
    assert_eq!(newest["nextBefore"], 81);
    let mut older = page("bob", "general");
    older["before"] = json!(81);
    let older = port.send(older);
    assert_eq!(ids(&older["messages"]).first(), Some(&"msg-31"));
    assert_eq!(older["change"], 0);
    let still = port.send(page_since("bob", "general", 0));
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
    let back = port.send(page_since("bob-3", "general", 0));
    assert_eq!(back["change"], 6);
    assert_eq!(back["reset"], false);
    assert_eq!(back["deleted"], json!(["msg-50", "msg-55", "msg-120"]));
    assert_eq!(ids(&back["updated"]), ["msg-40", "msg-60"]);
    assert_eq!(back["updated"][0]["content"], "edited");
    assert_eq!(back["updated"][1]["parentDeleted"], true);
    assert!(!ids(&back["messages"]).contains(&"msg-120"));
    assert_eq!(back["messages"].as_array().unwrap().len(), 50);
    // Only what came after the number that the client names.
    let partly = port.send(page_since("bob-3", "general", 3));
    assert_eq!(partly["deleted"], json!(["msg-55", "msg-120"]));
    assert_eq!(ids(&partly["updated"]), ["msg-60"]);
    let current = port.send(page_since("bob-3", "general", 6));
    assert_eq!(current["updated"], json!([]));
    assert_eq!(current["deleted"], json!([]));

    // A number that the host never gave, as after a restore, means starting
    // again. So do too many changes, or too much text.
    let unknown = port.send(page_since("bob-3", "general", 7));
    assert_eq!(
        (&unknown["reset"], &unknown["change"]),
        (&json!(true), &json!(6))
    );
    let changes = db.collection::<Document>("message_changes");
    let add = |numbers: std::ops::RangeInclusive<i64>| {
        let rows = numbers.map(|change| {
            let mut id = key();
            id.insert("channel", "general");
            id.insert("change", change);
            doc! {"_id":id,"seq":1 + change % 70,"kind":"update","createdAt":DateTime::now()}
        });
        changes.insert_many(rows).run().checked();
    };
    add(7..=106);
    let hundred = port.send(page_since("bob-3", "general", 6));
    assert_eq!(hundred["reset"], false);
    assert_eq!(hundred["change"], 106);
    let more = port.send(page_since("bob-3", "general", 5));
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
    let large = port.send(page_since("bob-3", "general", 6));
    assert_eq!(large["reset"], true);

    // An older page can bring the changes as well.
    let mut both = page_since("bob-3", "general", 106);
    both["before"] = json!(50);
    assert_eq!(port.send(both)["reset"], false);
    let mut zero = page("bob-3", "general");
    zero["before"] = json!(0);
    for bad in [zero, page_since("bob-3", "general", -1)] {
        port.reject(bad, "invalid");
    }
}

/// A gateway from before this version sends the old commands and refuses a
/// whole page that has a field it does not know.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn older_gateways_get_their_old_answers() {
    let fixture = Fixture::create();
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
    let mut upload = |nonce: &str| {
        let data = if nonce == "f1" { "b25l" } else { "dHdv" };
        let mut request = attachment_upload("ann", "general", nonce, "a.txt", "text/plain", data);
        request["scoped"] = json!(true);
        let reply = port.send(request);
        reply["attachment"]["id"].as_str().unwrap().to_owned()
    };
    let (one, two) = (upload("f1"), upload("f2"));
    let with = |nonce: &str, files: Value| {
        let mut request = say("ann", "general", nonce, "");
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
        assert_eq!(row(&db, "general", n).len(), 2);
        let audited = deletions(&db)
            .iter()
            .filter(|row| row.get_i64("seq") == Ok(n))
            .count();
        assert_eq!(audited, usize::from(second["ok"] == true));
        forget_limits(&db);
    }
    let seen = port.send(page_since("ann", "general", 0));
    assert_eq!(seen["messages"], json!([]));
    // One number for each change, without gaps.
    let numbers = db
        .collection::<Document>("message_changes")
        .count_documents(doc! {})
        .run()
        .checked();
    assert_eq!(seen["change"], json!(numbers));
}

/// The deletion and a role change meet in the database: whichever commits
/// second sees the other.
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
    other.reject(delete("bob-2", "general", "msg-2", "d2"), "unauthorized");
    assert_eq!(row(&db, "general", 2).get_str("content"), Ok("two"));
    assert_eq!(deletions(&db).len(), 1);
}
