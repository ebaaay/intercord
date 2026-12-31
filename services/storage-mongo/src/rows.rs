//! Private BSON layout. Read selectors are scoped and typed. Never interpret
//! a malformed document as an absent one or default an unknown method to direct.

use super::{
    display, valid_discord_id,
    StoreError::{self, Corrupt},
};
use intercord_storage::admission::{
    Invite, InviteDigest, Member, Membership, Method, Policy, Request, Scope,
};
use intercord_storage::moderation::valid_reason;
use intercord_storage::ownership::{Consent, Owner};
use intercord_storage::roles::{
    Assignment, Channel, Config, ForumConfig, ForumTag, Overwrite, Role,
};
use mongodb::bson::{
    doc, spec::BinarySubtype, Binary, Bson, Document, RawBsonRef, RawDocument, RawDocumentBuf,
};

pub(super) struct CommunitySettings {
    pub name: String,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub revision: i64,
    /// Whether the stored values are exactly these. Otherwise some of them
    /// cannot be shown: `--check` fails, and the next save replaces them.
    pub sound: bool,
}

/// While a community has one, it admits nobody else and names the owner.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct OwnerInvite {
    pub digest: InviteDigest,
    /// Unix milliseconds.
    pub expires: i64,
}

pub(super) const MAX_MEMBER_VALUE: i64 = (1_i64 << 53) - 1;
pub(super) const MAX_TIMEOUT_SECONDS: i64 = 2_419_200;
const TIMEOUT_EVENT: &str = "timeout_applied";
const TRANSFER_EVENT: &str = "ownership_transfer_receipt";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TimeoutRecord {
    pub member: String,
    pub generation: i64,
    pub until: i64,
    pub revision: i64,
    pub request_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TimeoutReceipt {
    pub actor: String,
    pub actor_generation: i64,
    pub target: String,
    pub target_generation: i64,
    pub duration_seconds: i64,
    pub until: i64,
    pub revision: i64,
    pub reason: Option<String>,
    pub request_id: String,
}

/// An action whose receipt needs no more than who, whom and the new revision.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ActionEvent {
    Kicked,
    TimeoutRemoved,
    Banned,
    Unbanned,
}

impl ActionEvent {
    fn name(self) -> &'static str {
        match self {
            Self::Kicked => "member_kicked",
            Self::TimeoutRemoved => "timeout_removed",
            Self::Banned => "member_banned",
            Self::Unbanned => "member_unbanned",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ActionReceipt {
    pub event: ActionEvent,
    pub actor: String,
    pub actor_generation: i64,
    pub target: String,
    pub target_generation: i64,
    /// The timeout's revision for a removed timeout, otherwise the target's
    /// generation afterwards: the next one if the action ended a membership.
    pub revision: i64,
    pub reason: Option<String>,
    pub request_id: String,
}

fn valid_pairwise_member(value: &str) -> bool {
    value.len() == 45
        && value.starts_with("m_")
        && value[2..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_request_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// What the community shows of itself. An operator may have written these
/// values by hand. One that clients refuse must not close the community, because
/// then its owner could not repair it either.
pub(super) fn settings(scope: Scope, row: &Document) -> Result<CommunitySettings, StoreError> {
    if row.len() != 5 || !row.get_document("_id").is_ok_and(|id| id == &key(scope)) {
        return Err(Corrupt);
    }
    let text = |field: &str| match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::String(value)) => Ok(Some(value.as_str())),
        _ => Err(Corrupt),
    };
    let stored = row.get_str("name").map_err(|_| Corrupt)?;
    let name = display::shown_name(stored);
    let description = text("description")?;
    let icon = text("icon")?;
    let shown = description
        .filter(|value| display::showable(value, display::MAX_DESCRIPTION))
        .map(|value| value.trim().to_owned());
    let safe = icon
        .filter(|value| display::showable_icon(value))
        .map(str::to_owned);
    let (revision, exact) = match row.get("revision") {
        Some(Bson::Int64(revision)) => (*revision, true),
        // What the MongoDB shell writes for a plain number.
        Some(Bson::Int32(revision)) => (i64::from(*revision), false),
        _ => return Err(Corrupt),
    };
    if !(0..=MAX_MEMBER_VALUE).contains(&revision) {
        return Err(Corrupt);
    }
    Ok(CommunitySettings {
        sound: exact
            && name == stored
            && shown.is_some() == description.is_some()
            && safe.is_some() == icon.is_some(),
        name,
        description: shown,
        icon: safe,
        revision,
    })
}

fn decimal(value: &Bson) -> Result<u64, StoreError> {
    let raw = value.as_str().ok_or(Corrupt)?;
    if raw.is_empty()
        || (raw.len() > 1 && raw.starts_with('0'))
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Corrupt);
    }
    raw.parse().map_err(|_| Corrupt)
}

pub(super) fn role_doc(role: &Role) -> Document {
    doc! { "id": &role.id, "name": &role.name, "position": i32::from(role.position),
    "color": role.color.clone().map_or(Bson::Null, Bson::String), "hoist": role.hoist,
    "permissions": role.permissions.to_string() }
}

fn assignment_doc(assignment: &Assignment) -> Document {
    doc! { "member": &assignment.member, "generation": assignment.generation,
    "roleIds": assignment.role_ids.clone() }
}

fn overwrite_doc(overwrite: &Overwrite) -> Document {
    doc! { "type": &overwrite.kind, "id": &overwrite.id,
    "generation": overwrite.generation.map_or(Bson::Null, Bson::Int64),
    "allow": overwrite.allow.to_string(), "deny": overwrite.deny.to_string() }
}

fn forum_tag_doc(tag: &ForumTag) -> Document {
    doc! {
        "id": &tag.id,
        "name": &tag.name,
        "required": tag.required,
        "restricted": tag.restricted
    }
}

fn forum_doc(forum: &ForumConfig) -> Document {
    doc! {
        "guidelines": &forum.guidelines,
        "tags": forum.tags.iter().map(forum_tag_doc).collect::<Vec<_>>()
    }
}

fn forum_from_row(value: &Bson) -> Result<ForumConfig, StoreError> {
    let forum = value.as_document().ok_or(Corrupt)?;
    if forum.len() != 2 {
        return Err(Corrupt);
    }
    let guidelines = forum.get_str("guidelines").map_err(|_| Corrupt)?;
    let tags = forum
        .get_array("tags")
        .map_err(|_| Corrupt)?
        .iter()
        .map(|value| {
            let tag = value.as_document().ok_or(Corrupt)?;
            if tag.len() != 4 {
                return Err(Corrupt);
            }
            Ok(ForumTag {
                id: tag.get_str("id").map_err(|_| Corrupt)?.to_owned(),
                name: tag.get_str("name").map_err(|_| Corrupt)?.to_owned(),
                required: tag.get_bool("required").map_err(|_| Corrupt)?,
                restricted: tag.get_bool("restricted").map_err(|_| Corrupt)?,
            })
        })
        .collect::<Result<Vec<_>, StoreError>>()?;
    let config = ForumConfig {
        guidelines: guidelines.to_owned(),
        tags,
    };
    if !intercord_storage::channels::valid_forum(&config) {
        return Err(Corrupt);
    }
    Ok(config)
}

pub(super) fn channel_doc(channel: &Channel) -> Document {
    let mut row = doc! {
        "id": &channel.id,
        "name": &channel.name,
        "type": &channel.kind,
        "parentId": channel.parent_id.clone().map_or(Bson::Null, Bson::String),
        "position": i32::from(channel.position),
        "topic": channel.topic.clone().map_or(Bson::Null, Bson::String),
        "slowmode": i64::from(channel.slowmode_seconds),
        "permissionsMode": &channel.permissions_mode,
        "overwrites": channel.overwrites.iter().map(overwrite_doc).collect::<Vec<_>>()
    };
    if let Some(forum) = &channel.forum {
        row.insert("forum", forum_doc(forum));
    }
    row
}

/// One role as `role_doc` writes it.
pub(super) fn role(row: &Document) -> Result<Role, StoreError> {
    if row.len() != 6 {
        return Err(Corrupt);
    }
    Ok(Role {
        id: row.get_str("id").map_err(|_| Corrupt)?.to_owned(),
        name: row.get_str("name").map_err(|_| Corrupt)?.to_owned(),
        position: u16::try_from(row.get_i32("position").map_err(|_| Corrupt)?)
            .map_err(|_| Corrupt)?,
        color: match row.get("color") {
            Some(Bson::Null) => None,
            Some(Bson::String(value)) => Some(value.clone()),
            _ => return Err(Corrupt),
        },
        hoist: row.get_bool("hoist").map_err(|_| Corrupt)?,
        permissions: decimal(row.get("permissions").ok_or(Corrupt)?)?,
    })
}

pub(super) fn role_config(scope: Scope, row: &Document) -> Result<Config, StoreError> {
    let scoped = key(scope);
    if row.len() != 5 || !row.get_document("_id").is_ok_and(|id| id == &scoped) {
        return Err(Corrupt);
    }
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    let roles = row
        .get_array("roles")
        .map_err(|_| Corrupt)?
        .iter()
        .map(|value| role(value.as_document().ok_or(Corrupt)?))
        .collect::<Result<Vec<_>, StoreError>>()?;
    let assignments = row
        .get_array("assignments")
        .map_err(|_| Corrupt)?
        .iter()
        .map(|value| {
            let assignment = value.as_document().ok_or(Corrupt)?;
            if assignment.len() != 3 {
                return Err(Corrupt);
            }
            let role_ids = assignment
                .get_array("roleIds")
                .map_err(|_| Corrupt)?
                .iter()
                .map(|value| value.as_str().map(str::to_owned).ok_or(Corrupt))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Assignment {
                member: assignment
                    .get_str("member")
                    .map_err(|_| Corrupt)?
                    .to_owned(),
                generation: assignment.get_i64("generation").map_err(|_| Corrupt)?,
                role_ids,
            })
        })
        .collect::<Result<Vec<_>, StoreError>>()?;
    let channels =
        row.get_array("channels")
            .map_err(|_| Corrupt)?
            .iter()
            .map(|value| {
                let channel = value.as_document().ok_or(Corrupt)?;
                if channel.len() != 2 && channel.len() != 9 && channel.len() != 10 {
                    return Err(Corrupt);
                }
                if channel.len() == 10 && !channel.contains_key("forum") {
                    return Err(Corrupt);
                }
                let id = channel.get_str("id").map_err(|_| Corrupt)?.to_owned();
                let (
                    name,
                    kind,
                    parent_id,
                    position,
                    topic,
                    slowmode_seconds,
                    permissions_mode,
                    forum,
                ) = if channel.len() == 2 {
                    if id != "general" {
                        return Err(Corrupt);
                    }
                    (
                        "general".to_owned(),
                        "text".to_owned(),
                        None,
                        0,
                        None,
                        0,
                        "custom".to_owned(),
                        None,
                    )
                } else {
                    let parent_id = match channel.get("parentId") {
                        Some(Bson::Null) => None,
                        Some(Bson::String(value)) => Some(value.clone()),
                        _ => return Err(Corrupt),
                    };
                    let topic = match channel.get("topic") {
                        Some(Bson::Null) => None,
                        Some(Bson::String(value)) => Some(value.clone()),
                        _ => return Err(Corrupt),
                    };
                    let slowmode = channel.get_i64("slowmode").map_err(|_| Corrupt)?;
                    let forum = match channel.get("forum") {
                        Some(value) => Some(forum_from_row(value)?),
                        None => None,
                    };
                    (
                        channel.get_str("name").map_err(|_| Corrupt)?.to_owned(),
                        channel.get_str("type").map_err(|_| Corrupt)?.to_owned(),
                        parent_id,
                        u16::try_from(channel.get_i32("position").map_err(|_| Corrupt)?)
                            .map_err(|_| Corrupt)?,
                        topic,
                        u32::try_from(slowmode).map_err(|_| Corrupt)?,
                        channel
                            .get_str("permissionsMode")
                            .map_err(|_| Corrupt)?
                            .to_owned(),
                        forum,
                    )
                };
                let overwrites = channel
                    .get_array("overwrites")
                    .map_err(|_| Corrupt)?
                    .iter()
                    .map(|value| {
                        let overwrite = value.as_document().ok_or(Corrupt)?;
                        if overwrite.len() != 5 {
                            return Err(Corrupt);
                        }
                        Ok(Overwrite {
                            kind: overwrite.get_str("type").map_err(|_| Corrupt)?.to_owned(),
                            id: overwrite.get_str("id").map_err(|_| Corrupt)?.to_owned(),
                            generation: match overwrite.get("generation") {
                                Some(Bson::Null) => None,
                                Some(Bson::Int64(value)) => Some(*value),
                                _ => return Err(Corrupt),
                            },
                            allow: decimal(overwrite.get("allow").ok_or(Corrupt)?)?,
                            deny: decimal(overwrite.get("deny").ok_or(Corrupt)?)?,
                        })
                    })
                    .collect::<Result<Vec<_>, StoreError>>()?;
                Ok(Channel {
                    id,
                    name,
                    kind,
                    parent_id,
                    position,
                    topic,
                    slowmode_seconds,
                    permissions_mode,
                    overwrites,
                    forum,
                })
            })
            .collect::<Result<Vec<_>, StoreError>>()?;
    Ok(Config {
        revision,
        roles,
        assignments,
        channels,
    })
}

pub(super) fn role_config_row(scope: Scope, config: &Config) -> Document {
    doc! { "_id": key(scope), "revision": config.revision,
    "roles": config.roles.iter().map(role_doc).collect::<Vec<_>>(),
    "assignments": config.assignments.iter().map(assignment_doc).collect::<Vec<_>>(),
    "channels": config.channels.iter().map(channel_doc).collect::<Vec<_>>() }
}

pub(super) fn channel_tombstone_key(scope: Scope, channel: &str) -> Document {
    let mut id = key(scope);
    id.insert("channel", channel);
    id
}

fn binary(digest: InviteDigest) -> Binary {
    Binary {
        subtype: BinarySubtype::Generic,
        bytes: digest.0.to_vec(),
    }
}

pub(super) fn key(scope: Scope) -> Document {
    doc! { "origin": scope.origin, "community": scope.community_id }
}

/// The keys that start with this community, from the first one up to but not
/// including the second. MaxKey sorts after every other value.
pub(super) fn key_bounds(scope: Scope) -> [Document; 2] {
    let first = key(scope);
    let mut last = first.clone();
    last.insert("", Bson::MaxKey);
    [first, last]
}

/// Selects the rows of one community. Always use this when nothing narrower is
/// known. The range uses the index on `_id`. A filter on `_id.origin` and
/// `_id.community` cannot, and reads the rows of every other community too.
pub(super) fn of_community(scope: Scope) -> Document {
    let [first, last] = key_bounds(scope);
    doc! { "_id": { "$gte": first, "$lt": last } }
}

/// Whether the key of a row begins with this community. The audit log has it one
/// level down.
pub(super) fn owns(scope: Scope, row: &RawDocument) -> bool {
    let Ok(own) = RawDocumentBuf::from_document(&key(scope)) else {
        return false;
    };
    // Both without the length at the start, and ours without the end.
    let own = &own.as_bytes()[4..own.as_bytes().len() - 1];
    let begins = |key: &RawDocument| key.as_bytes()[4..].starts_with(own);
    let Ok(id) = row.get_document("_id") else {
        return false;
    };
    match id.iter().next() {
        Some(Ok(("scope" | "member", RawBsonRef::Document(key)))) => begins(key),
        _ => begins(id),
    }
}

pub(super) fn member_key(member: Member) -> Document {
    let mut id = key(member.scope);
    id.insert("member", member.id);
    id
}

pub(super) fn ownership<'a>(scope: Scope<'a>, row: &'a Document) -> Result<Owner<'a>, StoreError> {
    let scoped = key(scope);
    if row.len() != 4 || !row.get_document("_id").is_ok_and(|id| id == &scoped) {
        return Err(Corrupt);
    }
    let id = row.get_str("member").map_err(|_| Corrupt)?;
    let generation = row.get_i64("generation").map_err(|_| Corrupt)?;
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    let member = Member { scope, id };
    if !intercord_storage::admission::valid_member(member) || generation <= 0 || revision < 0 {
        return Err(Corrupt);
    }
    Ok(Owner {
        member,
        generation,
        revision,
    })
}

pub(super) fn timeout_key(scope: Scope, member: &str) -> Document {
    let mut id = key(scope);
    id.insert("member", member);
    id
}

pub(super) fn timeout(
    scope: Scope,
    member: &str,
    row: &Document,
) -> Result<TimeoutRecord, StoreError> {
    if !valid_pairwise_member(member) {
        return Err(Corrupt);
    }
    let expected = timeout_key(scope, member);
    if row.len() != 5
        || !row
            .get_document("_id")
            .is_ok_and(|id| id.iter().eq(expected.iter()))
    {
        return Err(Corrupt);
    }
    let generation = row.get_i64("generation").map_err(|_| Corrupt)?;
    let until = row.get_i64("until").map_err(|_| Corrupt)?;
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    let request_id = row.get_str("requestId").map_err(|_| Corrupt)?;
    if !(1..=MAX_MEMBER_VALUE).contains(&generation)
        || !(1..=MAX_MEMBER_VALUE).contains(&until)
        || !(0..=MAX_MEMBER_VALUE).contains(&revision)
        || !valid_request_id(request_id)
    {
        return Err(Corrupt);
    }
    Ok(TimeoutRecord {
        member: member.to_owned(),
        generation,
        until,
        revision,
        request_id: request_id.to_owned(),
    })
}

pub(super) fn timeout_from_row(scope: Scope, row: &Document) -> Result<TimeoutRecord, StoreError> {
    let id = row.get_document("_id").map_err(|_| Corrupt)?;
    let member = id.get_str("member").map_err(|_| Corrupt)?;
    timeout(scope, member, row)
}

pub(super) fn timeout_row(scope: Scope, record: &TimeoutRecord) -> Document {
    doc! {
        "_id": timeout_key(scope, &record.member),
        "generation": record.generation,
        "until": record.until,
        "revision": record.revision,
        "requestId": &record.request_id
    }
}

pub(super) fn timeout_receipt_key(scope: Scope, request_id: &str) -> Document {
    let mut id = key(scope);
    id.insert("event", TIMEOUT_EVENT);
    id.insert("request", request_id);
    id
}

pub(super) fn timeout_receipt(
    scope: Scope,
    request_id: &str,
    row: &Document,
) -> Result<TimeoutReceipt, StoreError> {
    let expected = timeout_receipt_key(scope, request_id);
    let reason = receipt_reason(row, 9)?;
    if !valid_request_id(request_id)
        || !row
            .get_document("_id")
            .is_ok_and(|id| id.iter().eq(expected.iter()))
        || row.get_str("event") != Ok(TIMEOUT_EVENT)
    {
        return Err(Corrupt);
    }
    let actor = row.get_str("actor").map_err(|_| Corrupt)?;
    let actor_generation = row.get_i64("actorGeneration").map_err(|_| Corrupt)?;
    let target = row.get_str("target").map_err(|_| Corrupt)?;
    let target_generation = row.get_i64("targetGeneration").map_err(|_| Corrupt)?;
    let duration_seconds = row.get_i64("durationSeconds").map_err(|_| Corrupt)?;
    let until = row.get_i64("until").map_err(|_| Corrupt)?;
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    if !valid_pairwise_member(actor)
        || !valid_pairwise_member(target)
        || actor == target
        || !(1..=MAX_MEMBER_VALUE).contains(&actor_generation)
        || !(1..=MAX_MEMBER_VALUE).contains(&target_generation)
        || !(1..=MAX_TIMEOUT_SECONDS).contains(&duration_seconds)
        || !(1..=MAX_MEMBER_VALUE).contains(&until)
        || !(0..=MAX_MEMBER_VALUE).contains(&revision)
    {
        return Err(Corrupt);
    }
    Ok(TimeoutReceipt {
        actor: actor.to_owned(),
        actor_generation,
        target: target.to_owned(),
        target_generation,
        duration_seconds,
        until,
        revision,
        reason,
        request_id: request_id.to_owned(),
    })
}

/// A receipt has a fixed number of fields, and one more if it has a reason.
fn receipt_reason(row: &Document, fields: usize) -> Result<Option<String>, StoreError> {
    match row.get("reason") {
        None if row.len() == fields => Ok(None),
        Some(Bson::String(reason)) if row.len() == fields + 1 && valid_reason(reason) => {
            Ok(Some(reason.clone()))
        }
        _ => Err(Corrupt),
    }
}

fn with_reason(mut row: Document, reason: Option<&String>) -> Document {
    if let Some(reason) = reason {
        row.insert("reason", reason);
    }
    row
}

pub(super) fn timeout_receipt_row(scope: Scope, receipt: &TimeoutReceipt) -> Document {
    let row = doc! {
        "_id": timeout_receipt_key(scope, &receipt.request_id),
        "event": TIMEOUT_EVENT,
        "actor": &receipt.actor,
        "actorGeneration": receipt.actor_generation,
        "target": &receipt.target,
        "targetGeneration": receipt.target_generation,
        "durationSeconds": receipt.duration_seconds,
        "until": receipt.until,
        "revision": receipt.revision
    };
    with_reason(row, receipt.reason.as_ref())
}

pub(super) fn action_receipt_key(scope: Scope, event: ActionEvent, request_id: &str) -> Document {
    let mut id = key(scope);
    id.insert("event", event.name());
    id.insert("request", request_id);
    id
}

pub(super) fn action_receipt(
    scope: Scope,
    event: ActionEvent,
    request_id: &str,
    row: &Document,
) -> Result<ActionReceipt, StoreError> {
    let expected = action_receipt_key(scope, event, request_id);
    let reason = receipt_reason(row, 7)?;
    if !valid_request_id(request_id)
        || !row
            .get_document("_id")
            .is_ok_and(|id| id.iter().eq(expected.iter()))
        || row.get_str("event") != Ok(event.name())
    {
        return Err(Corrupt);
    }
    let actor = row.get_str("actor").map_err(|_| Corrupt)?;
    let actor_generation = row.get_i64("actorGeneration").map_err(|_| Corrupt)?;
    let target = row.get_str("target").map_err(|_| Corrupt)?;
    let target_generation = row.get_i64("targetGeneration").map_err(|_| Corrupt)?;
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    let valid_revision = match event {
        ActionEvent::Kicked => {
            target_generation < MAX_MEMBER_VALUE && revision == target_generation + 1
        }
        // The first timeout has revision zero, so its removal has at least one.
        ActionEvent::TimeoutRemoved => (1..=MAX_MEMBER_VALUE).contains(&revision),
        ActionEvent::Banned => {
            (target_generation..=target_generation.saturating_add(1)).contains(&revision)
        }
        ActionEvent::Unbanned => revision == target_generation,
    };
    if !valid_pairwise_member(actor)
        || !valid_pairwise_member(target)
        || actor == target
        || !(1..=MAX_MEMBER_VALUE).contains(&actor_generation)
        || !(1..=MAX_MEMBER_VALUE).contains(&target_generation)
        || !valid_revision
    {
        return Err(Corrupt);
    }
    Ok(ActionReceipt {
        event,
        actor: actor.to_owned(),
        actor_generation,
        target: target.to_owned(),
        target_generation,
        revision,
        reason,
        request_id: request_id.to_owned(),
    })
}

pub(super) fn action_receipt_row(scope: Scope, receipt: &ActionReceipt) -> Document {
    let row = doc! {
        "_id": action_receipt_key(scope, receipt.event, &receipt.request_id),
        "event": receipt.event.name(),
        "actor": &receipt.actor,
        "actorGeneration": receipt.actor_generation,
        "target": &receipt.target,
        "targetGeneration": receipt.target_generation,
        "revision": receipt.revision
    };
    with_reason(row, receipt.reason.as_ref())
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Ban {
    pub member: String,
    /// Missing only for someone who never signed in with a proof that has it.
    pub discord_id: Option<String>,
    pub actor: String,
    pub created_at: i64,
    pub reason: Option<String>,
}

pub(super) fn ban(scope: Scope, row: &Document) -> Result<Ban, StoreError> {
    let key = row.get_document("_id").map_err(|_| Corrupt)?;
    let member = key.get_str("member").map_err(|_| Corrupt)?;
    let expected = member_key(Member { scope, id: member });
    let text = |field: &str, valid: fn(&str) -> bool| match row.get(field) {
        None => Ok(None),
        Some(Bson::String(value)) if valid(value) => Ok(Some(value.clone())),
        Some(_) => Err(Corrupt),
    };
    let discord_id = text("discord_id", valid_discord_id)?;
    let reason = text("reason", valid_reason)?;
    let actor = row.get_str("actor").map_err(|_| Corrupt)?;
    let created_at = row.get_i64("createdAt").map_err(|_| Corrupt)?;
    let optional = usize::from(discord_id.is_some()) + usize::from(reason.is_some());
    if row.len() != 3 + optional
        || !key.iter().eq(expected.iter())
        || !valid_pairwise_member(member)
        || !valid_pairwise_member(actor)
        || actor == member
        || !(1..=MAX_MEMBER_VALUE).contains(&created_at)
    {
        return Err(Corrupt);
    }
    Ok(Ban {
        member: member.to_owned(),
        discord_id,
        actor: actor.to_owned(),
        created_at,
        reason,
    })
}

pub(super) fn ban_row(scope: Scope, ban: &Ban) -> Document {
    let mut row = doc! {
        "_id": member_key(Member { scope, id: &ban.member }),
        "actor": &ban.actor,
        "createdAt": ban.created_at
    };
    if let Some(discord_id) = &ban.discord_id {
        row.insert("discord_id", discord_id);
    }
    with_reason(row, ban.reason.as_ref())
}

/// One completed transfer, found by the request that asked for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TransferReceipt {
    pub actor: String,
    pub actor_generation: i64,
    pub target: String,
    pub target_generation: i64,
    /// The ownership revision that the request expected. The transfer made the
    /// next one.
    pub expected_revision: i64,
}

pub(super) fn transfer_receipt_key(scope: Scope, request_id: &str) -> Document {
    let mut id = key(scope);
    id.insert("event", TRANSFER_EVENT);
    id.insert("request", request_id);
    id
}

pub(super) fn transfer_receipt(
    scope: Scope,
    request_id: &str,
    row: &Document,
) -> Result<TransferReceipt, StoreError> {
    let expected = transfer_receipt_key(scope, request_id);
    if row.len() != 7
        || !valid_request_id(request_id)
        || !row
            .get_document("_id")
            .is_ok_and(|id| id.iter().eq(expected.iter()))
        || row.get_str("event") != Ok(TRANSFER_EVENT)
    {
        return Err(Corrupt);
    }
    let receipt = TransferReceipt {
        actor: row.get_str("actor").map_err(|_| Corrupt)?.to_owned(),
        actor_generation: row.get_i64("actorGeneration").map_err(|_| Corrupt)?,
        target: row.get_str("target").map_err(|_| Corrupt)?.to_owned(),
        target_generation: row.get_i64("targetGeneration").map_err(|_| Corrupt)?,
        expected_revision: row.get_i64("expectedRevision").map_err(|_| Corrupt)?,
    };
    if !valid_pairwise_member(&receipt.actor)
        || !valid_pairwise_member(&receipt.target)
        || receipt.actor == receipt.target
        || !(1..=MAX_MEMBER_VALUE).contains(&receipt.actor_generation)
        || !(1..=MAX_MEMBER_VALUE).contains(&receipt.target_generation)
        || !(0..MAX_MEMBER_VALUE).contains(&receipt.expected_revision)
    {
        return Err(Corrupt);
    }
    Ok(receipt)
}

pub(super) fn transfer_receipt_row(
    scope: Scope,
    request_id: &str,
    receipt: &TransferReceipt,
) -> Document {
    doc! {
        "_id": transfer_receipt_key(scope, request_id),
        "event": TRANSFER_EVENT,
        "actor": &receipt.actor,
        "actorGeneration": receipt.actor_generation,
        "target": &receipt.target,
        "targetGeneration": receipt.target_generation,
        "expectedRevision": receipt.expected_revision
    }
}

pub(super) fn member_from_row(scope: Scope, row: &Document) -> Result<(String, i64), StoreError> {
    let key = row.get_document("_id").map_err(|_| Corrupt)?;
    let id = key.get_str("member").map_err(|_| Corrupt)?;
    let member = Member { scope, id };
    if !intercord_storage::admission::valid_member(member) || key != &member_key(member) {
        return Err(Corrupt);
    }
    let generation = match membership(member, Some(row))? {
        Membership::Active { generation, .. } => generation,
        Membership::Inactive { .. } => return Err(Corrupt),
    };
    Ok((id.to_owned(), generation))
}

pub(super) fn owner(owner: Owner<'_>) -> Document {
    doc! { "_id": key(owner.member.scope), "member": owner.member.id,
    "generation": owner.generation, "revision": owner.revision }
}

pub(super) fn consent_key(scope: Scope, target: Member) -> Document {
    member_key(Member {
        scope,
        id: target.id,
    })
}

pub(super) fn consent<'a>(
    scope: Scope<'a>,
    target: Member<'a>,
    row: &'a Document,
) -> Result<Consent<'a>, StoreError> {
    if row.len() != 3
        || !row
            .get_document("_id")
            .is_ok_and(|id| id == &consent_key(scope, target))
    {
        return Err(Corrupt);
    }
    let target_generation = row.get_i64("generation").map_err(|_| Corrupt)?;
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    if target_generation <= 0 || revision < 0 {
        return Err(Corrupt);
    }
    Ok(Consent {
        target,
        target_generation,
        revision,
    })
}

pub(super) fn consent_row(consent: Consent<'_>) -> Document {
    doc! {
        "_id": consent_key(consent.target.scope, consent.target),
        "generation": consent.target_generation,
        "revision": consent.revision
    }
}

pub(super) fn invite_key(scope: Scope, digest: InviteDigest) -> Document {
    let mut id = key(scope);
    id.insert("digest", binary(digest));
    id
}

pub(super) fn policy<'a>(
    scope: Scope<'a>,
    row: &Document,
) -> Result<(Policy<'a>, i64), StoreError> {
    let joins = match row.get("joins") {
        Some(Bson::Int32(n)) => i64::from(*n),
        Some(Bson::Int64(n)) => *n,
        _ => return Err(Corrupt),
    };
    let claimed = owner_invite(row)?.is_none();
    if row.len() != 3 + usize::from(!claimed) || joins < 0 || (!claimed && joins != 0) {
        return Err(Corrupt);
    }
    let direct = row.get_bool("direct").map_err(|_| Corrupt)?;
    Ok((
        Policy {
            scope,
            allow_direct: direct && claimed,
        },
        joins,
    ))
}

pub(super) fn owner_invite(row: &Document) -> Result<Option<OwnerInvite>, StoreError> {
    let Some(value) = row.get("owner_invite") else {
        return Ok(None);
    };
    let value = value.as_document().ok_or(Corrupt)?;
    let digest = value.get_binary_generic("digest").map_err(|_| Corrupt)?;
    let expires = value.get_i64("expires").map_err(|_| Corrupt)?;
    if value.len() != 2 || expires < 0 {
        return Err(Corrupt);
    }
    Ok(Some(OwnerInvite {
        digest: InviteDigest(digest.as_slice().try_into().map_err(|_| Corrupt)?),
        expires,
    }))
}

pub(super) fn owner_invite_row(invite: OwnerInvite) -> Document {
    doc! { "digest": binary(invite.digest), "expires": invite.expires }
}

pub(super) fn discord_id(row: &Document) -> Result<Option<String>, StoreError> {
    match row.get("discord_id") {
        None => Ok(None),
        Some(Bson::String(value)) if valid_discord_id(value) => Ok(Some(value.clone())),
        _ => Err(Corrupt),
    }
}

pub(super) fn membership<'a>(
    member: Member<'a>,
    row: Option<&Document>,
) -> Result<Membership<'a>, StoreError> {
    let Some(row) = row else {
        return Ok(Membership::Inactive {
            member,
            generation: 0,
        });
    };
    let discord_id = discord_id(row)?;
    let generation = row.get_i64("generation").map_err(|_| Corrupt)?;
    if !row.get_bool("active").map_err(|_| Corrupt)? {
        if row.len() != 3 + usize::from(discord_id.is_some()) || generation < 0 {
            return Err(Corrupt);
        }
        return Ok(Membership::Inactive { member, generation });
    }

    // The verified key selects the member. Both other fields of the original
    // request come exclusively from the persisted receipt, never the retry.
    let receipt = row.get_document("receipt").map_err(|_| Corrupt)?;
    let previous_generation = receipt.get_i64("previous").map_err(|_| Corrupt)?;
    if row.len() != 4 + usize::from(discord_id.is_some())
        || receipt.len() != 2
        || !(1..i64::MAX).contains(&generation)
        || previous_generation != generation - 1
    {
        return Err(Corrupt);
    }
    let method = if receipt.get_bool("direct") == Ok(true) {
        Method::Direct
    } else {
        let bytes = receipt.get_binary_generic("digest").map_err(|_| Corrupt)?;
        Method::Invite(InviteDigest(
            bytes.as_slice().try_into().map_err(|_| Corrupt)?,
        ))
    };
    Ok(Membership::Active {
        generation,
        receipt: Request {
            member,
            previous_generation,
            method,
        },
    })
}

pub(super) fn inactive(member: Member, generation: i64) -> Document {
    doc! {
        "_id": member_key(member), "active": false, "generation": generation
    }
}

pub(super) fn inactive_bound(member: Member, generation: i64, discord_id: &str) -> Document {
    doc! {
        "_id": member_key(member), "active": false, "generation": generation,
        "discord_id": discord_id
    }
}

pub(super) fn active(receipt: Request, generation: i64) -> Document {
    let mut saved = doc! { "previous": receipt.previous_generation };
    match receipt.method {
        Method::Direct => saved.insert("direct", true),
        Method::Invite(digest) => saved.insert("digest", binary(digest)),
    };
    doc! {
        "_id": member_key(receipt.member), "active": true, "generation": generation,
        "receipt": saved
    }
}

pub(super) fn active_bound(receipt: Request, generation: i64, discord_id: &str) -> Document {
    let mut saved = doc! { "previous": receipt.previous_generation };
    match receipt.method {
        Method::Direct => saved.insert("direct", true),
        Method::Invite(digest) => saved.insert("digest", binary(digest)),
    };
    doc! {
        "_id": member_key(receipt.member), "active": true, "generation": generation,
        "receipt": saved, "discord_id": discord_id
    }
}

/// What the invite commands store beside the fields that every invite has.
pub(super) struct InviteOrigin {
    pub id: String,
    pub inviter: String,
    pub created: i64,
    pub max_uses: i32,
}

pub(super) const MAX_INVITE_USES: i32 = 1_000;

pub(super) fn valid_invite_id(value: &str) -> bool {
    value.strip_prefix("inv-").is_some_and(|id| {
        id.len() == 32
            && id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

/// `None` for an invite that an operator inserted by hand.
pub(super) fn invite_origin(row: &Document) -> Result<Option<InviteOrigin>, StoreError> {
    if !row.contains_key("id") {
        return Ok(None);
    }
    let id = row.get_str("id").map_err(|_| Corrupt)?;
    let inviter = row.get_str("inviter").map_err(|_| Corrupt)?;
    let created = row.get_datetime("createdAt").map_err(|_| Corrupt)?;
    let max_uses = row.get_i32("maxUses").map_err(|_| Corrupt)?;
    let remaining = row.get_i32("remaining").map_err(|_| Corrupt)?;
    if !valid_invite_id(id)
        || !valid_pairwise_member(inviter)
        || !(1..=MAX_INVITE_USES).contains(&max_uses)
        || remaining > max_uses
    {
        return Err(Corrupt);
    }
    Ok(Some(InviteOrigin {
        id: id.to_owned(),
        inviter: inviter.to_owned(),
        created: created.timestamp_millis(),
        max_uses,
    }))
}

/// A join and the list of invites both use this, so an invite that admits
/// someone can also be seen and revoked.
pub(super) fn invite<'a>(
    scope: Scope<'a>,
    digest: InviteDigest,
    row: &Document,
) -> Result<Option<Invite<'a>>, StoreError> {
    let remaining = row.get_i32("remaining").map_err(|_| Corrupt)?;
    let expires_at_unix_ms = row.get_i64("expires").map_err(|_| Corrupt)?;
    // Four fields from an operator, eight from the invite commands.
    let fields = if invite_origin(row)?.is_some() { 8 } else { 4 };
    if row.len() != fields || !(0..=MAX_INVITE_USES).contains(&remaining) || expires_at_unix_ms < 0
    {
        return Err(Corrupt);
    }
    if row.get_bool("revoked").map_err(|_| Corrupt)? {
        return Ok(None);
    }
    Ok(Some(Invite {
        scope,
        digest,
        remaining: remaining as u16,
        expires_at_unix_ms,
    }))
}
