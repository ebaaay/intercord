use super::{
    attachment_objects::{AttachmentObjects, Held},
    corrupt,
    dispatch::Context,
    valid_id, ClientSession, Failure, MongoResult, Reply, Store,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::roles::Config;
use mongodb::bson::{doc, Bson, DateTime, Document};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    cell::{Cell, OnceCell, RefCell},
};

pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILENAME: usize = 255;
const MAX_CONTENT_TYPE: usize = 128;
pub(super) const MAX_REFERENCES: usize = 4;
pub(super) const OBJECT_STORAGE: &str = "object-v1";
/// Uploaded, but in no message yet. Only the uploader may read it.
pub(super) const PENDING: &str = "pending";
/// Used by a message. Everyone who can read the channel may read it.
pub(super) const ATTACHED: &str = "attached";

pub(super) struct UploadRequest {
    pub(super) channel: String,
    pub(super) nonce: String,
    pub(super) filename: String,
    pub(super) content_type: String,
    pub(super) data: String,
    pub(super) scoped: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Reference {
    pub(super) id: String,
    filename: String,
    content_type: String,
    size: i64,
    sha256: String,
}

impl Reference {
    pub(super) fn from_document(row: &Document) -> MongoResult<Self> {
        let id = row.get_str("id").map_err(|_| corrupt())?;
        let filename = row.get_str("filename").map_err(|_| corrupt())?;
        let content_type = row.get_str("contentType").map_err(|_| corrupt())?;
        let size = row.get_i64("size").map_err(|_| corrupt())?;
        let sha256 = row.get_str("sha256").map_err(|_| corrupt())?;
        if row.len() != 5
            || !attachment_id(id)
            || !digest_text(sha256)
            || !valid_text(filename, MAX_FILENAME)
            || !valid_text(content_type, MAX_CONTENT_TYPE)
            || !(1..=MAX_BYTES as i64).contains(&size)
        {
            return Err(corrupt());
        }
        Ok(Self {
            id: id.to_owned(),
            filename: filename.to_owned(),
            content_type: content_type.to_owned(),
            size,
            sha256: sha256.to_owned(),
        })
    }
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.chars().count() <= max
        && !value
            .chars()
            .any(|c| c.is_control() || c == '\u{202e}' || c == '\u{202d}')
}

pub(super) fn attachment_id(value: &str) -> bool {
    value.strip_prefix("att-").is_some_and(digest_text)
}

pub(super) fn digest_text(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub(super) fn valid_references(ids: &[String]) -> bool {
    ids.len() <= MAX_REFERENCES
        && ids
            .iter()
            .enumerate()
            .all(|(index, id)| attachment_id(id) && !ids[..index].contains(id))
}

pub(super) fn key(store: &Store<'_>, id: &str) -> Document {
    let mut value = super::rows::key(store.scope);
    value.insert("attachment", id);
    value
}

impl Store<'_> {
    pub(super) fn attachment_reference(
        &self,
        session: &mut ClientSession,
        id: &str,
        author: &str,
        channel: &str,
    ) -> MongoResult<Option<Document>> {
        let key = key(self, id);
        let Some(row) = self
            .db
            .collection::<Document>("attachments")
            .find_one(doc! {"_id": &key})
            .projection(doc! {
                "author":1, "channel":1, "revoked":1, "filename":1, "contentType":1, "size":1, "sha256":1
            })
            .session(session)
            .run()?
        else {
            return Ok(None);
        };
        if !row
            .get_document("_id")
            .is_ok_and(|found| found.iter().eq(&key))
        {
            return Err(corrupt());
        }
        // A revoked file may have lost its other fields.
        if row.get_bool("revoked").map_err(|_| corrupt())?
            || row.get_str("author").map_err(|_| corrupt())? != author
            || row.get_str("channel").map_err(|_| corrupt())? != channel
        {
            return Ok(None);
        }
        Ok(Some(doc! {
            "id": id,
            "filename": row.get_str("filename").map_err(|_| corrupt())?,
            "contentType": row.get_str("contentType").map_err(|_| corrupt())?,
            "size": row.get_i64("size").map_err(|_| corrupt())?,
            "sha256": row.get_str("sha256").map_err(|_| corrupt())?,
        }))
    }

    /// Open these files to the readers of their channel. The caller has checked
    /// each one with `attachment_reference` in the same transaction.
    pub(super) fn mark_attached(
        &self,
        session: &mut ClientSession,
        ids: &[String],
    ) -> MongoResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let keys: Vec<_> = ids.iter().map(|id| key(self, id)).collect();
        self.db
            .collection::<Document>("attachments")
            .update_many(
                doc! {"_id": {"$in": keys}, "state": {"$ne": ATTACHED}},
                doc! {"$set": {"state": ATTACHED}},
            )
            .session(session)
            .run()?;
        Ok(())
    }

    /// Give a state to every file that was stored before states existed, from
    /// the messages that use them. A revoked file needs none, because nobody
    /// can read it. Safe to interrupt and to repeat.
    pub(super) fn backfill_attachment_states(&self) -> MongoResult<()> {
        let attachments = self.db.collection::<Document>("attachments");
        let messages = self
            .db
            .collection::<Document>("messages")
            .find(doc! {"_id": super::rows::scope_range(self.scope), "attachments": {"$exists": true}})
            .projection(doc! {"author": 1, "attachments.id": 1})
            .run()?;
        for message in messages {
            let message = message?;
            let channel = message
                .get_document("_id")
                .and_then(|id| id.get_str("channel"))
                .map_err(|_| corrupt())?;
            let author = message.get_str("author").map_err(|_| corrupt())?;
            let keys = message
                .get_array("attachments")
                .map_err(|_| corrupt())?
                .iter()
                .map(|value| {
                    let id = value
                        .as_document()
                        .and_then(|entry| entry.get_str("id").ok());
                    Ok(key(self, id.ok_or_else(corrupt)?))
                })
                .collect::<MongoResult<Vec<_>>>()?;
            attachments
                .update_many(
                    doc! {"_id": {"$in": keys}, "author": author, "channel": channel,
                    "revoked": false, "state": {"$ne": ATTACHED}},
                    doc! {"$set": {"state": ATTACHED}},
                )
                .run()?;
        }
        attachments
            .update_many(
                doc! {"_id": super::rows::scope_range(self.scope), "revoked": false,
                "state": {"$exists": false}},
                doc! {"$set": {"state": PENDING}},
            )
            .run()?;
        Ok(())
    }
}

/// A file without a state was stored by an older worker. Treat it as unused, so
/// that a skipped upgrade hides a file instead of showing it.
pub(super) fn attached(row: &Document) -> MongoResult<bool> {
    match row.get("state") {
        None => Ok(false),
        Some(Bson::String(state)) if state == PENDING => Ok(false),
        Some(Bson::String(state)) if state == ATTACHED => Ok(true),
        _ => Err(corrupt()),
    }
}

pub(super) fn nonce_key(store: &Store<'_>, member: &str, nonce: &str) -> Document {
    let mut value = super::rows::key(store.scope);
    value.insert("member", member);
    value.insert("nonce", nonce);
    value
}

fn request_hash(request: &UploadRequest) -> super::MongoResult<String> {
    let mut value = serde_json::json!({
        "channel": request.channel,
        "filename": request.filename,
        "contentType": request.content_type,
        "data": request.data,
    });
    if request.scoped {
        value["scoped"] = json!(true);
    }
    Ok(hex::encode(Sha256::digest(
        serde_json::to_vec(&value).map_err(|_| super::corrupt())?,
    )))
}

fn nonce_receipt(row: &Document) -> super::MongoResult<(String, String)> {
    if row.len() != 3 {
        return Err(super::corrupt());
    }
    let attachment = row.get_str("attachment").map_err(|_| super::corrupt())?;
    if !attachment_id(attachment) {
        return Err(super::corrupt());
    }
    let hash = row.get_str("hash").map_err(|_| super::corrupt())?;
    if !digest_text(hash) {
        return Err(super::corrupt());
    }
    Ok((attachment.to_owned(), hash.to_owned()))
}

/// One of the rules in `roles`, such as `can_read`.
type Rule = fn(&Config, Option<(&str, i64)>, Option<&str>, &str) -> Result<bool, &'static str>;

/// Whether the member has a right in the channel. False if it does not exist.
pub(super) fn channel_allows(
    ctx: &mut Context<'_>,
    channel: &str,
    rule: Rule,
) -> super::MongoResult<bool> {
    let config = ctx.store.roles(ctx.session)?;
    let owner = ctx.store.ownership_state(ctx.session)?.owner;
    if !config.channels.iter().any(|entry| entry.id == channel) {
        return Ok(false);
    }
    rule(
        &config,
        Some((&ctx.actor.member, ctx.actor.revision)),
        Some(&owner),
        channel,
    )
    .map_err(|_| corrupt())
}

/// An upload with a valid shape. Its data is decoded only after the session and
/// the permission have been checked, so that nobody else can keep the worker
/// busy with it, and only once, however often the transaction runs.
pub(super) struct Upload {
    request: UploadRequest,
    file: OnceCell<Option<File>>,
    /// Whether `write` has stored the bytes in the object directory.
    written: Cell<bool>,
    /// The object directory, from before the file is written until this upload
    /// is dropped after its transaction.
    held: RefCell<Option<Held>>,
}

struct File {
    bytes: Vec<u8>,
    digest: String,
    /// Of the whole request, to recognize an exact retry.
    hash: String,
}

impl Upload {
    pub(super) fn new(request: UploadRequest) -> Result<Self, Failure> {
        if !valid_id(&request.channel)
            || !valid_id(&request.nonce)
            || !valid_text(&request.filename, MAX_FILENAME)
            || !valid_text(&request.content_type, MAX_CONTENT_TYPE)
            || request.data.len() > (MAX_BYTES * 4 / 3) + 4
        {
            return Err(Failure::Invalid);
        }
        Ok(Self {
            request,
            file: OnceCell::new(),
            written: Cell::new(false),
            held: RefCell::new(None),
        })
    }

    pub(super) fn channel(&self) -> &str {
        &self.request.channel
    }

    /// Nothing if the data is empty, too large or not base64.
    fn file(&self) -> Option<&File> {
        self.file
            .get_or_init(|| {
                let bytes = STANDARD.decode(self.request.data.as_bytes()).ok()?;
                if !(1..=MAX_BYTES).contains(&bytes.len()) {
                    return None;
                }
                Some(File {
                    digest: hex::encode(Sha256::digest(&bytes)),
                    hash: request_hash(&self.request).ok()?,
                    bytes,
                })
            })
            .as_ref()
    }

    /// Write the file, or find it in place, and keep it there until this upload
    /// is dropped, which is after its transaction.
    fn put(&self, file: &File, objects: &AttachmentObjects) -> std::io::Result<()> {
        let mut held = self.held.borrow_mut();
        let held = match &mut *held {
            Some(held) => held,
            none => none.insert(objects.hold()?),
        };
        objects.put(held, &file.digest, &file.bytes)
    }
}

/// The file's own ID. It does not follow from the bytes alone, because that
/// would tell whether somebody else has stored them.
fn own_id(store: &Store<'_>, member: &str, nonce: &str, hash: &str) -> MongoResult<String> {
    let scope = store.scope;
    let upload = serde_json::to_vec(&(scope.origin, scope.community_id, member, nonce, hash))
        .map_err(|_| corrupt())?;
    Ok(format!("att-{}", hex::encode(Sha256::digest(upload))))
}

/// Whether this upload adds a file to the object directory.
pub(super) fn is_new_object(ctx: &mut Context<'_>, upload: &Upload) -> MongoResult<bool> {
    let Some(File { bytes, hash, .. }) = upload.file() else {
        return Ok(false);
    };
    if ctx.attachment_objects.is_none() || bytes.len() > ctx.attachment_limits.max_file_bytes {
        return Ok(false);
    }
    let (member, nonce) = (&ctx.actor.member, &upload.request.nonce);
    let receipt = nonce_key(ctx.store, member, nonce);
    let row = key(ctx.store, &own_id(ctx.store, member, nonce, hash)?);
    let size = i64::try_from(bytes.len()).map_err(|_| corrupt())?;
    let quota = ctx.attachment_limits.quota;
    // Without room, `upload` refuses it, and no file must stay behind.
    Ok(ctx
        .store
        .read(ctx.session, "attachment_nonces", receipt)?
        .is_none()
        && ctx.store.read(ctx.session, "attachments", row)?.is_none()
        && ctx.store.full(ctx.session, member, size, quota)?.is_none())
}

/// Write the bytes before the transaction that stores the row. Inside it, every
/// message in the community would make a long write start again.
pub(super) fn write(upload: &Upload, objects: Option<&AttachmentObjects>) -> Result<(), Failure> {
    if let (Some(file), Some(objects)) = (upload.file(), objects) {
        upload
            .put(file, objects)
            .map_err(|_| Failure::Unavailable)?;
        upload.written.set(true);
    }
    Ok(())
}

/// Store the file. The caller may post files in the channel.
pub(super) fn upload(ctx: &mut Context<'_>, upload: &Upload) -> MongoResult<Reply> {
    let Some(file) = upload.file() else {
        return Ok(Err(Failure::Invalid));
    };
    let File {
        bytes,
        digest,
        hash,
    } = file;
    let UploadRequest {
        channel,
        nonce,
        filename,
        content_type,
        data: encoded,
        scoped,
    } = &upload.request;
    let grant = ctx.actor;
    let mut id = own_id(ctx.store, &grant.member, nonce, hash)?;
    let nonces = ctx.store.db.collection::<Document>("attachment_nonces");
    let nonce_id = nonce_key(ctx.store, &grant.member, nonce);
    let receipt = ctx
        .store
        .read(ctx.session, "attachment_nonces", nonce_id.clone())?;
    if let Some(row) = &receipt {
        let (stored_id, stored_hash) = nonce_receipt(row)?;
        if stored_hash != *hash {
            return Ok(Err(Failure::Conflict));
        }
        // Uploads without `scoped` used to get an ID made from the bytes. Their
        // exact retries still find the file.
        if stored_id != id {
            if *scoped || stored_id != format!("att-{digest}") {
                return Err(super::corrupt());
            }
            id = stored_id;
        }
    }
    // Every path that writes ends here. The shared fence makes a kick or a
    // role change that commits during the upload conflict with it, and the
    // retry then checks the member and the permission again.
    let write_receipt = |session: &mut super::ClientSession| {
        ctx.store.departure_fence(session)?;
        nonces
            .insert_one(doc! {"_id": &nonce_id, "attachment": &id, "hash": &hash})
            .session(session)
            .run()
    };
    let attachment_key = key(ctx.store, &id);
    if let Some(row) = ctx
        .store
        .read(ctx.session, "attachments", attachment_key.clone())?
    {
        // First, because a revoked file may have lost its other fields. One that
        // was set aside because nobody posted it can come back. One that a
        // deleted message withdrew cannot.
        let revoked = row.get_bool("revoked").map_err(|_| super::corrupt())?;
        if revoked && (!row.contains_key("removeAfter") || attached(&row)?) {
            return Ok(Err(Failure::Denied));
        }
        let same_metadata = row.get_str("nonce") == Ok(nonce.as_str())
            && row.get_str("channel") == Ok(channel.as_str())
            && row.get_str("author") == Ok(grant.member.as_str())
            && row.get_str("filename") == Ok(filename.as_str())
            && row.get_str("contentType") == Ok(content_type.as_str())
            && row.get_str("sha256") == Ok(digest.as_str());
        if !same_metadata {
            return if receipt.is_some() {
                Err(super::corrupt())
            } else {
                Ok(Err(Failure::Conflict))
            };
        }
        if revoked {
            return restore(ctx, upload, file, row, receipt.is_none(), &write_receipt);
        }
        let data = stored_data(&row, ctx.attachment_objects)?;
        if data != *encoded {
            return if receipt.is_some() {
                Err(super::corrupt())
            } else {
                Ok(Err(Failure::Conflict))
            };
        }
        if receipt.is_none() {
            write_receipt(ctx.session)?;
        }
        return Ok(Ok(
            json!({"ok":true,"attachment":attachment_value(&row, &data)?,"replay":true}),
        ));
    }
    if receipt.is_some() {
        return Err(super::corrupt());
    }
    if bytes.len() > ctx.attachment_limits.max_file_bytes {
        return Ok(Err(Failure::Invalid));
    }
    let size = i64::try_from(bytes.len()).map_err(|_| super::corrupt())?;
    // Before the file is written, so that a refused one leaves nothing behind.
    if let Some(full) = ctx.store.add_usage(
        ctx.session,
        &grant.member,
        size,
        ctx.attachment_limits.quota,
    )? {
        return Ok(Err(Failure::StorageFull(full)));
    }
    let collection = ctx.store.db.collection::<Document>("attachments");
    let now = DateTime::now();
    let mut row = doc! {
        "_id": attachment_key,
        "channel": &channel,
        "nonce": nonce,
        "author": &grant.member,
        "filename": &filename,
        "contentType": &content_type,
        "size": size,
        "sha256": &digest,
        "createdAt": now,
        "revoked": false,
        "state": PENDING
    };
    if let Some(objects) = ctx.attachment_objects {
        // Only if the state changed since `is_new_object`.
        if !upload.written.get() {
            upload.put(file, objects).map_err(object_unavailable)?;
        }
        row.insert("storage", OBJECT_STORAGE);
    } else {
        row.insert("data", encoded);
    }
    collection
        .insert_one(row.clone())
        .session(&mut *ctx.session)
        .run()?;
    write_receipt(ctx.session)?;
    Ok(Ok(
        json!({"ok":true,"attachment":attachment_value(&row, encoded)?,"replay":false}),
    ))
}

/// Give a file that was set aside its full time again.
fn restore(
    ctx: &mut Context<'_>,
    upload: &Upload,
    file: &File,
    mut row: Document,
    needs_receipt: bool,
    write_receipt: &impl Fn(&mut super::ClientSession) -> MongoResult<mongodb::results::InsertOneResult>,
) -> MongoResult<Reply> {
    if row.contains_key("storage") {
        let objects = ctx
            .attachment_objects
            .ok_or_else(|| super::Error::custom(super::StoreError::Unavailable))?;
        upload.put(file, objects).map_err(object_unavailable)?;
    }
    let now = DateTime::now();
    super::changed(
        ctx.store
            .db
            .collection::<Document>("attachments")
            .update_one(
                doc! {"_id": row.get_document("_id").map_err(|_| corrupt())?},
                doc! {"$set": {"revoked": false, "createdAt": now}, "$unset": {"removeAfter": 1}},
            )
            .session(&mut *ctx.session)
            .run()?,
    )?;
    if needs_receipt {
        write_receipt(ctx.session)?;
    } else {
        ctx.store.departure_fence(ctx.session)?;
    }
    row.insert("createdAt", now);
    Ok(Ok(json!({"ok":true,
        "attachment":attachment_value(&row, &upload.request.data)?,"replay":true})))
}

/// The file in a row that the caller may read.
pub(super) fn get(ctx: &mut Context<'_>, row: &Document) -> MongoResult<Reply> {
    let data = stored_data(row, ctx.attachment_objects)?;
    Ok(Ok(
        json!({"ok":true,"attachment":attachment_value(row, &data)?}),
    ))
}

fn object_unavailable(_: std::io::Error) -> super::Error {
    super::Error::custom(super::StoreError::Unavailable)
}

fn stored_data<'a>(
    row: &'a Document,
    objects: Option<&AttachmentObjects>,
) -> MongoResult<Cow<'a, str>> {
    if !row.contains_key("storage") {
        return row
            .get_str("data")
            .map(Cow::Borrowed)
            .map_err(|_| corrupt());
    }
    if row.get_str("storage") != Ok(OBJECT_STORAGE) || row.contains_key("data") {
        return Err(corrupt());
    }
    let digest = row.get_str("sha256").map_err(|_| corrupt())?;
    let size =
        usize::try_from(row.get_i64("size").map_err(|_| corrupt())?).map_err(|_| corrupt())?;
    let store = objects.ok_or_else(|| super::Error::custom(super::StoreError::Unavailable))?;
    let bytes = store.get(digest, size).map_err(object_unavailable)?;
    Ok(Cow::Owned(STANDARD.encode(bytes)))
}

fn attachment_value(row: &Document, data: &str) -> super::MongoResult<serde_json::Value> {
    Ok(json!({
        "id": row.get_document("_id").map_err(|_| super::corrupt())?.get_str("attachment").map_err(|_| super::corrupt())?,
        "channelId": row.get_str("channel").map_err(|_| super::corrupt())?,
        "filename": row.get_str("filename").map_err(|_| super::corrupt())?,
        "contentType": row.get_str("contentType").map_err(|_| super::corrupt())?,
        "size": row.get_i64("size").map_err(|_| super::corrupt())?,
        "sha256": row.get_str("sha256").map_err(|_| super::corrupt())?,
        "data": data,
        "createdAt": super::chat::timestamp(*row.get_datetime("createdAt").map_err(|_| super::corrupt())?)?
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attachment_ids_are_bound_to_lowercase_sha256_digests() {
        let digest = "0123456789abcdef".repeat(4);
        assert!(attachment_id(&format!("att-{digest}")));
        assert!(attachment_id(&format!("att-{}", "a".repeat(64))));

        for bad in [
            String::new(),
            format!("att-{}", "a".repeat(63)),
            format!("att-{}", "a".repeat(65)),
            format!("att-{}", "A".repeat(64)),
            format!("att-{}", "g".repeat(64)),
            format!("xyz-{}", "a".repeat(64)),
            format!("att-{}", "é".repeat(64)),
        ] {
            assert!(!attachment_id(&bad), "accepted {bad}");
        }
    }

    #[test]
    fn only_a_known_state_opens_a_file() {
        assert!(!attached(&doc! {}).unwrap());
        assert!(!attached(&doc! {"state": "pending"}).unwrap());
        assert!(attached(&doc! {"state": "attached"}).unwrap());
        for bad in [
            Bson::Null,
            Bson::Boolean(true),
            "Attached".into(),
            "".into(),
        ] {
            assert!(attached(&doc! {"state": bad}).is_err());
        }
    }

    #[test]
    fn attachment_text_bounds_and_rejects_controls_and_bidi_overrides() {
        assert!(valid_text("hello.txt", MAX_FILENAME));
        assert!(valid_text(&"é".repeat(MAX_FILENAME), MAX_FILENAME));
        assert!(!valid_text(&"x".repeat(MAX_FILENAME + 1), MAX_FILENAME));
        assert!(valid_text("text/plain", MAX_CONTENT_TYPE));
        assert!(!valid_text(
            &"x".repeat(MAX_CONTENT_TYPE + 1),
            MAX_CONTENT_TYPE
        ));

        for bad in [
            "",
            "line\nbreak",
            "tab\tname",
            "nul\0name",
            "del\u{7f}name",
            "left\u{202d}override",
            "right\u{202e}override",
        ] {
            assert!(!valid_text(bad, MAX_FILENAME), "accepted {bad:?}");
        }
    }

    #[test]
    fn attachment_rows_emit_the_public_metadata_shape_and_reject_corruption() {
        let digest = "0123456789abcdef".repeat(4);
        let id = format!("att-{digest}");
        let created = DateTime::from_millis(1_767_323_045_123);
        let row = doc! {
            "_id": { "attachment": &id },
            "channel": "general",
            "filename": "hello.txt",
            "contentType": "text/plain",
            "size": 5_i64,
            "sha256": &digest,
            "data": "aGVsbG8=",
            "createdAt": created,
            "revoked": false
        };

        assert_eq!(
            attachment_value(&row, &stored_data(&row, None).unwrap()).unwrap(),
            json!({
                "id": &id,
                "channelId": "general",
                "filename": "hello.txt",
                "contentType": "text/plain",
                "size": 5,
                "sha256": &digest,
                "data": "aGVsbG8=",
                "createdAt": "2026-01-02T03:04:05.123Z"
            })
        );

        let mut missing = row.clone();
        missing.remove("sha256");
        assert!(attachment_value(&missing, "aGVsbG8=").is_err());

        let mut wrong_type = row;
        wrong_type.insert("size", "five");
        assert!(attachment_value(&wrong_type, "aGVsbG8=").is_err());
    }
}
