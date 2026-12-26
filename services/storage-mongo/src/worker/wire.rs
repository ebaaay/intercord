use super::{
    attachment_commands, catalog, chat_commands, departure, digest, forum_commands,
    moderation_commands, ownership, roles_ops, session, voice, Failure,
};
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::{json, Value};
use std::io::{self, Read, Write};

const MAX_FRAME: usize = 12 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) struct Digest(pub [u8; 32]);

impl<'de> Deserialize<'de> for Digest {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(input)?;
        digest(&raw)
            .map(Self)
            .ok_or_else(|| D::Error::custom("invalid digest"))
    }
}

// A present JSON null is not the same as an omitted field. Optional command
// arguments must have the exact documented scalar type when they are supplied.
pub(super) fn optional_non_null<'de, D, T>(input: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(input).map(Some)
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Command {
    Ping {},
    Settings {},
    Roles(roles_ops::Roles),
    Channels(catalog::Channels),
    #[serde(rename = "replace_channels")]
    ReplaceChannels(catalog::ReplaceChannels),
    #[serde(rename = "replace_roles")]
    ReplaceRoles(roles_ops::ReplaceRoles),
    Resume(session::Resume),
    Join(session::Join),
    Auth(session::Auth),
    #[serde(rename = "voice_admit")]
    VoiceAdmit(voice::VoiceAdmit),
    Ownership(ownership::Ownership),
    #[serde(rename = "consent_ownership")]
    ConsentOwnership(ownership::ConsentOwnership),
    Revoke(session::Revoke),
    Leave(departure::Leave),
    #[serde(rename = "transfer_ownership")]
    TransferOwnership(ownership::TransferOwnership),
    #[serde(rename = "apply_timeout")]
    ApplyTimeout(moderation_commands::ApplyTimeout),
    Kick(moderation_commands::Kick),
    Timeouts(moderation_commands::Timeouts),
    Post(chat_commands::Post),
    History(chat_commands::History),
    #[serde(rename = "history_page")]
    HistoryPage(chat_commands::HistoryPage),
    #[serde(rename = "attachment_upload")]
    AttachmentUpload(attachment_commands::AttachmentUpload),
    #[serde(rename = "attachment_get")]
    AttachmentGet(attachment_commands::AttachmentGet),
    #[serde(rename = "forum_post")]
    ForumPost(forum_commands::ForumPost),
    #[serde(rename = "forum_list")]
    ForumList(forum_commands::ForumList),
    #[serde(rename = "forum_thread")]
    ForumThread(forum_commands::ForumThread),
    #[serde(rename = "forum_thread_page")]
    ForumThreadPage(forum_commands::ForumThreadPage),
    #[serde(rename = "forum_reply")]
    ForumReply(forum_commands::ForumReply),
    #[serde(rename = "forum_update")]
    ForumUpdate(forum_commands::ForumUpdate),
}

pub(super) fn serve(
    mut input: impl Read,
    mut output: impl Write,
    mut dispatch: impl FnMut(Command) -> Result<Value, Failure>,
) -> io::Result<()> {
    // One request in flight, no unsolicited replies or output before a frame.
    loop {
        let mut header = [0_u8; 4];
        if input.read(&mut header[..1])? == 0 {
            return Ok(());
        }
        input.read_exact(&mut header[1..])?;
        let len = u32::from_be_bytes(header) as usize;
        if !(1..=MAX_FRAME).contains(&len) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let mut body = vec![0; len];
        input.read_exact(&mut body)?;
        let result = serde_json::from_slice::<Command>(&body)
            .map_err(|_| Failure::Invalid)
            .and_then(&mut dispatch)
            .unwrap_or_else(|error| json!({"ok":false, "error":error}));
        let bytes = serde_json::to_vec(&result)?;
        if bytes.len() > MAX_FRAME {
            return Err(io::ErrorKind::InvalidData.into());
        }
        output.write_all(&(bytes.len() as u32).to_be_bytes())?;
        output.write_all(&bytes)?;
        output.flush()?;
    }
}

#[cfg(test)]
mod strict;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::{
        catalog::{Channels, ReplaceChannels},
        chat_commands::HistoryPage,
        moderation_commands::{ApplyTimeout, Timeouts},
        ownership::{ConsentOwnership, Ownership, TransferOwnership},
        roles_ops::{ReplaceRoles, Roles},
        session::{Join, Resume},
    };
    use intercord_storage::admission::Method;

    #[test]
    fn rejects_malformed_or_ambiguous_commands() {
        let good = json!({"op":"join","member":"member","discord_id":"1","proof":"a".repeat(64),
            "expires":5,"session":"b".repeat(64),"revision":0});
        assert!(matches!(
            serde_json::from_value::<Command>(good.clone()),
            Ok(Command::Join(Join {
                invite: Method::Direct,
                discord_id: Some(discord_id),
                ..
            })) if discord_id == "1"
        ));
        let mut maximum = good.clone();
        maximum["discord_id"] = json!("18446744073709551615");
        assert!(matches!(
            serde_json::from_value::<Command>(maximum),
            Ok(Command::Join(Join {
                discord_id: Some(discord_id),
                ..
            })) if discord_id == "18446744073709551615"
        ));
        for (key, bad) in [
            ("invite", Value::Null),
            ("invite", json!("")),
            ("discord_id", Value::Null),
            ("discord_id", json!(1)),
            ("discord_id", json!(true)),
            ("discord_id", json!("")),
            ("discord_id", json!("0")),
            ("discord_id", json!("01")),
            ("discord_id", json!("-1")),
            ("discord_id", json!("+1")),
            ("discord_id", json!(" 1")),
            ("discord_id", json!("1 ")),
            ("discord_id", json!("1a")),
            ("discord_id", json!("100000000000000000000")),
            ("discord_id", json!("18446744073709551616")),
            ("proof", json!("A".repeat(64))),
            ("revision", json!(true)),
            ("op", json!("resume")),
            ("origin", json!("https://other.test")),
        ] {
            let mut cmd = good.clone();
            cmd[key] = bad;
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted invalid field {key}"
            );
        }
        let mut missing = good.clone();
        missing.as_object_mut().unwrap().remove("discord_id");
        assert!(matches!(
            serde_json::from_value::<Command>(missing),
            Ok(Command::Join(Join {
                discord_id: None,
                ..
            }))
        ));
        let resume = json!({"op":"resume","member":"member","proof":"a".repeat(64),
            "expires":5,"session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(resume.clone()),
            Ok(Command::Resume(Resume {
                discord_id: None,
                ..
            }))
        ));
        let mut resume_with_id = resume;
        resume_with_id["discord_id"] = json!("1");
        assert!(matches!(
            serde_json::from_value::<Command>(resume_with_id),
            Ok(Command::Resume(Resume {
                discord_id: Some(discord_id),
                ..
            })) if discord_id == "1"
        ));
        let mut unknown = good;
        unknown["extra"] = json!(true);
        assert!(serde_json::from_value::<Command>(unknown).is_err());
        for input in [
            r#"{"op":"ping","extra":0}"#,
            r#"{"op":"ping","op":"ping"}"#,
            r#"{"op":"resume","member":"member","discord_id":"1","discord_id":"2","proof":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","expires":5,"session":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}"#,
        ] {
            assert!(serde_json::from_str::<Command>(input).is_err());
        }
        let transfer = json!({"op":"transfer_ownership","session":"b".repeat(64),
            "target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "target_generation":1,
            "revision":0});
        assert!(matches!(
            serde_json::from_value::<Command>(transfer.clone()),
            Ok(Command::TransferOwnership(TransferOwnership {
                target_generation: 1,
                revision: 0,
                ..
            }))
        ));
        let mut duplicate = transfer;
        duplicate["unknown"] = json!(true);
        assert!(serde_json::from_value::<Command>(duplicate).is_err());
        let ownership = json!({"op":"ownership","session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(ownership),
            Ok(Command::Ownership(Ownership { .. }))
        ));
        assert!(matches!(
            serde_json::from_value::<Command>(json!({"op":"settings"})),
            Ok(Command::Settings {})
        ));
        let roles = json!({"op":"roles","session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(roles),
            Ok(Command::Roles(Roles { .. }))
        ));
        let channels = json!({"op":"channels","session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(channels),
            Ok(Command::Channels(Channels { .. }))
        ));
        let replacement = json!({"op":"replace_channels","session":"b".repeat(64),"revision":0,
            "channels":[{"id":"general","name":"general","type":"text","parentId":null,
                "position":0,"topic":null,"slowmode":0,"overwrites":[]} ]});
        assert!(matches!(
            serde_json::from_value::<Command>(replacement),
            Ok(Command::ReplaceChannels(ReplaceChannels { .. }))
        ));
        let replacement = json!({"op":"replace_roles","session":"b".repeat(64),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
        assert!(matches!(
            serde_json::from_value::<Command>(replacement),
            Ok(Command::ReplaceRoles(ReplaceRoles { .. }))
        ));
        let consent = json!({"op":"consent_ownership","session":"b".repeat(64),"revision":0});
        assert!(matches!(
            serde_json::from_value::<Command>(consent.clone()),
            Ok(Command::ConsentOwnership(ConsentOwnership {
                revision: 0,
                ..
            }))
        ));
        let mut duplicate = consent;
        duplicate["unknown"] = json!(true);
        assert!(serde_json::from_value::<Command>(duplicate).is_err());

        let page = json!({"op":"history_page","session":"b".repeat(64),"channel":"general"});
        assert!(matches!(
            serde_json::from_value::<Command>(page.clone()),
            Ok(Command::HistoryPage(HistoryPage { before: None, .. }))
        ));
        let mut page_with_cursor = page.clone();
        page_with_cursor["before"] = json!(50);
        assert!(matches!(
            serde_json::from_value::<Command>(page_with_cursor),
            Ok(Command::HistoryPage(HistoryPage {
                before: Some(50),
                ..
            }))
        ));
        for bad in [
            Value::Null,
            json!(0),
            json!(-1),
            json!("50"),
            json!(true),
            json!(1.5),
        ] {
            let mut command = page.clone();
            command["before"] = bad;
            assert!(serde_json::from_value::<Command>(command).is_err());
        }
        let mut extra = page.clone();
        extra["unknown"] = json!(true);
        assert!(serde_json::from_value::<Command>(extra).is_err());
        assert!(serde_json::from_str::<Command>(
            r#"{"op":"history_page","session":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","channel":"general","before":1,"before":2}"#
        )
        .is_err());
        let timeout = json!({
            "op":"apply_timeout","session":"b".repeat(64),
            "target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "target_generation":1,"duration_seconds":60,"request_id":"req-1"
        });
        assert!(matches!(
            serde_json::from_value::<Command>(timeout.clone()),
            Ok(Command::ApplyTimeout(ApplyTimeout {
                target_generation: 1,
                duration_seconds: 60,
                ..
            }))
        ));
        for (key, bad) in [
            ("target", json!(1)),
            ("target_generation", json!("1")),
            ("target_generation", json!(1.5)),
            ("duration_seconds", json!(true)),
            ("request_id", json!(null)),
            ("session", json!("A".repeat(64))),
        ] {
            let mut cmd = timeout.clone();
            cmd[key] = bad;
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted invalid timeout field {key}"
            );
        }
        for missing in [
            "target",
            "target_generation",
            "duration_seconds",
            "request_id",
        ] {
            let mut cmd = timeout.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted missing timeout field {missing}"
            );
        }
        let mut extra = timeout;
        extra["extra"] = json!(true);
        assert!(serde_json::from_value::<Command>(extra).is_err());
        assert!(matches!(
            serde_json::from_value::<Command>(json!({"op":"timeouts","session":"b".repeat(64)})),
            Ok(Command::Timeouts(Timeouts { .. }))
        ));
        assert!(serde_json::from_value::<Command>(
            json!({"op":"timeouts","session":"b".repeat(64),"extra":true})
        )
        .is_err());
    }

    #[test]
    fn missing_discord_id_reaches_dispatch_as_none() {
        let payload =
            json!({"op":"resume","member":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "proof":"a".repeat(64),"expires":5,"session":"b".repeat(64)})
            .to_string();
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend(payload.as_bytes());
        let mut replies = vec![];
        let mut dispatched = None;
        serve(bytes.as_slice(), &mut replies, |command| {
            let Command::Resume(Resume { discord_id, .. }) = command else {
                unreachable!()
            };
            dispatched = Some(discord_id);
            Ok(json!({"ok":true}))
        })
        .unwrap();
        assert_eq!(dispatched, Some(None));
        let mut input = replies.as_slice();
        let mut header = [0; 4];
        input.read_exact(&mut header).unwrap();
        let (frame, tail) = input.split_at(u32::from_be_bytes(header) as usize);
        assert_eq!(
            serde_json::from_slice::<Value>(frame).unwrap(),
            json!({"ok": true})
        );
        assert!(tail.is_empty());
    }

    #[test]
    fn malformed_discord_id_is_rejected_before_dispatch() {
        let payload =
            json!({"op":"resume","member":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "discord_id":"01","proof":"a".repeat(64),"expires":5,"session":"b".repeat(64)})
            .to_string();
        let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
        bytes.extend(payload.as_bytes());
        let mut replies = vec![];
        serve(bytes.as_slice(), &mut replies, |_| unreachable!()).unwrap();
        let mut input = replies.as_slice();
        let mut header = [0; 4];
        input.read_exact(&mut header).unwrap();
        let (frame, tail) = input.split_at(u32::from_be_bytes(header) as usize);
        assert_eq!(
            serde_json::from_slice::<Value>(frame).unwrap(),
            json!({"ok": false, "error": "invalid"})
        );
        assert!(tail.is_empty());
    }

    #[test]
    fn packet_four_is_bounded_and_bad_json_does_not_desynchronize() {
        let mut bytes = vec![];
        for payload in [r#"{"op":"ping"}"#, "?", r#"{"op":"ping"}"#] {
            bytes.extend((payload.len() as u32).to_be_bytes());
            bytes.extend(payload.as_bytes());
        }
        let mut replies = vec![];
        serve(bytes.as_slice(), &mut replies, |_| Ok(json!({"ok":true}))).unwrap();
        let mut input = replies.as_slice();
        for ok in [true, false, true] {
            let mut header = [0; 4];
            input.read_exact(&mut header).unwrap();
            let (frame, tail) = input.split_at(u32::from_be_bytes(header) as usize);
            assert_eq!(serde_json::from_slice::<Value>(frame).unwrap()["ok"], ok);
            input = tail;
        }
        assert!(input.is_empty());
        for bad in [vec![0, 0], vec![0, 0, 0, 1], vec![0, 0, 64, 1]] {
            assert!(serve(bad.as_slice(), vec![], |_| unreachable!()).is_err());
        }
    }
}
