//! Custom emoji of the community, with Discord's names, limits and rights.
//!
//! `CREATE_GUILD_EXPRESSIONS` adds emoji and changes one's own.
//! `MANAGE_GUILD_EXPRESSIONS` changes and removes all, and adds none. Every
//! member can see them. Two emoji may have the same name: the ID tells them apart.
//!
//! This process never decodes a picture. It walks through the blocks of the file
//! to learn its type, its sides and whether it moves. The picture of an emoji
//! never changes, so whoever has it by its ID can keep it.
use super::{
    access::{Access, AnyMember, Policy},
    audit_changes::field,
    audit_log::{entry_id, number, Action},
    change_request::Request,
    chat::exact_key,
    corrupt,
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    pairwise, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    Failure, Reply,
};
use crate::{changed, valid_discord_id, Store, StoreError};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::{
    admission::Scope,
    roles::{self, CREATE_GUILD_EXPRESSIONS, MANAGE_GUILD_EXPRESSIONS},
};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest as _, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const EMOJI: &str = "community_emoji";
pub(super) const EVENT: &str = "emoji_changed";
const MAX_BYTES: usize = 256 * 1024;
/// As for the community's picture. A small file can name a huge one.
const MAX_SIDE: u32 = 512;
/// Still emoji, and as many animated ones.
pub(super) const MAX_OF_A_KIND: usize = 50;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<EmojiAdd>(),
        member::<EmojiGet>(),
        member::<EmojiRemove>(),
        member::<EmojiRename>(),
        member::<Emojis>(),
    ],
    collections: &[optional(EMOJI, read::community_emoji)],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmojiAdd {
    pub session: Digest,
    pub request_id: String,
    pub name: String,
    /// The file in base64. Its bytes say what it is.
    pub data: String,
}

request!(
    EmojiAdd,
    "emoji_add",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "name": "retro",
        "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmojiRename {
    pub session: Digest,
    pub request_id: String,
    pub emoji: String,
    /// The name that the member saw.
    pub from: String,
    pub name: String,
}

request!(
    EmojiRename,
    "emoji_rename",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "emoji": "1585000000000000000",
        "from": "retro", "name": "arcade" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmojiRemove {
    pub session: Digest,
    pub request_id: String,
    pub emoji: String,
}

request!(
    EmojiRemove,
    "emoji_remove",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "emoji": "1585000000000000000" }
);

/// All emoji, the oldest first, without their pictures. As in Discord, only
/// whoever may add or change emoji sees who added each.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Emojis {
    pub session: Digest,
    /// The community's ID in Discord's form, from a gateway that answers in that
    /// form. It gets people instead of member keys, and whether the member may
    /// add emoji, so that it refuses others before it looks at their picture.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub guild: Option<String>,
}

request!(Emojis, "emojis", optional: ["guild"],
    example: { "session": "b".repeat(64), "guild": "1" });

/// The picture of one emoji.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmojiGet {
    pub session: Digest,
    pub emoji: String,
}

request!(
    EmojiGet,
    "emoji_get",
    optional: [],
    example: { "session": "b".repeat(64), "emoji": "1585000000000000000" }
);

fn valid_name(name: &str) -> bool {
    (2..=32).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// What the blocks of a file say about it.
#[derive(Debug, PartialEq)]
pub(super) struct Measured {
    pub(super) kind: &'static str,
    pub(super) sides: [u32; 2],
    pub(super) animated: bool,
}

pub(super) fn measure(bytes: &[u8]) -> Option<Measured> {
    png(bytes)
        .or_else(|| jpeg(bytes))
        .or_else(|| gif(bytes))
        .or_else(|| webp(bytes))
}

fn short(bytes: [u8; 2]) -> u32 {
    u16::from_le_bytes(bytes).into()
}

/// The chunk that makes a PNG move comes before the first one with content.
fn png(bytes: &[u8]) -> Option<Measured> {
    let header = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR")?;
    let side = |at| Some(u32::from_be_bytes(*header.get(at..)?.first_chunk()?));
    let sides = [side(0)?, side(4)?];
    // The rest of the header and its checksum.
    let (mut rest, mut animated) = (header.get(17..)?, false);
    loop {
        let length = u32::from_be_bytes(*rest.first_chunk()?);
        match rest.get(4..8)? {
            b"IDAT" => {
                return Some(Measured {
                    kind: "image/png",
                    sides,
                    animated,
                })
            }
            b"acTL" => animated = true,
            _ => {}
        }
        // Around the content are the length, the name and the checksum.
        rest = rest.get(usize::try_from(length).ok()?.checked_add(12)?..)?;
    }
}

/// An index of more pictures in the file (`MPF`) is refused, wherever it is. It
/// can name one for bright screens, of any size, which Chromium decodes too.
fn jpeg(bytes: &[u8]) -> Option<Measured> {
    let mut rest = bytes.strip_prefix(b"\xff\xd8")?;
    let index = |part: &[u8]| part.starts_with(b"\xff\xe2") && part.ends_with(b"MPF\0");
    if bytes.windows(8).any(index) {
        return None;
    }
    loop {
        match *rest {
            [0xff, 0xff, ..] => rest = &rest[1..],
            [0xff, 0xc0..=0xc2, _, _, 8, h1, h0, w1, w0, ..] => {
                return Some(Measured {
                    kind: "image/jpeg",
                    sides: [short([w0, w1]), short([h0, h1])],
                    animated: false,
                })
            }
            [0xff, 0xc4 | 0xdb | 0xdd | 0xe0..=0xef | 0xfe, l1, l0, ..] => {
                let length = usize::from(u16::from_be_bytes([l1, l0]));
                rest = rest.get(2 + length..).filter(|_| length >= 2)?;
            }
            _ => return None,
        }
    }
}

/// A GIF moves if it has more than one frame. A frame may reach beyond the
/// sides that the file names, and readers then make the picture larger.
fn gif(bytes: &[u8]) -> Option<Measured> {
    let rest = bytes
        .strip_prefix(b"GIF87a")
        .or_else(|| bytes.strip_prefix(b"GIF89a"))?;
    let colors = |flags: u8| match flags & 0x80 {
        0 => 0,
        _ => 3 << ((flags & 7) + 1),
    };
    let [w0, w1, h0, h1, flags, _, _, ref rest @ ..] = *rest else {
        return None;
    };
    let mut sides = [short([w0, w1]), short([h0, h1])];
    let (mut rest, mut frames) = (rest.get(colors(flags)..)?, 0);
    loop {
        rest = match *rest {
            [0x3b, ..] if frames > 0 => {
                return Some(Measured {
                    kind: "image/gif",
                    sides,
                    animated: frames > 1,
                })
            }
            [0x21, _, ref rest @ ..] => after_blocks(rest)?,
            [0x2c, x0, x1, y0, y1, w0, w1, h0, h1, flags, ref rest @ ..] => {
                frames += 1;
                sides[0] = sides[0].max(short([x0, x1]) + short([w0, w1]));
                sides[1] = sides[1].max(short([y0, y1]) + short([h0, h1]));
                // One byte about the compression follows the colors.
                after_blocks(rest.get(colors(flags) + 1..)?)?
            }
            _ => return None,
        };
    }
}

/// Behind the content of a GIF's block, which ends with an empty part.
fn after_blocks(mut rest: &[u8]) -> Option<&[u8]> {
    loop {
        let (&length, content) = rest.split_first()?;
        rest = content.get(usize::from(length)..)?;
        if length == 0 {
            return Some(rest);
        }
    }
}

fn webp(bytes: &[u8]) -> Option<Measured> {
    if bytes.get(..4)? != b"RIFF" || bytes.get(8..12)? != b"WEBP" {
        return None;
    }
    let (sides, animated) = match (bytes.get(12..16)?, bytes.get(20..)?) {
        (b"VP8 ", &[_, _, _, 0x9d, 0x01, 0x2a, w0, w1, h0, h1, ..]) => {
            ([[w0, w1], [h0, h1]].map(|side| short(side) & 0x3fff), false)
        }
        (b"VP8L", &[0x2f, a, b, c, d, ..]) => {
            let bits = u32::from_le_bytes([a, b, c, d]);
            ([bits, bits >> 14].map(|side| (side & 0x3fff) + 1), false)
        }
        (b"VP8X", &[flags, _, _, _, w0, w1, w2, h0, h1, h2, ..]) => {
            let sides = [[w0, w1, w2, 0], [h0, h1, h2, 0]];
            let sides = sides.map(|side| u32::from_le_bytes(side) + 1);
            (sides, flags & 0x02 != 0)
        }
        _ => return None,
    };
    Some(Measured {
        kind: "image/webp",
        sides,
        animated,
    })
}

pub(super) struct Picture {
    kind: &'static str,
    animated: bool,
    sha256: String,
    data: Vec<u8>,
}

impl Picture {
    fn new(data: Vec<u8>) -> Option<Self> {
        if data.len() > MAX_BYTES {
            return None;
        }
        let found = measure(&data)?;
        let fits = found.sides.iter().all(|side| (1..=MAX_SIDE).contains(side));
        fits.then(|| Self {
            kind: found.kind,
            animated: found.animated,
            sha256: hex::encode(Sha256::digest(&data)),
            data,
        })
    }
}

/// A row without its picture.
pub(super) struct Emoji {
    pub(super) id: i64,
    pub(super) name: String,
    pub(super) animated: bool,
    /// Who added it. It stays theirs if they leave and join again.
    pub(super) creator: String,
    sha256: String,
}

fn key(scope: Scope<'_>, id: i64) -> Document {
    let mut key = rows::key(scope);
    key.insert("emoji", id);
    key
}

/// A row, which may lack `data`.
fn details(scope: Scope<'_>, row: &Document) -> MongoResult<Emoji> {
    let text = |field| row.get_str(field).map_err(|_| corrupt());
    let id = row
        .get_document("_id")
        .and_then(|key| key.get_i64("emoji"))
        .map_err(|_| corrupt())?;
    exact_key(row, key(scope, id))?;
    let emoji = Emoji {
        id,
        name: text("name")?.to_owned(),
        animated: row.get_bool("animated").map_err(|_| corrupt())?,
        creator: text("creator")?.to_owned(),
        sha256: text("sha256")?.to_owned(),
    };
    let sound = row.len() == 5 + usize::from(row.contains_key("data"))
        && id > 0
        && valid_name(&emoji.name)
        && pairwise(&emoji.creator)
        && super::digest(&emoji.sha256).is_some();
    sound.then_some(emoji).ok_or_else(corrupt)
}

/// A whole row, with its picture unless the content is damaged.
pub(super) fn stored(scope: Scope<'_>, row: &Document) -> MongoResult<(Emoji, Option<Picture>)> {
    let emoji = details(scope, row)?;
    let data = row.get_binary_generic("data").map_err(|_| corrupt())?;
    let picture = Picture::new(data.clone())
        .filter(|found| found.sha256 == emoji.sha256 && found.animated == emoji.animated);
    Ok((emoji, picture))
}

/// The emoji of a change, and its name before and after it.
pub(super) fn receipt(row: &Document) -> MongoResult<(i64, [Option<&str>; 2])> {
    let name = |field| match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::String(name)) if valid_name(name) => Ok(Some(name.as_str())),
        _ => Err(corrupt()),
    };
    let id = row.get_i64("emoji").map_err(|_| corrupt())?;
    let names = [name("before")?, name("after")?];
    let fits = matches!(
        (row.get_str("action"), names),
        (Ok("added"), [None, Some(_)])
            | (Ok("renamed"), [Some(_), Some(_)])
            | (Ok("removed"), [Some(_), None])
    );
    if !fits || row.len() != 10 || id <= 0 {
        return Err(corrupt());
    }
    Ok((id, names))
}

pub(super) fn new_id() -> MongoResult<i64> {
    let mut random = [0; 4];
    getrandom::fill(&mut random).map_err(|_| Error::custom(StoreError::Unavailable))?;
    number(DateTime::now(), u32::from_be_bytes(random)).ok_or_else(corrupt)
}

impl Store<'_> {
    pub(super) fn emojis(&self, session: &mut ClientSession) -> MongoResult<Vec<Emoji>> {
        let every = doc! { "$gte": key(self.scope, 1), "$lte": key(self.scope, i64::MAX) };
        let mut cursor = self
            .db
            .collection::<Document>(EMOJI)
            .find(doc! { "_id": every })
            .projection(doc! { "data": 0 })
            .sort(doc! { "_id": 1 })
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        rows.map(|row| details(self.scope, &row?)).collect()
    }
}

/// Holds one of these permissions. Says whether the member may also change the
/// emoji and stickers of others.
pub(super) struct Expressions(pub(super) u64);

pub(super) const CHANGE: Expressions =
    Expressions(CREATE_GUILD_EXPRESSIONS | MANAGE_GUILD_EXPRESSIONS);

impl Policy for Expressions {
    const ACCESS: Access = Access::Permission;
    type Granted = bool;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<bool, Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.roles()?;
        let holds = |permissions| {
            roles::holds(
                &config,
                (&ctx.actor.member, ctx.actor.revision),
                (&owner, owner_generation),
                permissions,
            )
        };
        Ok(if holds(self.0) {
            Ok(holds(MANAGE_GUILD_EXPRESSIONS))
        } else {
            Err(Failure::Denied)
        })
    }
}

pub(super) enum Step {
    Add { name: String, picture: Picture },
    Rename { id: i64, from: String, name: String },
    Remove { id: i64 },
}

pub(super) struct Change {
    request_id: String,
    step: Step,
}

impl Change {
    fn new(request_id: String, step: Option<Step>) -> Result<Self, Failure> {
        let step = step.filter(|_| valid_id(&request_id));
        let step = step.ok_or(Failure::Invalid)?;
        Ok(Self { request_id, step })
    }

    fn run(&self, ctx: &mut Context<'_>, manages: bool) -> MongoResult<Reply> {
        let answer = |id: i64, changed: bool, retry: bool| {
            let id = id.to_string();
            json!({ "ok": true, "emoji": id, "changed": changed, "retry": retry })
        };
        let (action, logged, intent) = match &self.step {
            Step::Add { name, picture } => (
                "added",
                Action::EmojiCreate,
                json!({ "name": name, "sha256": picture.sha256 }),
            ),
            Step::Rename { id, from, name } => (
                "renamed",
                Action::EmojiUpdate,
                json!({ "emoji": id, "from": from, "name": name }),
            ),
            Step::Remove { id } => ("removed", Action::EmojiDelete, json!({ "emoji": id })),
        };
        let request = Request::new(&self.request_id, EVENT, action, &intent);
        // Before the emoji, which the first attempt has changed or removed.
        let earlier = request.completed(ctx, |row| Ok(answer(receipt(row)?.0, true, true)))?;
        if let Some(reply) = earlier {
            return Ok(reply);
        }
        let emojis = ctx.store.emojis(ctx.session)?;
        let (id, before, after) = match &self.step {
            Step::Add { name, picture } => {
                let same = emojis.iter().filter(|one| one.animated == picture.animated);
                if same.count() >= MAX_OF_A_KIND {
                    return Ok(Err(Failure::Conflict));
                }
                (new_id()?, None, Some(name))
            }
            Step::Rename { id, .. } | Step::Remove { id } => {
                let Some(emoji) = emojis.iter().find(|one| one.id == *id) else {
                    return Ok(Err(Failure::NotFound));
                };
                if !manages && emoji.creator != ctx.actor.member {
                    return Ok(Err(Failure::Denied));
                }
                let after = match &self.step {
                    Step::Rename { from, .. } if *from != emoji.name => {
                        return Ok(Err(Failure::Conflict));
                    }
                    Step::Rename { name, .. } => Some(name),
                    _ => None,
                };
                (*id, Some(&emoji.name), after)
            }
        };
        if before == after {
            return Ok(Ok(answer(id, false, false)));
        }
        if let Err(limited) = request.check_limit(ctx)? {
            return Ok(Err(limited));
        }
        // A transfer, kick, timeout or role change writes the same row. Without
        // it, this could commit from a snapshot in which the member still had
        // the right. It also puts two additions at once in order, so that both
        // count for the limit.
        ctx.store.departure_fence(ctx.session)?;
        let rows = ctx.store.db.collection::<Document>(EMOJI);
        let row = doc! { "_id": key(ctx.store.scope, id) };
        match &self.step {
            Step::Add { name, picture } => {
                let data = Binary {
                    subtype: BinarySubtype::Generic,
                    bytes: picture.data.clone(),
                };
                let mut row = row;
                row.extend(doc! { "name": name, "animated": picture.animated,
                "creator": &ctx.actor.member, "sha256": &picture.sha256, "data": data });
                rows.insert_one(row).session(&mut *ctx.session).run()?;
            }
            Step::Rename { name, .. } => {
                let update = rows.update_one(row, doc! { "$set": { "name": name } });
                changed(update.session(&mut *ctx.session).run()?)?;
            }
            Step::Remove { .. } => {
                rows.delete_one(row).session(&mut *ctx.session).run()?;
            }
        }
        request.record(ctx, doc! { "emoji": id, "before": before, "after": after })?;
        let name = field("name", (before, after), |name| Some(name.clone()));
        let found = (logged, Some(id.to_string()), name.into_iter().collect());
        ctx.store
            .log_changes(ctx.session, &ctx.actor.member, found)?;
        Ok(Ok(answer(id, true, false)))
    }
}

impl MemberCommand for EmojiAdd {
    type Input = Change;
    type Policy = Expressions;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        let data = STANDARD.decode(&self.data).ok();
        let picture = data.and_then(Picture::new);
        let name = Some(self.name).filter(|name| valid_name(name));
        let step = name.zip(picture);
        let step = step.map(|(name, picture)| Step::Add { name, picture });
        Ok((self.session, Change::new(self.request_id, step)?))
    }

    fn policy(_: &Change) -> Expressions {
        Expressions(CREATE_GUILD_EXPRESSIONS)
    }

    fn run(change: &Change, ctx: &mut Context<'_>, manages: bool) -> MongoResult<Reply> {
        change.run(ctx, manages)
    }
}

impl MemberCommand for EmojiRename {
    type Input = Change;
    type Policy = Expressions;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        let Self { from, name, .. } = self;
        let id = entry_id(&self.emoji).filter(|_| valid_name(&from) && valid_name(&name));
        let step = id.map(|id| Step::Rename { id, from, name });
        Ok((self.session, Change::new(self.request_id, step)?))
    }

    fn policy(_: &Change) -> Expressions {
        CHANGE
    }

    fn run(change: &Change, ctx: &mut Context<'_>, manages: bool) -> MongoResult<Reply> {
        change.run(ctx, manages)
    }
}

impl MemberCommand for EmojiRemove {
    type Input = Change;
    type Policy = Expressions;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        let step = entry_id(&self.emoji).map(|id| Step::Remove { id });
        Ok((self.session, Change::new(self.request_id, step)?))
    }

    fn policy(_: &Change) -> Expressions {
        CHANGE
    }

    fn run(change: &Change, ctx: &mut Context<'_>, manages: bool) -> MongoResult<Reply> {
        change.run(ctx, manages)
    }
}

impl MemberCommand for Emojis {
    type Input = Option<String>;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Option<String>), Failure> {
        if self
            .guild
            .as_deref()
            .is_some_and(|id| !valid_discord_id(id))
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self.guild))
    }

    fn policy(_: &Option<String>) -> AnyMember {
        AnyMember
    }

    fn run(guild: &Option<String>, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        if guild
            .as_ref()
            .is_some_and(|id| *id != guild_id(ctx.store.scope))
        {
            return Ok(Err(Failure::NotFound));
        }
        let creators = CHANGE.check(ctx)?.is_ok();
        let emojis = ctx.store.emojis(ctx.session)?;
        if guild.is_some() {
            let adds = Expressions(CREATE_GUILD_EXPRESSIONS).check(ctx)?.is_ok();
            let me = ctx.actor.member.as_str();
            let people = if creators {
                let mut shown: BTreeSet<_> =
                    emojis.iter().map(|one| one.creator.as_str()).collect();
                shown.insert(me);
                ctx.store.discord_people(ctx.session, shown)?
            } else {
                BTreeMap::new()
            };
            let shown = emojis.iter().map(|one| {
                let mut shown =
                    json!({ "id": one.id.to_string(), "name": one.name, "animated": one.animated });
                if let Some(user) = people.get(&one.creator) {
                    shown["user"] = user.clone();
                }
                shown
            });
            let shown: Vec<_> = shown.collect();
            return Ok(Ok(
                json!({ "ok": true, "emojis": shown, "canAdd": adds, "me": people.get(me) }),
            ));
        }
        let shown = emojis.iter().map(|one| {
            let mut shown =
                json!({ "id": one.id.to_string(), "name": one.name, "animated": one.animated });
            if creators {
                shown["creator"] = json!(one.creator);
            }
            shown
        });
        let shown: Vec<_> = shown.collect();
        Ok(Ok(json!({ "ok": true, "emojis": shown })))
    }
}

impl MemberCommand for EmojiGet {
    type Input = i64;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, i64), Failure> {
        let id = entry_id(&self.emoji).ok_or(Failure::Invalid)?;
        Ok((self.session, id))
    }

    fn policy(_: &i64) -> AnyMember {
        AnyMember
    }

    fn run(id: &i64, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let scope = ctx.store.scope;
        let Some(row) = ctx.store.read(ctx.session, EMOJI, key(scope, *id))? else {
            return Ok(Err(Failure::NotFound));
        };
        let picture = stored(scope, &row)?.1.ok_or_else(corrupt)?;
        Ok(Ok(json!({ "ok": true, "type": picture.kind,
            "data": STANDARD.encode(&picture.data) })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::wire::{testing::parse, Request as _};

    fn chunk(name: &[u8; 4], content: &[u8]) -> Vec<u8> {
        let length = u32::try_from(content.len()).unwrap().to_be_bytes();
        [&length[..], name, content, &[0; 4]].concat()
    }

    fn png(width: u32, height: u32, chunks: &[&[u8; 4]]) -> Vec<u8> {
        let header = [&width.to_be_bytes()[..], &height.to_be_bytes(), &[0; 5]].concat();
        let mut bytes = [&b"\x89PNG\r\n\x1a\n"[..], &chunk(b"IHDR", &header)].concat();
        for name in chunks {
            bytes.extend(chunk(name, b"12345678"));
        }
        bytes
    }

    fn jpeg(frame: u8, width: u16, height: u16) -> Vec<u8> {
        // A table with a fake header in it, and a byte that only fills.
        let mut bytes =
            b"\xff\xd8\xff\xe1\0\x04ab\xff\xdb\0\x0b\xff\xc0\0\0\x08\0\x01\0\x01\xff".to_vec();
        bytes.extend([0xff, frame, 0, 17, 8]);
        bytes.extend(height.to_be_bytes());
        bytes.extend(width.to_be_bytes());
        bytes
    }

    /// Frames at this place, each of one by one pixel, in a file of two by three.
    fn gif(frames: &[u16]) -> Vec<u8> {
        // Two colors, and a comment that has the start of a frame in it.
        let mut bytes = b"GIF89a\x02\0\x03\0\x80\0\0rgbRGB\x21\xfe\x02\x2c\x2c\0".to_vec();
        for place in frames {
            bytes.push(0x2c);
            bytes.extend(place.to_le_bytes());
            bytes.extend(b"\0\0\x01\0\x01\0\x80rgbRGB\x02\x02\x2c\x3b\x01\x3b\0");
        }
        bytes.push(0x3b);
        bytes
    }

    fn webp(name: &[u8; 4], content: &[u8]) -> Vec<u8> {
        [&b"RIFF\0\0\0\0WEBP"[..], name, &[0; 4], content].concat()
    }

    #[test]
    fn the_blocks_name_the_type_the_sides_and_whether_it_moves() {
        let is = |bytes: &[u8], kind, sides, animated| {
            let expected = Measured {
                kind,
                sides,
                animated,
            };
            assert_eq!(measure(bytes), Some(expected));
        };
        is(&png(2, 3, &[b"tEXt", b"IDAT"]), "image/png", [2, 3], false);
        is(&png(2, 3, &[b"acTL", b"IDAT"]), "image/png", [2, 3], true);
        // Too late to count.
        is(&png(2, 3, &[b"IDAT", b"acTL"]), "image/png", [2, 3], false);
        for frame in [0xc0, 0xc1, 0xc2] {
            is(&jpeg(frame, 512, 3), "image/jpeg", [512, 3], false);
        }
        is(&gif(&[0]), "image/gif", [2, 3], false);
        is(&gif(&[0, 0]), "image/gif", [2, 3], true);
        is(&gif(&[600]), "image/gif", [601, 3], false);
        let mut lower = gif(&[0]);
        let frame = lower.len() - 24;
        assert_eq!(lower[frame], 0x2c);
        lower[frame + 3..frame + 5].copy_from_slice(&600_u16.to_le_bytes());
        is(&lower, "image/gif", [2, 601], false);
        let lossy = b"\0\0\0\x9d\x01\x2a\x02\x40\x03\0";
        is(&webp(b"VP8 ", lossy), "image/webp", [2, 3], false);
        let lossless = b"\x2f\x01\x80\0\0";
        is(&webp(b"VP8L", lossless), "image/webp", [2, 3], false);
        let extended = |flags| webp(b"VP8X", &[flags, 0, 0, 0, 1, 0, 0, 2, 0, 0]);
        is(&extended(0x10), "image/webp", [2, 3], false);
        is(&extended(0x12), "image/webp", [2, 3], true);
    }

    #[test]
    fn a_file_that_ends_early_or_is_something_else_is_refused() {
        let still = png(1, 1, &[b"IDAT"]);
        // Up to the name of the chunk with the content.
        let header = still.len() - 12;
        for (whole, needed) in [
            (still, header),
            (jpeg(0xc0, 1, 1), jpeg(0xc0, 1, 1).len()),
            (gif(&[0, 0]), gif(&[0, 0]).len()),
            (webp(b"VP8X", &[0; 10]), 30),
        ] {
            assert!(measure(&whole[..needed]).is_some());
            for end in 0..needed {
                assert_eq!(measure(&whole[..end]), None, "{end}");
            }
        }
        // More pictures, named before or behind the sides.
        let index = b"\xff\xe2\0\x08MPF\0ab";
        let mut before = jpeg(0xc0, 1, 1);
        before.splice(2..2, *index);
        let behind = [&jpeg(0xc0, 1, 1)[..], index].concat();
        for bad in [
            &gif(&[])[..],
            &before,
            &behind,
            &jpeg(0xc3, 1, 1),
            b"\xff\xd8\xff\xdb\0\0\xff\xc0\0\x11\x08\0\x01\0\x01",
            &png(1, 1, &[b"acTL"]),
            &webp(b"ALPH", &[0; 10]),
            b"<svg/>",
        ] {
            assert_eq!(measure(bad), None);
        }
    }

    #[test]
    fn a_change_is_checked_before_the_session() {
        let added = |field: &str, value: serde_json::Value| {
            let mut body = EmojiAdd::example();
            body[field] = value;
            parse::<EmojiAdd>(body).is_some_and(|request| request.prepare().is_ok())
        };
        let picture = |bytes: &[u8]| json!(STANDARD.encode(bytes));
        for name in ["ab", "A_9", &"a".repeat(32)] {
            assert!(added("name", json!(name)));
        }
        for name in ["", "a", "a b", "a-b", ":ab:", "ñandu", &"a".repeat(33)] {
            assert!(!added("name", json!(name)), "{name}");
        }
        let mut large = png(512, 512, &[b"IDAT"]);
        large.resize(MAX_BYTES, 0);
        assert!(added("data", picture(&large)));
        large.push(0);
        for bad in [
            &large[..],
            b"",
            &png(513, 1, &[b"IDAT"]),
            &png(1, 513, &[b"IDAT"]),
            &png(0, 1, &[b"IDAT"]),
            &gif(&[512]),
        ] {
            assert!(!added("data", picture(bad)));
        }
        assert!(!added("data", json!("iVBORw0KGgo")));
        assert!(!added("request_id", json!("a b")));

        let renamed = |field: &str, value: &str| {
            let mut body = EmojiRename::example();
            body[field] = json!(value);
            parse::<EmojiRename>(body).is_some_and(|request| request.prepare().is_ok())
        };
        assert!(renamed("name", "ok"));
        for (field, bad) in [
            ("name", "a"),
            ("from", "a"),
            ("emoji", "0"),
            ("emoji", "-1"),
            ("emoji", "01"),
            ("emoji", "9223372036854775808"),
        ] {
            assert!(!renamed(field, bad), "{field} {bad}");
        }
    }
}
