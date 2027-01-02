//! What moderators did, for people to read, as in Discord's audit log.
//!
//! The receipts in `audit` answer repeated requests and are kept. These entries
//! are written beside them, in the transaction of the action, and go after 45
//! days. An entry never holds message text, an invite code or a file name.
//! Whoever holds `VIEW_AUDIT_LOG` sees every entry, as in Discord also those
//! about channels that are private. Only what moderators do in private threads
//! is for those who see the thread. It has a collection of its own, because a
//! worker from before it would show such an entry to everybody.
use super::{
    access::{Access, Policy},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    moderation::duplicate_key,
    pairwise, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    wire_ids::{DISCORD_EPOCH, SHIFT},
    Failure, Reply,
};
use crate::{CompareMiss, Store, StoreError};
use intercord_storage::{admission::Scope, moderation::valid_reason, roles};
use mongodb::{
    bson::{doc, from_document, to_document, Bson, DateTime, Document, RawDocumentBuf},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::num::NonZeroU16;

const LOG: &str = "audit_log";
pub(super) const PRIVATE_LOG: &str = "private_audit_log";
/// As long as Discord keeps its own.
const KEPT_MS: i64 = 45 * 24 * 60 * 60 * 1_000;
/// How many entries past that time one new entry removes.
const REMOVED_AT_ONCE: i64 = 20;
const MAX_LIMIT: usize = 50;
/// How many entries one page looks at to find those that a filter asks for.
const MAX_LOOKED_AT: usize = 500;
/// The gateway reads answers of up to 512 KiB, with the frame around the entries.
const MAX_PAGE_BYTES: usize = 500 * 1024;
const MAX_CHANGES: usize = 25;
const MAX_VALUE_CHARS: usize = 256;
const MAX_ENTRY_BYTES: usize = 8 * 1024;
/// The message of a pin. Discord has it in `options`.
pub(super) const MESSAGE_ID: &str = "message_id";

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<AuditLog>()],
    collections: &[
        optional(LOG, read::audit_log),
        optional(PRIVATE_LOG, read::private_audit_log),
    ],
};

/// What was done, with Discord's number for it.
#[derive(Clone, Copy)]
pub(super) enum Action {
    /// The community's settings, or its owner.
    Community = 1,
    ChannelCreate = 10,
    ChannelUpdate = 11,
    ChannelDelete = 12,
    RuleCreate = 13,
    RuleUpdate = 14,
    RuleDelete = 15,
    ChannelOrder = 16,
    Kick = 20,
    Ban = 22,
    Unban = 23,
    /// A timeout set, changed or removed. Discord calls it a change of the member.
    Member = 24,
    MemberRoles = 25,
    BotAdd = 28,
    RoleCreate = 30,
    RoleUpdate = 31,
    RoleDelete = 32,
    RoleOrder = 33,
    InviteCreate = 40,
    InviteDelete = 42,
    WebhookCreate = 50,
    WebhookUpdate = 51,
    WebhookDelete = 52,
    EmojiCreate = 60,
    EmojiUpdate = 61,
    EmojiDelete = 62,
    MessageDelete = 72,
    MessagePin = 74,
    MessageUnpin = 75,
    /// A bot that got a new token. Discord calls it an integration.
    IntegrationUpdate = 81,
    /// A bot that was removed.
    IntegrationDelete = 82,
    StickerCreate = 90,
    StickerUpdate = 91,
    StickerDelete = 92,
    EventCreate = 100,
    /// Also an event that starts, ends or is cancelled.
    EventUpdate = 101,
    ThreadUpdate = 111,
    AutomodCreate = 140,
    AutomodUpdate = 141,
    AutomodDelete = 142,
    /// A text that was refused. Its target is the author.
    AutomodBlock = 143,
    /// A question of onboarding.
    PromptCreate = 163,
    PromptUpdate = 164,
    PromptDelete = 165,
    OnboardingCreate = 166,
    OnboardingUpdate = 167,
}

fn known_action(number: i64) -> bool {
    matches!(number, 1 | 10..=16 | 20 | 22..=25 | 28 | 30..=33 | 40 | 42 | 50..=52 | 60..=62 | 72 | 74 | 75 | 81 | 82 | 90..=92 | 100 | 101 | 111 | 140..=143 | 163..=167)
}

/// A value in the type that Discord uses for its key.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Scalar {
    Flag(bool),
    Number(i64),
    Text(String),
}

impl From<bool> for Scalar {
    fn from(value: bool) -> Self {
        Self::Flag(value)
    }
}
impl From<i64> for Scalar {
    fn from(value: i64) -> Self {
        Self::Number(value)
    }
}
impl From<String> for Scalar {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}

/// One value before and after. A missing side means that there was none.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Change {
    pub(super) key: String,
    /// The role, channel or member that has the value, if the entry has no target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) id: Option<String>,
    /// The role or member that a channel's rule is for, or the role that a member
    /// got or lost.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) about: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) old: Option<Scalar>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) new: Option<Scalar>,
}

impl Change {
    pub(super) fn new<T: Into<Scalar>>(key: &str, old: Option<T>, new: Option<T>) -> Self {
        Self {
            key: key.to_owned(),
            id: None,
            about: None,
            old: old.map(Into::into),
            new: new.map(Into::into),
        }
    }

    pub(super) fn of(mut self, id: &str) -> Self {
        self.id = Some(id.to_owned());
        self
    }

    pub(super) fn about(mut self, id: &str) -> Self {
        self.about = Some(id.to_owned());
        self
    }
}

/// What an action hands to `Store::log`. One that changed nothing has no entry.
pub(super) struct Entry<'a> {
    pub(super) action: Action,
    /// Nobody, if the host acted by itself.
    pub(super) actor: Option<&'a str>,
    pub(super) target: Option<&'a str>,
    pub(super) channel: Option<&'a str>,
    pub(super) reason: Option<&'a str>,
    pub(super) count: Option<i64>,
    pub(super) changes: Vec<Change>,
}

/// An entry as it is stored.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    #[serde(rename = "_id")]
    id: Document,
    action: i32,
    actor: Option<String>,
    created_at: DateTime,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    changes: Option<Vec<Change>>,
    /// Set if changes or parts of them did not fit.
    #[serde(skip_serializing_if = "Option::is_none")]
    cut: Option<bool>,
}

/// The number of an entry has the layout of Discord's IDs: milliseconds since
/// 2015, then 22 random bits. So it does not tell how many entries there are.
pub(super) fn number(at: DateTime, random: u32) -> Option<i64> {
    let time = at.timestamp_millis().checked_sub(DISCORD_EPOCH)?;
    (0..=i64::MAX >> SHIFT)
        .contains(&time)
        .then_some((time << SHIFT) | i64::from(random >> (32 - SHIFT)))
}

fn key(scope: Scope, entry: impl Into<Bson>) -> Document {
    let mut id = rows::key(scope);
    id.insert("entry", entry);
    id
}

/// The first number that is still shown and kept.
fn oldest() -> i64 {
    number(DateTime::from_millis(super::now() - KEPT_MS), 0).unwrap_or(0)
}

fn size(row: &Document) -> MongoResult<usize> {
    let raw = RawDocumentBuf::from_document(row).map_err(|_| corrupt())?;
    Ok(raw.as_bytes().len())
}

impl Entry<'_> {
    /// Shorten the changes until the entry fits.
    fn row(mut self, scope: Scope, at: DateTime, random: u32) -> MongoResult<Document> {
        let mut cut = self.changes.len() > MAX_CHANGES;
        self.changes.truncate(MAX_CHANGES);
        for change in &mut self.changes {
            for value in [&mut change.old, &mut change.new].into_iter().flatten() {
                if let Scalar::Text(text) = value {
                    if let Some((end, _)) = text.char_indices().nth(MAX_VALUE_CHARS) {
                        text.truncate(end);
                        cut = true;
                    }
                }
            }
        }
        loop {
            let row = Row {
                id: key(scope, number(at, random).ok_or_else(corrupt)?),
                action: self.action as i32,
                actor: self.actor.map(str::to_owned),
                created_at: at,
                target: self.target.map(str::to_owned),
                channel: self.channel.map(str::to_owned),
                reason: self.reason.map(str::to_owned),
                count: self.count,
                changes: (!self.changes.is_empty()).then(|| self.changes.clone()),
                cut: cut.then_some(true),
            };
            let row = to_document(&row).map_err(|_| corrupt())?;
            if size(&row)? <= MAX_ENTRY_BYTES || self.changes.pop().is_none() {
                return Ok(row);
            }
            cut = true;
        }
    }
}

/// For `--verify`: whether this version writes such entries. An error means that
/// the entry cannot be read. Old ones are removed on purpose, so a missing one
/// is no damage.
pub(super) fn known(scope: Scope, stored: &Document) -> MongoResult<bool> {
    let (_, entry) = shown(scope, stored)?;
    Ok(entry["action"].as_i64().is_some_and(known_action))
}

/// The number of a stored entry and what a reader gets. Any action has a place
/// here, so that this version can show what a newer one wrote.
fn shown(scope: Scope, stored: &Document) -> MongoResult<(i64, Value)> {
    let row: Row = from_document(stored.clone()).map_err(|_| corrupt())?;
    // Written again, it must be the same. That refuses other fields and types.
    let same = to_document(&row).map_err(|_| corrupt())?.iter().eq(stored);
    let entry = row.id.get_i64("entry").map_err(|_| corrupt())?;
    let fits = |value: &Option<Scalar>| match value {
        Some(Scalar::Text(text)) => text.chars().count() <= MAX_VALUE_CHARS,
        _ => true,
    };
    let sound = same
        && row.id.iter().eq(&key(scope, entry))
        && number(row.created_at, 0) == Some(entry >> SHIFT << SHIFT)
        && row.action > 0
        && row.actor.as_deref().is_none_or(pairwise)
        && row.target.as_deref().is_none_or(valid_id)
        && row.channel.as_deref().is_none_or(valid_id)
        && row.reason.as_deref().is_none_or(valid_reason)
        && row.count.is_none_or(|count| count > 0)
        && row.changes.as_ref().is_none_or(|changes| {
            (1..=MAX_CHANGES).contains(&changes.len())
                && changes.iter().all(|change| {
                    (1..=64).contains(&change.key.len())
                        && change.id.as_deref().is_none_or(valid_id)
                        && change.about.as_deref().is_none_or(valid_id)
                        && (change.old.is_some() || change.new.is_some())
                        && fits(&change.old)
                        && fits(&change.new)
                })
        })
        && row.cut != Some(false)
        && size(stored)? <= MAX_ENTRY_BYTES;
    if !sound {
        return Err(corrupt());
    }
    let mut value = json!({"id": entry.to_string(), "action": row.action, "actor": row.actor});
    for (field, found) in [
        ("target", row.target.map(Value::from)),
        ("channel", row.channel.map(Value::from)),
        ("reason", row.reason.map(Value::from)),
        ("count", row.count.map(Value::from)),
        ("changes", row.changes.map(|changes| json!(changes))),
        ("cut", row.cut.map(Value::from)),
    ] {
        if let Some(found) = found {
            value[field] = found;
        }
    }
    Ok((entry, value))
}

impl Store<'_> {
    /// Log what a member changed, unless that is nothing.
    pub(super) fn log_changes(
        &self,
        session: &mut ClientSession,
        actor: &str,
        (action, target, changes): (Action, Option<String>, Vec<Change>),
    ) -> MongoResult<()> {
        if changes.is_empty() {
            return Ok(());
        }
        let entry = Entry {
            action,
            actor: Some(actor),
            target: target.as_deref(),
            channel: None,
            reason: None,
            count: None,
            changes,
        };
        self.log(session, entry)
    }

    /// Write the entry of an action that this transaction has carried out, and
    /// remove some that are too old. Never call it for a repeated request.
    pub(super) fn log(&self, session: &mut ClientSession, entry: Entry<'_>) -> MongoResult<()> {
        self.log_in(LOG, session, entry)
    }

    /// The same for what a moderator did in somebody else's private thread, the
    /// target of the entry.
    pub(super) fn log_private(
        &self,
        session: &mut ClientSession,
        actor: &str,
        (channel, thread): (&str, &str),
        changes: Vec<Change>,
    ) -> MongoResult<()> {
        if changes.is_empty() {
            return Ok(());
        }
        let entry = Entry {
            action: Action::ThreadUpdate,
            actor: Some(actor),
            target: Some(thread),
            channel: Some(channel),
            reason: None,
            count: None,
            changes,
        };
        self.log_in(PRIVATE_LOG, session, entry)
    }

    fn log_in(&self, name: &str, session: &mut ClientSession, entry: Entry<'_>) -> MongoResult<()> {
        let mut random = [0; 4];
        getrandom::fill(&mut random).map_err(|_| Error::custom(StoreError::Unavailable))?;
        let row = entry.row(self.scope, DateTime::now(), u32::from_be_bytes(random))?;
        // One that cannot be read would close the log for everybody.
        shown(self.scope, &row)?;
        let log = self.db.collection::<Document>(name);
        log.insert_one(row)
            .session(&mut *session)
            .run()
            .map_err(|error| {
                if duplicate_key(&error) {
                    // The transaction runs again, with other random bits.
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        // Both, because entries of one kind can be rare.
        for name in [LOG, PRIVATE_LOG] {
            self.remove_expired(name, session)?;
        }
        Ok(())
    }

    fn remove_expired(&self, name: &str, session: &mut ClientSession) -> MongoResult<()> {
        let log = self.db.collection::<Document>(name);
        let mut cursor = log
            .find(
                doc! { "_id": { "$gte": rows::key(self.scope), "$lt": key(self.scope, oldest()) } },
            )
            .projection(doc! { "_id": 1 })
            .sort(doc! { "_id": 1 })
            .limit(REMOVED_AT_ONCE)
            .session(&mut *session)
            .run()?;
        let mut old = Vec::new();
        while let Some(row) = cursor.next(&mut *session) {
            old.push(row?.remove("_id").ok_or_else(corrupt)?);
        }
        if !old.is_empty() {
            log.delete_many(doc! { "_id": { "$in": old } })
                .session(session)
                .run()?;
        }
        Ok(())
    }

    /// One page, newest first. `next` is the last entry looked at while there are
    /// more, also if a filter left nothing of this page.
    /// Entries about private threads that the reader does not see are left out by
    /// the query, before the limit and `next`, so nothing shows that they exist.
    fn log_page(&self, ctx: &mut Context<'_>, input: &AuditLog) -> MongoResult<Value> {
        let before = match input.before.as_deref() {
            Some(before) => Bson::Int64(entry_id(before).ok_or_else(corrupt)?),
            None => Bson::MaxKey,
        };
        let filtered = input.actor.is_some() || input.action.is_some();
        let most = if filtered { MAX_LOOKED_AT } else { input.limit };
        let range = doc! { "$gte": key(self.scope, oldest()), "$lt": key(self.scope, before) };
        let views = self.private_views(ctx, &range)?;
        let session = &mut *ctx.session;
        let mut private = Vec::new();
        for mut filter in views {
            filter.insert("_id", range.clone());
            if let Some(actor) = &input.actor {
                filter.insert("actor", actor);
            }
            if let Some(action) = input.action {
                filter.insert("action", i32::from(action.get()));
            }
            let mut cursor = self
                .db
                .collection::<Document>(PRIVATE_LOG)
                .find(filter)
                .sort(doc! { "_id": -1 })
                .limit(input.limit as i64 + 1)
                .session(&mut *session)
                .run()?;
            for row in cursor.iter(session) {
                private.push(shown(self.scope, &row?)?);
            }
        }
        // The newest at the end.
        private.sort_unstable_by_key(|(id, _)| *id);
        let mut cursor = self
            .db
            .collection::<Document>(LOG)
            .find(doc! { "_id": range })
            .sort(doc! { "_id": -1 })
            .limit(most as i64 + 1)
            .session(&mut *session)
            .run()?;
        let mut public = None;
        let (mut entries, mut bytes) = (Vec::new(), 0);
        let (mut looked_at, mut last, mut next) = (0, None, None);
        loop {
            if public.is_none() {
                public = cursor.next(&mut *session).transpose()?;
            }
            let older = |id: i64| private.last().is_some_and(|(newest, _)| id < *newest);
            // Read a public entry only once its turn has come.
            let found = match &public {
                Some(row) if !older(place(row)?) => Err(row),
                _ => match private.pop() {
                    Some(found) => Ok(found),
                    None => break,
                },
            };
            if entries.len() == input.limit || looked_at == most {
                next = last;
                break;
            }
            let (id, entry) = match found {
                Ok(found) => found,
                Err(row) => {
                    let found = shown(self.scope, row)?;
                    public = None;
                    found
                }
            };
            let wanted = input
                .actor
                .as_deref()
                .is_none_or(|actor| entry["actor"] == actor)
                && input
                    .action
                    .is_none_or(|action| entry["action"] == action.get());
            if wanted {
                bytes += entry.to_string().len() + 1;
                if bytes > MAX_PAGE_BYTES {
                    next = last;
                    break;
                }
                entries.push(entry);
            }
            looked_at += 1;
            last = Some(id.to_string());
        }
        Ok(json!({"ok": true, "entries": entries, "next": next}))
    }
}

fn place(row: &Document) -> MongoResult<i64> {
    let key = row.get_document("_id").map_err(|_| corrupt())?;
    key.get_i64("entry").map_err(|_| corrupt())
}

pub(super) fn entry_id(value: &str) -> Option<i64> {
    let id = value.parse::<i64>().ok()?;
    (id > 0 && id.to_string() == value).then_some(id)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AuditLog {
    pub session: Digest,
    /// The `next` of the page before.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub before: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub actor: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub action: Option<NonZeroU16>,
    pub limit: usize,
}

request!(
    AuditLog,
    "audit_log",
    optional: ["before", "actor", "action"],
    example: { "session": "b".repeat(64), "before": "1585000000000000000",
        "actor": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "action": 24, "limit": 50 }
);

pub(super) struct ViewAuditLog;

impl Policy for ViewAuditLog {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let allowed = roles::holds(
            &config,
            (&ctx.actor.member, ctx.actor.revision),
            (&owner, owner_generation),
            roles::VIEW_AUDIT_LOG,
        );
        Ok(if allowed {
            Ok(())
        } else {
            Err(Failure::Denied)
        })
    }
}

impl MemberCommand for AuditLog {
    type Input = Self;
    type Policy = ViewAuditLog;
    /// The page is only a view of that moment.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        let before = self.before.as_deref();
        if !(1..=MAX_LIMIT).contains(&self.limit)
            || before.is_some_and(|before| entry_id(before).is_none())
            || self.actor.as_deref().is_some_and(|actor| !pairwise(actor))
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ViewAuditLog {
        ViewAuditLog
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        Ok(Ok(ctx.store.log_page(ctx, input)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCOPE: Scope<'static> = Scope {
        origin: "https://intercord.test",
        community_id: "community",
    };
    const MOD: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn entry(changes: Vec<Change>) -> Entry<'static> {
        Entry {
            action: Action::Member,
            actor: Some(MOD),
            target: Some("target"),
            channel: Some("general"),
            reason: Some("Spam"),
            count: Some(2),
            changes,
        }
    }

    fn change(key: &str, old: Option<String>, new: Option<String>) -> Change {
        Change::new(key, old, new)
    }

    #[test]
    fn an_entry_is_numbered_by_time_and_22_random_bits() {
        let at = |ms: i64| DateTime::from_millis(DISCORD_EPOCH + ms);
        assert_eq!(number(at(5), 0), Some(5 << 22));
        assert_eq!(number(at(5), u32::MAX), Some((5 << 22) | 0x3f_ffff));
        assert_eq!(number(at(i64::MAX >> 22), u32::MAX), Some(i64::MAX));
        assert_eq!(number(at((i64::MAX >> 22) + 1), 0), None);
        assert_eq!(number(at(-1), 0), None);
        for bad in ["", "0", "-1", "+1", "01", "1.0", "9223372036854775808"] {
            assert_eq!(entry_id(bad), None, "{bad}");
        }
        assert_eq!(entry_id("9223372036854775807"), Some(i64::MAX));
    }

    #[test]
    fn a_large_entry_is_cut_and_says_so() {
        let at = DateTime::now();
        let read = |changes| {
            let row = entry(changes).row(SCOPE, at, 7).unwrap();
            assert!(size(&row).unwrap() <= MAX_ENTRY_BYTES);
            shown(SCOPE, &row).unwrap().1
        };
        let small = read(vec![change("name", Some("a".into()), Some("b".into()))]);
        assert_eq!(
            small["changes"],
            json!([{"key":"name","old":"a","new":"b"}])
        );
        assert!(small.get("cut").is_none());
        assert!(read(vec![]).get("changes").is_none());
        let typed = read(vec![
            Change::new("hoist", Some(false), Some(true)).of("role"),
            Change::new("position", None, Some(3_i64)).about("role"),
        ]);
        assert_eq!(
            typed["changes"],
            json!([{"key":"hoist","id":"role","old":false,"new":true},
                {"key":"position","about":"role","new":3}])
        );

        let long = read(vec![change("topic", None, Some("é".repeat(257)))]);
        assert_eq!(long["changes"][0]["new"], "é".repeat(256));
        assert_eq!(long["cut"], true);
        let many = read(
            (0..26)
                .map(|n| change(&n.to_string(), None, Some("x".into())))
                .collect(),
        );
        assert_eq!(many["changes"].as_array().unwrap().len(), 25);
        assert_eq!(many["cut"], true);
        let wide = "\u{1f980}".repeat(256);
        let heavy = vec![change("topic", Some(wide.clone()), Some(wide)); 25];
        let heavy = read(heavy);
        assert_eq!(heavy["changes"].as_array().unwrap().len(), 3);
        assert_eq!(heavy["cut"], true);
    }

    #[test]
    fn only_an_exact_row_is_shown() {
        let good = || {
            let changes = vec![change("nick", Some("a".into()), None)];
            entry(changes).row(SCOPE, DateTime::now(), 7).unwrap()
        };
        assert!(shown(SCOPE, &good()).is_ok());
        let mut newer = good();
        newer.insert("action", 143);
        newer.insert("actor", Bson::Null);
        assert_eq!(shown(SCOPE, &newer).unwrap().1["actor"], Value::Null);
        for (field, bad) in [
            ("extra", Bson::Boolean(true)),
            ("action", Bson::Int64(24)),
            ("action", Bson::Int32(0)),
            ("actor", "somebody".into()),
            ("createdAt", DateTime::from_millis(DISCORD_EPOCH).into()),
            ("target", "two words".into()),
            ("target", Bson::Null),
            ("channel", "".into()),
            ("reason", "two\nlines".into()),
            ("count", Bson::Int64(0)),
            ("changes", Bson::Array(vec![])),
            ("changes", vec![doc! {"key":"nick"}].into()),
            ("changes", vec![doc! {"key":"nick","old":1}].into()),
            ("changes", vec![doc! {"key":"nick","old":1.5}].into()),
            ("changes", vec![doc! {"key":"nick","old":["a"]}].into()),
            ("changes", vec![doc! {"key":"nick","old":Bson::Null}].into()),
            (
                "changes",
                vec![doc! {"key":"nick","id":"a b","old":"a"}].into(),
            ),
            (
                "changes",
                vec![doc! {"key":"nick","about":"","old":"a"}].into(),
            ),
            ("changes", vec![doc! {"key":"nick","old":"a","x":1}].into()),
            ("cut", Bson::Boolean(false)),
            ("_id", key(SCOPE, 7_i64).into()),
        ] {
            let mut row = good();
            row.insert(field, bad.clone());
            assert!(shown(SCOPE, &row).is_err(), "{field} {bad}");
        }
        let mut row = good();
        row.remove("actor");
        assert!(shown(SCOPE, &row).is_err(), "a missing actor");
        let elsewhere = Scope {
            community_id: "other",
            ..SCOPE
        };
        assert!(shown(elsewhere, &good()).is_err());
    }
}
