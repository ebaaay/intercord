//! Every registered command against members who may not use it. The commands
//! come from the worker's own registry, so a new one is covered at once.
use super::*;
use intercord_storage_mongo::{commands, Access};

const OWNER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PLAIN: &str = "m_ccccccccccccccccccccccccccccccccccccccccccc";
const TIMED_OUT: &str = "m_ddddddddddddddddddddddddddddddddddddddddddd";
const KICKED: &str = "m_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
/// The target in the commands' examples.
const TARGET: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn every_command_refuses_a_member_without_access() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (member, seed) in [
        (OWNER, "owner"),
        (PLAIN, "plain"),
        (TIMED_OUT, "timed-out"),
        (KICKED, "kicked"),
        (TARGET, "target"),
    ] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let tags = json!([{"id":"bug","name":"Bug","required":false,"restricted":false}]);
    let catalog = json!([
        {"id":"general","name":"general","type":"text","position":0},
        {"id":"help","name":"help","type":"forum","position":1,
         "forum":{"guidelines":"Be kind.","tags":tags}},
        {"id":"voice","name":"voice","type":"voice","position":2}
    ]);
    assert_eq!(port.send(replace_channels("owner", 0, catalog))["ok"], true);
    // Real rows for the commands that name one, so that a refusal is about
    // access and not about a missing thread or file.
    let thread = port.send(forum_post(
        "owner",
        "help",
        &test_nonce(),
        "Title",
        &[],
        "Text",
    ));
    let file = port.send(attachment_upload(
        "owner",
        "general",
        &test_nonce(),
        "a.txt",
        "text/plain",
        "YWI=",
    ));
    let request = |command: &intercord_storage_mongo::Command, seed: &str| {
        if command.op == "discord_messages" {
            return super::discord_history::page(seed, COMMUNITY, "general", 4);
        }
        if command.op == "discord_post" {
            return super::discord_post::write(seed, "general", "v10", "Hello");
        }
        let mut request = (command.example)();
        request["session"] = json!(hash(seed));
        if request.get("thread").is_some() {
            request["thread"] = thread["thread"]["id"].clone();
        }
        if request.get("attachment").is_some() {
            request["attachment"] = file["attachment"]["id"].clone();
        }
        request
    };

    // Take every permission from ordinary members. The examples name a role.
    let nothing = json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
            "permissions":"0"},
            {"id":"helper","name":"Helper","position":1,"color":null,"hoist":false,
            "permissions":"0"}],
        "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
    assert_eq!(port.send(nothing)["ok"], true);

    // Another worker ends these sessions, so this one still holds them and
    // must find out from the database.
    let mut other = Port::start(&fixture);
    assert_eq!(other.send(proof(OWNER, "elsewhere", None))["active"], true);
    for request in [
        apply_timeout("elsewhere", TIMED_OUT, 1, 600, "end-one"),
        kick("elsewhere", KICKED, 1, "end-two"),
    ] {
        assert_eq!(other.send(request)["ok"], true);
    }

    let refused = |error: &str| json!({"ok":false,"error":error});
    for command in commands() {
        // The owner's commands have always reported an ended session as denied.
        let ended = match command.access {
            Access::Public | Access::Gateway | Access::Proof | Access::SignOut => continue,
            Access::Member | Access::Permission => "unauthorized",
            Access::Owner => "denied",
        };
        let mut expected = refused(ended);
        if ended == "unauthorized" {
            expected["because"] = json!("kicked");
        }
        let reply = port.send(request(command, "kicked"));
        assert_eq!(reply, expected, "{} from kicked", command.op);
        // `timeout_rights.rs` has the commands that work during a timeout.
        if !command.during_timeout {
            let reply = port.send(request(command, "timed-out"));
            assert_eq!(reply, refused("denied"), "{} timed out", command.op);
        }
        if command.access != Access::Member {
            let request = request(command, "plain");
            // A thread in a channel that they cannot read is an unknown one.
            let error = match request.get("thread") {
                Some(_) => "not_found",
                None => "denied",
            };
            assert_eq!(port.send(request), refused(error), "{}", command.op);
        }
    }

    // The same requests from the owner get past the check. A transfer also
    // needs the target's consent, which the ownership tests cover.
    for command in commands() {
        if !matches!(command.access, Access::Permission | Access::Owner)
            || command.op == "transfer_ownership"
        {
            continue;
        }
        let request = request(command, "owner");
        let mut refusals = vec!["denied", "unauthorized"];
        if request.get("thread").is_some() {
            refusals.push("not_found");
        }
        let reply = port.send(request);
        assert!(
            !refusals.contains(&reply["error"].as_str().unwrap_or_default()),
            "{} refused the owner",
            command.op
        );
    }
}

/// Members between "nothing" and "owner": one may only read, one moderates.
/// A command that asks for too little would let one of them through.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn readers_and_moderators_get_no_more_than_their_rights() {
    const READER: &str = PLAIN;
    const MODERATOR: &str = TIMED_OUT;
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (member, seed) in [
        (OWNER, "owner"),
        (MODERATOR, "moderator"),
        (READER, "reader"),
        (TARGET, "target"),
    ] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let catalog = forum_channels("Be kind.", forum_tags(&[("bug", "Bug", false, false)]));
    assert_eq!(port.send(replace_channels("owner", 0, catalog))["ok"], true);
    let opened = forum_post("owner", "help", &test_nonce(), "Title", &[], "Text");
    let thread = port.send(opened)["thread"]["id"].clone();
    let upload = attachment_upload(
        "owner",
        "general",
        &test_nonce(),
        "a.txt",
        "text/plain",
        "YWI=",
    );
    let file = port.send(upload)["attachment"]["id"].clone();
    // Only its uploader can read a file that no message uses. The examples of
    // editing and deleting name this message of the owner's.
    let mut post = post("owner", "With a file");
    post["attachments"] = json!([file]);
    assert_eq!(port.send(post)["message"]["id"], "msg-1");

    // Everyone sees channels and their history. The moderator may also time
    // members out and kick them.
    let role = |id: &str, position: i32, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let roles = json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[role("everyone", 0, 1 << 10 | 1 << 16), role("mod", 3, 1 << 40 | 1 << 1)],
        "assignments":[{"member":MODERATOR,"generation":1,"roleIds":["mod"]}],
        "channels":[{"id":"general","overwrites":[]}]});
    assert_eq!(port.send(roles)["ok"], true);

    let reads = [
        "attachment_get",
        "channel_read",
        "discord_messages",
        "embed_picture",
        "forum_thread",
        "forum_thread_page",
        "history",
        "history_page",
        "message_page",
        "message_window",
        "pins",
        // Ending needs no right either, only to be the author.
        "poll_end",
        "poll_vote",
        "reactors",
        "search",
        "thread_leave",
        "thread_members",
    ];
    let mut wrong = vec![];
    for command in commands() {
        if !matches!(command.access, Access::Permission | Access::Owner) {
            continue;
        }
        let mut request = if command.op == "discord_messages" {
            super::discord_history::page("reader", COMMUNITY, "general", 4)
        } else {
            (command.example)()
        };
        for (field, value) in [("thread", &thread), ("attachment", &file)] {
            if request.get(field).is_some() {
                request[field] = value.clone();
            }
        }
        request["session"] = json!(hash("reader"));
        // The example asks for the right to post as well.
        if command.op == "channel_read" {
            port.reject(request.clone(), "denied");
            request.as_object_mut().unwrap().remove("post");
        }
        let answer = port.send(request.clone())["error"].clone();
        if (answer == "denied") == reads.contains(&command.op) {
            wrong.push(format!("reader {} {answer}", command.op));
        }
        if command.access == Access::Owner {
            request["session"] = json!(hash("moderator"));
            let answer = port.send(request)["error"].clone();
            if answer != "denied" {
                wrong.push(format!("moderator {} {answer}", command.op));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");
}
