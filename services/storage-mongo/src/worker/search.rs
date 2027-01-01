//! Searching the messages of a community by words and author, newest first.
//!
//! Only the channels that the member may read now go into a query, so nothing
//! in the answer, not even a number, depends on a hidden one. The word index
//! says where to look. Whether a message is a hit is decided by the message
//! itself, because an older worker may have left outdated words behind.
use super::{
    access::{Access, Policy},
    chat::{valid_content, Message, MessageId, MAX_CONTENT_CHARS},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    pairwise,
    search_index::{author_token, tokens, SEARCH, STEP, WORDS},
    valid_id,
    wire::{optional_non_null, request, Digest},
    ClientSession, DateTime, Document, Failure, MongoResult, Reply, Store,
};
use intercord_storage::roles;
use mongodb::{bson::doc, options::Hint};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    cmp::Reverse,
    collections::{BTreeSet, HashMap},
};

const PAGE: usize = 25;
/// Rows of the index that one request looks at.
const WALK: usize = 2_000;
const TEXT_BUDGET: usize = 400_000;
const MESSAGE_BATCH: usize = 100;
/// Which word is the rarest is only asked up to here.
const COUNT: i64 = 1_000;
const MAX_WORDS: usize = 10;
/// As in Discord.
const MAX_ASKED: usize = 1_024;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Search>()],
    collections: &[],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Search {
    pub session: Digest,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub content: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub author: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub channel: Option<String>,
    /// `next` of the page before.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub before: Option<Place>,
    /// As for `pins`.
    #[serde(default)]
    pub stickers: bool,
}

request!(
    Search,
    "search",
    optional: ["content", "author", "channel", "before", "stickers"],
    example: { "session": "b".repeat(64), "content": "Hello",
        "author": format!("m_{}", "a".repeat(43)), "channel": "general",
        "before": { "at": 1_798_502_400_000_i64, "channel": "general", "message": "msg-7" },
        "stickers": true }
);

/// Where a message stands among all others. It says nothing about whether the
/// message exists and gives nobody a right.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Place {
    /// When it was written, in milliseconds.
    at: i64,
    channel: String,
    message: MessageId,
}

impl Place {
    /// Newest first. Two channels can have the same number at the same time.
    fn order(&self) -> (Reverse<(i64, MessageId)>, &str) {
        (Reverse((self.at, self.message)), &self.channel)
    }

    fn time(&self) -> (i64, MessageId) {
        (self.at, self.message)
    }

    fn read(row: &Document) -> MongoResult<Self> {
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let at = row.get_datetime("at").map_err(|_| corrupt())?;
        Ok(Self {
            at: at.timestamp_millis(),
            channel: key.get_str("channel").map_err(|_| corrupt())?.to_owned(),
            message: MessageId(key.get_i64("seq").map_err(|_| corrupt())?),
        })
    }
}

#[derive(Serialize)]
struct Hit {
    channel: String,
    #[serde(flatten)]
    message: Message,
}

/// What `prepare` made of the request.
pub(super) struct Query {
    /// All of these must be in the row of a message: words and the author.
    words: BTreeSet<String>,
    channel: Option<String>,
    before: Option<Place>,
    stickers: bool,
}

/// The channels whose messages this member may read now, or the one they ask
/// for. A hidden and a missing one are both refused.
pub(super) struct Readable(Option<String>);

impl Policy for Readable {
    const ACCESS: Access = Access::Permission;
    type Granted = Vec<String>;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Vec<String>, Failure>> {
        let config = ctx.roles()?;
        let owner = ctx.store.ownership_state(ctx.session)?.owner;
        let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
        let mut readable = Vec::new();
        for channel in &config.channels {
            let wanted = self.0.as_ref().is_none_or(|only| *only == channel.id);
            if wanted
                && roles::can_read(&config, actor, Some(&owner), &channel.id)
                    .map_err(|_| corrupt())?
            {
                readable.push(channel.id.clone());
            }
        }
        if self.0.is_some() && readable.is_empty() {
            return Ok(Err(Failure::Denied));
        }
        Ok(Ok(readable))
    }
}

impl MemberCommand for Search {
    type Input = Query;
    type Policy = Readable;
    /// Like a page of history: the next page asks again.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Query), Failure> {
        let mut words = BTreeSet::new();
        if let Some(content) = &self.content {
            if !valid_content(content) || content.chars().count() > MAX_ASKED {
                return Err(Failure::Invalid);
            }
            words = tokens(content);
            if words.len() > MAX_WORDS {
                return Err(Failure::SearchTooManyWords);
            }
            if words.is_empty() {
                return Err(Failure::Invalid);
            }
        }
        let places = self.before.iter().map(|place| &place.channel);
        if !places.chain(&self.channel).all(|channel| valid_id(channel))
            || self.before.as_ref().is_some_and(|place| place.at < 0)
            || self.author.as_ref().is_some_and(|author| !pairwise(author))
        {
            return Err(Failure::Invalid);
        }
        words.extend(self.author.as_deref().map(author_token));
        if words.is_empty() {
            return Err(Failure::Invalid);
        }
        let query = Query {
            words,
            channel: self.channel,
            before: self.before,
            stickers: self.stickers,
        };
        Ok((self.session, query))
    }

    fn policy(input: &Query) -> Readable {
        Readable(input.channel.clone())
    }

    fn run(input: &Query, ctx: &mut Context<'_>, readable: Vec<String>) -> MongoResult<Reply> {
        ctx.store.search(ctx.session, input, &readable)
    }
}

impl Store<'_> {
    /// Whether the host may offer the search. Any doubt means no.
    pub(super) fn offers_search(&self) -> bool {
        let session = self.client.start_session().run();
        session.is_ok_and(|mut session| self.search_complete(&mut session).unwrap_or(false))
    }

    fn search(
        &self,
        session: &mut ClientSession,
        query: &Query,
        readable: &[String],
    ) -> MongoResult<Reply> {
        self.still_wanted()?;
        if !self.has_step(session, STEP)? {
            return Ok(Err(Failure::Unavailable));
        }
        let mut hits = Vec::new();
        let (mut total, mut cut, mut next) = (0, false, None);
        if let Some(rarest) = self.rarest(session, query, readable)? {
            let (places, more) = self.walk(session, rarest, readable, query.before.as_ref())?;
            cut = more;
            // A row that is wrong would say what a deleted text was about.
            // So the walk goes on from one that is right, if there is any.
            let (mut scanned, mut last, mut remaining) = (0, None, TEXT_BUDGET);
            while scanned < places.len() {
                self.still_wanted()?;
                // Stop while the longest possible batch still fits. Smaller ones
                // would read the rest almost one by one.
                if remaining < MESSAGE_BATCH * MAX_CONTENT_CHARS {
                    cut = true;
                    break;
                }
                let count = MESSAGE_BATCH.min(places.len() - scanned);
                let batch = &places[scanned..scanned + count];
                let mut messages = self.messages_at(session, batch)?;
                for place in batch {
                    self.still_wanted()?;
                    let key = (place.channel.clone(), place.message.0);
                    let Some(message) = messages.remove(&key) else {
                        continue;
                    };
                    remaining -= message.content.chars().count();
                    let mut words = tokens(&message.content);
                    words.insert(author_token(&message.author_id));
                    if !words.contains(rarest) {
                        continue;
                    }
                    if query.words.is_subset(&words) {
                        total += 1;
                        if hits.len() < PAGE {
                            hits.push(Hit {
                                channel: key.0,
                                message,
                            });
                            next = Some(place.clone());
                        }
                    }
                    last = Some(place);
                }
                scanned += count;
            }
            if total <= PAGE {
                next = if cut {
                    last.or_else(|| places[..scanned].last()).cloned()
                } else {
                    None
                };
            }
        }
        for channel in readable {
            self.still_wanted()?;
            let shown = hits.iter_mut().filter(|hit| hit.channel == *channel);
            self.mark_deleted_parents(session, channel, shown.map(|hit| &mut hit.message))?;
            if query.stickers {
                let shown = hits.iter_mut().filter(|hit| hit.channel == *channel);
                self.add_stickers(session, channel, shown.map(|hit| &mut hit.message))?;
            }
        }
        Ok(Ok(json!({"ok":true, "messages":hits, "total":total,
            "atLeast":cut, "next":next})))
    }

    /// The rows with this word in these channels. Up to 200 channels, which is
    /// the most that a community can have, MongoDB walks one exact range for
    /// each and merges them. So it never reads a key of another channel.
    fn with_word(&self, word: &str, readable: &[String]) -> Document {
        let mut filter = self.scope_filter();
        filter.extend(doc! {"tokens":word, "_id.channel":{"$in":readable}});
        filter
    }

    /// The word to walk along. `None` if one of them is nowhere.
    fn rarest<'a>(
        &self,
        session: &mut ClientSession,
        query: &'a Query,
        readable: &[String],
    ) -> MongoResult<Option<&'a String>> {
        if readable.is_empty() {
            return Ok(None);
        }
        if query.words.len() == 1 {
            return Ok(query.words.first());
        }
        let mut rarest: Option<(i32, &String)> = None;
        for word in &query.words {
            self.still_wanted()?;
            let rows = self.db.collection::<Document>(SEARCH);
            let mut counted = rows
                .aggregate([
                    doc! {"$match":self.with_word(word, readable)},
                    doc! {"$sort":newest_first()},
                    doc! {"$limit":COUNT},
                    doc! {"$count":"n"},
                ])
                .hint(Hint::Keys(WORDS.key_document()))
                .session(&mut *session)
                .run()?;
            let Some(count) = counted.next(session) else {
                return Ok(None);
            };
            let count = count?.get_i32("n").map_err(|_| corrupt())?;
            if rarest.is_none_or(|(least, _)| count < least) {
                rarest = Some((count, word));
            }
        }
        Ok(rarest.map(|(_, word)| word))
    }

    /// The next places with this word, and whether there may be more.
    fn walk(
        &self,
        session: &mut ClientSession,
        word: &str,
        readable: &[String],
        before: Option<&Place>,
    ) -> MongoResult<(Vec<Place>, bool)> {
        // Two ranges, so that many messages of one moment cost nothing extra.
        // The first one must not name the time in its order. MongoDB would then
        // skip through all channels at once, and look at keys in between.
        let ranges = match before {
            None => vec![(doc! {}, newest_first())],
            Some(place) => {
                let at = DateTime::from_millis(place.at);
                vec![
                    (
                        doc! {"at":at, "_id.seq":{"$lte":place.message.0}},
                        doc! {"_id.seq":-1},
                    ),
                    (doc! {"at":{"$lt":at}}, newest_first()),
                ]
            }
        };
        let mut places = Vec::new();
        for (range, order) in ranges {
            self.still_wanted()?;
            let left = WALK - places.len();
            if left == 0 {
                break;
            }
            let mut filter = self.with_word(word, readable);
            filter.extend(range);
            let mut rows = self
                .db
                .collection::<Document>(SEARCH)
                .find(filter)
                .sort(order)
                .projection(doc! {"at":1})
                .hint(Hint::Keys(WORDS.key_document()))
                .limit(left as i64)
                .session(&mut *session)
                .run()?;
            for row in rows.iter(session) {
                self.still_wanted()?;
                places.push(Place::read(&row?)?);
            }
        }
        let cut = places.len() == WALK;
        if cut {
            // MongoDB may have left out others with the same time and number.
            let last = places.last().map(Place::time);
            places.retain(|place| Some(place.time()) != last);
        }
        places.sort_by(|a, b| a.order().cmp(&b.order()));
        if let Some(before) = before {
            places.retain(|place| place.order() > before.order());
        }
        Ok((places, cut))
    }

    /// The messages that are still there.
    fn messages_at(
        &self,
        session: &mut ClientSession,
        places: &[Place],
    ) -> MongoResult<HashMap<(String, i64), Message>> {
        let mut found = HashMap::new();
        if places.is_empty() {
            return Ok(found);
        }
        let keys: Vec<_> = places
            .iter()
            .map(|place| self.message_key(&place.channel, place.message.0))
            .collect();
        let mut rows = self
            .db
            .collection::<Document>("messages")
            .find(doc! {"_id":{"$in":keys}, "author":{"$exists":true}})
            .session(&mut *session)
            .run()?;
        for row in rows.iter(session) {
            self.still_wanted()?;
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let channel = key.get_str("channel").map_err(|_| corrupt())?;
            let (seq, message) = self.load_message(&row, channel)?;
            found.insert((channel.to_owned(), seq), message);
        }
        Ok(found)
    }
}

fn newest_first() -> Document {
    doc! {"at":-1, "_id.seq":-1}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(change: impl FnOnce(&mut serde_json::Value)) -> Option<Query> {
        let mut body = json!({"session":"b".repeat(64), "content":"Hello hello, World"});
        change(&mut body);
        let search: Search = serde_json::from_value(body).ok()?;
        search.prepare().ok().map(|(_, query)| query)
    }

    #[test]
    fn a_search_needs_one_to_ten_words_or_an_author() {
        let words = |query: Option<Query>| query.unwrap().words.into_iter().collect::<Vec<_>>();
        assert_eq!(words(asked(|_| ())), ["hello", "world"]);
        let ann = format!("m_{}", "a".repeat(43));
        let by = words(asked(|body| body["author"] = json!(ann)));
        assert_eq!(by, [&format!("@{ann}"), "hello", "world"]);
        let only = asked(|body| *body = json!({"session":"b".repeat(64), "author":ann}));
        assert_eq!(words(only), [format!("@{ann}")]);
        assert!(asked(|body| body["content"] = json!("a b c d e f g h i j j")).is_some());

        for bad in [
            json!(null),
            json!(""),
            json!("🎉 <@12>"),
            json!("a b c d e f g h i j k"),
            json!("a\u{0}"),
            json!("a".repeat(1_025)),
        ] {
            assert!(
                asked(|body| body["content"] = bad.clone()).is_none(),
                "{bad}"
            );
        }
        assert!(asked(|body| *body = json!({"session":"b".repeat(64)})).is_none());
        for author in ["m_a", "", "@m_a"] {
            assert!(asked(|body| body["author"] = json!(author)).is_none());
        }
        assert!(asked(|body| body["channel"] = json!("a b")).is_none());
    }

    #[test]
    fn a_place_is_strict_and_sorts_newest_first() {
        let place = |at: i64, channel: &str, message: i64| Place {
            at,
            channel: channel.into(),
            message: MessageId(message),
        };
        let sorted = [
            place(9, "b", 1),
            place(8, "b", 7),
            place(8, "a", 5),
            place(8, "b", 5),
        ];
        assert!(sorted.is_sorted_by(|a, b| a.order() < b.order()));

        let good = json!({"at":5, "channel":"general", "message":"msg-7"});
        let sent = asked(|body| body["before"] = good.clone()).unwrap().before;
        assert_eq!(serde_json::to_value(sent).unwrap(), good);
        for (field, bad) in [
            ("at", json!(-1)),
            ("at", json!("5")),
            ("channel", json!("")),
            ("message", json!("msg-07")),
            ("message", json!(7)),
        ] {
            let mut place = good.clone();
            place[field] = bad;
            assert!(
                asked(|body| body["before"] = place.clone()).is_none(),
                "{place}"
            );
        }
    }
}
