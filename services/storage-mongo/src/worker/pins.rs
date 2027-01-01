//! Pinned messages of text and announcement channels.
//!
//! `PIN_MESSAGES` alone pins and unpins, whoever wrote the message, and everyone
//! who can read the channel sees the list. A channel has at most 250. All of
//! this is as in Discord. A message is pinned or not, so a repeated request
//! changes nothing and needs no nonce.
//!
//! `message_pins` has one row for each pinned message, under the message's own
//! key. So one short key range holds all pins of a channel, and it is read and
//! sorted without an index of its own.
use super::{
    audit_log,
    chat::{exact_key, field, timestamp, Message, MessageId},
    chat_commands::{TextChannel, TextGrant},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    message_actions::{json_bytes, PAGE_REPLY_BYTES},
    message_changes::Change,
    pairwise,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    ClientSession, DateTime, Document, Failure, Layout, MongoResult, Reply, Store,
};
use intercord_storage::roles::{self, Action};
use mongodb::bson::{doc, Bson};
use serde::{de::Error as _, Deserialize, Deserializer, Serialize};
use serde_json::json;
use std::collections::BTreeSet;

const PINS: &str = "message_pins";
/// Pinned messages in one channel.
pub(super) const MAX_PINS: usize = 250;
/// Pins in one answer.
const PAGE: usize = 50;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Pin>(), member::<Pins>()],
    // Starts empty, and MongoDB creates it with the first pin.
    collections: &[optional(PINS, read::message_pins)],
};

/// Say whether the message should be pinned.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pin {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub pinned: bool,
}

request!(
    Pin,
    "pin",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1", "pinned": true }
);

/// The pinned messages, the last pinned first.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pins {
    pub session: Digest,
    pub channel: String,
    /// The `pinnedAt` of the last pin of the page before.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub before: Option<PinnedAt>,
    /// Also the stickers. Older gateways refuse a message with them.
    #[serde(default)]
    pub stickers: bool,
}

request!(
    Pins,
    "pins",
    optional: ["before", "stickers"],
    example: { "session": "b".repeat(64), "channel": "general", "stickers": true,
        "before": "2026-12-31T00:00:00.000Z" }
);

/// When a message was pinned, in the one spelling of the answers.
#[derive(Clone, Copy)]
pub(super) struct PinnedAt(DateTime);

impl<'de> Deserialize<'de> for PinnedAt {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(input)?;
        DateTime::parse_rfc3339_str(&raw)
            .ok()
            .filter(|at| timestamp(*at).is_ok_and(|text| text == raw))
            .map(Self)
            .ok_or_else(|| D::Error::custom("invalid time"))
    }
}

/// Whether the member may pin and unpin the messages of this channel.
pub(super) fn may_pin(ctx: &Context<'_>, granted: &TextGrant, channel: &str) -> MongoResult<bool> {
    let permissions = roles::permissions(
        &granted.config,
        Some((&ctx.actor.member, ctx.actor.revision)),
        Some(&granted.owner),
        channel,
        Action::Pin,
    )
    .map_err(|_| corrupt())?;
    Ok(permissions & roles::PIN_MESSAGES != 0)
}

impl MemberCommand for Pin {
    type Input = Self;
    type Policy = TextChannel;
    /// The write moves the counter, as for an edit.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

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
        if !may_pin(ctx, &granted, &input.channel)? {
            return Ok(Err(Failure::Denied));
        }
        ctx.store.pin(ctx.session, input, &ctx.actor.member)
    }
}

impl MemberCommand for Pins {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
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

    fn run(input: &Self, ctx: &mut Context<'_>, _: TextGrant) -> MongoResult<Reply> {
        ctx.store.pins(ctx.session, input)
    }
}

/// A row of `message_pins`.
pub(super) struct Pinned {
    pub(super) seq: i64,
    pub(super) by: String,
    pub(super) at: DateTime,
}

/// A pin as the reader of a page gets it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Shown {
    pinned_at: String,
    by: String,
    message: Message,
}

impl Layout<'_> {
    pub(super) fn pinned(&self, row: &Document, channel: &str) -> MongoResult<Pinned> {
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let seq = key.get_i64("seq").map_err(|_| corrupt())?;
        exact_key(row, self.message_key(channel, seq))?;
        let by = field(row, "by")?.to_owned();
        let at = *row.get_datetime("at").map_err(|_| corrupt())?;
        timestamp(at)?;
        if row.len() != 3 || seq <= 0 || !pairwise(&by) {
            return Err(corrupt());
        }
        Ok(Pinned { seq, by, at })
    }
}

impl Store<'_> {
    fn pin_rows(
        &self,
        session: &mut ClientSession,
        channel: &str,
        which: Document,
    ) -> MongoResult<Vec<Pinned>> {
        let mut cursor = self
            .db
            .collection::<Document>(PINS)
            .find(doc! {"_id":which})
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        rows.map(|row| self.pinned(&row?, channel)).collect()
    }

    /// Every pin of the channel, the last one first. A worker from before pins
    /// leaves the row of a message that it deletes, so look at the message too.
    fn channel_pins(&self, session: &mut ClientSession, channel: &str) -> MongoResult<Vec<Pinned>> {
        let every = doc! {
            "$gte":self.message_key(channel, 1), "$lte":self.message_key(channel, i64::MAX)
        };
        let mut pins = self.pin_rows(session, channel, every)?;
        pins.sort_unstable_by_key(|pin| std::cmp::Reverse(pin.at));
        Ok(pins)
    }

    /// Which of these messages are pinned.
    pub(super) fn pinned_among(
        &self,
        session: &mut ClientSession,
        channel: &str,
        sequences: &BTreeSet<i64>,
    ) -> MongoResult<BTreeSet<i64>> {
        if sequences.is_empty() {
            return Ok(BTreeSet::new());
        }
        let keys = sequences.iter().map(|seq| self.message_key(channel, *seq));
        let keys: Vec<_> = keys.collect();
        let pins = self.pin_rows(session, channel, doc! {"$in":keys})?;
        Ok(pins.into_iter().map(|pin| pin.seq).collect())
    }

    /// Unpin a message that is being deleted. The log has no entry for that.
    pub(super) fn drop_pin(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(PINS)
            .delete_one(doc! {"_id":self.message_key(channel, seq)})
            .session(session)
            .run()?;
        Ok(())
    }

    fn pin(&self, session: &mut ClientSession, request: &Pin, actor: &str) -> MongoResult<Reply> {
        let Pin {
            channel,
            message: MessageId(seq),
            pinned,
            ..
        } = request;
        let Some(row) = self.live_row(session, channel, *seq)? else {
            return Ok(Err(Failure::NotFound));
        };
        let message = self.message(&row, channel, *seq)?;
        let pins = self.channel_pins(session, channel)?;
        if pins.iter().any(|pin| pin.seq == *seq) == *pinned {
            // This retry may be seeing the change made by the same request.
            let changed = self.commit_was_unclear();
            return Ok(Ok(json!({"ok":true, "changed":changed})));
        }
        let now = DateTime::now();
        if let Some(limit) = self.changes_limited(session, channel, actor, now)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let mut left_behind = Vec::new();
        if *pinned && pins.len() >= MAX_PINS {
            let sequences = pins.iter().map(|pin| pin.seq).collect();
            let live = self.existing_messages(session, channel, &sequences)?;
            if live.len() >= MAX_PINS {
                return Ok(Err(Failure::Conflict));
            }
            left_behind.extend(sequences.into_iter().filter(|seq| !live.contains_key(seq)));
        }
        // Everything that can take the right away moves the same row, and so do a
        // deletion and another pin. One of them runs again and sees the other.
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        for seq in left_behind {
            self.drop_pin(session, channel, seq)?;
        }
        if *pinned {
            // Different for each pin of the channel, so that a page can end at it.
            let after = pins.first().map(|pin| pin.at.timestamp_millis() + 1);
            let at = after.map_or(now, |after| now.max(DateTime::from_millis(after)));
            self.db
                .collection::<Document>(PINS)
                .insert_one(doc! {"_id":self.message_key(channel, *seq), "by":actor, "at":at})
                .session(&mut *session)
                .run()?;
        } else {
            self.drop_pin(session, channel, *seq)?;
        }
        self.record_change(session, channel, *seq, Change::Update, now)?;
        self.count_change(session, channel, actor, now)?;
        let id = MessageId(*seq).to_string();
        let (action, old, new) = if *pinned {
            (audit_log::Action::MessagePin, None, Some(id))
        } else {
            (audit_log::Action::MessageUnpin, Some(id), None)
        };
        let entry = audit_log::Entry {
            action,
            actor: Some(actor),
            target: Some(&message.author_id),
            channel: Some(channel),
            reason: None,
            count: None,
            changes: vec![audit_log::Change::new(audit_log::MESSAGE_ID, old, new)],
        };
        self.log(session, entry)?;
        Ok(Ok(json!({"ok":true, "changed":true})))
    }

    fn pins(&self, session: &mut ClientSession, request: &Pins) -> MongoResult<Reply> {
        let channel = request.channel.as_str();
        let mut pins = self.channel_pins(session, channel)?;
        if let Some(PinnedAt(before)) = request.before {
            pins.retain(|pin| pin.at < before);
        }
        // One more than a page, to know whether there is a next one.
        let mut shown = Vec::new();
        for pins in pins.chunks(PAGE + 1) {
            let sequences = pins.iter().map(|pin| pin.seq).collect();
            let mut messages = self.existing_messages(session, channel, &sequences)?;
            for pin in pins {
                let Some(message) = messages.remove(&pin.seq) else {
                    continue;
                };
                shown.push(Shown {
                    pinned_at: timestamp(pin.at)?,
                    by: pin.by.clone(),
                    message,
                });
            }
            if shown.len() > PAGE {
                break;
            }
        }
        let messages = shown.iter_mut().map(|pin| &mut pin.message);
        self.mark_deleted_parents(session, channel, messages)?;
        if request.stickers {
            let messages = shown.iter_mut().map(|pin| &mut pin.message);
            self.add_stickers(session, channel, messages)?;
        }
        Ok(Ok(pins_reply(&shown)?))
    }
}

/// As many pins as fit in one answer, which stays below the gateway's limit.
fn pins_reply(pins: &[Shown]) -> MongoResult<serde_json::Value> {
    let mut bytes = json_bytes(&json!({"ok":true, "pins":[], "more":false}))?;
    let mut fit = 0;
    for pin in pins.iter().take(PAGE) {
        bytes += json_bytes(pin)? + 1;
        if bytes > PAGE_REPLY_BYTES {
            break;
        }
        fit += 1;
    }
    if fit == 0 && !pins.is_empty() {
        return Err(corrupt());
    }
    Ok(json!({"ok":true, "pins":pins[..fit], "more":fit < pins.len()}))
}

/// For `--verify`: the message that such an entry of the audit log names, and
/// whether it was pinned or unpinned.
pub(super) fn logged(entry: &Document) -> Option<(&str, i64, bool)> {
    let pinned = match entry.get_i32("action").ok()? {
        action if action == audit_log::Action::MessagePin as i32 => true,
        action if action == audit_log::Action::MessageUnpin as i32 => false,
        _ => return None,
    };
    let change = entry.get_array("changes").ok()?.first()?.as_document()?;
    if change.get_str("key") != Ok(audit_log::MESSAGE_ID) {
        return None;
    }
    let id = change.get(if pinned { "new" } else { "old" });
    let seq = id.and_then(Bson::as_str)?.strip_prefix("msg-")?;
    Some((entry.get_str("channel").ok()?, seq.parse().ok()?, pinned))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_largest_answer_stays_below_the_limit() {
        let pin = |n: usize, length: usize| Shown {
            pinned_at: "2026-12-31T00:00:00.000Z".into(),
            by: format!("m_{}", "a".repeat(43)),
            message: Message::sample(n as i64 + 1, "x".repeat(length)),
        };
        let answer = |count: usize, length: usize| {
            let pins: Vec<_> = (0..count).map(|n| pin(n, length)).collect();
            let reply = pins_reply(&pins).unwrap();
            let bytes = serde_json::to_vec(&reply).unwrap().len();
            assert!(bytes <= PAGE_REPLY_BYTES, "{bytes}");
            let shown = reply["pins"].as_array().unwrap().len();
            (shown, reply["more"].as_bool().unwrap(), bytes)
        };
        assert_eq!(answer(0, 1).0, 0);
        assert!(!answer(50, 1).1);
        let (shown, more, _) = answer(51, 1);
        assert_eq!((shown, more), (50, true));
        // One byte decides whether the last one still fits.
        let (_, _, bytes) = answer(50, 10_000);
        let room = (PAGE_REPLY_BYTES - bytes) / 50;
        let sizes = (room..room + 60).map(|more| answer(50, 10_000 + more));
        let sizes: Vec<_> = sizes.collect();
        assert!(sizes.iter().any(|size| (size.0, size.1) == (50, false)));
        assert!(sizes.iter().any(|size| (size.0, size.1) == (49, true)));
        // A single one that does not fit is an error, and never an endless page.
        assert!(pins_reply(&[pin(0, PAGE_REPLY_BYTES)]).is_err());
    }

    #[test]
    fn a_time_has_one_spelling() {
        let parse = |raw: &str| serde_json::from_value::<PinnedAt>(json!(raw)).is_ok();
        assert!(parse("2026-12-31T00:00:00.000Z"));
        for bad in [
            "",
            "2026-12-31",
            "2026-12-31T00:00:00Z",
            "2026-12-31T00:00:00.0000Z",
            "2026-12-31T01:00:00.000+01:00",
            "1969-12-31T23:59:59.999Z",
            "1798675200000",
        ] {
            assert!(!parse(bad), "{bad}");
        }
    }
}
