//! Creating, changing, moving and deleting one channel or category.
//!
//! Each command names what the member saw. It conflicts only if that part has
//! changed since, so two people can work on different channels, or on different
//! settings of one, without undoing each other. A channel that the member does
//! not see answers like one that does not exist.
use super::{
    access::{Access, Policy},
    catalog::{forum_from_wire, forum_value, ForumInput, ForumTagInput},
    chat::RateLimit,
    corrupt,
    directory::shown,
    dispatch::{member, Context, Feature, MemberCommand},
    grants::Grant,
    moderation::duplicate_key,
    rows, valid_id,
    wire::{optional_non_null, request, Digest},
    Failure, Reply,
};
use crate::{attempt::Attempt, display::displayable, CompareMiss, Store, StoreError};
use intercord_storage::{
    channels::{
        MAX_CHANNELS, MAX_FORUM_GUIDELINES_CHARS, MAX_FORUM_TAGS, MAX_FORUM_TAG_NAME_CHARS,
        MAX_NAME_CHARS, MAX_SLOWMODE_SECONDS, MAX_TOPIC_CHARS,
    },
    roles::{self, Channel, Config, ForumConfig, Overwrite},
};
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};

pub(super) const EVENT: &str = "channel_changed";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChannelSettings {
    pub session: Digest,
    pub channel: String,
}

request!(
    ChannelSettings,
    "channel_settings",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "help" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CreateChannel {
    pub session: Digest,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    /// The category, or null.
    #[serde(deserialize_with = "nullable")]
    pub parent: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub forum: Option<ForumInput>,
    /// Hidden from everyone but its maker, the owner and administrators.
    #[serde(default)]
    pub private: bool,
    pub request_id: String,
}

request!(
    CreateChannel,
    "create_channel",
    optional: ["forum", "private"],
    example: { "session": "b".repeat(64), "private": true, "name": "Questions", "type": "forum", "parent": "top",
        "forum": {"guidelines":"Be kind.",
            "tags":[{"id":"bug","name":"Bug","required":true,"restricted":false}]},
        "request_id": "req-1" }
);

/// The value that the member saw and the one that they want.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Edit<T> {
    from: T,
    to: T,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TopicEdit {
    #[serde(deserialize_with = "nullable")]
    from: Option<String>,
    #[serde(deserialize_with = "nullable")]
    to: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Edits {
    #[serde(default, deserialize_with = "optional_non_null")]
    name: Option<Edit<String>>,
    #[serde(rename = "type", default, deserialize_with = "optional_non_null")]
    kind: Option<Edit<String>>,
    #[serde(default, deserialize_with = "optional_non_null")]
    topic: Option<TopicEdit>,
    #[serde(default, deserialize_with = "optional_non_null")]
    slowmode: Option<Edit<u32>>,
    #[serde(default, deserialize_with = "optional_non_null")]
    guidelines: Option<Edit<String>>,
    #[serde(default, deserialize_with = "optional_non_null")]
    tags: Option<Edit<Vec<ForumTagInput>>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateChannel {
    pub session: Digest,
    pub channel: String,
    pub changes: Edits,
    pub request_id: String,
}

request!(
    UpdateChannel,
    "update_channel",
    optional: ["changes.name", "changes.type", "changes.topic", "changes.slowmode", "changes.guidelines", "changes.tags"],
    example: { "session": "b".repeat(64), "channel": "help", "changes": {
            "name": {"from": "Help", "to": "Questions"},
            "type": {"from": "text", "to": "announcement"},
            "topic": {"from": null, "to": "Ask here"},
            "slowmode": {"from": 0, "to": 5},
            "guidelines": {"from": "Be kind.", "to": "Search first."},
            "tags": {"from": [{"id":"bug","name":"Bug","required":true,"restricted":false}],
                "to": [{"id":"bug","name":"Defect","required":false,"restricted":true}]}},
        "request_id": "req-1" }
);

/// A category, or null, and the neighbour above, or null for the first place.
/// For a category the neighbour is another category.
#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Place {
    #[serde(deserialize_with = "nullable")]
    parent: Option<String>,
    #[serde(deserialize_with = "nullable")]
    after: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MoveChannel {
    pub session: Digest,
    pub channel: String,
    pub from: Place,
    pub to: Place,
    pub request_id: String,
}

request!(
    MoveChannel,
    "move_channel",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "help",
        "from": {"parent": null, "after": "general"}, "to": {"parent": "top", "after": null},
        "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DeleteChannel {
    pub session: Digest,
    pub channel: String,
    /// The name that the member confirmed.
    pub name: String,
    pub request_id: String,
}

request!(
    DeleteChannel,
    "delete_channel",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "help", "name": "Help", "request_id": "req-1" }
);

/// Null is a value here. Leaving the field out is an error.
fn nullable<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(input)
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<ChannelSettings>(),
        member::<CreateChannel>(),
        member::<UpdateChannel>(),
        member::<MoveChannel>(),
        member::<DeleteChannel>(),
    ],
    collections: &[],
};

/// The owner, or a member with `ADMINISTRATOR` or `MANAGE_CHANNELS`. Each
/// command also needs to see the channel, which it checks itself, because an
/// exact retry must not depend on it.
pub(super) struct ManageChannels;

/// What `ManageChannels` read.
pub(super) struct Manager {
    pub(super) config: Config,
    pub(super) owner: String,
    owner_generation: i64,
}

impl Policy for ManageChannels {
    const ACCESS: Access = Access::Permission;
    type Granted = Manager;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Manager, Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let manager = Manager {
            config,
            owner,
            owner_generation,
        };
        Ok(if manager.holds(ctx.actor, roles::MANAGE_CHANNELS) {
            Ok(manager)
        } else {
            Err(Failure::Denied)
        })
    }
}

impl Manager {
    pub(super) fn holds(&self, actor: &Grant, permission: u64) -> bool {
        let owner = (self.owner.as_str(), self.owner_generation);
        roles::holds(
            &self.config,
            (&actor.member, actor.revision),
            owner,
            permission,
        )
    }

    fn sees(&self, ctx: &Context<'_>, channel: &Channel) -> bool {
        let owner = (self.owner.as_str(), self.owner_generation);
        shown(&self.config, ctx.actor, owner, channel)
    }

    /// What the member may do in one channel.
    pub(super) fn bits(&self, ctx: &Context<'_>, channel: &Channel) -> u64 {
        let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
        roles::channel_bits(&self.config, actor, Some(&self.owner), &channel.id).unwrap_or(0)
    }

    /// A channel that the member may change. A hidden category is listed for a
    /// visible channel in it, but the member has no say about it.
    pub(super) fn find(&self, ctx: &Context<'_>, id: &str) -> Option<&Channel> {
        self.listed(ctx, id)
            .filter(|channel| self.bits(ctx, channel) & roles::VIEW_CHANNEL != 0)
    }

    /// The rules of a new private channel. Its maker must not lose it at once.
    fn private(&self, ctx: &Context<'_>) -> Vec<Overwrite> {
        let mut rules = vec![Overwrite {
            kind: "role".into(),
            id: "everyone".into(),
            generation: None,
            allow: 0,
            deny: roles::VIEW_CHANNEL,
        }];
        if ctx.actor.member != self.owner {
            rules.push(Overwrite {
                kind: "member".into(),
                id: ctx.actor.member.clone(),
                generation: Some(ctx.actor.revision),
                allow: roles::VIEW_CHANNEL,
                deny: 0,
            });
        }
        rules
    }

    fn listed(&self, ctx: &Context<'_>, id: &str) -> Option<&Channel> {
        self.config
            .channels
            .iter()
            .find(|channel| channel.id == id && self.sees(ctx, channel))
    }

    /// Every channel, hidden ones too, in the order that members see.
    pub(super) fn ordered(&self) -> Vec<Channel> {
        let mut channels = self.config.channels.clone();
        channels.sort_by_key(|channel| channel.position);
        channels
    }

    /// The visible neighbour above a channel in its category.
    fn above(&self, ctx: &Context<'_>, channel: &Channel) -> Option<String> {
        self.ordered()
            .into_iter()
            .take_while(|other| other.id != channel.id)
            .filter(|other| together(other, channel) && self.sees(ctx, other))
            .last()
            .map(|other| other.id)
    }
}

/// Categories are ordered among themselves, and channels within their category.
fn together(one: &Channel, other: &Channel) -> bool {
    (one.kind == "category") == (other.kind == "category") && one.parent_id == other.parent_id
}

/// The overwrites that decide about a channel today.
pub(super) fn effective(config: &Config, channel: &Channel) -> MongoResult<Vec<Overwrite>> {
    roles::channel_overwrites(config, channel)
        .map(<[_]>::to_vec)
        .map_err(|_| corrupt())
}

fn same_overwrites(one: &[Overwrite], other: &[Overwrite]) -> bool {
    one.len() == other.len() && one.iter().all(|overwrite| other.contains(overwrite))
}

/// Put a channel into another category, or none, without changing who can do
/// what in it. It stays synchronized only where that makes no difference.
fn rehome(channel: &mut Channel, parent: Option<&Channel>, kept: Vec<Overwrite>) {
    let synced = channel.permissions_mode == "category"
        && parent.is_some_and(|parent| same_overwrites(&parent.overwrites, &kept));
    channel.parent_id = parent.map(|parent| parent.id.clone());
    (channel.permissions_mode, channel.overwrites) = if synced {
        ("category".into(), vec![])
    } else {
        ("custom".into(), kept)
    };
}

/// The place in the whole list for a channel that comes last in its category.
fn end_of(channels: &[Channel], channel: &Channel) -> usize {
    let last = channels.iter().rposition(|other| together(other, channel));
    match (last, &channel.parent_id) {
        (Some(last), _) => last + 1,
        (None, Some(parent)) => channels
            .iter()
            .position(|other| other.id == *parent)
            .map_or(channels.len(), |at| at + 1),
        (None, None) if channel.kind == "category" => channels.len(),
        // Channels without a category come before the first one.
        (None, None) => 0,
    }
}

/// The voice channels whose calls must end: deleted ones, and those where
/// someone may have lost a right.
fn ended_calls(before: &Config, after: &Config) -> MongoResult<Vec<String>> {
    let mut ended = vec![];
    for channel in before
        .channels
        .iter()
        .filter(|channel| channel.kind == "voice")
    {
        let same = match after.channels.iter().find(|other| other.id == channel.id) {
            Some(now) => same_overwrites(&effective(before, channel)?, &effective(after, now)?),
            None => false,
        };
        if !same {
            ended.push(channel.id.clone());
        }
    }
    Ok(ended)
}

/// Channels that a deleted category leaves behind, for the receipt.
fn released(before: &[Channel], after: &[Channel], id: &str) -> Vec<String> {
    let inside = before
        .iter()
        .filter(|channel| channel.parent_id.as_deref() == Some(id));
    inside
        .filter(|channel| !after.iter().any(|parent| parent.id == id) && channel.id != id)
        .map(|channel| channel.id.clone())
        .collect()
}

/// One change, for its receipt. The audit row holds who made it and the channel
/// before and after. A repeated request is recognized by `intent`.
pub(super) struct Request<'a> {
    id: &'a str,
    action: &'static str,
    intent: String,
}

impl<'a> Request<'a> {
    pub(super) fn new(id: &'a str, action: &'static str, content: &Value) -> Self {
        let intent = hex::encode(Sha256::digest(json!([action, content]).to_string()));
        Self { id, action, intent }
    }

    fn key(&self, store: &Store<'_>) -> Document {
        let mut key = rows::key(store.scope);
        key.insert("event", EVENT);
        key.insert("request", self.id);
        key
    }

    /// The answer to a request that was saved before, or a conflict if its ID
    /// was used for something else.
    pub(super) fn completed(&self, ctx: &mut Context<'_>) -> MongoResult<Option<Reply>> {
        let key = self.key(ctx.store);
        let Some(row) = ctx.store.read(ctx.session, "audit", key)? else {
            return Ok(None);
        };
        let channel = row.get_str("target").map_err(|_| corrupt())?;
        if row.len() != 11 || row.get_str("event") != Ok(EVENT) || !valid_id(channel) {
            return Err(corrupt());
        }
        let same = row.get_str("actor") == Ok(&ctx.actor.member)
            && row.get_i64("actorGeneration") == Ok(ctx.actor.revision)
            && row.get_str("intent") == Ok(&self.intent);
        if !same {
            return Ok(Some(Err(Failure::Conflict)));
        }
        // This very command may have saved it a moment ago, and only the answer
        // was lost. "Nothing changed" would then be the only answer that the
        // gateway gets, and it would end no call and tell nobody.
        let attempt = ctx.store.attempt.as_ref();
        if attempt.is_some_and(Attempt::may_have_committed) {
            return Err(Error::custom(StoreError::CommitUnknown));
        }
        Ok(Some(Ok(unchanged(channel, true))))
    }

    /// Every change makes each connected client read again.
    fn limited(&self, ctx: &mut Context<'_>) -> MongoResult<Option<RateLimit>> {
        let written = doc! {
            "_id.origin": ctx.store.scope.origin,
            "_id.community": ctx.store.scope.community_id,
            // The index on the audit log starts with this field.
            "channel": Bson::Null,
            "actor": &ctx.actor.member,
            "event": EVENT,
        };
        ctx.store
            .write_limited(ctx.session, "audit", &written, 0, DateTime::now())
    }

    /// Save the new list of channels, in order, with this request's receipt.
    pub(super) fn save(
        &self,
        ctx: &mut Context<'_>,
        manager: &Manager,
        id: &str,
        mut channels: Vec<Channel>,
    ) -> MongoResult<Reply> {
        if channels.len() > MAX_CHANNELS {
            return Ok(Err(Failure::TooMany));
        }
        if let Some(limit) = self.limited(ctx)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        for (position, channel) in channels.iter_mut().enumerate() {
            let Ok(position) = u16::try_from(position) else {
                return Ok(Err(Failure::Invalid));
            };
            channel.position = position;
        }
        let row = |channels: &[Channel]| {
            channels
                .iter()
                .find(|channel| channel.id == id)
                .map_or(Bson::Null, |channel| rows::channel_doc(channel).into())
        };
        let (before, after) = (row(&manager.config.channels), row(&channels));
        let released = released(&manager.config.channels, &channels, id);
        let next = Config {
            channels,
            ..manager.config.clone()
        };
        let voice = ended_calls(&manager.config, &next)?;
        if roles::too_many_overwrites(&manager.config, &next) {
            return Ok(Err(Failure::TooMany));
        }
        ctx.store
            .replace_channels(ctx.session, &manager.config, &next)?;
        ctx.store
            .db
            .collection::<Document>("audit")
            .insert_one(doc! {
                "_id": self.key(ctx.store),
                "event": EVENT,
                "action": self.action,
                "intent": &self.intent,
                "target": id,
                "actor": &ctx.actor.member,
                "actorGeneration": ctx.actor.revision,
                "createdAt": DateTime::now(),
                "before": before,
                "after": after,
                "released": released,
            })
            .session(&mut *ctx.session)
            .run()
            .map_err(|error| {
                // The same request was saved elsewhere first. Look again and
                // find its receipt.
                if duplicate_key(&error) {
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        Ok(Ok(
            json!({"ok": true, "channel": id, "retry": false, "changed": true,
            "voice": voice}),
        ))
    }
}

/// Nothing was written, so no call ends and nobody needs to read again.
pub(super) fn unchanged(channel: &str, retry: bool) -> Value {
    json!({"ok": true, "channel": channel, "retry": retry, "changed": false, "voice": []})
}

fn valid_forum(forum: &ForumConfig) -> bool {
    displayable(&forum.guidelines, MAX_FORUM_GUIDELINES_CHARS)
        && (1..=MAX_FORUM_TAGS).contains(&forum.tags.len())
        && forum
            .tags
            .iter()
            .all(|tag| displayable(&tag.name, MAX_FORUM_TAG_NAME_CHARS))
        && intercord_storage::channels::valid_forum(forum)
}

impl MemberCommand for ChannelSettings {
    type Input = Self;
    type Policy = ManageChannels;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageChannels {
        ManageChannels
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let Some(channel) = manager.find(ctx, &input.channel) else {
            return Ok(Err(Failure::NotFound));
        };
        // Exactly as stored, because an edit names the value it replaces.
        Ok(Ok(json!({
            "ok": true,
            "id": channel.id,
            "name": channel.name,
            "type": channel.kind,
            "parent": channel.parent_id,
            "topic": channel.topic,
            "slowmode": channel.slowmode_seconds,
            "forum": channel.forum.as_ref().map(forum_value),
            "synced": channel.permissions_mode == "category"
        })))
    }
}

impl MemberCommand for CreateChannel {
    type Input = Self;
    type Policy = ManageChannels;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        let forum = self.forum.clone().map(forum_from_wire);
        let kinds = ["category", "text", "announcement", "forum", "voice"];
        if !displayable(&self.name, MAX_NAME_CHARS)
            || !kinds.contains(&self.kind.as_str())
            || self.parent.as_deref().is_some_and(|id| !valid_id(id))
            || self.kind == "category" && self.parent.is_some()
            || forum.is_some() != (self.kind == "forum")
            || forum.is_some_and(|forum| !valid_forum(&forum))
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageChannels {
        ManageChannels
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let forum = input.forum.clone().map(forum_from_wire);
        let content = json!([
            input.name,
            input.kind,
            input.parent,
            forum.as_ref().map(forum_value),
            input.private
        ]);
        let request = Request::new(&input.request_id, "created", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        if let Some(parent) = &input.parent {
            // Someone else may have deleted it.
            let category = manager
                .find(ctx, parent)
                .is_some_and(|parent| parent.kind == "category");
            if !category {
                return Ok(Err(Failure::Conflict));
            }
        }
        if input.private && !manager.holds(ctx.actor, roles::MANAGE_ROLES) {
            return Ok(Err(Failure::Denied));
        }
        // Made from the request, so that nobody chooses or guesses an ID, and
        // long enough that two never meet.
        let scope = (ctx.store.scope.origin, ctx.store.scope.community_id);
        let seed = json!([scope, ctx.actor.member, input.request_id]).to_string();
        let id = format!("c-{}", &hex::encode(Sha256::digest(seed))[..32]);
        let channel = Channel {
            id: id.clone(),
            name: input.name.clone(),
            kind: input.kind.clone(),
            parent_id: input.parent.clone(),
            position: 0,
            topic: None,
            slowmode_seconds: 0,
            permissions_mode: if input.parent.is_some() && !input.private {
                "category".into()
            } else {
                "custom".into()
            },
            overwrites: if input.private {
                manager.private(ctx)
            } else {
                vec![]
            },
            forum,
        };
        let mut channels = manager.ordered();
        channels.insert(end_of(&channels, &channel), channel);
        request.save(ctx, &manager, &id, channels)
    }
}

/// Take a wanted value if the stored one is still the one that was seen, or is
/// already the wanted one. `false` is a conflict.
fn apply<T: PartialEq + Clone>(stored: &mut T, from: &T, to: &T) -> bool {
    let current = *stored == *from || *stored == *to;
    if current {
        stored.clone_from(to);
    }
    current
}

impl Edits {
    fn valid(&self) -> bool {
        let convertible = ["text", "announcement"];
        let any = self.name.is_some()
            || self.kind.is_some()
            || self.topic.is_some()
            || self.slowmode.is_some()
            || self.guidelines.is_some()
            || self.tags.is_some();
        any && self
            .name
            .as_ref()
            .is_none_or(|name| displayable(&name.to, MAX_NAME_CHARS))
            && self.kind.as_ref().is_none_or(|kind| {
                convertible.contains(&kind.from.as_str()) && convertible.contains(&kind.to.as_str())
            })
            && self.topic.as_ref().is_none_or(|topic| {
                topic
                    .to
                    .as_deref()
                    .is_none_or(|topic| displayable(topic, MAX_TOPIC_CHARS))
            })
            && self
                .slowmode
                .as_ref()
                .is_none_or(|slowmode| slowmode.to <= MAX_SLOWMODE_SECONDS)
    }

    fn content(&self) -> Value {
        let tags = |tags: &[ForumTagInput]| {
            forum_value(&forum_from_wire(ForumInput {
                guidelines: String::new(),
                tags: tags.to_vec(),
            }))
        };
        json!([
            self.name.as_ref().map(|edit| [&edit.from, &edit.to]),
            self.kind.as_ref().map(|edit| [&edit.from, &edit.to]),
            self.topic.as_ref().map(|edit| [&edit.from, &edit.to]),
            self.slowmode.as_ref().map(|edit| [edit.from, edit.to]),
            self.guidelines.as_ref().map(|edit| [&edit.from, &edit.to]),
            self.tags
                .as_ref()
                .map(|edit| [tags(&edit.from), tags(&edit.to)])
        ])
    }

    fn apply(&self, channel: &mut Channel) -> Result<(), Failure> {
        let mut current = true;
        if let Some(edit) = &self.name {
            current &= apply(&mut channel.name, &edit.from, &edit.to);
        }
        if let Some(edit) = &self.kind {
            current &= apply(&mut channel.kind, &edit.from, &edit.to);
        }
        if let Some(edit) = &self.topic {
            current &= apply(&mut channel.topic, &edit.from, &edit.to);
        }
        if let Some(edit) = &self.slowmode {
            current &= apply(&mut channel.slowmode_seconds, &edit.from, &edit.to);
        }
        if self.guidelines.is_some() || self.tags.is_some() {
            let forum = channel.forum.as_mut().ok_or(Failure::Invalid)?;
            if let Some(edit) = &self.guidelines {
                current &= apply(&mut forum.guidelines, &edit.from, &edit.to);
            }
            if let Some(edit) = &self.tags {
                let tags = |tags: &[ForumTagInput]| {
                    forum_from_wire(ForumInput {
                        guidelines: String::new(),
                        tags: tags.to_vec(),
                    })
                    .tags
                };
                current &= apply(&mut forum.tags, &tags(&edit.from), &tags(&edit.to));
            }
            if current && !valid_forum(forum) {
                return Err(Failure::Invalid);
            }
        }
        if current {
            Ok(())
        } else {
            Err(Failure::Conflict)
        }
    }
}

impl MemberCommand for UpdateChannel {
    type Input = Self;
    type Policy = ManageChannels;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) || !self.changes.valid() || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageChannels {
        ManageChannels
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let content = json!([input.channel, input.changes.content()]);
        let request = Request::new(&input.request_id, "updated", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        let Some(stored) = manager.find(ctx, &input.channel) else {
            return Ok(Err(Failure::NotFound));
        };
        let mut changed = stored.clone();
        if let Err(refusal) = input.changes.apply(&mut changed) {
            return Ok(Err(refusal));
        }
        // As an announcement channel, only these members can post in it.
        if stored.kind == "announcement"
            && changed.kind == "text"
            && manager.bits(ctx, stored) & roles::MANAGE_MESSAGES == 0
        {
            return Ok(Err(Failure::Denied));
        }
        if changed == *stored {
            return Ok(Ok(unchanged(&input.channel, false)));
        }
        let mut channels = manager.ordered();
        for channel in &mut channels {
            if channel.id == changed.id {
                channel.clone_from(&changed);
            }
        }
        request.save(ctx, &manager, &input.channel, channels)
    }
}

impl MemberCommand for MoveChannel {
    type Input = Self;
    type Policy = ManageChannels;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        let ids = [
            Some(&self.channel),
            self.from.parent.as_ref(),
            self.from.after.as_ref(),
            self.to.parent.as_ref(),
            self.to.after.as_ref(),
        ];
        if ids.into_iter().flatten().any(|id| !valid_id(id))
            || self.to.after.as_ref() == Some(&self.channel)
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageChannels {
        ManageChannels
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let place = |place: &Place| json!([place.parent, place.after]);
        let content = json!([input.channel, place(&input.from), place(&input.to)]);
        let request = Request::new(&input.request_id, "moved", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        let Some(stored) = manager.find(ctx, &input.channel) else {
            return Ok(Err(Failure::NotFound));
        };
        if stored.kind == "category" && input.to.parent.is_some() {
            return Ok(Err(Failure::Invalid));
        }
        let now = Place {
            parent: stored.parent_id.clone(),
            after: manager.above(ctx, stored),
        };
        if now == input.to {
            return Ok(Ok(unchanged(&input.channel, false)));
        }
        if now != input.from {
            return Ok(Err(Failure::Conflict));
        }
        let parent = match &input.to.parent {
            None => None,
            // It may stay in a category about which the member has no say.
            Some(id) if stored.parent_id.as_ref() == Some(id) => manager.listed(ctx, id),
            Some(id) => match manager.find(ctx, id) {
                Some(parent) if parent.kind == "category" => Some(parent),
                _ => return Ok(Err(Failure::Conflict)),
            },
        };
        let mut channels = manager.ordered();
        let mut moved = stored.clone();
        if moved.parent_id != input.to.parent {
            let kept = effective(&manager.config, stored)?;
            rehome(&mut moved, parent, kept);
        }
        channels.retain(|channel| channel.id != moved.id);
        let at = match &input.to.after {
            Some(after) => {
                // The neighbour must still be there, and visible.
                let above = manager.listed(ctx, after).map(|above| above.id.as_str());
                let at = channels.iter().position(|channel| {
                    Some(channel.id.as_str()) == above && together(channel, &moved)
                });
                let Some(at) = at else {
                    return Ok(Err(Failure::Conflict));
                };
                at + 1
            }
            None => channels
                .iter()
                .position(|channel| together(channel, &moved))
                .unwrap_or_else(|| end_of(&channels, &moved)),
        };
        channels.insert(at, moved);
        request.save(ctx, &manager, &input.channel, channels)
    }
}

impl MemberCommand for DeleteChannel {
    type Input = Self;
    type Policy = ManageChannels;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        // Several features rely on this one.
        if !valid_id(&self.channel) || self.channel == "general" || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageChannels {
        ManageChannels
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let content = json!([input.channel, input.name]);
        let request = Request::new(&input.request_id, "deleted", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        let Some(stored) = manager.find(ctx, &input.channel) else {
            return Ok(Err(Failure::NotFound));
        };
        if stored.name != input.name {
            return Ok(Err(Failure::Conflict));
        }
        let mut channels = manager.ordered();
        for channel in &mut channels {
            // Its channels stay, and so does who can see them.
            if channel.parent_id.as_ref() == Some(&input.channel) {
                let kept = effective(&manager.config, channel)?;
                rehome(channel, None, kept);
            }
        }
        channels.retain(|channel| channel.id != input.channel);
        request.save(ctx, &manager, &input.channel, channels)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn overwrite(id: &str, deny: u64) -> Overwrite {
        Overwrite {
            kind: "role".into(),
            id: id.into(),
            generation: None,
            allow: 0,
            deny,
        }
    }

    fn channel(id: &str, kind: &str, parent: Option<&str>, mode: &str) -> Channel {
        Channel {
            id: id.into(),
            name: id.into(),
            kind: kind.into(),
            parent_id: parent.map(Into::into),
            position: 0,
            topic: None,
            slowmode_seconds: 0,
            permissions_mode: mode.into(),
            overwrites: vec![],
            forum: None,
        }
    }

    #[test]
    fn a_channel_keeps_its_permissions_wherever_it_goes() {
        let private = vec![overwrite("everyone", 1024), overwrite("staff", 0)];
        let mut same = channel("same", "category", None, "custom");
        same.overwrites = private.iter().rev().cloned().collect();
        let open = channel("open", "category", None, "custom");
        for (mode, parent, synced) in [
            ("category", None, false),
            ("category", Some(&open), false),
            ("category", Some(&same), true),
            ("custom", Some(&same), false),
        ] {
            let mut moved = channel("x", "text", Some("old"), mode);
            rehome(&mut moved, parent, private.clone());
            assert_eq!(moved.parent_id.as_deref(), parent.map(|p| p.id.as_str()));
            assert_eq!(moved.permissions_mode == "category", synced);
            let config = Config {
                revision: 0,
                roles: vec![],
                assignments: vec![],
                channels: vec![same.clone(), open.clone()],
            };
            assert!(same_overwrites(
                &effective(&config, &moved).unwrap(),
                &private
            ));
        }
    }

    #[test]
    fn a_new_channel_comes_last_in_its_category() {
        let channels = [
            channel("loose", "text", None, "custom"),
            channel("a", "category", None, "custom"),
            channel("b", "category", None, "custom"),
            channel("in-a", "text", Some("a"), "custom"),
        ];
        let end = |kind, parent| end_of(&channels, &channel("new", kind, parent, "custom"));
        assert_eq!(end("text", None), 1);
        assert_eq!(end("text", Some("a")), 4);
        assert_eq!(end("voice", Some("b")), 3);
        assert_eq!(end("category", None), 3);
        assert_eq!(end_of(&channels[1..], &channels[0]), 0);
    }

    #[test]
    fn an_edit_applies_only_to_the_value_that_was_seen() {
        for (stored, saved) in [("old", true), ("new", true), ("other", false)] {
            let mut value = stored.to_owned();
            assert_eq!(apply(&mut value, &"old".into(), &"new".into()), saved);
            assert_eq!(value, if saved { "new" } else { "other" });
        }
    }
}
