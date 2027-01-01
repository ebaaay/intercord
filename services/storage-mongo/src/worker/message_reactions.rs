//! Reactions: who may add and remove them, and how they are counted.
//!
//! Every member adds and removes their own. The first use of an emoji on a
//! message needs `ADD_REACTIONS`, and joining it only needs reading rights.
//! `MANAGE_MESSAGES` removes the reactions of others. All of this is as in
//! Discord.
//!
//! `message_reactions` has one row for each member who reacted to a message,
//! with all their emoji, and one row without a member with the counts. So a
//! page reads two rows for each message, however many people reacted, and a
//! message never has more rows than there are members.
use super::{
    chat::{exact_key, tagged_hash, Message, MessageId, RateLimit},
    chat_commands::{TextChannel, TextGrant},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    message_actions::{manages, Receipt},
    message_changes::Change,
    pairwise, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    ClientSession, DateTime, Document, Failure, Layout, MongoResult, Reply, Store,
};
use intercord_storage::roles::{self, Action, Config};
use mongodb::bson::{doc, Bson};
use serde::{de::Error as _, Deserialize, Deserializer, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

const REACTIONS: &str = "message_reactions";
const LIMITS: &str = "reaction_limits";
pub(super) const REMOVE_EVENT: &str = "reactions_removed";
/// Different emoji on one message. Discord has the same limit.
const MAX_EMOJI: usize = 20;
/// Members in one answer about who reacted.
const PAGE: usize = 100;
/// Each change takes this long to be allowed again, and a member who has made
/// none for a while may make `BURST` at once.
const CHANGE_MS: i64 = 500;
const BURST: i64 = 20;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<React>(),
        member::<RemoveReactions>(),
        member::<Reactors>(),
    ],
    // Both start empty, and MongoDB creates them with the first reaction.
    collections: &[
        optional(REACTIONS, read::message_reactions),
        optional(LIMITS, read::reaction_limits),
    ],
};

/// One emoji in the one spelling that is stored. Others for the same emoji,
/// such as a heart without its variation selector, are accepted and replaced.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Emoji(pub(super) &'static str);

impl Emoji {
    pub(super) fn parse(raw: &str) -> Option<Self> {
        emojis::get(raw).map(|emoji| Self(emoji.as_str()))
    }

    pub(super) fn as_str(self) -> &'static str {
        self.0
    }

    /// A stored emoji. A newer worker may know more of them than this one, so
    /// its rows are read as text, and only their shape is checked.
    pub(super) fn stored(row: &Document) -> MongoResult<&str> {
        let emoji = row.get_str("emoji").map_err(|_| corrupt())?;
        if emoji.is_empty() || emoji.len() > 64 || emoji.is_ascii() {
            return Err(corrupt());
        }
        Ok(emoji)
    }
}

impl<'de> Deserialize<'de> for Emoji {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        Self::parse(&String::deserialize(input)?).ok_or_else(|| D::Error::custom("unknown emoji"))
    }
}

/// One emoji below a message, as one member sees it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Reaction {
    emoji: String,
    count: i64,
    /// Whether this member is one of them.
    me: bool,
}

#[cfg(test)]
impl Reaction {
    /// As many reactions as one message can have, each with the longest emoji
    /// and count.
    pub(super) fn widest() -> Vec<Self> {
        let emoji = emojis::iter().flat_map(|emoji| emoji.skin_tones().into_iter().flatten());
        let mut emoji: Vec<_> = emoji.map(|emoji| emoji.as_str()).collect();
        emoji.sort_by_key(|emoji| std::cmp::Reverse(emoji.len()));
        let widest = emoji.into_iter().take(MAX_EMOJI);
        widest
            .map(|emoji| Self {
                emoji: emoji.into(),
                count: i64::MAX,
                me: false,
            })
            .collect()
    }
}

/// Say whether the member's own reaction with this emoji is there. It is there
/// or not afterwards, so a repeated request changes nothing and needs no nonce.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct React {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub emoji: Emoji,
    pub reacted: bool,
}

request!(
    React,
    "react",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1",
        "emoji": "👍", "reacted": true }
);

/// Remove reactions as a moderator: all of them, those with one emoji, or one
/// member's with one emoji.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RemoveReactions {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub nonce: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub emoji: Option<Emoji>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub member: Option<String>,
}

request!(
    RemoveReactions,
    "reactions_remove",
    optional: ["emoji", "member"],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1", "nonce": "n1",
        "emoji": "👍", "member": format!("m_{}", "a".repeat(43)) }
);

/// Who reacted with one emoji, in the order of the member keys.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Reactors {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub emoji: Emoji,
    /// The last member of the page before.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub after: Option<String>,
}

request!(
    Reactors,
    "reactors",
    optional: ["after"],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1",
        "emoji": "👍", "after": format!("m_{}", "a".repeat(43)) }
);

/// Whether a member may use an emoji that a message does not have yet. The
/// member directory shows this, so it must say what the `react` command does.
pub(super) fn may_start(
    config: &Config,
    member: (&str, i64),
    owner: &str,
    channel: &str,
) -> MongoResult<bool> {
    let bits = roles::permissions(config, Some(member), Some(owner), channel, Action::React)
        .map_err(|_| corrupt())?;
    Ok(bits & roles::ADD_REACTIONS != 0)
}

impl MemberCommand for React {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    // Discord lets a timed-out member remove their own reaction, but not add
    // one. The distinction is enforced again in `run` inside the transaction.
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: TextGrant) -> MongoResult<Reply> {
        if input.reacted && ctx.timed_out_until.is_some() {
            return Ok(Err(Failure::Denied));
        }
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        let may_start = may_start(&granted.config, actor, &granted.owner, &input.channel)?;
        ctx.store
            .react(ctx.session, input, &ctx.actor.member, may_start)
    }
}

impl MemberCommand for RemoveReactions {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel)
            || !valid_id(&self.nonce)
            || self.member.as_deref().is_some_and(|id| !pairwise(id))
            || (self.member.is_some() && self.emoji.is_none())
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: TextGrant) -> MongoResult<Reply> {
        if !manages(ctx, &granted, &input.channel)? {
            return Ok(Err(Failure::Denied));
        }
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        ctx.store.remove_reactions(ctx.session, input, actor)
    }
}

impl MemberCommand for Reactors {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) || self.after.as_deref().is_some_and(|id| !pairwise(id)) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, _: TextGrant) -> MongoResult<Reply> {
        ctx.store.reactors(ctx.session, input)
    }
}

/// The next allowed time after one more change, or how long to wait for it.
/// `until` is when a member has their whole allowance back. One further ahead
/// than any change could put it comes from a wrong clock and counts for nothing.
fn allowance(until: Option<i64>, now: i64) -> Result<i64, RateLimit> {
    let full = BURST * CHANGE_MS;
    let until = until.filter(|until| (now..=now + full).contains(until));
    let next = until.unwrap_or(now) + CHANGE_MS;
    match next - now - full {
        wait_ms @ 1.. => Err(RateLimit {
            wait_ms,
            slowmode: false,
        }),
        _ => Ok(next),
    }
}

/// The entries of a row, which has at least one and names each emoji once.
fn entries(row: &Document) -> MongoResult<Vec<&Document>> {
    let values = row.get_array("emojis").map_err(|_| corrupt())?;
    let entries: Vec<_> = values.iter().filter_map(Bson::as_document).collect();
    if row.len() != 2 || entries.is_empty() || entries.len() != values.len() {
        return Err(corrupt());
    }
    for (index, entry) in entries.iter().enumerate() {
        let emoji = Emoji::stored(entry)?;
        if entry.len() != 2
            || index >= MAX_EMOJI
            || entries[..index]
                .iter()
                .any(|earlier| earlier.get_str("emoji") == Ok(emoji))
        {
            return Err(corrupt());
        }
    }
    Ok(entries)
}

/// The emoji of a message in the order of their first use.
pub(super) fn counts(row: &Document) -> MongoResult<Vec<(String, i64)>> {
    let entries = entries(row)?.into_iter();
    entries
        .map(|entry| {
            let count = entry.get_i64("count").ok().filter(|count| *count > 0);
            Ok((Emoji::stored(entry)?.to_owned(), count.ok_or_else(corrupt)?))
        })
        .collect()
}

/// The emoji that one member used, oldest first.
pub(super) fn own(row: &Document) -> MongoResult<Vec<(String, DateTime)>> {
    let entries = entries(row)?.into_iter();
    entries
        .map(|entry| {
            let at = *entry.get_datetime("at").map_err(|_| corrupt())?;
            Ok((Emoji::stored(entry)?.to_owned(), at))
        })
        .collect()
}

fn count_entries(counts: &[(String, i64)]) -> Bson {
    let entries = counts.iter();
    entries
        .map(|(emoji, count)| doc! {"emoji":emoji, "count":count})
        .collect()
}

fn own_entries(own: &[(String, DateTime)]) -> Bson {
    let entries = own.iter();
    entries
        .map(|(emoji, at)| doc! {"emoji":emoji, "at":at})
        .collect()
}

/// Take `gone` members away from one emoji, which disappears with the last.
fn subtract(counts: &mut Vec<(String, i64)>, emoji: &str, gone: i64) -> MongoResult<()> {
    let entry = counts.iter_mut().find(|entry| entry.0 == emoji);
    let entry = entry.ok_or_else(corrupt)?;
    entry.1 -= gone;
    if entry.1 < 0 {
        return Err(corrupt());
    }
    counts.retain(|entry| entry.1 > 0);
    Ok(())
}

impl Layout<'_> {
    /// The row with the counts has an empty member, which sorts before all
    /// others.
    pub(super) fn reaction_key(
        &self,
        channel: &str,
        seq: i64,
        member: impl Into<Bson>,
    ) -> Document {
        let mut key = self.message_key(channel, seq);
        key.insert("member", member);
        key
    }
}

impl Store<'_> {
    /// The members' rows of one message, after this member.
    fn reaction_rows(&self, channel: &str, seq: i64, after: &str) -> Document {
        doc! {"_id":{
            "$gt":self.reaction_key(channel, seq, after),
            "$lt":self.reaction_key(channel, seq, Bson::MaxKey)
        }}
    }

    fn reaction_counts(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<Vec<(String, i64)>> {
        let key = self.reaction_key(channel, seq, "");
        let Some(row) = self.read(session, REACTIONS, key.clone())? else {
            return Ok(Vec::new());
        };
        exact_key(&row, key)?;
        counts(&row)
    }

    fn own_reactions(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        member: &str,
    ) -> MongoResult<Vec<(String, DateTime)>> {
        let key = self.reaction_key(channel, seq, member);
        let Some(row) = self.read(session, REACTIONS, key.clone())? else {
            return Ok(Vec::new());
        };
        exact_key(&row, key)?;
        own(&row)
    }

    /// Store a member's emoji or the counts. Nothing left means no row.
    fn save_reactions(
        &self,
        session: &mut ClientSession,
        key: Document,
        emojis: Bson,
    ) -> MongoResult<()> {
        let reactions = self.db.collection::<Document>(REACTIONS);
        if emojis.as_array().is_some_and(Vec::is_empty) {
            reactions
                .delete_one(doc! {"_id":key})
                .session(session)
                .run()?;
        } else {
            reactions
                .replace_one(doc! {"_id":&key}, doc! {"_id":&key, "emojis":emojis})
                .upsert(true)
                .session(session)
                .run()?;
        }
        Ok(())
    }

    /// Put the reactions below these messages, as this member sees them. The same
    /// message may be there twice: in the page and among what changed.
    pub(super) fn add_reactions(
        &self,
        session: &mut ClientSession,
        channel: &str,
        member: &str,
        mut messages: Vec<(i64, &mut Message)>,
    ) -> MongoResult<()> {
        if messages.is_empty() {
            return Ok(());
        }
        let sequences: BTreeSet<_> = messages.iter().map(|(seq, _)| *seq).collect();
        let keys: Vec<_> = sequences
            .iter()
            .flat_map(|seq| ["", member].map(|member| self.reaction_key(channel, *seq, member)))
            .collect();
        let mut cursor = self
            .db
            .collection::<Document>(REACTIONS)
            .find(doc! {"_id":{"$in":keys}})
            // The counts of a message come before the member's own row.
            .sort(doc! {"_id":1})
            .session(&mut *session)
            .run()?;
        let mut shown = BTreeMap::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let seq = key.get_i64("seq").map_err(|_| corrupt())?;
            if key.get_str("member") == Ok("") {
                exact_key(&row, self.reaction_key(channel, seq, ""))?;
                shown.insert(seq, as_seen(counts(&row)?, &[]));
                continue;
            }
            exact_key(&row, self.reaction_key(channel, seq, member))?;
            let reactions: &mut Vec<Reaction> = shown.get_mut(&seq).ok_or_else(corrupt)?;
            for (emoji, _) in own(&row)? {
                let entry = reactions.iter_mut().find(|entry| entry.emoji == emoji);
                entry.ok_or_else(corrupt)?.me = true;
            }
        }
        for (seq, message) in &mut messages {
            message.reactions = shown.get(seq).cloned().unwrap_or_default();
        }
        Ok(())
    }

    /// Erase the reactions of a message that is being deleted.
    pub(super) fn drop_reactions(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<i64> {
        let members = self.reaction_rows(channel, seq, "");
        let reactions = self.db.collection::<Document>(REACTIONS);
        let gone = reactions
            .delete_many(members)
            .session(&mut *session)
            .run()?;
        let counts = self.reaction_key(channel, seq, "");
        reactions
            .delete_one(doc! {"_id":counts})
            .session(session)
            .run()?;
        i64::try_from(gone.deleted_count).map_err(|_| corrupt())
    }

    /// Take one from the member's allowance, which votes and interest in events share.
    pub(super) fn spend_reaction(
        &self,
        session: &mut ClientSession,
        member: &str,
        now: DateTime,
    ) -> MongoResult<Option<RateLimit>> {
        let mut key = rows::key(self.scope);
        key.insert("member", member);
        let until = match self.read(session, LIMITS, key.clone())? {
            Some(row) => {
                exact_key(&row, key.clone())?;
                if row.len() != 2 {
                    return Err(corrupt());
                }
                let until = row.get_datetime("until").map_err(|_| corrupt())?;
                Some(until.timestamp_millis())
            }
            None => None,
        };
        let next = match allowance(until, now.timestamp_millis()) {
            Ok(next) => DateTime::from_millis(next),
            Err(limit) => return Ok(Some(limit)),
        };
        self.db
            .collection::<Document>(LIMITS)
            .replace_one(doc! {"_id":&key}, doc! {"_id":&key, "until":next})
            .upsert(true)
            .session(session)
            .run()?;
        Ok(None)
    }

    fn react(
        &self,
        session: &mut ClientSession,
        request: &React,
        member: &str,
        may_start: bool,
    ) -> MongoResult<Reply> {
        let React {
            channel,
            message: MessageId(seq),
            emoji: Emoji(emoji),
            reacted,
            ..
        } = request;
        if self.live_row(session, channel, *seq)?.is_none() {
            return Ok(Err(Failure::NotFound));
        }
        let mut counts = self.reaction_counts(session, channel, *seq)?;
        let mut own = self.own_reactions(session, channel, *seq, member)?;
        let answer = |changed: bool, counts: Vec<(String, i64)>, own: &[(String, DateTime)]| json!({"ok":true, "changed":changed, "reactions":as_seen(counts, own)});
        if own.iter().any(|entry| entry.0 == *emoji) == *reacted {
            // This retry may be seeing the change made by the same request.
            return Ok(Ok(answer(self.commit_was_unclear(), counts, &own)));
        }
        let now = DateTime::now();
        if *reacted {
            if let Some(entry) = counts.iter_mut().find(|entry| entry.0 == *emoji) {
                entry.1 += 1;
            } else if !may_start {
                return Ok(Err(Failure::Denied));
            } else if counts.len() >= MAX_EMOJI {
                return Ok(Err(Failure::Conflict));
            } else {
                counts.push(((*emoji).to_owned(), 1));
            }
            own.push(((*emoji).to_owned(), now));
        } else {
            subtract(&mut counts, emoji, 1)?;
            own.retain(|entry| entry.0 != *emoji);
        }
        if let Some(limit) = self.spend_reaction(session, member, now)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        let key = self.reaction_key(channel, *seq, member);
        self.save_reactions(session, key, own_entries(&own))?;
        let key = self.reaction_key(channel, *seq, "");
        self.save_reactions(session, key, count_entries(&counts))?;
        self.record_change(session, channel, *seq, Change::Update, now)?;
        Ok(Ok(answer(true, counts, &own)))
    }

    fn remove_reactions(
        &self,
        session: &mut ClientSession,
        request: &RemoveReactions,
        (actor, generation): (&str, i64),
    ) -> MongoResult<Reply> {
        let RemoveReactions {
            channel,
            message: MessageId(seq),
            nonce,
            emoji,
            member,
            ..
        } = request;
        let key = self.message_nonce(channel, actor, nonce.as_str());
        let hash = tagged_hash(3, &(seq, emoji, member))?;
        let repeated = match self.receipt(session, &key, "reactions", *seq, Some(&hash))? {
            Receipt::New => false,
            Receipt::Repeated => true,
            Receipt::Gone => return Ok(Err(Failure::NotFound)),
            Receipt::Other => return Ok(Err(Failure::Conflict)),
        };
        if self.live_row(session, channel, *seq)?.is_none() {
            return Ok(Err(Failure::NotFound));
        }
        let mut counts = self.reaction_counts(session, channel, *seq)?;
        let used = |emoji: Emoji| counts.iter().any(|entry| entry.0 == emoji.0);
        let mut own = match (emoji, member) {
            (Some(_), Some(member)) => self.own_reactions(session, channel, *seq, member)?,
            _ => Vec::new(),
        };
        let nothing = match (emoji, member) {
            (Some(emoji), Some(_)) => !own.iter().any(|entry| entry.0 == emoji.0),
            (Some(emoji), None) => !used(*emoji),
            _ => counts.is_empty(),
        };
        let changed = !repeated && !nothing;
        let now = DateTime::now();
        if !repeated {
            // Even an empty removal writes a receipt, so it spends allowance
            // and is ordered with permission changes and reaction writes.
            if let Some(limit) = self.spend_reaction(session, actor, now)? {
                return Ok(Err(Failure::RateLimited(limit)));
            }
            let seen = self.counter(session)?;
            self.advance(session, seen, doc! {"next":1_i64})?;
        }
        if changed {
            match (emoji, member) {
                (Some(Emoji(emoji)), Some(member)) => {
                    own.retain(|entry| entry.0 != *emoji);
                    subtract(&mut counts, emoji, 1)?;
                    let key = self.reaction_key(channel, *seq, member.as_str());
                    self.save_reactions(session, key, own_entries(&own))?;
                }
                (Some(Emoji(emoji)), None) => {
                    let gone = self.withdraw_emoji(session, channel, *seq, emoji)?;
                    subtract(&mut counts, emoji, gone)?;
                    if counts.iter().any(|entry| entry.0 == *emoji) {
                        return Err(corrupt());
                    }
                }
                _ => {
                    self.drop_reactions(session, channel, *seq)?;
                    counts.clear();
                }
            }
            let key = self.reaction_key(channel, *seq, "");
            self.save_reactions(session, key, count_entries(&counts))?;
            self.record_change(session, channel, *seq, Change::Update, now)?;
            self.audit_removal(session, request, (actor, generation), now)?;
        }
        if !repeated {
            self.db
                .collection::<Document>("nonces")
                .insert_one(doc! {"_id":key, "seq":seq, "kind":"reactions", "hash":hash})
                .session(&mut *session)
                .run()?;
        }
        let own = self.own_reactions(session, channel, *seq, actor)?;
        Ok(Ok(json!({
            "ok":true, "changed":changed || self.commit_was_unclear(),
            "reactions":as_seen(counts, &own)
        })))
    }

    /// Take one emoji out of every member's row, and count them.
    fn withdraw_emoji(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        emoji: &str,
    ) -> MongoResult<i64> {
        let reactions = self.db.collection::<Document>(REACTIONS);
        let mut only = self.reaction_rows(channel, seq, "");
        only.extend(doc! {"emojis":{"$size":1}, "emojis.0.emoji":emoji});
        let removed = reactions.delete_many(only).session(&mut *session).run()?;
        let mut among = self.reaction_rows(channel, seq, "");
        among.insert("emojis.emoji", emoji);
        let kept = reactions
            .update_many(among, doc! {"$pull":{"emojis":{"emoji":emoji}}})
            .session(&mut *session)
            .run()?;
        i64::try_from(removed.deleted_count + kept.modified_count).map_err(|_| corrupt())
    }

    fn audit_removal(
        &self,
        session: &mut ClientSession,
        request: &RemoveReactions,
        (actor, generation): (&str, i64),
        now: DateTime,
    ) -> MongoResult<()> {
        let (channel, MessageId(seq)) = (request.channel.as_str(), request.message);
        // The receipt allows each nonce of a member once in a channel.
        let mut key = rows::key(self.scope);
        key.extend(doc! {
            "event":REMOVE_EVENT, "channel":channel, "actor":actor, "nonce":&request.nonce
        });
        let mut row = doc! {
            "_id":key, "event":REMOVE_EVENT, "actor":actor, "actorGeneration":generation,
            "channel":channel, "seq":seq, "createdAt":now
        };
        if let Some(Emoji(emoji)) = request.emoji {
            row.insert("emoji", emoji);
        }
        if let Some(member) = &request.member {
            row.insert("target", member);
        }
        self.db
            .collection::<Document>("audit")
            .insert_one(row)
            .session(session)
            .run()?;
        Ok(())
    }

    fn reactors(&self, session: &mut ClientSession, request: &Reactors) -> MongoResult<Reply> {
        let Reactors {
            channel,
            message: MessageId(seq),
            emoji: Emoji(emoji),
            after,
            ..
        } = request;
        if self.live_row(session, channel, *seq)?.is_none() {
            return Ok(Err(Failure::NotFound));
        }
        let mut filter = self.reaction_rows(channel, *seq, after.as_deref().unwrap_or(""));
        filter.insert("emojis.emoji", emoji);
        let mut cursor = self
            .db
            .collection::<Document>(REACTIONS)
            .find(filter)
            .sort(doc! {"_id":1})
            .limit(PAGE as i64 + 1)
            .session(&mut *session)
            .run()?;
        let mut members = Vec::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let member = key.get_str("member").map_err(|_| corrupt())?;
            exact_key(&row, self.reaction_key(channel, *seq, member))?;
            if !pairwise(member) {
                return Err(corrupt());
            }
            own(&row)?;
            members.push(member.to_owned());
        }
        let more = members.len() > PAGE;
        members.truncate(PAGE);
        Ok(Ok(json!({"ok":true, "members":members, "more":more})))
    }
}

fn as_seen(counts: Vec<(String, i64)>, own: &[(String, DateTime)]) -> Vec<Reaction> {
    let counts = counts.into_iter();
    counts
        .map(|(emoji, count)| Reaction {
            me: own.iter().any(|entry| entry.0 == emoji),
            emoji,
            count,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The gateway and the client read the same file.
    #[test]
    fn emoji_have_one_stored_spelling() {
        let vectors: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/reaction-emoji.json")).unwrap();
        for pair in vectors["accepted"].as_array().unwrap() {
            let [raw, stored] = [&pair[0], &pair[1]].map(|text| text.as_str().unwrap());
            for spelling in [raw, stored] {
                let parsed = Emoji::parse(spelling).map(|emoji| emoji.0);
                assert_eq!(parsed, Some(stored), "{raw}");
            }
        }
        let refused = ["malformed", "unknown"].map(|kind| vectors[kind].as_array().unwrap());
        for raw in refused.into_iter().flatten() {
            assert_eq!(Emoji::parse(raw.as_str().unwrap()), None, "{raw}");
        }
    }

    #[test]
    fn every_known_emoji_can_be_stored_and_read() {
        let mut known = 0;
        for emoji in emojis::iter() {
            let tones = emoji.skin_tones().into_iter().flatten();
            for emoji in tones.chain([emoji]) {
                let parsed = Emoji::parse(emoji.as_str()).unwrap();
                assert_eq!(parsed.0, emoji.as_str());
                assert_eq!(Emoji::stored(&doc! {"emoji":parsed.0}).unwrap(), parsed.0);
                known += 1;
            }
        }
        assert!(known > 3_900);
    }

    #[test]
    fn twenty_changes_at_once_and_then_two_a_second() {
        let start = 1_000_000;
        let mut until = None;
        for _ in 0..20 {
            until = Some(allowance(until, start).unwrap());
        }
        let limit = |wait_ms| RateLimit {
            wait_ms,
            slowmode: false,
        };
        assert_eq!(allowance(until, start), Err(limit(500)));
        assert_eq!(allowance(until, start + 499), Err(limit(1)));
        assert_eq!(allowance(until, start + 500), Ok(start + 10_500));
        // A long pause gives back twenty and no more.
        assert_eq!(allowance(until, start + 99_000), Ok(start + 99_500));
        // A clock that was far ahead does not lock anyone out.
        assert_eq!(allowance(Some(i64::MAX), start), Ok(start + 500));
    }

    #[test]
    fn malformed_rows_are_corrupt() {
        let at = DateTime::from_millis(1);
        let row = |emojis: Vec<Document>| doc! {"_id":{}, "emojis":emojis};
        assert!(counts(&row(vec![doc! {"emoji":"👍", "count":1_i64}])).is_ok());
        assert!(own(&row(vec![doc! {"emoji":"👍", "at":at}])).is_ok());
        for bad in [
            vec![],
            vec![doc! {"emoji":"👍", "count":0_i64}],
            vec![doc! {"emoji":"👍", "count":1}],
            vec![doc! {"emoji":"", "count":1_i64}],
            vec![doc! {"emoji":"a", "count":1_i64}],
            vec![doc! {"emoji":"👍".repeat(17), "count":1_i64}],
            vec![doc! {"emoji":"👍", "count":1_i64, "by":"x"}],
            vec![doc! {"emoji":"👍", "count":1_i64}; 2],
        ] {
            assert!(counts(&row(bad.clone())).is_err(), "{bad:?}");
        }
        assert!(own(&row(vec![doc! {"emoji":"👍", "at":1}])).is_err());
        let many = |n: usize| {
            let known = emojis::iter().take(n);
            row(known
                .map(|emoji| doc! {"emoji":emoji.as_str(), "count":1_i64})
                .collect())
        };
        assert!(counts(&many(20)).is_ok());
        assert!(counts(&many(21)).is_err());
        assert!(counts(&doc! {"_id":{}, "emojis":["👍"]}).is_err());
        assert!(counts(&doc! {"_id":{}, "emojis":"👍"}).is_err());
    }
}
