//! The community's picture and its banner: one row for each, which whoever may
//! change the settings can replace or remove. Anyone may read the picture, and
//! only members the banner.
//!
//! The gateway sends only what its thumbnail service made. This process never
//! decodes a picture. It checks that the first bytes, the type and the sides
//! agree, and takes the hash of the content itself.
use super::{
    access::AnyMember,
    audit_changes::field,
    audit_log::Action,
    change_request::Request,
    community_settings::{nullable, ManageCommunity},
    corrupt,
    dispatch::{member, public, Context, Feature, Host, MemberCommand, PublicCommand},
    rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply,
};
use crate::{classify, Store, StoreError};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, Bson, DateTime, Document},
    error::Result as MongoResult,
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest as _, Sha256};

/// One of the two pictures. They have the same form and rules for changes, but only
/// the one beside the name is public.
#[derive(Clone, Copy)]
pub(super) struct Place {
    pub(super) rows: &'static str,
    pub(super) event: &'static str,
    /// Its name in answers, and with `_hash` in the audit log.
    name: &'static str,
}

pub(super) const ICON: Place = Place {
    rows: "community_icons",
    event: "icon_changed",
    name: "icon",
};
/// The wide one above the channels.
pub(super) const BANNER: Place = Place {
    rows: "community_banners",
    event: "banner_changed",
    name: "banner",
};
pub(super) const ACTION: &str = "changed";
/// What the thumbnail service writes at most.
const MAX_BYTES: usize = 1_100_000;
pub(super) const MAX_SIDE: u32 = 512;
/// How much of the SHA-256 is public. Libraries for Discord accept no other length.
const HASH: usize = 32;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<IconSet>(),
        public::<IconGet>(),
        member::<BannerSet>(),
        member::<BannerGet>(),
    ],
    collections: &[
        optional(ICON.rows, read::community_icons),
        optional(BANNER.rows, read::community_banners),
    ],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct IconSet {
    pub session: Digest,
    pub request_id: String,
    /// The hash of the picture that the member saw.
    #[serde(deserialize_with = "nullable")]
    pub from: Option<String>,
    /// The SHA-256 of the upload. Another version of the thumbnail service can
    /// make other bytes from it, and a repeated request is still the same one.
    #[serde(deserialize_with = "nullable")]
    pub source: Option<Digest>,
    /// Null removes the picture.
    #[serde(deserialize_with = "nullable")]
    pub image: Option<Image>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Image {
    #[serde(rename = "type")]
    kind: String,
    width: u32,
    height: u32,
    data: String,
}

request!(
    IconSet,
    "icon_set",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "from": null,
        "source": "c".repeat(64),
        "image": { "type": "image/png", "width": 1, "height": 1,
            "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==" } }
);

/// As `icon_set`, for the banner.
#[derive(Deserialize)]
#[serde(transparent)]
pub(super) struct BannerSet(IconSet);

request!(
    BannerSet,
    "banner_set",
    optional: [],
    example: { "session": "b".repeat(64), "request_id": "req-1", "from": null,
        "source": null, "image": null }
);

/// Takes no hash, so that a stranger cannot make the worker search.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct IconGet {}

request!(IconGet, "icon_get", optional: [], example: {});

/// Only for members.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BannerGet {
    session: Digest,
}

request!(BannerGet, "banner_get", optional: [], example: { "session": "b".repeat(64) });

pub(super) struct Icon {
    pub(super) sha256: String,
    kind: &'static str,
    width: u32,
    height: u32,
    pub(super) data: Vec<u8>,
}

pub(super) struct Change {
    place: Place,
    request_id: String,
    from: Option<String>,
    source: Option<String>,
    icon: Option<Icon>,
}

pub(super) fn public_hash(sha256: &str) -> &str {
    &sha256[..HASH]
}

pub(super) fn sha256(value: &str) -> bool {
    super::digest(value).is_some()
}

/// Whether this can be the public part of a hash.
pub(super) fn is_hash(value: &str) -> bool {
    value.len() == HASH
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The type and sides that the first bytes name. Not a decoder. A JPEG must have
/// the baseline header, the only one that the thumbnail service writes.
pub(super) fn measure(bytes: &[u8]) -> Option<(&'static str, u32, u32)> {
    if let Some(sides) = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR") {
        let side = |at| Some(u32::from_be_bytes(*sides.get(at..)?.first_chunk()?));
        return Some(("image/png", side(0)?, side(4)?));
    }
    let mut rest = bytes.strip_prefix(b"\xff\xd8")?;
    loop {
        match *rest {
            [0xff, 0xc0, _, _, 8, h1, h0, w1, w0, ..] => {
                let side = |bytes| u32::from(u16::from_be_bytes(bytes));
                return Some(("image/jpeg", side([w1, w0]), side([h1, h0])));
            }
            [0xff, 0xc4 | 0xdb | 0xe0, l1, l0, ..] => {
                let length = usize::from(u16::from_be_bytes([l1, l0]));
                rest = rest.get(2 + length..).filter(|_| length >= 2)?;
            }
            _ => return None,
        }
    }
}

impl Icon {
    /// A picture whose bytes are what they are said to be.
    fn new(kind: &str, width: u32, height: u32, data: Vec<u8>) -> Option<Self> {
        let (found, w, h) = measure(&data)?;
        let fits = (found, w, h) == (kind, width, height)
            && [w, h].iter().all(|side| (1..=MAX_SIDE).contains(side))
            && data.len() <= MAX_BYTES;
        fits.then(|| Self {
            sha256: hex::encode(Sha256::digest(&data)),
            kind: found,
            width,
            height,
            data,
        })
    }

    fn shown(&self) -> serde_json::Value {
        json!({ "hash": public_hash(&self.sha256), "type": self.kind, "width": self.width,
            "height": self.height, "data": STANDARD.encode(&self.data) })
    }

    fn row(&self, key: Document) -> Document {
        let data = Binary {
            subtype: BinarySubtype::Generic,
            bytes: self.data.clone(),
        };
        doc! { "_id": key, "sha256": &self.sha256, "type": self.kind,
        "width": self.width as i32, "height": self.height as i32, "data": data,
        "changedAt": DateTime::now() }
    }
}

/// The SHA-256 that a row names, which may lack `data`.
fn named(row: &Document) -> MongoResult<&str> {
    let side = |field| {
        let side = row.get_i32(field).ok()?;
        u32::try_from(side).ok()
    };
    let hash = row.get_str("sha256").map_err(|_| corrupt())?;
    let sides = [side("width"), side("height")];
    let sound = row.len() == 6 + usize::from(row.contains_key("data"))
        && sha256(hash)
        && matches!(row.get_str("type"), Ok("image/png" | "image/jpeg"))
        && sides
            .iter()
            .all(|side| side.is_some_and(|side| (1..=MAX_SIDE).contains(&side)))
        && row.get_datetime("changedAt").is_ok();
    sound.then_some(hash).ok_or_else(corrupt)
}

/// A whole row: the hash that it names and, unless the content is damaged, the
/// picture.
pub(super) fn stored(row: &Document) -> MongoResult<(&str, Option<Icon>)> {
    let hash = named(row)?;
    let side = |field| row.get_i32(field).map_or(0, |side| side as u32);
    let data = row.get_binary_generic("data").map_err(|_| corrupt())?;
    let kind = row.get_str("type").map_err(|_| corrupt())?;
    let icon = Icon::new(kind, side("width"), side("height"), data.clone());
    Ok((hash, icon.filter(|icon| icon.sha256 == hash)))
}

/// The pictures before and after a change, by the SHA-256 of their content.
pub(super) fn receipt(row: &Document) -> MongoResult<[Option<&str>; 2]> {
    let side = |field| match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::String(hash)) if sha256(hash) => Ok(Some(hash.as_str())),
        _ => Err(corrupt()),
    };
    if row.len() != 9 || row.get_str("action") != Ok(ACTION) {
        return Err(corrupt());
    }
    Ok([side("before")?, side("after")?])
}

impl Store<'_> {
    /// The row without its data.
    fn picture_details(
        &self,
        session: &mut ClientSession,
        place: Place,
    ) -> MongoResult<Option<Document>> {
        self.still_wanted()?;
        self.db
            .collection::<Document>(place.rows)
            .find_one(doc! { "_id": rows::key(self.scope) })
            .projection(doc! { "data": 0 })
            .session(session)
            .run()
    }

    /// The hash of the current picture. A damaged row counts as none: it must
    /// not close the community, and the next picture replaces it.
    pub(super) fn icon_hash(&self) -> Result<Option<String>, StoreError> {
        let mut session = self.client.start_session().run().map_err(classify)?;
        self.picture_hash(&mut session, ICON).map_err(classify)
    }

    pub(super) fn picture_hash(
        &self,
        session: &mut ClientSession,
        place: Place,
    ) -> MongoResult<Option<String>> {
        let row = self.picture_details(session, place)?;
        let hash = row.as_ref().and_then(|row| named(row).ok());
        Ok(hash.map(|hash| public_hash(hash).to_owned()))
    }

    pub(super) fn icon(&self) -> Result<Option<Icon>, StoreError> {
        let mut session = self.client.start_session().run().map_err(classify)?;
        let row = self.read(&mut session, ICON.rows, rows::key(self.scope));
        let Some(row) = row.map_err(classify)? else {
            return Ok(None);
        };
        let (_, icon) = stored(&row).map_err(classify)?;
        icon.map(Some).ok_or(StoreError::Corrupt)
    }

    fn save_picture(
        &self,
        session: &mut ClientSession,
        place: Place,
        icon: Option<&Icon>,
    ) -> MongoResult<()> {
        // A transfer, kick, timeout or role change writes the same row. Without
        // it, this could commit from a snapshot in which the member still had
        // the right. It also puts two changes at once in order.
        self.departure_fence(session)?;
        let (icons, key) = (
            self.db.collection::<Document>(place.rows),
            rows::key(self.scope),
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

impl PublicCommand for IconGet {
    fn run(self, host: &Host<'_>) -> Reply {
        let icon = host.icon()?;
        Ok(json!({ "ok": true, "icon": icon.as_ref().map(Icon::shown) }))
    }
}

impl IconSet {
    fn change(self, place: Place) -> Result<(Digest, Change), Failure> {
        if !valid_id(&self.request_id)
            || !self.from.as_ref().is_none_or(|from| is_hash(from))
            || self.source.is_some() != self.image.is_some()
        {
            return Err(Failure::Invalid);
        }
        let icon = self.image.map(|image| {
            let data = STANDARD.decode(&image.data).ok()?;
            Icon::new(&image.kind, image.width, image.height, data)
        });
        let change = Change {
            place,
            request_id: self.request_id,
            from: self.from,
            source: self.source.map(|source| hex::encode(source.0)),
            icon: match icon {
                Some(icon) => Some(icon.ok_or(Failure::Invalid)?),
                None => None,
            },
        };
        Ok((self.session, change))
    }
}

impl Change {
    fn save(&self, ctx: &mut Context<'_>) -> MongoResult<Reply> {
        let place = self.place;
        let answer = |icon: Option<&str>, changed: bool, retry: bool| {
            json!({ "ok": true, place.name: icon.map(public_hash), "changed": changed,
                "retry": retry })
        };
        let intent = json!({ "from": self.from, "source": self.source });
        let request = Request::new(&self.request_id, place.event, ACTION, &intent);
        // Before the current picture, which the first attempt has replaced.
        let earlier = request.completed(ctx, |row| {
            let [_, after] = receipt(row)?;
            Ok(answer(after, true, true))
        })?;
        if let Some(reply) = earlier {
            return Ok(reply);
        }
        let row = ctx.store.picture_details(ctx.session, place)?;
        let before = row.as_ref().and_then(|row| named(row).ok());
        if before.map(public_hash) != self.from.as_deref() {
            return Ok(Err(Failure::Conflict));
        }
        let after = self.icon.as_ref().map(|icon| icon.sha256.as_str());
        // A row that cannot be read is replaced or removed.
        if before == after && before.is_some() == row.is_some() {
            return Ok(Ok(answer(after, false, false)));
        }
        if let Err(limited) = request.check_limit(ctx)? {
            return Ok(Err(limited));
        }
        ctx.store
            .save_picture(ctx.session, place, self.icon.as_ref())?;
        request.record(ctx, doc! { "before": before, "after": after })?;
        let hash = |icon: &&str| Some(public_hash(icon).to_owned());
        let key = format!("{}_hash", place.name);
        let changes = field(&key, (before.as_ref(), after.as_ref()), hash);
        let found = (Action::Community, None, changes.into_iter().collect());
        ctx.store
            .log_changes(ctx.session, &ctx.actor.member, found)?;
        Ok(Ok(answer(after, true, false)))
    }
}

impl MemberCommand for IconSet {
    type Input = Change;
    type Policy = ManageCommunity;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        self.change(ICON)
    }

    fn policy(_: &Change) -> ManageCommunity {
        ManageCommunity
    }

    fn run(change: &Change, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        change.save(ctx)
    }
}

impl MemberCommand for BannerSet {
    type Input = Change;
    type Policy = ManageCommunity;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        self.0.change(BANNER)
    }

    fn policy(_: &Change) -> ManageCommunity {
        ManageCommunity
    }

    fn run(change: &Change, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        change.save(ctx)
    }
}

impl MemberCommand for BannerGet {
    type Input = ();
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, ()), Failure> {
        Ok((self.session, ()))
    }

    fn policy((): &()) -> AnyMember {
        AnyMember
    }

    fn run((): &(), ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let key = rows::key(ctx.store.scope);
        let Some(row) = ctx.store.read(ctx.session, BANNER.rows, key)? else {
            return Ok(Ok(json!({ "ok": true, "banner": null })));
        };
        let banner = stored(&row)?.1.ok_or_else(corrupt)?;
        Ok(Ok(json!({ "ok": true, "banner": banner.shown() })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::wire::{testing::parse, Request as _};

    /// A JPEG up to its frame header, after a table that has a fake one in it.
    fn jpeg(frame: u8, width: u16, height: u16) -> Vec<u8> {
        let mut bytes =
            b"\xff\xd8\xff\xe0\0\x04ab\xff\xdb\0\x0b\xff\xc0\0\0\x08\0\x01\0\x01".to_vec();
        bytes.extend([0xff, frame, 0, 17, 8]);
        bytes.extend(height.to_be_bytes());
        bytes.extend(width.to_be_bytes());
        bytes
    }

    #[test]
    fn the_first_bytes_name_the_type_and_the_sides() {
        assert_eq!(measure(&jpeg(0xc0, 512, 3)), Some(("image/jpeg", 512, 3)));
        for end in 0..jpeg(0xc0, 1, 1).len() {
            assert_eq!(measure(&jpeg(0xc0, 1, 1)[..end]), None);
        }
        // Progressive, and tables without a length or beyond the end.
        for bad in [
            &jpeg(0xc2, 1, 1)[..],
            b"\xff\xd8\xff\xdb\0\0\xff\xc0\0\x11\x08\0\x01\0\x01",
            b"\xff\xd8\xff\xdb\xff\xff",
            b"GIF89a",
            b"<svg/>",
        ] {
            assert_eq!(measure(bad), None);
        }
    }

    #[test]
    fn a_picture_is_checked_before_the_session() {
        let accepted = |field: &str, value: serde_json::Value| {
            let mut body = IconSet::example();
            *body.pointer_mut(field).unwrap() = value;
            parse::<IconSet>(body).is_some_and(|request| request.prepare().is_ok())
        };
        let mut small = STANDARD
            .decode(IconSet::example()["image"]["data"].as_str().unwrap())
            .unwrap();
        assert!(accepted("/from", json!("a".repeat(32))));
        small.resize(MAX_BYTES, 0);
        assert!(accepted("/image/data", json!(STANDARD.encode(&small))));
        small.push(0);
        for (field, bad) in [
            ("/image/data", json!(STANDARD.encode(&small))),
            ("/image/data", json!("")),
            ("/image/data", json!("iVBORw0KGgo")),
            ("/image/type", json!("image/jpeg")),
            ("/image/type", json!("image/webp")),
            ("/image/width", json!(2)),
            ("/image/height", json!(2)),
            ("/image/height", json!(-1)),
            ("/image", json!(null)),
            ("/source", json!(null)),
            ("/source", json!("c".repeat(32))),
            ("/from", json!("a".repeat(64))),
            ("/from", json!("A".repeat(32))),
            ("/from", json!("")),
            ("/request_id", json!("a b")),
        ] {
            assert!(!accepted(field, bad.clone()), "{field} {bad}");
        }
        for side in [0, 513] {
            let bytes = jpeg(0xc0, side, 1);
            assert!(Icon::new("image/jpeg", side.into(), 1, bytes).is_none());
            let bytes = jpeg(0xc0, 1, side);
            assert!(Icon::new("image/jpeg", 1, side.into(), bytes).is_none());
        }
    }
}
