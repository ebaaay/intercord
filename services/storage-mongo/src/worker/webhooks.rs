//! Incoming webhooks of text and announcement channels.
//!
//! A webhook lets a program that is no member post in one channel. This part
//! keeps them: `MANAGE_WEBHOOKS` in the channel makes, lists, changes and
//! deletes them, in both channels for a move. Nothing posts with them yet.
//!
//! The worker makes the token and shows it once. Only its digest is stored, so
//! neither the list nor a copy of the database can show it again.
//!
//! As in Discord, a webhook belongs to its channel and not to its maker. It
//! stays when they leave or lose the permission, and goes with the channel. If
//! the channel becomes another kind, it can still be changed, moved or deleted.
use super::{
    access::{Access, Policy},
    audit_changes::{field, Pair},
    audit_log::{Action, Change},
    change_request,
    channel_commands::{apply, Edit, Manager},
    chat::timestamp,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    pairwise, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    Failure, Reply,
};
use crate::{changed, display::displayable, Store, StoreError};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use intercord_storage::{
    admission::Scope,
    roles::{MANAGE_WEBHOOKS, VIEW_CHANNEL},
};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use zeroize::Zeroizing;

pub(super) const EVENT: &str = "webhook_changed";
pub(super) const WEBHOOKS: &str = "webhooks";
/// Webhooks in one channel, as in Discord.
pub(super) const MAX_WEBHOOKS: usize = 15;
const MAX_NAME: usize = 80;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<Webhooks>(),
        member::<WebhookCreate>(),
        member::<WebhookUpdate>(),
        member::<WebhookRenew>(),
        member::<WebhookDelete>(),
    ],
    // Starts empty, and MongoDB creates it with the first webhook.
    collections: &[optional(WEBHOOKS, read::webhooks)],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Webhooks {
    pub session: Digest,
    pub channel: String,
}

request!(
    Webhooks,
    "webhooks",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WebhookCreate {
    pub session: Digest,
    pub channel: String,
    pub name: String,
    pub request_id: String,
}

request!(
    WebhookCreate,
    "webhook_create",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general", "name": "Builds",
        "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Edits {
    #[serde(default, deserialize_with = "optional_non_null")]
    name: Option<Edit<String>>,
    #[serde(default, deserialize_with = "optional_non_null")]
    channel: Option<Edit<String>>,
}

/// Rename a webhook, move it to another channel, or both.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WebhookUpdate {
    pub session: Digest,
    pub webhook: String,
    pub changes: Edits,
    pub request_id: String,
}

request!(
    WebhookUpdate,
    "webhook_update",
    optional: ["changes.name", "changes.channel"],
    example: { "session": "b".repeat(64), "webhook": "webhook-00000000000000000000000000000000",
        "changes": {"name": {"from": "Builds", "to": "Releases"},
            "channel": {"from": "general", "to": "news"}},
        "request_id": "req-1" }
);

/// Replace the token. The old one ends at once.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WebhookRenew {
    pub session: Digest,
    pub webhook: String,
    pub request_id: String,
}

request!(
    WebhookRenew,
    "webhook_renew",
    optional: [],
    example: { "session": "b".repeat(64), "webhook": "webhook-00000000000000000000000000000000",
        "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct WebhookDelete {
    pub session: Digest,
    pub webhook: String,
    pub request_id: String,
}

request!(
    WebhookDelete,
    "webhook_delete",
    optional: [],
    example: { "session": "b".repeat(64), "webhook": "webhook-00000000000000000000000000000000",
        "request_id": "req-1" }
);

/// Whoever holds the permission in at least one channel. Each command also asks
/// for it in its own channel, which it does itself, because an exact retry must
/// not depend on it.
pub(super) struct ManageWebhooks;

impl Policy for ManageWebhooks {
    const ACCESS: Access = Access::Permission;
    type Granted = Manager;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Manager, Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let manager = Manager {
            config: ctx.store.roles(ctx.session)?,
            owner,
            owner_generation,
        };
        let mut channels = manager.config.channels.iter();
        Ok(
            if channels.any(|channel| manages(&manager, ctx, &channel.id)) {
                Ok(manager)
            } else {
                Err(Failure::Denied)
            },
        )
    }
}

/// A channel that is hidden or gone looks the same as one without the
/// permission. The kind does not matter: a channel that became another one keeps
/// its webhooks, and somebody must be able to renew or delete them.
fn manages(manager: &Manager, ctx: &Context<'_>, id: &str) -> bool {
    const NEEDED: u64 = VIEW_CHANNEL | MANAGE_WEBHOOKS;
    let mut channels = manager.config.channels.iter();
    channels.any(|channel| channel.id == id && manager.bits(ctx, channel) & NEEDED == NEEDED)
}

/// Whether the member may put a webhook into this channel, a new one or one
/// from another channel.
fn may_add(manager: &Manager, ctx: &Context<'_>, id: &str) -> bool {
    let mut channels = manager.config.channels.iter();
    channels.any(|channel| {
        channel.id == id && ["text", "announcement"].contains(&channel.kind.as_str())
    }) && manages(manager, ctx, id)
}

/// What a change request can change, and what its receipt repeats.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Version {
    pub(super) channel: String,
    pub(super) name: String,
}

impl Version {
    fn valid(&self) -> bool {
        valid_id(&self.channel) && displayable(&self.name, MAX_NAME)
    }

    fn row(&self) -> Document {
        doc! { "channel": &self.channel, "name": &self.name }
    }

    /// One side of a receipt.
    pub(super) fn from_receipt(row: &Document, side: &str) -> MongoResult<Option<Self>> {
        let row = match row.get(side) {
            Some(Bson::Null) => return Ok(None),
            Some(Bson::Document(row)) => row,
            _ => return Err(corrupt()),
        };
        let text = |field: &str| row.get_str(field).map_err(|_| corrupt());
        let version = Self {
            channel: text("channel")?.to_owned(),
            name: text("name")?.to_owned(),
        };
        if row.len() != 2 || !version.valid() {
            return Err(corrupt());
        }
        Ok(Some(version))
    }

    fn changes(pair: Pair<'_, Self>) -> Vec<Change> {
        [
            field("name", pair, |version| Some(version.name.clone())),
            field("channel_id", pair, |version| Some(version.channel.clone())),
        ]
        .into_iter()
        .flatten()
        .collect()
    }
}

/// A stored webhook without the digest of its token.
pub(super) struct Webhook {
    pub(super) id: String,
    pub(super) version: Version,
    pub(super) creator: String,
    created: DateTime,
}

fn key(scope: Scope, id: &str) -> Document {
    let mut key = rows::key(scope);
    key.insert("webhook", id);
    key
}

pub(super) fn valid_webhook_id(id: &str) -> bool {
    id.strip_prefix("webhook-").is_some_and(|hash| {
        hash.len() == 32 && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

/// A new name, also of a bot. As in Discord, it cannot pass for Discord itself.
pub(super) fn valid_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    displayable(name, MAX_NAME) && !["clyde", "discord"].iter().any(|word| lower.contains(word))
}

/// Made from the request, so that nobody chooses or guesses an ID, and long
/// enough that two never meet.
fn requested_id(scope: Scope, member: &str, request: &str) -> String {
    let seed = json!([
        WEBHOOKS,
        [scope.origin, scope.community_id],
        member,
        request
    ]);
    let hash = hex::encode(Sha256::digest(seed.to_string()));
    format!("webhook-{}", &hash[..32])
}

/// 256 random bits after a prefix, and the digest that is stored in their place.
pub(super) fn fresh_token(prefix: &str) -> MongoResult<(Zeroizing<String>, Binary)> {
    let mut secret = Zeroizing::new([0; 32]);
    getrandom::fill(&mut *secret).map_err(|_| Error::custom(StoreError::Unavailable))?;
    let token = Zeroizing::new(format!("{prefix}{}", URL_SAFE_NO_PAD.encode(*secret)));
    let digest = Binary {
        subtype: BinarySubtype::Generic,
        bytes: Sha256::digest(token.as_bytes()).to_vec(),
    };
    Ok((token, digest))
}

impl Webhook {
    pub(super) fn from_row(scope: Scope, row: &Document) -> MongoResult<Self> {
        let text = |row: &Document, field: &str| {
            let text = row.get_str(field).map_err(|_| corrupt())?;
            Ok::<_, Error>(text.to_owned())
        };
        let stored = row.get_document("_id").map_err(|_| corrupt())?;
        let webhook = Self {
            id: text(stored, "webhook")?,
            version: Version {
                channel: text(row, "channel")?,
                name: text(row, "name")?,
            },
            creator: text(row, "creator")?,
            created: *row.get_datetime("createdAt").map_err(|_| corrupt())?,
        };
        let digest = row.get_binary_generic("digest").map_err(|_| corrupt())?;
        timestamp(webhook.created)?;
        if row.len() != 6
            || !stored.iter().eq(&key(scope, &webhook.id))
            || !valid_webhook_id(&webhook.id)
            || !webhook.version.valid()
            || !pairwise(&webhook.creator)
            || digest.len() != 32
        {
            return Err(corrupt());
        }
        Ok(webhook)
    }

    fn value(&self) -> MongoResult<Value> {
        Ok(json!({
            "id": self.id,
            "channel": self.version.channel,
            "name": self.version.name,
            "creator": self.creator,
            "createdAt": timestamp(self.created)?
        }))
    }
}

impl Store<'_> {
    /// The webhooks of a channel, oldest first. A community has few enough to
    /// look at all of them.
    fn webhooks_in(&self, session: &mut ClientSession, channel: &str) -> MongoResult<Vec<Webhook>> {
        let mut here = rows::of_community(self.scope);
        here.insert("channel", channel);
        let mut cursor = self
            .db
            .collection::<Document>(WEBHOOKS)
            .find(here)
            .session(&mut *session)
            .run()?;
        let mut found = Vec::new();
        while let Some(row) = cursor.next(&mut *session) {
            found.push(Webhook::from_row(self.scope, &row?)?);
        }
        found.sort_by(|a, b| (a.created, &a.id).cmp(&(b.created, &b.id)));
        Ok(found)
    }

    /// Part of every removal of channels.
    pub(super) fn end_webhooks_in(
        &self,
        session: &mut ClientSession,
        channels: &[&str],
    ) -> MongoResult<()> {
        let mut gone = rows::of_community(self.scope);
        gone.insert("channel", doc! { "$in": channels });
        self.db
            .collection::<Document>(WEBHOOKS)
            .delete_many(gone)
            .session(session)
            .run()?;
        Ok(())
    }
}

/// One change, for its receipt.
struct Request<'a>(change_request::Request<'a>);

impl<'a> Request<'a> {
    fn new(id: &'a str, action: &'static str, content: &Value) -> Self {
        Self(change_request::Request::new(id, EVENT, action, content))
    }

    /// The answer to a request that was saved before. It names the webhook and
    /// nothing else about it, since the member may no longer manage it.
    fn completed(&self, ctx: &mut Context<'_>) -> MongoResult<Option<Reply>> {
        self.0.completed(ctx, |row| {
            let id = row.get_str("target").map_err(|_| corrupt())?;
            if row.len() != 10 || !valid_webhook_id(id) {
                return Err(corrupt());
            }
            Ok(answer(id, true, false))
        })
    }

    /// The receipt and the entry in the audit log.
    fn record(
        &self,
        ctx: &mut Context<'_>,
        id: &str,
        (before, after): Pair<'_, Version>,
        (action, changes): (Action, Vec<Change>),
    ) -> MongoResult<()> {
        let side = |version: Option<&Version>| version.map_or(Bson::Null, |v| v.row().into());
        self.0.record(
            ctx,
            doc! { "target": id, "before": side(before), "after": side(after) },
        )?;
        let found = (action, Some(id.to_owned()), changes);
        ctx.store.log_changes(ctx.session, &ctx.actor.member, found)
    }
}

fn answer(id: &str, retry: bool, changed: bool) -> Value {
    json!({"ok": true, "webhook": id, "retry": retry, "changed": changed})
}

/// The token is null in the answer to a repeated request. It was in the first
/// answer, and if that was lost, only a new token helps.
pub(super) fn with_token(mut answer: Value, token: Option<&str>) -> Value {
    answer["token"] = json!(token);
    answer
}

/// A webhook that the member may manage. Any other looks the same as none.
fn managed(ctx: &mut Context<'_>, manager: &Manager, id: &str) -> MongoResult<Option<Webhook>> {
    let row = ctx
        .store
        .read(ctx.session, WEBHOOKS, key(ctx.store.scope, id))?;
    let webhook = row
        .map(|row| Webhook::from_row(ctx.store.scope, &row))
        .transpose()?;
    Ok(webhook.filter(|webhook| manages(manager, ctx, &webhook.version.channel)))
}

fn set(ctx: &mut Context<'_>, id: &str, fields: Document) -> MongoResult<()> {
    changed(
        ctx.store
            .db
            .collection::<Document>(WEBHOOKS)
            .update_one(
                doc! { "_id": key(ctx.store.scope, id) },
                doc! { "$set": fields },
            )
            .session(&mut *ctx.session)
            .run()?,
    )
}

impl MemberCommand for Webhooks {
    type Input = Self;
    type Policy = ManageWebhooks;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageWebhooks {
        ManageWebhooks
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        if !manages(&manager, ctx, &input.channel) {
            return Ok(Err(Failure::Denied));
        }
        let webhooks = ctx.store.webhooks_in(ctx.session, &input.channel)?;
        let webhooks = webhooks.iter().map(Webhook::value);
        let webhooks = webhooks.collect::<MongoResult<Vec<_>>>()?;
        Ok(Ok(json!({"ok": true, "webhooks": webhooks})))
    }
}

impl MemberCommand for WebhookCreate {
    type Input = Self;
    type Policy = ManageWebhooks;
    // The token outlives the check, but making one writes the shared counter,
    // which an open kick or change of roles also writes.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) || !valid_name(&self.name) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageWebhooks {
        ManageWebhooks
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let content = json!([input.channel, input.name]);
        let request = Request::new(&input.request_id, "created", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply.map(|reply| with_token(reply, None)));
        }
        if !may_add(&manager, ctx, &input.channel) {
            return Ok(Err(Failure::Denied));
        }
        if ctx.store.webhooks_in(ctx.session, &input.channel)?.len() >= MAX_WEBHOOKS {
            return Ok(Err(Failure::TooMany));
        }
        if let Err(failure) = request.0.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        ctx.store.departure_fence(ctx.session)?;
        let id = requested_id(ctx.store.scope, &ctx.actor.member, &input.request_id);
        let version = Version {
            channel: input.channel.clone(),
            name: input.name.clone(),
        };
        let (token, digest) = fresh_token("")?;
        ctx.store
            .db
            .collection::<Document>(WEBHOOKS)
            .insert_one(doc! {
                "_id": key(ctx.store.scope, &id),
                "channel": &version.channel,
                "name": &version.name,
                "digest": digest,
                "creator": &ctx.actor.member,
                "createdAt": DateTime::now(),
            })
            .session(&mut *ctx.session)
            .run()?;
        let pair = (None, Some(&version));
        let entry = (Action::WebhookCreate, Version::changes(pair));
        request.record(ctx, &id, pair, entry)?;
        Ok(Ok(with_token(answer(&id, false, true), Some(&token))))
    }
}

impl MemberCommand for WebhookUpdate {
    type Input = Self;
    type Policy = ManageWebhooks;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        let Edits { name, channel } = &self.changes;
        if !valid_webhook_id(&self.webhook)
            || name.is_none() && channel.is_none()
            || name.as_ref().is_some_and(|name| !valid_name(&name.to))
            || channel
                .as_ref()
                .is_some_and(|channel| !valid_id(&channel.from) || !valid_id(&channel.to))
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageWebhooks {
        ManageWebhooks
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let Edits { name, channel } = &input.changes;
        let content = json!([
            input.webhook,
            name.as_ref().map(|edit| [&edit.from, &edit.to]),
            channel.as_ref().map(|edit| [&edit.from, &edit.to])
        ]);
        let request = Request::new(&input.request_id, "updated", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        let Some(Webhook { id, version, .. }) = managed(ctx, &manager, &input.webhook)? else {
            return Ok(Err(Failure::NotFound));
        };
        // Moving needs the permission in both channels.
        if channel
            .as_ref()
            .is_some_and(|edit| edit.to != version.channel && !may_add(&manager, ctx, &edit.to))
        {
            return Ok(Err(Failure::Denied));
        }
        let mut next = version.clone();
        let mut current = true;
        if let Some(edit) = name {
            current &= apply(&mut next.name, &edit.from, &edit.to);
        }
        if let Some(edit) = channel {
            current &= apply(&mut next.channel, &edit.from, &edit.to);
        }
        if !current {
            return Ok(Err(Failure::Conflict));
        }
        if next == version {
            return Ok(Ok(answer(&id, false, false)));
        }
        if next.channel != version.channel
            && ctx.store.webhooks_in(ctx.session, &next.channel)?.len() >= MAX_WEBHOOKS
        {
            return Ok(Err(Failure::TooMany));
        }
        if let Err(failure) = request.0.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        ctx.store.departure_fence(ctx.session)?;
        set(ctx, &id, next.row())?;
        let pair = (Some(&version), Some(&next));
        let entry = (Action::WebhookUpdate, Version::changes(pair));
        request.record(ctx, &id, pair, entry)?;
        Ok(Ok(answer(&id, false, true)))
    }
}

impl MemberCommand for WebhookRenew {
    type Input = Self;
    type Policy = ManageWebhooks;
    // As for a new webhook.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_webhook_id(&self.webhook) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageWebhooks {
        ManageWebhooks
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let request = Request::new(&input.request_id, "renewed", &json!([input.webhook]));
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply.map(|reply| with_token(reply, None)));
        }
        let Some(Webhook { id, version, .. }) = managed(ctx, &manager, &input.webhook)? else {
            return Ok(Err(Failure::NotFound));
        };
        if let Err(failure) = request.0.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        ctx.store.departure_fence(ctx.session)?;
        let (token, digest) = fresh_token("")?;
        set(ctx, &id, doc! { "digest": digest })?;
        // The log says that there is a new token, and nothing about it.
        let renewed = vec![Change::new("token_renewed", None, Some(true))];
        let pair = (Some(&version), Some(&version));
        request.record(ctx, &id, pair, (Action::WebhookUpdate, renewed))?;
        Ok(Ok(with_token(answer(&id, false, true), Some(&token))))
    }
}

impl MemberCommand for WebhookDelete {
    type Input = Self;
    type Policy = ManageWebhooks;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_webhook_id(&self.webhook) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageWebhooks {
        ManageWebhooks
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let request = Request::new(&input.request_id, "deleted", &json!([input.webhook]));
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        let Some(Webhook { id, version, .. }) = managed(ctx, &manager, &input.webhook)? else {
            return Ok(Err(Failure::NotFound));
        };
        if let Err(failure) = request.0.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        ctx.store.departure_fence(ctx.session)?;
        let gone = ctx
            .store
            .db
            .collection::<Document>(WEBHOOKS)
            .delete_one(doc! { "_id": key(ctx.store.scope, &id) })
            .session(&mut *ctx.session)
            .run()?;
        if gone.deleted_count != 1 {
            return Err(Error::custom(StoreError::Unavailable));
        }
        let pair = (Some(&version), None);
        let entry = (Action::WebhookDelete, Version::changes(pair));
        request.record(ctx, &id, pair, entry)?;
        Ok(Ok(answer(&id, false, true)))
    }
}
