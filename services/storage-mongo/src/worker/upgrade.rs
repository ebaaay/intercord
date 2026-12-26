//! `intercord-mongo --upgrade`: changes to an existing community that a new
//! version needs.
//!
//! Each step leaves a row in `upgrades`, in the same transaction as the part of
//! it that must happen only once. The worker and `--check` refuse a community
//! that lacks such a row, so a skipped upgrade cannot go unnoticed, and reading
//! never changes anything. Running the command again is safe.
use super::{
    configured, corrupt,
    dispatch::Feature,
    init::{report, Refusal},
    rows,
    schema::{collection, collections},
};
use crate::Store;
use intercord_storage::{admission::Scope, roles};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{ErrorKind, Result as MongoResult},
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
    sync::ClientSession,
};
use std::{ffi::OsString, io::Write};

pub(super) const UPGRADES: &str = "upgrades";
const NAMESPACE_EXISTS: i32 = 48;

pub(super) const FEATURE: Feature = Feature {
    commands: &[],
    collections: &[collection(UPGRADES)],
};

/// One change that existing communities need. New communities start with every
/// step finished, so `--init` must create what the steps lead to.
struct Step {
    /// Stored in the step's row. Never change it or use it again.
    name: &'static str,
    /// Collections from the features' lists that this step introduces. They are
    /// created with their indexes until the step has finished. After that, a
    /// missing one is an error, because an incomplete restore looks the same.
    collections: &'static [&'static str],
    /// Work that is safe to interrupt and to repeat. Every run does it again,
    /// outside of a transaction, so it may take long.
    repeat: fn(&Store<'_>) -> MongoResult<()>,
    /// Work that must happen only once, in one transaction with the step's row.
    once: fn(&Store<'_>, &mut ClientSession) -> MongoResult<()>,
}

/// In the order in which they run. Add new steps at the end.
const STEPS: &[Step] = &[
    // `ATTACH_FILES` is granted wherever `SEND_MESSAGES` is, and every stored
    // file gets a state.
    Step {
        name: "attach-files",
        collections: &[],
        repeat: |store| store.backfill_attachment_states(),
        once: |store, session| store.grant_attach_files(session),
    },
];

/// The rows that mark every step as done, for a new community.
pub(super) fn finished(scope: Scope) -> Vec<Document> {
    STEPS.iter().map(|step| row(scope, step)).collect()
}

fn row(scope: Scope, step: &Step) -> Document {
    doc! {"_id": key(scope, step), "appliedAt": DateTime::now()}
}

fn key(scope: Scope, step: &Step) -> Document {
    let mut key = rows::key(scope);
    key.insert("upgrade", step.name);
    key
}

/// Entry point for the operator. The gateway must be stopped, because an older
/// worker does not know the new fields.
pub fn run_upgrade(
    mut args: impl Iterator<Item = OsString>,
    mut output: impl Write,
    mut errors: impl Write,
) -> bool {
    if args.next().is_some() {
        let _ = writeln!(errors, "Usage: intercord-mongo --upgrade");
        return false;
    }
    match configured(|host| host.store.upgrade().is_ok()) {
        Err(problem) => report(Err(Refusal::from(problem)), errors),
        Ok(true) => writeln!(output, "The database is ready for this version.").is_ok(),
        Ok(false) => {
            // The cause can hold key material, so name only what to check.
            let _ = writeln!(
                errors,
                "The upgrade did not finish. Check that MongoDB is running, that this community \
                 exists and that the database has the collections and indexes in the README. Then \
                 run --upgrade again."
            );
            false
        }
    }
}

impl Store<'_> {
    pub(super) fn check_upgraded(&self, session: &mut ClientSession) -> MongoResult<()> {
        for step in STEPS {
            if !self.is_finished(session, step)? {
                return Err(corrupt());
            }
        }
        Ok(())
    }

    fn is_finished(&self, session: &mut ClientSession, step: &Step) -> MongoResult<bool> {
        let Some(row) = self.read(session, UPGRADES, key(self.scope, step))? else {
            return Ok(false);
        };
        if row.len() != 2 || row.get_datetime("appliedAt").is_err() {
            return Err(corrupt());
        }
        Ok(true)
    }

    fn upgrade(&self) -> MongoResult<()> {
        self.check_primary()?;
        self.create_missing(UPGRADES)?;
        for step in STEPS {
            let mut session = self.client.start_session().run()?;
            if !self.is_finished(&mut session, step)? {
                for name in step.collections {
                    self.create_missing(name)?;
                }
            }
            // Before the row that says it is done.
            (step.repeat)(self)?;
            session
                .start_transaction()
                .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
                .read_concern(ReadConcern::snapshot())
                .write_concern(WriteConcern::majority())
                .and_run(|session| {
                    if self.is_finished(session, step)? {
                        return Ok(());
                    }
                    (step.once)(self, session)?;
                    self.db
                        .collection::<Document>(UPGRADES)
                        .insert_one(row(self.scope, step))
                        .session(session)
                        .run()?;
                    Ok(())
                })?;
        }
        self.ready().map(|_| ())
    }

    /// Create a listed collection with its indexes. One that exists stays as it
    /// is, and the check at the end judges it.
    fn create_missing(&self, name: &str) -> MongoResult<()> {
        let entry = collections()
            .into_iter()
            .find(|entry| entry.name == name)
            .ok_or_else(corrupt)?;
        if let Err(error) = self.db.create_collection(name).run() {
            return match error.kind.as_ref() {
                ErrorKind::Command(command) if command.code == NAMESPACE_EXISTS => Ok(()),
                _ => Err(error),
            };
        }
        for index in entry.indexes {
            self.db
                .collection::<Document>(name)
                .create_index(index.model())
                .run()?;
        }
        Ok(())
    }

    fn grant_attach_files(&self, session: &mut ClientSession) -> MongoResult<()> {
        let current = self.roles(session)?;
        let mut next = current.clone();
        if roles::grant_attach_files(&mut next) {
            self.replace_roles(session, &current, &next)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn steps_have_their_own_names_and_listed_collections() {
        let mut names = HashSet::new();
        for step in STEPS {
            assert!(names.insert(step.name), "{} is used twice", step.name);
            for name in step.collections {
                assert!(
                    collections().iter().any(|entry| entry.name == *name),
                    "no feature lists {name}"
                );
            }
        }
    }

    #[test]
    fn a_new_community_has_one_row_for_each_step() {
        let scope = Scope {
            origin: "https://intercord.test",
            community_id: "community",
        };
        let rows = finished(scope);
        assert_eq!(rows.len(), STEPS.len());
        for (row, step) in rows.iter().zip(STEPS) {
            let id = row.get_document("_id").unwrap();
            assert_eq!(id.get_str("upgrade"), Ok(step.name));
            assert_eq!(id.get_str("community"), Ok("community"));
        }
    }
}
