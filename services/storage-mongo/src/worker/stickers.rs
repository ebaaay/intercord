//! Stickers of the community, with Discord's names, limits and rights.
//!
//! The rights are those of custom emoji, and a sticker has tags and a
//! description as well. Only still pictures are kept, as the thumbnail service
//! makes them. The picture of a sticker never changes.
use super::{
    access::AnyMember,
    audit_changes::field,
    audit_log::{entry_id, Action},
    change_request::Request,
    chat::exact_key,
    community_settings::nullable,
    corrupt,
    custom_emoji::{measure, new_id, Expressions, CHANGE},
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    pairwise, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply,
};
use crate::{changed, display::showable, valid_discord_id, Store};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::{admission::Scope, roles::CREATE_GUILD_EXPRESSIONS};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, Bson, Document},
    error::Result as MongoResult,
    sync::ClientSession,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest as _, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const STICKERS: &str = "community_stickers";
pub(super) const EVENT: &str = "sticker_changed";
/// Discord's limits without boosts.
pub(super) const MOST: usize = 5;
const MAX_BYTES: usize = 512 * 1024;
const MAX_SIDE: u32 = 320;
const MAX_NAME: usize = 30;
const MAX_TAGS: usize = 200;
const MAX_DESCRIPTION: usize = 100;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<StickerAdd>(),
        member::<StickerGet>(),
        member::<StickerRemove>(),
        member::<StickerUpdate>(),
        member::<Stickers>(),
    ],
    collections: &[optional(STICKERS, read::community_stickers)],
};

/// What a member writes about a sticker.
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Words {
    pub(super) name: String,
    tags: String,
    #[serde(deserialize_with = "nullable")]
    description: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StickerAdd {
    session: Digest,
    request_id: String,
    words: Words,
    /// The file in base64. Its bytes say what it is.
    data: String,
}

request!(
    StickerAdd,
    "sticker_add",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1",
        "words": { "name": "Retro cat", "tags": "cat, retro", "description": null },
        "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StickerUpdate {
    session: Digest,
    request_id: String,
    sticker: String,
    /// What the member saw.
    from: Words,
    words: Words,
}

request!(
    StickerUpdate,
    "sticker_update",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "sticker": "1585000000000000000",
        "from": { "name": "Retro cat", "tags": "cat", "description": null },
        "words": { "name": "Cat", "tags": "cat", "description": "It waves" } }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StickerRemove {
    session: Digest,
    request_id: String,
    sticker: String,
}

request!(
    StickerRemove,
    "sticker_remove",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "sticker": "1585000000000000000" }
);

/// All stickers, the oldest first, without their pictures, and whether the member
/// may add some. As for emoji, only whoever may add or change them sees who added
/// each.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Stickers {
    session: Digest,
    /// The community's ID in Discord's form.
    guild: String,
}

request!(Stickers, "stickers", optional: [],
    example: { "session": "b".repeat(64), "guild": "1" });

/// The picture of one sticker.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StickerGet {
    session: Digest,
    sticker: String,
}

request!(
    StickerGet,
    "sticker_get",
    optional: [],
    example: { "session": "b".repeat(64), "sticker": "1585000000000000000" }
);

/// One line. Stored ones only have to be this, so that a later version may be
/// stricter about what clients show.
fn line(text: &str, [min, max]: [usize; 2]) -> bool {
    (min..=max).contains(&text.chars().count())
        && text == text.trim()
        && !text.chars().any(char::is_control)
}

pub(super) fn valid_name(name: &str) -> bool {
    line(name, [2, MAX_NAME])
}

impl Words {
    fn valid(&self) -> bool {
        valid_name(&self.name)
            && line(&self.tags, [1, MAX_TAGS])
            && (self.description.as_ref()).is_none_or(|text| line(text, [2, MAX_DESCRIPTION]))
    }

    /// The same for new ones, which clients must also be able to show.
    fn accepted(self) -> Option<Self> {
        let shown = |text: &String| showable(text, MAX_TAGS);
        let sound = self.valid()
            && shown(&self.name)
            && shown(&self.tags)
            && self.description.as_ref().is_none_or(shown);
        sound.then_some(self)
    }

    fn row(&self) -> Document {
        doc! { "name": &self.name, "tags": &self.tags, "description": &self.description }
    }

    fn stored(row: &Document) -> MongoResult<Self> {
        let text = |name| row.get_str(name).map_err(|_| corrupt());
        let words = Self {
            name: text("name")?.to_owned(),
            tags: text("tags")?.to_owned(),
            description: match row.get("description") {
                Some(Bson::Null) => None,
                _ => Some(text("description")?.to_owned()),
            },
        };
        words.valid().then_some(words).ok_or_else(corrupt)
    }
}

pub(super) struct Picture {
    kind: &'static str,
    sha256: String,
    data: Vec<u8>,
}

impl Picture {
    fn new(data: Vec<u8>) -> Option<Self> {
        if data.len() > MAX_BYTES {
            return None;
        }
        let found = measure(&data)?;
        let sound = !found.animated
            && matches!(found.kind, "image/png" | "image/jpeg")
            && found.sides.iter().all(|side| (1..=MAX_SIDE).contains(side));
        sound.then(|| Self {
            kind: found.kind,
            sha256: hex::encode(Sha256::digest(&data)),
            data,
        })
    }
}

/// A row without its picture.
pub(super) struct Sticker {
    pub(super) id: i64,
    pub(super) words: Words,
    /// Who added it. It stays theirs if they leave and join again.
    pub(super) creator: String,
    sha256: String,
}

fn key(scope: Scope<'_>, id: i64) -> Document {
    let mut key = rows::key(scope);
    key.insert("sticker", id);
    key
}

/// A row, which may lack `data`.
fn details(scope: Scope<'_>, row: &Document) -> MongoResult<Sticker> {
    let text = |field| row.get_str(field).map_err(|_| corrupt());
    let id = row
        .get_document("_id")
        .and_then(|key| key.get_i64("sticker"))
        .map_err(|_| corrupt())?;
    exact_key(row, key(scope, id))?;
    let sticker = Sticker {
        id,
        words: Words::stored(row)?,
        creator: text("creator")?.to_owned(),
        sha256: text("sha256")?.to_owned(),
    };
    let sound = row.len() == 6 + usize::from(row.contains_key("data"))
        && id > 0
        && pairwise(&sticker.creator)
        && super::digest(&sticker.sha256).is_some();
    sound.then_some(sticker).ok_or_else(corrupt)
}

/// A whole row, with its picture unless the content is damaged.
pub(super) fn stored(scope: Scope<'_>, row: &Document) -> MongoResult<(Sticker, Option<Picture>)> {
    let sticker = details(scope, row)?;
    let data = row.get_binary_generic("data").map_err(|_| corrupt())?;
    let picture = Picture::new(data.clone()).filter(|found| found.sha256 == sticker.sha256);
    Ok((sticker, picture))
}

/// The sticker of a change, and what it said before and after it.
pub(super) fn receipt(row: &Document) -> MongoResult<(i64, [Option<Words>; 2])> {
    let words = |field| match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::Document(words)) if words.len() == 3 => Words::stored(words).map(Some),
        _ => Err(corrupt()),
    };
    let id = row.get_i64("sticker").map_err(|_| corrupt())?;
    let words = [words("before")?, words("after")?];
    let fits = matches!(
        (row.get_str("action"), &words),
        (Ok("added"), [None, Some(_)])
            | (Ok("updated"), [Some(_), Some(_)])
            | (Ok("removed"), [Some(_), None])
    );
    if !fits || row.len() != 10 || id <= 0 {
        return Err(corrupt());
    }
    Ok((id, words))
}

impl Store<'_> {
    pub(super) fn stickers(&self, session: &mut ClientSession) -> MongoResult<Vec<Sticker>> {
        let every = doc! { "$gte": key(self.scope, 1), "$lte": key(self.scope, i64::MAX) };
        let mut cursor = self
            .db
            .collection::<Document>(STICKERS)
            .find(doc! { "_id": every })
            .projection(doc! { "data": 0 })
            .sort(doc! { "_id": 1 })
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        rows.map(|row| details(self.scope, &row?)).collect()
    }
}

pub(super) enum Step {
    Add { words: Words, picture: Picture },
    Update { id: i64, from: Words, words: Words },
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
            json!({ "ok": true, "sticker": id, "changed": changed, "retry": retry })
        };
        let (action, logged, intent) = match &self.step {
            Step::Add { words, picture } => (
                "added",
                Action::StickerCreate,
                json!({ "words": words, "sha256": picture.sha256 }),
            ),
            Step::Update { id, from, words } => (
                "updated",
                Action::StickerUpdate,
                json!({ "sticker": id, "from": from, "words": words }),
            ),
            Step::Remove { id } => ("removed", Action::StickerDelete, json!({ "sticker": id })),
        };
        let request = Request::new(&self.request_id, EVENT, action, &intent);
        // Before the sticker, which the first attempt has changed or removed.
        let earlier = request.completed(ctx, |row| Ok(answer(receipt(row)?.0, true, true)))?;
        if let Some(reply) = earlier {
            return Ok(reply);
        }
        let stickers = ctx.store.stickers(ctx.session)?;
        let (id, before, after) = match &self.step {
            Step::Add { words, .. } => {
                if stickers.len() >= MOST {
                    return Ok(Err(Failure::Conflict));
                }
                (new_id()?, None, Some(words))
            }
            Step::Update { id, .. } | Step::Remove { id } => {
                let Some(sticker) = stickers.iter().find(|one| one.id == *id) else {
                    return Ok(Err(Failure::NotFound));
                };
                if !manages && sticker.creator != ctx.actor.member {
                    return Ok(Err(Failure::Denied));
                }
                let after = match &self.step {
                    Step::Update { from, .. } if *from != sticker.words => {
                        return Ok(Err(Failure::Conflict));
                    }
                    Step::Update { words, .. } => Some(words),
                    _ => None,
                };
                (*id, Some(&sticker.words), after)
            }
        };
        if before == after {
            return Ok(Ok(answer(id, false, false)));
        }
        if let Err(limited) = request.check_limit(ctx)? {
            return Ok(Err(limited));
        }
        // As for emoji: no right that was lost meanwhile counts, and two
        // additions at once count for the limit.
        ctx.store.departure_fence(ctx.session)?;
        let rows = ctx.store.db.collection::<Document>(STICKERS);
        let mut row = doc! { "_id": key(ctx.store.scope, id) };
        match &self.step {
            Step::Add { words, picture } => {
                let data = Binary {
                    subtype: BinarySubtype::Generic,
                    bytes: picture.data.clone(),
                };
                row.extend(words.row());
                row.extend(
                    doc! { "creator": &ctx.actor.member, "sha256": &picture.sha256,
                    "data": data },
                );
                rows.insert_one(row).session(&mut *ctx.session).run()?;
            }
            Step::Update { words, .. } => {
                let update = rows.update_one(row, doc! { "$set": words.row() });
                changed(update.session(&mut *ctx.session).run()?)?;
            }
            Step::Remove { .. } => {
                rows.delete_one(row).session(&mut *ctx.session).run()?;
            }
        }
        let kept = |words: Option<&Words>| words.map(Words::row);
        let details = doc! { "sticker": id, "before": kept(before), "after": kept(after) };
        request.record(ctx, details)?;
        let pair = (before, after);
        let changes = [
            field("name", pair, |words| Some(words.name.clone())),
            field("description", pair, |words| words.description.clone()),
            field("tags", pair, |words| Some(words.tags.clone())),
        ];
        let changes = changes.into_iter().flatten().collect();
        let found = (logged, Some(id.to_string()), changes);
        ctx.store
            .log_changes(ctx.session, &ctx.actor.member, found)?;
        Ok(Ok(answer(id, true, false)))
    }
}

impl MemberCommand for StickerAdd {
    type Input = Change;
    type Policy = Expressions;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        let data = STANDARD.decode(&self.data).ok();
        let step = self.words.accepted().zip(data.and_then(Picture::new));
        let step = step.map(|(words, picture)| Step::Add { words, picture });
        Ok((self.session, Change::new(self.request_id, step)?))
    }

    fn policy(_: &Change) -> Expressions {
        Expressions(CREATE_GUILD_EXPRESSIONS)
    }

    fn run(change: &Change, ctx: &mut Context<'_>, manages: bool) -> MongoResult<Reply> {
        change.run(ctx, manages)
    }
}

impl MemberCommand for StickerUpdate {
    type Input = Change;
    type Policy = Expressions;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        let from = Some(self.from).filter(Words::valid);
        let step = entry_id(&self.sticker).zip(from).zip(self.words.accepted());
        let step = step.map(|((id, from), words)| Step::Update { id, from, words });
        Ok((self.session, Change::new(self.request_id, step)?))
    }

    fn policy(_: &Change) -> Expressions {
        CHANGE
    }

    fn run(change: &Change, ctx: &mut Context<'_>, manages: bool) -> MongoResult<Reply> {
        change.run(ctx, manages)
    }
}

impl MemberCommand for StickerRemove {
    type Input = Change;
    type Policy = Expressions;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        let step = entry_id(&self.sticker).map(|id| Step::Remove { id });
        Ok((self.session, Change::new(self.request_id, step)?))
    }

    fn policy(_: &Change) -> Expressions {
        CHANGE
    }

    fn run(change: &Change, ctx: &mut Context<'_>, manages: bool) -> MongoResult<Reply> {
        change.run(ctx, manages)
    }
}

impl MemberCommand for Stickers {
    type Input = String;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, String), Failure> {
        if !valid_discord_id(&self.guild) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self.guild))
    }

    fn policy(_: &String) -> AnyMember {
        AnyMember
    }

    fn run(guild: &String, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        use super::access::Policy as _;
        if *guild != guild_id(ctx.store.scope) {
            return Ok(Err(Failure::NotFound));
        }
        let stickers = ctx.store.stickers(ctx.session)?;
        let adds = Expressions(CREATE_GUILD_EXPRESSIONS).check(ctx)?.is_ok();
        let me = ctx.actor.member.as_str();
        let people = if CHANGE.check(ctx)?.is_ok() {
            let creators = stickers.iter().map(|one| one.creator.as_str());
            let people: BTreeSet<_> = creators.chain([me]).collect();
            ctx.store.discord_people(ctx.session, people)?
        } else {
            BTreeMap::new()
        };
        let shown = stickers.iter().map(|one| {
            let mut shown = json!(one.words);
            shown["id"] = json!(one.id.to_string());
            if let Some(user) = people.get(&one.creator) {
                shown["user"] = user.clone();
            }
            shown
        });
        let shown: Vec<_> = shown.collect();
        Ok(Ok(
            json!({ "ok": true, "stickers": shown, "canAdd": adds, "me": people.get(me) }),
        ))
    }
}

impl MemberCommand for StickerGet {
    type Input = i64;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, i64), Failure> {
        let id = entry_id(&self.sticker).ok_or(Failure::Invalid)?;
        Ok((self.session, id))
    }

    fn policy(_: &i64) -> AnyMember {
        AnyMember
    }

    fn run(id: &i64, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let scope = ctx.store.scope;
        let Some(row) = ctx.store.read(ctx.session, STICKERS, key(scope, *id))? else {
            return Ok(Err(Failure::NotFound));
        };
        let picture = stored(scope, &row)?.1.ok_or_else(corrupt)?;
        Ok(Ok(json!({ "ok": true, "type": picture.kind,
            "data": STANDARD.encode(&picture.data) })))
    }
}
