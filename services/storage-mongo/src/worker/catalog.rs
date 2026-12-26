//! The channel catalog: what each member may see and the owner's changes.
use super::{
    corrupt, roles_ops::OverwriteInput, rows, session::Grant, wire::Digest, Failure, Reply, Worker,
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReplaceChannels {
    pub session: Digest,
    pub revision: i64,
    pub channels: Vec<ChannelInput>,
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

/// Whether a member may write in a forum.
fn can_post_forum(config: &Config, grant: &Grant, owner: &str, channel: &str) -> bool {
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
}

impl Worker<'_> {
    pub(super) fn channels(&self, Channels { session }: Channels) -> Reply {
        self.authorized(session, |s, grant| {
            Ok(Ok(self.channels_response(s, grant)?))
        })
    }

    pub(super) fn replace_channels(
        &self,
        ReplaceChannels {
            session,
            revision,
            channels,
        }: ReplaceChannels,
    ) -> Reply {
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
                    "canSend": roles::can_post(
                        &config,
                        Some((&grant.member, grant.revision)),
                        Some(owner),
                        &channel.id,
                    )
                    .map_err(|_| corrupt())?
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
                    if channel.kind != "category" {
                        value["canAttach"] = json!(roles::can_attach(
                            &config,
                            Some((&grant.member, grant.revision)),
                            Some(owner),
                            &channel.id,
                        )
                        .map_err(|_| corrupt())?);
                    }
                    value["latestMessageId"] =
                        json!(self.store.latest_message_id(session, &channel.id)?);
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
            "members": self.store.members_for_channels(session, &visible)?,
            "channels": channel_values
        }))
    }

    fn channels_from_wire(
        &self,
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
}
