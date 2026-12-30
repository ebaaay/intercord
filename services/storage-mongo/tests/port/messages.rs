//! Text-channel messages and their history.
use super::*;

fn message_sequences(page: &Value) -> Vec<i64> {
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| {
            message["id"]
                .as_str()
                .unwrap()
                .strip_prefix("msg-")
                .unwrap()
                .parse::<i64>()
                .unwrap()
        })
        .collect()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn paginated_member_history_uses_sequences_and_keeps_departed_authors() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds and removes messages by hand");
    let a = format!("m_{}", "a".repeat(43));
    let b = format!("m_{}", "b".repeat(43));
    let c = format!("m_{}", "c".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "page-a", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&b, "page-b", Some(0)))["revision"] == 1);
    assert!(port.send(proof(&c, "page-c", Some(0)))["revision"] == 1);
    assert!(port.send(json!({"op":"leave","session":hash("page-c")}))["ok"] == true);
    port.reject(history_page("page-c", None), "unauthorized");

    // Seed a durable channel with sequence gaps and rows that were deleted
    // after insertion. A departed author remains on retained rows without
    // returning to the active roster.
    let db = fixture.database();
    let now = DateTime::now();
    let rows: Vec<_> = (1_i64..=65)
        .map(|seq| {
            let author = if seq == 2 || seq == 64 {
                &c
            } else if seq % 3 == 0 {
                &b
            } else {
                &a
            };
            doc! {
                "_id":{"origin":ORIGIN,"community":COMMUNITY,"channel":"general","seq":seq},
                "author":author,
                "content":format!("seeded {seq}"),
                "createdAt":DateTime::from_millis(now.timestamp_millis() + seq * 1_000)
            }
        })
        .collect();
    db.collection::<Document>("messages")
        .insert_many(rows)
        .run()
        .checked();
    db.collection::<Document>("messages")
        .delete_many(doc! {"_id.seq":{"$in":[10_i64,50_i64,60_i64,61_i64]}})
        .run()
        .checked();

    let active = json!([a, b]);
    let first = port.send(history_page("page-a", None));
    assert_eq!(first["members"], active);
    let first_sequences = message_sequences(&first);
    assert_eq!(first_sequences.len(), 50);
    assert!(first_sequences.windows(2).all(|pair| pair[0] < pair[1]));
    assert_eq!(
        first_sequences,
        (13_i64..=65)
            .filter(|seq| ![50, 60, 61].contains(seq))
            .collect::<Vec<_>>()
    );
    assert_eq!(first["authors"], json!([a, b, c]));
    let cursor = first["nextBefore"]
        .as_i64()
        .expect("expected an older page");
    assert_eq!(cursor, 13);

    // The unparameterized legacy reply keeps its exact shape and members map,
    // while deriving stable message IDs from each row's persisted sequence.
    let legacy = port.send(history("page-a"));
    assert_eq!(
        legacy,
        json!({"ok": true, "members": [a, b, c], "messages": first["messages"]})
    );
    assert_eq!(legacy["messages"].as_array().unwrap().len(), 50);
    assert_eq!(message_sequences(&legacy), first_sequences);

    // Deleting the row that produced the cursor must not invalidate it: the
    // keyset query uses the persisted sequence value only.
    db.collection::<Document>("messages")
        .delete_one(doc! {"_id.seq": 13_i64})
        .run()
        .checked();

    let second = port.send(history_page("page-b", Some(cursor)));
    assert_eq!(second["members"], active);
    let second_sequences = message_sequences(&second);
    assert_eq!(
        second_sequences,
        (1_i64..13).filter(|seq| *seq != 10).collect::<Vec<_>>()
    );
    assert_eq!(second["authors"], json!([a, b, c]));
    assert_eq!(second["nextBefore"], Value::Null);
    assert!(second["members"]
        .as_array()
        .unwrap()
        .iter()
        .all(|id| id != &c));
    assert!(second["authors"]
        .as_array()
        .unwrap()
        .iter()
        .any(|id| id == &c));

    let mut combined = second_sequences;
    combined.extend(first_sequences);
    combined.sort_unstable();
    assert_eq!(combined.len(), 61);
    assert!(combined.windows(2).all(|pair| pair[0] < pair[1]));

    // Malformed commands and invalid cursor values fail before touching Mongo.
    port.reject(
        json!({"op":"history_page","session":hash("page-a"),"channel":"general","before":0}),
        "invalid",
    );
    port.reject(
        json!({"op":"history_page","session":hash("page-a"),"channel":"general","before":null}),
        "invalid",
    );
    port.reject(
        json!({"op":"history_page","session":hash("page-a"),"channel":"general","extra":1}),
        "invalid",
    );

    // Authorization is rechecked on cursor pages and never falls back to an
    // anonymous read when a session is revoked.
    assert!(port.send(json!({"op":"revoke","session":hash("page-a")}))["ok"] == true);
    port.reject(history_page("page-a", Some(cursor)), "unauthorized");
    assert_eq!(
        port.send(history_page("page-b", Some(cursor)))["messages"],
        second["messages"]
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn history_and_post_use_channel_local_sequences() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it adds a message by hand");
    let a = format!("m_{}", "a".repeat(43));
    let mut port = Port::start(&fixture);
    assert!(port.send(proof(&a, "channel-a", Some(0)))["revision"] == 1);
    let first = port.send(post("channel-a", "general one"));
    assert!(first["ok"] == true && first["message"]["id"] == "msg-1");

    // A channel sequence must not be inferred from the scope-wide write
    // fence. Even a replay remains valid when that counter lags.
    let db = fixture.database();
    db.collection::<Document>("chat_counters")
        .update_one(doc! {"_id":key()}, doc! {"$set":{"next":0_i64}})
        .run()
        .checked();
    let replayed = port.send(post("channel-a", "general one"));
    assert!(replayed["replay"] == true && replayed["message"]["id"] == "msg-1");

    let now = DateTime::now();
    db.collection::<Document>("messages")
        .insert_one(doc! {
            "_id":{"origin":ORIGIN,"community":COMMUNITY,"channel":"other","seq":1_i64},
            "author":&a,"content":"other channel","createdAt":now,
            "messageId":"1","bucket":now.timestamp_millis().div_euclid(86_400_000)
        })
        .run()
        .checked();
    db.collection::<Document>("chat_counters")
        .update_one(doc! {"_id":key()}, doc! {"$set":{"next":5_i64}})
        .run()
        .checked();

    let history_before = port.send(history("channel-a"));
    let messages = history_before["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["id"], "msg-1");

    let mut request = post("channel-a", "general two");
    request["nonce"] = json!("second");
    let second = port.send(request);
    assert_eq!(second["message"]["id"], "msg-2");

    let history_after = port.send(history("channel-a"));
    let ids: Vec<_> = history_after["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|message| message["id"].clone())
        .collect();
    assert_eq!(ids, vec![json!("msg-1"), json!("msg-2")]);
}
