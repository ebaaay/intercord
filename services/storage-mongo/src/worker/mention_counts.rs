//! How many messages mention a member, for the read state and for notices.
//!
//! The rows of `message_mentions` say nothing about today. So a message counts
//! only while it is there, for the roles that the member has now, and in the
//! channels that the caller found to be readable. What an edit added notifies
//! nobody. If a worker from before mentions edited the text, only the mention
//! of the reply still holds, as in a page.
use super::{
    chat::{deleted, field, MessageId},
    corrupt,
    mentions::{EVERYONE, MENTIONS, ROLE},
    ClientSession, DateTime, Document, MongoResult, Store,
};
use crate::rows;
use intercord_storage::roles::Config;
use mongodb::bson::{doc, Bson};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// A larger number is not told.
const MOST: usize = 100;
/// Rows of `message_mentions` that one read state looks at in all channels
/// together, whether or not they count. So nobody can make another member's
/// read state slow with many mentions, and it holds up nobody else.
const BUDGET: usize = 2_000;
/// Rows of one notice. The older ones of a longer batch do not count.
const BATCH: i64 = 1_000;

/// The messages of a notice, both ends included.
#[derive(Clone, Copy, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Span {
    from: MessageId,
    to: MessageId,
}

impl Span {
    pub(super) fn valid(&self) -> bool {
        self.from <= self.to
    }
}

/// The author of a message, and the targets that it still alerts.
pub(super) struct Alert {
    author: String,
    targets: BTreeSet<String>,
}

/// What counting needs of a row of `message_mentions`.
struct Row {
    channel: String,
    seq: i64,
    author: String,
    reply: Option<String>,
    edited: Option<DateTime>,
}

impl Row {
    fn read(row: &Document) -> MongoResult<Self> {
        let (channel, seq) = place(row)?;
        let reply = row.contains_key("reply").then(|| field(row, "reply"));
        Ok(Self {
            channel,
            seq,
            author: field(row, "author")?.to_owned(),
            reply: reply.transpose()?.map(str::to_owned),
            edited: time(row, "edited")?,
        })
    }
}

fn place(row: &Document) -> MongoResult<(String, i64)> {
    let key = row.get_document("_id").map_err(|_| corrupt())?;
    let seq = key.get_i64("seq").map_err(|_| corrupt())?;
    Ok((field(key, "channel")?.to_owned(), seq))
}

fn time(row: &Document, name: &str) -> MongoResult<Option<DateTime>> {
    let time = row
        .contains_key(name)
        .then(|| row.get_datetime(name).copied());
    time.transpose().map_err(|_| corrupt())
}

/// The targets that mean this membership.
fn meant(config: &Config, member: &str, generation: i64) -> Vec<String> {
    let mut held = config.assignments.iter();
    let held = held.find(|held| held.member == member && held.generation == generation);
    let roles = held.into_iter().flat_map(|held| &held.role_ids);
    let mut meant: Vec<_> = roles.map(|role| format!("{ROLE}{role}")).collect();
    meant.extend([EVERYONE.to_owned(), member.to_owned()]);
    meant
}

/// How many of these mention this membership, except its own.
pub(super) fn mine(alerts: &[Alert], config: &Config, member: &str, generation: i64) -> usize {
    let meant = meant(config, member, generation);
    let alerts = alerts.iter().filter(|alert| alert.author != member);
    let mine = alerts.filter(|alert| meant.iter().any(|target| alert.targets.contains(target)));
    mine.take(MOST).count()
}

impl Store<'_> {
    /// For each of these channels with a mention of the member after the given
    /// sequence, how many there are. Every channel gets the same share of the
    /// budget, and what some of them leave goes to those that need more. Where
    /// it ends early, the number is too small.
    pub(super) fn mentions_after(
        &self,
        session: &mut ClientSession,
        config: &Config,
        (member, generation): (&str, i64),
        mut open: Vec<(&str, i64)>,
    ) -> MongoResult<BTreeMap<String, usize>> {
        let meant = meant(config, member, generation);
        let (mut counts, mut left, mut share) = (BTreeMap::new(), BUDGET, 0);
        while !open.is_empty() {
            let wanted = if share < MOST { MOST } else { share * 4 };
            let next = wanted.min(left / open.len());
            if next <= share {
                break;
            }
            share = next;
            let rows = self.mention_rows(session, &meant, &open, share)?;
            left -= rows.len();
            let keys = rows.iter().map(|row| (row.channel.as_str(), row.seq));
            let edits = self.edits(session, keys.collect())?;
            let mut found: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
            for row in &rows {
                let (looked, count) = found.entry(&row.channel).or_default();
                *looked += 1;
                let holds = edits
                    .get(&(row.channel.clone(), row.seq))
                    .is_some_and(|at| *at == row.edited || row.reply.as_deref() == Some(member));
                *count += usize::from(holds && row.author != member);
            }
            for (channel, (_, count)) in &found {
                if *count > 0 {
                    counts.insert((*channel).to_owned(), (*count).min(MOST));
                }
            }
            open.retain(|(channel, _)| {
                let found = found.get(channel);
                found.is_some_and(|(looked, count)| *looked == share && *count < MOST)
            });
        }
        Ok(counts)
    }

    /// Up to `share` rows with one of these targets after the sequence of each
    /// channel. One query walks a range of the index for each, so mentions in a
    /// channel that is not listed cost nothing.
    fn mention_rows(
        &self,
        session: &mut ClientSession,
        meant: &[String],
        after: &[(&str, i64)],
        share: usize,
    ) -> MongoResult<Vec<Row>> {
        self.still_wanted()?;
        let places = after.iter();
        let places = places.map(|(channel, seq)| doc! {"channel":*channel, "seq":*seq});
        let places: Vec<_> = places.collect();
        // The keys as a whole bound the same range in a community without the
        // index of the upgrade.
        let key = |seq: Bson| {
            doc! {"origin":{"$literal":self.scope.origin},
            "community":{"$literal":self.scope.community_id}, "channel":"$place.channel", "seq":seq}
        };
        let mut wanted = self.scope_filter();
        // No other condition, or rows that fail it would cost without limit.
        wanted.extend(doc! {
            "targets":{"$in":meant},
            "$expr":{"$and":[
                {"$eq":["$_id.channel", "$$channel"]}, {"$gt":["$_id.seq", "$$seq"]},
                {"$gt":["$_id", "$$from"]}, {"$lte":["$_id", "$$to"]},
            ]}
        });
        let rows = vec![
            doc! {"$match":wanted},
            doc! {"$limit":share as i64},
            doc! {"$project":{"author":1, "reply":1, "edited":1}},
        ];
        // It starts from one row that every community has.
        let mut cursor = self
            .db
            .collection::<Document>("policies")
            .aggregate([
                doc! {"$match":{"_id":rows::key(self.scope)}},
                doc! {"$project":{"_id":0, "place":{"$literal":places}}},
                doc! {"$unwind":"$place"},
                doc! {"$lookup":{"from":MENTIONS, "let":{"channel":"$place.channel", "seq":"$place.seq",
                "from":key("$place.seq".into()), "to":key(i64::MAX.into())}, "pipeline":rows, "as":"found"}},
                doc! {"$unwind":"$found"},
                doc! {"$replaceRoot":{"newRoot":"$found"}},
            ])
            .max_time(self.time_left())
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        rows.map(|row| Row::read(&row?)).collect()
    }

    /// When each of these messages was edited. One that is gone is left out.
    fn edits(
        &self,
        session: &mut ClientSession,
        messages: Vec<(&str, i64)>,
    ) -> MongoResult<HashMap<(String, i64), Option<DateTime>>> {
        let mut edits = HashMap::new();
        if messages.is_empty() {
            return Ok(edits);
        }
        self.still_wanted()?;
        let keys = messages.iter();
        let keys: Vec<Bson> = keys
            .map(|(channel, seq)| self.message_key(channel, *seq).into())
            .collect();
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(doc! {"_id":{"$in":keys}})
            .projection(doc! {"editedAt":1, "deletedAt":1})
            .max_time(self.time_left())
            .session(&mut *session)
            .run()?;
        for row in cursor.iter(session) {
            let row = row?;
            if !deleted(&row)? {
                edits.insert(place(&row)?, time(&row, "editedAt")?);
            }
        }
        Ok(edits)
    }

    /// Whom these messages of one channel alert, whether or not they may read it.
    pub(super) fn alerts(
        &self,
        session: &mut ClientSession,
        channel: &str,
        span: Span,
    ) -> MongoResult<Vec<Alert>> {
        self.still_wanted()?;
        let [from, to] = [span.from, span.to].map(|id| self.message_key(channel, id.0));
        let mut cursor = self
            .db
            .collection::<Document>(MENTIONS)
            .find(doc! {"_id":{"$gte":from, "$lte":to}})
            .sort(doc! {"_id":-1})
            .limit(BATCH)
            .max_time(self.time_left())
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        let rows: Vec<_> = rows
            .map(|row| self.mentioned(&row?, channel))
            .collect::<MongoResult<_>>()?;
        let edits = self.edits(
            session,
            rows.iter().map(|(seq, _)| (channel, *seq)).collect(),
        )?;
        let alerts = rows.into_iter().filter_map(|(seq, row)| {
            let current = *edits.get(&(channel.to_owned(), seq))? == row.edited;
            Some(Alert {
                author: row.author,
                targets: if current {
                    row.targets
                } else {
                    row.reply.into_iter().collect()
                },
            })
        });
        Ok(alerts.collect())
    }
}
