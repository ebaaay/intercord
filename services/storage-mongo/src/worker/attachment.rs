use super::{valid_id, Failure, Reply, Worker};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use mongodb::bson::{doc, DateTime, Document};
use serde_json::json;
use sha2::{Digest, Sha256};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_FILENAME: usize = 255;
const MAX_CONTENT_TYPE: usize = 128;

fn valid_text(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.chars().count() <= max
        && !value
            .chars()
            .any(|c| c.is_control() || c == '\u{202e}' || c == '\u{202d}')
}

fn attachment_id(value: &str) -> bool {
    value.len() == 68
        && value.starts_with("att-")
        && value[4..]
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn key(worker: &Worker<'_>, id: &str) -> Document {
    let mut value = super::rows::key(worker.store.scope);
    value.insert("attachment", id);
    value
}

fn nonce_key(worker: &Worker<'_>, member: &str, nonce: &str) -> Document {
    let mut value = super::rows::key(worker.store.scope);
    value.insert("member", member);
    value.insert("nonce", nonce);
    value
}

fn request_hash(
    channel: &str,
    filename: &str,
    content_type: &str,
    encoded: &str,
) -> super::MongoResult<String> {
    let value = serde_json::json!({
        "channel": channel,
        "filename": filename,
        "contentType": content_type,
        "data": encoded,
    });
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
    if hash.len() != 64
        || hash
            .bytes()
            .any(|byte| !byte.is_ascii_hexdigit() || byte.is_ascii_uppercase())
    {
        return Err(super::corrupt());
    }
    Ok((attachment.to_owned(), hash.to_owned()))
}

fn channel_access(
    worker: &Worker<'_>,
    session: &mut super::ClientSession,
    grant: &super::Grant,
    channel: &str,
    action: intercord_storage::roles::Action,
) -> super::MongoResult<()> {
    let config = worker.store.roles(session)?;
    let owner = worker.store.ownership_state(session)?.owner;
    let Some(entry) = config.channels.iter().find(|entry| entry.id == channel) else {
        return Err(super::corrupt());
    };
    if entry.kind == "category" {
        return Err(super::denied());
    }
    let permissions = intercord_storage::roles::permissions(
        &config,
        Some((&grant.member, grant.revision)),
        Some(&owner),
        channel,
        action,
    )
    .map_err(|_| super::corrupt())?;
    let required = match action {
        intercord_storage::roles::Action::Send => {
            intercord_storage::roles::VIEW_CHANNEL
                | intercord_storage::roles::READ_MESSAGE_HISTORY
                | intercord_storage::roles::SEND_MESSAGES
        }
        _ => {
            intercord_storage::roles::VIEW_CHANNEL | intercord_storage::roles::READ_MESSAGE_HISTORY
        }
    };
    if permissions & required != required {
        return Err(super::denied());
    }
    Ok(())
}

pub(super) fn upload(
    worker: &mut Worker<'_>,
    session: super::Digest,
    channel: String,
    nonce: String,
    filename: String,
    content_type: String,
    encoded: String,
) -> Reply {
    if !valid_id(&channel)
        || !valid_id(&nonce)
        || !valid_text(&filename, MAX_FILENAME)
        || !valid_text(&content_type, MAX_CONTENT_TYPE)
        || encoded.len() > (MAX_BYTES * 4 / 3) + 4
    {
        return Err(Failure::Invalid);
    }
    let bytes = STANDARD
        .decode(encoded.as_bytes())
        .map_err(|_| Failure::Invalid)?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err(Failure::Invalid);
    }
    let digest = hex::encode(Sha256::digest(&bytes));
    let id = format!("att-{digest}");
    let hash = request_hash(&channel, &filename, &content_type, &encoded)
        .map_err(|_| Failure::Unavailable)?;
    worker.authorized(session, |s, grant| {
        channel_access(
            worker,
            s,
            grant,
            &channel,
            intercord_storage::roles::Action::Send,
        )?;
        let nonces = worker.store.db.collection::<Document>("attachment_nonces");
        if let Some(row) = nonces
            .find_one(nonce_key(worker, &grant.member, &nonce))
            .session(&mut *s)
            .run()?
        {
            let (stored_id, stored_hash) = nonce_receipt(&row)?;
            if stored_hash != hash {
                return Ok(Err(Failure::Conflict));
            }
            let Some(row) = worker
                .store
                .db
                .collection::<Document>("attachments")
                .find_one(key(worker, &stored_id))
                .session(&mut *s)
                .run()?
            else {
                return Err(super::corrupt());
            };
            return Ok(Ok(
                json!({"ok":true,"attachment":attachment_value(&row)? ,"replay":true}),
            ));
        }
        let collection = worker.store.db.collection::<Document>("attachments");
        if let Some(row) = collection
            .find_one(key(worker, &id))
            .session(&mut *s)
            .run()?
        {
            if row.get_str("nonce").ok() == Some(nonce.as_str())
                && row.get_str("channel").ok() == Some(channel.as_str())
                && row.get_str("author").ok() == Some(grant.member.as_str())
            {
                nonces
                    .insert_one(doc! {
                        "_id": nonce_key(worker, &grant.member, &nonce),
                        "attachment": &id,
                        "hash": &hash,
                    })
                    .session(&mut *s)
                    .run()?;
                return Ok(Ok(
                    json!({"ok":true,"attachment":attachment_value(&row)?,"replay":true}),
                ));
            }
            return Ok(Err(Failure::Conflict));
        }
        let now = DateTime::now();
        let row = doc! {
            "_id": key(worker, &id),
            "channel": &channel,
            "nonce": &nonce,
            "author": &grant.member,
            "filename": &filename,
            "contentType": &content_type,
            "size": i64::try_from(bytes.len()).map_err(|_| super::corrupt())?,
            "sha256": &digest,
            "data": STANDARD.encode(&bytes),
            "createdAt": now,
            "revoked": false
        };
        collection.insert_one(row.clone()).session(&mut *s).run()?;
        nonces
            .insert_one(doc! {
                "_id": nonce_key(worker, &grant.member, &nonce),
                "attachment": &id,
                "hash": &hash,
            })
            .session(&mut *s)
            .run()?;
        Ok(Ok(
            json!({"ok":true,"attachment":attachment_value(&row)?,"replay":false}),
        ))
    })
}

pub(super) fn get(worker: &mut Worker<'_>, session: super::Digest, id: String) -> Reply {
    if !attachment_id(&id) {
        return Err(Failure::Invalid);
    }
    worker.authorized(session, |s, grant| {
        let collection = worker.store.db.collection::<Document>("attachments");
        let Some(row) = collection
            .find_one(key(worker, &id))
            .session(&mut *s)
            .run()?
        else {
            return Ok(Err(Failure::Denied));
        };
        if row.get_bool("revoked").map_err(|_| super::corrupt())? {
            return Ok(Err(Failure::Denied));
        }
        let channel = row.get_str("channel").map_err(|_| super::corrupt())?;
        channel_access(
            worker,
            s,
            grant,
            channel,
            intercord_storage::roles::Action::History,
        )?;
        Ok(Ok(json!({"ok":true,"attachment":attachment_value(&row)?})))
    })
}

fn attachment_value(row: &Document) -> super::MongoResult<serde_json::Value> {
    Ok(json!({
        "id": row.get_document("_id").map_err(|_| super::corrupt())?.get_str("attachment").map_err(|_| super::corrupt())?,
        "channelId": row.get_str("channel").map_err(|_| super::corrupt())?,
        "filename": row.get_str("filename").map_err(|_| super::corrupt())?,
        "contentType": row.get_str("contentType").map_err(|_| super::corrupt())?,
        "size": row.get_i64("size").map_err(|_| super::corrupt())?,
        "sha256": row.get_str("sha256").map_err(|_| super::corrupt())?,
        "data": row.get_str("data").map_err(|_| super::corrupt())?,
        "createdAt": row.get_datetime("createdAt").map_err(|_| super::corrupt())?.to_string()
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
        let created = DateTime::now();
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
            attachment_value(&row).unwrap(),
            json!({
                "id": &id,
                "channelId": "general",
                "filename": "hello.txt",
                "contentType": "text/plain",
                "size": 5,
                "sha256": &digest,
                "data": "aGVsbG8=",
                "createdAt": created.to_string()
            })
        );

        let mut missing = row.clone();
        missing.remove("sha256");
        assert!(attachment_value(&missing).is_err());

        let mut wrong_type = row;
        wrong_type.insert("size", "five");
        assert!(attachment_value(&wrong_type).is_err());
    }
}
