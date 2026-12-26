use super::{digest, valid_discord_id, Failure};
use intercord_storage::admission::{InviteDigest, Method};
use intercord_storage::roles::VoiceSeat;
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

// Absence requests direct admission. In particular, null is not direct.
fn direct() -> Method {
    Method::Direct
}

fn history_before<'de, D: Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    let before = i64::deserialize(input)?;
    if before > 0 {
        Ok(Some(before))
    } else {
        Err(D::Error::custom("invalid history cursor"))
    }
}

// A present JSON null is not the same as an omitted field. Optional command
// arguments must have the exact documented scalar type when they are supplied.
fn optional_non_null<'de, D, T>(input: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(input).map(Some)
}

fn forum_limit<'de, D: Deserializer<'de>>(input: D) -> Result<Option<u32>, D::Error> {
    let limit = u32::deserialize(input)?;
    if (1..=50).contains(&limit) {
        Ok(Some(limit))
    } else {
        Err(D::Error::custom("invalid forum page limit"))
    }
}

fn invite<'de, D: Deserializer<'de>>(input: D) -> Result<Method, D::Error> {
    Ok(Method::Invite(InviteDigest(Digest::deserialize(input)?.0)))
}

// Missing means a legacy v1 command and retains legacy admission semantics.
// A present value (including explicit null) must be a canonical Discord ID.
fn optional_canonical_discord_id<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<String>, D::Error> {
    let raw = String::deserialize(input)?;
    if valid_discord_id(&raw) {
        Ok(Some(raw))
    } else {
        Err(D::Error::custom("invalid canonical discord id"))
    }
}

fn voice_seat<'de, D: Deserializer<'de>>(input: D) -> Result<VoiceSeat, D::Error> {
    match String::deserialize(input)?.as_str() {
        "listen" => Ok(VoiceSeat::Listen),
        "publish" => Ok(VoiceSeat::Publish),
        _ => Err(D::Error::custom("invalid voice seat")),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RoleInput {
    pub id: String,
    pub name: String,
    pub position: u16,
    pub color: Option<String>,
    pub hoist: bool,
    pub permissions: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AssignmentInput {
    pub member: String,
    pub generation: i64,
    #[serde(rename = "roleIds")]
    pub role_ids: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OverwriteInput {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub generation: Option<i64>,
    pub allow: String,
    pub deny: String,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumTagInput {
    pub id: String,
    pub name: String,
    pub required: bool,
    pub restricted: bool,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumInput {
    pub guidelines: String,
    pub tags: Vec<ForumTagInput>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChannelInput {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(rename = "type", default)]
    pub kind: Option<String>,
    #[serde(rename = "parentId", default, deserialize_with = "nullable_string")]
    pub parent_id: Option<Option<String>>,
    #[serde(default)]
    pub position: Option<u16>,
    #[serde(default, deserialize_with = "nullable_string")]
    pub topic: Option<Option<String>>,
    #[serde(default)]
    pub slowmode: Option<u32>,
    #[serde(rename = "permissionsMode", default)]
    pub permissions_mode: Option<String>,
    #[serde(default)]
    pub overwrites: Option<Vec<OverwriteInput>>,
    #[serde(default, deserialize_with = "nullable_forum")]
    pub forum: Option<Option<ForumInput>>,
}

fn nullable_string<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<Option<String>>, D::Error> {
    Ok(Some(Option::<String>::deserialize(input)?))
}

fn nullable_forum<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<Option<ForumInput>>, D::Error> {
    Ok(Some(Option::<ForumInput>::deserialize(input)?))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum Command {
    Ping {},
    Settings {},
    Roles {
        session: Digest,
    },
    Channels {
        session: Digest,
    },
    #[serde(rename = "replace_channels")]
    ReplaceChannels {
        session: Digest,
        revision: i64,
        channels: Vec<ChannelInput>,
    },
    #[serde(rename = "replace_roles")]
    ReplaceRoles {
        session: Digest,
        revision: i64,
        roles: Vec<RoleInput>,
        assignments: Vec<AssignmentInput>,
        channels: Vec<ChannelInput>,
    },
    Resume {
        member: String,
        #[serde(default, deserialize_with = "optional_canonical_discord_id")]
        discord_id: Option<String>,
        proof: Digest,
        expires: i64,
        session: Digest,
    },
    Join {
        member: String,
        #[serde(default, deserialize_with = "optional_canonical_discord_id")]
        discord_id: Option<String>,
        proof: Digest,
        expires: i64,
        session: Digest,
        revision: i64,
        #[serde(default = "direct", deserialize_with = "invite")]
        invite: Method,
    },
    Auth {
        session: Digest,
    },
    #[serde(rename = "voice_admit")]
    VoiceAdmit {
        session: Digest,
        channel: String,
        #[serde(deserialize_with = "voice_seat")]
        seat: VoiceSeat,
    },
    Ownership {
        session: Digest,
    },
    #[serde(rename = "consent_ownership")]
    ConsentOwnership {
        session: Digest,
        revision: i64,
    },
    Revoke {
        session: Digest,
    },
    Leave {
        session: Digest,
    },
    #[serde(rename = "transfer_ownership")]
    TransferOwnership {
        session: Digest,
        target: String,
        target_generation: i64,
        revision: i64,
    },
    #[serde(rename = "apply_timeout")]
    ApplyTimeout {
        session: Digest,
        target: String,
        target_generation: i64,
        duration_seconds: i64,
        request_id: String,
    },
    Kick {
        session: Digest,
        target: String,
        target_generation: i64,
        request_id: String,
    },
    Timeouts {
        session: Digest,
    },
    Post {
        session: Digest,
        channel: String,
        nonce: String,
        content: String,
        #[serde(default)]
        attachments: Vec<String>,
    },
    History {
        session: Digest,
        channel: String,
    },
    #[serde(rename = "history_page")]
    HistoryPage {
        session: Digest,
        channel: String,
        #[serde(default, deserialize_with = "history_before")]
        before: Option<i64>,
    },
    #[serde(rename = "attachment_upload")]
    AttachmentUpload {
        session: Digest,
        channel: String,
        nonce: String,
        filename: String,
        #[serde(rename = "contentType")]
        content_type: String,
        data: String,
        #[serde(default)]
        scoped: bool,
    },
    #[serde(rename = "attachment_get")]
    AttachmentGet {
        session: Digest,
        attachment: String,
    },
    #[serde(rename = "forum_post")]
    ForumPost {
        session: Digest,
        channel: String,
        title: String,
        tags: Vec<String>,
        content: String,
        nonce: String,
        #[serde(default, deserialize_with = "optional_non_null")]
        visibility: Option<String>,
    },
    #[serde(rename = "forum_list")]
    ForumList {
        session: Digest,
        channel: String,
        #[serde(default, deserialize_with = "optional_non_null")]
        tag: Option<String>,
        #[serde(default, deserialize_with = "optional_non_null")]
        sort: Option<String>,
        #[serde(default, deserialize_with = "forum_limit")]
        limit: Option<u32>,
        #[serde(default, deserialize_with = "optional_non_null")]
        cursor: Option<String>,
        #[serde(default, deserialize_with = "optional_non_null")]
        archived: Option<bool>,
        #[serde(default, deserialize_with = "optional_non_null")]
        visibility: Option<String>,
    },
    #[serde(rename = "forum_thread")]
    ForumThread {
        session: Digest,
        thread: String,
    },
    #[serde(rename = "forum_reply")]
    ForumReply {
        session: Digest,
        thread: String,
        content: String,
        nonce: String,
    },
    #[serde(rename = "forum_update")]
    ForumUpdate {
        session: Digest,
        thread: String,
        #[serde(default, deserialize_with = "optional_non_null")]
        pinned: Option<bool>,
        #[serde(default, deserialize_with = "optional_non_null")]
        locked: Option<bool>,
        #[serde(default, deserialize_with = "optional_non_null")]
        archived: Option<bool>,
        nonce: String,
    },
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

    #[test]
    fn rejects_malformed_or_ambiguous_commands() {
        let good = json!({"op":"join","member":"member","discord_id":"1","proof":"a".repeat(64),
            "expires":5,"session":"b".repeat(64),"revision":0});
        assert!(matches!(
            serde_json::from_value::<Command>(good.clone()),
            Ok(Command::Join {
                invite: Method::Direct,
                discord_id: Some(discord_id),
                ..
            }) if discord_id == "1"
        ));
        let mut maximum = good.clone();
        maximum["discord_id"] = json!("18446744073709551615");
        assert!(matches!(
            serde_json::from_value::<Command>(maximum),
            Ok(Command::Join {
                discord_id: Some(discord_id),
                ..
            }) if discord_id == "18446744073709551615"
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
            Ok(Command::Join {
                discord_id: None,
                ..
            })
        ));
        let resume = json!({"op":"resume","member":"member","proof":"a".repeat(64),
            "expires":5,"session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(resume.clone()),
            Ok(Command::Resume {
                discord_id: None,
                ..
            })
        ));
        let mut resume_with_id = resume;
        resume_with_id["discord_id"] = json!("1");
        assert!(matches!(
            serde_json::from_value::<Command>(resume_with_id),
            Ok(Command::Resume {
                discord_id: Some(discord_id),
                ..
            }) if discord_id == "1"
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
            Ok(Command::TransferOwnership {
                target_generation: 1,
                revision: 0,
                ..
            })
        ));
        let mut duplicate = transfer;
        duplicate["unknown"] = json!(true);
        assert!(serde_json::from_value::<Command>(duplicate).is_err());
        let ownership = json!({"op":"ownership","session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(ownership),
            Ok(Command::Ownership { .. })
        ));
        assert!(matches!(
            serde_json::from_value::<Command>(json!({"op":"settings"})),
            Ok(Command::Settings {})
        ));
        let roles = json!({"op":"roles","session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(roles),
            Ok(Command::Roles { .. })
        ));
        let channels = json!({"op":"channels","session":"b".repeat(64)});
        assert!(matches!(
            serde_json::from_value::<Command>(channels),
            Ok(Command::Channels { .. })
        ));
        let replacement = json!({"op":"replace_channels","session":"b".repeat(64),"revision":0,
            "channels":[{"id":"general","name":"general","type":"text","parentId":null,
                "position":0,"topic":null,"slowmode":0,"overwrites":[]} ]});
        assert!(matches!(
            serde_json::from_value::<Command>(replacement),
            Ok(Command::ReplaceChannels { .. })
        ));
        let replacement = json!({"op":"replace_roles","session":"b".repeat(64),"revision":0,
            "roles":[{"id":"everyone","name":"@everyone","position":0,"color":null,"hoist":false,"permissions":"68608"}],
            "assignments":[],"channels":[{"id":"general","overwrites":[]}]});
        assert!(matches!(
            serde_json::from_value::<Command>(replacement),
            Ok(Command::ReplaceRoles { .. })
        ));
        let consent = json!({"op":"consent_ownership","session":"b".repeat(64),"revision":0});
        assert!(matches!(
            serde_json::from_value::<Command>(consent.clone()),
            Ok(Command::ConsentOwnership { revision: 0, .. })
        ));
        let mut duplicate = consent;
        duplicate["unknown"] = json!(true);
        assert!(serde_json::from_value::<Command>(duplicate).is_err());

        let page = json!({"op":"history_page","session":"b".repeat(64),"channel":"general"});
        assert!(matches!(
            serde_json::from_value::<Command>(page.clone()),
            Ok(Command::HistoryPage { before: None, .. })
        ));
        let mut page_with_cursor = page.clone();
        page_with_cursor["before"] = json!(50);
        assert!(matches!(
            serde_json::from_value::<Command>(page_with_cursor),
            Ok(Command::HistoryPage {
                before: Some(50),
                ..
            })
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
            Ok(Command::ApplyTimeout {
                target_generation: 1,
                duration_seconds: 60,
                ..
            })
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
            Ok(Command::Timeouts { .. })
        ));
        assert!(serde_json::from_value::<Command>(
            json!({"op":"timeouts","session":"b".repeat(64),"extra":true})
        )
        .is_err());
    }

    #[test]
    fn kick_commands_are_strict() {
        let kick = json!({
            "op":"kick","session":"b".repeat(64),
            "target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "target_generation":1,"request_id":"req-1"
        });
        assert!(matches!(
            serde_json::from_value::<Command>(kick.clone()),
            Ok(Command::Kick {
                target_generation: 1,
                ..
            })
        ));
        for (key, bad) in [
            ("target", json!(1)),
            ("target_generation", json!("1")),
            ("target_generation", json!(1.5)),
            ("request_id", json!(null)),
            ("session", json!("A".repeat(64))),
            ("extra", json!(true)),
        ] {
            let mut cmd = kick.clone();
            cmd[key] = bad;
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted invalid kick field {key}"
            );
        }
        for missing in ["session", "target", "target_generation", "request_id"] {
            let mut cmd = kick.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted missing kick field {missing}"
            );
        }
        let duplicate = kick
            .to_string()
            .replacen('{', r#"{"request_id":"req-2","#, 1);
        assert!(serde_json::from_str::<Command>(&duplicate).is_err());
    }

    #[test]
    fn voice_admission_commands_are_strict() {
        let admit = json!({
            "op":"voice_admit","session":"b".repeat(64),"channel":"voice","seat":"publish"
        });
        assert!(matches!(
            serde_json::from_value::<Command>(admit.clone()),
            Ok(Command::VoiceAdmit {
                seat: VoiceSeat::Publish,
                ..
            })
        ));
        for (key, bad) in [
            ("session", json!("A".repeat(64))),
            ("channel", json!(null)),
            ("channel", json!(1)),
            ("seat", json!(null)),
            ("seat", json!("Publish")),
            ("seat", json!("speak")),
            ("seat", json!({"publish":null})),
            ("generation", json!(1)),
        ] {
            let mut cmd = admit.clone();
            cmd[key] = bad;
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted invalid voice field {key}"
            );
        }
        for missing in ["session", "channel", "seat"] {
            let mut cmd = admit.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted missing voice field {missing}"
            );
        }
        let duplicate = admit.to_string().replacen('{', r#"{"seat":"listen","#, 1);
        assert!(serde_json::from_str::<Command>(&duplicate).is_err());
    }

    #[test]
    fn duplicate_timeout_fields_are_rejected_before_dispatch() {
        for payload in [
            format!(
                r#"{{"op":"timeouts","session":"{}","session":"{}"}}"#,
                "b".repeat(64),
                "b".repeat(64)
            ),
            format!(
                r#"{{"op":"apply_timeout","session":"{}","target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","target_generation":1,"duration_seconds":60,"request_id":"req-1","request_id":"req-2"}}"#,
                "b".repeat(64)
            ),
        ] {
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
    }

    #[test]
    fn forum_commands_and_channel_metadata_are_strict() {
        let session = "b".repeat(64);
        let post = json!({"op":"forum_post","session":session,"channel":"help",
            "title":"Need help","tags":["bug"],"content":"Details","nonce":"n1"});
        assert!(matches!(
            serde_json::from_value::<Command>(post.clone()),
            Ok(Command::ForumPost {
                tags,
                visibility: None,
                ..
            }) if tags == vec!["bug".to_owned()]
        ));
        let mut private_post = post.clone();
        private_post["visibility"] = json!("private");
        assert!(matches!(
            serde_json::from_value::<Command>(private_post),
            Ok(Command::ForumPost {
                visibility: Some(visibility),
                ..
            }) if visibility == "private"
        ));
        for (key, bad) in [
            ("tags", json!("bug")),
            ("tags", json!([1])),
            ("tags", Value::Null),
            ("title", json!(1)),
            ("nonce", Value::Null),
            ("visibility", Value::Null),
            ("visibility", json!(1)),
            ("extra", json!(true)),
        ] {
            let mut command = post.clone();
            command[key] = bad;
            assert!(serde_json::from_value::<Command>(command).is_err());
        }

        let list = json!({"op":"forum_list","session":session,"channel":"help"});
        assert!(matches!(
            serde_json::from_value::<Command>(list.clone()),
            Ok(Command::ForumList {
                tag: None,
                sort: None,
                limit: None,
                cursor: None,
                archived: None,
                visibility: None,
                ..
            })
        ));
        let mut full = list.clone();
        full["tag"] = json!("bug");
        full["sort"] = json!("created");
        full["limit"] = json!(50);
        full["cursor"] = json!("vfc1.00");
        full["archived"] = json!(true);
        full["visibility"] = json!("private");
        assert!(matches!(
            serde_json::from_value::<Command>(full),
            Ok(Command::ForumList {
                tag: Some(_),
                sort: Some(_),
                limit: Some(50),
                cursor: Some(_),
                archived: Some(true),
                visibility: Some(visibility),
                ..
            }) if visibility == "private"
        ));
        for (key, bad) in [
            ("tag", Value::Null),
            ("sort", Value::Null),
            ("limit", Value::Null),
            ("limit", json!(0)),
            ("limit", json!(51)),
            ("limit", json!(-1)),
            ("cursor", Value::Null),
            ("archived", Value::Null),
            ("archived", json!("true")),
            ("visibility", Value::Null),
            ("visibility", json!(1)),
            ("extra", json!(true)),
        ] {
            let mut command = list.clone();
            command[key] = bad;
            assert!(serde_json::from_value::<Command>(command).is_err());
        }

        let update = json!({"op":"forum_update","session":session,"thread":"thread-1",
            "pinned":true,"nonce":"n1"});
        assert!(matches!(
            serde_json::from_value::<Command>(update.clone()),
            Ok(Command::ForumUpdate {
                pinned: Some(true),
                locked: None,
                archived: None,
                ..
            })
        ));
        for (key, bad) in [
            ("pinned", Value::Null),
            ("pinned", json!("true")),
            ("locked", json!(1)),
            ("archived", Value::Null),
            ("nonce", Value::Null),
            ("extra", json!(true)),
        ] {
            let mut command = update.clone();
            command[key] = bad;
            assert!(serde_json::from_value::<Command>(command).is_err());
        }

        let catalog = json!({"op":"replace_channels","session":session,"revision":0,
        "channels":[
            {"id":"general","overwrites":[]},
            {"id":"help","overwrites":[],
             "forum":{"guidelines":"Read first.","tags":[
                {"id":"bug","name":"Bug","required":true,"restricted":false}
             ]}}
        ]});
        let Ok(Command::ReplaceChannels { channels, .. }) =
            serde_json::from_value::<Command>(catalog.clone())
        else {
            panic!("valid forum catalog was rejected");
        };
        assert!(channels[0].forum.is_none());
        assert!(channels[1].forum.as_ref().is_some_and(Option::is_some));

        let mut nulled = catalog;
        nulled["channels"][1]["forum"] = Value::Null;
        let Ok(Command::ReplaceChannels { channels, .. }) =
            serde_json::from_value::<Command>(nulled)
        else {
            panic!("explicit null forum must parse for validation");
        };
        assert!(matches!(channels[1].forum, Some(None)));

        let mut extra = json!({"op":"replace_channels","session":session,"revision":0,
            "channels":[{"id":"general","forum":{"guidelines":"x","tags":[] ,"extra":1}}]});
        assert!(serde_json::from_value::<Command>(extra.clone()).is_err());
        extra["channels"][0]["forum"] = json!("forums");
        assert!(serde_json::from_value::<Command>(extra).is_err());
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
            let Command::Resume { discord_id, .. } = command else {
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
