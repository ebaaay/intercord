//! What each member has read: one row per member, which only they can see.
//!
//! The row holds the last read sequence of each channel. A mark only moves it
//! forward, unless the member marks a message as unread. Marks write no other
//! row and take no part in the community's write fence, so they never conflict
//! with a post. A departure writes the row too (`forget_reads`), so a mark that
//! races it conflicts and finds an ended membership.
use super::{
    access::AnyMember,
    catalog::visible_id,
    chat::RateLimit,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    now, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::Store;
use intercord_storage::{
    admission::{Member, Scope},
    channels::MAX_CHANNELS,
    roles::Config,
};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::Result as MongoResult,
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

const COLLECTION: &str = "read_states";
/// Several devices share this limit. One client sends far fewer marks.
const WINDOW_WRITES: i64 = 20;
const WINDOW_MS: i64 = 10_000;
/// Every request of the host waits for the one that runs. Numbers that take
/// longer are left out.
const COUNT_TIME: Duration = Duration::from_secs(1);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReadState {
    pub session: Digest,
    /// A gateway that can pass the numbers of mentions on asks for them. An
    /// older one gets the answer that it knows.
    #[serde(default)]
    pub mentions: bool,
}

request!(
    ReadState,
    "read_state",
    optional: ["mentions"],
    example: { "session": "b".repeat(64), "mentions": true }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MarkRead {
    pub session: Digest,
    /// The revision that the device had seen when the member read these.
    pub revision: i64,
    pub marks: Vec<MarkInput>,
    /// As in `ReadState`.
    #[serde(default)]
    pub mentions: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MarkInput {
    pub channel: String,
    pub message: String,
    /// Whether this message becomes the first unread one.
    pub unread: bool,
}

request!(
    MarkRead,
    "mark_read",
    optional: ["mentions"],
    example: { "session": "b".repeat(64), "revision": 0,
        "marks": [{ "channel": "general", "message": "msg-1", "unread": false }],
        "mentions": true }
);

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<MarkRead>(), member::<ReadState>()],
    // Without it, nobody has read anything yet.
    collections: &[optional(COLLECTION, read::read_states)],
};

struct Mark {
    channel: String,
    seq: i64,
    unread: bool,
}

pub(super) struct Marks {
    revision: i64,
    marks: Vec<Mark>,
    mentions: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Position {
    /// Every message up to this sequence is read. 0 means none.
    read: i64,
    /// The row's revision when this last moved.
    at: i64,
    /// Whether the member marked it as unread then.
    unread: bool,
    /// The member's latest mark-unread revision. Old rows use zero.
    unread_at: i64,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Reads {
    revision: i64,
    window_at: i64,
    writes: i64,
    channels: BTreeMap<String, Position>,
}

fn sequence(id: &str) -> Option<i64> {
    let digits = id.strip_prefix("msg-")?;
    if digits.starts_with('0') || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

impl Reads {
    fn parse(row: &Document) -> Option<Self> {
        if row.len() != 6 {
            return None;
        }
        let revision = row.get_i64("revision").ok()?;
        let writes = row.get_i64("writes").ok()?;
        let mut channels = BTreeMap::new();
        for (id, value) in row.get_document("channels").ok()? {
            let value = value.as_document()?;
            let unread_at = match value.get("unreadAt") {
                None => 0,
                Some(_) => value.get_i64("unreadAt").ok()?,
            };
            let position = Position {
                read: value.get_i64("read").ok()?,
                at: value.get_i64("at").ok()?,
                unread: value.get_bool("unread").ok()?,
                unread_at,
            };
            if value.len() != 3 + usize::from(value.contains_key("unreadAt"))
                || !valid_id(id)
                || position.read < 0
                || position.unread_at < 0
                || position.unread_at > position.at
                || !(1..=revision).contains(&position.at)
            {
                return None;
            }
            channels.insert(id.clone(), position);
        }
        ((0..=MAX_GENERATION).contains(&revision) && writes >= 0 && channels.len() <= MAX_CHANNELS)
            .then_some(Self {
                revision,
                window_at: row.get_datetime("windowAt").ok()?.timestamp_millis(),
                writes,
                channels,
            })
    }

    fn row(&self, member: Member<'_>, generation: i64) -> Document {
        let channels = self
            .channels
            .iter()
            .map(|(id, position)| {
                let value = doc! {"read":position.read, "at":position.at,
                "unread":position.unread, "unreadAt":position.unread_at};
                (id.clone(), value.into())
            })
            .collect::<Document>();
        doc! {"_id":rows::member_key(member), "generation":generation, "revision":self.revision,
        "windowAt":DateTime::from_millis(self.window_at), "writes":self.writes, "channels":channels}
    }

    /// A clock that was set back starts a new window instead of a long wait.
    fn in_window(&self, now: i64) -> bool {
        (0..WINDOW_MS).contains(&(now - self.window_at))
    }

    /// How long the member has to wait, if they used up this window.
    fn limited(&self, now: i64) -> Option<i64> {
        (self.in_window(now) && self.writes >= WINDOW_WRITES)
            .then(|| self.window_at + WINDOW_MS - now)
    }

    /// Whether any mark changed a position. `seen` is the revision that the
    /// device knew. "Unread" may move a position back, so it counts only if the
    /// device had seen the last change of that channel: a late retry must not
    /// undo what the member read on another device meanwhile. For the same
    /// reason a mark from before "unread" does not undo that.
    fn apply(&mut self, marks: &[&Mark], seen: i64) -> bool {
        let next = self.revision + 1;
        let mut changed = false;
        for mark in marks {
            let old = self.channels.get(&mark.channel).copied();
            let read = if mark.unread { mark.seq - 1 } else { mark.seq };
            let stays = old.is_some_and(|old| {
                let missed = seen < old.at;
                if mark.unread {
                    missed || (old.unread && old.read == read)
                } else {
                    old.read >= read || seen < old.unread_at
                }
            });
            if stays {
                continue;
            }
            let unread_at = if mark.unread {
                next
            } else {
                old.map_or(0, |position| position.unread_at)
            };
            let new = Position {
                read,
                at: next,
                unread: mark.unread,
                unread_at,
            };
            self.channels.insert(mark.channel.clone(), new);
            changed = true;
        }
        changed
    }

    /// A late exact retry can be the second answer to a commit whose first
    /// reply was lost. An extra notice is harmless and prevents a missed one.
    fn replayed(&self, marks: &[&Mark], seen: i64) -> bool {
        marks.iter().any(|mark| {
            let read = if mark.unread { mark.seq - 1 } else { mark.seq };
            self.channels
                .get(&mark.channel)
                .is_some_and(|old| old.at > seen && old.read == read && old.unread == mark.unread)
        })
    }

    fn count_write(&mut self, now: i64) {
        if !self.in_window(now) {
            self.window_at = now;
            self.writes = 0;
        }
        self.writes += 1;
        self.revision += 1;
    }
}

/// A row as `--verify` compares it with others.
pub(super) struct StoredReads {
    pub(super) generation: i64,
    /// Whether it says that the member has read nothing, as after a departure.
    pub(super) empty: bool,
    /// The last read sequence of each channel.
    pub(super) positions: Vec<(String, i64)>,
}

pub(super) fn stored(row: &Document) -> Option<StoredReads> {
    let generation = row.get_i64("generation").ok()?;
    let reads = Reads::parse(row).filter(|_| (1..=MAX_GENERATION).contains(&generation))?;
    Some(StoredReads {
        generation,
        empty: reads == Reads::default(),
        positions: (reads.channels.into_iter())
            .map(|(channel, position)| (channel, position.read))
            .collect(),
    })
}

fn message_key(scope: Scope<'_>, mark: &Mark) -> Document {
    let mut key = rows::key(scope);
    key.insert("channel", &mark.channel);
    key.insert("seq", mark.seq);
    key
}

impl Store<'_> {
    fn reads(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
    ) -> MongoResult<Reads> {
        let Some(row) = self.read(session, COLLECTION, rows::member_key(member))? else {
            return Ok(Reads::default());
        };
        match row.get_i64("generation") {
            Ok(found) if found == generation => Reads::parse(&row).ok_or_else(corrupt),
            // From an earlier membership, which a worker without this file ended.
            Ok(found) if (1..generation).contains(&found) => Ok(Reads::default()),
            _ => Err(corrupt()),
        }
    }

    fn write_reads(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
        reads: &Reads,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(COLLECTION)
            .replace_one(
                doc! {"_id":rows::member_key(member)},
                reads.row(member, generation),
            )
            .upsert(true)
            .session(session)
            .run()?;
        Ok(())
    }

    /// Forget what a departing member has read. The empty row stays, also for
    /// a member who had none, because a mark that is being written at the same
    /// time must conflict with this and not outlive the membership.
    pub(super) fn forget_reads(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
    ) -> MongoResult<()> {
        self.write_reads(session, member, generation, &Reads::default())
    }

    /// The marks that name a stored message. Anything else would move the
    /// position past messages that nobody has written yet.
    fn stored_marks<'a>(
        &self,
        session: &mut ClientSession,
        marks: Vec<&'a Mark>,
    ) -> MongoResult<Vec<&'a Mark>> {
        if marks.is_empty() {
            return Ok(marks);
        }
        let keys = marks
            .iter()
            .map(|mark| message_key(self.scope, mark))
            .collect::<Vec<_>>();
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(doc! {"_id":{"$in":keys}})
            .projection(doc! {"_id":1})
            .session(&mut *session)
            .run()?;
        let mut found = BTreeSet::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            found.insert(key.get_str("channel").map_err(|_| corrupt())?.to_owned());
        }
        Ok(marks
            .into_iter()
            .filter(|mark| found.contains(&mark.channel))
            .collect())
    }
}

/// The channels with a message history that this member can see now. Hidden,
/// deleted and unknown channels look the same: they are left out.
fn readable(ctx: &mut Context<'_>, config: &Config) -> MongoResult<Vec<String>> {
    let owner = ctx.store.ownership_binding(ctx.session)?.0;
    Ok(config
        .channels
        .iter()
        .filter(|channel| {
            !matches!(channel.kind.as_str(), "category" | "forum" | "voice")
                && visible_id(config, ctx.actor, &owner, &channel.id)
        })
        .map(|channel| channel.id.clone())
        .collect())
}

/// The positions in these channels, with the number of mentions after each if
/// counted. A channel that was never opened is listed only if it has any.
fn positions(
    reads: &Reads,
    readable: &[String],
    counts: Option<&BTreeMap<String, usize>>,
) -> Vec<Value> {
    let listed = readable.iter().filter_map(|channel| {
        let count = counts.and_then(|counts| counts.get(channel).copied());
        let read = reads.channels.get(channel).map(|position| position.read);
        let read = read.or(count.map(|_| 0))?;
        let message = (read > 0).then(|| format!("msg-{read}"));
        let mut position = json!({"channel":channel, "message":message});
        if counts.is_some() {
            position["mentions"] = json!(count.unwrap_or(0));
        }
        Some(position)
    });
    listed.collect()
}

/// The state as it is now, with the numbers of mentions. Before the first mark
/// nothing counts: what was there before is not new.
fn counted(ctx: &mut Context<'_>) -> MongoResult<Reply> {
    let member = Member {
        scope: ctx.store.scope,
        id: &ctx.actor.member,
    };
    let reads = ctx.store.reads(ctx.session, member, ctx.actor.revision)?;
    let config = ctx.roles()?;
    let readable = readable(ctx, &config)?;
    let mut counts = BTreeMap::new();
    if reads.revision > 0 {
        let read = |channel: &String| reads.channels.get(channel).map_or(0, |at| at.read);
        let after = readable.iter();
        let after = after.map(|channel| (channel.as_str(), read(channel)));
        let who = (ctx.actor.member.as_str(), ctx.actor.revision);
        counts = (ctx.store).mentions_after(ctx.session, &config, who, after.collect())?;
    }
    Ok(Ok(json!({"revision":reads.revision,
        "positions":positions(&reads, &readable, Some(&counts))})))
}

impl MemberCommand for ReadState {
    type Input = Self;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn addition_time(input: &Self) -> Option<Duration> {
        input.mentions.then_some(COUNT_TIME)
    }

    fn addition(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        counted(ctx)
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let member = Member {
            scope: ctx.store.scope,
            id: &ctx.actor.member,
        };
        let reads = ctx.store.reads(ctx.session, member, ctx.actor.revision)?;
        let config = ctx.roles()?;
        let readable = readable(ctx, &config)?;
        Ok(Ok(json!({"ok":true, "revision":reads.revision,
            "positions":positions(&reads, &readable, None)})))
    }
}

impl MemberCommand for MarkRead {
    type Input = Marks;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Marks), Failure> {
        let count = self.marks.len();
        let mut names = BTreeSet::new();
        let marks = self
            .marks
            .into_iter()
            .map(|mark| {
                if !valid_id(&mark.channel) || !names.insert(mark.channel.clone()) {
                    return None;
                }
                Some(Mark {
                    seq: sequence(&mark.message)?,
                    channel: mark.channel,
                    unread: mark.unread,
                })
            })
            .collect::<Option<Vec<_>>>();
        match marks {
            Some(marks)
                if (1..=MAX_CHANNELS).contains(&count)
                    && (0..=MAX_GENERATION).contains(&self.revision) =>
            {
                Ok((
                    self.session,
                    Marks {
                        revision: self.revision,
                        marks,
                        mentions: self.mentions,
                    },
                ))
            }
            _ => Err(Failure::Invalid),
        }
    }

    fn policy(_: &Marks) -> AnyMember {
        AnyMember
    }

    fn addition_time(input: &Marks) -> Option<Duration> {
        input.mentions.then_some(COUNT_TIME)
    }

    fn addition(_: &Marks, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        counted(ctx)
    }

    fn run(input: &Marks, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let (store, generation) = (ctx.store, ctx.actor.revision);
        let member = Member {
            scope: store.scope,
            id: &ctx.actor.member,
        };
        let mut reads = store.reads(ctx.session, member, generation)?;
        let now = now();
        if let Some(wait_ms) = reads.limited(now) {
            return Ok(Err(Failure::RateLimited(RateLimit {
                wait_ms,
                slowmode: false,
            })));
        }
        let config = ctx.roles()?;
        let readable = readable(ctx, &config)?;
        let marks = input
            .marks
            .iter()
            .filter(|mark| readable.contains(&mark.channel))
            .collect();
        let marks = store.stored_marks(ctx.session, marks)?;
        let replayed = reads.replayed(&marks, input.revision);
        let changed = reads.apply(&marks, input.revision);
        if changed {
            // Deleted channels never come back. Hidden ones may.
            reads
                .channels
                .retain(|id, _| config.channels.iter().any(|channel| channel.id == *id));
            reads.count_write(now);
            store.write_reads(ctx.session, member, generation, &reads)?;
        }
        // The gateway tells the member's other devices, and needs to know which
        // one this was. It keeps both names to itself.
        Ok(Ok(json!({"ok":true, "member":member.id,
            "sign_in":hex::encode(ctx.actor.id),
            "changed":changed || replayed || store.commit_was_unclear(),
            "revision":reads.revision, "positions":positions(&reads, &readable, None)})))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::wire::testing::parse;

    fn mark(seq: i64, unread: bool) -> Mark {
        Mark {
            channel: "general".into(),
            seq,
            unread,
        }
    }

    fn read(reads: &Reads) -> i64 {
        reads.channels["general"].read
    }

    #[test]
    fn marks_are_strict() {
        let command = |marks: Value, revision: Value| {
            parse::<MarkRead>(json!({"op":"mark_read","session":"b".repeat(64),
                "revision":revision,"marks":marks}))
            .is_some_and(|command| command.prepare().is_ok())
        };
        let one = |channel: &str, message: &str| json!([{"channel":channel,"message":message,"unread":false}]);
        assert!(command(one("general", "msg-9223372036854775807"), json!(0)));
        for message in [
            "",
            "1",
            "msg-",
            "msg-0",
            "msg-01",
            "msg-+1",
            "msg--1",
            "msg-1 ",
            "msg-9223372036854775808",
        ] {
            assert!(!command(one("general", message), json!(0)), "{message}");
        }
        assert!(!command(one("a/b", "msg-1"), json!(0)));
        assert!(!command(one("general", "msg-1"), json!(-1)));
        assert!(!command(one("general", "msg-1"), json!(MAX_GENERATION + 1)));
        assert!(!command(json!([]), json!(0)));
        let twice = [one("general", "msg-1"), one("general", "msg-2")]
            .iter()
            .flat_map(|marks| marks.as_array().unwrap().clone())
            .collect::<Vec<_>>();
        assert!(!command(json!(twice), json!(0)));
        let many = |count: usize| {
            (0..count)
                .map(|n| json!({"channel":format!("c{n}"),"message":"msg-1","unread":false}))
                .collect::<Vec<_>>()
        };
        assert!(command(json!(many(MAX_CHANNELS)), json!(0)));
        assert!(!command(json!(many(MAX_CHANNELS + 1)), json!(0)));
    }

    #[test]
    fn marks_move_forward_only_unless_a_message_is_marked_unread() {
        let mut reads = Reads::default();
        assert!(reads.apply(&[&mark(5, false)], 0));
        reads.count_write(0);
        assert!(!reads.apply(&[&mark(5, false)], 0));
        assert!(!reads.apply(&[&mark(3, false)], 0));
        assert_eq!(read(&reads), 5);

        assert!(!reads.apply(&[&mark(2, true)], 0), "it missed a change");
        assert!(reads.apply(&[&mark(2, true)], 1));
        assert_eq!(read(&reads), 1);
        reads.count_write(0);
        assert!(!reads.apply(&[&mark(2, true)], 1), "an exact retry");
        assert!(!reads.apply(&[&mark(2, true)], 2), "nothing to change");
        assert!(!reads.apply(&[&mark(9, false)], 1), "a mark from before");
        assert!(reads.apply(&[&mark(9, false)], 2));
        reads.count_write(0);
        assert_eq!(read(&reads), 9);
        assert!(
            !reads.apply(&[&mark(2, true)], 1),
            "a late retry after the member read on"
        );
        assert!(
            reads.apply(&[&mark(10, false)], 2),
            "reading on after the unread revision moves forward"
        );
    }

    #[test]
    fn a_late_read_does_not_undo_mark_unread_then_read() {
        let mut reads = Reads::default();
        assert!(reads.apply(&[&mark(5, false)], 0));
        reads.count_write(0);
        assert!(reads.apply(&[&mark(3, true)], 1));
        reads.count_write(0);
        assert!(reads.apply(&[&mark(4, false)], 2));
        reads.count_write(0);

        assert!(!reads.apply(&[&mark(9, false)], 1));
        assert_eq!(read(&reads), 4);
    }

    #[test]
    fn a_window_allows_twenty_writes_and_follows_a_clock_set_back() {
        let mut reads = Reads::default();
        for _ in 0..WINDOW_WRITES {
            assert_eq!(reads.limited(100_000), None);
            reads.count_write(100_000);
        }
        assert_eq!(reads.limited(100_000), Some(WINDOW_MS));
        assert_eq!(reads.limited(100_000 + WINDOW_MS - 1), Some(1));
        assert_eq!(reads.limited(100_000 + WINDOW_MS), None);
        assert_eq!(reads.limited(99_999), None);
        reads.count_write(99_999);
        assert_eq!((reads.window_at, reads.writes), (99_999, 1));
    }

    #[test]
    fn rows_are_strict() {
        let scope = Scope {
            origin: "https://intercord.test",
            community_id: "community",
        };
        let member = Member { scope, id: "m" };
        let mut reads = Reads::default();
        reads.apply(&[&mark(5, true)], 0);
        reads.count_write(7);
        let row = reads.row(member, 3);
        assert_eq!(Reads::parse(&row), Some(reads));
        let mut old = row.clone();
        old.insert(
            "channels",
            doc! {"general":{"read":4_i64,"at":1_i64,"unread":false}},
        );
        let mut old = Reads::parse(&old).unwrap();
        assert!(old.apply(&[&mark(5, false)], 0));
        for (field, value) in [
            ("revision", doc! {"v":-1_i64}),
            ("writes", doc! {"v":-1_i64}),
            ("windowAt", doc! {"v":7_i64}),
            (
                "channels",
                doc! {"v":{"general":{"read":-1_i64,"at":1_i64,"unread":false,"unreadAt":0_i64}}},
            ),
            (
                "channels",
                doc! {"v":{"general":{"read":1_i64,"at":0_i64,"unread":false,"unreadAt":0_i64}}},
            ),
            (
                "channels",
                doc! {"v":{"general":{"read":1_i64,"at":2_i64,"unread":false,"unreadAt":0_i64}}},
            ),
            (
                "channels",
                doc! {"v":{"general":{"read":1_i64,"at":1_i64,"unread":false,"unreadAt":-1_i64}}},
            ),
            (
                "channels",
                doc! {"v":{"general":{"read":1_i64,"at":1_i64,"unread":false,"unreadAt":1_i64,"x":1}}},
            ),
            (
                "channels",
                doc! {"v":{"a b":{"read":1_i64,"at":1_i64,"unread":false,"unreadAt":0_i64}}},
            ),
        ] {
            let mut bad = row.clone();
            bad.insert(field, value.get("v").unwrap().clone());
            assert_eq!(Reads::parse(&bad), None, "{field}");
        }
        let mut extra = row;
        extra.insert("extra", 1);
        assert_eq!(Reads::parse(&extra), None);
    }
}
