//! One channel, append-only. The message, durable nonce receipt, and
//! sequence number commit together. A retry never advances the counter.
use super::{
    attachment, changed, corrupt, pairwise, rows, Channel, ClientSession, DateTime, Document,
    Failure, Member, Membership, MongoResult, Reply, Store, MAX_MEMBERS,
};
use mongodb::bson::{doc, Bson};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use time::OffsetDateTime;

const PAGE: i64 = 50;
const BURST_WRITES: u64 = 10;
const BURST_MS: i64 = 10_000;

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
fn rate_limit(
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
        && s.chars().count() <= 2000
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
    id: String,
    pub(super) author_id: String,
    pub(super) content: String,
    created_at: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) attachments: Vec<attachment::Reference>,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct PostRequest<'a> {
    pub(super) channel: &'a str,
    pub(super) author: &'a str,
    pub(super) nonce: &'a str,
    pub(super) content: &'a str,
    pub(super) attachments: &'a [String],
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

fn field<'a>(doc: &'a Document, name: &str) -> MongoResult<&'a str> {
    doc.get_str(name).map_err(|_| corrupt())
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

pub(super) fn post_hash(content: &str, ids: &[&str]) -> MongoResult<String> {
    if ids.is_empty() {
        // Preserve receipt hashes for existing text-only messages.
        return Ok(hex::encode(Sha256::digest(content.as_bytes())));
    }
    let body = serde_json::to_vec(&(content, ids)).map_err(|_| corrupt())?;
    let mut hasher = Sha256::new();
    hasher.update([0]); // Text-only messages cannot start with a NUL.
    hasher.update(body);
    Ok(hex::encode(hasher.finalize()))
}

/// The scope-wide write counter in a `chat_counters` row.
pub(super) fn counter_value(row: &Document) -> MongoResult<i64> {
    let next = row.get_i64("next").map_err(|_| corrupt())?;
    let valid = match row.len() {
        2 => true,
        3 => row
            .get_i64("departures")
            .is_ok_and(|n| (1..i64::MAX).contains(&n)),
        _ => false,
    };
    if !valid || next < 0 {
        return Err(corrupt());
    }
    Ok(next)
}

fn exact_key(row: &Document, key: Document) -> MongoResult<()> {
    if row
        .get_document("_id")
        .is_ok_and(|found| found.iter().eq(&key))
    {
        return Ok(());
    }
    Err(corrupt())
}

impl Store<'_> {
    fn scope_filter(&self) -> Document {
        doc! {"_id.origin":self.scope.origin, "_id.community":self.scope.community_id}
    }

    pub(super) fn member_count(&self, session: &mut ClientSession) -> MongoResult<u64> {
        self.db
            .collection::<Document>("members")
            .count_documents(self.scope_filter())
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

    pub(super) fn members_for_channels(
        &self,
        session: &mut ClientSession,
        channels: &[&Channel],
    ) -> MongoResult<Vec<String>> {
        let mut members = self
            .active_members(session)?
            .into_iter()
            .collect::<BTreeSet<_>>();
        for channel in channels
            .iter()
            .copied()
            .filter(|channel| matches!(channel.kind.as_str(), "text" | "announcement"))
        {
            let history = self.history(session, &channel.id)?;
            let history_members = history
                .get("members")
                .and_then(Value::as_array)
                .ok_or_else(corrupt)?;
            for value in history_members {
                let member = value.as_str().ok_or_else(corrupt)?;
                if !pairwise(member)
                    || (!members.contains(member) && members.len() >= MAX_MEMBERS as usize)
                {
                    return Err(corrupt());
                }
                members.insert(member.to_owned());
            }
        }
        Ok(members.into_iter().collect())
    }

    pub(super) fn latest_message_id(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<Option<String>> {
        let latest = self.channel_latest(session, channel)?;
        Ok((latest > 0).then(|| format!("msg-{latest}")))
    }

    fn roster(&self, session: &mut ClientSession) -> MongoResult<BTreeMap<String, bool>> {
        let mut people = BTreeMap::new();
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(self.scope_filter())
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
        let counter = self
            .read(session, "chat_counters", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        counter_value(&counter)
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

    fn channel_key(&self, channel: &str) -> Document {
        let mut key = rows::key(self.scope);
        key.insert("channel", channel);
        key
    }

    fn message_key(&self, channel: &str, seq: i64) -> Document {
        let mut key = self.channel_key(channel);
        key.insert("seq", seq);
        key
    }

    fn message_bounds(&self, channel: &str) -> Document {
        doc! {"_id":{"$gte":self.message_key(channel, 1),"$lte":self.message_key(channel, i64::MAX)}}
    }

    /// The highest persisted sequence in this channel. `chat_counters.next`
    /// is a scope-wide write fence, not a per-channel message count.
    fn channel_latest(&self, session: &mut ClientSession, channel: &str) -> MongoResult<i64> {
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(self.message_bounds(channel))
            .sort(doc! {"_id":-1})
            .limit(1)
            .session(&mut *session)
            .run()?;
        let Some(row) = cursor.next(session) else {
            return Ok(0);
        };
        let row = row?;
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let seq = key.get_i64("seq").map_err(|_| corrupt())?;
        exact_key(&row, self.message_key(channel, seq))?;
        if seq <= 0 {
            return Err(corrupt());
        }
        Ok(seq)
    }

    fn load_message(&self, row: &Document, channel: &str) -> MongoResult<(i64, Message)> {
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let seq = key.get_i64("seq").map_err(|_| corrupt())?;
        Ok((seq, self.message(row, channel, seq)?))
    }

    pub(super) fn message(&self, row: &Document, channel: &str, seq: i64) -> MongoResult<Message> {
        exact_key(row, self.message_key(channel, seq))?;
        let message_id = seq.to_string();
        let author = field(row, "author")?;
        let content = field(row, "content")?;
        let at = *row.get_datetime("createdAt").map_err(|_| corrupt())?;
        let attachments = message_attachments(row)?;
        let base_fields = row.len() - usize::from(!attachments.is_empty());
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
            attachments,
        })
    }

    fn newest_messages(
        &self,
        session: &mut ClientSession,
        channel: &str,
        before: Option<i64>,
        limit: i64,
    ) -> MongoResult<Vec<(i64, Message)>> {
        let filter = match before {
            Some(before) if before > 0 => doc! {
                "_id": {"$gte":self.message_key(channel, 1), "$lt":self.message_key(channel, before)}
            },
            Some(_) => return Err(corrupt()),
            None => self.message_bounds(channel),
        };
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(filter)
            .sort(doc! {"_id":-1})
            .limit(limit)
            .session(&mut *session)
            .run()?;
        let mut messages = Vec::new();
        let mut previous = None;
        for row in cursor.iter(session) {
            let (seq, msg) = self.load_message(&row?, channel)?;
            if previous.is_some_and(|last| seq >= last) {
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
                Ok(msg)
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
            messages.push(msg);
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

    fn nth_newest(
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
            nonce,
            content,
            attachments,
            max_files,
            slowmode_seconds,
            bypass_slowmode,
        } = request;
        let mut key = self.channel_key(channel);
        key.insert("author", author);
        key.insert("nonce", nonce);
        let ids: Vec<_> = attachments.iter().map(String::as_str).collect();
        let hash = post_hash(content, &ids)?;
        // The scope counter is still the shared write fence, but each
        // channel's sequence is derived from that channel's messages.
        let seen = self.counter(session)?;
        if let Some(receipt) = self.read(session, "nonces", key.clone())? {
            let seq = receipt.get_i64("seq").map_err(|_| corrupt())?;
            let message_id = seq.to_string();
            if !matches!(receipt.len(), 3 | 5)
                || (receipt.len() == 5
                    && (receipt.get_str("messageId") != Ok(message_id.as_str())
                        || receipt.get_i64("bucket").is_err()))
                || seq <= 0
            {
                return Err(corrupt());
            }
            let row = self
                .read(session, "messages", self.message_key(channel, seq))?
                .ok_or_else(corrupt)?;
            let msg = self.message(&row, channel, seq)?;
            let stored = field(&receipt, "hash")?;
            let stored_ids: Vec<_> = msg
                .attachments
                .iter()
                .map(|item| item.id.as_str())
                .collect();
            if msg.author_id != author || stored != post_hash(&msg.content, &stored_ids)? {
                return Err(corrupt());
            }
            if stored != hash || msg.content != content || stored_ids != ids {
                return Ok(Err(Failure::Conflict));
            }
            return Ok(Ok(json!({"ok":true,"message":msg,"replay":true})));
        }

        if attachments.len() > max_files {
            return Ok(Err(Failure::Invalid));
        }
        let now = DateTime::now();
        let mut written = self.scope_filter();
        written.insert("_id.channel", channel);
        written.insert("author", author);
        let slowmode_seconds = if bypass_slowmode { 0 } else { slowmode_seconds };
        if let Some(limit) =
            self.write_limited(session, "messages", &written, slowmode_seconds, now)?
        {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let _ = seen.checked_add(1).ok_or_else(corrupt)?;
        let seq = self
            .channel_latest(session, channel)?
            .checked_add(1)
            .ok_or_else(corrupt)?;
        let mut references = Vec::with_capacity(attachments.len());
        for id in attachments {
            let Some(reference) = self.attachment_reference(session, id, author, channel)? else {
                return Ok(Err(Failure::Invalid));
            };
            references.push(Bson::Document(reference));
        }
        let mut row = doc! {"_id":self.message_key(channel, seq),"author":author,"content":content,
        "createdAt":now,"messageId":seq.to_string(),"bucket":bucket(now)};
        if !references.is_empty() {
            row.insert("attachments", references);
        }
        let msg = self.message(&row, channel, seq)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        self.db
            .collection::<Document>("messages")
            .insert_one(row)
            .session(&mut *session)
            .run()?;
        self.db
            .collection::<Document>("nonces")
            .insert_one(doc! {"_id":key,"seq":seq,"hash":hash,"messageId":seq.to_string(),"bucket":bucket(now)})
            .session(session)
            .run()?;
        Ok(Ok(json!({"ok":true,"message":msg,"replay":false})))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
