//! `intercord-mongo --verify`: check the data of one community, not only the
//! collections and indexes that `--check` looks at.
//!
//! Every row is read from one snapshot, so the community can stay in use. Each
//! row must be one the worker accepts, and rows that a transaction wrote
//! together must still be there together. Nothing is written, and nothing but
//! counts is printed. The checks themselves are in verify/survey.rs.
pub(super) mod survey;

use super::{
    attachment_objects::AttachmentObjects,
    configured,
    init::{code, owned_by, Refusal},
    schema::{collections, Collection, IndexState},
    upgrade::{Mismatch, UPGRADES},
};
use crate::Store;
use intercord_storage::admission::Scope;
use mongodb::{
    bson::{doc, Document, RawDocumentBuf},
    error::Error,
    sync::ClientSession,
};
use std::{ffi::OsString, io::Write, time::Instant};
use survey::Survey;

/// The answer to `--verify`, for scripts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Verdict {
    Sound = 0,
    Damaged = 1,
    /// Nothing can be said, because the check could not be completed.
    Unchecked = 2,
}

impl Store<'_> {
    /// Read the whole community at one moment and compare its rows. The files
    /// come last. They never change once a row names them, so they need no
    /// snapshot, and reading them does not use up its time.
    fn verify(&self, objects: Option<&AttachmentObjects>) -> Result<Survey<'_>, Refusal> {
        self.check_primary()?;
        let mut survey = Survey::new(self);
        let names = self.db.list_collection_names().run()?;
        for collection in collections() {
            if !names.iter().any(|name| name == collection.name) {
                // Without this one, the community counts as not upgraded.
                if collection.required && collection.name != UPGRADES {
                    survey.problem(collection.name, "the collection is missing");
                }
                continue;
            }
            for index in collection.indexes {
                match (self.index_state(collection.name, index)?, index.required) {
                    (IndexState::Accepted, _) => {}
                    (_, true) => {
                        survey.problem(collection.name, "a needed index is missing or wrong")
                    }
                    (_, false) => {
                        survey.note(collection.name, "an index that saves time is missing")
                    }
                }
            }
        }

        let mut session = self.snapshot()?;
        // Rows of a newer version would all look like damage. A row that cannot
        // be read is reported below.
        if let Ok(Some(newer @ Mismatch::Newer)) = self.mismatch(&mut session) {
            return Err(Refusal::Mismatch(newer));
        }
        let started = Instant::now();
        for collection in collections() {
            // Raw, because the driver gives up on text that is not UTF-8.
            let rows = self.db.collection::<RawDocumentBuf>(collection.name);
            let mut read = || {
                let mut cursor = rows
                    .find(owned_by(self.scope))
                    .session(&mut session)
                    .run()?;
                while let Some(row) = cursor.next(&mut session) {
                    survey.read(collection, &row?);
                }
                Ok(())
            };
            read().map_err(|error| self.unread(error, started, survey.rows()))?;
        }
        for name in names.iter().filter(|name| {
            !name.starts_with("system.") && collections().iter().all(|known| known.name != *name)
        }) {
            let row = self
                .db
                .collection::<Document>(name)
                .find_one(maybe_owned_by(self.scope))
                .projection(doc! { "_id": 1 })
                .session(&mut session)
                .run()
                .map_err(|error| self.unread(error, started, survey.rows()))?;
            if row.is_some() {
                survey.unknown_collection();
            }
        }
        if survey.is_empty() {
            return Err(Refusal::NoCommunity);
        }
        survey.compare();
        survey.read_files(objects);
        Ok(survey)
    }

    /// A session in which every read sees the database at the same moment.
    pub(super) fn snapshot(&self) -> Result<ClientSession, Refusal> {
        Ok(self.client.start_session().snapshot(true).run()?)
    }

    /// Why reading stopped after this many rows. If MongoDB no longer has the
    /// moment that the session reads, say how long it must keep it: enough to
    /// read everything at this speed, with half as much again to spare.
    fn unread(&self, error: Error, started: Instant, read: u64) -> Refusal {
        if !expired(&error) {
            return error.into();
        }
        let count = |collection: &Collection| {
            let rows = self.db.collection::<Document>(collection.name);
            rows.estimated_document_count().run().unwrap_or(0)
        };
        let all: u64 = collections().into_iter().map(count).sum();
        let seconds = started.elapsed().as_secs() * all.max(read) / read.max(1) * 3 / 2;
        Refusal::TooSlow(seconds.max(600).next_multiple_of(100))
    }
}

/// Rows that do not name another community. In a collection that this version
/// does not know, a row may name its community in another way than ours do.
fn maybe_owned_by(scope: Scope) -> Document {
    let other = |place: &str| {
        let (origin, community) = (format!("{place}.origin"), format!("{place}.community"));
        doc! {
            &origin: { "$type": "string" }, &community: { "$type": "string" },
            "$or": [
                { &origin: { "$ne": scope.origin } },
                { &community: { "$ne": scope.community_id } },
            ],
        }
    };
    doc! { "$nor": [other("_id"), other("_id.scope"), other("_id.member")] }
}

/// Whether MongoDB no longer has the moment that this session reads.
fn expired(error: &Error) -> bool {
    const SNAPSHOT_TOO_OLD: i32 = 239;
    const SNAPSHOT_UNAVAILABLE: i32 = 246;
    matches!(code(error), Some(SNAPSHOT_TOO_OLD | SNAPSHOT_UNAVAILABLE))
}

/// Entry point for the operator. Uses the worker's own configuration.
pub fn run_verify(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    mut errors: impl Write,
) -> Verdict {
    let run = || {
        if args.into_iter().next().is_some() {
            return Err(Refusal::Usage("--verify takes no arguments."));
        }
        configured(|worker| {
            let survey = worker.store.verify(worker.attachment_objects.as_ref())?;
            survey.report(&mut output).map_err(|_| Refusal::NoOutput)?;
            if survey.verdict() == Verdict::Unchecked {
                let _ = writeln!(errors, "The community was not checked completely.");
            }
            Ok(survey.verdict())
        })?
    };
    run().unwrap_or_else(|refusal: Refusal| {
        let _ = writeln!(errors, "{refusal}\nThe community was not checked.");
        Verdict::Unchecked
    })
}
