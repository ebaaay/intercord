//! Uploads that no message uses, and files of deleted messages, leave the disk.
//!
//! In two steps, a day apart. First a file is set aside: its row gets `revoked`
//! and `removeAfter`, nobody can read or post it, and its bytes stay. Later the
//! bytes, the row and its receipt go. The day between them protects a backup
//! that read the rows first and copies the files afterwards.
//!
//! Deleting cannot be undone, so everything unclear stays: a file that a
//! message names, whatever its state says, a damaged row, a taken lock, a slow
//! database. Files without a row are never touched, because a newer or older
//! database beside the same directory would make them look unused.
use super::{
    attachment::{self, ATTACHED, OBJECT_STORAGE, PENDING},
    attachment_objects::AttachmentObjects,
    corrupt,
    dispatch::{upkeep, Feature, Host, PublicCommand},
    wire::request,
    ClientSession, Failure, MongoResult, Reply, Store,
};
use mongodb::{
    bson::{doc, DateTime, Document},
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
};
use serde::Deserialize;
use serde_json::json;
use std::time::{Duration, Instant};

const HOUR_MS: i64 = 3_600_000;
/// Between the two steps. A backup must finish copying files within it, unless
/// it holds the directory with `AttachmentObjects::hold`.
const REMOVAL_DELAY_MS: i64 = 24 * HOUR_MS;
/// The worker serves one request at a time, so a run must stay short.
const MAX_ROWS: i64 = 50;
const MAX_RUN: Duration = Duration::from_millis(1_000);
const MAX_QUERY: Duration = Duration::from_millis(1_000);

pub(super) const FEATURE: Feature = Feature {
    commands: &[upkeep::<CleanUp>()],
    collections: &[],
};

/// Sent by the gateway's timer. No route leads here.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CleanUp {}

request!(CleanUp, "clean_up", optional: [], example: {});

impl PublicCommand for CleanUp {
    fn run(self, host: &Host<'_>) -> Reply {
        let counts = host.clean_up().map_err(|_| Failure::Unavailable)?;
        Ok(
            json!({"ok":true, "setAside":counts.set_aside, "removed":counts.removed,
            "kept":counts.kept, "more":counts.more}),
        )
    }
}

/// Never names a file or a member.
#[derive(Default)]
pub(super) struct Counts {
    set_aside: u32,
    removed: u32,
    /// Due, but unclear or in use. Tried again later.
    kept: u32,
    more: bool,
}

enum Outcome {
    SetAside,
    Removed,
    Kept,
    /// Not due any more, so another worker or a member was faster.
    Changed,
}

/// What a transaction found about a file that is due.
enum Due {
    /// The last row with these bytes. They go before the row does.
    LastOf(String),
    RowRemoved,
    Kept,
    Changed,
}

/// The deletion of a message erases a file that was stored in its own row. The
/// rest of the row names no bytes, here or in the object directory.
fn is_empty(row: &Document) -> bool {
    !["data", "storage", "sha256"]
        .iter()
        .any(|field| row.contains_key(field))
}

impl Store<'_> {
    pub(super) fn clean_up(
        &self,
        objects: Option<&AttachmentObjects>,
        unused_hours: i64,
    ) -> MongoResult<Counts> {
        let started = Instant::now();
        let now = DateTime::now().timestamp_millis();
        let mut counts = Counts::default();
        let unused = doc! {"revoked": false, "removeAfter": null, "state": PENDING,
        "createdAt": {"$lt": DateTime::from_millis(now - unused_hours * HOUR_MS)}};
        // A deleted message withdraws its files without a time. They get one now.
        let withdrawn = doc! {"revoked": true, "removeAfter": null};
        let due = doc! {"revoked": true, "removeAfter": {"$lte": DateTime::from_millis(now)}};
        for (filter, removes) in [(unused, false), (withdrawn, false), (due, true)] {
            let rows = self.candidates(filter)?;
            counts.more |= rows.len() as i64 == MAX_ROWS;
            for key in rows {
                if started.elapsed() > MAX_RUN {
                    counts.more = true;
                    return Ok(counts);
                }
                // One file that fails must not stop the others.
                let outcome = if removes {
                    self.remove(&key, objects, now)
                } else {
                    self.set_aside(&key, now, unused_hours)
                }
                .unwrap_or(Outcome::Kept);
                match outcome {
                    Outcome::SetAside => counts.set_aside += 1,
                    Outcome::Removed => counts.removed += 1,
                    Outcome::Kept => counts.kept += 1,
                    Outcome::Changed => {}
                }
            }
        }
        Ok(counts)
    }

    fn candidates(&self, mut filter: Document) -> MongoResult<Vec<Document>> {
        filter.insert("_id.origin", self.scope.origin);
        filter.insert("_id.community", self.scope.community_id);
        self.db
            .collection::<Document>("attachments")
            .find(filter)
            .projection(doc! {"_id": 1})
            .limit(MAX_ROWS)
            .max_time(MAX_QUERY)
            .run()?
            .map(|row| {
                let row = row?;
                Ok(row.get_document("_id").map_err(|_| corrupt())?.clone())
            })
            .collect()
    }

    fn set_aside(&self, key: &Document, now: i64, unused_hours: i64) -> MongoResult<Outcome> {
        self.upkeep(|session| {
            // A post by an older worker does not write the file's row. The
            // fence orders this with it all the same.
            self.departure_fence(session)?;
            let Some(row) = self.read(session, "attachments", key.clone())? else {
                return Ok(Outcome::Changed);
            };
            let revoked = row.get_bool("revoked").map_err(|_| corrupt())?;
            if row.contains_key("removeAfter") {
                return Ok(Outcome::Changed);
            }
            if revoked && is_empty(&row) {
                self.remove_row(session, key, &row)?;
                return Ok(Outcome::Removed);
            }
            let attached = attachment::attached(&row)?;
            let created = row.get_datetime("createdAt").map_err(|_| corrupt())?;
            let expired = !attached && created.timestamp_millis() < now - unused_hours * HOUR_MS;
            if !revoked && !expired {
                return Ok(Outcome::Changed);
            }
            if self.is_posted(session, &row)? {
                return self.keep_posted(session, key, &row, now);
            }
            self.change(
                session,
                key,
                doc! {"$set": {"revoked": true,
                "removeAfter": DateTime::from_millis(now + REMOVAL_DELAY_MS)}},
            )?;
            Ok(Outcome::SetAside)
        })
    }

    fn remove(
        &self,
        key: &Document,
        objects: Option<&AttachmentObjects>,
        now: i64,
    ) -> MongoResult<Outcome> {
        // Uploads hold the directory until their transaction has ended. While
        // this is held, no upload can count on a file that is about to go.
        let held = match objects.map(AttachmentObjects::hold_alone).transpose() {
            Ok(Some(None)) | Err(_) => return Ok(Outcome::Kept),
            Ok(held) => held.flatten(),
        };
        let found = self.upkeep(|session| self.due(session, key, now, objects.is_some()))?;
        let digest = match found {
            Due::LastOf(digest) => digest,
            Due::RowRemoved => return Ok(Outcome::Removed),
            Due::Kept => return Ok(Outcome::Kept),
            Due::Changed => return Ok(Outcome::Changed),
        };
        let (Some(objects), Some(held)) = (objects, held) else {
            return Ok(Outcome::Kept);
        };
        // The file first. After a crash here the row still says what to do, and
        // the next run accepts that the file is gone.
        if objects.remove(&held, &digest).is_err() {
            return Ok(Outcome::Kept);
        }
        self.upkeep(|session| {
            let Some(row) = self.read(session, "attachments", key.clone())? else {
                return Ok(Outcome::Changed);
            };
            self.remove_row(session, key, &row)?;
            Ok(Outcome::Removed)
        })
    }

    fn due(
        &self,
        session: &mut ClientSession,
        key: &Document,
        now: i64,
        has_objects: bool,
    ) -> MongoResult<Due> {
        // An upload whose worker died may still have its transaction open. It
        // has written the fence, so this waits for it or ends it.
        self.departure_fence(session)?;
        let Some(row) = self.read(session, "attachments", key.clone())? else {
            return Ok(Due::Changed);
        };
        let due = match row.get("removeAfter") {
            None => false,
            Some(value) => value.as_datetime().ok_or_else(corrupt)?.timestamp_millis() <= now,
        };
        if !due || !row.get_bool("revoked").map_err(|_| corrupt())? {
            return Ok(Due::Changed);
        }
        if self.is_posted(session, &row)? {
            self.keep_posted(session, key, &row, now)?;
            return Ok(Due::Kept);
        }
        let digest = row.get_str("sha256").map_err(|_| corrupt())?;
        if row.contains_key("storage") {
            if row.get_str("storage") != Ok(OBJECT_STORAGE) || !has_objects {
                return Ok(Due::Kept);
            }
            if !self.shares_bytes(session, key, digest)? {
                return Ok(Due::LastOf(digest.to_owned()));
            }
        }
        self.remove_row(session, key, &row)?;
        Ok(Due::RowRemoved)
    }

    /// Whether a message shows this file. The state alone does not prove that
    /// none does: a worker from before states posts files without changing it.
    /// Anything that can refer to an upload in the future must be added here.
    fn is_posted(&self, session: &mut ClientSession, row: &Document) -> MongoResult<bool> {
        let id = row
            .get_document("_id")
            .and_then(|key| key.get_str("attachment"))
            .map_err(|_| corrupt())?;
        Ok(self
            .db
            .collection::<Document>("messages")
            .find_one(doc! {
                "_id.origin": self.scope.origin,
                "_id.community": self.scope.community_id,
                "_id.channel": row.get_str("channel").map_err(|_| corrupt())?,
                "author": row.get_str("author").map_err(|_| corrupt())?,
                "attachments.id": id
            })
            .projection(doc! {"_id": 1})
            .max_time(MAX_QUERY)
            .session(session)
            .run()?
            .is_some())
    }

    /// Whether another row, in any state, needs the same file on disk.
    fn shares_bytes(
        &self,
        session: &mut ClientSession,
        key: &Document,
        digest: &str,
    ) -> MongoResult<bool> {
        Ok(self
            .db
            .collection::<Document>("attachments")
            .find_one(doc! {
                "_id.origin": self.scope.origin,
                "_id.community": self.scope.community_id,
                "sha256": digest,
                "_id": {"$ne": key}
            })
            .projection(doc! {"_id": 1})
            .max_time(MAX_QUERY)
            .session(session)
            .run()?
            .is_some())
    }

    /// A message shows the file, so it stays. If only its state was missing, or
    /// this clean-up set it aside, its readers get it back. If someone else
    /// withdrew it, it stays withdrawn, and the next look is in a day.
    fn keep_posted(
        &self,
        session: &mut ClientSession,
        key: &Document,
        row: &Document,
        now: i64,
    ) -> MongoResult<Outcome> {
        let revoked = row.get_bool("revoked").map_err(|_| corrupt())?;
        let ours = !attachment::attached(row)? && (!revoked || row.contains_key("removeAfter"));
        let change = if ours {
            doc! {"$set": {"state": ATTACHED, "revoked": false}, "$unset": {"removeAfter": 1}}
        } else {
            // `attached` marks it as not ours from now on.
            doc! {"$set": {"state": ATTACHED,
            "removeAfter": DateTime::from_millis(now + REMOVAL_DELAY_MS)}}
        };
        self.change(session, key, change)?;
        Ok(Outcome::Kept)
    }

    fn change(
        &self,
        session: &mut ClientSession,
        key: &Document,
        change: Document,
    ) -> MongoResult<()> {
        super::changed(
            self.db
                .collection::<Document>("attachments")
                .update_one(doc! {"_id": key}, change)
                .session(session)
                .run()?,
        )
    }

    /// The row and its receipt go together, so that the same upload can be
    /// stored again as a new one. Without a nonce there is no receipt, because
    /// the deletion of a message erases both.
    fn remove_row(
        &self,
        session: &mut ClientSession,
        key: &Document,
        row: &Document,
    ) -> MongoResult<()> {
        self.subtract_usage(session, row)?;
        if row.contains_key("nonce") {
            let receipt = attachment::nonce_key(
                self,
                row.get_str("author").map_err(|_| corrupt())?,
                row.get_str("nonce").map_err(|_| corrupt())?,
            );
            let id = key.get_str("attachment").map_err(|_| corrupt())?;
            self.db
                .collection::<Document>("attachment_nonces")
                .delete_one(doc! {"_id": receipt, "attachment": id})
                .session(&mut *session)
                .run()?;
        }
        self.db
            .collection::<Document>("attachments")
            .delete_one(doc! {"_id": key})
            .session(session)
            .run()?;
        Ok(())
    }

    /// A transaction that acts for no member. The shared fence orders it with
    /// posts and uploads.
    fn upkeep<T>(
        &self,
        operation: impl Fn(&mut ClientSession) -> MongoResult<T>,
    ) -> MongoResult<T> {
        let mut session = self.client.start_session().run()?;
        session
            .start_transaction()
            .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
            .read_concern(ReadConcern::snapshot())
            .write_concern(WriteConcern::majority())
            .and_run(|session| operation(session))
    }
}
