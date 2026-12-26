//! Private, single-owner JSON port. The trusted gateway verifies issuer,
//! signature, audience, purpose, consent, and subject before invoking this
//! process. Only digests, pairwise host-local IDs and, for canonical-identity
//! commands, the verified Discord user ID cross this boundary. Missing IDs
//! preserve the legacy unbound admission and authorization semantics.
mod attachment;
mod attachment_objects;
mod chat;
mod config;
mod forum;
mod moderation;
mod wire;

use super::{
    active_timeout, changed, rows, valid_discord_id, Admission, Snapshot, State, Store, StoreError,
    TransferOutcome,
};
use intercord_storage::admission::{valid_member, Member, Membership, Method, Request, Scope};
use intercord_storage::roles::{
    self, Action, Assignment, Channel, Config, ForumConfig, ForumTag, Overwrite, Role,
};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{Error, ErrorKind, Result as MongoResult, WriteFailure},
    sync::ClientSession,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    env, io,
    time::{Duration, Instant},
};
use wire::{Command, Digest};

const MAX_GENERATION: i64 = (1_i64 << 53) - 1;
const MAX_MEMBERS: u64 = 256;
const MAX_SESSIONS: usize = 4096;
const SESSION_MS: i64 = 900_000;
const MAX_PROOF_MS: i64 = 120_000;

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Denied,
    NotFound,
    Unauthorized,
    Conflict,
    RateLimited,
    Invalid,
    Unavailable,
    Unknown,
}

type Reply = Result<Value, Failure>;

impl From<StoreError> for Failure {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Denied => Self::Denied,
            StoreError::Conflict => Self::Conflict,
            StoreError::Invalid => Self::Invalid,
            StoreError::CommitUnknown => Self::Unknown,
            StoreError::Corrupt | StoreError::Unavailable => Self::Unavailable,
        }
    }
}

fn digest(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || raw.bytes().any(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let mut bytes = [0; 32];
    hex::decode_to_slice(raw, &mut bytes).ok()?;
    Some(bytes)
}

fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn visible_id(config: &Config, grant: &Grant, owner: &str, channel: &str) -> bool {
    roles::permissions(
        config,
        Some((&grant.member, grant.revision)),
        Some(owner),
        channel,
        Action::History,
    )
    .is_ok_and(|bits| {
        bits & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)
            == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)
    })
}

/// Whether the directory lists a channel. Voice has no history to read, so
/// seeing the channel is enough.
fn listed(config: &Config, grant: &Grant, owner: &str, channel: &Channel) -> bool {
    if channel.kind != "voice" {
        return visible_id(config, grant, owner, &channel.id);
    }
    roles::voice_permissions(
        config,
        Some((&grant.member, grant.revision)),
        Some(owner),
        &channel.id,
        roles::VoiceSeat::Listen,
    )
    .is_ok_and(|bits| bits & roles::VIEW_CHANNEL != 0)
}

fn can_send(config: &Config, grant: &Grant, owner: &str, channel: &str) -> bool {
    roles::permissions(
        config,
        Some((&grant.member, grant.revision)),
        Some(owner),
        channel,
        Action::Send,
    )
    .is_ok_and(|bits| {
        bits & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)
            == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)
    })
}

fn forum_from_wire(input: wire::ForumInput) -> ForumConfig {
    ForumConfig {
        guidelines: input.guidelines,
        tags: input
            .tags
            .into_iter()
            .map(|tag| ForumTag {
                id: tag.id,
                name: tag.name,
                required: tag.required,
                restricted: tag.restricted,
            })
            .collect(),
    }
}

fn forum_value(forum: &ForumConfig) -> Value {
    json!({
        "guidelines": forum.guidelines,
        "tags": forum.tags.iter().map(|tag| json!({
            "id": tag.id,
            "name": tag.name,
            "required": tag.required,
            "restricted": tag.restricted
        })).collect::<Vec<_>>()
    })
}

fn pairwise(id: &str) -> bool {
    id.len() == 45 && id.starts_with("m_") && valid_id(id)
}

fn now() -> i64 {
    DateTime::now().timestamp_millis()
}

fn denied() -> Error {
    Error::custom(StoreError::Denied)
}

fn corrupt() -> Error {
    Error::custom(StoreError::Corrupt)
}

// Require the exact one-to-one scoped canonical identity index. Extra index
// options can change uniqueness semantics, so anything beyond the unique
// partial index over discord_id fails readiness closed.
#[allow(deprecated)]
fn canonical_member_index(index: &mongodb::IndexModel) -> bool {
    let Some(options) = index.options.as_ref() else {
        return false;
    };
    let partial = doc! { "discord_id": { "$type": "string" } };
    index.keys == doc! { "_id.origin": 1, "_id.community": 1, "discord_id": 1 }
        && options.unique == Some(true)
        && options.partial_filter_expression.as_ref() == Some(&partial)
        && options.background.is_none()
        && options.expire_after.is_none()
        && options.sparse.is_none()
        && options.storage_engine.is_none()
        && options.default_language.is_none()
        && options.language_override.is_none()
        && options.text_index_version.is_none()
        && options.weights.is_none()
        && options.sphere_2d_index_version.is_none()
        && options.bits.is_none()
        && options.max.is_none()
        && options.min.is_none()
        && options.bucket_size.is_none()
        && options.collation.is_none()
        && options.wildcard_projection.is_none()
        && options.hidden.is_none()
        && options.clustered().is_none()
}

// The forum write limits read these entries on every forum write. A partial,
// sparse, hidden or collated index cannot serve that query, a unique one would
// refuse writes and a TTL one would delete audit rows.
fn forum_limit_index(index: &mongodb::IndexModel) -> bool {
    index.keys
        == doc! {
            "_id.origin": 1, "_id.community": 1, "channel": 1, "actor": 1,
            "event": 1, "createdAt": -1
        }
        && index.options.as_ref().is_none_or(|options| {
            options.partial_filter_expression.is_none()
                && options.sparse != Some(true)
                && options.hidden != Some(true)
                && options.unique != Some(true)
                && options.collation.is_none()
                && options.expire_after.is_none()
        })
}

struct Deadline {
    expires: i64,
    until: Instant,
}

impl Deadline {
    fn new(expires: i64, max_ms: i64) -> Result<Self, Failure> {
        let start = Instant::now();
        let ms = expires.checked_sub(now()).ok_or(Failure::Denied)?;
        if !(1..=max_ms).contains(&ms) {
            return Err(Failure::Denied);
        }
        Ok(Self {
            expires,
            until: start + Duration::from_millis(ms as u64),
        })
    }

    fn live(&self) -> bool {
        Instant::now() < self.until && now() < self.expires
    }
}

struct Grant {
    member: String,
    discord_id: Option<String>,
    revision: i64,
    deadline: Deadline,
}

impl Grant {
    fn response(&self) -> Value {
        json!({"ok":true, "member":self.member, "active":true,
            "revision":self.revision, "expires":self.deadline.expires})
    }
}

struct Worker<'a> {
    store: Store<'a>,
    attachment_limits: config::AttachmentLimits,
    attachment_objects: Option<attachment_objects::AttachmentObjects>,
    // Never persist sessions. A worker restart requires a fresh assertion.
    grants: HashMap<[u8; 32], Grant>,
    completed_transfers: HashMap<[u8; 32], TransferReceipt>,
}

#[derive(Clone)]
struct TransferReceipt {
    target: String,
    target_generation: i64,
    revision: i64,
}

/// Entry point for the gateway's local subprocess, never a network listener.
/// Returning false is fatal. Startup and --check never create missing data.
pub fn run_port(check: bool, input: impl io::Read, output: impl io::Write) -> bool {
    let (Ok(origin), Ok(community)) = (
        env::var("INTERCORD_ORIGIN"),
        env::var("INTERCORD_COMMUNITY_ID"),
    ) else {
        return false;
    };
    let scope = Scope {
        origin: &origin,
        community_id: &community,
    };
    if !valid_member(Member { scope, id: "check" }) {
        return false;
    }
    let Some(attachment_limits) = config::AttachmentLimits::load() else {
        return false;
    };
    let attachment_objects = match env::var_os("INTERCORD_ATTACHMENT_OBJECT_DIR") {
        Some(root) => match attachment_objects::AttachmentObjects::open(root.into(), scope) {
            Ok(store) => Some(store),
            Err(_) => return false,
        },
        None => None,
    };
    let Some(client) = config::connect() else {
        return false;
    };
    let mut worker = Worker {
        store: Store::new(&client, "intercord", scope),
        attachment_limits,
        attachment_objects,
        grants: HashMap::new(),
        completed_transfers: HashMap::new(),
    };
    worker.store.ready().is_ok()
        && (check || wire::serve(input, output, |cmd| worker.dispatch(cmd)).is_ok())
}

impl Store<'_> {
    fn roles(&self, session: &mut ClientSession) -> MongoResult<Config> {
        let row = self
            .read(session, "role_config", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let config = rows::role_config(self.scope, &row).map_err(Error::custom)?;
        roles::validate(&config, |id| {
            let member = Member {
                scope: self.scope,
                id,
            };
            self.read(session, "members", rows::member_key(member))
                .ok()
                .flatten()
                .and_then(|row| match rows::membership(member, Some(&row)).ok()? {
                    Membership::Active { generation, .. } => Some(generation),
                    Membership::Inactive { .. } => None,
                })
        })
        .map_err(|_| corrupt())?;
        Ok(config)
    }

    fn replace_roles(
        &self,
        session: &mut ClientSession,
        config: &Config,
        next: &Config,
    ) -> MongoResult<()> {
        roles::validate(next, |id| {
            let member = Member {
                scope: self.scope,
                id,
            };
            self.read(session, "members", rows::member_key(member))
                .ok()
                .flatten()
                .and_then(|row| match rows::membership(member, Some(&row)).ok()? {
                    Membership::Active { generation, .. } => Some(generation),
                    Membership::Inactive { .. } => None,
                })
        })
        .map_err(|_| Error::custom(StoreError::Invalid))?;
        self.departure_fence(session)?;
        let mut stored = next.clone();
        stored.revision = config
            .revision
            .checked_add(1)
            .filter(|revision| *revision <= roles::MAX_REVISION)
            .ok_or_else(corrupt)?;
        changed(
            self.db
                .collection::<Document>("role_config")
                .replace_one(
                    doc! {"_id": rows::key(self.scope), "revision": config.revision},
                    rows::role_config_row(self.scope, &stored),
                )
                .session(&mut *session)
                .run()?,
        )?;
        self.db
            .collection::<Document>("audit")
            .insert_one(
                doc! {"_id": {"origin": self.scope.origin, "community": self.scope.community_id,
                "event": "roles", "revision": stored.revision}, "event": "roles"},
            )
            .session(session)
            .run()?;
        Ok(())
    }

    fn replace_channels(
        &self,
        session: &mut ClientSession,
        current: &Config,
        next: &Config,
    ) -> MongoResult<()> {
        for channel in &next.channels {
            if self
                .read(
                    session,
                    "channel_tombstones",
                    rows::channel_tombstone_key(self.scope, &channel.id),
                )?
                .is_some()
            {
                return Err(Error::custom(StoreError::Conflict));
            }
        }
        let revision = current
            .revision
            .checked_add(1)
            .filter(|revision| *revision <= roles::MAX_REVISION)
            .ok_or_else(corrupt)?;
        let removed = current
            .channels
            .iter()
            .filter(|old| !next.channels.iter().any(|new| new.id == old.id))
            .map(|channel| channel.id.as_str())
            .collect::<Vec<_>>();
        self.replace_roles(session, current, next)?;
        for channel in removed {
            self.db
                .collection::<Document>("channel_tombstones")
                .insert_one(doc! {
                    "_id": rows::channel_tombstone_key(self.scope, channel),
                    "revision": revision,
                })
                .session(&mut *session)
                .run()?;
        }
        Ok(())
    }

    fn ready(&self) -> MongoResult<bool> {
        let hello = self.db.run_command(doc! {"hello": 1}).run()?;
        if hello.get_bool("isWritablePrimary") != Ok(true)
            || hello.get_str("setName") != Ok("intercord")
        {
            return Err(corrupt());
        }
        let names = self.db.list_collection_names().run()?;
        for name in [
            "policies",
            "ownership_consents",
            "member_timeouts",
            "community_settings",
            "role_config",
            "channel_tombstones",
            "members",
            "audit",
            "invites",
            "proofs",
            "messages",
            "nonces",
            "chat_counters",
            "forum_threads",
            "forum_messages",
            "forum_nonces",
            "outbox",
            "attachments",
            "attachment_nonces",
        ] {
            if !names.iter().any(|n| n == name) {
                return Err(corrupt());
            }
        }
        self.check_ledger()?;
        self.check_member_identity()?;
        self.check_forum_limits()?;
        let mut session = self.client.start_session().run()?;
        let row = self
            .read(&mut session, "policies", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let (policy, _) = rows::policy(self.scope, &row).map_err(Error::custom)?;
        let settings = self
            .read(&mut session, "community_settings", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        rows::settings(self.scope, &settings).map_err(Error::custom)?;
        self.counter(&mut session)?;
        Ok(policy.allow_direct)
    }

    fn check_ledger(&self) -> MongoResult<()> {
        for entry in self
            .db
            .collection::<Document>("proofs")
            .list_indexes()
            .run()?
        {
            let index = entry?;
            if index.keys == doc! {"expires":1}
                && index.options.is_some_and(|o| {
                    o.expire_after == Some(Duration::ZERO) && o.partial_filter_expression.is_none()
                })
            {
                return Ok(());
            }
        }
        Err(corrupt())
    }

    fn check_member_identity(&self) -> MongoResult<()> {
        let mut found = false;
        for entry in self
            .db
            .collection::<Document>("members")
            .list_indexes()
            .run()?
        {
            let index = entry?;
            if index.keys == doc! { "_id.origin": 1, "_id.community": 1, "discord_id": 1 } {
                if !canonical_member_index(&index) || found {
                    return Err(corrupt());
                }
                found = true;
            }
        }
        if found {
            Ok(())
        } else {
            Err(corrupt())
        }
    }

    fn check_forum_limits(&self) -> MongoResult<()> {
        for entry in self
            .db
            .collection::<Document>("audit")
            .list_indexes()
            .run()?
        {
            if forum_limit_index(&entry?) {
                return Ok(());
            }
        }
        Err(corrupt())
    }

    // Deliberately independent of the admission transaction. A valid proof
    // is spent even on denial or a lost response. A fresh proof can recover
    // or retry the original intent without duplicating membership writes.
    fn consume(&self, proof: Digest, deadline: &Deadline) -> Result<(), Failure> {
        self.check_ledger().map_err(|_| Failure::Unavailable)?;
        if !deadline.live() {
            return Err(Failure::Denied);
        }
        let mut key = rows::key(self.scope);
        key.insert("proof", hex::encode(proof.0));
        self.db.collection::<Document>("proofs")
            .insert_one(doc! {"_id":key, "expires":DateTime::from_millis(deadline.expires)})
            .run().map_err(|e| {
                if matches!(e.kind.as_ref(), ErrorKind::Write(WriteFailure::WriteError(write)) if write.code == 11000) {
                    Failure::Denied
                } else {
                    Failure::Unavailable
                }
            })?;
        Ok(())
    }

    fn leave(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
    ) -> MongoResult<()> {
        self.depart(session, member, generation, "left").map(|_| ())
    }

    /// End one exact active generation and return the new inactive one. Both
    /// voluntary departures and kicks use this path; `event` names the audit.
    fn depart(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
        event: &str,
    ) -> MongoResult<i64> {
        let row = self
            .read(session, "ownership", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let owner = rows::ownership(self.scope, &row).map_err(Error::custom)?;
        if owner.member == member && owner.generation == generation {
            return Err(Error::custom(StoreError::Denied));
        }
        let id = rows::member_key(member);
        let member_row = self
            .read(session, "members", id.clone())?
            .ok_or_else(corrupt)?;
        let _ = rows::membership(member, Some(&member_row)).map_err(Error::custom)?;
        let discord_id = rows::discord_id(&member_row).map_err(Error::custom)?;
        let next = generation
            .checked_add(1)
            .filter(|v| *v <= MAX_GENERATION)
            .ok_or_else(corrupt)?;
        // Validate the role aggregate while the departing member is still
        // active, then strip every assignment and member overwrite bound to
        // this member in the same transaction as the membership change.
        let mut role_config = self.roles(session)?;
        let strip_roles = roles::remove_member(&mut role_config, member.id);
        let role_revision = role_config.revision;
        if strip_roles {
            role_config.revision = role_revision
                .checked_add(1)
                .filter(|revision| *revision <= roles::MAX_REVISION)
                .ok_or_else(corrupt)?;
        }
        // Every new post touches this same document. Without the shared
        // write, a concurrent post could commit using a pre-leave snapshot.
        self.departure_fence(session)?;
        let inactive = match discord_id.as_deref() {
            Some(discord_id) => rows::inactive_bound(member, next, discord_id),
            None => rows::inactive(member, next),
        };
        let mut selector = doc! {"_id":&id, "active":true, "generation":generation};
        match discord_id.as_deref() {
            Some(discord_id) => {
                selector.insert("discord_id", discord_id);
            }
            None => {
                selector.insert("discord_id", doc! { "$exists": false });
            }
        }
        changed(
            self.db
                .collection::<Document>("members")
                .replace_one(selector, inactive)
                .session(&mut *session)
                .run()?,
        )?;
        if strip_roles {
            changed(
                self.db
                    .collection::<Document>("role_config")
                    .replace_one(
                        doc! {"_id": rows::key(self.scope), "revision": role_revision},
                        rows::role_config_row(self.scope, &role_config),
                    )
                    .session(&mut *session)
                    .run()?,
            )?;
        }
        // A departure revokes any pending offer to receive ownership.
        self.db
            .collection::<Document>("ownership_consents")
            .delete_one(doc! { "_id": rows::consent_key(self.scope, member) })
            .session(&mut *session)
            .run()?;
        self.db
            .collection::<Document>("audit")
            .insert_one(doc! {"_id":{"member":id,"generation":next},"event":event})
            .session(session)
            .run()?;
        Ok(next)
    }
}

impl Worker<'_> {
    fn config_from_wire(
        &self,
        revision: i64,
        role_inputs: Vec<wire::RoleInput>,
        assignments: Vec<wire::AssignmentInput>,
        channels: Vec<wire::ChannelInput>,
    ) -> Result<Config, Failure> {
        if !(0..=roles::MAX_REVISION).contains(&revision)
            || role_inputs.len() > roles::MAX_ROLES
            || assignments.len() > roles::MAX_ASSIGNMENTS
            || channels.is_empty()
            || channels.len() > intercord_storage::channels::MAX_CHANNELS
        {
            return Err(Failure::Invalid);
        }
        let decimal = |value: String| -> Result<u64, Failure> {
            if value.is_empty()
                || (value.len() > 1 && value.starts_with('0'))
                || !value.bytes().all(|b| b.is_ascii_digit())
            {
                return Err(Failure::Invalid);
            }
            value.parse().map_err(|_| Failure::Invalid)
        };
        let roles = role_inputs
            .into_iter()
            .map(|role| {
                Ok(Role {
                    id: role.id,
                    name: role.name,
                    position: role.position,
                    color: role.color,
                    hoist: role.hoist,
                    permissions: decimal(role.permissions)?,
                })
            })
            .collect::<Result<Vec<_>, Failure>>()?;
        let assignments = assignments
            .into_iter()
            .map(|assignment| {
                Ok(Assignment {
                    member: assignment.member,
                    generation: assignment.generation,
                    role_ids: assignment.role_ids,
                })
            })
            .collect::<Result<Vec<_>, Failure>>()?;
        let channels = channels
            .into_iter()
            .enumerate()
            .map(|(index, channel)| {
                let id = channel.id;
                let forum = channel.forum.flatten().map(forum_from_wire);
                let overwrites = channel
                    .overwrites
                    .unwrap_or_default()
                    .into_iter()
                    .map(|overwrite| {
                        Ok(Overwrite {
                            kind: overwrite.kind,
                            id: overwrite.id,
                            generation: overwrite.generation,
                            allow: decimal(overwrite.allow)?,
                            deny: decimal(overwrite.deny)?,
                        })
                    })
                    .collect::<Result<Vec<_>, Failure>>()?;
                Ok(Channel {
                    id: id.clone(),
                    name: channel.name.unwrap_or(id),
                    kind: channel.kind.unwrap_or_else(|| "text".into()),
                    parent_id: channel.parent_id.unwrap_or(None),
                    position: channel.position.unwrap_or(index as u16),
                    topic: channel.topic.unwrap_or(None),
                    slowmode_seconds: channel.slowmode.unwrap_or(0),
                    permissions_mode: channel.permissions_mode.unwrap_or_else(|| "custom".into()),
                    overwrites,
                    forum,
                })
            })
            .collect::<Result<Vec<_>, Failure>>()?;
        let config = Config {
            revision,
            roles,
            assignments,
            channels,
        };
        Ok(config)
    }

    fn roles_response(
        &self,
        session: &mut ClientSession,
        grant: &Grant,
        config: &Config,
    ) -> MongoResult<Value> {
        let active = |id: &str| {
            let member = Member {
                scope: self.store.scope,
                id,
            };
            self.store
                .read(session, "members", rows::member_key(member))
                .ok()
                .flatten()
                .and_then(|row| match rows::membership(member, Some(&row)).ok()? {
                    Membership::Active { generation, .. } => Some(generation),
                    _ => None,
                })
        };
        roles::validate(config, active).map_err(|_| corrupt())?;
        let (owner, _) = self.store.ownership_binding(session)?;
        let permissions = roles::permissions(
            config,
            Some((&grant.member, grant.revision)),
            Some(&owner),
            "general",
            Action::Send,
        )
        .map_err(|_| corrupt())?;
        Ok(json!({
            "ok": true,
            "revision": config.revision,
            "roles": config.roles.iter().map(|role| json!({"id":role.id,"name":role.name,"position":role.position,"color":role.color,"hoist":role.hoist,"permissions":role.permissions.to_string()})).collect::<Vec<_>>(),
            "assignments": config.assignments.iter().map(|assignment| json!({"member":assignment.member,"generation":assignment.generation,"roleIds":assignment.role_ids})).collect::<Vec<_>>(),
            "channels": config.channels.iter().map(|channel| {
                let mut value = json!({
                    "id":channel.id,"name":channel.name,"type":channel.kind,
                    "parentId":channel.parent_id,"position":channel.position,"topic":channel.topic,
                    "slowmode":channel.slowmode_seconds,"permissionsMode":channel.permissions_mode,
                    "overwrites":channel.overwrites.iter().map(|overwrite| json!({"type":overwrite.kind,"id":overwrite.id,"generation":overwrite.generation,"allow":overwrite.allow.to_string(),"deny":overwrite.deny.to_string()})).collect::<Vec<_>>()
                });
                if let Some(forum) = &channel.forum {
                    value["forum"] = forum_value(forum);
                }
                value
            }).collect::<Vec<_>>(),
            "effectivePermissions": [{"channel":"general","permissions":permissions.to_string(),"canRead":(permissions & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)) == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY),"canSend":(permissions & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)) == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)}]
        }))
    }

    fn channels_response(&self, session: &mut ClientSession, grant: &Grant) -> MongoResult<Value> {
        let config = self.store.roles(session)?;
        let ownership = self.store.ownership_state(session)?;
        let owner = ownership.owner.as_str();
        let can_moderate = roles::can_moderate(
            &config,
            Some((&grant.member, grant.revision)),
            Some((&ownership.owner, ownership.owner_generation)),
        );
        let visible = config
            .channels
            .iter()
            .filter(|channel| channel.kind == "category" || listed(&config, grant, owner, channel))
            .filter(|channel| {
                channel.kind != "category"
                    || config.channels.iter().any(|child| {
                        child.parent_id.as_deref() == Some(channel.id.as_str())
                            && listed(&config, grant, owner, child)
                    })
            })
            .collect::<Vec<_>>();
        let channel_values = visible
            .iter()
            .map(|channel| {
                let mut value = json!({
                    "id": channel.id,
                    "name": channel.name,
                    "type": channel.kind,
                    "parentId": channel.parent_id,
                    "position": channel.position,
                    "topic": channel.topic,
                    "slowmode": channel.slowmode_seconds,
                    "canSend": channel.kind == "text" && can_send(&config, grant, owner, &channel.id)
                });
                if channel.kind == "voice" {
                    let connect = roles::voice_permissions(
                        &config,
                        Some((&grant.member, grant.revision)),
                        Some(owner),
                        &channel.id,
                        roles::VoiceSeat::Listen,
                    )
                    .map_err(|_| corrupt())?;
                    let speak = roles::voice_permissions(
                        &config,
                        Some((&grant.member, grant.revision)),
                        Some(owner),
                        &channel.id,
                        roles::VoiceSeat::Publish,
                    )
                    .map_err(|_| corrupt())?;
                    value["canConnect"] = json!(
                        connect & (roles::VIEW_CHANNEL | roles::CONNECT)
                            == (roles::VIEW_CHANNEL | roles::CONNECT)
                    );
                    value["canSpeak"] = json!(
                        speak & (roles::VIEW_CHANNEL | roles::CONNECT | roles::SPEAK)
                            == (roles::VIEW_CHANNEL | roles::CONNECT | roles::SPEAK)
                    );
                } else if channel.kind != "forum" {
                    value["latestMessageId"] =
                        json!(self.store.latest_message_id(session, &channel.id)?);
                } else {
                    value["canPost"] = json!(can_send(&config, grant, owner, &channel.id));
                    value["canModerate"] = json!(can_moderate);
                }
                if let Some(forum) = &channel.forum {
                    value["forum"] = forum_value(forum);
                }
                Ok(value)
            })
            .collect::<MongoResult<Vec<_>>>()?;
        Ok(json!({
            "ok": true,
            "revision": config.revision,
            "members": self.store.members_for_channels(session, &visible)?,
            "channels": channel_values
        }))
    }

    fn channels_from_wire(
        &self,
        inputs: Vec<wire::ChannelInput>,
        current: &Config,
    ) -> Result<Vec<Channel>, Failure> {
        inputs
            .into_iter()
            .enumerate()
            .map(|(index, channel)| {
                let existing = current.channels.iter().find(|entry| entry.id == channel.id);
                let id = channel.id;
                let name = channel
                    .name
                    .or_else(|| existing.map(|entry| entry.name.clone()))
                    .unwrap_or_else(|| id.clone());
                let kind = channel
                    .kind
                    .or_else(|| existing.map(|entry| entry.kind.clone()))
                    .unwrap_or_else(|| "text".into());
                let parent_id = channel
                    .parent_id
                    .unwrap_or_else(|| existing.and_then(|entry| entry.parent_id.clone()));
                let topic = channel
                    .topic
                    .unwrap_or_else(|| existing.and_then(|entry| entry.topic.clone()));
                let slowmode_seconds = channel
                    .slowmode
                    .or_else(|| existing.map(|entry| entry.slowmode_seconds))
                    .unwrap_or(0);
                let permissions_mode = channel
                    .permissions_mode
                    .or_else(|| existing.map(|entry| entry.permissions_mode.clone()))
                    .unwrap_or_else(|| {
                        if parent_id.is_some() {
                            "category".into()
                        } else {
                            "custom".into()
                        }
                    });
                let overwrites = if channel.overwrites.is_none() {
                    existing
                        .map(|entry| entry.overwrites.clone())
                        .unwrap_or_default()
                } else {
                    channel
                        .overwrites
                        .unwrap_or_default()
                        .into_iter()
                        .map(|overwrite| {
                            Ok(Overwrite {
                                kind: overwrite.kind,
                                id: overwrite.id,
                                generation: overwrite.generation,
                                allow: overwrite.allow.parse().map_err(|_| Failure::Invalid)?,
                                deny: overwrite.deny.parse().map_err(|_| Failure::Invalid)?,
                            })
                        })
                        .collect::<Result<Vec<_>, Failure>>()?
                };
                let forum = match channel.forum {
                    Some(forum) => forum.map(forum_from_wire),
                    None => existing.and_then(|entry| entry.forum.clone()),
                };
                Ok(Channel {
                    id,
                    name,
                    kind,
                    parent_id,
                    position: channel.position.unwrap_or(index as u16),
                    topic,
                    slowmode_seconds,
                    permissions_mode,
                    overwrites,
                    forum,
                })
            })
            .collect()
    }

    fn merge_role_channels(
        &self,
        current: &Config,
        incoming: &Config,
    ) -> Result<Vec<Channel>, Failure> {
        let mut seen = HashSet::new();
        let mut channels = current.channels.clone();
        for update in &incoming.channels {
            if !seen.insert(update.id.as_str()) {
                return Err(Failure::Invalid);
            }
            let Some(existing) = channels.iter_mut().find(|channel| channel.id == update.id) else {
                return Err(Failure::Invalid);
            };
            existing.overwrites = update.overwrites.clone();
        }
        Ok(channels)
    }

    fn dispatch(&mut self, cmd: Command) -> Reply {
        match cmd {
            Command::Ping {} => {
                let direct = self.store.ready().map_err(|_| Failure::Unavailable)?;
                Ok(json!({"ok":true, "origin":self.store.scope.origin,
                    "communityId":self.store.scope.community_id, "direct":direct,
                    "historyPagination":1, "messageAttachments":1,
                    "attachmentLimits":{"version":1,
                        "maxFileBytes": self.attachment_limits.max_file_bytes,
                        "maxFilesPerMessage": self.attachment_limits.max_files_per_message}}))
            }
            Command::Settings {} => {
                let settings = self.store.settings()?;
                let mut branding = serde_json::Map::from_iter([
                    ("version".to_owned(), json!(1)),
                ]);
                if let Some(description) = settings.description {
                    branding.insert("description".to_owned(), json!(description));
                }
                if let Some(icon) = settings.icon {
                    branding.insert("icon".to_owned(), json!(icon));
                }
                Ok(json!({
                    "ok": true,
                    "name": settings.name,
                    "branding": branding
                }))
            }
            Command::Roles { session } => self.owner_authorized(session, |s, _state, grant| {
                let (owner, owner_generation) = self.store.ownership_binding(s)?;
                if owner != grant.member || owner_generation != grant.revision {
                    return Ok(Err(Failure::Denied));
                }
                let config = self.store.roles(s)?;
                Ok(Ok(self.roles_response(s, grant, &config)?))
            }),
            Command::Channels { session } => self.authorized(session, |s, grant| {
                Ok(Ok(self.channels_response(s, grant)?))
            }),
            Command::ReplaceChannels {
                session,
                revision,
                channels,
            } => {
                if !(0..=roles::MAX_REVISION).contains(&revision)
            || channels.len() > intercord_storage::channels::MAX_CHANNELS
                {
                    return Err(Failure::Invalid);
                }
                self.owner_authorized(session, |s, _state, grant| {
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    if owner != grant.member || owner_generation != grant.revision {
                        return Ok(Err(Failure::Denied));
                    }
                    let current = self.store.roles(s)?;
                    if current.revision != revision {
                        return Ok(Err(Failure::Conflict));
                    }
                    let channels = match self.channels_from_wire(channels.clone(), &current) {
                        Ok(channels) => channels,
                        Err(error) => return Ok(Err(error)),
                    };
                    let next = Config {
                        revision,
                        roles: current.roles.clone(),
                        assignments: current.assignments.clone(),
                        channels,
                    };
                    self.store.replace_channels(s, &current, &next)?;
                    Ok(Ok(json!({"ok": true, "revision": revision + 1})))
                })
            }
            Command::ReplaceRoles { session, revision, roles, assignments, channels } => {
                let config = self.config_from_wire(revision, roles, assignments, channels)?;
                self.owner_authorized(session, |s, _state, grant| {
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    if owner != grant.member || owner_generation != grant.revision {
                        return Ok(Err(Failure::Denied));
                    }
                    let current = self.store.roles(s)?;
                    if current.revision != config.revision { return Ok(Err(Failure::Conflict)); }
                    if current.assignments.iter().any(|assignment| assignment.member == grant.member) &&
                        !config.assignments.iter().any(|assignment| assignment.member == grant.member) {
                        return Ok(Err(Failure::Denied));
                    }
                    let mut next = config.clone();
                    next.channels = match self.merge_role_channels(&current, &config) {
                        Ok(channels) => channels,
                        Err(error) => return Ok(Err(error)),
                    };
                    self.store.replace_roles(s, &current, &next)?;
                    Ok(Ok(json!({"ok":true,"revision":config.revision + 1})))
                })
            }
            Command::Resume {
                member,
                discord_id,
                proof,
                expires,
                session,
            } => self.establish(member, discord_id, proof, expires, session, None),
            Command::Join {
                member,
                discord_id,
                proof,
                expires,
                session,
                revision,
                invite,
            } => self.establish(
                member,
                discord_id,
                proof,
                expires,
                session,
                Some((revision, invite)),
            ),
            Command::Revoke { session } => {
                self.grants.remove(&session.0);
                Ok(json!({"ok":true}))
            }
            Command::Auth { session } => {
                self.authorized(session, |_, grant| Ok(Ok(grant.response())))
            }
            // Decide one voice seat in the transaction that proved the exact
            // active generation and the absence of a timeout. The reply names
            // that generation so the gateway never combines two snapshots.
            Command::VoiceAdmit {
                session,
                channel,
                seat,
            } => {
                if !valid_id(&channel) {
                    return Err(Failure::Invalid);
                }
                let (name, required) = match seat {
                    roles::VoiceSeat::Listen => ("listen", roles::VIEW_CHANNEL | roles::CONNECT),
                    roles::VoiceSeat::Publish => (
                        "publish",
                        roles::VIEW_CHANNEL | roles::CONNECT | roles::SPEAK,
                    ),
                };
                self.authorized(session, |s, grant| {
                    let config = self.store.roles(s)?;
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    if owner == grant.member && owner_generation != grant.revision {
                        return Ok(Err(Failure::Denied));
                    }
                    if !config
                        .channels
                        .iter()
                        .any(|entry| entry.id == channel && entry.kind == "voice")
                    {
                        return Ok(Err(Failure::Denied));
                    }
                    let permissions = roles::voice_permissions(
                        &config,
                        Some((&grant.member, grant.revision)),
                        Some(&owner),
                        &channel,
                        seat,
                    )
                    .map_err(|_| corrupt())?;
                    if permissions & required != required {
                        return Ok(Err(Failure::Denied));
                    }
                    Ok(Ok(json!({
                        "ok": true,
                        "member": grant.member,
                        "generation": grant.revision,
                        "channel": &channel,
                        "seat": name,
                        "expires": grant.deadline.expires
                    })))
                })
            }
            Command::Ownership { session } => {
                self.authorized(session, |session, grant| {
                    let state = self.store.ownership_state(session)?;
                    if state.revision > MAX_GENERATION {
                        return Err(denied());
                    }
                    let targets = if state.owner == grant.member {
                        if state.owner_generation != grant.revision {
                            return Err(denied());
                        }
                        state.candidates
                        .into_iter()
                        .map(|(member, generation)| json!({"member":member, "generation":generation}))
                        .collect::<Vec<_>>()
                    } else {
                        Vec::new()
                    };
                    Ok(Ok(json!({
                        "ok": true, "owner": state.owner, "revision": state.revision, "targets": targets
                    })))
                })
            }
            Command::ConsentOwnership { session, revision } => {
                if !(0..=MAX_GENERATION).contains(&revision) {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |session, grant| {
                    let target = Member {
                        scope: self.store.scope,
                        id: &grant.member,
                    };
                    let accepted = self.store.consent_in_transaction(
                        session,
                        target,
                        grant.revision,
                        revision,
                    )?;
                    Ok(Ok(json!({
                        "ok": true,
                        "member": grant.member,
                        "generation": grant.revision,
                        "revision": accepted
                    })))
                })
            }
            Command::Leave { session } => {
                let reply = self.authorized(session, |s, grant| {
                    self.store.leave(
                        s,
                        Member {
                            scope: self.store.scope,
                            id: &grant.member,
                        },
                        grant.revision,
                    )?;
                    Ok(Ok(json!({"ok":true})))
                })?;
                if let Some(grant) = self.grants.remove(&session.0) {
                    self.grants.retain(|_, other| other.member != grant.member);
                }
                Ok(reply)
            }
            Command::TransferOwnership {
                session,
                target,
                target_generation,
                revision,
            } => {
                if !pairwise(&target)
                    || !(1..=MAX_GENERATION - 1).contains(&target_generation)
                    || !(0..=MAX_GENERATION).contains(&revision)
                {
                    return Err(Failure::Invalid);
                }
                let allow_retry = self.completed_transfers.get(&session.0).is_some_and(|receipt| {
                    receipt.target == target
                        && receipt.target_generation == target_generation
                        && receipt.revision == revision
                });
                let committed = Cell::new(false);
                let reply = self.owner_authorized(session, |session, state, grant| {
                    let actor = Member {
                        scope: self.store.scope,
                        id: &grant.member,
                    };
                    let target_member = Member {
                        scope: self.store.scope,
                        id: &target,
                    };
                    let outcome = self.store.transfer_in_transaction(
                        session,
                        state,
                        actor,
                        grant.revision,
                        target_member,
                        target_generation,
                        revision,
                        allow_retry,
                    )?;
                    Ok(match outcome {
                        TransferOutcome::Committed { revision, retry } => {
                            if !retry {
                                committed.set(true);
                            }
                            Ok(json!({
                            "ok": true,
                            "member": target,
                            "revision": revision,
                            "retry": retry
                            }))
                        }
                        TransferOutcome::Denied => Err(Failure::Denied),
                    })
                })?;
                if committed.get() {
                    self.completed_transfers.insert(
                        session.0,
                        TransferReceipt {
                            target,
                            target_generation,
                            revision,
                        },
                    );
                }
                Ok(reply)
            }
            Command::ApplyTimeout {
                session,
                target,
                target_generation,
                duration_seconds,
                request_id,
            } => {
                if !pairwise(&target)
                    || !(1..=MAX_GENERATION).contains(&target_generation)
                    || !(1..=rows::MAX_TIMEOUT_SECONDS).contains(&duration_seconds)
                    || !valid_id(&request_id)
                {
                    return Err(Failure::Invalid);
                }
                let active_timeout = Cell::new(false);
                let reply = self.authorized(session, |session, grant| {
                    let outcome = self.store.apply_timeout_in_transaction(
                        session,
                        &grant.member,
                        grant.revision,
                        &target,
                        target_generation,
                        duration_seconds,
                        &request_id,
                    )?;
                    Ok(match outcome {
                        moderation::TimeoutOutcome::Committed {
                            until,
                            revision,
                            retry,
                            active_generation,
                        } => {
                            active_timeout.set(active_generation);
                            Ok(json!({
                                "ok": true,
                                "member": &target,
                                "generation": target_generation,
                                "until": until,
                                "revision": revision,
                                "retry": retry
                            }))
                        }
                        moderation::TimeoutOutcome::Denied => Err(Failure::Denied),
                        moderation::TimeoutOutcome::Conflict => Err(Failure::Conflict),
                    })
                })?;
                if active_timeout.get() {
                    // Other workers reject stale grants from durable state on
                    // the target's next authorized operation. Locally, retire
                    // the affected exact-generation sessions as soon as an
                    // active timeout is observed, including when this worker
                    // lost an exact retry race to another worker. A retry for
                    // an older generation must not retire a newer active one.
                    self.grants
                        .retain(|_, grant| grant.member != target || grant.revision != target_generation);
                }
                Ok(reply)
            }
            Command::Kick {
                session,
                target,
                target_generation,
                request_id,
            } => {
                if !pairwise(&target)
                    || !(1..=MAX_GENERATION).contains(&target_generation)
                    || !valid_id(&request_id)
                {
                    return Err(Failure::Invalid);
                }
                let reply = self.authorized(session, |session, grant| {
                    let outcome = self.store.kick_in_transaction(
                        session,
                        &grant.member,
                        grant.revision,
                        &target,
                        target_generation,
                        &request_id,
                    )?;
                    Ok(match outcome {
                        moderation::KickOutcome::Committed { revision, retry } => Ok(json!({
                            "ok": true,
                            "member": &target,
                            "generation": target_generation,
                            "revision": revision,
                            "retry": retry
                        })),
                        moderation::KickOutcome::Denied => Err(Failure::Denied),
                        moderation::KickOutcome::Conflict => Err(Failure::Conflict),
                    })
                })?;
                // The kicked generation can never become active again, so an
                // exact retry may also retire it here. Other workers reject it
                // from durable state. A newer generation keeps its sessions.
                self.grants
                    .retain(|_, grant| grant.member != target || grant.revision != target_generation);
                Ok(reply)
            }
            Command::Timeouts { session } => {
                self.authorized(session, |session, grant| {
                    Ok(
                        match self.store.observe_timeouts(
                            session,
                            &grant.member,
                            grant.revision,
                        )? {
                            Some(value) => Ok(value),
                            None => Err(Failure::Denied),
                        },
                    )
                })
            }
            Command::Post {
                session,
                channel,
                nonce,
                content,
                attachments,
            } => {
                if !valid_id(&channel)
                    || !valid_id(&nonce)
                    || !attachment::valid_references(&attachments)
                    || !chat::valid_post_content(&content, !attachments.is_empty())
                {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, grant| {
                    let config = self.store.roles(s)?;
                    let owner = self.store.ownership_state(s)?.owner;
                    let Some(entry) = config.channels.iter().find(|entry| entry.id == channel) else {
                        return Ok(Err(Failure::Denied));
                    };
                    if entry.kind != "text" {
                        return Ok(Err(Failure::Denied));
                    }
                    let permissions = roles::permissions(
                        &config,
                        Some((&grant.member, grant.revision)),
                        Some(&owner),
                        &channel,
                        Action::Send,
                    )
                    .map_err(|_| corrupt())?;
                    if permissions & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)
                        != (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES) {
                        return Ok(Err(Failure::Denied));
                    }
                    self.store.post(
                        s,
                        chat::PostRequest {
                            channel: &channel,
                            author: &grant.member,
                            nonce: &nonce,
                            content: &content,
                            attachments: &attachments,
                            max_files: self.attachment_limits.max_files_per_message,
                            slowmode_seconds: entry.slowmode_seconds,
                            bypass_slowmode: grant.member == owner
                                || roles::administrator(&config, Some((&grant.member, grant.revision))),
                        },
                    )
                })
            }
            Command::History { session, channel } => {
                self.history_response(session, channel, None, false)
            }
            Command::HistoryPage {
                session,
                channel,
                before,
            } => self.history_response(session, channel, before, true),
            Command::ForumPost {
                session,
                channel,
                title,
                tags,
                content,
                nonce,
                visibility,
            } => {
                let Some(visibility) = forum::Visibility::parse(visibility.as_deref()) else {
                    return Err(Failure::Invalid);
                };
                if !valid_id(&channel)
                    || !valid_id(&nonce)
                    || !forum::valid_title(&title)
                    || !chat::valid_content(&content)
                    || tags.len() > 20
                {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, grant| {
                    let config = self.store.roles(s)?;
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    let access = forum::Access {
                        config: &config,
                        owner: &owner,
                        owner_generation,
                        member: &grant.member,
                        generation: grant.revision,
                    };
                    self.store.forum_post(
                        s,
                        &access,
                        forum::PostRequest {
                            channel: &channel,
                            nonce: &nonce,
                            title: &title,
                            tags: &tags,
                            content: &content,
                            visibility,
                        },
                    )
                })
            }
            Command::ForumList {
                session,
                channel,
                tag,
                sort,
                limit,
                cursor,
                archived,
                visibility,
            } => {
                let Some(sort) = forum::Sort::parse(sort.as_deref()) else {
                    return Err(Failure::Invalid);
                };
                let Some(visibility) = forum::Visibility::parse(visibility.as_deref()) else {
                    return Err(Failure::Invalid);
                };
                let limit = limit
                    .map(|value| value as usize)
                    .unwrap_or(forum::DEFAULT_LIMIT);
                if !valid_id(&channel)
                    || !(1..=forum::MAX_LIMIT).contains(&limit)
                    || tag.as_deref().is_some_and(|tag| !valid_id(tag))
                {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, grant| {
                    let config = self.store.roles(s)?;
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    let access = forum::Access {
                        config: &config,
                        owner: &owner,
                        owner_generation,
                        member: &grant.member,
                        generation: grant.revision,
                    };
                    self.store.forum_list(
                        s,
                        &access,
                        forum::ListRequest {
                            channel: &channel,
                            tag: tag.as_deref(),
                            sort,
                            limit,
                            cursor: cursor.as_deref(),
                            archived: archived.unwrap_or(false),
                            visibility,
                        },
                    )
                })
            }
            Command::ForumThread { session, thread } => {
                if !forum::valid_thread_id(&thread) {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, grant| {
                    let config = self.store.roles(s)?;
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    let access = forum::Access {
                        config: &config,
                        owner: &owner,
                        owner_generation,
                        member: &grant.member,
                        generation: grant.revision,
                    };
                    self.store.forum_thread(s, &access, &thread)
                })
            }
            Command::ForumReply {
                session,
                thread,
                content,
                nonce,
            } => {
                if !forum::valid_thread_id(&thread)
                    || !valid_id(&nonce)
                    || !chat::valid_content(&content)
                {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, grant| {
                    let config = self.store.roles(s)?;
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    let access = forum::Access {
                        config: &config,
                        owner: &owner,
                        owner_generation,
                        member: &grant.member,
                        generation: grant.revision,
                    };
                    self.store.forum_reply(
                        s,
                        &access,
                        forum::ReplyRequest {
                            thread: &thread,
                            nonce: &nonce,
                            content: &content,
                        },
                    )
                })
            }
            Command::ForumUpdate {
                session,
                thread,
                pinned,
                locked,
                archived,
                nonce,
            } => {
                if !forum::valid_thread_id(&thread)
                    || !valid_id(&nonce)
                    || (pinned.is_none() && locked.is_none() && archived.is_none())
                {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, grant| {
                    let config = self.store.roles(s)?;
                    let (owner, owner_generation) = self.store.ownership_binding(s)?;
                    let access = forum::Access {
                        config: &config,
                        owner: &owner,
                        owner_generation,
                        member: &grant.member,
                        generation: grant.revision,
                    };
                    self.store.forum_update(
                        s,
                        &access,
                        forum::UpdateRequest {
                            thread: &thread,
                            nonce: &nonce,
                            pinned,
                            locked,
                            archived,
                        },
                    )
                })
            }
            Command::AttachmentUpload { session, channel, nonce, filename, content_type, data, scoped } =>
                attachment::upload(self, session, attachment::UploadRequest {
                    channel, nonce, filename, content_type, data, scoped,
                }),
            Command::AttachmentGet { session, attachment } =>
                attachment::get(self, session, attachment),
        }
    }

    fn history_response(
        &self,
        session: Digest,
        channel: String,
        before: Option<i64>,
        page: bool,
    ) -> Reply {
        if !valid_id(&channel) || (page && before.is_some_and(|before| before <= 0)) {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let owner = self.store.ownership_state(s)?.owner;
            let Some(entry) = config.channels.iter().find(|entry| entry.id == channel) else {
                return Ok(Err(Failure::Denied));
            };
            if matches!(entry.kind.as_str(), "category" | "forum" | "voice") {
                return Ok(Err(Failure::Denied));
            }
            let permissions = roles::permissions(
                &config,
                Some((&grant.member, grant.revision)),
                Some(&owner),
                &channel,
                Action::History,
            )
            .map_err(|_| corrupt())?;
            if permissions & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)
                != (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)
            {
                return Ok(Err(Failure::Denied));
            }
            let history = if page {
                self.store.history_page(s, &channel, before)?
            } else {
                self.store.history(s, &channel)?
            };
            Ok(Ok(history))
        })
    }

    fn establish(
        &mut self,
        id: String,
        discord_id: Option<String>,
        proof: Digest,
        expires: i64,
        session: Digest,
        join: Option<(i64, Method)>,
    ) -> Reply {
        if !pairwise(&id)
            || discord_id
                .as_deref()
                .is_some_and(|discord_id| !valid_discord_id(discord_id))
            || join.is_some_and(|(revision, _)| !(0..MAX_GENERATION - 1).contains(&revision))
        {
            return Err(Failure::Invalid);
        }
        let member = Member {
            scope: self.store.scope,
            id: &id,
        };
        let deadline = Deadline::new(expires, MAX_PROOF_MS)?;
        self.store.consume(proof, &deadline)?;
        self.grants.retain(|_, grant| grant.deadline.live());
        if self.grants.contains_key(&session.0) || self.grants.len() >= MAX_SESSIONS {
            return Err(Failure::Denied);
        }
        let status = if let Some((previous_generation, method)) = join {
            let request = Request {
                member,
                previous_generation,
                method,
            };
            let result = self
                .store
                .admit_checked(request, discord_id.as_deref(), |s, first| {
                    if first && self.store.member_count(s)? > MAX_MEMBERS {
                        return Err(denied());
                    }
                    if !deadline.live() {
                        return Err(denied());
                    }
                    Ok(())
                })?;
            match result {
                Admission::Committed(revision) | Admission::Retry(revision) => {
                    State::Active(revision)
                }
            }
        } else {
            match discord_id.as_deref() {
                Some(discord_id) => self.store.recover_bound(member, discord_id)?,
                None => self.store.recover(member)?,
            }
        };
        if !deadline.live() {
            return Err(Failure::Denied);
        }
        let revision = match status {
            State::Inactive(revision) if revision <= MAX_GENERATION => {
                return Ok(json!({"ok":true, "active":false, "member":id, "revision":revision}));
            }
            State::Active(revision) if revision < MAX_GENERATION => revision,
            _ => return Err(Failure::Unavailable),
        };
        let grant = Grant {
            member: id,
            discord_id,
            revision,
            deadline: Deadline::new(now() + SESSION_MS, SESSION_MS)?,
        };
        let reply = grant.response();
        self.grants.insert(session.0, grant);
        Ok(reply)
    }

    fn authorized(
        &self,
        session: Digest,
        operation: impl Fn(&mut ClientSession, &Grant) -> MongoResult<Reply>,
    ) -> Reply {
        let grant = self.grants.get(&session.0).ok_or(Failure::Unauthorized)?;
        let member = Member {
            scope: self.store.scope,
            id: &grant.member,
        };
        // Set when the operation itself refused a live session. The error must
        // still abort the transaction, but it does not end the session.
        let refused = Cell::new(false);
        // A token alone is not authority. Reads and writes both check the
        // still-active revision in the same snapshot as the operation.
        self.store.transaction(member, |s, state| {
            refused.set(false);
            if !grant.deadline.live()
                || !matches!(state.membership,Membership::Active {generation,..} if generation == grant.revision)
                || grant.discord_id.as_deref().is_some_and(|discord_id| {
                    state.discord_id.as_deref() != Some(discord_id)
                })
                || active_timeout(&state.timeout, now())
            {
                return Err(denied());
            }
            if let Some(discord_id) = grant.discord_id.as_deref() {
                if state.discord_id.as_deref() != Some(discord_id) {
                    return Err(denied());
                }
                self.store.verify_discord_binding(s, member, discord_id)?;
            }
            let result = operation(s, grant).inspect_err(|error| {
                refused.set(
                    matches!(
                        error.get_custom::<StoreError>(),
                        Some(StoreError::Denied)
                    ) && grant.deadline.live(),
                );
            })?;
            if !grant.deadline.live() {
                return Err(denied());
            }
            Ok(result)
        }).map_err(|error| match error {
            StoreError::Denied if !refused.get() => Failure::Unauthorized,
            _ => error.into(),
        })?
    }

    fn owner_authorized(
        &self,
        session: Digest,
        operation: impl Fn(&mut ClientSession, Snapshot<'_>, &Grant) -> MongoResult<Reply>,
    ) -> Reply {
        let grant = self.grants.get(&session.0).ok_or(Failure::Unauthorized)?;
        let member = Member {
            scope: self.store.scope,
            id: &grant.member,
        };
        self.store
            .transaction(member, |s, state| {
                if !grant.deadline.live()
                    || !matches!(
                        state.membership,
                        Membership::Active { generation, .. } if generation == grant.revision
                    )
                    || grant
                        .discord_id
                        .as_deref()
                        .is_some_and(|discord_id| state.discord_id.as_deref() != Some(discord_id))
                    || active_timeout(&state.timeout, now())
                {
                    return Err(denied());
                }
                if let Some(discord_id) = grant.discord_id.as_deref() {
                    if state.discord_id.as_deref() != Some(discord_id) {
                        return Err(denied());
                    }
                    self.store.verify_discord_binding(s, member, discord_id)?;
                }
                let result = operation(s, state, grant)?;
                if !grant.deadline.live() {
                    return Err(denied());
                }
                Ok(result)
            })
            .map_err(|error| match error {
                StoreError::Denied => Failure::Denied,
                _ => error.into(),
            })?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn member_identity_index_requires_exact_unique_partial_definition() {
        use mongodb::{options::IndexOptions, IndexModel};
        let keys = doc! { "_id.origin": 1, "_id.community": 1, "discord_id": 1 };
        let partial = doc! { "discord_id": { "$type": "string" } };
        let valid = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(canonical_member_index(&valid));

        let wrong_keys = IndexModel::builder()
            .keys(doc! { "_id.origin": 1, "_id.community": 1 })
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&wrong_keys));

        let non_unique = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&non_unique));

        let wrong_partial = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(doc! { "discord_id": { "$type": "int" } })
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&wrong_partial));

        let sparse = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .sparse(true)
                    .partial_filter_expression(partial)
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&sparse));

        let missing_options = IndexModel::builder().keys(keys).build();
        assert!(!canonical_member_index(&missing_options));
    }

    #[test]
    fn scoped_identity_and_proof_bounds() {
        assert!(pairwise(&format!("m_{}", "a".repeat(43))));
        for bad in ["guest", "m_a", &format!("m_{}", "a".repeat(44))] {
            assert!(!pairwise(bad));
        }
        for bad in [now() - 1, now() + MAX_PROOF_MS + 10_000, i64::MIN, i64::MAX] {
            assert!(Deadline::new(bad, MAX_PROOF_MS).is_err());
        }
        assert!(!Deadline {
            expires: now() + 1000,
            until: Instant::now()
        }
        .live());
        assert!(!Deadline {
            expires: now() - 1,
            until: Instant::now() + Duration::from_secs(1)
        }
        .live());
    }
}
