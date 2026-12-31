//! Polls in text and announcement channels.
//!
//! `SEND_POLLS` and the right to post start a poll, and nobody can edit it, as
//! in Discord.
//!
//! The question is also the text of the message, so a worker from before polls
//! shows it as an ordinary one. `polls` has one row for each poll, with the
//! counts. Nothing is written when the time of a poll is over: every worker
//! looks at its clock.
use super::{
    chat::{exact_key, field, timestamp, Message},
    chat_commands::{Post, TextChannel, TextGrant},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    message_reactions::Emoji,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    ClientSession, DateTime, Document, Failure, Layout, MongoResult, Reply, Store,
};
use crate::display::showable;
use intercord_storage::roles;
use mongodb::bson::{doc, Bson};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const POLLS: &str = "polls";
/// Discord's limits.
const MAX_ANSWERS: usize = 10;
const MAX_QUESTION: usize = 300;
const MAX_ANSWER: usize = 55;
const MAX_HOURS: i64 = 32 * 24;
const HOUR_MS: i64 = 3_600_000;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<PollCreate>()],
    // Starts empty, and MongoDB creates it with the first poll.
    collections: &[optional(POLLS, read::polls)],
};

/// Start a poll. It is a message, with the limits and the nonce of one.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PollCreate {
    session: Digest,
    channel: String,
    nonce: String,
    question: String,
    answers: Vec<NewAnswer>,
    multiple: bool,
    hours: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewAnswer {
    text: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    emoji: Option<Emoji>,
}

request!(
    PollCreate,
    "poll_create",
    optional: ["answers.emoji"],
    example: { "session": "b".repeat(64), "channel": "general", "nonce": "n1",
        "question": "Which one?", "answers": [{ "text": "This", "emoji": "👍" }],
        "multiple": false, "hours": 24 }
);

/// What a new poll asks. Its question is the text of the post.
pub(super) struct Asked {
    answers: Vec<Answer>,
    multiple: bool,
    hours: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Answer {
    text: String,
    emoji: Option<String>,
}

/// One line that shows something.
fn valid_text(text: &str, max: usize) -> bool {
    !text.is_empty()
        && text == text.trim()
        && text.chars().count() <= max
        && !text.chars().any(char::is_control)
}

/// The same for a new poll, whose text must also be one that clients show: no
/// marks that turn it around, and not only invisible characters.
fn new_text(text: &str, max: usize) -> bool {
    valid_text(text, max) && showable(text, max)
}

/// Whether the member may start a poll in this channel.
pub(super) fn may_poll(ctx: &Context<'_>, granted: &TextGrant, channel: &str) -> MongoResult<bool> {
    let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
    roles::can_poll(&granted.config, actor, Some(&granted.owner), channel).map_err(|_| corrupt())
}

impl MemberCommand for PollCreate {
    type Input = (Post, Asked);
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, (Post, Asked)), Failure> {
        if !valid_id(&self.channel)
            || !valid_id(&self.nonce)
            || !new_text(&self.question, MAX_QUESTION)
            || !(1..=MAX_ANSWERS).contains(&self.answers.len())
            || !(self.answers.iter()).all(|answer| new_text(&answer.text, MAX_ANSWER))
            || !(1..=MAX_HOURS).contains(&self.hours)
        {
            return Err(Failure::Invalid);
        }
        let answers = self.answers.into_iter().map(|answer| Answer {
            text: answer.text,
            emoji: answer.emoji.map(|emoji| emoji.as_str().to_owned()),
        });
        let asked = Asked {
            answers: answers.collect(),
            multiple: self.multiple,
            hours: self.hours,
        };
        let post = Post {
            session: self.session,
            channel: self.channel,
            nonce: self.nonce,
            content: self.question,
            attachments: Vec::new(),
            reply_to: None,
            mention_author: false,
            current: true,
        };
        Ok((self.session, (post, asked)))
    }

    fn policy((post, _): &(Post, Asked)) -> TextChannel {
        TextChannel::post(&post.channel)
    }

    fn run(
        (post, asked): &(Post, Asked),
        ctx: &mut Context<'_>,
        granted: TextGrant,
    ) -> MongoResult<Reply> {
        if !may_poll(ctx, &granted, &post.channel)? {
            return Ok(Err(Failure::Denied));
        }
        post.write(Some(asked), ctx, &granted)
    }
}

impl Asked {
    /// Everything that somebody reads, for automatic moderation.
    pub(super) fn texts<'a>(&'a self, question: &'a str) -> Vec<&'a str> {
        let answers = self.answers.iter().map(|answer| answer.text.as_str());
        [question].into_iter().chain(answers).collect()
    }

    fn poll(&self, question: &str, posted: DateTime) -> Poll {
        Poll {
            question: question.to_owned(),
            answers: self.answers.clone(),
            multiple: self.multiple,
            ends: DateTime::from_millis(posted.timestamp_millis() + self.hours * HOUR_MS),
            ended: None,
            counts: vec![0; self.answers.len()],
            voters: 0,
        }
    }
}

/// A row of `polls`.
#[derive(Debug)]
pub(super) struct Poll {
    pub(super) question: String,
    answers: Vec<Answer>,
    pub(super) multiple: bool,
    ends: DateTime,
    /// When the author ended it before its time.
    ended: Option<DateTime>,
    /// Votes for each answer.
    pub(super) counts: Vec<i64>,
    pub(super) voters: i64,
}

/// A poll as one member sees it.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Shown {
    question: String,
    answers: Vec<ShownAnswer>,
    multiple: bool,
    ends_at: String,
    ended: bool,
    voters: i64,
}

#[derive(Clone, Serialize)]
struct ShownAnswer {
    id: usize,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    emoji: Option<String>,
    count: i64,
    /// Whether this member voted for it.
    me: bool,
}

#[cfg(test)]
impl Shown {
    /// The largest that there is.
    pub(super) fn widest() -> Self {
        let answer = |n| ShownAnswer {
            id: n + 1,
            text: "🟩".repeat(MAX_ANSWER),
            emoji: Some("🟩".repeat(16)),
            count: i64::MAX,
            me: false,
        };
        Self {
            question: "🟩".repeat(MAX_QUESTION),
            answers: (0..MAX_ANSWERS).map(answer).collect(),
            multiple: false,
            ends_at: "2026-12-29T00:00:00.000Z".into(),
            ended: false,
            voters: i64::MAX,
        }
    }
}

impl Poll {
    /// A row. The counts must be possible, so that a damaged one shows nothing.
    fn from_row(row: &Document) -> MongoResult<Self> {
        let list = |name: &str| row.get_array(name).map_err(|_| corrupt());
        let time = |name: &str| row.get_datetime(name).copied().map_err(|_| corrupt());
        let mut answers = Vec::new();
        for (index, answer) in list("answers")?.iter().enumerate() {
            let answer = answer.as_document().ok_or_else(corrupt)?;
            let emoji = match answer.contains_key("emoji") {
                true => Some(Emoji::stored(answer)?.to_owned()),
                false => None,
            };
            let text = field(answer, "text")?.to_owned();
            if answer.len() != 2 + usize::from(emoji.is_some())
                || answer.get_i32("id") != Ok(index as i32 + 1)
                || !valid_text(&text, MAX_ANSWER)
            {
                return Err(corrupt());
            }
            answers.push(Answer { text, emoji });
        }
        let counts = list("counts")?.iter();
        let counts = counts.map(|count| count.as_i64().ok_or_else(corrupt));
        let poll = Self {
            question: field(row, "question")?.to_owned(),
            multiple: row.get_bool("multiple").map_err(|_| corrupt())?,
            ends: time("endsAt")?,
            ended: match row.contains_key("endedAt") {
                true => Some(time("endedAt")?),
                false => None,
            },
            counts: counts.collect::<MongoResult<_>>()?,
            voters: row.get_i64("voters").map_err(|_| corrupt())?,
            answers,
        };
        timestamp(poll.ends)?;
        let voters = poll.voters;
        let mut sum = 0_i64;
        for count in &poll.counts {
            if !(0..=voters).contains(count) {
                return Err(corrupt());
            }
            sum = sum.checked_add(*count).ok_or_else(corrupt)?;
        }
        if row.len() != 7 + usize::from(poll.ended.is_some())
            || !valid_text(&poll.question, MAX_QUESTION)
            || !(1..=MAX_ANSWERS).contains(&poll.answers.len())
            || poll.counts.len() != poll.answers.len()
            || poll.ended.is_some_and(|ended| ended >= poll.ends)
            // Everyone who voted chose one answer, or at least one.
            || sum < voters
            || (sum > voters && !poll.multiple)
        {
            return Err(corrupt());
        }
        Ok(poll)
    }

    fn row(&self, key: Document) -> Document {
        let answers = self.answers.iter().zip(1_i32..).map(|(answer, id)| {
            let mut row = doc! {"id":id, "text":&answer.text};
            if let Some(emoji) = &answer.emoji {
                row.insert("emoji", emoji);
            }
            row
        });
        let answers: Bson = answers.collect();
        doc! {
            "_id":key, "question":&self.question, "answers":answers, "multiple":self.multiple,
            "endsAt":self.ends, "counts":self.counts.clone(), "voters":self.voters
        }
    }

    /// Whether this is the poll that a repeated request asked for.
    fn asked(&self, other: &Self) -> bool {
        (&self.question, &self.answers, self.multiple, self.ends)
            == (&other.question, &other.answers, other.multiple, other.ends)
    }

    fn over(&self, now: DateTime) -> bool {
        self.ended.is_some() || now >= self.ends
    }

    fn shown(&self, now: DateTime) -> MongoResult<Shown> {
        let answers = self.answers.iter().zip(&self.counts).zip(1_i32..);
        let answers = answers.map(|((answer, count), id)| ShownAnswer {
            id: id as usize,
            text: answer.text.clone(),
            emoji: answer.emoji.clone(),
            count: *count,
            me: false,
        });
        Ok(Shown {
            question: self.question.clone(),
            answers: answers.collect(),
            multiple: self.multiple,
            ends_at: timestamp(self.ends)?,
            ended: self.over(now),
            voters: self.voters,
        })
    }
}

impl Layout<'_> {
    pub(super) fn poll(&self, row: &Document, channel: &str, seq: i64) -> MongoResult<Poll> {
        exact_key(row, self.message_key(channel, seq))?;
        Poll::from_row(row)
    }
}

impl Store<'_> {
    pub(super) fn poll_of(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<Option<Poll>> {
        let row = self.read(session, POLLS, self.message_key(channel, seq))?;
        row.map(|row| self.poll(&row, channel, seq)).transpose()
    }

    /// Store the poll of a new message.
    pub(super) fn ask(
        &self,
        session: &mut ClientSession,
        channel: &str,
        message: &mut Message,
        asked: &Asked,
    ) -> MongoResult<()> {
        let poll = asked.poll(&message.content, message.created);
        let key = self.message_key(channel, message.number()?);
        self.db
            .collection::<Document>(POLLS)
            .insert_one(poll.row(key))
            .session(session)
            .run()?;
        message.poll = Some(poll.shown(DateTime::now())?);
        Ok(())
    }

    /// Whether a repeated post is for the same poll, or both are for none. Then
    /// the message shows it as it is now.
    pub(super) fn asked_again(
        &self,
        session: &mut ClientSession,
        channel: &str,
        message: &mut Message,
        (question, asked): (&str, Option<&Asked>),
    ) -> MongoResult<bool> {
        let seq = message.number()?;
        let stored = self.poll_of(session, channel, seq)?;
        let (stored, asked) = match (stored, asked) {
            (None, None) => return Ok(true),
            (Some(stored), Some(asked)) => (stored, asked),
            _ => return Ok(false),
        };
        if !stored.asked(&asked.poll(question, message.created)) {
            return Ok(false);
        }
        message.poll = Some(stored.shown(DateTime::now())?);
        Ok(true)
    }

    /// Put the polls below these messages. The same message may be there twice: in
    /// the page and among what changed.
    pub(super) fn add_polls(
        &self,
        session: &mut ClientSession,
        channel: &str,
        mut messages: Vec<(i64, &mut Message)>,
    ) -> MongoResult<()> {
        let sequences: BTreeSet<_> = messages.iter().map(|(seq, _)| *seq).collect();
        if sequences.is_empty() {
            return Ok(());
        }
        let keys = sequences.iter().map(|seq| self.message_key(channel, *seq));
        let keys: Vec<_> = keys.collect();
        let mut cursor = self
            .db
            .collection::<Document>(POLLS)
            .find(doc! {"_id":{"$in":keys}})
            .session(&mut *session)
            .run()?;
        let now = DateTime::now();
        let mut shown = BTreeMap::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let seq = key.get_i64("seq").map_err(|_| corrupt())?;
            shown.insert(seq, self.poll(&row, channel, seq)?.shown(now)?);
        }
        for (seq, message) in &mut messages {
            message.poll = shown.get(seq).cloned();
        }
        Ok(())
    }

    /// Erase the poll of a message that is being deleted.
    pub(super) fn drop_poll(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(POLLS)
            .delete_one(doc! {"_id":self.message_key(channel, seq)})
            .session(session)
            .run()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(multiple: bool, counts: &[i64], voters: i64) -> Document {
        let answers: Vec<_> = (1..=counts.len() as i32)
            .map(|id| doc! {"id":id, "text":format!("Answer {id}")})
            .collect();
        doc! {"_id":{}, "question":"Which one?", "answers":answers, "multiple":multiple,
        "endsAt":DateTime::from_millis(9), "counts":counts.to_vec(), "voters":voters}
    }

    #[test]
    fn a_row_with_impossible_counts_is_corrupt() {
        let read = |multiple, counts: &[i64], voters| {
            Poll::from_row(&row(multiple, counts, voters)).is_ok()
        };
        assert!(read(false, &[0, 0], 0) && read(false, &[2, 1], 3) && read(true, &[2, 2], 2));
        // Fewer votes than voters, more than one each, or more than all of them.
        assert!(!read(false, &[2, 0], 3) && !read(true, &[1, 1], 3));
        assert!(!read(false, &[2, 2], 3));
        assert!(!read(true, &[3, 1], 2) && !read(true, &[-1, 1], 0));
        assert!(!read(true, &[i64::MAX, i64::MAX], i64::MAX));
        assert!(!read(true, &[], 0) && !read(true, &[0; 11], 0) && read(true, &[0; 10], 0));
    }

    #[test]
    fn malformed_rows_are_corrupt() {
        let answers = |answer: Document| Bson::from(vec![answer]);
        for (name, value) in [
            ("question", Bson::from(" ")),
            ("question", "x".repeat(301).into()),
            ("answers", answers(doc! {"id":2, "text":"x"})),
            ("answers", answers(doc! {"id":1_i64, "text":"x"})),
            ("answers", answers(doc! {"id":1, "text":"x".repeat(56)})),
            ("answers", answers(doc! {"id":1, "text":"x", "emoji":"a"})),
            ("answers", answers(doc! {"id":1, "text":"x", "more":1})),
            ("multiple", 1.into()),
            ("endsAt", 1.into()),
            ("endedAt", DateTime::from_millis(9).into()),
            ("endedAt", Bson::Null),
            ("counts", vec![0].into()),
            ("counts", vec![0_i64; 2].into()),
            ("voters", 0.into()),
            ("more", 1.into()),
        ] {
            let mut row = row(false, &[0], 0);
            row.insert(name, value.clone());
            assert!(Poll::from_row(&row).is_err(), "{name} {value}");
        }
        let mut good = row(false, &[0], 0);
        good.insert("endedAt", DateTime::from_millis(8));
        good.insert("question", "🟩".repeat(300));
        let widest = doc! {"id":1, "text":"🟩".repeat(55), "emoji":"👍"};
        good.insert("answers", answers(widest));
        let poll = Poll::from_row(&good).unwrap();
        assert!(poll.over(DateTime::from_millis(0)));
    }

    #[test]
    fn a_poll_ends_at_its_time() {
        let poll = Poll::from_row(&row(false, &[0], 0)).unwrap();
        assert!(!poll.over(DateTime::from_millis(8)));
        assert!(poll.over(DateTime::from_millis(9)));
    }
}
