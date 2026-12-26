//! What happened to a channel's messages after they were posted: the log of
//! edits and deletions, and the limits on making them.
//!
//! Each edit or deletion adds one row to `message_changes` under the channel's
//! next number, in the same transaction. A client names the last number it saw
//! and learns what became of the messages it still shows, however long it was
//! away. The rows never hold content or an author.
use super::{
    chat::{exact_key, Message, MessageId, BURST_MS, BURST_WRITES},
    corrupt, ClientSession, DateTime, Document, MongoResult, Store,
};
use mongodb::bson::{doc, Bson};
use std::collections::{BTreeMap, BTreeSet};

const CHANGES: &str = "message_changes";
const LIMITS: &str = "message_limits";
/// With more changes than this, a client starts again from the newest page.
const MAX_CHANGES: usize = 100;
/// Keeps an answer with a full page of messages below the gateway's 1 MiB.
const MAX_CHANGED_BYTES: usize = 256 * 1024;
/// The longest slowmode a channel can have.
const MAX_SLOWMODE_MS: i64 = 21_600_000;

#[derive(Clone, Copy)]
pub(super) enum Change {
    Update,
    Delete,
}

/// The current state of the messages that changed.
#[derive(Default)]
pub(super) struct Changes {
    pub(super) updated: Vec<Message>,
    pub(super) deleted: Vec<MessageId>,
    /// The client cannot catch up one by one.
    pub(super) reset: bool,
}

impl Changes {
    fn reset() -> Self {
        Self {
            reset: true,
            ..Self::default()
        }
    }
}

/// When a member recently changed messages in one channel, and when their
/// deleted posts were written. The posts themselves no longer say so, and
/// deleting one must not give back its place in the limits.
#[derive(Default)]
struct Recent {
    changes: Vec<DateTime>,
    posts: Vec<DateTime>,
}

fn times(row: &Document, name: &str) -> MongoResult<Vec<DateTime>> {
    let values = row.get_array(name).map_err(|_| corrupt())?;
    if values.len() > BURST_WRITES as usize {
        return Err(corrupt());
    }
    values
        .iter()
        .map(|value| value.as_datetime().copied().ok_or_else(corrupt))
        .collect()
}

/// The newest ten are enough for the burst limit, and the newest for slowmode.
fn remember(times: &mut Vec<DateTime>, time: DateTime) {
    times.push(time);
    times.sort_unstable();
    let extra = times.len().saturating_sub(BURST_WRITES as usize);
    times.drain(..extra);
}

fn within(times: &[DateTime], now: DateTime, millis: i64) -> u64 {
    let after = now.timestamp_millis() - millis;
    let recent = times.iter().filter(|time| time.timestamp_millis() > after);
    recent.count() as u64
}

impl Store<'_> {
    fn change_key(&self, channel: &str, change: i64) -> Document {
        let mut key = self.channel_key(channel);
        key.insert("change", change);
        key
    }

    /// The number of the channel's last change, or zero.
    pub(super) fn latest_change(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<i64> {
        let bounds = doc! {"_id":{
            "$gte":self.change_key(channel, 1), "$lte":self.change_key(channel, i64::MAX)
        }};
        let row = self
            .db
            .collection::<Document>(CHANGES)
            .find_one(bounds)
            .sort(doc! {"_id":-1})
            .session(session)
            .run()?;
        row.map_or(Ok(0), |row| Ok(self.change(&row, channel)?.0))
    }

    /// The change's number and its message.
    fn change(&self, row: &Document, channel: &str) -> MongoResult<(i64, i64)> {
        let change = row
            .get_document("_id")
            .and_then(|key| key.get_i64("change"))
            .map_err(|_| corrupt())?;
        exact_key(row, self.change_key(channel, change))?;
        let seq = row.get_i64("seq").map_err(|_| corrupt())?;
        if row.len() != 4
            || change <= 0
            || seq <= 0
            || !matches!(row.get_str("kind"), Ok("update" | "delete"))
            || row.get_datetime("createdAt").is_err()
        {
            return Err(corrupt());
        }
        Ok((change, seq))
    }

    /// The caller holds the scope's write fence, so numbers follow commit order.
    pub(super) fn record_change(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        kind: Change,
        now: DateTime,
    ) -> MongoResult<()> {
        let change = self
            .latest_change(session, channel)?
            .checked_add(1)
            .ok_or_else(corrupt)?;
        let kind = match kind {
            Change::Update => "update",
            Change::Delete => "delete",
        };
        self.db
            .collection::<Document>(CHANGES)
            .insert_one(
                doc! {"_id":self.change_key(channel, change), "seq":seq, "kind":kind,
                "createdAt":now},
            )
            .session(session)
            .run()?;
        Ok(())
    }

    /// What became of the messages that changed after `since`.
    pub(super) fn changes_since(
        &self,
        session: &mut ClientSession,
        channel: &str,
        since: i64,
        latest: i64,
    ) -> MongoResult<Changes> {
        if since == latest {
            return Ok(Changes::default());
        }
        // A number from the future comes from a database that was restored.
        if since > latest || latest - since > MAX_CHANGES as i64 {
            return Ok(Changes::reset());
        }
        let bounds = doc! {"_id":{
            "$gt":self.change_key(channel, since), "$lte":self.change_key(channel, latest)
        }};
        let mut cursor = self
            .db
            .collection::<Document>(CHANGES)
            .find(bounds)
            .session(&mut *session)
            .run()?;
        let mut sequences = BTreeSet::new();
        for row in cursor.iter(session) {
            sequences.insert(self.change(&row?, channel)?.1);
        }
        let mut updated = self.existing_messages(session, channel, &sequences)?;
        let deleted = sequences
            .into_iter()
            .filter(|seq| !updated.contains_key(seq))
            .map(MessageId)
            .collect();
        self.mark_deleted_parents(session, channel, updated.values_mut())?;
        let updated: Vec<_> = updated.into_values().collect();
        let bytes = serde_json::to_vec(&updated).map_err(|_| corrupt())?.len();
        if bytes > MAX_CHANGED_BYTES {
            return Ok(Changes::reset());
        }
        Ok(Changes {
            updated,
            deleted,
            reset: false,
        })
    }

    fn existing(&self, channel: &str, sequences: &BTreeSet<i64>) -> Document {
        let keys: Vec<_> = sequences
            .iter()
            .map(|seq| self.message_key(channel, *seq))
            .collect();
        doc! {"_id":{"$in":keys}, "deletedAt":{"$exists":false}}
    }

    fn existing_messages(
        &self,
        session: &mut ClientSession,
        channel: &str,
        sequences: &BTreeSet<i64>,
    ) -> MongoResult<BTreeMap<i64, Message>> {
        if sequences.is_empty() {
            return Ok(BTreeMap::new());
        }
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(self.existing(channel, sequences))
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        rows.map(|row| self.load_message(&row?, channel)).collect()
    }

    /// Say which replies have lost the message they answer.
    pub(super) fn mark_deleted_parents<'a>(
        &self,
        session: &mut ClientSession,
        channel: &str,
        messages: impl IntoIterator<Item = &'a mut Message>,
    ) -> MongoResult<()> {
        let mut replies: Vec<_> = messages
            .into_iter()
            .filter_map(|message| Some((message.reply_to?.0, message)))
            .collect();
        let mut missing: BTreeSet<_> = replies.iter().map(|(parent, _)| *parent).collect();
        if missing.is_empty() {
            return Ok(());
        }
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(self.existing(channel, &missing))
            .projection(doc! {"_id":1})
            .session(&mut *session)
            .run()?;
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            missing.remove(&key.get_i64("seq").map_err(|_| corrupt())?);
        }
        for (parent, message) in &mut replies {
            message.parent_deleted = missing.contains(parent);
        }
        Ok(())
    }

    fn recent(
        &self,
        session: &mut ClientSession,
        channel: &str,
        member: &str,
    ) -> MongoResult<Recent> {
        let mut key = self.channel_key(channel);
        key.insert("member", member);
        let Some(row) = self.read(session, LIMITS, key.clone())? else {
            return Ok(Recent::default());
        };
        exact_key(&row, key)?;
        if row.len() != 3 {
            return Err(corrupt());
        }
        Ok(Recent {
            changes: times(&row, "changes")?,
            posts: times(&row, "posts")?,
        })
    }

    fn save_recent(
        &self,
        session: &mut ClientSession,
        channel: &str,
        member: &str,
        recent: Recent,
    ) -> MongoResult<()> {
        let mut key = self.channel_key(channel);
        key.insert("member", member);
        self.db
            .collection::<Document>(LIMITS)
            .replace_one(
                doc! {"_id":&key},
                doc! {"_id":&key, "changes":recent.changes, "posts":recent.posts},
            )
            .upsert(true)
            .session(session)
            .run()?;
        Ok(())
    }

    /// Edits and deletions share one allowance of ten in ten seconds. They
    /// neither wait for slowmode nor start it, as in Discord.
    pub(super) fn changes_limited(
        &self,
        session: &mut ClientSession,
        channel: &str,
        member: &str,
        now: DateTime,
    ) -> MongoResult<bool> {
        let recent = self.recent(session, channel, member)?;
        Ok(within(&recent.changes, now, BURST_MS) >= BURST_WRITES)
    }

    pub(super) fn count_change(
        &self,
        session: &mut ClientSession,
        channel: &str,
        member: &str,
        now: DateTime,
    ) -> MongoResult<()> {
        let mut recent = self.recent(session, channel, member)?;
        remember(&mut recent.changes, now);
        self.save_recent(session, channel, member, recent)
    }

    /// Keep a deleted post in its author's limits while they can still ask.
    pub(super) fn count_deleted_post(
        &self,
        session: &mut ClientSession,
        channel: &str,
        author: &str,
        posted: DateTime,
        now: DateTime,
    ) -> MongoResult<()> {
        if within(&[posted], now, MAX_SLOWMODE_MS) == 0 {
            return Ok(());
        }
        let mut recent = self.recent(session, channel, author)?;
        remember(&mut recent.posts, posted);
        self.save_recent(session, channel, author, recent)
    }

    /// Whether posts that were deleted since still use up the allowance.
    pub(super) fn deleted_posts_limit(
        &self,
        session: &mut ClientSession,
        channel: &str,
        author: &str,
        slowmode_seconds: u32,
        now: DateTime,
    ) -> MongoResult<bool> {
        let posts = self.recent(session, channel, author)?.posts;
        if within(&posts, now, i64::from(slowmode_seconds) * 1_000) > 0 {
            return Ok(true);
        }
        let deleted = within(&posts, now, BURST_MS);
        if deleted == 0 {
            return Ok(false);
        }
        let mut written = self.scope_filter();
        written.insert("_id.channel", channel);
        written.insert("author", author);
        let after = DateTime::from_millis(now.timestamp_millis() - BURST_MS);
        written.insert("createdAt", doc! {"$gt":after});
        let kept = self
            .db
            .collection::<Document>("messages")
            .count_documents(written)
            .limit(BURST_WRITES)
            .session(session)
            .run()?;
        Ok(kept + deleted >= BURST_WRITES)
    }

    /// Withdraw the files of a deleted message, except those that another
    /// message of the same author still shows.
    pub(super) fn withdraw_files(
        &self,
        session: &mut ClientSession,
        channel: &str,
        message: &Message,
    ) -> MongoResult<()> {
        let mut files: BTreeSet<_> = message
            .attachments
            .iter()
            .map(|file| file.id.as_str())
            .collect();
        if files.is_empty() {
            return Ok(());
        }
        let mut using = self.scope_filter();
        using.insert("_id.channel", channel);
        using.insert("author", &message.author_id);
        let ids: Vec<_> = files.iter().map(|id| Bson::from(*id)).collect();
        using.insert("attachments.id", doc! {"$in":ids});
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(using)
            .session(&mut *session)
            .run()?;
        for row in cursor.iter(session) {
            let (_, other) = self.load_message(&row?, channel)?;
            for file in &other.attachments {
                files.remove(file.id.as_str());
            }
        }
        let keys: Vec<_> = files
            .into_iter()
            .map(|id| super::attachment::key(self, id))
            .collect();
        self.db
            .collection::<Document>("attachments")
            .update_many(doc! {"_id":{"$in":keys}}, doc! {"$set":{"revoked":true}})
            .session(session)
            .run()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_newest_ten_times_are_kept() {
        let mut kept = vec![];
        for millis in [50, 10, 90, 20, 80, 30, 70, 40, 60, 100, 5, 110] {
            remember(&mut kept, DateTime::from_millis(millis));
        }
        let millis: Vec<_> = kept.iter().map(|time| time.timestamp_millis()).collect();
        assert_eq!(millis, [20, 30, 40, 50, 60, 70, 80, 90, 100, 110]);
        // The edge itself is outside.
        assert_eq!(within(&kept, DateTime::from_millis(110), 10), 1);
        assert_eq!(within(&kept, DateTime::from_millis(110), 11), 2);
        assert_eq!(within(&kept, DateTime::from_millis(110), 0), 0);
    }

    #[test]
    fn malformed_times_are_corrupt() {
        let time = DateTime::from_millis(1);
        assert_eq!(times(&doc! {"posts":[time]}, "posts").unwrap(), [time]);
        for bad in [
            doc! {},
            doc! {"posts":time},
            doc! {"posts":[1]},
            doc! {"posts":vec![time; 11]},
        ] {
            assert!(times(&bad, "posts").is_err());
        }
    }
}
