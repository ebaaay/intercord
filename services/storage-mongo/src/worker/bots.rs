//! Bots: members that are programs, each with a token in place of a person.
//!
//! The owner makes, lists and removes them. A bot is a member like any other, so
//! its name, roles, kicks and bans need nothing of their own. Its row here says
//! that it is one and what it may do at most. Nothing changes that row, and it
//! stays when the bot goes, as the member's own row does.
//!
//! The worker makes the token and shows it once. Only its digest is stored, in
//! `bot_tokens`. No backup holds that collection, so a restored backup brings
//! back no token, also none that was replaced or whose bot was removed since.
use super::{
    access::OwnerOnly,
    audit_log::{Action, Change},
    change_request::Request,
    chat::{exact_key, timestamp},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    grants::{Grant, Key},
    pairwise,
    profiles::Profile,
    rows,
    schema::{optional, Collection},
    valid_id,
    verify::survey::read,
    webhooks::{fresh_token, valid_name, with_token},
    wire::{request, Digest},
    wire_ids::person,
    Failure, Reply, MAX_MEMBERS,
};
use crate::{classify, Snapshot, Store, StoreError};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use intercord_storage::{
    admission::{Member, Membership, Method, Request as Admission, Scope},
    roles::{READ_MESSAGE_HISTORY, SEND_MESSAGES, VIEW_CHANNEL},
};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, DateTime, Document},
    error::{Error, Result as MongoResult},
    options::ReadConcern,
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub(super) const EVENT: &str = "bot_changed";
pub(super) const BOTS: &str = "bots";
pub(super) const TOKENS: &str = "bot_tokens";
/// At the same time in one community.
pub(super) const MAX_BOTS: usize = 5;
const MAX_CHANNELS: usize = 10;
/// A bot is never admitted a second time. A new one is another member.
pub(super) const GENERATION: i64 = 1;
/// All that a bot can be given.
const MOST: u64 = VIEW_CHANNEL | READ_MESSAGE_HISTORY | SEND_MESSAGES;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<Bots>(),
        member::<BotCreate>(),
        member::<BotRenew>(),
        member::<BotDelete>(),
    ],
    // Both start empty, and MongoDB creates them with the first bot.
    collections: &[
        optional(BOTS, read::bots),
        Collection {
            saved: false,
            ..optional(TOKENS, read::bot_tokens)
        },
    ],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Bots {
    pub session: Digest,
}

request!(
    Bots,
    "bots",
    optional: [],
    example: { "session": "b".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BotCreate {
    pub session: Digest,
    pub name: String,
    /// The most that it may do, whatever its roles say.
    pub permissions: String,
    /// The only channels that exist for it.
    pub channels: Vec<String>,
    pub request_id: String,
}

request!(
    BotCreate,
    "bot_create",
    optional: [],
    example: { "session": "b".repeat(64), "name": "Dice", "permissions": "68608",
        "channels": ["general"], "request_id": "req-1" }
);

/// Replace the token. The old one ends at once.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BotRenew {
    pub session: Digest,
    pub bot: String,
    pub request_id: String,
}

request!(
    BotRenew,
    "bot_renew",
    optional: [],
    example: { "session": "b".repeat(64), "bot": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BotDelete {
    pub session: Digest,
    pub bot: String,
    pub request_id: String,
}

request!(
    BotDelete,
    "bot_delete",
    optional: [],
    example: { "session": "b".repeat(64), "bot": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "request_id": "req-1" }
);

/// A stored bot. It is one for as long as its messages are there.
pub(super) struct Bot {
    pub(super) member: String,
    pub(super) name: String,
    pub(super) permissions: u64,
    pub(super) channels: Vec<String>,
    pub(super) creator: String,
    created: DateTime,
}

fn valid_permissions(permissions: u64) -> bool {
    permissions & VIEW_CHANNEL != 0 && permissions & !MOST == 0
}

fn valid_channels(channels: &[String]) -> bool {
    (1..=MAX_CHANNELS).contains(&channels.len())
        && channels.iter().all(|channel| valid_id(channel))
        && channels.iter().collect::<BTreeSet<_>>().len() == channels.len()
}

/// The one spelling of a number of permissions.
fn permissions(raw: &str) -> Option<u64> {
    let number = raw.parse::<u64>().ok()?;
    (number.to_string() == raw && valid_permissions(number)).then_some(number)
}

fn key(scope: Scope, id: &str) -> Document {
    rows::member_key(Member { scope, id })
}

/// The ID that Discord's routes show. No person can have it, see wire_ids.rs.
fn wire_id(scope: Scope, member: &str) -> MongoResult<String> {
    let bot = person(scope, member, None, None);
    bot["id"].as_str().map(str::to_owned).ok_or_else(corrupt)
}

/// A member ID that nobody else has: those of people come from their sign-in.
fn fresh_member() -> MongoResult<String> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| Error::custom(StoreError::Unavailable))?;
    Ok(format!("m_{}", URL_SAFE_NO_PAD.encode(random)))
}

impl Bot {
    pub(super) fn from_row(scope: Scope, row: &Document) -> MongoResult<Self> {
        let text = |row: &Document, field: &str| {
            let text = row.get_str(field).map_err(|_| corrupt())?;
            Ok::<_, Error>(text.to_owned())
        };
        let channels = row.get_array("channels").map_err(|_| corrupt())?;
        let channels = channels
            .iter()
            .map(|channel| channel.as_str().map(str::to_owned).ok_or_else(corrupt));
        let bot = Self {
            member: text(row.get_document("_id").map_err(|_| corrupt())?, "member")?,
            name: text(row, "name")?,
            permissions: row.get_i64("permissions").map_err(|_| corrupt())? as u64,
            channels: channels.collect::<MongoResult<_>>()?,
            creator: text(row, "creator")?,
            created: *row.get_datetime("createdAt").map_err(|_| corrupt())?,
        };
        exact_key(row, key(scope, &bot.member))?;
        timestamp(bot.created)?;
        if row.len() != 6
            || !pairwise(&bot.member)
            || !pairwise(&bot.creator)
            || !valid_name(&bot.name)
            || !Profile::of_bot(&bot.name).valid()
            || !valid_permissions(bot.permissions)
            || !valid_channels(&bot.channels)
        {
            return Err(corrupt());
        }
        Ok(bot)
    }

    fn row(&self, scope: Scope) -> Document {
        doc! {
            "_id": key(scope, &self.member), "name": &self.name,
            "permissions": self.permissions as i64, "channels": &self.channels,
            "creator": &self.creator, "createdAt": self.created,
        }
    }

    /// What the request that made it asked for.
    pub(super) fn content(&self) -> Value {
        json!([self.name, self.permissions.to_string(), self.channels])
    }

    /// A channel that is gone is left out, and its ID is never used again.
    fn value(&self, scope: Scope, exists: impl Fn(&str) -> bool) -> MongoResult<Value> {
        let channels = self.channels.iter().filter(|channel| exists(channel));
        Ok(json!({
            "bot": self.member,
            "id": wire_id(scope, &self.member)?,
            "name": self.name,
            "permissions": self.permissions.to_string(),
            "channels": channels.collect::<Vec<_>>(),
            "creator": self.creator,
            "createdAt": timestamp(self.created)?
        }))
    }
}

/// Whose token it is, and its digest.
pub(super) fn token(scope: Scope, row: &Document) -> MongoResult<(String, Key)> {
    let id = row.get_document("_id").map_err(|_| corrupt())?;
    let member = id.get_str("member").map_err(|_| corrupt())?;
    let digest = row.get_binary_generic("digest").map_err(|_| corrupt())?;
    exact_key(row, key(scope, member))?;
    if row.len() != 2 || !pairwise(member) {
        return Err(corrupt());
    }
    let digest = digest.as_slice().try_into().map_err(|_| corrupt())?;
    Ok((member.to_owned(), digest))
}

impl Store<'_> {
    /// The bot that presents this token. Its copy can be out of date by the time
    /// it is used, so every command asks again with `bot_with`.
    pub(super) fn bot_of(&self, presented: &Key) -> Result<Grant, Failure> {
        self.still_wanted().map_err(classify)?;
        let mut ours = rows::of_community(self.scope);
        let digest = Binary {
            subtype: BinarySubtype::Generic,
            bytes: presented.to_vec(),
        };
        ours.insert("digest", digest);
        let rows = self.db.collection::<Document>(TOKENS);
        // Only what a crash cannot take back, as for a person's sign-in.
        let found = rows
            .find_one(ours)
            .read_concern(ReadConcern::majority())
            .run()
            .map_err(classify)?;
        let row = found.ok_or(Failure::Unauthorized)?;
        let (bot, digest) = token(self.scope, &row).map_err(classify)?;
        if digest != *presented {
            return Err(Failure::Unavailable);
        }
        Ok(Grant::of_bot(bot, digest))
    }

    /// What the bot may do at most, if this is its token now. The caller has
    /// found it to be a member.
    pub(super) fn bot_with(
        &self,
        session: &mut ClientSession,
        bot: Member<'_>,
        presented: &Key,
    ) -> MongoResult<Option<Bot>> {
        let Some(row) = self.read(session, TOKENS, rows::member_key(bot))? else {
            return Ok(None);
        };
        if token(self.scope, &row)?.1 != *presented {
            return Ok(None);
        }
        let row = self.read(session, BOTS, rows::member_key(bot))?;
        Bot::from_row(self.scope, &row.ok_or_else(corrupt)?).map(Some)
    }

    /// Every bot that is a member now, oldest first.
    fn bots(&self, session: &mut ClientSession) -> MongoResult<Vec<Bot>> {
        let rows = self.db.collection::<Document>(BOTS);
        let ours = rows::of_community(self.scope);
        let mut cursor = rows.find(ours).session(&mut *session).run()?;
        let found = cursor.iter(session);
        let mut bots = found
            .map(|row| Bot::from_row(self.scope, &row?))
            .collect::<MongoResult<Vec<_>>>()?;
        let members = bots.iter().map(|bot| bot.member.clone()).collect();
        let active = self.active_among(session, &members)?;
        bots.retain(|bot| active.contains(&bot.member));
        bots.sort_by(|a, b| (a.created, &a.member).cmp(&(b.created, &b.member)));
        Ok(bots)
    }

    /// Admit a bot as a new member. The same write counts it as a join, so a
    /// person who joins meanwhile makes this start over.
    fn admit_bot(&self, session: &mut ClientSession, bot: &Bot) -> MongoResult<()> {
        let member = Member {
            scope: self.scope,
            id: &bot.member,
        };
        let stored = self
            .read(session, "policies", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let (policy, joins) = rows::policy(self.scope, &stored).map_err(Error::custom)?;
        let receipt = Admission {
            member,
            previous_generation: GENERATION - 1,
            method: Method::Direct,
        };
        let newcomer = Snapshot {
            policy,
            direct: stored.get_bool("direct") == Ok(true),
            owner_invite: rows::owner_invite(&stored).map_err(Error::custom)?,
            joins,
            membership: Membership::Inactive {
                member,
                generation: GENERATION - 1,
            },
            persisted: false,
            discord_id: None,
            timeout: None,
        };
        self.commit(session, newcomer, receipt, GENERATION, None)?;
        // The questions for new members are for people.
        self.forget_answers(session, member)?;
        // This also writes the counter that every kick and new owner writes.
        let profile = Profile::of_bot(&bot.name);
        self.keep_profile(session, member, GENERATION, Some(&profile))?;
        let rows = self.db.collection::<Document>(BOTS);
        rows.insert_one(bot.row(self.scope))
            .session(session)
            .run()?;
        Ok(())
    }

    /// Whether this member is or was a bot.
    pub(super) fn is_bot(&self, session: &mut ClientSession, id: &str) -> MongoResult<bool> {
        let row = self.read(session, BOTS, key(self.scope, id))?;
        Ok(row.is_some())
    }

    /// Which of these members are or were bots. Only a gateway that asks is told:
    /// an older one refuses a person with the field `bot`.
    pub(super) fn bots_among<'a>(
        &self,
        session: &mut ClientSession,
        members: impl Iterator<Item = &'a str>,
    ) -> MongoResult<BTreeSet<String>> {
        let keys: Vec<_> = members.map(|id| key(self.scope, id)).collect();
        if keys.is_empty() {
            return Ok(BTreeSet::new());
        }
        let rows = self.db.collection::<Document>(BOTS);
        let found = rows.find(doc! { "_id": { "$in": keys } });
        let mut cursor = found.session(&mut *session).run()?;
        let bots = cursor.iter(session);
        bots.map(|row| Ok(Bot::from_row(self.scope, &row?)?.member))
            .collect()
    }

    /// Make the only token of a bot, in place of an earlier one.
    fn give_token(&self, session: &mut ClientSession, bot: &str) -> MongoResult<String> {
        let (token, digest) = fresh_token(&format!("icb1.{}.", wire_id(self.scope, bot)?))?;
        let id = key(self.scope, bot);
        self.db
            .collection::<Document>(TOKENS)
            .replace_one(doc! { "_id": &id }, doc! { "_id": &id, "digest": digest })
            .upsert(true)
            .session(session)
            .run()?;
        Ok(token.to_string())
    }

    /// Part of every departure.
    pub(super) fn end_bot_token(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(TOKENS)
            .delete_one(doc! { "_id": rows::member_key(member) })
            .session(session)
            .run()?;
        Ok(())
    }
}

fn answer(scope: Scope, bot: &str, retry: bool) -> MongoResult<Value> {
    Ok(
        json!({"ok": true, "bot": bot, "id": wire_id(scope, bot)?, "retry": retry,
        "changed": !retry}),
    )
}

/// The answer to a request that was saved before.
fn completed(request: &Request<'_>, ctx: &mut Context<'_>) -> MongoResult<Option<Reply>> {
    let scope = ctx.store.scope;
    request.completed(ctx, |row| {
        let bot = row.get_str("target").map_err(|_| corrupt())?;
        if row.len() != 8 || !pairwise(bot) {
            return Err(corrupt());
        }
        answer(scope, bot, true)
    })
}

/// The receipt and the entry in the audit log.
fn record(
    request: &Request<'_>,
    ctx: &mut Context<'_>,
    bot: &str,
    (action, changes): (Action, Vec<Change>),
) -> MongoResult<()> {
    request.record(ctx, doc! { "target": bot })?;
    let found = (action, Some(bot.to_owned()), changes);
    ctx.store.log_changes(ctx.session, &ctx.actor.member, found)
}

/// A bot that is a member now.
fn active(ctx: &mut Context<'_>, id: &str) -> MongoResult<Option<Bot>> {
    let Some(row) = ctx
        .store
        .read(ctx.session, BOTS, key(ctx.store.scope, id))?
    else {
        return Ok(None);
    };
    let bot = Bot::from_row(ctx.store.scope, &row)?;
    let here = ctx.active_generation(id)? == Some(GENERATION);
    Ok(here.then_some(bot))
}

impl MemberCommand for Bots {
    type Input = Self;
    type Policy = OwnerOnly;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> OwnerOnly {
        OwnerOnly
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let config = ctx.store.roles(ctx.session)?;
        let exists = |id: &str| config.channels.iter().any(|channel| channel.id == id);
        let bots = ctx.store.bots(ctx.session)?;
        let bots = bots.iter().map(|bot| bot.value(ctx.store.scope, exists));
        let bots = bots.collect::<MongoResult<Vec<_>>>()?;
        Ok(Ok(json!({"ok": true, "bots": bots})))
    }
}

impl MemberCommand for BotCreate {
    type Input = (Self, u64);
    type Policy = OwnerOnly;
    // The token outlives the check, but making one writes the shared counter,
    // which an open change of the owner also writes.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self::Input), Failure> {
        let permissions = permissions(&self.permissions).ok_or(Failure::Invalid)?;
        if !valid_name(&self.name)
            || !Profile::of_bot(&self.name).valid()
            || !valid_channels(&self.channels)
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, (self, permissions)))
    }

    fn policy(_: &Self::Input) -> OwnerOnly {
        OwnerOnly
    }

    fn run(
        (input, permissions): &Self::Input,
        ctx: &mut Context<'_>,
        (): (),
    ) -> MongoResult<Reply> {
        let bot = Bot {
            member: fresh_member()?,
            name: input.name.clone(),
            permissions: *permissions,
            channels: input.channels.clone(),
            creator: ctx.actor.member.clone(),
            created: DateTime::now(),
        };
        let request = Request::new(&input.request_id, EVENT, "created", &bot.content());
        if let Some(reply) = completed(&request, ctx)? {
            return Ok(reply.map(|reply| with_token(reply, None)));
        }
        let config = ctx.store.roles(ctx.session)?;
        let text = |id: &String| {
            let mut channels = config.channels.iter();
            channels.any(|channel| channel.id == *id && channel.kind == "text")
        };
        if !bot.channels.iter().all(text) {
            return Ok(Err(Failure::NotFound));
        }
        if ctx.store.bots(ctx.session)?.len() >= MAX_BOTS
            || ctx.store.member_count(ctx.session)? >= MAX_MEMBERS
        {
            return Ok(Err(Failure::TooMany));
        }
        if let Err(failure) = request.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        ctx.store.admit_bot(ctx.session, &bot)?;
        let token = ctx.store.give_token(ctx.session, &bot.member)?;
        let mut changes = vec![
            Change::new("name", None, Some(bot.name.clone())),
            Change::new("permissions", None, Some(permissions.to_string())),
        ];
        let channels = bot.channels.iter();
        changes.extend(channels.map(|id| Change::new("channel_id", None, Some(id.clone()))));
        record(&request, ctx, &bot.member, (Action::BotAdd, changes))?;
        let made = answer(ctx.store.scope, &bot.member, false)?;
        Ok(Ok(with_token(made, Some(&token))))
    }
}

impl MemberCommand for BotRenew {
    type Input = Self;
    type Policy = OwnerOnly;
    // As for a new bot.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.bot) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> OwnerOnly {
        OwnerOnly
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let request = Request::new(&input.request_id, EVENT, "renewed", &json!([input.bot]));
        if let Some(reply) = completed(&request, ctx)? {
            return Ok(reply.map(|reply| with_token(reply, None)));
        }
        if active(ctx, &input.bot)?.is_none() {
            return Ok(Err(Failure::NotFound));
        }
        if let Err(failure) = request.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        // A message that the bot sends with the old token writes the same counter.
        ctx.store.departure_fence(ctx.session)?;
        let token = ctx.store.give_token(ctx.session, &input.bot)?;
        // The log says that there is a new token, and nothing about it.
        let renewed = vec![Change::new("token_renewed", None, Some(true))];
        record(
            &request,
            ctx,
            &input.bot,
            (Action::IntegrationUpdate, renewed),
        )?;
        let made = answer(ctx.store.scope, &input.bot, false)?;
        Ok(Ok(with_token(made, Some(&token))))
    }
}

impl MemberCommand for BotDelete {
    type Input = Self;
    type Policy = OwnerOnly;
    const NEEDS_SETTLED: bool = false;
    // A bot has no seat in a call.
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.bot) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> OwnerOnly {
        OwnerOnly
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let request = Request::new(&input.request_id, EVENT, "deleted", &json!([input.bot]));
        if let Some(reply) = completed(&request, ctx)? {
            return Ok(reply);
        }
        let Some(bot) = active(ctx, &input.bot)? else {
            return Ok(Err(Failure::NotFound));
        };
        if let Err(failure) = request.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        let member = Member {
            scope: ctx.store.scope,
            id: &bot.member,
        };
        ctx.store.depart(ctx.session, member, GENERATION, "left")?;
        let changes = vec![Change::new("name", Some(bot.name), None)];
        let entry = (Action::IntegrationDelete, changes);
        record(&request, ctx, &input.bot, entry)?;
        Ok(Ok(answer(ctx.store.scope, &input.bot, false)?))
    }
}
