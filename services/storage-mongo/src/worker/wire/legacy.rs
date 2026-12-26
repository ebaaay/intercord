//! The parser before the split, unchanged. Removed by the next commit.
#![allow(dead_code)]
use crate::{
    valid_discord_id,
    worker::{digest, Failure},
};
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
