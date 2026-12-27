//! Announcement channels: who may post in them, on every path to a refusal.
use super::*;

const SEND: u64 = 1 << 11;
const MANAGE_MESSAGES: u64 = 1 << 13;
const VIEW: u64 = 1 << 10;

fn member(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

fn announce(seed: &str, nonce: &str) -> Value {
    json!({"op":"post","session":hash(seed),"channel":"news","nonce":nonce,"content":"Hello"})
}

fn channels(slowmode: u32) -> Value {
    json!([
        {"id":"general","name":"general","type":"text","parentId":null,
         "position":0,"topic":null,"slowmode":0,"overwrites":[]},
        {"id":"news","name":"news","type":"announcement","parentId":null,
         "position":1,"topic":null,"slowmode":slowmode,"overwrites":[]}
    ])
}

/// Everyone may send, read and attach files. `editor` adds MANAGE_MESSAGES and `admin` adds
/// ADMINISTRATOR.
fn roles(revision: i64, assigned: &[(&str, &str)], overwrites: Value) -> Value {
    json!({
        "op":"replace_roles","session":hash("owner"),"revision":revision,
        "roles":[
            {"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"101376"},
            {"id":"editor","name":"Editor","position":1,"color":null,"hoist":false,
             "permissions":MANAGE_MESSAGES.to_string()},
            {"id":"admin","name":"Admin","position":2,"color":null,"hoist":false,"permissions":"8"}],
        "assignments":assigned.iter().map(|(member, role)|
            json!({"member":member,"generation":1,"roleIds":[role]})).collect::<Vec<_>>(),
        "channels":[{"id":"news","overwrites":overwrites}]
    })
}

fn overwrite(role: &str, allow: u64, deny: u64) -> Value {
    json!({"type":"role","id":role,"generation":null,
        "allow":allow.to_string(),"deny":deny.to_string()})
}

/// The directory entry of the announcement channel, or nothing when hidden.
fn can_send(port: &mut Port, seed: &str) -> Option<bool> {
    port.send(json!({"op":"channels","session":hash(seed)}))["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|channel| channel["id"] == "news")
        .map(|channel| channel["canSend"].as_bool().unwrap())
}

/// The directory, posts and uploads must agree.
fn expect(port: &mut Port, seed: &str, listed: Option<bool>) {
    assert_eq!(can_send(port, seed), listed, "{seed}");
    let nonce = test_nonce();
    let mut upload = attachment_upload(seed, "news", &nonce, "a.txt", "text/plain", "aGVsbG8=");
    upload["scoped"] = json!(true);
    for request in [announce(seed, &nonce), upload] {
        if listed == Some(true) {
            let sent = port.send(request);
            assert_eq!(sent["replay"], false, "{seed}: {sent}");
        } else {
            port.reject(request, "denied");
        }
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn only_message_managers_can_announce() {
    let fixture = Fixture::create();
    let [owner, admin, editor, reader] = ['a', 'b', 'c', 'd'].map(member);
    let mut port = Port::start(&fixture);
    for (id, seed) in [
        (&owner, "owner"),
        (&admin, "admin"),
        (&editor, "editor"),
        (&reader, "reader"),
    ] {
        assert_eq!(port.send(proof(id, seed, Some(0)))["revision"], 1);
    }
    assert_eq!(
        port.send(replace_channels("owner", 0, channels(0)))["ok"],
        true
    );
    let assigned = [(admin.as_str(), "admin"), (editor.as_str(), "editor")];
    assert_eq!(port.send(roles(1, &assigned, json!([])))["revision"], 2);
    for seed in ["owner", "admin", "editor"] {
        expect(&mut port, seed, Some(true));
    }
    expect(&mut port, "reader", Some(false));
    // The refusal concerns this channel. The session and other channels work.
    assert_eq!(port.send(post("reader", "Hi"))["ok"], true);
    let page = port.send(json!({"op":"history_page","session":hash("reader"),"channel":"news"}));
    assert_eq!(page["messages"].as_array().unwrap().len(), 3);

    // MANAGE_MESSAGES does not replace sending or seeing the channel.
    for (revision, deny, listed) in [(2, SEND, Some(false)), (3, VIEW, None)] {
        let overwrites = json!([overwrite("everyone", 0, deny)]);
        assert_eq!(
            port.send(roles(revision, &assigned, overwrites))["ok"],
            true
        );
        for seed in ["owner", "admin"] {
            expect(&mut port, seed, Some(true));
        }
        for seed in ["editor", "reader"] {
            expect(&mut port, seed, listed);
        }
    }

    // One channel can let everyone announce, or keep one role out.
    let open = json!([overwrite("everyone", MANAGE_MESSAGES, 0)]);
    assert_eq!(port.send(roles(4, &assigned, open))["ok"], true);
    expect(&mut port, "reader", Some(true));
    let closed = json!([overwrite("editor", 0, MANAGE_MESSAGES)]);
    assert_eq!(port.send(roles(5, &assigned, closed))["ok"], true);
    expect(&mut port, "editor", Some(false));
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn announcements_follow_role_changes_retries_and_limits() {
    let fixture = Fixture::create();
    let [owner, editor] = ['a', 'b'].map(member);
    let mut port = Port::start(&fixture);
    let mut other = Port::start(&fixture);
    assert_eq!(port.send(proof(&owner, "owner", Some(0)))["revision"], 1);
    assert_eq!(port.send(proof(&editor, "editor", Some(0)))["revision"], 1);
    assert_eq!(other.send(proof(&editor, "editor-2", None))["active"], true);
    assert_eq!(
        port.send(replace_channels("owner", 0, channels(3600)))["ok"],
        true
    );
    let assigned = [(editor.as_str(), "editor")];
    assert_eq!(port.send(roles(1, &assigned, json!([])))["ok"], true);

    let first = test_nonce();
    let sent = port.send(announce("editor", &first));
    assert_eq!(sent["replay"], false);
    // An exact retry, here through the second worker, returns the message.
    let replay = other.send(announce("editor-2", &first));
    assert_eq!(replay["replay"], true);
    assert_eq!(replay["message"], sent["message"]);
    let mut changed = announce("editor", &first);
    changed["content"] = json!("Something else");
    port.reject(changed, "conflict");
    // MANAGE_MESSAGES does not skip slowmode, in either worker.
    other.reject(announce("editor-2", &test_nonce()), "rate_limited");
    // The owner skips slowmode, but not the burst limit.
    for _ in 0..10 {
        assert_eq!(port.send(announce("owner", &test_nonce()))["ok"], true);
    }
    port.reject(announce("owner", &test_nonce()), "rate_limited");

    // A change made through one worker applies to the other's next post.
    assert_eq!(
        port.send(replace_channels("owner", 2, channels(0)))["ok"],
        true
    );
    assert_eq!(port.send(roles(3, &[], json!([])))["ok"], true);
    expect(&mut other, "editor-2", Some(false));
    other.reject(announce("editor-2", &first), "denied");
    assert_eq!(port.send(roles(4, &assigned, json!([])))["ok"], true);
    expect(&mut other, "editor-2", Some(true));

    // The rule and the messages survive a restart.
    drop((port, other));
    let mut port = Port::start(&fixture);
    for (id, seed) in [(&owner, "owner-3"), (&editor, "editor-3")] {
        assert_eq!(port.send(proof(id, seed, None))["active"], true);
    }
    assert_eq!(port.send(announce("editor-3", &first))["replay"], true);
    expect(&mut port, "editor-3", Some(true));

    // A kick takes the roles with it, so rejoining does not bring them back.
    assert_eq!(
        port.send(kick("owner-3", &editor, 1, "kick-editor"))["ok"],
        true
    );
    port.reject(announce("editor-3", &test_nonce()), "unauthorized: kicked");
    assert_eq!(
        port.send(proof(&editor, "editor-4", Some(2)))["revision"],
        3
    );
    expect(&mut port, "editor-4", Some(false));
}
