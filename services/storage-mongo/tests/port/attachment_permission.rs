//! Who may upload and post files, who may read them before a message uses them,
//! and uploads that race with a kick or a role change.
use super::*;
use std::{
    thread,
    time::{Duration, Instant},
};

pub const SEND: u64 = 1 << 11;
const MANAGE_MESSAGES: u64 = 1 << 13;
pub const ATTACH: u64 = 1 << 15;
/// Everyone may see channels and read their history.
const READ: u64 = 1 << 10 | 1 << 16;

pub fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

pub fn join(port: &mut Port, id: &str, seed: &str) {
    assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1, "{seed}");
}

pub fn resume(port: &mut Port, id: &str, seed: &str) {
    assert_eq!(port.send(proof(id, seed, None))["active"], true, "{seed}");
}

pub fn accepted(port: &mut Port, request: Value) -> Value {
    let reply = port.send(request);
    assert_eq!(reply["ok"], true, "{reply}");
    reply
}

pub fn upload_to(seed: &str, channel: &str, nonce: &str, data: &str) -> Value {
    let mut request = attachment_upload(seed, channel, nonce, "file.bin", "text/plain", data);
    request["scoped"] = json!(true);
    request
}

pub fn file_id(reply: &Value) -> String {
    reply["attachment"]["id"].as_str().unwrap().to_owned()
}

pub fn post_with(seed: &str, channel: &str, nonce: &str, file: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":channel,"nonce":nonce,
        "content":"","attachments":[file]})
}

/// Set the permissions of everyone, which every test member without a role has.
fn everyone(seed: &str, revision: i64, permissions: u64, overwrites: Value) -> Value {
    json!({
        "op":"replace_roles","session":hash(seed),"revision":revision,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,
            "hoist":false,"permissions":permissions.to_string()}],
        "assignments":[],
        "channels":[{"id":"general","overwrites":overwrites}]
    })
}

fn for_member(id: &str, allow: u64, deny: u64) -> Value {
    json!([{"type":"member","id":id,"generation":1,
        "allow":allow.to_string(),"deny":deny.to_string()}])
}

fn flags(port: &mut Port, seed: &str, channel: &str) -> [Value; 2] {
    let reply = port.send(json!({"op":"channels","session":hash(seed)}));
    let entries = reply["channels"].as_array().unwrap();
    let entry = entries.iter().find(|entry| entry["id"] == channel).unwrap();
    [entry["canSend"].clone(), entry["canAttach"].clone()]
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn files_need_their_own_permission() {
    let fixture = Fixture::create();
    let [owner, author] = ['a', 'b'].map(member);
    let mut port = Port::start(&fixture);
    join(&mut port, &owner, "owner");
    join(&mut port, &author, "author");
    let mut channels = forum_channels("Read first", forum_tags(&[("bug", "Bug", false, false)]));
    channels.as_array_mut().unwrap().extend([
        json!({"id":"news","name":"news","type":"announcement","parentId":null,
            "position":2,"topic":null,"slowmode":0,"overwrites":[]}),
        json!({"id":"voice","name":"voice","type":"voice","parentId":null,
            "position":3,"topic":null,"slowmode":0,"overwrites":[]}),
    ]);
    accepted(&mut port, replace_channels("owner", 0, channels));

    let [upload_nonce, post_nonce] = [test_nonce(), test_nonce()];
    let upload = upload_to("author", "general", &upload_nonce, "aGVsbG8=");
    let first = accepted(&mut port, upload.clone());
    let waiting = upload_to("author", "general", &test_nonce(), "Ynll");
    let waiting = accepted(&mut port, waiting);
    let posted = accepted(
        &mut port,
        post_with("author", "general", &post_nonce, &file_id(&first)),
    );

    let none = json!([]);
    for (step, (permissions, overwrites, allowed)) in [
        (READ | SEND, none.clone(), false),
        (READ | SEND, for_member(&author, ATTACH, 0), true),
        (READ | SEND | ATTACH, for_member(&author, 0, ATTACH), false),
        (READ | SEND | ATTACH, none.clone(), true),
    ]
    .into_iter()
    .enumerate()
    {
        let revision = i64::try_from(step).unwrap() + 1;
        accepted(
            &mut port,
            everyone("owner", revision, permissions, overwrites),
        );
        assert_eq!(
            flags(&mut port, "author", "general"),
            [json!(true), json!(allowed)]
        );
        // Text never depends on it, and the owner always has it.
        let mut text = post("author", "Only text");
        text["nonce"] = json!(test_nonce());
        accepted(&mut port, text);
        accepted(
            &mut port,
            upload_to("owner", "general", &test_nonce(), "b3duZXI="),
        );

        let requests = [
            upload_to("author", "general", &test_nonce(), "bmV3"),
            // Exact retries need the permission as well.
            upload.clone(),
            post_with("author", "general", &post_nonce, &file_id(&first)),
            post_with("author", "general", &test_nonce(), &file_id(&waiting)),
        ];
        for request in requests {
            if allowed {
                accepted(&mut port, request);
            } else {
                port.reject(request, "denied");
            }
        }
        // Losing the permission does not hide files that are already posted.
        accepted(&mut port, attachment_get("author", &file_id(&first)));
    }
    let replay = accepted(
        &mut port,
        post_with("author", "general", &post_nonce, &file_id(&first)),
    );
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["message"], posted["message"]);

    // Files alone are not enough, and an announcement needs its own right too.
    accepted(&mut port, everyone("owner", 5, READ | ATTACH, none.clone()));
    let request = upload_to("author", "general", &test_nonce(), "bmV3");
    port.reject(request.clone(), "denied");
    assert_eq!(
        flags(&mut port, "author", "general"),
        [json!(false), json!(false)]
    );
    for (revision, extra, allowed) in [(6, 0, false), (7, MANAGE_MESSAGES, true)] {
        let permissions = READ | SEND | ATTACH | extra;
        accepted(
            &mut port,
            everyone("owner", revision, permissions, none.clone()),
        );
        assert_eq!(
            flags(&mut port, "author", "news"),
            [json!(allowed), json!(allowed)]
        );
        let request = upload_to("author", "news", &test_nonce(), "bmV3");
        if allowed {
            let file = file_id(&accepted(&mut port, request));
            accepted(&mut port, post_with("author", "news", &test_nonce(), &file));
        } else {
            port.reject(request, "denied");
        }
    }
    // No other channel takes messages, so none takes files, not even the owner's.
    for channel in ["help", "voice", "missing"] {
        let request = upload_to("owner", channel, &test_nonce(), "bmV3");
        port.reject(request, "denied");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn unposted_files_belong_to_their_uploader() {
    let fixture = Fixture::create();
    let [owner, author, reader] = ['a', 'b', 'c'].map(member);
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    join(&mut one, &owner, "owner");
    join(&mut one, &author, "author");
    join(&mut one, &reader, "reader");
    resume(&mut two, &author, "author-2");
    resume(&mut two, &reader, "reader-2");

    let request = upload_to("author", "general", &test_nonce(), "aGVsbG8=");
    let first = accepted(&mut one, request.clone());
    let file = file_id(&first);
    // Not even the owner, and not through another worker.
    one.reject(attachment_get("owner", &file), "denied");
    two.reject(attachment_get("reader-2", &file), "denied");
    // The same answer as for a file that does not exist.
    let missing = format!("att-{}", "e".repeat(64));
    two.reject(attachment_get("reader-2", &missing), "denied");
    for (port, seed) in [(&mut one, "author"), (&mut two, "author-2")] {
        let read = accepted(port, attachment_get(seed, &file));
        assert_eq!(read["attachment"], first["attachment"]);
    }

    // A refused post leaves the file as it was.
    let mut wrong = post_with("author-2", "general", &test_nonce(), &file);
    wrong["attachments"] = json!([file, missing]);
    two.reject(wrong, "invalid");
    two.reject(attachment_get("reader-2", &file), "denied");

    // Losing the permission between upload and post stops the post only.
    accepted(&mut one, everyone("owner", 0, READ | SEND, json!([])));
    let nonce = test_nonce();
    let message = |seed| post_with(seed, "general", &nonce, &file);
    two.reject(message("author-2"), "denied");
    two.reject(attachment_get("reader-2", &file), "denied");
    accepted(&mut two, attachment_get("author-2", &file));
    accepted(
        &mut one,
        everyone("owner", 1, READ | SEND | ATTACH, json!([])),
    );
    let sent = accepted(&mut two, message("author-2"));
    let replay = accepted(&mut one, message("author"));
    assert_eq!(
        (&sent["replay"], &replay["replay"]),
        (&json!(false), &json!(true))
    );
    assert_eq!(replay["message"], sent["message"]);
    for (port, seed) in [(&mut one, "owner"), (&mut two, "reader-2")] {
        let read = accepted(port, attachment_get(seed, &file));
        assert_eq!(read["attachment"], first["attachment"]);
    }
    // Repeating the upload does not close it again.
    let mut again = request.clone();
    again["session"] = json!(hash("author-2"));
    assert_eq!(accepted(&mut two, again)["replay"], true);
    accepted(&mut two, attachment_get("reader-2", &file));

    // A kick between upload and post stops both the post and the file.
    let kept = file_id(&accepted(
        &mut one,
        upload_to("author", "general", &test_nonce(), "a2VwdA=="),
    ));
    accepted(&mut one, kick("owner", &author, 1, "kick"));
    for request in [
        post_with("author-2", "general", &test_nonce(), &kept),
        attachment_get("author-2", &kept),
        upload_to("author-2", "general", &test_nonce(), "bGF0ZQ=="),
    ] {
        two.reject(request, "unauthorized: kicked");
    }

    // Both states survive a restart.
    drop((one, two));
    let mut port = Port::start(&fixture);
    resume(&mut port, &reader, "reader-3");
    accepted(&mut port, attachment_get("reader-3", &file));
    port.reject(attachment_get("reader-3", &kept), "denied");
    assert_eq!(
        port.send(proof(&author, "author-3", Some(2)))["revision"],
        3
    );
    let kept_post = post_with("author-3", "general", &test_nonce(), &kept);
    accepted(&mut port, kept_post);
    accepted(&mut port, attachment_get("reader-3", &kept));
}

/// A deletion closes the files of that message only, and an upgrade never opens
/// or changes what a deletion has left.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn deleting_a_message_closes_only_its_own_files() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let [owner, author, reader] = ['a', 'b', 'c'].map(member);
    let mut port = Port::start(&fixture);
    for (id, seed) in [(&owner, "owner"), (&author, "author"), (&reader, "reader")] {
        join(&mut port, id, seed);
    }
    let everyone = ["owner", "author", "reader"];
    let upload = |port: &mut Port, data: &str| {
        let request = upload_to("author", "general", &test_nonce(), data);
        file_id(&accepted(port, request))
    };
    // One in the message, one in another as well, one without a message.
    let [gone, shared, pending] = ["b25l", "dHdv", "c2l4"].map(|data| upload(&mut port, data));
    let post = |files: Value| {
        let mut request = post_with("author", "general", &test_nonce(), "");
        request["attachments"] = files;
        request
    };
    let first = accepted(&mut port, post(json!([gone, shared])));
    accepted(&mut port, post(json!([shared])));
    let state = |file: &str| {
        db.collection::<Document>("attachments")
            .find_one(doc! {"_id.attachment":file})
            .run()
            .checked()
            .unwrap()
    };
    // As an older worker left it. A deletion does not depend on the upgrade.
    db.collection::<Document>("attachments")
        .update_one(doc! {"_id.attachment":&shared}, doc! {"$unset":{"state":1}})
        .run()
        .checked();
    let deletion = super::message_actions::delete(
        "author",
        "general",
        first["message"]["id"].as_str().unwrap(),
        "d1",
    );
    accepted(&mut port, deletion);

    let look = |port: &mut Port| {
        for seed in everyone {
            port.reject(attachment_get(seed, &gone), "denied");
        }
        port.reject(post(json!([gone])), "invalid");
        accepted(port, attachment_get("author", &pending));
        for seed in ["owner", "reader"] {
            port.reject(attachment_get(seed, &pending), "denied");
        }
    };
    look(&mut port);
    port.reject(attachment_get("reader", &shared), "denied");
    let left = state(&gone);
    assert_eq!(left.get_bool("revoked"), Ok(true));
    assert!(!left.contains_key("state"), "{left}");

    // The upgrade finds the shared file in the message that is left.
    super::upgrade::upgrade(&fixture);
    look(&mut port);
    accepted(&mut port, attachment_get("reader", &shared));
    assert_eq!(state(&gone), left);
    assert_eq!(state(&pending).get_str("state"), Ok("pending"));
    accepted(&mut port, post(json!([pending])));
    accepted(&mut port, attachment_get("reader", &pending));
}

/// "files" follows the overwrites of its category.
fn private_channel(kind: &str, denied: u64) -> Value {
    let mut files = json!({"id":"files","name":"files","type":kind,"parentId":"private",
        "position":2,"topic":null,"slowmode":0,"permissionsMode":"category"});
    // Without this field a channel keeps its old forum settings.
    files["forum"] = if kind == "forum" {
        json!({"guidelines":"Read first",
            "tags":forum_tags(&[("bug", "Bug", false, false)])})
    } else {
        Value::Null
    };
    json!([
        {"id":"general","name":"general","type":"text","parentId":null,
         "position":0,"topic":null,"slowmode":0,"overwrites":[]},
        {"id":"private","name":"Private","type":"category","parentId":null,
         "position":1,"topic":null,"slowmode":0,"overwrites":[
            {"type":"role","id":"everyone","generation":null,"allow":"0",
             "deny":denied.to_string()}]},
        files
    ])
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_closed_channel_closes_its_files() {
    const VIEW: u64 = 1 << 10;
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (letter, seed) in [('a', "owner"), ('b', "author"), ('c', "reader")] {
        join(&mut port, &member(letter), seed);
    }
    let mut revision = 0;
    let mut change = |port: &mut Port, kind: &str, denied: u64| {
        accepted(
            port,
            replace_channels("owner", revision, private_channel(kind, denied)),
        );
        revision += 1;
    };
    change(&mut port, "text", 0);
    let mut upload = |data| {
        file_id(&accepted(
            &mut port,
            upload_to("author", "files", &test_nonce(), data),
        ))
    };
    let [posted, waiting] = [upload("aGVsbG8="), upload("Ynll")];
    accepted(
        &mut port,
        post_with("author", "files", &test_nonce(), &posted),
    );
    let history = |seed: &str| json!({"op":"history_page","session":hash(seed),"channel":"files"});
    // Who may read the posted file, the waiting one and the messages.
    let check_reads = |port: &mut Port, readers: &[&str], open: bool| {
        for seed in readers {
            let mut requests = vec![attachment_get(seed, &posted), history(seed)];
            if *seed == "author" {
                requests.push(attachment_get(seed, &waiting));
            }
            for request in requests {
                if open {
                    accepted(port, request);
                } else {
                    port.reject(request, "denied");
                }
            }
        }
    };
    check_reads(&mut port, &["owner", "author", "reader"], true);

    // The category closes the channel to everyone but the owner, also to the
    // member who uploaded the files.
    change(&mut port, "text", VIEW);
    check_reads(&mut port, &["owner"], true);
    check_reads(&mut port, &["author", "reader"], false);
    for request in [
        upload_to("author", "files", &test_nonce(), "bmV3"),
        post_with("author", "files", &test_nonce(), &waiting),
    ] {
        port.reject(request, "denied");
    }

    // Another kind of channel has no messages, so its old files are closed too.
    for kind in ["voice", "forum"] {
        change(&mut port, kind, 0);
        check_reads(&mut port, &["owner", "author", "reader"], false);
    }
    change(&mut port, "text", 0);
    check_reads(&mut port, &["owner", "author", "reader"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn revoked_files_cannot_be_read_or_posted() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it revokes files by hand");
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    for (letter, seed) in [('a', "owner"), ('b', "author"), ('c', "reader")] {
        join(&mut port, &member(letter), seed);
    }
    let uploads =
        ["aGVsbG8=", "Ynll"].map(|data| upload_to("author", "general", &test_nonce(), data));
    let files = uploads
        .clone()
        .map(|request| file_id(&accepted(&mut port, request)));
    accepted(
        &mut port,
        post_with("author", "general", &test_nonce(), &files[0]),
    );
    accepted(&mut port, attachment_get("reader", &files[0]));

    let rows = db.collection::<Document>("attachments");
    let filter = |file: &str| doc! {"_id.attachment": file};
    rows.update_one(filter(&files[0]), doc! {"$set":{"revoked":true}})
        .run()
        .checked();
    // Deleting a file can also erase everything but the key.
    let key = rows.find_one(filter(&files[1])).run().checked().unwrap();
    let key = key.get_document("_id").unwrap().clone();
    rows.replace_one(filter(&files[1]), doc! {"_id":key,"revoked":true})
        .run()
        .checked();
    for (file, upload) in files.iter().zip(uploads) {
        for seed in ["owner", "author", "reader"] {
            port.reject(attachment_get(seed, file), "denied");
        }
        port.reject(
            post_with("author", "general", &test_nonce(), file),
            "invalid",
        );
        port.reject(upload, "denied");
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_upload_does_not_tell_whether_others_have_the_file() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    join(&mut port, &member('a'), "owner");
    join(&mut port, &member('b'), "author");
    let nonce = test_nonce();
    // The old form, without `scoped`.
    let request =
        |seed: &str| attachment_upload(seed, "general", &nonce, "a.txt", "text/plain", "aGVsbG8=");
    let from_bytes = format!("att-{}", hex::encode(Sha256::digest(b"hello")));
    let first = file_id(&accepted(&mut port, request("author")));
    let second = accepted(&mut port, request("owner"));
    assert_eq!(second["replay"], false);
    assert_ne!(file_id(&second), first);
    assert!(![&first, &file_id(&second)].contains(&&from_bytes));

    // A file from an older worker keeps the ID that its receipt names.
    let rows = db.collection::<Document>("attachments");
    let mut row = rows
        .find_one_and_delete(doc! {"_id.attachment":&first})
        .run()
        .checked()
        .unwrap();
    let id = row.get_document_mut("_id").unwrap();
    id.insert("attachment", &from_bytes);
    rows.insert_one(row).run().checked();
    db.collection::<Document>("attachment_nonces")
        .update_one(
            doc! {"attachment":&first},
            doc! {"$set":{"attachment":&from_bytes}},
        )
        .run()
        .checked();
    let retry = accepted(&mut port, request("author"));
    assert_eq!(
        (&retry["replay"], file_id(&retry)),
        (&json!(true), from_bytes)
    );
}

/// The kick or role change commits after the upload has checked the member and
/// the permission, and before it writes. Only the shared fence stops it then.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn uploads_cannot_outlive_a_kick_or_role_change() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it removes upload receipts by hand");
    let db = fixture.database();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    join(&mut one, &member('a'), "owner");
    let rows = |name: &str, field: &str, author: &str| {
        db.collection::<Document>(name)
            .count_documents(doc! {field: author})
            .run()
            .checked()
    };
    let mut revision = 0;
    for (letter, repair, kicked) in [
        ('b', false, true),
        ('c', false, false),
        ('d', true, true),
        ('e', true, false),
    ] {
        let id = member(letter);
        let seed = format!("author-{letter}");
        join(&mut one, &id, &format!("join-{letter}"));
        resume(&mut two, &id, &seed);
        let request = upload_to(&seed, "general", &test_nonce(), "aGVsbG8=");
        if repair {
            // The upload finds its file and only the receipt is missing.
            accepted(&mut two, request.clone());
            db.collection::<Document>("attachment_nonces")
                .delete_many(doc! {"_id.member": &id})
                .run()
                .checked();
        }
        let change = if kicked {
            kick("owner", &id, 1, &test_nonce())
        } else {
            everyone("owner", revision, READ | SEND, json!([]))
        };
        // A repaired receipt starts with the fence, which is an update.
        let first_write = if repair { "update" } else { "insert" };
        let reply = fixture.during(
            first_write,
            || within(&mut two, HELD_MS, request).0,
            || {
                accepted(&mut one, change);
            },
        );
        let error = if kicked { "unauthorized" } else { "denied" };
        assert_eq!(reply["error"], error, "{letter}: {reply}");
        let stored = rows("attachments", "author", &id);
        assert_eq!(stored, u64::from(repair), "{letter}");
        assert_eq!(rows("attachment_nonces", "_id.member", &id), 0, "{letter}");
        if !kicked {
            let restored = everyone("owner", revision + 1, READ | SEND | ATTACH, json!([]));
            accepted(&mut one, restored);
            revision += 2;
        }
    }
}

/// The file is written before the transaction. Inside it, each of the other
/// worker's writes would make the upload write its 8 MiB again.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_large_upload_finishes_beside_a_busy_worker() {
    let fixture = Fixture::create();
    let mut one = Port::start(&fixture);
    let mut two = Port::start(&fixture);
    join(&mut one, &member('a'), "owner");
    join(&mut one, &member('b'), "author");
    resume(&mut two, &member('b'), "author-2");
    let objects = || fs::read_dir(fixture.dir.join("objects")).unwrap().count();

    // Refused uploads never reach the directory.
    accepted(&mut one, everyone("owner", 0, READ | SEND, json!([])));
    let refused = upload_to("author-2", "general", &test_nonce(), "aGVsbG8=");
    two.reject(refused, "denied");
    assert_eq!(objects(), 0);
    accepted(
        &mut one,
        everyone("owner", 1, READ | SEND | ATTACH, json!([])),
    );

    let data = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        vec![7_u8; 8 * 1024 * 1024],
    );
    let large = upload_to("author-2", "general", &test_nonce(), &data);
    let started = Instant::now();
    let (reply, small) = thread::scope(|scope| {
        let large = scope.spawn(|| two.send(large));
        let mut small = 0;
        while !large.is_finished() {
            // Small uploads take the same fence and have no rate limit.
            accepted(
                &mut one,
                upload_to("author", "general", &test_nonce(), "aGVsbG8="),
            );
            small += 1;
        }
        (large.join().unwrap(), small)
    });
    let took = started.elapsed();
    assert_eq!(reply["ok"], true, "{}", reply["error"]);
    // The gateway gives up after five seconds.
    assert!(took < Duration::from_secs(5), "{took:?} beside {small}");
    assert_eq!(objects(), 2);
}

/// The file is on disk and nothing is in the database when time runs out. The
/// answer must say so: after "unknown" a client may not simply try again.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn an_upload_that_ran_out_of_time_stored_nothing() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, &member('a'), "owner");
    let request = upload_to("owner", "general", &test_nonce(), "aGVsbG8=");
    let limited = json!({"within_ms":1_000,"command":request.clone()});
    // Its first write is held for longer than that.
    let reply = fixture.during("insert", || port.send(limited), || {});
    assert_eq!(reply["error"], "unavailable", "{reply}");
    let db = fixture.database();
    assert_counts(&db, &[("attachments", 0), ("attachment_nonces", 0)]);
    assert_eq!(accepted(&mut port, request)["replay"], false);
}

/// Posting opens a file to the channel, so both must be saved or neither.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_failed_post_leaves_its_file_private() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    join(&mut port, &member('a'), "owner");
    join(&mut port, &member('b'), "reader");
    let upload = upload_to("owner", "general", &test_nonce(), "aGVsbG8=");
    let file = file_id(&accepted(&mut port, upload));
    let request = post_with("owner", "general", &test_nonce(), &file);
    // The receipt is the last write of a post.
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["insert"], "namespace": "intercord.nonces", "errorCode": 2},
    );
    port.reject(request.clone(), "unavailable");
    fixture.fail_commands("off", doc! {});
    port.reject(attachment_get("reader", &file), "denied");
    assert_eq!(accepted(&mut port, request)["replay"], false);
    accepted(&mut port, attachment_get("reader", &file));
}
