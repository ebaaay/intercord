//! Every command refuses an unknown field, a repeated field and a missing
//! required field, in the command itself and in each object inside it.
//! A new command needs one entry in `samples`, in alphabetical order.
use super::Command;
use serde_json::{json, Value};

const TARGET: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The operation, its fields and the fields that may be left out. Give every
/// field a value, including the optional ones.
fn samples() -> Vec<(&'static str, Value, &'static [&'static str])> {
    let digest = "b".repeat(64);
    let channels = json!([{"id":"help","name":"Help","type":"forum","parentId":"top","position":1,
        "topic":"Questions","slowmode":5,"permissionsMode":"custom",
        "overwrites":[{"type":"member","id":TARGET,"generation":1,"allow":"1024","deny":"0"}],
        "forum":{"guidelines":"Be kind.",
            "tags":[{"id":"bug","name":"Bug","required":true,"restricted":false}]}}]);
    vec![
        (
            "apply_timeout",
            json!({"session":digest,"target":TARGET,"target_generation":1,"duration_seconds":60,
                "request_id":"req-1"}),
            &[],
        ),
        (
            "attachment_get",
            json!({"session":digest,"attachment":"att-1"}),
            &[],
        ),
        (
            "attachment_upload",
            json!({"session":digest,"channel":"general","nonce":"n1","filename":"a.txt",
                "contentType":"text/plain","data":"YQ==","scoped":true}),
            &["scoped"],
        ),
        ("auth", json!({"session":digest}), &[]),
        ("channels", json!({"session":digest}), &[]),
        (
            "consent_ownership",
            json!({"session":digest,"revision":0}),
            &[],
        ),
        (
            "forum_list",
            json!({"session":digest,"channel":"help","tag":"bug","sort":"created","limit":50,
                "cursor":"vfc1.00","archived":true,"visibility":"private"}),
            &["tag", "sort", "limit", "cursor", "archived", "visibility"],
        ),
        (
            "forum_post",
            json!({"session":digest,"channel":"help","title":"Need help","tags":["bug"],
                "content":"Details","nonce":"n1","visibility":"private"}),
            &["visibility"],
        ),
        (
            "forum_reply",
            json!({"session":digest,"thread":"thread-1","content":"Answer","nonce":"n1"}),
            &[],
        ),
        (
            "forum_thread",
            json!({"session":digest,"thread":"thread-1"}),
            &[],
        ),
        (
            "forum_thread_page",
            json!({"session":digest,"thread":"thread-1","before":50}),
            &["before"],
        ),
        (
            "forum_update",
            json!({"session":digest,"thread":"thread-1","pinned":true,"locked":false,
                "archived":true,"nonce":"n1"}),
            &["pinned", "locked", "archived"],
        ),
        (
            "history",
            json!({"session":digest,"channel":"general"}),
            &[],
        ),
        (
            "history_page",
            json!({"session":digest,"channel":"general","before":50}),
            &["before"],
        ),
        (
            "join",
            json!({"member":TARGET,"discord_id":"1","proof":digest,"expires":5,"session":digest,
                "revision":0,"invite":digest}),
            &["discord_id", "invite"],
        ),
        (
            "kick",
            json!({"session":digest,"target":TARGET,"target_generation":1,"request_id":"req-1"}),
            &[],
        ),
        ("leave", json!({"session":digest}), &[]),
        ("ownership", json!({"session":digest}), &[]),
        ("ping", json!({}), &[]),
        (
            "post",
            json!({"session":digest,"channel":"general","nonce":"n1","content":"Hello",
                "attachments":["att-1"]}),
            &["attachments"],
        ),
        (
            "replace_channels",
            json!({"session":digest,"revision":0,"channels":channels}),
            CHANNEL_OPTIONAL,
        ),
        (
            "replace_roles",
            json!({"session":digest,"revision":0,"channels":channels,
                "roles":[{"id":"everyone","name":"@everyone","position":0,"color":"#ffffff",
                    "hoist":false,"permissions":"68608"}],
                "assignments":[{"member":TARGET,"generation":1,"roleIds":["helper"]}]}),
            CHANNEL_OPTIONAL,
        ),
        (
            "resume",
            json!({"member":TARGET,"discord_id":"1","proof":digest,"expires":5,
                "session":digest}),
            &["discord_id"],
        ),
        ("revoke", json!({"session":digest}), &[]),
        ("roles", json!({"session":digest}), &[]),
        ("settings", json!({}), &[]),
        ("timeouts", json!({"session":digest}), &[]),
        (
            "transfer_ownership",
            json!({"session":digest,"target":TARGET,"target_generation":1,"revision":0}),
            &[],
        ),
        (
            "voice_admit",
            json!({"session":digest,"channel":"voice","seat":"publish"}),
            &[],
        ),
    ]
}

// `roles.color` is absent from `replace_channels`, which has no roles.
const CHANNEL_OPTIONAL: &[&str] = &[
    "channels.name",
    "channels.type",
    "channels.parentId",
    "channels.position",
    "channels.topic",
    "channels.slowmode",
    "channels.permissionsMode",
    "channels.overwrites",
    "channels.overwrites.generation",
    "channels.forum",
    "roles.color",
];

fn accepted(body: &str) -> bool {
    serde_json::from_str::<Command>(body).is_ok()
}

/// The JSON pointer of every object in a command, the command itself first.
fn objects(value: &Value, at: String, found: &mut Vec<String>) {
    match value {
        Value::Object(fields) => {
            found.push(at.clone());
            for (name, field) in fields {
                objects(field, format!("{at}/{name}"), found);
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                objects(item, format!("{at}/{index}"), found);
            }
        }
        _ => {}
    }
}

/// The name used in the optional lists: `/channels/0/forum` + `tags` is
/// `channels.forum.tags`.
fn field_name(at: &str, field: &str) -> String {
    at.split('/')
        .chain([field])
        .filter(|part| !part.is_empty() && part.parse::<usize>().is_err())
        .collect::<Vec<_>>()
        .join(".")
}

#[test]
fn every_command_refuses_unknown_repeated_and_missing_fields() {
    for (op, mut command, optional) in samples() {
        command["op"] = json!(op);
        assert!(accepted(&command.to_string()), "refused a valid {op}");

        let mut found = vec![];
        objects(&command, String::new(), &mut found);
        for at in found {
            let fields = command.pointer(&at).unwrap().as_object().unwrap().clone();

            let mut extra = command.clone();
            extra.pointer_mut(&at).unwrap()["unexpected"] = json!(true);
            assert!(
                !accepted(&extra.to_string()),
                "{op} accepted an unknown field at {at:?}"
            );

            for (field, value) in &fields {
                let name = field_name(&at, field);

                // A map cannot hold one key twice, so splice the text.
                let twice = Value::Object(fields.clone()).to_string().replacen(
                    '{',
                    &format!("{{{}:{value},", json!(field)),
                    1,
                );
                let mut body = command.clone();
                *body.pointer_mut(&at).unwrap() = json!("@twice");
                assert!(
                    !accepted(&body.to_string().replace("\"@twice\"", &twice)),
                    "{op} accepted {name} twice"
                );

                let mut missing = command.clone();
                let object = missing.pointer_mut(&at).unwrap().as_object_mut().unwrap();
                object.remove(field);
                assert_eq!(
                    accepted(&missing.to_string()),
                    optional.contains(&name.as_str()),
                    "{op} without {name}"
                );
            }
        }
    }
}

// serde names every known operation when it refuses an unknown one.
#[test]
fn every_command_has_a_sample() {
    let error = serde_json::from_str::<Command>(r#"{"op":"?"}"#)
        .err()
        .expect("unknown operation")
        .to_string();
    let mut known = error.split('`').skip(3).step_by(2).collect::<Vec<_>>();
    known.sort_unstable();
    let listed = samples().iter().map(|(op, ..)| *op).collect::<Vec<_>>();
    assert_eq!(listed, known);
}
