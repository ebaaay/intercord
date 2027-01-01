//! The card below a message with a link: the title, description and name of the
//! site, as `intercord-unfurl` found them.
//!
//! The gateway asks here which link of a message to fetch, and gives the answer of
//! the site back. Both ask for the author's sign-in and for `EMBED_LINKS`, as in
//! Discord. The link always comes from the stored message, so nobody can have
//! another one fetched or shown.
//!
//! `message_embeds` has one row for each card, under the message's own key. An edit
//! that changes the link and a deletion remove it. An older worker does not, so a
//! card is shown only while its link is the one of the message.
//!
//! The row also holds the site's picture, as small as the thumbnail service made
//! it. Whoever can read the message at that moment can fetch it.
use super::{
    access::{Access, Policy},
    chat::{exact_key, Message, MessageId},
    chat_commands::{TextChannel, TextGrant},
    community_icon::{is_hash, measure, public_hash, sha256},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    links::first_link,
    message_changes::Change,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    ClientSession, DateTime, Document, Failure, Layout, MongoResult, Reply, Store,
};
use crate::display::showable;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::roles;
use mongodb::bson::{doc, spec::BinarySubtype, Binary, Bson};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest as _, Sha256};
use std::collections::HashMap;

pub(super) const EMBEDS: &str = "message_embeds";
/// Of `intercord-unfurl`, in characters.
const MAX_TITLE: usize = 256;
const MAX_DESCRIPTION: usize = 512;
const MAX_SITE: usize = 100;
/// Discord shows it with 80 pixels, so this is sharp on most screens.
const MAX_SIDE: u32 = 128;
/// A PNG of that size without any compression takes 66 KB.
const MAX_PICTURE: usize = 70 * 1024;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<EmbedWanted>(),
        member::<EmbedSet>(),
        member::<EmbedPicture>(),
    ],
    // Starts empty, and MongoDB creates it with the first card.
    collections: &[optional(EMBEDS, read::message_embeds)],
};

/// Which link of one's own message to fetch for its card, if any.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmbedWanted {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
}

request!(
    EmbedWanted,
    "embed_wanted",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1" }
);

/// What the site said. Kept only if the message still has this link.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmbedSet {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub url: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub site: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub image: Option<Image>,
}

/// The type and the sides come from the bytes.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Image {
    pub data: String,
}

request!(
    EmbedSet,
    "embed_set",
    optional: ["title", "description", "site", "image"],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1",
        "url": "https://example.org/", "title": "A", "description": "B", "site": "C",
        "image": { "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==" } }
);

/// The picture of a card. A message keeps its ID when it gets another card, so the
/// hash says which one is meant.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmbedPicture {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub hash: String,
}

request!(
    EmbedPicture,
    "embed_picture",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1",
        "hash": "0123456789abcdef0123456789abcdef" }
);

/// May post in the channel and show cards there, at this moment.
pub(super) struct ShowsCards(String);

impl Policy for ShowsCards {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let config = ctx.roles()?;
        if !config.channels.iter().any(|entry| entry.id == self.0) {
            return Ok(Err(Failure::Denied));
        }
        let owner = ctx.store.ownership_state(ctx.session)?.owner;
        let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
        let allowed =
            roles::can_embed(&config, actor, Some(&owner), &self.0).map_err(|_| corrupt())?;
        Ok(allowed.then_some(()).ok_or(Failure::Denied))
    }
}

/// A row of `message_embeds`.
pub(super) struct Card {
    url: String,
    title: Option<String>,
    description: Option<String>,
    site: Option<String>,
    picture: Option<Picture>,
}

struct Picture {
    sha256: String,
    kind: &'static str,
    sides: [u32; 2],
    /// Missing where a page reads the row.
    data: Option<Vec<u8>>,
}

/// In the shape of Discord's embeds.
#[derive(Clone, Serialize)]
pub(super) struct Shown {
    #[serde(rename = "type")]
    kind: &'static str,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider: Option<Provider>,
    /// Without an address, because it comes from this host alone.
    #[serde(skip_serializing_if = "Option::is_none")]
    thumbnail: Option<Thumbnail>,
}

#[derive(Clone, Serialize)]
struct Thumbnail {
    hash: String,
    width: u32,
    height: u32,
}

#[derive(Clone, Serialize)]
struct Provider {
    name: String,
}

impl Picture {
    fn new(data: Vec<u8>) -> Option<Self> {
        let (kind, width, height) = measure(&data)?;
        let sides = [width, height];
        let fits =
            data.len() <= MAX_PICTURE && sides.iter().all(|side| (1..=MAX_SIDE).contains(side));
        fits.then(|| Self {
            sha256: hex::encode(Sha256::digest(&data)),
            kind,
            sides,
            data: Some(data),
        })
    }

    fn from_row(row: &Document) -> MongoResult<Self> {
        if row.contains_key("data") {
            let data = row.get_binary_generic("data").map_err(|_| corrupt())?;
            let picture = Self::new(data.clone()).ok_or_else(corrupt)?;
            return (picture.row() == *row)
                .then_some(picture)
                .ok_or_else(corrupt);
        }
        let side = |name| {
            let side = row
                .get_i32(name)
                .ok()
                .and_then(|side| u32::try_from(side).ok());
            side.filter(|side| (1..=MAX_SIDE).contains(side))
                .ok_or_else(corrupt)
        };
        let hash = row.get_str("sha256").map_err(|_| corrupt())?;
        let kind = match row.get_str("type") {
            Ok("image/png") => "image/png",
            Ok("image/jpeg") => "image/jpeg",
            _ => return Err(corrupt()),
        };
        if row.len() != 4 || !sha256(hash) {
            return Err(corrupt());
        }
        Ok(Self {
            sha256: hash.to_owned(),
            kind,
            sides: [side("width")?, side("height")?],
            data: None,
        })
    }

    fn row(&self) -> Document {
        let [width, height] = self.sides.map(u32::cast_signed);
        let mut row =
            doc! {"sha256":&self.sha256, "type":self.kind, "width":width, "height":height};
        if let Some(data) = &self.data {
            let subtype = BinarySubtype::Generic;
            row.insert(
                "data",
                Binary {
                    subtype,
                    bytes: data.clone(),
                },
            );
        }
        row
    }
}

impl Card {
    fn sound(&self) -> bool {
        let texts = [
            (&self.title, MAX_TITLE),
            (&self.description, MAX_DESCRIPTION),
            (&self.site, MAX_SITE),
        ];
        let fits = |text: &String, max| text == text.trim() && showable(text, max);
        first_link(&self.url) == Some(&self.url)
            && texts.iter().any(|(text, _)| text.is_some())
            && texts
                .iter()
                .all(|(text, max)| text.as_ref().is_none_or(|text| fits(text, *max)))
    }

    fn row(&self, key: Document) -> Document {
        let mut row = doc! {"_id":key, "url":&self.url, "createdAt":DateTime::now()};
        for (name, text) in self.texts() {
            if let Some(text) = text {
                row.insert(name, text);
            }
        }
        if let Some(picture) = &self.picture {
            row.insert("image", picture.row());
        }
        row
    }

    fn texts(&self) -> [(&'static str, &Option<String>); 3] {
        [
            ("title", &self.title),
            ("description", &self.description),
            ("site", &self.site),
        ]
    }

    fn from_row(row: &Document) -> MongoResult<Self> {
        let text = |name| match row.get(name) {
            None => Ok(None),
            Some(Bson::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(corrupt()),
        };
        let card = Self {
            url: text("url")?.ok_or_else(corrupt)?,
            title: text("title")?,
            description: text("description")?,
            site: text("site")?,
            picture: match row.get("image") {
                None => None,
                Some(Bson::Document(image)) => Some(Picture::from_row(image)?),
                Some(_) => return Err(corrupt()),
            },
        };
        let texts = card
            .texts()
            .iter()
            .filter(|(_, text)| text.is_some())
            .count();
        let fields = 3 + texts + usize::from(card.picture.is_some());
        if row.len() != fields || row.get_datetime("createdAt").is_err() || !card.sound() {
            return Err(corrupt());
        }
        Ok(card)
    }

    fn shown(self) -> Shown {
        Shown {
            kind: "link",
            url: self.url,
            title: self.title,
            description: self.description,
            provider: self.site.map(|name| Provider { name }),
            thumbnail: self.picture.map(|Picture { sha256, sides, .. }| Thumbnail {
                hash: public_hash(&sha256).to_owned(),
                width: sides[0],
                height: sides[1],
            }),
        }
    }
}

#[cfg(test)]
impl Shown {
    /// The card that takes the most bytes.
    pub(super) fn widest() -> Vec<Self> {
        let text = |length: usize| Some("🟩".repeat(length));
        let card = Card {
            url: format!("https://example.org/{}", "a".repeat(2_028)),
            title: text(MAX_TITLE),
            description: text(MAX_DESCRIPTION),
            site: text(MAX_SITE),
            picture: Some(Picture {
                sha256: "f".repeat(64),
                kind: "image/jpeg",
                sides: [MAX_SIDE; 2],
                data: None,
            }),
        };
        assert!(card.sound());
        vec![card.shown()]
    }
}

impl Layout<'_> {
    pub(super) fn embed(&self, row: &Document, channel: &str) -> MongoResult<(i64, Card)> {
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let seq = key.get_i64("seq").map_err(|_| corrupt())?;
        exact_key(row, self.message_key(channel, seq))?;
        Ok((seq, Card::from_row(row)?))
    }
}

impl Store<'_> {
    /// The link of this member's own message that has no card yet.
    fn link_without_card(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        author: &str,
    ) -> MongoResult<Option<String>> {
        let Some(row) = self.live_row(session, channel, seq)? else {
            return Ok(None);
        };
        let mut message = self.message(&row, channel, seq)?;
        // The names of stickers can stand in for a text, and are none.
        message.show_stickers(self.stickers_of(session, channel, seq)?);
        let Some(link) = first_link(&message.content).filter(|_| message.author_id == author)
        else {
            return Ok(None);
        };
        // As in Discord, a poll shows nothing below it.
        if self.poll_of(session, channel, seq)?.is_some() {
            return Ok(None);
        }
        let card = self.read(session, EMBEDS, self.message_key(channel, seq))?;
        // One that an older worker left behind an edit counts as none.
        let same = card.is_some_and(|card| card.get_str("url") == Ok(link));
        Ok((!same).then(|| link.to_owned()))
    }

    fn set_embed(
        &self,
        session: &mut ClientSession,
        (channel, seq): (&str, i64),
        card: &Card,
        author: &str,
    ) -> MongoResult<bool> {
        let wanted = self.link_without_card(session, channel, seq, author)?;
        if wanted.as_deref() != Some(&card.url) {
            // This retry may be seeing the card of the same request.
            return Ok(self.commit_was_unclear());
        }
        // An edit, a deletion and the loss of a right move the same row. One of
        // them runs again and sees the other, so no card comes back after them.
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        let key = self.message_key(channel, seq);
        self.db
            .collection::<Document>(EMBEDS)
            .replace_one(doc! {"_id":&key}, card.row(key.clone()))
            .upsert(true)
            .session(&mut *session)
            .run()?;
        self.record_change(session, channel, seq, Change::Update, DateTime::now())?;
        Ok(true)
    }

    /// Put the cards below these messages.
    pub(super) fn add_embeds(
        &self,
        session: &mut ClientSession,
        channel: &str,
        messages: Vec<(i64, &mut Message)>,
    ) -> MongoResult<()> {
        let linked = messages.iter();
        let linked = linked.filter(|(_, message)| first_link(&message.content).is_some());
        let keys: Vec<_> = linked
            .map(|(seq, _)| self.message_key(channel, *seq))
            .collect();
        if keys.is_empty() {
            return Ok(());
        }
        let mut cursor = self
            .db
            .collection::<Document>(EMBEDS)
            .find(doc! {"_id":{"$in":keys}})
            .projection(doc! {"image.data":0})
            .session(&mut *session)
            .run()?;
        let mut cards = HashMap::new();
        for row in cursor.iter(session) {
            // A damaged card must not close the channel. `--verify` names it.
            if let Ok((seq, card)) = self.embed(&row?, channel) {
                cards.insert(seq, card.shown());
            }
        }
        for (seq, message) in messages {
            let card = cards.get(&seq);
            let card = card.filter(|card| first_link(&message.content) == Some(&card.url));
            message.embeds = card.cloned().into_iter().collect();
        }
        Ok(())
    }

    /// The picture with this hash, if the message still has its card.
    fn embed_picture(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        hash: &str,
    ) -> MongoResult<Option<Picture>> {
        let Some(row) = self.live_row(session, channel, seq)? else {
            return Ok(None);
        };
        let message = self.message(&row, channel, seq)?;
        let Some(row) = self.read(session, EMBEDS, self.message_key(channel, seq))? else {
            return Ok(None);
        };
        let Ok((_, card)) = self.embed(&row, channel) else {
            return Ok(None);
        };
        let current = first_link(&message.content) == Some(&card.url);
        let picture = card.picture.filter(|_| current);
        Ok(picture.filter(|picture| public_hash(&picture.sha256) == hash))
    }

    /// Remove the card of a message that is being edited or deleted, unless the
    /// new text has the same link.
    pub(super) fn drop_embed(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        content: &str,
    ) -> MongoResult<()> {
        let mut gone = doc! {"_id":self.message_key(channel, seq)};
        if let Some(link) = first_link(content) {
            gone.insert("url", doc! {"$ne":link});
        }
        self.db
            .collection::<Document>(EMBEDS)
            .delete_one(gone)
            .session(session)
            .run()?;
        Ok(())
    }
}

impl MemberCommand for EmbedWanted {
    type Input = Self;
    type Policy = ShowsCards;
    /// `embed_set` checks everything again before anybody sees something.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ShowsCards {
        ShowsCards(input.channel.clone())
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let MessageId(seq) = input.message;
        let author = &ctx.actor.member;
        let link = (ctx.store).link_without_card(ctx.session, &input.channel, seq, author)?;
        Ok(Ok(match link {
            Some(url) => json!({"ok":true, "url":url}),
            None => json!({"ok":true}),
        }))
    }
}

impl MemberCommand for EmbedSet {
    type Input = (String, i64, Card);
    type Policy = ShowsCards;
    /// The write moves the counter, as for an edit.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self::Input), Failure> {
        let card = Card {
            url: self.url,
            title: self.title,
            description: self.description,
            site: self.site,
            picture: match self.image {
                None => None,
                Some(Image { data }) => {
                    if data.len() > MAX_PICTURE.div_ceil(3) * 4 {
                        return Err(Failure::Invalid);
                    }
                    let data = STANDARD.decode(data).map_err(|_| Failure::Invalid)?;
                    Some(Picture::new(data).ok_or(Failure::Invalid)?)
                }
            },
        };
        if !valid_id(&self.channel) || !card.sound() {
            return Err(Failure::Invalid);
        }
        let MessageId(seq) = self.message;
        Ok((self.session, (self.channel, seq, card)))
    }

    fn policy((channel, _, _): &Self::Input) -> ShowsCards {
        ShowsCards(channel.clone())
    }

    fn run(
        (channel, seq, card): &Self::Input,
        ctx: &mut Context<'_>,
        (): (),
    ) -> MongoResult<Reply> {
        let author = &ctx.actor.member;
        let stored = (ctx.store).set_embed(ctx.session, (channel, *seq), card, author)?;
        Ok(Ok(json!({"ok":true, "stored":stored})))
    }
}

impl MemberCommand for EmbedPicture {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) || !is_hash(&self.hash) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, _: TextGrant) -> MongoResult<Reply> {
        let MessageId(seq) = input.message;
        let found = (ctx.store).embed_picture(ctx.session, &input.channel, seq, &input.hash)?;
        let Some((kind, data)) = found.and_then(|found| Some((found.kind, found.data?))) else {
            return Ok(Err(Failure::NotFound));
        };
        Ok(Ok(
            json!({"ok":true, "type":kind, "data":STANDARD.encode(data)}),
        ))
    }
}
