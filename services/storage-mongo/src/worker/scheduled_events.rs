//! Scheduled events in a voice channel or at another place, as in Discord.
//!
//! `CREATE_EVENTS` makes events and changes one's own, and `MANAGE_EVENTS`
//! changes everybody's. For an event in a voice channel the right counts in that
//! channel, and only members who see the channel see the event.
//!
//! `scheduled_events` has one row for each event that is scheduled or active,
//! with the members who are interested. An event that ends loses its row, and its
//! receipts in `audit` stay. So the rows of a community are few, and one short
//! key range holds them all.
//!
//! Each change by an organizer raises `revision` by one, and interest does not. A
//! reminder keeps the revision and the start that it was made for. If the event
//! has another revision now, its start decides whether the reminder is outdated,
//! and if the event is gone, it always is.
use super::{
    access::{Access, AnyMember, Policy},
    audit_changes::{field, Pair},
    audit_log::{Action, Change},
    catalog::listed,
    change_request::{self, Request},
    chat::timestamp,
    community_settings::nullable,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    grants::Grant,
    now, pairwise, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    ClientSession, DateTime, Document, Failure, MongoResult, Reply, Store, MAX_GENERATION,
    MAX_MEMBERS,
};
use crate::{
    changed,
    display::{displayable, MAX_NAME},
};
use intercord_storage::{
    admission::Scope,
    roles::{self, Channel, Config},
};
use mongodb::bson::{doc, from_document, to_bson, to_document, Bson};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use std::collections::BTreeSet;

const EVENTS: &str = "scheduled_events";
pub(super) const EVENT: &str = "scheduled_event_changed";
/// Scheduled and active events in one community.
pub(super) const MAX_EVENTS: usize = 100;
const MAX_DESCRIPTION: usize = 1_000;
const MAX_LOCATION: usize = 100;
/// Five years have at least one leap day.
const MAX_AHEAD_MS: i64 = (5 * 365 + 1) * 24 * 60 * 60 * 1_000;
/// Members in one answer about who is interested.
const PAGE: usize = 100;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<EventCreate>(),
        member::<EventUpdate>(),
        member::<Events>(),
        member::<EventInterest>(),
        member::<EventMembers>(),
    ],
    // Starts empty, and MongoDB creates it with the first event.
    collections: &[optional(EVENTS, read::scheduled_events)],
};

/// With Discord's numbers.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Scheduled = 1,
    Active = 2,
    Completed = 3,
    Cancelled = 4,
}

impl Status {
    fn live(self) -> bool {
        matches!(self, Self::Scheduled | Self::Active)
    }

    /// Whether an event may go on with this status. The only steps are those
    /// that Discord has.
    fn may_become(self, next: Self) -> bool {
        self == next
            || matches!(
                (self, next),
                (Self::Scheduled, Self::Active | Self::Cancelled) | (Self::Active, Self::Completed)
            )
    }
}

/// What an organizer decides about an event. Times are Unix milliseconds.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Details {
    name: String,
    #[serde(deserialize_with = "nullable")]
    description: Option<String>,
    start: i64,
    #[serde(deserialize_with = "nullable")]
    end: Option<i64>,
    /// The voice channel, or null for an event at another place.
    #[serde(deserialize_with = "nullable")]
    channel: Option<String>,
    /// The other place, or null. Such an event needs an end.
    #[serde(deserialize_with = "nullable")]
    location: Option<String>,
}

impl Details {
    /// Everything but whether the times are still to come.
    fn valid(&self) -> bool {
        let place = match (&self.channel, &self.location) {
            (Some(channel), None) => valid_id(channel),
            (None, Some(location)) => displayable(location, MAX_LOCATION) && self.end.is_some(),
            _ => false,
        };
        let time = |ms| timestamp(DateTime::from_millis(ms)).is_ok();
        place
            && displayable(&self.name, MAX_NAME)
            // The only text here that can have several lines.
            && self
                .description
                .as_ref()
                .is_none_or(|text| displayable(&text.replace('\n', " "), MAX_DESCRIPTION))
            && time(self.start)
            && self.end.is_none_or(|end| end > self.start && time(end))
    }

    fn starts_in_time(&self, now: i64) -> bool {
        self.start > now && self.start - now <= MAX_AHEAD_MS
    }
}

/// A row of `scheduled_events`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Event {
    #[serde(rename = "_id")]
    key: Document,
    pub(super) revision: i64,
    status: Status,
    pub(super) creator: String,
    details: Details,
    pub(super) interested: BTreeSet<String>,
}

fn key(scope: Scope, id: &str) -> Document {
    let mut key = rows::key(scope);
    key.insert("event", id);
    key
}

/// For the worker and for `--verify`.
pub(super) fn stored(scope: Scope, row: &Document) -> MongoResult<Event> {
    let event: Event = from_document(row.clone()).map_err(|_| corrupt())?;
    // Written again, it must be the same. That refuses other types and orders.
    let same = to_document(&event).map_err(|_| corrupt())?.iter().eq(row);
    let id = event.key.get_str("event").map_err(|_| corrupt())?;
    if !same
        || !valid_id(id)
        || !event.key.iter().eq(&key(scope, id))
        || !(1..=MAX_GENERATION).contains(&event.revision)
        || !event.status.live()
        || !event.details.valid()
        || !pairwise(&event.creator)
        || event.interested.len() > MAX_MEMBERS as usize
        || !event.interested.iter().all(|member| pairwise(member))
    {
        return Err(corrupt());
    }
    Ok(event)
}

impl Event {
    pub(super) fn id(&self) -> &str {
        self.key.get_str("event").unwrap_or_default()
    }

    pub(super) fn channel(&self) -> Option<&str> {
        self.details.channel.as_deref()
    }

    /// For `--verify`: what the receipt of the last change says that was asked.
    pub(super) fn intent(&self) -> String {
        match self.revision - 1 {
            0 => change_request::intent("created", &json!(self.details)),
            seen => {
                let asked = update_content(self.id(), seen, self.status, &self.details);
                change_request::intent("updated", &asked)
            }
        }
    }

    fn changes(pair: Pair<'_, Self>) -> Vec<Change> {
        let time = |ms| timestamp(DateTime::from_millis(ms)).ok();
        [
            field("name", pair, |event| Some(event.details.name.clone())),
            field("description", pair, |event| {
                event.details.description.clone()
            }),
            field("scheduled_start_time", pair, |event| {
                time(event.details.start)
            }),
            field("scheduled_end_time", pair, |event| {
                event.details.end.and_then(time)
            }),
            field("entity_type", pair, |event| {
                Some(if event.details.channel.is_some() {
                    2
                } else {
                    3_i64
                })
            }),
            field("channel_id", pair, |event| event.details.channel.clone()),
            field("location", pair, |event| event.details.location.clone()),
            field("status", pair, |event| Some(event.status as i64)),
        ]
        .into_iter()
        .flatten()
        .collect()
    }

    /// `active` are the members of now: a worker from before events leaves the
    /// interest of a member who goes.
    fn value(&self, reader: &str, active: &BTreeSet<String>) -> Value {
        let mut value = json!(self.details);
        value["id"] = json!(self.id());
        value["revision"] = json!(self.revision);
        value["status"] = json!(self.status);
        value["creator"] = json!(self.creator);
        value["interested"] = json!(self.interested.intersection(active).count());
        value["me"] = json!(self.interested.contains(reader));
        value
    }
}

fn update_content(id: &str, seen: i64, status: Status, details: &Details) -> Value {
    json!([id, seen, status, details])
}

/// What the receipt of a change says.
pub(super) struct Receipt {
    pub(super) event: String,
    pub(super) revision: i64,
    /// Whether the event went on after it.
    pub(super) live: bool,
    pub(super) channel: Option<String>,
}

pub(super) fn receipt(row: &Document) -> MongoResult<Receipt> {
    let event = row.get_str("target").map_err(|_| corrupt())?;
    let revision = row.get_i64("revision").map_err(|_| corrupt())?;
    let status: Status = mongodb::bson::from_bson(row.get("status").cloned().unwrap_or(Bson::Null))
        .map_err(|_| corrupt())?;
    let channel = match row.get("place") {
        Some(Bson::Null) => None,
        Some(Bson::String(channel)) if valid_id(channel) => Some(channel.clone()),
        _ => return Err(corrupt()),
    };
    let action = if revision == 1 { "created" } else { "updated" };
    if row.len() != 11
        || !valid_id(event)
        || !(1..=MAX_GENERATION).contains(&revision)
        || row.get_str("action") != Ok(action)
        || (revision == 1 && status != Status::Scheduled)
    {
        return Err(corrupt());
    }
    Ok(Receipt {
        event: event.to_owned(),
        revision,
        live: status.live(),
        channel,
    })
}

fn saved(event: &str, revision: i64, retry: bool) -> Value {
    json!({"ok": true, "event": event, "revision": revision, "retry": retry})
}

/// The answer to a request that was carried out before.
fn repeated(row: &Document) -> MongoResult<Value> {
    let receipt = receipt(row)?;
    Ok(saved(&receipt.event, receipt.revision, true))
}

/// What decides who sees and changes an event.
pub(super) struct Rights {
    config: Config,
    owner: String,
    owner_generation: i64,
}

impl Rights {
    fn read(ctx: &mut Context<'_>) -> MongoResult<Self> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        Ok(Self {
            config: ctx.roles()?,
            owner,
            owner_generation,
        })
    }

    fn voice(&self) -> impl Iterator<Item = &Channel> {
        let channels = self.config.channels.iter();
        channels.filter(|channel| channel.kind == "voice")
    }

    /// Everybody sees an event outside of a channel.
    fn sees(&self, actor: &Grant, channel: Option<&str>) -> bool {
        channel.is_none_or(|id| {
            self.voice().any(|channel| {
                channel.id == id && listed(&self.config, actor, &self.owner, channel)
            })
        })
    }

    /// As in Discord, an event in a voice channel also needs the rights to see
    /// and join it.
    fn may(&self, actor: &Grant, channel: Option<&str>, permission: u64) -> bool {
        let member = (actor.member.as_str(), actor.revision);
        let Some(channel) = channel else {
            let owner = (self.owner.as_str(), self.owner_generation);
            return roles::holds(&self.config, member, owner, permission);
        };
        let needed = roles::VIEW_CHANNEL | roles::CONNECT | permission;
        roles::channel_bits(&self.config, Some(member), Some(&self.owner), channel)
            .is_ok_and(|bits| bits & needed == needed)
    }

    fn may_change(&self, actor: &Grant, creator: &str, channel: Option<&str>) -> bool {
        self.may(actor, channel, roles::MANAGE_EVENTS)
            || creator == actor.member && self.may(actor, channel, roles::CREATE_EVENTS)
    }
}

/// Holds one of the two rights somewhere. The command itself looks at the place
/// of the event, because an exact retry must not depend on it.
pub(super) struct Organizers;

impl Policy for Organizers {
    const ACCESS: Access = Access::Permission;
    type Granted = Rights;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Rights, Failure>> {
        let rights = Rights::read(ctx)?;
        let places = rights.voice().map(|channel| Some(channel.id.as_str()));
        let allowed = places.chain([None]).any(|place| {
            [roles::CREATE_EVENTS, roles::MANAGE_EVENTS]
                .into_iter()
                .any(|permission| rights.may(ctx.actor, place, permission))
        });
        Ok(if allowed {
            Ok(rights)
        } else {
            Err(Failure::Denied)
        })
    }
}

impl Store<'_> {
    fn events(&self, session: &mut ClientSession) -> MongoResult<Vec<Event>> {
        let mut cursor = self
            .db
            .collection::<Document>(EVENTS)
            .find(rows::of_community(self.scope))
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        rows.map(|row| stored(self.scope, &row?)).collect()
    }

    /// An event that the member sees. Another one is as unknown as none.
    fn visible_event(
        &self,
        session: &mut ClientSession,
        (rights, actor): (&Rights, &Grant),
        id: &str,
    ) -> MongoResult<Option<Event>> {
        let Some(row) = self.read(session, EVENTS, key(self.scope, id))? else {
            return Ok(None);
        };
        let event = stored(self.scope, &row)?;
        Ok(rights.sees(actor, event.channel()).then_some(event))
    }

    /// Everything that can take a right away moves this row too, and so does
    /// every other write here. One of them runs again and sees the other.
    fn event_fence(&self, session: &mut ClientSession) -> MongoResult<()> {
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! {"next":1_i64})
    }

    fn replace_event(
        &self,
        session: &mut ClientSession,
        seen: i64,
        event: &Event,
    ) -> MongoResult<()> {
        let row = to_document(event).map_err(|_| corrupt())?;
        changed(
            self.db
                .collection::<Document>(EVENTS)
                .replace_one(doc! {"_id":&event.key, "revision":seen}, row)
                .session(session)
                .run()?,
        )
    }

    /// Part of every departure, and of joining again, because an older worker
    /// leaves the interest. The events that the member made stay.
    pub(crate) fn forget_interest(
        &self,
        session: &mut ClientSession,
        member: &str,
    ) -> MongoResult<()> {
        let mut theirs = rows::of_community(self.scope);
        theirs.insert("interested", member);
        self.db
            .collection::<Document>(EVENTS)
            .update_many(theirs, doc! {"$pull":{"interested":member}})
            .session(session)
            .run()?;
        Ok(())
    }

    /// Part of every change of the channels: an event goes with its channel.
    pub(super) fn drop_events_without_channel(
        &self,
        session: &mut ClientSession,
        channels: &[Channel],
    ) -> MongoResult<()> {
        let there = channels.iter().map(|channel| Bson::from(&channel.id));
        let there: Vec<_> = there.chain([Bson::Null]).collect();
        let mut gone = rows::of_community(self.scope);
        gone.insert("details.channel", doc! {"$nin":there});
        self.db
            .collection::<Document>(EVENTS)
            .delete_many(gone)
            .session(session)
            .run()?;
        Ok(())
    }

    /// Whether a voice channel with an event in it gets another type. Nobody could
    /// see or cancel the event then.
    pub(super) fn event_loses_voice(
        &self,
        session: &mut ClientSession,
        current: &Config,
        next: &Config,
    ) -> MongoResult<bool> {
        let changed = |old: &&Channel| {
            let mut channels = next.channels.iter();
            old.kind == "voice" && channels.any(|new| new.id == old.id && new.kind != "voice")
        };
        let channels = current.channels.iter().filter(changed);
        let channels: BTreeSet<_> = channels.map(|channel| channel.id.as_str()).collect();
        if channels.is_empty() {
            return Ok(false);
        }
        let events = self.events(session)?;
        let mut places = events.iter().filter_map(Event::channel);
        Ok(places.any(|id| channels.contains(id)))
    }

    fn active_set(&self, session: &mut ClientSession) -> MongoResult<BTreeSet<String>> {
        Ok(self.active_members(session)?.into_iter().collect())
    }
}

/// Write the receipt of a change and its entry in the audit log.
fn record(
    ctx: &mut Context<'_>,
    request: &Request<'_>,
    before: Option<&Event>,
    after: &Event,
) -> MongoResult<Reply> {
    let status = to_bson(&after.status).map_err(|_| corrupt())?;
    request.record(
        ctx,
        doc! {
            "target": after.id(), "revision": after.revision, "status": status,
            "place": after.details.channel.clone(),
        },
    )?;
    let action = match before {
        None => Action::EventCreate,
        Some(_) => Action::EventUpdate,
    };
    let changes = Event::changes((before, Some(after)));
    let found = (action, Some(after.id().to_owned()), changes);
    ctx.store
        .log_changes(ctx.session, &ctx.actor.member, found)?;
    Ok(Ok(saved(after.id(), after.revision, false)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventCreate {
    session: Digest,
    details: Details,
    request_id: String,
}

request!(
    EventCreate,
    "event_create",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "details": {
        "name": "Game night", "description": "Bring a friend.", "start": 1_800_000_000_000_i64,
        "end": 1_800_003_600_000_i64, "channel": null, "location": "Town hall" } }
);

impl MemberCommand for EventCreate {
    type Input = Self;
    type Policy = Organizers;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !self.details.valid() || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> Organizers {
        Organizers
    }

    fn run(input: &Self, ctx: &mut Context<'_>, rights: Rights) -> MongoResult<Reply> {
        let (store, details) = (ctx.store, &input.details);
        let request = Request::new(&input.request_id, EVENT, "created", &json!(details));
        if let Some(reply) = request.completed(ctx, repeated)? {
            return Ok(reply);
        }
        let channel = details.channel.as_deref();
        if !rights.sees(ctx.actor, channel) {
            return Ok(Err(Failure::NotFound));
        }
        if !rights.may(ctx.actor, channel, roles::CREATE_EVENTS) {
            return Ok(Err(Failure::Denied));
        }
        if !details.starts_in_time(now()) {
            return Ok(Err(Failure::Invalid));
        }
        // A worker from before events leaves those of a channel that it deletes.
        // Those that it hid with another type count, because they can come back.
        let there = |event: &&Event| {
            let mut channels = rights.config.channels.iter();
            let place = event.channel();
            place.is_none_or(|id| channels.any(|channel| channel.id == id))
        };
        if store.events(ctx.session)?.iter().filter(there).count() >= MAX_EVENTS {
            return Ok(Err(Failure::TooMany));
        }
        if let Err(failure) = request.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        store.event_fence(ctx.session)?;
        // Made from the request, so that nobody chooses an ID.
        let scope = (store.scope.origin, store.scope.community_id);
        let seed = json!([scope, ctx.actor.member, input.request_id]).to_string();
        let id = format!("e-{}", &hex::encode(Sha256::digest(seed))[..32]);
        let event = Event {
            key: key(store.scope, &id),
            revision: 1,
            status: Status::Scheduled,
            creator: ctx.actor.member.clone(),
            details: details.clone(),
            interested: BTreeSet::new(),
        };
        store
            .db
            .collection::<Document>(EVENTS)
            .insert_one(to_document(&event).map_err(|_| corrupt())?)
            .session(&mut *ctx.session)
            .run()?;
        record(ctx, &request, None, &event)
    }
}

/// Everything about the event as it should be, in place of what was read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventUpdate {
    session: Digest,
    event: String,
    /// The revision that the event was read at.
    revision: i64,
    status: Status,
    details: Details,
    request_id: String,
}

request!(
    EventUpdate,
    "event_update",
    optional: [],
    example: { "session": "b".repeat(64), "event": "e-00000000000000000000000000000000",
        "revision": 1, "status": "active", "request_id": "req-1", "details": {
        "name": "Game night", "description": null, "start": 1_800_000_000_000_i64,
        "end": null, "channel": "voice", "location": null } }
);

impl MemberCommand for EventUpdate {
    type Input = Self;
    type Policy = Organizers;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.event)
            || !(1..MAX_GENERATION).contains(&self.revision)
            || !self.details.valid()
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> Organizers {
        Organizers
    }

    fn run(input: &Self, ctx: &mut Context<'_>, rights: Rights) -> MongoResult<Reply> {
        let (store, actor, details) = (ctx.store, ctx.actor, &input.details);
        let content = update_content(&input.event, input.revision, input.status, details);
        let request = Request::new(&input.request_id, EVENT, "updated", &content);
        if let Some(reply) = request.completed(ctx, repeated)? {
            return Ok(reply);
        }
        let Some(before) = store.visible_event(ctx.session, (&rights, actor), &input.event)? else {
            return Ok(Err(Failure::NotFound));
        };
        // Moving an event needs the right at both places.
        let places = [before.channel(), details.channel.as_deref()];
        if !rights.sees(actor, places[1]) {
            return Ok(Err(Failure::NotFound));
        }
        if !places
            .iter()
            .all(|place| rights.may_change(actor, &before.creator, *place))
        {
            return Ok(Err(Failure::Denied));
        }
        if before.revision != input.revision {
            return Ok(Err(Failure::Conflict));
        }
        if before.status == input.status && before.details == *details {
            return Ok(Ok(saved(&input.event, before.revision, false)));
        }
        let now = now();
        let moved = before.details.start != details.start;
        let late = before.details.end != details.end && details.end.is_some_and(|end| end <= now);
        if !before.status.may_become(input.status)
            || moved && (before.status == Status::Active || !details.starts_in_time(now))
            || late
        {
            return Ok(Err(Failure::Invalid));
        }
        if let Err(failure) = request.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        store.event_fence(ctx.session)?;
        let after = Event {
            revision: before.revision + 1,
            status: input.status,
            details: details.clone(),
            ..before.clone()
        };
        if after.status.live() {
            store.replace_event(ctx.session, before.revision, &after)?;
        } else {
            store
                .db
                .collection::<Document>(EVENTS)
                .delete_one(doc! {"_id":&after.key})
                .session(&mut *ctx.session)
                .run()?;
        }
        record(ctx, &request, Some(&before), &after)
    }
}

/// The scheduled and active events that the member sees, the next one first.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Events {
    session: Digest,
}

request!(Events, "events", optional: [], example: { "session": "b".repeat(64) });

fn events_reply(mut events: Vec<Event>, reader: &str, active: &BTreeSet<String>) -> Value {
    events.sort_by(|one, other| {
        (one.details.start, one.id()).cmp(&(other.details.start, other.id()))
    });
    let events: Vec<_> = events
        .iter()
        .map(|event| event.value(reader, active))
        .collect();
    json!({"ok": true, "events": events})
}

impl MemberCommand for Events {
    type Input = ();
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, ()), Failure> {
        Ok((self.session, ()))
    }

    fn policy((): &()) -> AnyMember {
        AnyMember
    }

    fn run((): &(), ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let rights = Rights::read(ctx)?;
        let mut events = ctx.store.events(ctx.session)?;
        events.retain(|event| rights.sees(ctx.actor, event.channel()));
        let active = ctx.store.active_set(ctx.session)?;
        Ok(Ok(events_reply(events, &ctx.actor.member, &active)))
    }
}

/// Say whether the member is interested.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventInterest {
    session: Digest,
    event: String,
    interested: bool,
}

request!(
    EventInterest,
    "event_interest",
    optional: [],
    example: { "session": "b".repeat(64), "event": "e-00000000000000000000000000000000",
        "interested": true }
);

impl MemberCommand for EventInterest {
    type Input = Self;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.event) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let rights = Rights::read(ctx)?;
        let (store, actor) = (ctx.store, ctx.actor);
        let Some(mut event) = store.visible_event(ctx.session, (&rights, actor), &input.event)?
        else {
            return Ok(Err(Failure::NotFound));
        };
        if event.interested.contains(&actor.member) == input.interested {
            // This retry may be seeing the change made by the same request.
            let changed = store.commit_was_unclear();
            return Ok(Ok(json!({"ok":true, "changed":changed})));
        }
        if let Some(limit) = store.spend_reaction(ctx.session, &actor.member, DateTime::now())? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        store.event_fence(ctx.session)?;
        if input.interested {
            event.interested.insert(actor.member.clone());
        } else {
            event.interested.remove(&actor.member);
        }
        store.replace_event(ctx.session, event.revision, &event)?;
        Ok(Ok(json!({"ok":true, "changed":true})))
    }
}

/// The interested members, in the order of their IDs.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventMembers {
    session: Digest,
    event: String,
    /// The last member of the page before.
    #[serde(default, deserialize_with = "optional_non_null")]
    after: Option<String>,
}

request!(
    EventMembers,
    "event_members",
    optional: ["after"],
    example: { "session": "b".repeat(64), "event": "e-00000000000000000000000000000000",
        "after": format!("m_{}", "a".repeat(43)) }
);

impl MemberCommand for EventMembers {
    type Input = Self;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.event) || self.after.as_deref().is_some_and(|id| !pairwise(id)) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let rights = Rights::read(ctx)?;
        let seen = (&rights, ctx.actor);
        let Some(event) = ctx.store.visible_event(ctx.session, seen, &input.event)? else {
            return Ok(Err(Failure::NotFound));
        };
        let active = ctx.store.active_set(ctx.session)?;
        let mut members: Vec<_> = event
            .interested
            .intersection(&active)
            .filter(|member| input.after.as_ref().is_none_or(|after| *member > after))
            .take(PAGE + 1)
            .collect();
        let more = members.len() > PAGE;
        members.truncate(PAGE);
        Ok(Ok(json!({"ok":true, "members":members, "more":more})))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOUR: i64 = 3_600_000;
    const START: i64 = 1_800_000_000_000;

    fn outside() -> Value {
        json!({"name":"Party","description":null,"start":START,"end":START + HOUR,
            "channel":null,"location":"Park"})
    }

    #[test]
    fn details_have_one_place_and_times_in_order() {
        let accepted = |changes: Value| {
            let mut details = outside();
            for (field, value) in changes.as_object().unwrap() {
                details[field] = value.clone();
            }
            serde_json::from_value::<Details>(details).is_ok_and(|details| details.valid())
        };
        for good in [
            json!({}),
            json!({"name":"x".repeat(100),"location":"x".repeat(100)}),
            json!({"description":"\u{4e2d}".repeat(1_000)}),
            json!({"description":"Two\nlines"}),
            json!({"channel":"voice","location":null}),
            json!({"channel":"voice","location":null,"end":null}),
            json!({"end":START + 1}),
        ] {
            assert!(accepted(good.clone()), "{good}");
        }
        for bad in [
            json!({"name":""}),
            json!({"name":" Party"}),
            json!({"name":"x".repeat(101)}),
            json!({"name":"Two\nlines"}),
            json!({"name":null}),
            json!({"description":""}),
            json!({"description":"x".repeat(1_001)}),
            json!({"description":"\nText"}),
            json!({"description":"a\tb"}),
            json!({"description":"a\u{202e}b"}),
            json!({"location":"x".repeat(101)}),
            json!({"location":"Two\nlines"}),
            json!({"location":""}),
            json!({"location":null}),
            json!({"channel":"voice"}),
            json!({"channel":"a b","location":null}),
            json!({"end":null}),
            json!({"end":START}),
            json!({"end":START - 1}),
            json!({"end":i64::MAX}),
            json!({"start":-1}),
            json!({"start":1.5}),
            json!({"start":"2027-01-15T08:00:00.000Z"}),
            json!({"start":null}),
            json!({"image":null}),
        ] {
            assert!(!accepted(bad.clone()), "{bad}");
        }
    }

    #[test]
    fn a_start_is_to_come_and_at_most_five_years_away() {
        let details: Details = serde_json::from_value(outside()).unwrap();
        for (now, accepted) in [
            (START - 1, true),
            (START, false),
            (START + 1, false),
            (START - MAX_AHEAD_MS, true),
            (START - MAX_AHEAD_MS - 1, false),
        ] {
            assert_eq!(details.starts_in_time(now), accepted, "{now}");
        }
    }

    #[test]
    fn only_these_steps_lead_to_another_status() {
        use Status::{Active, Cancelled, Completed, Scheduled};
        let every = [Scheduled, Active, Completed, Cancelled];
        let steps: Vec<_> = every
            .into_iter()
            .flat_map(|from| every.map(|to| (from, to)))
            .filter(|(from, to)| from != to && from.may_become(*to))
            .collect();
        assert_eq!(
            steps,
            [
                (Scheduled, Active),
                (Scheduled, Cancelled),
                (Active, Completed)
            ]
        );
    }

    /// The gateway reads answers of up to 512 KiB.
    #[test]
    fn the_largest_answer_stays_below_the_limit() {
        let scope = Scope {
            origin: "https://intercord.test",
            community_id: "community",
        };
        let wide = |length: usize| "\u{4e2d}".repeat(length);
        let member = |n: usize| format!("m_{n:0>43}");
        let everyone: BTreeSet<_> = (0..MAX_MEMBERS as usize).map(member).collect();
        let event = |n: usize| Event {
            key: key(scope, &format!("e-{n:0>32}")),
            revision: MAX_GENERATION,
            status: Status::Scheduled,
            creator: member(0),
            details: Details {
                name: wide(MAX_NAME),
                description: Some(wide(MAX_DESCRIPTION)),
                start: START,
                end: Some(START + HOUR),
                channel: None,
                location: Some(wide(MAX_LOCATION)),
            },
            interested: everyone.clone(),
        };
        let row = to_document(&event(1)).unwrap();
        assert_eq!(stored(scope, &row).unwrap().interested, everyone);
        let events = (0..MAX_EVENTS).map(event).collect();
        let reply = events_reply(events, &member(0), &everyone);
        assert_eq!(reply["events"][99]["interested"], MAX_MEMBERS);
        assert!(reply.to_string().len() < 500 * 1024);
    }
}
