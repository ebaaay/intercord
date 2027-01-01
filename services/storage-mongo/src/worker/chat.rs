//! One channel. The message, durable nonce receipt, and sequence number commit
//! together. A retry never advances the counter. `message_actions.rs` edits and
//! deletes messages, and a deleted one keeps its sequence number for good.
use super::{
    attachment, changed, corrupt, mentions, message_embeds,
    message_reactions::Reaction,
    message_stickers::{stored_text, Sent},
    pairwise, polls, rows, ClientSession, DateTime, Document, Failure, Layout, Member, Membership,
    MongoResult, Reply, Store, MAX_MEMBERS,
};
use mongodb::bson::{doc, Bson};
use serde::{de::Error as _, Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    sync::atomic::Ordering::Relaxed,
};
use time::OffsetDateTime;

pub(super) const PAGE: i64 = 50;
pub(super) const MAX_CONTENT_CHARS: usize = 2_000;
pub(super) const BURST_WRITES: u64 = 10;
pub(super) const BURST_MS: i64 = 10_000;

/// Why a write was refused, and how long until the same write would pass.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct RateLimit {
    pub(super) wait_ms: i64,
    pub(super) slowmode: bool,
}

/// `burst` is the time of the tenth newest write in the burst window, and
/// `last` of the newest write under slowmode. The longer wait counts. A write
/// stamped ahead of this clock never makes a wait longer than its limit, so the
/// wait can then be too short, and the next refusal names the rest.
pub(super) fn rate_limit(
    burst: Option<i64>,
    last: Option<i64>,
    slowmode_seconds: u32,
    now: i64,
) -> Option<RateLimit> {
    let wait = |at: Option<i64>, length: i64| {
        at.map_or(0, |at| at.saturating_add(length).saturating_sub(now))
            .clamp(0, length)
    };
    let burst = wait(burst, BURST_MS);
    let slowmode = wait(last, i64::from(slowmode_seconds) * 1_000);
    let wait_ms = burst.max(slowmode);
    (wait_ms > 0).then_some(RateLimit {
        wait_ms,
        slowmode: slowmode >= burst,
    })
}

pub(super) fn valid_content(s: &str) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= MAX_CONTENT_CHARS
        && !s
            .bytes()
            .any(|b| matches!(b, 0..=8 | 11 | 12 | 14..=31 | 127))
}

pub(super) fn valid_post_content(content: &str, has_attachments: bool) -> bool {
    valid_content(content) || (has_attachments && content.is_empty())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Message {
    pub(super) id: String,
    pub(super) author_id: String,
    pub(super) content: String,
    pub(super) created_at: String,
    #[serde(skip)]
    pub(super) created: DateTime,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) edited_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) reply_to: Option<MessageId>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) parent_deleted: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) attachments: Vec<attachment::Reference>,
    /// Only in a page whose reader asked for them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) reactions: Vec<Reaction>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) mentions: Option<mentions::Mentions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) poll: Option<polls::Shown>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) stickers: Vec<Sent>,
    /// The card of its link, as a list like Discord's.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) embeds: Vec<message_embeds::Shown>,
    /// The public thread that started from this message.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) thread: Option<serde_json::Value>,
}

impl Message {
    #[cfg(test)]
    pub(super) fn sample(seq: i64, content: String) -> Self {
        Self {
            id: MessageId(seq).to_string(),
            author_id: format!("m_{seq:a>43}"),
            content,
            created_at: "2026-12-29T00:00:00.000Z".into(),
            created: DateTime::from_millis(1_798_502_400_000),
            edited_at: None,
            reply_to: None,
            parent_deleted: false,
            attachments: Vec::new(),
            reactions: Vec::new(),
            pinned: false,
            mentions: None,
            poll: None,
            stickers: Vec::new(),
            embeds: Vec::new(),
            thread: None,
        }
    }

    pub(super) fn number(&self) -> MongoResult<i64> {
        let digits = self.id.strip_prefix("msg-").ok_or_else(corrupt)?;
        digits.parse().map_err(|_| corrupt())
    }

    /// The shape from before replies and edits. An older gateway refuses a
    /// whole page that has a field it does not know.
    fn plain(self) -> Self {
        Self {
            edited_at: None,
            reply_to: None,
            parent_deleted: false,
            ..self
        }
    }
}

/// A message's number in its channel, written as `msg-7`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct MessageId(pub(super) i64);

impl fmt::Display for MessageId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "msg-{}", self.0)
    }
}

impl Serialize for MessageId {
    fn serialize<S: Serializer>(&self, output: S) -> Result<S::Ok, S::Error> {
        output.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for MessageId {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(input)?;
        raw.strip_prefix("msg-")
            .and_then(|digits| digits.parse().ok())
            .map(Self)
            // One spelling only: no sign, no leading zero.
            .filter(|id| id.0 > 0 && id.to_string() == raw)
            .ok_or_else(|| D::Error::custom("invalid message ID"))
    }
}

/// Where a run of messages starts, and the direction it is read in.
#[derive(Clone, Copy)]
pub(super) enum Start {
    Newest,
    /// Older ones, the newest of them first.
    Before(i64),
    /// Newer ones, the oldest of them first.
    After(i64),
}

#[derive(Clone, Copy)]
pub(super) struct PostRequest<'a> {
    pub(super) channel: &'a str,
    pub(super) author: &'a str,
    pub(super) generation: i64,
    pub(super) nonce: &'a str,
    pub(super) content: &'a str,
    pub(super) attachments: &'a [String],
    /// Whose names stand in place of an empty content.
    pub(super) stickers: &'a [String],
    pub(super) reply_to: Option<MessageId>,
    /// Whether the reply mentions the author it answers. Not a part of the hash:
    /// an older worker could not tell, and a retry gets the first result.
    pub(super) mention_author: bool,
    pub(super) writer: mentions::Writer<'a>,
    /// The poll whose question is the content.
    pub(super) poll: Option<&'a polls::Asked>,
    pub(super) current: bool,
    pub(super) max_files: usize,
    pub(super) slowmode_seconds: u32,
    pub(super) bypass_slowmode: bool,
}

pub(super) fn timestamp(value: DateTime) -> MongoResult<String> {
    let millis = value.timestamp_millis();
    let utc = OffsetDateTime::from_unix_timestamp_nanos(i128::from(millis) * 1_000_000)
        .map_err(|_| corrupt())?;
    if millis < 0 || utc.year() > 9999 {
        return Err(corrupt());
    }
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        utc.year(),
        utc.month() as u8,
        utc.day(),
        utc.hour(),
        utc.minute(),
        utc.second(),
        utc.millisecond()
    ))
}

pub(super) fn bucket(value: DateTime) -> i64 {
    value.timestamp_millis().div_euclid(86_400_000)
}

pub(super) fn field<'a>(doc: &'a Document, name: &str) -> MongoResult<&'a str> {
    doc.get_str(name).map_err(|_| corrupt())
}

/// A tombstone from an older worker has only the time of deletion.
pub(super) fn message_time(row: &Document) -> MongoResult<DateTime> {
    if row.contains_key("deletedAt") {
        let deleted = *row.get_datetime("deletedAt").map_err(|_| corrupt())?;
        match row.len() {
            2 => return Ok(deleted),
            3 => (),
            _ => return Err(corrupt()),
        }
    }
    row.get_datetime("createdAt")
        .copied()
        .map_err(|_| corrupt())
}

fn message_attachments(row: &Document) -> MongoResult<Vec<attachment::Reference>> {
    let Some(value) = row.get("attachments") else {
        return Ok(Vec::new());
    };
    let values = value.as_array().ok_or_else(corrupt)?;
    if values.is_empty() || values.len() > attachment::MAX_REFERENCES {
        return Err(corrupt());
    }
    let mut references: Vec<attachment::Reference> = Vec::with_capacity(values.len());
    for value in values {
        let reference =
            attachment::Reference::from_document(value.as_document().ok_or_else(corrupt)?)?;
        if references.iter().any(|item| item.id == reference.id) {
            return Err(corrupt());
        }
        references.push(reference);
    }
    Ok(references)
}

pub(super) fn post_hash(
    content: &str,
    ids: &[&str],
    reply_to: Option<MessageId>,
) -> MongoResult<String> {
    match reply_to {
        // Preserve receipt hashes for existing text-only messages.
        None if ids.is_empty() => Ok(hex::encode(Sha256::digest(content.as_bytes()))),
        None => tagged_hash(0, &(content, ids)),
        Some(parent) => tagged_hash(1, &(content, ids, parent)),
    }
}

/// The tag separates the kinds of request. Text cannot start with one, because
/// messages never hold these control characters.
pub(super) fn tagged_hash(tag: u8, request: &impl Serialize) -> MongoResult<String> {
    let body = serde_json::to_vec(request).map_err(|_| corrupt())?;
    let mut hasher = Sha256::new();
    hasher.update([tag]);
    hasher.update(body);
    Ok(hex::encode(hasher.finalize()))
}

/// Whether the message was deleted. Its row then has nothing but its times.
pub(super) fn deleted(row: &Document) -> MongoResult<bool> {
    if !row.contains_key("deletedAt") {
        return Ok(false);
    }
    message_time(row).map(|_| true)
}

/// The two counters in a `chat_counters` row. See `counters`.
pub(super) fn counter_values(row: &Document) -> MongoResult<(i64, i64)> {
    let next = row.get_i64("next").map_err(|_| corrupt())?;
    let departures = match row.len() {
        2 => 0,
        3 => row
            .get_i64("departures")
            .ok()
            .filter(|n| (1..i64::MAX).contains(n))
            .ok_or_else(corrupt)?,
        _ => return Err(corrupt()),
    };
    if next < 0 {
        return Err(corrupt());
    }
    Ok((next, departures))
}

pub(super) fn exact_key(row: &Document, key: Document) -> MongoResult<()> {
    if row
        .get_document("_id")
        .is_ok_and(|found| found.iter().eq(&key))
    {
        return Ok(());
    }
    Err(corrupt())
}

impl Store<'_> {
    /// The scope as separate fields. Use this only together with the other fields
    /// of an index that starts with these two. Alone, no index serves it and it
    /// reads every community: use `rows::of_community` for all rows of this one.
    pub(super) fn scope_filter(&self) -> Document {
        doc! {"_id.origin":self.scope.origin, "_id.community":self.scope.community_id}
    }

    pub(super) fn member_count(&self, session: &mut ClientSession) -> MongoResult<u64> {
        self.db
            .collection::<Document>("members")
            .count_documents(rows::of_community(self.scope))
            .limit(MAX_MEMBERS + 1)
            .session(session)
            .run()
    }

    pub(super) fn active_members(&self, session: &mut ClientSession) -> MongoResult<Vec<String>> {
        Ok(self
            .roster(session)?
            .into_iter()
            .filter_map(|(id, active)| active.then_some(id))
            .collect())
    }

    pub(super) fn latest_message_id(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<Option<String>> {
        let latest = self.newest_existing(session, channel)?;
        Ok((latest > 0).then(|| MessageId(latest).to_string()))
    }

    /// The newest message that still exists, or zero. A deleted one is never
    /// unread. Each deletion moves the write fence, so a value may be kept
    /// while that stands still.
    pub(super) fn newest_existing(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<i64> {
        Ok(self
            .newest_live_row(session, channel)?
            .map_or(0, |(seq, _)| seq))
    }

    pub(super) fn newest_live_row(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<Option<(i64, Document)>> {
        let (existing, newest_first) = self.live_messages(channel, Start::Newest);
        self.highest_message(session, channel, existing, newest_first)
    }

    fn roster(&self, session: &mut ClientSession) -> MongoResult<BTreeMap<String, bool>> {
        let mut people = BTreeMap::new();
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(rows::of_community(self.scope))
            .limit(MAX_MEMBERS as i64 + 1)
            .session(&mut *session)
            .run()?;
        for entry in cursor.iter(session) {
            let row = entry?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let id = field(key, "member")?;
            let member = Member {
                scope: self.scope,
                id,
            };
            exact_key(&row, rows::member_key(member))?;
            if !pairwise(id) || people.len() >= MAX_MEMBERS as usize {
                return Err(corrupt());
            }
            let active = matches!(
                rows::membership(member, Some(&row)).map_err(|_| corrupt())?,
                Membership::Active { .. }
            );
            people.insert(id.to_owned(), active);
        }
        Ok(people)
    }

    pub(super) fn counter(&self, session: &mut ClientSession) -> MongoResult<i64> {
        Ok(self.counters(session)?.0)
    }

    /// The write fence of accepted messages, and how often the active members,
    /// roles or owner changed other than by a join.
    pub(super) fn counters(&self, session: &mut ClientSession) -> MongoResult<(i64, i64)> {
        let counter = self
            .read(session, "chat_counters", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        counter_values(&counter)
    }

    pub(super) fn advance(
        &self,
        session: &mut ClientSession,
        seen: i64,
        increments: Document,
    ) -> MongoResult<()> {
        changed(
            self.db
                .collection::<Document>("chat_counters")
                .update_one(
                    doc! {"_id":rows::key(self.scope), "next":seen},
                    doc! {"$inc":increments},
                )
                .session(session)
                .run()?,
        )
    }

    pub(crate) fn departure_fence(&self, session: &mut ClientSession) -> MongoResult<()> {
        let current = self.counter(session)?;
        self.advance(session, current, doc! {"departures":1_i64})
    }
}

impl Layout<'_> {
    pub(super) fn channel_key(&self, channel: &str) -> Document {
        let mut key = rows::key(self.scope);
        key.insert("channel", channel);
        key
    }

    pub(super) fn message_key(&self, channel: &str, seq: i64) -> Document {
        let mut key = self.channel_key(channel);
        key.insert("seq", seq);
        key
    }

    fn message_bounds(&self, channel: &str) -> Document {
        doc! {"_id":{"$gte":self.message_key(channel, 1),"$lte":self.message_key(channel, i64::MAX)}}
    }
}

impl Store<'_> {
    /// The highest persisted sequence in this channel, also when that message
    /// was deleted: a sequence is never used twice. `chat_counters.next`
    /// is a scope-wide write fence, not a per-channel message count.
    pub(super) fn channel_latest(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<Option<(i64, Document)>> {
        let every = self.message_bounds(channel);
        self.highest_message(session, channel, every, doc! {"_id":-1})
    }

    /// The filter and order for the messages of a channel that still exist. A
    /// deleted one has no author. The partial index can serve only a query on
    /// the parts of the key, and the index on `_id` only one on whole keys.
    fn live_messages(&self, channel: &str, start: Start) -> (Document, Document) {
        let order = match start {
            Start::Newest | Start::Before(_) => -1,
            Start::After(_) => 1,
        };
        if !self.live_index.load(Relaxed) {
            let key = |seq| self.message_key(channel, seq);
            let mut filter = match start {
                Start::Newest => self.message_bounds(channel),
                Start::Before(seq) => doc! {"_id":{"$gte":key(1), "$lt":key(seq)}},
                Start::After(seq) => doc! {"_id":{"$gt":key(seq), "$lte":key(i64::MAX)}},
            };
            filter.insert("author", doc! {"$exists":true});
            return (filter, doc! {"_id":order});
        }
        let mut filter = self.scope_filter();
        filter.insert("_id.channel", channel);
        filter.insert("author", doc! {"$exists":true});
        match start {
            Start::Newest => None,
            Start::Before(seq) => filter.insert("_id.seq", doc! {"$lt":seq}),
            Start::After(seq) => filter.insert("_id.seq", doc! {"$gt":seq}),
        };
        (filter, doc! {"_id.seq":order})
    }

    fn highest_message(
        &self,
        session: &mut ClientSession,
        channel: &str,
        filter: Document,
        newest_first: Document,
    ) -> MongoResult<Option<(i64, Document)>> {
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(filter)
            .sort(newest_first)
            .limit(1)
            .session(&mut *session)
            .run()?;
        let Some(row) = cursor.next(session) else {
            return Ok(None);
        };
        let row = row?;
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let seq = key.get_i64("seq").map_err(|_| corrupt())?;
        exact_key(&row, self.message_key(channel, seq))?;
        if seq <= 0 {
            return Err(corrupt());
        }
        Ok(Some((seq, row)))
    }

    pub(super) fn load_message(
        &self,
        row: &Document,
        channel: &str,
    ) -> MongoResult<(i64, Message)> {
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let seq = key.get_i64("seq").map_err(|_| corrupt())?;
        Ok((seq, self.message(row, channel, seq)?))
    }

    /// One message, or `None` when it never existed or was deleted.
    pub(super) fn live_row(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<Option<Document>> {
        let key = self.message_key(channel, seq);
        let Some(row) = self.read(session, "messages", key.clone())? else {
            return Ok(None);
        };
        exact_key(&row, key)?;
        if !row.contains_key("deletedAt") {
            return Ok(Some(row));
        }
        message_time(&row)?;
        Ok(None)
    }
}

impl Layout<'_> {
    pub(super) fn message(&self, row: &Document, channel: &str, seq: i64) -> MongoResult<Message> {
        exact_key(row, self.message_key(channel, seq))?;
        let message_id = seq.to_string();
        let author = field(row, "author")?;
        let content = field(row, "content")?;
        let at = *row.get_datetime("createdAt").map_err(|_| corrupt())?;
        let attachments = message_attachments(row)?;
        let reply_to = row
            .get("replyTo")
            .map(|value| {
                value
                    .as_i64()
                    .filter(|parent| (1..seq).contains(parent))
                    .map(MessageId)
                    .ok_or_else(corrupt)
            })
            .transpose()?;
        let edited_at = row
            .get("editedAt")
            .map(|value| {
                value
                    .as_datetime()
                    .copied()
                    .filter(|edited| *edited >= at)
                    .ok_or_else(corrupt)
                    .and_then(timestamp)
            })
            .transpose()?;
        let base_fields = row.len()
            - usize::from(!attachments.is_empty())
            - usize::from(reply_to.is_some())
            - usize::from(edited_at.is_some());
        if !matches!(base_fields, 4 | 6)
            || (base_fields == 6
                && (row.get_str("messageId") != Ok(message_id.as_str())
                    || row.get_i64("bucket").is_err()))
            || !pairwise(author)
            || !valid_post_content(content, !attachments.is_empty())
            || seq <= 0
        {
            return Err(corrupt());
        }
        Ok(Message {
            id: format!("msg-{seq}"),
            author_id: author.to_owned(),
            content: content.to_owned(),
            created_at: timestamp(at)?,
            created: at,
            edited_at,
            reply_to,
            parent_deleted: false,
            attachments,
            reactions: Vec::new(),
            pinned: false,
            mentions: None,
            poll: None,
            stickers: Vec::new(),
            embeds: Vec::new(),
            thread: None,
        })
    }
}

impl Store<'_> {
    /// The newest messages that still exist, newest first.
    pub(super) fn newest_messages(
        &self,
        session: &mut ClientSession,
        channel: &str,
        before: Option<i64>,
        limit: i64,
    ) -> MongoResult<Vec<(i64, Message)>> {
        self.messages_from(
            session,
            channel,
            before.map_or(Start::Newest, Start::Before),
            limit,
        )
    }

    /// The messages that still exist, from `start` on in its direction.
    pub(super) fn messages_from(
        &self,
        session: &mut ClientSession,
        channel: &str,
        start: Start,
        limit: i64,
    ) -> MongoResult<Vec<(i64, Message)>> {
        if matches!(start, Start::Before(seq) | Start::After(seq) if seq <= 0) {
            return Err(corrupt());
        }
        let (filter, order) = self.live_messages(channel, start);
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(filter)
            .sort(order)
            .limit(limit)
            .session(&mut *session)
            .run()?;
        let mut messages = Vec::new();
        let mut previous = None;
        for row in cursor.iter(session) {
            let (seq, msg) = self.load_message(&row?, channel)?;
            let in_order = |last| match start {
                Start::Newest | Start::Before(_) => seq < last,
                Start::After(_) => seq > last,
            };
            if !previous.is_none_or(in_order) {
                return Err(corrupt());
            }
            previous = Some(seq);
            messages.push((seq, msg));
        }
        Ok(messages)
    }

    pub(super) fn history(&self, session: &mut ClientSession, channel: &str) -> MongoResult<Value> {
        let mut people = self.roster(session)?;
        // The shared counter remains the liveness/fence check even though a
        // channel's positions are derived from its own message keys.
        let _ = self.counter(session)?;
        let mut messages = self.newest_messages(session, channel, None, PAGE)?;
        messages.reverse();
        let messages: Vec<_> = messages
            .into_iter()
            .map(|(_, msg)| {
                // Keep departed authors identifiable in retained history without
                // turning the directory into a list of all prior memberships.
                *people.get_mut(&msg.author_id).ok_or_else(corrupt)? = true;
                Ok(msg.plain())
            })
            .collect::<MongoResult<_>>()?;
        let members: Vec<_> = people
            .into_iter()
            .filter_map(|(id, show)| show.then_some(id))
            .collect();
        Ok(json!({"ok":true, "members":members, "messages":messages}))
    }

    pub(super) fn history_page(
        &self,
        session: &mut ClientSession,
        channel: &str,
        before: Option<i64>,
    ) -> MongoResult<Value> {
        let members = self.active_members(session)?;
        // The shared counter remains the liveness/fence check.
        let _ = self.counter(session)?;
        let mut rows = self.newest_messages(session, channel, before, PAGE + 1)?;
        let has_more = rows.len() > PAGE as usize;
        rows.truncate(PAGE as usize);
        // Even when rows were deleted, the oldest selected row is a durable
        // keyset cursor for the next older page.
        let next_before = has_more.then(|| rows.last().map(|(seq, _)| *seq)).flatten();
        let mut authors = BTreeSet::new();
        let mut messages = Vec::with_capacity(rows.len());
        for (_, msg) in rows.into_iter().rev() {
            authors.insert(msg.author_id.clone());
            messages.push(msg.plain());
        }
        let authors: Vec<_> = authors.into_iter().collect();
        Ok(json!({
            "ok":true,
            "members":members,
            "authors":authors,
            "messages":messages,
            "nextBefore":next_before
        }))
    }

    /// The limit that one more write now would break, if any. `written` selects
    /// one member's accepted writes in one channel, each with a BSON
    /// `createdAt`. Both limits are read from those durable rows in the caller's
    /// transaction, which must also advance the scope counter so that
    /// concurrent writes conflict and check again.
    pub(super) fn write_limited(
        &self,
        session: &mut ClientSession,
        collection: &str,
        written: &Document,
        slowmode_seconds: u32,
        now: DateTime,
    ) -> MongoResult<Option<RateLimit>> {
        // The burst limit ends when the tenth newest write is old enough.
        let mut recent = written.clone();
        recent.insert(
            "createdAt",
            doc! {"$gt":DateTime::from_millis(now.timestamp_millis() - BURST_MS)},
        );
        let burst = self.nth_newest(session, collection, recent, BURST_WRITES - 1)?;
        let last = if slowmode_seconds == 0 {
            None
        } else {
            self.nth_newest(session, collection, written.clone(), 0)?
        };
        Ok(rate_limit(
            burst.map(|at| at.timestamp_millis()),
            last.map(|at| at.timestamp_millis()),
            slowmode_seconds,
            now.timestamp_millis(),
        ))
    }

    pub(super) fn nth_newest(
        &self,
        session: &mut ClientSession,
        collection: &str,
        filter: Document,
        skip: u64,
    ) -> MongoResult<Option<DateTime>> {
        let mut cursor = self
            .db
            .collection::<Document>(collection)
            .find(filter)
            .sort(doc! {"createdAt": -1})
            .skip(skip)
            .limit(1)
            .session(&mut *session)
            .run()?;
        let Some(row) = cursor.next(session) else {
            return Ok(None);
        };
        let at = *row?.get_datetime("createdAt").map_err(|_| corrupt())?;
        Ok(Some(at))
    }

    pub(super) fn post(
        &self,
        session: &mut ClientSession,
        request: PostRequest<'_>,
    ) -> MongoResult<Reply> {
        let PostRequest {
            channel,
            author,
            generation,
            nonce,
            content,
            attachments,
            stickers,
            reply_to,
            mention_author,
            writer,
            poll,
            current,
            max_files,
            slowmode_seconds,
            bypass_slowmode,
        } = request;
        let mut key = self.channel_key(channel);
        key.insert("author", author);
        key.insert("nonce", nonce);
        let ids: Vec<_> = attachments.iter().map(String::as_str).collect();
        // The scope counter is still the shared write fence, but each
        // channel's sequence is derived from that channel's messages.
        let seen = self.counter(session)?;
        if let Some(receipt) = self.read(session, "nonces", key.clone())? {
            let seq = receipt.get_i64("seq").map_err(|_| corrupt())?;
            if receipt.contains_key("kind") {
                // This nonce belongs to an edit or a deletion.
                return Ok(Err(Failure::Conflict));
            }
            let Some(row) = self.live_row(session, channel, seq)? else {
                // The deletion took the hash, so the payload no longer matters.
                // Posting again would bring the message back.
                return if receipt.contains_key("hash") {
                    Err(corrupt())
                } else {
                    Ok(Err(Failure::NotFound))
                };
            };
            let message_id = seq.to_string();
            if !matches!(receipt.len(), 3 | 5)
                || (receipt.len() == 5
                    && (receipt.get_str("messageId") != Ok(message_id.as_str())
                        || receipt.get_i64("bucket").is_err()))
                || seq <= 0
            {
                return Err(corrupt());
            }
            let mut msg = self.message(&row, channel, seq)?;
            let stored = field(&receipt, "hash")?;
            let stored_ids: Vec<_> = msg
                .attachments
                .iter()
                .map(|item| item.id.as_str())
                .collect();
            // The receipt keeps the first version of a message that was edited.
            if msg.author_id != author
                || (msg.edited_at.is_none()
                    && stored != post_hash(&msg.content, &stored_ids, msg.reply_to)?)
            {
                return Err(corrupt());
            }
            let sent = self.stickers_of(session, channel, seq)?;
            if !sent.iter().map(|sticker| &sticker.id).eq(stickers) {
                return Ok(Err(Failure::Conflict));
            }
            let hash = post_hash(&stored_text(content, &sent), &ids, reply_to)?;
            if stored != hash || !self.asked_again(session, channel, &mut msg, (content, poll))? {
                return Ok(Err(Failure::Conflict));
            }
            if current {
                self.mark_deleted_parents(session, channel, [&mut msg])?;
            } else {
                // The hash says that this is the text it was posted with.
                content.clone_into(&mut msg.content);
                msg = msg.plain();
            }
            // Whoever names stickers knows them in the answer.
            msg.show_stickers(sent);
            return Ok(Ok(json!({"ok":true,"message":msg,"replay":true})));
        }

        if attachments.len() > max_files {
            return Ok(Err(Failure::Invalid));
        }
        let now = DateTime::now();
        // The fields of the index that serves the write limits.
        let mut written = self.scope_filter();
        written.insert("_id.channel", channel);
        written.insert("author", author);
        let slowmode_seconds = if bypass_slowmode { 0 } else { slowmode_seconds };
        if let Some(limit) = self.post_limit(session, channel, author, slowmode_seconds, now)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let mut answered = None;
        if let Some(parent) = reply_to {
            let Some(row) = self.live_row(session, channel, parent.0)? else {
                return Ok(Err(Failure::NotFound));
            };
            if mention_author {
                answered = Some(self.message(&row, channel, parent.0)?.author_id);
            }
        }
        let _ = seen.checked_add(1).ok_or_else(corrupt)?;
        let (seq, created) = match self.channel_latest(session, channel)? {
            Some((latest, row)) => {
                let previous = message_time(&row)?;
                let ahead = previous
                    .timestamp_millis()
                    .saturating_sub(now.timestamp_millis());
                let created = if (1..=60_000).contains(&ahead) {
                    previous
                } else {
                    now
                };
                (latest.checked_add(1).ok_or_else(corrupt)?, created)
            }
            None => (1, now),
        };
        let mut references = Vec::with_capacity(attachments.len());
        for id in attachments {
            let Some(reference) = self.attachment_reference(session, id, author, channel)? else {
                return Ok(Err(Failure::Invalid));
            };
            references.push(Bson::Document(reference));
        }
        let Some(sent) = self.chosen_stickers(session, stickers)? else {
            return Ok(Err(Failure::Invalid));
        };
        // After every other refusal, so that none of them can be used to try words.
        let texts = poll.map_or(vec![content], |poll| poll.texts(content));
        if let Some(refusal) = self.automod(session, (author, generation), channel, &texts)? {
            return Ok(Err(refusal));
        }
        let text = stored_text(content, &sent);
        let hash = post_hash(&text, &ids, reply_to)?;
        let mut row = doc! {"_id":self.message_key(channel, seq),"author":author,"content":text,
        "createdAt":created,"messageId":seq.to_string(),"bucket":bucket(created)};
        if !references.is_empty() {
            row.insert("attachments", references);
        }
        if let Some(parent) = reply_to {
            row.insert("replyTo", parent.0);
        }
        let mut msg = self.message(&row, channel, seq)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        self.db
            .collection::<Document>("messages")
            .insert_one(row)
            .session(&mut *session)
            .run()?;
        self.index_words(session, channel, seq, &msg)?;
        if !sent.is_empty() {
            self.send_stickers(session, (channel, seq), &sent)?;
            // Before the mentions: the name of a sticker mentions nobody.
            msg.show_stickers(sent);
        }
        match poll {
            // A question is no text that notifies somebody.
            Some(poll) => self.ask(session, channel, &mut msg, poll)?,
            None => self.mention(session, (channel, seq), &msg, writer, answered)?,
        }
        self.mark_attached(session, attachments)?;
        self.db
            .collection::<Document>("nonces")
            .insert_one(doc! {"_id":key,"seq":seq,"hash":hash,"messageId":seq.to_string(),"bucket":bucket(created)})
            .session(session)
            .run()?;
        Ok(Ok(json!({"ok":true,"message":msg,"replay":false})))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deleted_message_may_keep_when_it_was_written() {
        let now = DateTime::from_millis(5);
        assert!(!deleted(&doc! {"_id":1, "author":"a", "createdAt":now}).unwrap());
        assert!(deleted(&doc! {"_id":1, "deletedAt":now}).unwrap());
        assert!(deleted(&doc! {"_id":1, "deletedAt":now, "createdAt":now}).unwrap());
        for bad in [
            doc! {"_id":1, "deletedAt":1},
            doc! {"_id":1, "deletedAt":now, "createdAt":1},
            doc! {"_id":1, "deletedAt":now, "content":"text"},
            doc! {"_id":1, "deletedAt":now, "createdAt":now, "content":"text"},
        ] {
            assert!(deleted(&bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_wait_runs_from_the_counted_write_and_never_exceeds_its_limit() {
        let limit = |wait_ms, slowmode| Some(RateLimit { wait_ms, slowmode });
        let now = 1_000_000;
        assert_eq!(rate_limit(None, None, 5, now), None);
        assert_eq!(rate_limit(Some(now - 9_999), None, 0, now), limit(1, false));
        assert_eq!(rate_limit(Some(now - 10_000), None, 0, now), None);
        assert_eq!(rate_limit(None, Some(now - 4_999), 5, now), limit(1, true));
        assert_eq!(rate_limit(None, Some(now - 5_000), 5, now), None);
        // The longer of the two is the one that has to end.
        assert_eq!(
            rate_limit(Some(now - 1_000), Some(now), 5, now),
            limit(9_000, false)
        );
        assert_eq!(
            rate_limit(Some(now - 9_000), Some(now), 5, now),
            limit(5_000, true)
        );
        // Rows from a clock that ran ahead.
        assert_eq!(
            rate_limit(Some(i64::MAX), None, 0, now),
            limit(10_000, false)
        );
        assert_eq!(
            rate_limit(None, Some(now + 99_000), 21_600, now),
            limit(21_600_000, true)
        );
    }

    #[test]
    fn content_limit_counts_scalars_and_timestamp_includes_milliseconds() {
        assert!(valid_content(&"🟩".repeat(2000)));
        assert!(!valid_content(&"x".repeat(2001)));
        for bad in ["", " \r\t\n", "a\u{7f}", "a\u{0}"] {
            assert!(!valid_content(bad));
        }
        assert!(valid_content("text \n\t\r"));
        assert_eq!(
            timestamp(DateTime::from_millis(42)).unwrap(),
            "1970-01-01T00:00:00.042Z"
        );
    }
}
