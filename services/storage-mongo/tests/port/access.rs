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
    let thread = port.send(forum_post("owner", "help", "first", "Title", &[], "Text"));
    let file = port.send(attachment_upload(
        "owner",
        "general",
        "file",
        "a.txt",
        "text/plain",
        "YWI=",
    ));
    let request = |command: &intercord_storage_mongo::Command, seed: &str| {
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

    // Take every permission from ordinary members.
    let nothing = json!({"op":"replace_roles","session":hash("owner"),"revision":1,
        "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,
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
            Access::Public | Access::Proof | Access::SignOut => continue,
            Access::Member | Access::Permission => "unauthorized",
            Access::Owner => "denied",
        };
        for seed in ["timed-out", "kicked"] {
            let reply = port.send(request(command, seed));
            assert_eq!(reply, refused(ended), "{} from {seed}", command.op);
        }
        if command.access != Access::Member {
            let reply = port.send(request(command, "plain"));
            assert_eq!(reply, refused("denied"), "{}", command.op);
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
        let reply = port.send(request(command, "owner"));
        assert!(
            !["denied", "unauthorized"].contains(&reply["error"].as_str().unwrap_or_default()),
            "{} refused the owner",
            command.op
        );
    }
}
