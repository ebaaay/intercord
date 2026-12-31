//! Attachments: access, retries and limits.
use super::attachment_permission::file_id;
use super::message_actions::{
    community, delete, edit, forget_limits, page, page_since, say, sent, ANN,
};
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::thread;

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn attachments_require_current_channel_access_and_replay_nonces() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let uploader = format!("m_{}", "b".repeat(43));
    let other = format!("m_{}", "c".repeat(43));
    let victim = format!("m_{}", "d".repeat(43));
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "attachment-owner"),
        (&uploader, "attachment-uploader"),
        (&other, "attachment-other"),
        (&victim, "attachment-victim"),
    ] {
        assert_eq!(
            port.send(proof(id, seed, Some(0)))["revision"],
            1,
            "join {seed}"
        );
    }

    let data = "aGVsbG8=";
    let nonce = test_nonce();
    let digest = hex::encode(Sha256::digest(b"hello"));
    let created = port.send(attachment_upload(
        "attachment-uploader",
        "general",
        &nonce,
        "hello.txt",
        "text/plain",
        data,
    ));
    let attachment_id = file_id(&created);
    // An ID made from the bytes would tell others that they are stored here.
    assert!(!attachment_id.contains(&digest));
    assert_eq!(created["attachment"]["channelId"], "general");
    assert_eq!(created["attachment"]["size"], 5);
    assert_eq!(created["replay"], false);
    assert_eq!(
        fs::read_dir(fixture.dir.join("objects")).unwrap().count(),
        1,
        "the configured object directory should contain the immutable upload"
    );

    let retry = port.send(attachment_upload(
        "attachment-uploader",
        "general",
        &nonce,
        "hello.txt",
        "text/plain",
        data,
    ));
    assert_eq!(retry["replay"], true);
    assert_eq!(retry["attachment"], created["attachment"]);
    port.reject(
        attachment_upload(
            "attachment-uploader",
            "general",
            &nonce,
            "hello.txt",
            "text/plain",
            "d29ybGQ=",
        ),
        "conflict",
    );

    // No message uses the file yet, so only its uploader can read it.
    port.reject(attachment_get("attachment-other", &attachment_id), "denied");
    assert_eq!(
        port.send(attachment_get("attachment-uploader", &attachment_id))["attachment"]["id"],
        attachment_id
    );

    // Files from before that rule keep their ID, also for a repeated upload.
    let db = fixture.database();
    let legacy_id = format!("att-{digest}");
    let mut id = key();
    id.insert("attachment", &attachment_id);
    let files = db.collection::<Document>("attachments");
    let row = files.find_one_and_delete(doc! {"_id":&id}).run();
    let mut row = row.checked().unwrap();
    id.insert("attachment", &legacy_id);
    row.insert("_id", id);
    files.insert_one(row).run().checked();
    let receipts = db.collection::<Document>("attachment_nonces");
    receipts
        .update_one(
            doc! {"attachment":&attachment_id},
            doc! {"$set":{"attachment":&legacy_id}},
        )
        .run()
        .checked();
    let attachment_id = legacy_id;
    let legacy = attachment_upload(
        "attachment-uploader",
        "general",
        &nonce,
        "hello.txt",
        "text/plain",
        data,
    );
    let legacy = port.send(legacy);
    assert_eq!(legacy["replay"], true);
    assert_eq!(legacy["attachment"]["id"], attachment_id);

    let scoped_nonce = test_nonce();
    let mut scoped = attachment_upload(
        "attachment-uploader",
        "general",
        &scoped_nonce,
        "hello.txt",
        "text/plain",
        data,
    );
    scoped["scoped"] = json!(true);
    let mut independent = scoped.clone();
    independent["session"] = json!(hash("attachment-other"));
    let first_scoped = port.send(scoped.clone());
    let second_scoped = port.send(independent);
    let scoped_id = first_scoped["attachment"]["id"].as_str().unwrap();
    assert_ne!(scoped_id, attachment_id);
    assert_ne!(
        first_scoped["attachment"]["id"],
        second_scoped["attachment"]["id"]
    );
    assert_eq!(first_scoped["attachment"]["sha256"], digest);
    assert_eq!(second_scoped["attachment"]["sha256"], digest);
    let scoped_retry = port.send(scoped);
    assert_eq!(scoped_retry["replay"], true);
    assert_eq!(scoped_retry["attachment"], first_scoped["attachment"]);

    let mut with_attachment = post("attachment-uploader", "");
    with_attachment["attachments"] = json!([scoped_id]);
    let mut wrong_author = with_attachment.clone();
    wrong_author["session"] = json!(hash("attachment-other"));
    port.reject(wrong_author, "invalid");

    let mut duplicate = with_attachment.clone();
    duplicate["attachments"] = json!([scoped_id, scoped_id]);
    port.reject(duplicate, "invalid");

    let mut missing = with_attachment.clone();
    missing["attachments"] = json!([format!("att-{}", "e".repeat(64))]);
    port.reject(missing.clone(), "invalid");

    let sent = port.send(with_attachment.clone());
    assert_eq!(sent["replay"], false);
    assert_eq!(sent["message"]["id"], "msg-1");
    assert_eq!(sent["message"]["content"], "");
    assert_eq!(
        sent["message"]["attachments"],
        json!([{
            "id": scoped_id, "filename": "hello.txt", "contentType": "text/plain", "size": 5, "sha256": digest
        }])
    );
    let replay = port.send(with_attachment.clone());
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["message"], sent["message"]);
    port.reject(post("attachment-uploader", "different payload"), "conflict");
    port.reject(missing, "conflict");
    assert_eq!(
        port.send(attachment_get("attachment-other", scoped_id))["attachment"],
        first_scoped["attachment"]
    );
    let page = port.send(history_page("attachment-other", None));
    assert_eq!(page["messages"], json!([sent["message"]]));

    let channels = json!([
        {
            "id":"general",
            "overwrites":[{
                "type":"member","id":&other,"generation":1,"allow":"0","deny":"1024"
            }]
        },
        {"id":"files","name":"files","type":"text","parentId":null,
         "position":1,"topic":null,"slowmode":0,"overwrites":[]}
    ]);
    assert_eq!(
        port.send(replace_channels("attachment-owner", 0, channels)),
        json!({"ok":true,"revision":1})
    );
    port.reject(attachment_get("attachment-other", scoped_id), "denied");
    let mut wrong_channel = with_attachment.clone();
    wrong_channel["channel"] = json!("files");
    port.reject(wrong_channel, "invalid");

    assert_eq!(
        port.send(apply_timeout(
            "attachment-owner",
            &victim,
            1,
            60,
            "attachment-timeout"
        ))["ok"],
        true
    );
    // Reading goes on, but nothing new can be stored.
    assert_eq!(
        port.send(attachment_get("attachment-victim", scoped_id))["ok"],
        true
    );
    let late = attachment_upload(
        "attachment-victim",
        "general",
        &test_nonce(),
        "late.txt",
        "text/plain",
        "aGk=",
    );
    port.reject(late, "denied");

    assert_eq!(
        port.send(json!({"op":"leave","session":hash("attachment-uploader")}))["ok"],
        true
    );
    port.reject(
        attachment_get("attachment-uploader", &attachment_id),
        "unauthorized",
    );
    port.reject(with_attachment, "unauthorized");
    assert_counts(
        &fixture.database(),
        &[
            ("attachments", 3),
            ("attachment_nonces", 3),
            ("messages", 1),
            ("nonces", 1),
        ],
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn attachment_limits_apply_to_new_writes_after_restart() {
    let fixture = Fixture::create();
    let member = format!("m_{}", "a".repeat(43));
    for (name, value) in [
        ("INTERCORD_ATTACHMENT_MAX_BYTES", "0"),
        ("INTERCORD_ATTACHMENT_MAX_FILES", "5"),
    ] {
        let output = command(&fixture)
            .env(name, value)
            .arg("--check")
            .output()
            .unwrap();
        assert!(!output.status.success());
        assert!(output.stderr.is_empty() && output.stdout.is_empty());
    }

    let mut original = Port::start(&fixture);
    let seed = "attachment-policy-original";
    assert_eq!(original.send(proof(&member, seed, Some(0)))["active"], true);
    let mut hello = attachment_upload(
        seed,
        "general",
        &test_nonce(),
        "hello.txt",
        "text/plain",
        "aGVsbG8=",
    );
    let mut bye = attachment_upload(
        seed,
        "general",
        &test_nonce(),
        "bye.txt",
        "text/plain",
        "Ynll",
    );
    hello["scoped"] = json!(true);
    bye["scoped"] = json!(true);
    let first = original.send(hello.clone());
    let second = original.send(bye.clone());
    let first_id = first["attachment"]["id"].as_str().unwrap();
    let second_id = second["attachment"]["id"].as_str().unwrap();
    let mut post_with_two = post(seed, "");
    post_with_two["attachments"] = json!([first_id, second_id]);
    let sent = original.send(post_with_two.clone());
    assert_eq!(sent["replay"], false);
    drop(original);

    let mut restricted = command(&fixture);
    restricted
        .env("INTERCORD_ATTACHMENT_MAX_BYTES", "3")
        .env("INTERCORD_ATTACHMENT_MAX_FILES", "1");
    let mut restarted = Port::start_configured(restricted, 3, 1);
    let seed = "attachment-policy-restarted";
    assert_eq!(restarted.send(proof(&member, seed, None))["active"], true);

    hello["session"] = json!(hash(seed));
    let replay = restarted.send(hello.clone());
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["attachment"], first["attachment"]);
    hello["nonce"] = json!(test_nonce());
    restarted.reject(hello, "invalid");
    assert_eq!(
        restarted.send(attachment_get(seed, first_id))["attachment"],
        first["attachment"]
    );

    bye["session"] = json!(hash(seed));
    bye["nonce"] = json!(test_nonce());
    let boundary_upload = restarted.send(bye);
    assert_eq!(boundary_upload["attachment"]["size"], 3);
    assert_eq!(boundary_upload["replay"], false);

    post_with_two["session"] = json!(hash(seed));
    let replay = restarted.send(post_with_two.clone());
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["message"], sent["message"]);
    let history = restarted.send(history_page(seed, None));
    assert_eq!(history["messages"], json!([sent["message"]]));

    post_with_two["nonce"] = json!(test_nonce());
    restarted.reject(post_with_two.clone(), "invalid");
    post_with_two["attachments"] = json!([boundary_upload["attachment"]["id"]]);
    assert_eq!(restarted.send(post_with_two)["message"]["id"], "msg-2");
    assert_counts(
        &fixture.database(),
        &[
            ("attachments", 3),
            ("attachment_nonces", 3),
            ("messages", 2),
            ("nonces", 2),
        ],
    );
}

fn picture(seed: &str, content_type: &str, data: &str) -> Value {
    attachment_upload(seed, "general", &test_nonce(), "a", content_type, data)
}

fn with(mut request: Value, extras: &[&str]) -> Value {
    request["with"] = json!(extras);
    request
}

/// Width and height of each file in a message, if the answer has them.
fn sides(message: &Value) -> Vec<Option<(u64, u64)>> {
    let files = message["attachments"].as_array().unwrap().iter();
    let sides = files.map(|file| {
        let side = |name: &str| file.get(name).map(|side| side.as_u64().unwrap());
        let sides = side("width").zip(side("height"));
        let fields = file.as_object().unwrap().len();
        assert_eq!(fields, if sides.is_some() { 7 } else { 5 }, "{file}");
        sides
    });
    sides.collect()
}

fn measured(db: &Database) -> Vec<Document> {
    let rows = db.collection::<Document>("attachment_dimensions");
    let rows = rows.find(doc! {}).run().checked();
    rows.map(Checked::checked).collect()
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn pages_give_the_dimensions_of_pictures_only_to_who_asks() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    // One that is no picture, two that cannot be measured, and one of no size.
    let files = [
        ("image/png", png(640, 480)),
        ("image/png", "aGVsbG8=".into()),
        ("text/plain", png(640, 480)),
        ("image/png", png(0, 0)),
    ];
    let files = files.map(|(kind, data)| {
        let reply = port.send(picture("ann", kind, &data));
        assert_eq!(reply["attachment"].as_object().unwrap().len(), 8, "{reply}");
        reply["attachment"]["id"].clone()
    });
    assert_eq!(measured(&db).len(), 1);
    let mut request = say("ann", "general", "p1", "");
    request["attachments"] = json!(files);
    let known = vec![Some((640, 480)), None, None, None];
    // The answers to a post, a repeat and an edit have none.
    assert_eq!(sides(&sent(&mut port, request.clone())), [None; 4]);
    request["current"] = json!(true);
    assert_eq!(sides(&port.send(request)["message"]), [None; 4]);

    let asked = with(page("bob", "general"), &["dimensions"]);
    assert_eq!(sides(&port.send(asked.clone())["messages"][0]), known);
    for other in [
        page("bob", "general"),
        with(page("bob", "general"), &["reactions", "pins", "mentions"]),
        history_page("bob", None),
        history("bob"),
    ] {
        assert_eq!(sides(&port.send(other)["messages"][0]), [None; 4]);
    }
    let edited = sent(&mut port, edit("ann", "general", "msg-1", "e1", "text"));
    assert_eq!(sides(&edited), [None; 4]);
    let changed = page_since("bob", "general", "0");
    assert_eq!(sides(&port.send(changed.clone())["updated"][0]), [None; 4]);
    let changed = port.send(with(changed, &["dimensions"]));
    assert_eq!(sides(&changed["updated"][0]), known);
    port.reject(with(page("bob", "general"), &["dimensions"; 2]), "invalid");
    port.reject(
        with(page("nobody", "general"), &["dimensions"]),
        "unauthorized",
    );

    // What an older worker stored has no row.
    let rows = db.collection::<Document>("attachment_dimensions");
    let row = rows.find_one_and_delete(doc! {}).run().checked().unwrap();
    assert_eq!(sides(&port.send(asked.clone())["messages"][0]), [None; 4]);
    rows.insert_one(&row).run().checked();

    // They go with the message, unless an older worker deletes it.
    forget_limits(&db);
    let gone = port.send(delete("ann", "general", "msg-1", "d1"));
    assert_eq!(gone["ok"], true, "{gone}");
    assert!(measured(&db).is_empty());
    rows.insert_one(&row).run().checked();
    let output = command(&fixture).arg("--verify").output().unwrap();
    let said = String::from_utf8(output.stdout).unwrap();
    assert_eq!(output.status.code(), Some(0), "{said}");
    let note = "Note attachment_dimensions: dimensions that an older worker left";
    assert!(said.contains(note), "{said}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_repeated_or_refused_upload_adds_no_dimensions() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let mut other = Port::start(&fixture);
    let joined = other.send(proof(ANN, "ann-2", None));
    assert_eq!(joined["active"], true, "{joined}");

    // At the same time through two workers, and once more afterwards.
    let request = picture("ann", "image/png", &png(640, 480));
    let mut same = request.clone();
    same["session"] = json!(hash("ann-2"));
    let [first, second] = thread::scope(|scope| {
        let first = scope.spawn(|| port.send(request.clone()));
        let second = other.send(same);
        [first.join().unwrap(), second]
    });
    assert_eq!(first["ok"], true, "{first}");
    assert_eq!(first["attachment"], second["attachment"]);
    assert_ne!(first["replay"], second["replay"]);
    assert_eq!(port.send(request.clone())["replay"], true);
    let mut changed = request;
    changed["data"] = json!(png(641, 480));
    port.reject(changed, "conflict");
    port.reject(picture("nobody", "image/png", &png(1, 1)), "unauthorized");
    let timeout = apply_timeout("owner", ANN, 1, 60, "timeout");
    assert_eq!(port.send(timeout)["ok"], true);
    port.reject(picture("ann", "image/png", &png(1, 1)), "denied");
    let rows = measured(&db);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].get_i32("width"), Ok(640));
}

/// The receipt is the last thing that an upload writes.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_upload_that_fails_halfway_leaves_no_dimensions() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    let receipts = doc! {"failCommands":["insert"], "namespace":"intercord.attachment_nonces"};
    let request = picture("ann", "image/png", &png(640, 480));

    let mut lasting = receipts.clone();
    lasting.insert("errorCode", 8000);
    fixture.fail_commands("alwaysOn", lasting);
    port.reject(request.clone(), "unavailable");
    fixture.fail_commands("off", doc! {});
    assert!(measured(&db).is_empty());

    // The driver runs the whole transaction again.
    let mut passing = receipts;
    passing.extend(doc! {"errorCode":112, "errorLabels":["TransientTransactionError"]});
    fixture.fail_commands(doc! {"times":1}, passing);
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    assert_eq!(measured(&db).len(), 1);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_picture_that_is_shown_turned_has_the_sides_of_the_turned_one() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = community(&fixture);
    // The part that the client keeps, with an orientation of 6.
    let exif =
        b"\0\0\0\x1aeXIfMM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0\0\0\0\0";
    let upright = STANDARD.decode(png(23, 41)).unwrap();
    let turned = STANDARD.encode([&upright[..], exif].concat());
    let reply = port.send(picture("ann", "image/png", &turned));
    let mut request = say("ann", "general", "p1", "");
    request["attachments"] = json!([reply["attachment"]["id"]]);
    sent(&mut port, request);

    let [row] = &measured(&db)[..] else {
        panic!("one picture has one row");
    };
    assert_eq!(
        (row.get_i32("width"), row.get_i32("height")),
        (Ok(41), Ok(23))
    );
    let page = port.send(with(page("bob", "general"), &["dimensions"]));
    assert_eq!(sides(&page["messages"][0]), [Some((41, 23))]);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn dimensions_come_back_with_a_backup() {
    let fixture = Fixture::create();
    let mut port = community(&fixture);
    let files = [png(640, 480), "aGVsbG8=".into()]
        .map(|data| port.send(picture("ann", "image/png", &data))["attachment"]["id"].clone());
    let mut request = say("ann", "general", "p1", "");
    request["attachments"] = json!(files);
    sent(&mut port, request);
    let (backup, _) = super::backup::saved(&fixture, &super::backup::target(&fixture));
    assert_eq!(
        super::backup::rows(&backup, "attachment_dimensions").len(),
        1
    );

    let place = Fixture::empty(&[]);
    let output = super::restore::restore(&place, &backup).output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    let mut port = Port::start(&place);
    assert_eq!(port.send(proof(ANN, "ann-2", None))["active"], true);
    let asked = with(page("ann-2", "general"), &["dimensions"]);
    let page = port.send(asked.clone());
    assert_eq!(sides(&page["messages"][0]), [Some((640, 480)), None]);

    // A row that no worker writes closes only the pages that ask for it.
    place.skip_final_check("it damages a row by hand");
    let rows = place.database();
    let rows = rows.collection::<Document>("attachment_dimensions");
    let damage = rows.update_one(doc! {}, doc! {"$set":{"width":0}});
    assert_eq!(damage.run().checked().modified_count, 1);
    port.reject(asked, "unavailable");
    assert_eq!(
        port.send(super::message_actions::page("ann-2", "general"))["ok"],
        true
    );
}
