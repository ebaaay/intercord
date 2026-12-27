//! Attachments: access, retries and limits.
use super::attachment_permission::file_id;
use super::*;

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
