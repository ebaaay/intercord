//! One channel, append-only. The message, durable nonce receipt, and
//! sequence number commit together. A retry never advances the counter.
use super::{
    Channel, ClientSession, DateTime, Document, Failure, MAX_MEMBERS, Member, Membership,
    MongoResult, Reply, Store, changed, corrupt, pairwise, rows,
};
use mongodb::bson::doc;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use time::OffsetDateTime;

const PAGE: i64 = 50;

pub(super) fn valid_content(s: &str) -> bool {
    !s.trim().is_empty()
        && s.chars().count() <= 2000
        && !s
            .bytes()
            .any(|b| matches!(b, 0..=8 | 11 | 12 | 14..=31 | 127))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    id: String,
    author_id: String,
    content: String,
    created_at: String,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct PostRequest<'a> {
    pub(super) channel: &'a str,
    pub(super) author: &'a str,
    pub(super) nonce: &'a str,
    pub(super) content: &'a str,
    pub(super) slowmode_seconds: u32,
    pub(super) bypass_slowmode: bool,
}

fn timestamp(value: DateTime) -> MongoResult<String> {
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

fn bucket(value: DateTime) -> i64 {
    value.timestamp_millis().div_euclid(86_400_000)
}

fn field<'a>(doc: &'a Document, name: &str) -> MongoResult<&'a str> {
    doc.get_str(name).map_err(|_| corrupt())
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
            .filter(|channel| channel.kind != "category")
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
        let next = counter.get_i64("next").map_err(|_| corrupt())?;
        let valid = match counter.len() {
            2 => true,
            3 => counter
                .get_i64("departures")
                .is_ok_and(|n| (1..i64::MAX).contains(&n)),
            _ => false,
        };
        if !valid || next < 0 {
            return Err(corrupt());
        }
        Ok(next)
    }

    fn advance(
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

    fn message(&self, row: &Document, channel: &str, seq: i64) -> MongoResult<Message> {
        exact_key(row, self.message_key(channel, seq))?;
        let message_id = seq.to_string();
        let author = field(row, "author")?;
        let content = field(row, "content")?;
        let at = *row.get_datetime("createdAt").map_err(|_| corrupt())?;
        if !matches!(row.len(), 4 | 6)
            || (row.len() == 6
                && (row.get_str("messageId") != Ok(message_id.as_str())
                    || row.get_i64("bucket").is_err()))
            || !pairwise(author)
            || !valid_content(content)
            || seq <= 0
        {
            return Err(corrupt());
        }
        Ok(Message {
            id: format!("msg-{seq}"),
            author_id: author.to_owned(),
            content: content.to_owned(),
            created_at: timestamp(at)?,
        })
    }

    pub(super) fn history(&self, session: &mut ClientSession, channel: &str) -> MongoResult<Value> {
        let mut people = self.roster(session)?;
        // The shared counter remains the liveness/fence check even though a
        // channel's positions are derived from its own message keys.
        let _ = self.counter(session)?;
        let latest = self.channel_latest(session, channel)?;
        let mut messages = Vec::new();
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(self.message_bounds(channel))
            .sort(doc! {"_id":-1})
            .limit(PAGE)
            .session(&mut *session)
            .run()?;
        for row in cursor.iter(session) {
            let msg = self.message(&row?, channel, latest - messages.len() as i64)?;
            // Keep departed authors identifiable in retained history without
            // turning the directory into a list of all prior memberships.
            *people.get_mut(&msg.author_id).ok_or_else(corrupt)? = true;
            messages.push(msg);
        }
        if messages.len() as i64 != latest.min(PAGE) {
            return Err(corrupt());
        }
        messages.reverse();
        let members: Vec<_> = people
            .into_iter()
            .filter_map(|(id, show)| show.then_some(id))
            .collect();
        Ok(json!({"ok":true, "members":members, "messages":messages}))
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
            slowmode_seconds,
            bypass_slowmode,
        } = request;
        let mut key = self.channel_key(channel);
        key.insert("author", author);
        key.insert("nonce", nonce);
        let hash = hex::encode(Sha256::digest(content.as_bytes()));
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
            if msg.author_id != author
                || stored != hex::encode(Sha256::digest(msg.content.as_bytes()))
            {
                return Err(corrupt());
            }
            if stored != hash || msg.content != content {
                return Ok(Err(Failure::Conflict));
            }
            return Ok(Ok(json!({"ok":true,"message":msg,"replay":true})));
        }

        let now = DateTime::now();
        let mut recent = self.scope_filter();
        recent.insert("_id.channel", channel);
        recent.insert("author", author);
        recent.insert(
            "createdAt",
            doc! {"$gt":DateTime::from_millis(now.timestamp_millis()-10_000)},
        );
        let messages = self.db.collection::<Document>("messages");
        if messages
            .count_documents(recent)
            .limit(10)
            .session(&mut *session)
            .run()?
            >= 10
        {
            return Ok(Err(Failure::RateLimited));
        }
        if slowmode_seconds > 0 && !bypass_slowmode {
            let mut cursor = messages
                .find(doc! {
                    "_id.origin": self.scope.origin,
                    "_id.community": self.scope.community_id,
                    "_id.channel": channel,
                    "author": author,
                })
                .sort(doc! {"createdAt": -1})
                .limit(1)
                .session(&mut *session)
                .run()?;
            if let Some(row) = cursor.next(session) {
                let row = row?;
                let at = row.get_datetime("createdAt").map_err(|_| corrupt())?;
                if now.timestamp_millis() - at.timestamp_millis()
                    < i64::from(slowmode_seconds) * 1_000
                {
                    return Ok(Err(Failure::RateLimited));
                }
            }
        }
        let _ = seen.checked_add(1).ok_or_else(corrupt)?;
        let seq = self
            .channel_latest(session, channel)?
            .checked_add(1)
            .ok_or_else(corrupt)?;
        let row = doc! {"_id":self.message_key(channel, seq),"author":author,"content":content,
        "createdAt":now,"messageId":seq.to_string(),"bucket":bucket(now)};
        let msg = self.message(&row, channel, seq)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        messages.insert_one(row).session(&mut *session).run()?;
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
