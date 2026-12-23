//! A private, synthetic checkpoint for these two test processes only. Never
//! expose it as a backup format or export real credentials or invite digests.

use super::{expected, member_key, replica, request, rows, DIGEST, OTHER_HOST};
use mongodb::{
    bson::{doc, oid::ObjectId, Document},
    error::Result,
    options::{ReadConcern, WriteConcern},
    sync::Client,
};
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
};

const LIMIT: usize = 64 * 1024;

fn encode(image: &Document) -> Vec<u8> {
    let mut bytes = Vec::new();
    image.to_writer(&mut bytes).unwrap();
    bytes
}

pub(super) fn capture(client: &Client, path: &Path, expires: i64, winner: &str) -> Result<()> {
    let source = replica::id(client)?;
    let mut session = client.start_session().run()?;
    let image = session
        .start_transaction()
        .read_concern(ReadConcern::snapshot())
        .write_concern(WriteConcern::majority())
        .and_run(|session| {
            let mut image = doc! {
                "version": 1, "source": source, "expires": expires, "winner": winner
            };
            // One snapshot, not a sequence of independent majority reads.
            for name in [
                "policies",
                "invites",
                "members",
                "audit",
                "ownership",
                "ownership_consents",
                "member_timeouts",
                "chat_counters",
                "messages",
                "nonces",
                "proofs",
                "community_settings",
                "role_config",
                "channel_tombstones",
            ] {
                let mut cursor = rows(client, name)
                    .find(doc! {})
                    .session(&mut *session)
                    .run()?;
                image.insert(
                    name,
                    cursor.iter(&mut *session).collect::<Result<Vec<_>>>()?,
                );
            }
            Ok(image)
        })?;
    // No file side effects inside the retryable transaction callback.
    let bytes = encode(&image);
    assert!(decode(&bytes).is_some(), "unexpected source fixture");
    File::create_new(path).unwrap().write_all(&bytes).unwrap();
    Ok(())
}

struct Checkpoint {
    source: ObjectId,
    expires: i64,
    winner: &'static str,
    collections: Vec<(&'static str, Vec<Document>)>,
}

fn decode(bytes: &[u8]) -> Option<Checkpoint> {
    if bytes.len() > LIMIT {
        return None;
    }
    let image = Document::from_reader(bytes).ok()?;
    if image.get_i32("version").ok()? != 1 || encode(&image) != bytes {
        return None;
    }
    let source = image.get_object_id("source").ok()?;
    let expires = image.get_i64("expires").ok()?;
    let winner = match image.get_str("winner").ok()? {
        "alice" => "alice",
        "bob" => "bob",
        _ => return None,
    };
    let mut collections = Vec::new();
    // Compare to the independent test oracle, but restore the captured rows.
    let oracle = expected(expires, Some(winner), true);
    if image.len() != 4 + oracle.len() {
        return None;
    }
    for (name, wanted) in oracle {
        let actual = image
            .get_array(name)
            .ok()?
            .iter()
            .map(|row| row.as_document().cloned())
            .collect::<Option<Vec<_>>>()?;
        if actual.len() != wanted.len() || !wanted.iter().all(|row| actual.contains(row)) {
            return None;
        }
        collections.push((name, actual));
    }
    Some(Checkpoint {
        source,
        expires,
        winner,
        collections,
    })
}

fn import(client: &Client, target: ObjectId, bytes: &[u8]) -> Result<Option<(i64, &'static str)>> {
    let Some(point) = decode(bytes) else {
        return Ok(None);
    };
    assert_ne!(target, point.source, "source replica set was reused");
    let db = client.database("intercord_test");
    let mut session = client.start_session().run()?;
    session
        .start_transaction()
        .write_concern(WriteConcern::majority())
        .and_run(|session| {
            for (name, records) in &point.collections {
                if records.is_empty() {
                    continue;
                }
                rows(client, name)
                    .insert_many(records)
                    .session(&mut *session)
                    .run()?;
            }
            Ok(())
        })?;
    // Empty collections have no rows to insert. Create them after the data
    // transaction commits so a failed restore cannot leave an empty schema
    // behind while its non-empty collections are still absent.
    for (name, records) in &point.collections {
        if records.is_empty() {
            db.create_collection(*name).run()?;
        }
    }
    Ok(Some((point.expires, point.winner)))
}

pub(super) fn restore(client: &Client, path: &Path) -> Result<(i64, &'static str)> {
    let target = replica::id(client)?;
    let db = client.database("intercord_test");
    assert!(db.list_collection_names().run()?.is_empty());
    let mut bytes = Vec::new();
    File::open(path)
        .unwrap()
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)
        .unwrap();
    assert!(!bytes.is_empty() && bytes.len() <= LIMIT);

    // Reject both a short file and valid BSON missing a committed audit event.
    assert!(import(client, target, &bytes[..bytes.len() - 1])?.is_none());
    let mut incomplete = Document::from_reader(&bytes[..]).unwrap();
    incomplete.get_array_mut("audit").unwrap().pop().unwrap();
    assert!(import(client, target, &encode(&incomplete))?.is_none());
    assert!(db.list_collection_names().run()?.is_empty());

    // Keep the BSON shape, balances and audit rows intact. The stored receipt
    // must still match Alice's original request on the host with a spare use.
    let mut altered = Document::from_reader(&bytes[..]).unwrap();
    let id = member_key(request(OTHER_HOST, "alice").member);
    let alice = altered
        .get_array_mut("members")
        .unwrap()
        .iter_mut()
        .filter_map(|row| row.as_document_mut())
        .find(|row| row.get_document("_id") == Ok(&id))
        .unwrap();
    let receipt = alice.get_document_mut("receipt").unwrap();
    let digest = receipt.get_binary_generic_mut("digest").unwrap();
    assert!(digest.as_slice() == DIGEST.0);
    digest[0] ^= 1;
    let altered = encode(&altered);
    assert_eq!(altered.len(), bytes.len());
    assert!(import(client, target, &altered)?.is_none());
    assert!(db.list_collection_names().run()?.is_empty());

    // Ownership is part of the checkpoint contract. A malformed owner row
    // must invalidate the complete restore instead of being imported as a
    // partially trusted membership snapshot.
    let mut malformed = Document::from_reader(&bytes[..]).unwrap();
    malformed
        .get_array_mut("ownership")
        .unwrap()
        .first_mut()
        .unwrap()
        .as_document_mut()
        .unwrap()
        .insert("generation", 0_i64);
    assert!(import(client, target, &encode(&malformed))?.is_none());
    assert!(db.list_collection_names().run()?.is_empty());

    Ok(import(client, target, &bytes)?.expect("valid checkpoint must restore"))
}
