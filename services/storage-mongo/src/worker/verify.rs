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
    backup::restore::POLICIES,
    configured,
    init::{code, owned_by, Refusal},
    schema::{collections, Collection, IndexState},
    upgrade::{Mismatch, UPGRADES},
};
use crate::{rows, Store};
use intercord_storage::admission::Scope;
use mongodb::{
    bson::{doc, Document, RawDocument, RawDocumentBuf},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use std::{
    ffi::OsString,
    io::Write,
    thread,
    time::{Duration, Instant},
};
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
    /// The files come last. They never change once a row names them, so they
    /// need no snapshot, and reading them does not use up its time.
    pub(super) fn verify(
        &self,
        objects: Option<&AttachmentObjects>,
        opening: Option<&RawDocument>,
        keep: impl FnMut(&Collection, &RawDocument) -> Result<(), Refusal>,
    ) -> Result<Survey<'_>, Refusal> {
        // Listed before the rows are read, or every upload during the check
        // would look like a file without a row.
        let listed = objects.map(AttachmentObjects::list);
        let mut survey = self.survey(opening, |_| true, keep)?;
        match objects.zip(listed) {
            None => survey.skip_files(),
            Some((objects, listed)) => {
                survey.read_files(|digest, size| Ok(objects.get(digest, size)))?;
                survey.note_strays(listed);
            }
        }
        Ok(survey)
    }

    /// Read the whole community at one moment and compare its rows. `keep` gets
    /// each one as it is stored, of the collections to `look` at. `opening` is for the end of a restore: the join
    /// policy that is about to replace the mark of the restore.
    pub(super) fn survey(
        &self,
        opening: Option<&RawDocument>,
        look: impl Fn(&Collection) -> bool,
        mut keep: impl FnMut(&Collection, &RawDocument) -> Result<(), Refusal>,
    ) -> Result<Survey<'_>, Refusal> {
        self.check_primary()?;
        let mut survey = Survey::new(self.layout);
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

        // Nobody else can write yet during a restore, however long this takes.
        let mut session = match opening {
            Some(_) => self.client.start_session().run()?,
            None => self.snapshot()?,
        };
        if opening.is_none() && self.restoring(&mut session)? {
            return Err(Refusal::Restoring);
        }
        // Rows of a newer version would all look like damage. A row that cannot
        // be read is reported below.
        if let Ok(Some(newer @ Mismatch::Newer)) = self.mismatch(&mut session) {
            return Err(Refusal::Mismatch(newer));
        }
        let started = Instant::now();
        for collection in collections().into_iter().filter(|known| look(known)) {
            // Raw, because the driver gives up on text that is not UTF-8.
            let rows = self.db.collection::<RawDocumentBuf>(collection.name);
            let mut cursor = rows
                .find(owned_by(self.scope))
                .session(&mut session)
                .run()
                .map_err(|error| self.unread(error, started, survey.rows()))?;
            while let Some(row) = cursor.next(&mut session) {
                let mut row = row.map_err(|error| self.unread(error, started, survey.rows()))?;
                if let Some(policy) = opening.filter(|_| collection.name == POLICIES) {
                    row = policy.to_raw_document_buf();
                }
                survey.read(collection, &row);
                keep(collection, &row)?;
            }
        }
        let unknown = self.unknown_collections(&mut session);
        for _ in 0..unknown.map_err(|error| self.unread(error, started, survey.rows()))? {
            survey.unknown_collection();
        }
        if survey.is_empty() {
            return Err(Refusal::NoCommunity);
        }
        survey.compare();
        Ok(survey)
    }

    /// How many collections that this version does not know can hold rows of this
    /// community.
    pub(super) fn unknown_collections(&self, session: &mut ClientSession) -> MongoResult<usize> {
        let mut found = 0;
        // Listed after a snapshot began, so that none that it holds is missed.
        let names = self.db.list_collection_names().run()?;
        for name in names.iter().filter(|name| {
            !name.starts_with("system.") && collections().iter().all(|known| known.name != *name)
        }) {
            let row = self
                .db
                .collection::<Document>(name)
                .find_one(maybe_owned_by(self.scope))
                .projection(doc! { "_id": 1 })
                .session(&mut *session)
                .run()?;
            found += usize::from(row.is_some());
        }
        Ok(found)
    }

    /// A session in which every read sees the database at the same moment. For a
    /// fraction of a second after MongoDB has started it has no such moment yet, so
    /// this waits for the first read. That read also decides the moment, unless
    /// `audit` is missing: then the next one does.
    pub(super) fn snapshot(&self) -> MongoResult<ClientSession> {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            let mut session = self.client.start_session().snapshot(true).run()?;
            let first = self.db.collection::<Document>("audit");
            let first = first.find_one(doc! { "_id": rows::key(self.scope) });
            match first.session(&mut session).run() {
                Err(error) if expired(&error) && Instant::now() < until => {
                    thread::sleep(Duration::from_millis(50));
                }
                Err(error) => return Err(error),
                Ok(_) => return Ok(session),
            }
        }
    }

    /// Why reading stopped after this many rows. If MongoDB no longer has the
    /// moment that the session reads, say how long it must keep it.
    fn unread(&self, error: Error, started: Instant, read: u64) -> Refusal {
        if !expired(&error) {
            return error.into();
        }
        let count = |collection: &Collection| {
            let rows = self.db.collection::<Document>(collection.name);
            rows.estimated_document_count().run().unwrap_or(0)
        };
        let all: u64 = collections().into_iter().map(count).sum();
        Refusal::TooSlow(window(started.elapsed().as_secs(), read, all))
    }
}

/// How many seconds MongoDB must keep the past: enough to read all rows at the
/// speed so far, with half as much again to spare. A few large files at the start
/// make that speed look far too low, so it is never more than four hours.
fn window(seconds: u64, read: u64, all: u64) -> u64 {
    let needed = seconds * all.max(read) / read.max(1) * 3 / 2;
    needed.clamp(600, 4 * 60 * 60).next_multiple_of(100)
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
            let survey =
                (worker.store).verify(worker.attachment_objects.as_ref(), None, |_, _| Ok(()))?;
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

#[cfg(test)]
mod tests {
    use super::window;

    #[test]
    fn the_suggested_window_is_enough_and_never_absurd() {
        assert_eq!(window(0, 0, 0), 600);
        assert_eq!(window(300, 1_000, 4_000), 1_800);
        // Three files took all the time, and a million small rows follow.
        assert_eq!(window(300, 3, 1_000_000), 14_400);
    }
}
