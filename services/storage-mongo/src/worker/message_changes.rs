//! What happened to a channel's messages after they were posted: the log of
//! edits, deletions and changed reactions and pins, and the limits on edits and
//! deletions.
//!
//! Each of them adds one row to `message_changes` under the channel's next
//! number, in the same transaction. A client names the last number it saw
//! and learns what became of the messages it still shows, however long it was
//! away. The rows never hold content or an author.
use super::{
    attachment,
    attachment_dimensions::DIMENSIONS,
    chat::{exact_key, rate_limit, Message, MessageId, RateLimit, BURST_MS, BURST_WRITES},
    corrupt, ClientSession, DateTime, Document, Error, Layout, MongoResult, Store, StoreError,
};
use mongodb::bson::{doc, oid::ObjectId, Bson};
use serde::{de::Error as _, Deserialize, Deserializer, Serialize, Serializer};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
};

const CHANGES: &str = "message_changes";
const LIMITS: &str = "message_limits";
/// With more changed messages than this, a client starts again from the newest
/// page.
const MAX_CHANGED: usize = 100;
/// The same for rows of the log, if the client asks for reactions or pins. One
/// popular message alone can fill hundreds.
const MAX_CHANGES: i64 = 1_000;
/// Keeps an answer with a full page of messages below the gateway's 1 MiB.
const MAX_CHANGED_BYTES: usize = 256 * 1024;
/// The longest slowmode a channel can have.
const MAX_SLOWMODE_MS: i64 = 21_600_000;

/// A place in a channel's log: `0` for its start, or `8.` and the random mark of
/// change 8. After a restore the same number can belong to another change, and
/// the mark tells them apart. Clients pass it back unread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Marker {
    pub(super) change: i64,
    mark: Option<ObjectId>,
}

impl fmt::Display for Marker {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self.mark {
            None => write!(formatter, "0"),
            Some(mark) => write!(formatter, "{}.{mark}", self.change),
        }
    }
}

impl Serialize for Marker {
    fn serialize<S: Serializer>(&self, output: S) -> Result<S::Ok, S::Error> {
        output.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Marker {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        const START: Marker = Marker {
            change: 0,
            mark: None,
        };
        let raw = String::deserialize(input)?;
        let marker = raw.split_once('.').and_then(|(change, mark)| {
            Some(Self {
                change: change.parse().ok().filter(|change| *change > 0)?,
                mark: Some(ObjectId::parse_str(mark).ok()?),
            })
        });
        // One spelling only.
        marker
            .or(Some(START))
            .filter(|marker| marker.to_string() == raw)
            .ok_or_else(|| D::Error::custom("invalid change marker"))
    }
}

/// `ObjectId::new()` holds the time and a count of all IDs that this process
/// made, so two of them would say something about other channels.
fn random_mark() -> MongoResult<ObjectId> {
    let mut bytes = [0; 12];
    getrandom::fill(&mut bytes).map_err(|_| Error::custom(StoreError::Unavailable))?;
    Ok(ObjectId::from_bytes(bytes))
}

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

    /// Start again if the changed messages make the answer too large.
    pub(super) fn bounded(self) -> MongoResult<Self> {
        let bytes = serde_json::to_vec(&self.updated).map_err(|_| corrupt())?;
        Ok(if bytes.len() > MAX_CHANGED_BYTES {
            Self::reset()
        } else {
            self
        })
    }
}

/// When a member recently changed messages in one channel, and when their
/// deleted posts were written. The posts themselves no longer say so, and
/// deleting one must not give back its place in the limits.
#[derive(Default)]
pub(super) struct Recent {
    changes: Vec<DateTime>,
    posts: Vec<DateTime>,
}

pub(super) fn limits(row: &Document, key: Document) -> MongoResult<Recent> {
    exact_key(row, key)?;
    if row.len() != 3 {
        return Err(corrupt());
    }
    Ok(Recent {
        changes: times(row, "changes")?,
        posts: times(row, "posts")?,
    })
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
/// A time further ahead of `now` than any limit lasts comes from a wrong clock.
fn remember(times: &mut Vec<DateTime>, time: DateTime, now: DateTime) {
    times.push(time);
    times.retain(|time| time.timestamp_millis() - now.timestamp_millis() <= BURST_MS);
    times.sort_unstable();
    let extra = times.len().saturating_sub(BURST_WRITES as usize);
    times.drain(..extra);
}

/// The times inside a limit of this length, newest first. Clocks of two workers
/// may differ a little, but not by more than the limit itself.
fn within(times: &[DateTime], now: DateTime, millis: i64) -> Vec<i64> {
    let mut recent: Vec<_> = times
        .iter()
        .map(|time| time.timestamp_millis())
        .filter(|time| (time - now.timestamp_millis()).abs() < millis)
        .collect();
    recent.sort_unstable_by(|a, b| b.cmp(a));
    recent
}

const TENTH: usize = BURST_WRITES as usize - 1;

impl Layout<'_> {
    fn change_key(&self, channel: &str, change: i64) -> Document {
        let mut key = self.channel_key(channel);
        key.insert("change", change);
        key
    }
}

impl Store<'_> {
    /// The channel's last change, or the start of its log.
    pub(super) fn latest_change(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<Marker> {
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
        let start = Marker {
            change: 0,
            mark: None,
        };
        row.map_or(Ok(start), |row| Ok(self.change(&row, channel)?.0))
    }
}

impl Layout<'_> {
    /// The change and its message.
    pub(super) fn change(&self, row: &Document, channel: &str) -> MongoResult<(Marker, i64)> {
        let change = row
            .get_document("_id")
            .and_then(|key| key.get_i64("change"))
            .map_err(|_| corrupt())?;
        exact_key(row, self.change_key(channel, change))?;
        let seq = row.get_i64("seq").map_err(|_| corrupt())?;
        let mark = row.get_object_id("mark").map_err(|_| corrupt())?;
        if row.len() != 5
            || change <= 0
            || seq <= 0
            || !matches!(row.get_str("kind"), Ok("update" | "delete"))
            || row.get_datetime("createdAt").is_err()
        {
            return Err(corrupt());
        }
        let mark = Some(mark);
        Ok((Marker { change, mark }, seq))
    }
}

impl Store<'_> {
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
            .change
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
                "mark":random_mark()?, "createdAt":now},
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
        since: Marker,
        latest: Marker,
        extended: bool,
    ) -> MongoResult<Changes> {
        if since == latest {
            return Ok(Changes::default());
        }
        let max_changes = if extended {
            MAX_CHANGES
        } else {
            MAX_CHANGED as i64
        };
        if latest.change - since.change > max_changes {
            return Ok(Changes::reset());
        }
        // The change that the client knows is not in this log, or is another
        // one, after the database was restored.
        if since.change > 0 {
            let known = self.read(session, CHANGES, self.change_key(channel, since.change))?;
            let known = known.map(|row| self.change(&row, channel)).transpose()?;
            if known.is_none_or(|(marker, _)| marker != since) {
                return Ok(Changes::reset());
            }
        }
        let bounds = doc! {"_id":{
            "$gt":self.change_key(channel, since.change),
            "$lte":self.change_key(channel, latest.change)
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
        if sequences.len() > MAX_CHANGED {
            return Ok(Changes::reset());
        }
        let mut updated = self.existing_messages(session, channel, &sequences)?;
        let deleted = sequences
            .into_iter()
            .filter(|seq| !updated.contains_key(seq))
            .map(MessageId)
            .collect();
        self.mark_deleted_parents(session, channel, updated.values_mut())?;
        let updated: Vec<_> = updated.into_values().collect();
        Changes {
            updated,
            deleted,
            reset: false,
        }
        .bounded()
    }

    fn existing(&self, channel: &str, sequences: &BTreeSet<i64>) -> Document {
        let keys: Vec<_> = sequences
            .iter()
            .map(|seq| self.message_key(channel, *seq))
            .collect();
        doc! {"_id":{"$in":keys}, "author":{"$exists":true}}
    }

    pub(super) fn existing_messages(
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
        match self.read(session, LIMITS, key.clone())? {
            Some(row) => limits(&row, key),
            None => Ok(Recent::default()),
        }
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
    ) -> MongoResult<Option<RateLimit>> {
        let recent = self.recent(session, channel, member)?;
        let tenth = within(&recent.changes, now, BURST_MS).get(TENTH).copied();
        Ok(rate_limit(tenth, None, 0, now.timestamp_millis()))
    }

    pub(super) fn count_change(
        &self,
        session: &mut ClientSession,
        channel: &str,
        member: &str,
        now: DateTime,
    ) -> MongoResult<()> {
        let mut recent = self.recent(session, channel, member)?;
        remember(&mut recent.changes, now, now);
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
        if within(&[posted], now, MAX_SLOWMODE_MS).is_empty() {
            return Ok(());
        }
        let mut recent = self.recent(session, channel, author)?;
        remember(&mut recent.posts, posted, now);
        self.save_recent(session, channel, author, recent)
    }

    /// The limit that one more post now would break. Posts that were deleted
    /// since still count, together with those in `messages`.
    pub(super) fn post_limit(
        &self,
        session: &mut ClientSession,
        channel: &str,
        author: &str,
        slowmode_seconds: u32,
        now: DateTime,
    ) -> MongoResult<Option<RateLimit>> {
        let mut written = self.scope_filter();
        written.insert("_id.channel", channel);
        written.insert("author", author);
        let deleted = self.recent(session, channel, author)?.posts;
        if deleted.is_empty() {
            return self.write_limited(session, "messages", &written, slowmode_seconds, now);
        }
        // The newest ten decide both limits, as in `write_limited`.
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(written)
            .projection(doc! {"createdAt":1})
            .sort(doc! {"createdAt":-1})
            .limit(BURST_WRITES as i64)
            .session(&mut *session)
            .run()?;
        let mut kept = Vec::new();
        for row in cursor.iter(session) {
            kept.push(*row?.get_datetime("createdAt").map_err(|_| corrupt())?);
        }
        let slowmode = i64::from(slowmode_seconds) * 1_000;
        let mut burst = within(&deleted, now, BURST_MS);
        let mut last = within(&deleted, now, slowmode);
        // `rate_limit` alone judges the rows that are still there.
        burst.extend(kept.iter().map(|time| time.timestamp_millis()));
        last.extend(kept.iter().map(|time| time.timestamp_millis()));
        burst.sort_unstable_by(|a, b| b.cmp(a));
        let last = last.into_iter().max();
        let now = now.timestamp_millis();
        let tenth = burst.get(TENTH).copied();
        Ok(rate_limit(tenth, last, slowmode_seconds, now))
    }

    /// Withdraw the files of a deleted message, except those that another
    /// message of the same author still shows. Erase what the rows say about
    /// them. A file in object storage keeps its digest, size and owner until a
    /// clean-up has removed the object.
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
        using.insert("attachments", doc! {"$exists":true});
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
        let attachments = self.db.collection::<Document>("attachments");
        for id in files {
            let key = attachment::key(self, id);
            let Some(row) = attachments
                .find_one(doc! {"_id":&key})
                .projection(doc! {"nonce":1, "storage":1})
                .session(&mut *session)
                .run()?
            else {
                continue;
            };
            // `revoked` closes the file to everyone, so it needs no state.
            let mut erased =
                doc! {"data":"", "filename":"", "contentType":"", "nonce":"", "state":""};
            if !row.contains_key("storage") {
                erased.extend(
                    doc! {"author":"", "channel":"", "size":"", "sha256":"", "createdAt":""},
                );
            }
            attachments
                .update_one(
                    doc! {"_id":&key},
                    doc! {"$set":{"revoked":true}, "$unset":erased},
                )
                .session(&mut *session)
                .run()?;
            self.db
                .collection::<Document>(DIMENSIONS)
                .delete_one(doc! {"_id":&key})
                .session(&mut *session)
                .run()?;
            // The upload's receipt has a hash of the whole request.
            if let Ok(nonce) = row.get_str("nonce") {
                let receipt = attachment::nonce_key(self, &message.author_id, nonce);
                self.db
                    .collection::<Document>("attachment_nonces")
                    .delete_one(doc! {"_id":receipt})
                    .session(&mut *session)
                    .run()?;
            }
        }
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
            remember(
                &mut kept,
                DateTime::from_millis(millis),
                DateTime::from_millis(110),
            );
        }
        let millis: Vec<_> = kept.iter().map(|time| time.timestamp_millis()).collect();
        assert_eq!(millis, [20, 30, 40, 50, 60, 70, 80, 90, 100, 110]);
        // The edge itself is outside.
        let now = DateTime::from_millis(110);
        assert_eq!(within(&kept, now, 10), [110]);
        assert_eq!(within(&kept, now, 11), [110, 100]);
        assert!(within(&kept, now, 0).is_empty());
    }

    #[test]
    fn a_clock_that_was_ahead_neither_keeps_nor_hides_a_limit() {
        let hour = DateTime::from_millis(3_600_000);
        let mut times = vec![hour; 10];
        let now = DateTime::from_millis(1_000);
        assert!(within(&times, now, BURST_MS).is_empty());
        // The next change drops them, so that it is counted itself.
        remember(&mut times, now, now);
        assert_eq!(times, [now]);
    }

    #[test]
    fn markers_have_one_spelling() {
        let parse = |raw: &str| serde_json::from_value::<Marker>(serde_json::json!(raw)).ok();
        let good = format!("8.{}", "0a".repeat(12));
        for raw in ["0", &good] {
            assert_eq!(parse(raw).unwrap().to_string(), raw);
        }
        for bad in [
            "",
            "8",
            "00",
            "0.",
            "-1",
            "8.",
            "8.zz",
            &format!("0.{}", "0a".repeat(12)),
            &format!("08.{}", "0a".repeat(12)),
            &format!("8.{}", "0A".repeat(12)),
            &format!("8.{}", "0a".repeat(11)),
        ] {
            assert!(parse(bad).is_none(), "{bad}");
        }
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
