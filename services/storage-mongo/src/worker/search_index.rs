//! The word index for message search: one row per live message with its words
//! and its author, written in the transaction that writes the message.
//!
//! The index includes hidden channels. The search command reads only ranges
//! for the channels that the requesting member may read.
//!
//! Messages from before the index, and those that an older worker wrote,
//! changed or deleted, are wrong here until `--upgrade` corrects them. So a
//! search must check what it found against the message itself.
use super::{
    chat::Message,
    corrupt,
    dispatch::Feature,
    rows,
    schema::{Collection, Index, IndexState, Kind},
    verify::survey::read,
    ClientSession, Document, Layout, MongoResult, Store,
};
use mongodb::bson::{self, doc, Bson};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use unicode_normalization::{char::canonical_combining_class, UnicodeNormalization};

pub(super) const SEARCH: &str = "message_search";
/// The name of the upgrade step.
pub(super) const STEP: &str = "message-search";
/// Enough for every word that people type. Longer ones match by their start.
const MAX_WORD: usize = 40;
/// Messages in one transaction of `fill_search`.
const BATCH: usize = 200;
/// It ends early once it has this many words. Each one is a key in the index,
/// and MongoDB refuses a transaction that its cache cannot hold. A text of
/// 2,000 characters without spaces has almost as many words.
pub(super) const BATCH_WORDS: usize = 5_000;

/// Finds the messages with one word in several channels, newest first.
pub(super) const WORDS: Index = Index {
    keys: &[
        ("_id.origin", 1),
        ("_id.community", 1),
        ("tokens", 1),
        ("_id.channel", 1),
        ("at", -1),
        ("_id.seq", -1),
    ],
    kind: Kind::Plain,
    required: false,
};

pub(super) const FEATURE: Feature = Feature {
    commands: &[],
    // Neither is required: a community from before it works without.
    collections: &[Collection {
        name: SEARCH,
        required: false,
        saved: true,
        indexes: &[WORDS],
        check: read::message_search,
    }],
};

/// The words of a text, for storing a message and for asking. Accents, case and
/// the width of letters make no difference. Writing without spaces has no words
/// to split at, so each two neighbouring characters count as one. Mentions are
/// left out, because the text holds only the ID of who is meant.
///
/// After a change here, `--upgrade` renews every stored row.
pub(super) fn tokens(text: &str) -> BTreeSet<String> {
    let text = without_mentions(text);
    let letters = text
        .nfkd()
        .filter(|c| !ignored(*c))
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            'ı' => 'i',
            'ς' => 'σ',
            other => other,
        })
        // Puts Korean syllables and Japanese voiced letters together again.
        .nfc();
    let mut words = BTreeSet::new();
    let mut run = Vec::new();
    let mut pairs = false;
    for letter in letters.chain([' ']) {
        let spaceless = spaceless(letter);
        if !letter.is_alphanumeric() || spaceless != pairs {
            if pairs && run.len() > 1 {
                words.extend(run.windows(2).map(String::from_iter));
            } else if !run.is_empty() {
                words.insert(run.iter().take(MAX_WORD).collect());
            }
            run.clear();
            pairs = spaceless;
        }
        if letter.is_alphanumeric() {
            run.push(letter);
        }
    }
    words
}

/// Accents, which follow their letter here, and characters that nobody sees. A
/// Japanese voicing mark (class 8) makes another letter, so it stays.
fn ignored(c: char) -> bool {
    !matches!(canonical_combining_class(c), 0 | 8)
        || matches!(
            c,
            '\u{ad}' | '\u{34f}' | '\u{200c}' | '\u{200d}' | '\u{2060}' | '\u{feff}'
        )
}

/// Chinese and Japanese, then Thai and Lao, Burmese and Khmer.
pub(super) fn spaceless(c: char) -> bool {
    matches!(c,
        '\u{3005}'..='\u{3007}' | '\u{3040}'..='\u{30ff}' | '\u{31f0}'..='\u{31ff}'
        | '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}'
        | '\u{20000}'..='\u{3ffff}'
        | '\u{e00}'..='\u{eff}' | '\u{1000}'..='\u{109f}' | '\u{1780}'..='\u{17ff}')
}

/// Without `<@1>`, `<@!1>`, `<@&1>` and `<#1>`. Something else in angle brackets
/// keeps its words.
fn without_mentions(text: &str) -> String {
    let mut parts = text.split('<');
    let mut kept = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let id = ["@&", "@!", "@", "#"]
            .iter()
            .find_map(|kind| part.strip_prefix(kind));
        let after = id.and_then(|id| {
            let after = id.trim_start_matches(|c: char| c.is_ascii_digit());
            after.strip_prefix('>').filter(|_| id.len() > after.len())
        });
        kept.push(' ');
        kept.push_str(after.unwrap_or(part));
    }
    kept
}

/// Tells rows apart. Documents are equal in any order of their fields, but
/// their bytes are not.
pub(super) fn fingerprint(row: &Document) -> MongoResult<[u8; 32]> {
    Ok(Sha256::digest(bson::to_vec(row).map_err(|_| corrupt())?).into())
}

/// Finds the messages of one author. No word of a text starts with `@`, so
/// nobody can write this into a message.
pub(super) fn author_token(member: &str) -> String {
    format!("@{member}")
}

impl Layout<'_> {
    /// The row that a live message must have.
    pub(super) fn search_row(&self, channel: &str, seq: i64, message: &Message) -> Document {
        let mut words = vec![author_token(&message.author_id)];
        words.extend(tokens(&message.content));
        doc! {"_id":self.message_key(channel, seq), "at":message.created, "tokens":words}
    }
}

impl Store<'_> {
    /// In the transaction that writes the message.
    pub(super) fn index_words(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        message: &Message,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(SEARCH)
            .replace_one(
                doc! {"_id":self.message_key(channel, seq)},
                self.search_row(channel, seq, message),
            )
            .upsert(true)
            .session(session)
            .run()?;
        Ok(())
    }

    /// In the transaction that deletes the message.
    pub(super) fn drop_words(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(SEARCH)
            .delete_one(doc! {"_id":self.message_key(channel, seq)})
            .session(session)
            .run()?;
        Ok(())
    }

    /// Whether the index holds the messages from before it and can be searched.
    /// Only then may the host offer a search. It cannot tell whether an older
    /// worker wrote something since.
    pub(super) fn search_complete(&self, session: &mut ClientSession) -> MongoResult<bool> {
        let named = doc! {"name":SEARCH};
        Ok(self.has_step(session, STEP)?
            && !self
                .db
                .list_collection_names()
                .filter(named)
                .run()?
                .is_empty()
            && self.index_state(SEARCH, &WORDS)? == IndexState::Accepted)
    }

    /// The part of the upgrade that every run repeats: create the index, add
    /// the missing rows, correct the outdated ones and remove those without a
    /// message. Workers may write meanwhile, and stopping halfway is safe.
    pub(super) fn fill_search(&self) -> MongoResult<()> {
        let mut session = self.client.start_session().run()?;
        if !self.search_complete(&mut session)? {
            self.in_transaction(&mut session, |session| self.forget_step(session, STEP))?;
        }
        // A worker's first message may have made the collection without it.
        self.create_missing(SEARCH)?;
        let [mut after, end] = rows::key_bounds(self.scope);
        while let Some(last) = self.in_transaction(&mut session, |session| {
            self.fill_batch(session, &after, &end)
        })? {
            after = last;
        }
        Ok(())
    }

    /// The next messages after this key. Returns where to go on, if there may be
    /// more.
    fn fill_batch(
        &self,
        session: &mut ClientSession,
        after: &Document,
        end: &Document,
    ) -> MongoResult<Option<Document>> {
        let mut last = None;
        let (mut read, mut size) = (0, 0);
        let mut missing = BTreeMap::new();
        let messages = self.db.collection::<Document>("messages");
        let mut found = messages
            .find(doc! {"_id":{"$gt":after, "$lt":end}})
            .sort(doc! {"_id":1})
            .limit(BATCH as i64)
            .session(&mut *session)
            .run()?;
        for row in found.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            if !super::chat::deleted(&row)? {
                let channel = key.get_str("channel").map_err(|_| corrupt())?;
                let (seq, message) = self.load_message(&row, channel)?;
                let words = self.search_row(channel, seq, &message);
                size += word_count(&words);
                missing.insert(fingerprint(&words)?, words);
            }
            read += 1;
            last = Some(key.clone());
            if size >= BATCH_WORDS {
                break;
            }
        }
        let last = last.filter(|_| read == BATCH || size >= BATCH_WORDS);
        let range = match &last {
            Some(last) => doc! {"$gt":after, "$lte":last},
            None => doc! {"$gt":after, "$lt":end},
        };
        let words = self.db.collection::<Document>(SEARCH);
        let (mut wrong, mut size) = (Vec::new(), 0);
        let mut stored = words
            .find(doc! {"_id":range})
            .session(&mut *session)
            .run()?;
        for row in stored.iter(session) {
            let row = row?;
            if missing.remove(&fingerprint(&row)?).is_none() {
                size += word_count(&row);
                wrong.push(row.get("_id").cloned().unwrap_or(Bson::Null));
                if size >= BATCH_WORDS {
                    break;
                }
            }
        }
        if wrong.is_empty() && missing.is_empty() {
            return Ok(last);
        }
        // Until everything is right, the index must not look complete.
        self.forget_step(session, STEP)?;
        if !wrong.is_empty() {
            words
                .delete_many(doc! {"_id":{"$in":wrong}})
                .session(&mut *session)
                .run()?;
        }
        if size >= BATCH_WORDS {
            // That was enough for one transaction. Look at the same ones again.
            return Ok(Some(after.clone()));
        }
        if missing.is_empty() {
            return Ok(last);
        }
        let places: Vec<_> = missing
            .values()
            .filter_map(|row| row.get("_id").cloned())
            .collect();
        words
            .insert_many(missing.into_values())
            .session(&mut *session)
            .run()?;
        // MongoDB does not notice that somebody else changed what was only read
        // here. A deletion that saw no row yet would leave its words behind. So
        // change these messages and change them back: whoever edits or deletes
        // one meanwhile then conflicts with this, and one of the two runs again.
        // New messages do not, however many there are.
        for change in [
            doc! {"$set":{"indexing":true}},
            doc! {"$unset":{"indexing":true}},
        ] {
            messages
                .update_many(doc! {"_id":{"$in":&places}}, change)
                .session(&mut *session)
                .run()?;
        }
        Ok(last)
    }
}

pub(super) fn word_count(row: &Document) -> usize {
    row.get_array("tokens").map_or(1, Vec::len)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(text: &str) -> Vec<String> {
        tokens(text).into_iter().collect()
    }

    #[test]
    fn spellings_of_one_word_are_equal() {
        for (one, other, word) in [
            ("Canción", "cancion", "cancion"),
            // The accent as its own character.
            ("Cancio\u{301}n", "CANCIÓN", "cancion"),
            ("İ", "i", "i"),
            ("ISPARTA", "ısparta", "isparta"),
            ("Ｈｅｌｌｏ４２", "hello42", "hello42"),
            ("ΣΟΦΟΣ", "σοφός", "σοφοσ"),
            ("ﬁre", "FIRE", "fire"),
            ("can\u{ad}cel", "cancel", "cancel"),
            ("한국어", "\u{1112}\u{1161}\u{11ab}국어", "한국어"),
        ] {
            assert_eq!(words(one), [word], "{one}");
            assert_eq!(words(other), [word], "{other}");
        }
    }

    #[test]
    fn a_text_is_split_into_different_words() {
        assert_eq!(
            words("Well, well... it's foo_bar\n(v2.0) 🎉 @everyone"),
            ["0", "bar", "everyone", "foo", "it", "s", "v2", "well"]
        );
        assert!(words("").is_empty() && words(" \n🎉!?<>").is_empty());
        // Hindi vowel signs belong to their word.
        assert_eq!(words("हिंदी में").len(), 2);
    }

    #[test]
    fn writing_without_spaces_gives_pairs() {
        assert_eq!(words("東京都"), ["京都", "東京"]);
        assert_eq!(words("猫"), ["猫"]);
        assert_eq!(words("Rustの本、2026年"), ["2026", "rust", "の本", "年"]);
        // Half-width letters, and a voicing mark as its own character.
        assert_eq!(words("ｶﾞﾑ"), ["ガム"]);
        assert_eq!(words("カ\u{3099}ム"), ["ガム"]);
        assert_ne!(words("ガム"), words("カム"));
        assert_eq!(words("ไทย"), ["ทย", "ไท"]);
        assert_eq!(words("\u{20000}\u{20001}").len(), 1);
    }

    #[test]
    fn a_word_has_at_most_40_characters() {
        for letter in ["a", "é", "𝒳", "한"] {
            let long = words(&letter.repeat(41));
            assert_eq!(long, words(&letter.repeat(40)));
            assert_eq!(long[0].chars().count(), 40);
            assert_ne!(long, words(&letter.repeat(39)));
        }
    }

    #[test]
    fn mentions_leave_no_word_and_split_others() {
        assert!(words("<@12><@!34> <@&56>\n<#78>").is_empty());
        assert_eq!(words("a<@12>b"), ["a", "b"]);
        for text in ["<12>", "<@12", "<#12 >", "@12", "<<@!12", "<@&12&>"] {
            assert_eq!(words(text), ["12"], "{text}");
        }
        assert_eq!(words("1 <@> 2 <x>"), ["1", "2", "x"]);
        // The author's word starts with a sign that no text can bring in.
        assert!(tokens("@m_a ＠m_a").iter().all(|word| !word.contains('@')));
    }
}
