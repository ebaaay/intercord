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
    init::{owned_by, Refusal},
    schema::{collections, IndexState},
};
use crate::Store;
use mongodb::{
    bson::{doc, Document},
    error::Error,
    sync::ClientSession,
};
use std::{ffi::OsString, io::Write};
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
                if collection.required {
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
        for collection in collections() {
            self.scan(&mut session, collection.name, |row| {
                survey.read(collection, row);
                Ok(())
            })?;
        }
        for name in names.iter().filter(|name| {
            !name.starts_with("system.") && collections().iter().all(|known| known.name != *name)
        }) {
            let row = self
                .db
                .collection::<Document>(name)
                .find_one(owned_by(self.scope))
                .projection(doc! { "_id": 1 })
                .session(&mut session)
                .run()?;
            if row.is_some() {
                survey.unknown_collection();
            }
        }
        if survey.is_empty() {
            return Err(Refusal::NoCommunity);
        }
        survey.compare();
        survey.read_files(objects).map_err(|_| Refusal::Files)?;
        Ok(survey)
    }

    /// A session in which every read sees the database at the same moment.
    pub(super) fn snapshot(&self) -> Result<ClientSession, Refusal> {
        Ok(self.client.start_session().snapshot(true).run()?)
    }

    /// Hand over every row of this community in one collection.
    pub(super) fn scan(
        &self,
        session: &mut ClientSession,
        collection: &str,
        mut row: impl FnMut(&Document) -> Result<(), Refusal>,
    ) -> Result<(), Refusal> {
        let mut cursor = self
            .db
            .collection::<Document>(collection)
            .find(owned_by(self.scope))
            .session(&mut *session)
            .run()?;
        while let Some(found) = cursor.next(session) {
            row(&found.map_err(expired)?)?;
        }
        Ok(())
    }
}

/// MongoDB keeps the past for a limited time, 300 seconds by default.
fn expired(error: Error) -> Refusal {
    match Refusal::from(error) {
        Refusal::Unavailable => Refusal::Interrupted,
        refusal => refusal,
    }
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
            survey
                .report(&mut output)
                .map_err(|_| Refusal::Unavailable)?;
            Ok(if survey.sound() {
                Verdict::Sound
            } else {
                Verdict::Damaged
            })
        })?
    };
    run().unwrap_or_else(|refusal: Refusal| {
        let _ = writeln!(errors, "{refusal}\nThe community was not checked.");
        Verdict::Unchecked
    })
}
