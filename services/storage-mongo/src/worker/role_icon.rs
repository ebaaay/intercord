//! The icon of a role: a small picture or one Unicode emoji, never both.
//!
//! Whoever may rename a role can set its icon, and every member may see it, as
//! the role itself. This process never decodes a picture. It takes the type,
//! the sides and the hash from the bytes.
use super::{
    access::AnyMember,
    audit_log::{Action, Change as Logged},
    change_request::Request,
    community_icon::{is_hash, measure, public_hash, sha256, MAX_SIDE},
    community_settings::nullable,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    message_reactions::Emoji,
    role_commands::{target, ManageRoles},
    rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply,
};
use crate::Store;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::roles::{Config, RoleEditor};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, Bson, DateTime, Document},
    error::Result as MongoResult,
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use std::collections::HashMap;

const ICONS: &str = "role_icons";
pub(super) const EVENT: &str = "role_icon_changed";
const ACTION: &str = "changed";
/// As in Discord.
const MAX_BYTES: usize = 256 * 1024;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<RoleIconSet>(), member::<RoleIconGet>()],
    collections: &[optional(ICONS, read::role_icons)],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RoleIconSet {
    session: Digest,
    request_id: String,
    role: String,
    /// The hash or the emoji that the member saw.
    #[serde(deserialize_with = "nullable")]
    from: Option<String>,
    /// The SHA-256 of the upload, which decides whether a request is repeated,
    /// as for the community's picture.
    #[serde(deserialize_with = "nullable")]
    source: Option<Digest>,
    #[serde(deserialize_with = "nullable")]
    image: Option<Image>,
    /// Without this and `image`, the role loses its icon.
    #[serde(deserialize_with = "nullable")]
    emoji: Option<Emoji>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Image {
    #[serde(rename = "type")]
    kind: String,
    data: String,
}

request!(
    RoleIconSet,
    "role_icon_set",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "role": "helper", "from": null,
        "source": "c".repeat(64), "emoji": null,
        "image": { "type": "image/png",
            "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==" } }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RoleIconGet {
    session: Digest,
    role: String,
}

request!(RoleIconGet, "role_icon_get", optional: [], example: {
    "session": "b".repeat(64), "role": "helper"
});

struct Picture {
    sha256: String,
    kind: &'static str,
    data: Vec<u8>,
}

enum Icon {
    Picture(Picture),
    Emoji(String),
}

struct Change {
    request_id: String,
    role: String,
    from: Option<String>,
    intent: Value,
    icon: Option<Icon>,
}

/// The type and sides of a WebP that is not animated. An extended one names the
/// sides of its canvas and of the image on it, and the two must agree.
fn webp(bytes: &[u8]) -> Option<(&'static str, u32, u32)> {
    let (length, rest) = bytes.strip_prefix(b"RIFF")?.split_first_chunk::<4>()?;
    if usize::try_from(u32::from_le_bytes(*length)) != Ok(rest.len()) {
        return None;
    }
    let mut chunks = rest.strip_prefix(b"WEBP")?;
    let mut canvas = None;
    loop {
        let (name, rest) = chunks.split_first_chunk::<4>()?;
        let (size, rest) = rest.split_first_chunk::<4>()?;
        let size = usize::try_from(u32::from_le_bytes(*size)).ok()?;
        let sides = match (name, rest.get(..size)?) {
            (b"VP8 ", [_, _, _, 0x9d, 0x01, 0x2a, w0, w1, h0, h1, ..]) => {
                let side = |bytes| u32::from(u16::from_le_bytes(bytes) & 0x3fff);
                (side([*w0, *w1]), side([*h0, *h1]))
            }
            (b"VP8L", [0x2f, a, b, c, d, ..]) => {
                let bits = u32::from_le_bytes([*a, *b, *c, *d]);
                ((bits & 0x3fff) + 1, (bits >> 14 & 0x3fff) + 1)
            }
            (b"VP8X", [flags, _, _, _, w0, w1, w2, h0, h1, h2])
                if canvas.is_none() && flags & 2 == 0 =>
            {
                let side = |[a, b, c]: [u8; 3]| u32::from_le_bytes([a, b, c, 0]) + 1;
                canvas = Some((side([*w0, *w1, *w2]), side([*h0, *h1, *h2])));
                chunks = &rest[size..];
                continue;
            }
            (b"VP8 " | b"VP8L" | b"VP8X", _) => return None,
            // Colors, transparency and the like, only in an extended one. Each
            // chunk has an even length.
            _ if canvas.is_some() => {
                chunks = rest.get(size + size % 2..)?;
                continue;
            }
            _ => return None,
        };
        let agree = canvas.is_none_or(|canvas| canvas == sides);
        return agree.then_some(("image/webp", sides.0, sides.1));
    }
}

impl Picture {
    fn new(kind: &str, data: Vec<u8>) -> Option<Self> {
        if data.len() > MAX_BYTES {
            return None;
        }
        let (found, width, height) = measure(&data).or_else(|| webp(&data))?;
        let sides = [width, height];
        let fits = found == kind && sides.iter().all(|side| (1..=MAX_SIDE).contains(side));
        fits.then(|| Self {
            sha256: hex::encode(Sha256::digest(&data)),
            kind: found,
            data,
        })
    }
}

impl Icon {
    /// What stands for the icon in receipts: the SHA-256 or the emoji. An emoji
    /// is never ASCII, so the two cannot be confused.
    fn name(&self) -> &str {
        match self {
            Self::Picture(picture) => &picture.sha256,
            Self::Emoji(emoji) => emoji,
        }
    }

    fn row(&self, key: Document) -> Document {
        let mut row = doc! { "_id": key, "changedAt": DateTime::now() };
        match self {
            Self::Picture(picture) => {
                let data = Binary {
                    subtype: BinarySubtype::Generic,
                    bytes: picture.data.clone(),
                };
                row.extend(doc! { "sha256": &picture.sha256, "type": picture.kind, "data": data });
            }
            Self::Emoji(emoji) => {
                row.insert("emoji", emoji);
            }
        }
        row
    }
}

/// A name as members see it: the public hash of a picture, or an emoji.
pub(super) fn shown(name: Option<&str>) -> [Option<&str>; 2] {
    match name {
        Some(name) if sha256(name) => [Some(public_hash(name)), None],
        emoji => [None, emoji],
    }
}

/// The name of the icon in a row, which may lack `data`.
fn named(row: &Document) -> MongoResult<&str> {
    let fields = row.len() - usize::from(row.contains_key("data"));
    row.get_datetime("changedAt").map_err(|_| corrupt())?;
    if row.contains_key("emoji") && row.len() == 3 {
        return Emoji::stored(row);
    }
    let hash = row.get_str("sha256").map_err(|_| corrupt())?;
    let known = matches!(
        row.get_str("type"),
        Ok("image/png" | "image/jpeg" | "image/webp")
    );
    let sound = fields == 4 && known && sha256(hash);
    sound.then_some(hash).ok_or_else(corrupt)
}

/// A whole row: the name of the icon and, unless the content is damaged, the icon.
fn whole(row: &Document) -> MongoResult<(&str, Option<Icon>)> {
    let name = named(row)?;
    if !sha256(name) {
        return Ok((name, Some(Icon::Emoji(name.to_owned()))));
    }
    let data = row.get_binary_generic("data").map_err(|_| corrupt())?;
    let kind = row.get_str("type").map_err(|_| corrupt())?;
    let picture = Picture::new(kind, data.clone()).filter(|picture| picture.sha256 == name);
    Ok((name, picture.map(Icon::Picture)))
}

/// For `--verify`: the name of the icon in a row, and whether its content is sound.
pub(super) fn stored(row: &Document) -> MongoResult<(&str, bool)> {
    whole(row).map(|(name, icon)| (name, icon.is_some()))
}

/// The role and the names of its icons before and after a change.
pub(super) fn receipt(row: &Document) -> MongoResult<(&str, [Option<&str>; 2])> {
    let side = |field| match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::String(name)) if sha256(name) || (!name.is_ascii() && name.len() <= 64) => {
            Ok(Some(name.as_str()))
        }
        _ => Err(corrupt()),
    };
    let role = row.get_str("role").map_err(|_| corrupt())?;
    if row.len() != 10 || row.get_str("action") != Ok(ACTION) || !valid_id(role) {
        return Err(corrupt());
    }
    Ok((role, [side("before")?, side("after")?]))
}

impl Store<'_> {
    fn role_icon_key(&self, role: &str) -> Document {
        let mut key = rows::key(self.scope);
        key.insert("role", role);
        key
    }

    /// The name of each role's icon. A damaged row counts as none: it must not
    /// close the community, and the next icon replaces it.
    pub(super) fn role_icons(
        &self,
        session: &mut ClientSession,
        config: &Config,
    ) -> MongoResult<HashMap<String, String>> {
        self.still_wanted()?;
        let keys = config.roles.iter().map(|role| self.role_icon_key(&role.id));
        let mut cursor = self
            .db
            .collection::<Document>(ICONS)
            .find(doc! { "_id": { "$in": keys.collect::<Vec<_>>() } })
            .projection(doc! { "data": 0 })
            .session(&mut *session)
            .run()?;
        let mut icons = HashMap::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let role = key.get_str("role").map_err(|_| corrupt())?;
            if let Ok(name) = named(&row) {
                icons.insert(role.to_owned(), name.to_owned());
            }
        }
        Ok(icons)
    }

    /// Delete the icons of the roles that `next` no longer has. The caller has
    /// taken the write fence, as `save_role_icon` does, so no icon can appear
    /// for a role that is just being deleted.
    pub(super) fn remove_role_icons(
        &self,
        session: &mut ClientSession,
        current: &Config,
        next: &Config,
    ) -> MongoResult<()> {
        let stays = |id: &str| next.roles.iter().any(|role| role.id == id);
        let gone = current.roles.iter().filter(|role| !stays(&role.id));
        let gone: Vec<_> = gone.map(|role| self.role_icon_key(&role.id)).collect();
        if !gone.is_empty() {
            self.db
                .collection::<Document>(ICONS)
                .delete_many(doc! { "_id": { "$in": gone } })
                .session(session)
                .run()?;
        }
        Ok(())
    }

    fn save_role_icon(
        &self,
        session: &mut ClientSession,
        role: &str,
        icon: Option<&Icon>,
    ) -> MongoResult<()> {
        // Every loss of a right and every role change writes the same row. It
        // also puts two changes at once in order.
        self.departure_fence(session)?;
        let (icons, key) = (
            self.db.collection::<Document>(ICONS),
            self.role_icon_key(role),
        );
        if let Some(icon) = icon {
            let row = icon.row(key.clone());
            let replaced = icons.replace_one(doc! { "_id": key }, row).upsert(true);
            replaced.session(session).run()?;
        } else {
            icons
                .delete_one(doc! { "_id": key })
                .session(session)
                .run()?;
        }
        Ok(())
    }
}

impl MemberCommand for RoleIconGet {
    type Input = Self;
    /// The directory names every role to every member.
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.role) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let none = Ok(Ok(json!({ "ok": true, "icon": null })));
        // An older worker leaves the icon of a role that it deletes.
        let config = ctx.roles()?;
        if !config.roles.iter().any(|role| role.id == input.role) {
            return none;
        }
        let key = ctx.store.role_icon_key(&input.role);
        let Some(row) = ctx.store.read(ctx.session, ICONS, key)? else {
            return none;
        };
        let icon = match whole(&row)?.1.ok_or_else(corrupt)? {
            Icon::Emoji(emoji) => json!({ "emoji": emoji }),
            Icon::Picture(picture) => json!({ "hash": public_hash(&picture.sha256),
                "type": picture.kind, "data": STANDARD.encode(&picture.data) }),
        };
        Ok(Ok(json!({ "ok": true, "icon": icon })))
    }
}

impl MemberCommand for RoleIconSet {
    type Input = Change;
    type Policy = ManageRoles;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        let name = |from: &String| is_hash(from) || (!from.is_ascii() && from.len() <= 64);
        if !valid_id(&self.request_id)
            || !valid_id(&self.role)
            || !self.from.as_ref().is_none_or(name)
            || self.source.is_some() != self.image.is_some()
            || (self.image.is_some() && self.emoji.is_some())
        {
            return Err(Failure::Invalid);
        }
        let intent = json!({ "role": self.role, "from": self.from, "emoji": self.emoji,
            "source": self.source.map(|source| hex::encode(source.0)) });
        let icon = match (self.image, self.emoji) {
            (Some(image), _) => {
                let data = STANDARD.decode(&image.data).ok();
                let picture = data.and_then(|data| Picture::new(&image.kind, data));
                Some(Icon::Picture(picture.ok_or(Failure::Invalid)?))
            }
            (None, emoji) => emoji.map(|emoji| Icon::Emoji(emoji.0.to_owned())),
        };
        let change = Change {
            request_id: self.request_id,
            role: self.role,
            from: self.from,
            intent,
            icon,
        };
        Ok((self.session, change))
    }

    fn policy(_: &Change) -> ManageRoles {
        ManageRoles
    }

    fn run(
        change: &Change,
        ctx: &mut Context<'_>,
        (config, editor): (Config, RoleEditor),
    ) -> MongoResult<Reply> {
        let answer = |name: Option<&str>, changed: bool, retry: bool| {
            let [icon, emoji] = shown(name);
            json!({ "ok": true, "icon": icon, "emoji": emoji, "changed": changed, "retry": retry })
        };
        let request = Request::new(&change.request_id, EVENT, ACTION, &change.intent);
        // Before the role and its icon, which can be different by now.
        let earlier = request.completed(ctx, |row| {
            let (_, [_, after]) = receipt(row)?;
            Ok(answer(after, true, true))
        })?;
        if let Some(reply) = earlier {
            return Ok(reply);
        }
        if let Err(failure) = target(&config, &editor, &change.role) {
            return Ok(Err(failure));
        }
        // As in Discord, and like its name.
        if change.role == "everyone" {
            return Ok(Err(Failure::Denied));
        }
        let key = ctx.store.role_icon_key(&change.role);
        let row = ctx
            .store
            .db
            .collection::<Document>(ICONS)
            .find_one(doc! { "_id": key })
            .projection(doc! { "data": 0 })
            .session(&mut *ctx.session)
            .run()?;
        let before = row.as_ref().and_then(|row| named(row).ok());
        let [hash, emoji] = shown(before);
        if hash.or(emoji) != change.from.as_deref() {
            return Ok(Err(Failure::Conflict));
        }
        let after = change.icon.as_ref().map(Icon::name);
        // A row that cannot be read is replaced or removed.
        if before == after && before.is_some() == row.is_some() {
            return Ok(Ok(answer(after, false, false)));
        }
        if let Err(limited) = request.check_limit(ctx)? {
            return Ok(Err(limited));
        }
        ctx.store
            .save_role_icon(ctx.session, &change.role, change.icon.as_ref())?;
        request.record(
            ctx,
            doc! { "role": &change.role, "before": before, "after": after },
        )?;
        // Discord's keys.
        let changes = ["icon_hash", "unicode_emoji"]
            .into_iter()
            .zip(shown(before).into_iter().zip(shown(after)))
            .filter(|(_, (old, new))| old != new)
            .map(|(key, (old, new))| {
                Logged::new(key, old.map(str::to_owned), new.map(str::to_owned))
            });
        let found = (
            Action::RoleUpdate,
            Some(change.role.clone()),
            changes.collect(),
        );
        ctx.store
            .log_changes(ctx.session, &ctx.actor.member, found)?;
        Ok(Ok(answer(after, true, false)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::wire::{testing::parse, Request as _};

    fn riff(chunk: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let length = (body.len() as u32 + 12).to_le_bytes();
        let size = (body.len() as u32).to_le_bytes();
        [&b"RIFF"[..], &length, b"WEBP", chunk, &size, body].concat()
    }

    #[test]
    fn a_webp_names_its_sides_in_each_of_its_three_forms() {
        let lossy = |w: u8| riff(b"VP8 ", &[0, 0, 0, 0x9d, 1, 0x2a, w, 0x41, 3, 0x80]);
        let simple = riff(b"VP8L", &[0x2f, 0xff, 0xc1, 0, 0]);
        // The canvas, a color profile of three bytes, and then an image of 512 by 4.
        let extended = |flags, height| {
            let mut body = vec![flags, 0, 0, 0, 0xff, 1, 0, height, 0, 0];
            body.extend(b"ICCP\x03\0\0\0abc\0");
            body.extend(&simple[12..]);
            let mut bytes = riff(b"VP8X", &body);
            bytes[16] = 10;
            bytes
        };
        for (bytes, width, height) in [
            (lossy(2), 258, 3),
            (simple.clone(), 512, 4),
            (extended(0x10, 3), 512, 4),
        ] {
            assert_eq!(webp(&bytes), Some(("image/webp", width, height)));
            for end in 0..bytes.len() {
                assert_eq!(webp(&bytes[..end]), None);
            }
        }
        // Animated, an image that is not as large as its canvas, more than the
        // header says, and other formats.
        let mut longer = simple.clone();
        longer.push(0);
        for bad in [
            &extended(2, 3)[..],
            &extended(0x10, 2),
            &longer,
            b"GIF89a",
            b"<svg/>",
        ] {
            assert_eq!(webp(bad), None);
        }
    }

    #[test]
    fn an_icon_is_checked_before_the_session() {
        let accepted = |changes: &[(&str, Value)]| {
            let mut body = RoleIconSet::example();
            for (field, value) in changes {
                *body.pointer_mut(field).unwrap() = value.clone();
            }
            parse::<RoleIconSet>(body).is_some_and(|request| request.prepare().is_ok())
        };
        let data = |bytes: &[u8]| ("/image/data", json!(STANDARD.encode(bytes)));
        let kind = |kind: &str| ("/image/type", json!(kind));
        let none = [("/image", json!(null)), ("/source", json!(null))];
        let emoji = |emoji: &str| [&none[..], &[("/emoji", json!(emoji))]].concat();
        let example = RoleIconSet::example();
        let mut largest = STANDARD
            .decode(example["image"]["data"].as_str().unwrap())
            .unwrap();
        largest.resize(256 * 1024, 0);
        let mut larger = largest.clone();
        larger.push(0);
        let picture = riff(b"VP8L", &[0x2f, 0xff, 0xc1, 0, 0]);
        // One pixel more than 512.
        let wide = riff(b"VP8L", &[0x2f, 0, 2, 0, 0]);
        for good in [
            &[][..],
            &none,
            &emoji("🛡️"),
            &[data(&largest)],
            &[data(&picture), kind("image/webp")],
            &[("/from", json!("a".repeat(32)))],
            &[("/from", json!("🛡️"))],
        ] {
            assert!(accepted(good), "{good:?}");
        }
        for bad in [
            &[data(&larger)][..],
            &[data(&picture)],
            &[data(&wide), kind("image/webp")],
            &[data(b"GIF89a"), kind("image/gif")],
            &[data(b"")],
            &[kind("image/jpeg")],
            &[("/image/data", json!("no base64"))],
            // Both at once, and only one half of a picture.
            &[("/emoji", json!("🛡️"))],
            &none[..1],
            &none[1..],
            &emoji("a"),
            &emoji(""),
            &emoji("🛡️🛡️"),
            &[("/from", json!("a".repeat(64)))],
            &[("/from", json!("A".repeat(32)))],
            &[("/from", json!(""))],
            &[("/from", json!("🛡️".repeat(10)))],
            &[("/role", json!("a b"))],
            &[("/request_id", json!(""))],
        ] {
            assert!(!accepted(bad), "{bad:?}");
        }
    }
}
