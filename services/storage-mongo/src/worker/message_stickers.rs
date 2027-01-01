//! Stickers in messages of text and announcement channels: one to three, with or
//! without text, by whoever may post. Discord asks for no more with stickers of
//! the same community.
//!
//! A message without a text is stored with the names of its stickers as its text,
//! `:Retro cat:`. So a worker from before stickers shows that, and does not take a
//! message without content for a damaged one. `message_stickers` has one row
//! for each message with stickers, under the message's own key. The names stay
//! as they were, also when a sticker is renamed or removed.
use super::{
    audit_log::entry_id,
    chat::{exact_key, field, Message},
    corrupt,
    dispatch::Feature,
    schema::optional,
    stickers::valid_name,
    verify::survey::read,
    ClientSession, Document, Layout, MongoResult, Store,
};
use mongodb::bson::{doc, Bson};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};

pub(super) const SENT: &str = "message_stickers";
/// As in Discord.
const MOST: usize = 3;

pub(super) const FEATURE: Feature = Feature {
    commands: &[],
    // Starts empty, and MongoDB creates it with the first one.
    collections: &[optional(SENT, read::message_stickers)],
};

/// A sticker as the reader of a message gets it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(super) struct Sent {
    pub(super) id: String,
    pub(super) name: String,
}

#[cfg(test)]
impl Sent {
    /// The most that there are, and the largest.
    pub(super) fn widest() -> Vec<Self> {
        let one = Self {
            id: i64::MAX.to_string(),
            name: "🟩".repeat(30),
        };
        vec![one; MOST]
    }
}

/// Whether a post can name these, none of them twice.
pub(super) fn valid_references(ids: &[String]) -> bool {
    let different: BTreeSet<_> = ids.iter().collect();
    ids.len() <= MOST && different.len() == ids.len() && ids.iter().all(|id| entry_id(id).is_some())
}

/// What is stored as the text of a message.
pub(super) fn stored_text(text: &str, stickers: &[Sent]) -> String {
    if !text.is_empty() {
        return text.to_owned();
    }
    let names = stickers.iter().map(|sticker| format!(":{}:", sticker.name));
    names.collect::<Vec<_>>().join(" ")
}

impl Message {
    /// For readers who know stickers, who get no names in place of a text.
    pub(super) fn show_stickers(&mut self, stickers: Vec<Sent>) {
        if !stickers.is_empty() && self.content == stored_text("", &stickers) {
            self.content.clear();
        }
        self.stickers = stickers;
    }
}

impl Layout<'_> {
    pub(super) fn sent(&self, row: &Document, channel: &str, seq: i64) -> MongoResult<Vec<Sent>> {
        exact_key(row, self.message_key(channel, seq))?;
        let items = row.get_array("items").map_err(|_| corrupt())?;
        let sent = items.iter().map(|item| {
            let item = item.as_document().ok_or_else(corrupt)?;
            let id = item.get_i64("id").map_err(|_| corrupt())?;
            let name = field(item, "name")?;
            if item.len() != 2 || !valid_name(name) {
                return Err(corrupt());
            }
            Ok(Sent {
                id: id.to_string(),
                name: name.to_owned(),
            })
        });
        let sent: Vec<_> = sent.collect::<MongoResult<_>>()?;
        let ids: Vec<_> = sent.iter().map(|sticker| sticker.id.clone()).collect();
        if row.len() != 2 || sent.is_empty() || !valid_references(&ids) {
            return Err(corrupt());
        }
        Ok(sent)
    }
}

impl Store<'_> {
    /// The stickers that a new message names, or `None` if one is not here. A
    /// removal moves the same counter as the post, so one of them runs again.
    pub(super) fn chosen_stickers(
        &self,
        session: &mut ClientSession,
        ids: &[String],
    ) -> MongoResult<Option<Vec<Sent>>> {
        if ids.is_empty() {
            return Ok(Some(Vec::new()));
        }
        let here = self.stickers(session)?;
        let chosen = ids.iter().map(|id| {
            let mut here = here.iter();
            let found = here.find(|sticker| sticker.id.to_string() == *id)?;
            Some(Sent {
                id: id.clone(),
                name: found.words.name.clone(),
            })
        });
        Ok(chosen.collect())
    }

    /// Those of one message, which may have none.
    pub(super) fn stickers_of(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<Vec<Sent>> {
        let row = self.read(session, SENT, self.message_key(channel, seq))?;
        row.map_or(Ok(Vec::new()), |row| self.sent(&row, channel, seq))
    }

    pub(super) fn send_stickers(
        &self,
        session: &mut ClientSession,
        (channel, seq): (&str, i64),
        stickers: &[Sent],
    ) -> MongoResult<()> {
        let item = |sticker: &Sent| {
            let id = entry_id(&sticker.id).ok_or_else(corrupt)?;
            Ok(Bson::from(doc! {"id":id, "name":&sticker.name}))
        };
        let items = stickers.iter().map(item);
        let items: Vec<_> = items.collect::<MongoResult<_>>()?;
        self.db
            .collection::<Document>(SENT)
            .insert_one(doc! {"_id":self.message_key(channel, seq), "items":items})
            .session(session)
            .run()?;
        Ok(())
    }

    /// Put the stickers below these messages. The same message may be there
    /// twice: in the page and among what changed.
    pub(super) fn add_stickers<'a>(
        &self,
        session: &mut ClientSession,
        channel: &str,
        messages: impl IntoIterator<Item = &'a mut Message>,
    ) -> MongoResult<()> {
        let messages = messages.into_iter().map(|one| Ok((one.number()?, one)));
        let mut messages: Vec<_> = messages.collect::<MongoResult<_>>()?;
        let sequences: BTreeSet<_> = messages.iter().map(|(seq, _)| *seq).collect();
        if sequences.is_empty() {
            return Ok(());
        }
        let keys = sequences.iter().map(|seq| self.message_key(channel, *seq));
        let keys: Vec<_> = keys.collect();
        let mut cursor = self
            .db
            .collection::<Document>(SENT)
            .find(doc! {"_id":{"$in":keys}})
            .session(&mut *session)
            .run()?;
        let mut found = HashMap::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let seq = key.get_i64("seq").map_err(|_| corrupt())?;
            found.insert(seq, self.sent(&row, channel, seq)?);
        }
        for (seq, message) in &mut messages {
            if let Some(stickers) = found.get(seq) {
                message.show_stickers(stickers.clone());
            }
        }
        Ok(())
    }

    /// In the transaction that deletes the message.
    pub(super) fn drop_stickers(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(SENT)
            .delete_one(doc! {"_id":self.message_key(channel, seq)})
            .session(session)
            .run()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(names: &[&str]) -> Vec<Sent> {
        let sent = names.iter().zip(1..).map(|(name, id)| Sent {
            id: id.to_string(),
            name: (*name).to_owned(),
        });
        sent.collect()
    }

    #[test]
    fn only_names_in_place_of_a_text_are_hidden() {
        let two = sent(&["Retro cat", "Dog"]);
        assert_eq!(stored_text("", &two), ":Retro cat: :Dog:");
        assert_eq!(stored_text("Hi", &two), "Hi");
        assert_eq!(stored_text("", &[]), "");
        for (stored, shown) in [
            (":Retro cat: :Dog:", ""),
            ("Hi", "Hi"),
            (":Retro cat:", ":Retro cat:"),
        ] {
            let mut message = Message::sample(1, stored.into());
            message.show_stickers(two.clone());
            assert_eq!((message.content.as_str(), &message.stickers), (shown, &two));
        }
        let mut plain = Message::sample(1, String::new());
        plain.show_stickers(Vec::new());
        assert!(plain.stickers.is_empty());
    }

    #[test]
    fn a_post_names_up_to_three_different_stickers() {
        let valid = |ids: &[&str]| {
            let ids: Vec<_> = ids.iter().map(|id| (*id).to_owned()).collect();
            valid_references(&ids)
        };
        assert!(valid(&[]) && valid(&["1"]) && valid(&["3", "1", "2"]));
        assert!(!valid(&["1", "2", "3", "4"]) && !valid(&["1", "1"]));
        for bad in ["", "0", "01", "-1", "a", "9223372036854775808"] {
            assert!(!valid(&[bad]), "{bad}");
        }
    }
}
