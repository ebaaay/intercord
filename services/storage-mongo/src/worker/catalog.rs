//! The channel catalog: what each member may see and the owner's changes.
use super::{
    access::{AnyMember, OwnerOnly},
    audit_changes, audit_log, corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    grants::Grant,
    roles_ops::{decimal, OverwriteInput},
    rows,
    schema::collection,
    stages,
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply,
};
use crate::{Store, StoreError};
use intercord_storage::roles::{self, Action, Channel, Config, ForumConfig, ForumTag, Overwrite};
use mongodb::{
    bson::{doc, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Channels {
    pub session: Digest,
}

request!(
    Channels,
    "channels",
    optional: [],
    example: { "session": "b".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReplaceChannels {
    pub session: Digest,
    pub revision: i64,
    pub channels: Vec<ChannelInput>,
}

request!(
    ReplaceChannels,
    "replace_channels",
    optional: ["channels.name", "channels.type", "channels.parentId", "channels.position", "channels.topic", "channels.slowmode", "channels.permissionsMode", "channels.overwrites", "channels.overwrites.generation", "channels.forum"],
    example: { "session": "b".repeat(64), "revision": 0, "channels": [{"id":"help","name":"Help","type":"forum","parentId":"top","position":1,
            "topic":"Questions","slowmode":5,"permissionsMode":"custom",
            "overwrites":[{"type":"member","id":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","generation":1,"allow":"1024","deny":"0"}],
            "forum":{"guidelines":"Be kind.",
                "tags":[{"id":"bug","name":"Bug","required":true,"restricted":false}]}}] }
);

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

pub(super) fn visible_id(config: &Config, grant: &Grant, owner: &str, channel: &str) -> bool {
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

/// Whether the directory lists a channel. Voice and stages have no history to
/// read, so seeing the channel is enough.
pub(super) fn listed(config: &Config, grant: &Grant, owner: &str, channel: &Channel) -> bool {
    if !channel.has_calls() {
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

/// Whether a member may write in a forum.
pub(super) fn can_post_forum(config: &Config, grant: &Grant, owner: &str, channel: &str) -> bool {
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

/// Whether a member may post messages in a channel. Both directories use this,
/// and it must say what the `post` command does.
pub(super) fn posts(config: &Config, grant: &Grant, owner: &str, channel: &Channel) -> bool {
    let member = Some((&*grant.member, grant.revision));
    roles::can_post(config, member, Some(owner), &channel.id).unwrap_or(false)
}

/// Whether a member may also post files there, as the `post` and
/// `attachment_upload` commands decide it.
pub(super) fn attaches(config: &Config, grant: &Grant, owner: &str, channel: &Channel) -> bool {
    let member = Some((&*grant.member, grant.revision));
    roles::can_attach(config, member, Some(owner), &channel.id).unwrap_or(false)
}

/// Whether a voice seat may listen, and whether it may also speak.
pub(super) fn voice_seats(
    config: &Config,
    grant: &Grant,
    owner: &str,
    channel: &str,
) -> Option<(bool, bool)> {
    let allowed = |seat, required| {
        roles::voice_permissions(
            config,
            Some((&grant.member, grant.revision)),
            Some(owner),
            channel,
            seat,
        )
        .ok()
        .map(|bits| bits & required == required)
    };
    let connect = roles::VIEW_CHANNEL | roles::CONNECT;
    Some((
        allowed(roles::VoiceSeat::Listen, connect)?,
        allowed(roles::VoiceSeat::Publish, connect | roles::SPEAK)?,
    ))
}

/// Whether the member may have each of these seats, as `voice_admit` decides.
pub(super) fn may_sit<const N: usize>(
    config: &Config,
    grant: &Grant,
    owner: &str,
    channel: &str,
    seats: [roles::VoiceSeat; N],
) -> MongoResult<[bool; N]> {
    let member = Some((grant.member.as_str(), grant.revision));
    let mut may = [false; N];
    for (may, seat) in may.iter_mut().zip(seats) {
        *may = roles::may_sit(config, member, Some(owner), channel, seat).map_err(|_| corrupt())?;
    }
    Ok(may)
}

/// Whether the member may share a camera or screen there, as `voice_admit` decides.
pub(super) fn may_stream(
    config: &Config,
    grant: &Grant,
    owner: &str,
    channel: &str,
) -> Option<bool> {
    let member = Some((grant.member.as_str(), grant.revision));
    let required = roles::VIEW_CHANNEL | roles::CONNECT | roles::STREAM;
    roles::voice_permissions(config, member, Some(owner), channel, roles::VoiceSeat::Send)
        .ok()
        .map(|bits| bits & required == required)
}

pub(super) fn forum_from_wire(input: ForumInput) -> ForumConfig {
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

pub(super) fn forum_value(forum: &ForumConfig) -> Value {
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

impl Store<'_> {
    pub(super) fn replace_channels(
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
        self.end_webhooks_in(session, &removed)?;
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
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Channels>(), member::<ReplaceChannels>()],
    collections: &[collection("channel_tombstones", read::channel_tombstones)],
};

impl MemberCommand for Channels {
    type Input = Self;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        Ok(Ok(channels_response(ctx)?))
    }
}

impl MemberCommand for ReplaceChannels {
    type Input = Self;
    type Policy = OwnerOnly;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !(0..=roles::MAX_REVISION).contains(&self.revision)
            || self.channels.len() > intercord_storage::channels::MAX_CHANNELS
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> OwnerOnly {
        OwnerOnly
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let current = ctx.store.roles(ctx.session)?;
        if current.revision != input.revision {
            return Ok(Err(Failure::Conflict));
        }
        let channels = match channels_from_wire(input.channels.clone(), &current) {
            Ok(channels) => channels,
            Err(error) => return Ok(Err(error)),
        };
        let next = Config {
            revision: input.revision,
            roles: current.roles.clone(),
            assignments: current.assignments.clone(),
            channels,
        };
        if stages::differ(&current, &next)
            || ctx.store.event_loses_voice(ctx.session, &current, &next)?
        {
            return Ok(Err(Failure::Invalid));
        }
        ctx.store.replace_channels(ctx.session, &current, &next)?;
        let changes = audit_changes::all(&current, &next)?;
        let found = (audit_log::Action::ChannelUpdate, None, changes);
        ctx.store
            .log_changes(ctx.session, &ctx.actor.member, found)?;
        Ok(Ok(json!({"ok": true, "revision": input.revision + 1})))
    }
}

fn channels_response(ctx: &mut Context<'_>) -> MongoResult<Value> {
    let grant = ctx.actor;
    let config = ctx.roles()?;
    let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
    let owner = owner.as_str();
    let can_moderate = roles::can_moderate(
        &config,
        Some((&grant.member, grant.revision)),
        Some((owner, owner_generation)),
    );
    // Clients of this list refuse a type that they do not know. The directory has stages.
    let listed =
        |channel: &Channel| channel.kind != "stage" && listed(&config, grant, owner, channel);
    let visible = config
        .channels
        .iter()
        .filter(|channel| channel.kind == "category" || listed(channel))
        .filter(|channel| {
            channel.kind != "category"
                || config.channels.iter().any(|child| {
                    child.parent_id.as_deref() == Some(channel.id.as_str()) && listed(child)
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
                "canSend": posts(&config, grant, owner, channel)
            });
            if channel.kind == "voice" {
                let (connect, speak) =
                    voice_seats(&config, grant, owner, &channel.id).ok_or_else(corrupt)?;
                value["canConnect"] = json!(connect);
                value["canSpeak"] = json!(speak);
            } else if channel.kind != "forum" {
                if channel.kind != "category" {
                    value["canAttach"] = json!(attaches(&config, grant, owner, channel));
                }
                value["latestMessageId"] =
                    json!(ctx.store.latest_message_id(ctx.session, &channel.id)?);
            } else {
                value["canPost"] = json!(can_post_forum(&config, grant, owner, &channel.id));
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
        // Departed authors come with the history page that shows them.
        "members": ctx.store.active_members(ctx.session)?,
        "channels": channel_values
    }))
}

fn channels_from_wire(
    inputs: Vec<ChannelInput>,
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
                            allow: decimal(&overwrite.allow)?,
                            deny: decimal(&overwrite.deny)?,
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
