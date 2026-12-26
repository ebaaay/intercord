//! `intercord-mongo --upgrade`: changes to the rows of an existing community
//! that a new version needs.
//!
//! Each step that must happen only once leaves a row in `upgrades`, in the same
//! transaction as its change. The worker and `--check` refuse a community that
//! lacks such a row, so a skipped upgrade cannot go unnoticed, and reading never
//! changes anything. Running the command again is safe.
use super::{
    configured, corrupt,
    init::{report, Refusal},
    rows,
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

const UPGRADES: &str = "upgrades";
/// `ATTACH_FILES` was granted wherever `SEND_MESSAGES` was, and every stored
/// file got a state.
const ATTACH_FILES: &str = "attach-files";
const NAMESPACE_EXISTS: i32 = 48;

/// The row that marks every step as done, for a new community.
pub(super) fn finished(scope: Scope) -> (&'static str, Document) {
    (
        UPGRADES,
        doc! {"_id": key(scope, ATTACH_FILES), "appliedAt": DateTime::now()},
    )
}

fn key(scope: Scope, step: &str) -> Document {
    let mut key = rows::key(scope);
    key.insert("upgrade", step);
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
    match configured(|worker| worker.store.upgrade().is_ok()) {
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
        let key = key(self.scope, ATTACH_FILES);
        let row = self.read(session, UPGRADES, key)?.ok_or_else(corrupt)?;
        if row.len() != 2 || row.get_datetime("appliedAt").is_err() {
            return Err(corrupt());
        }
        Ok(())
    }

    fn upgrade(&self) -> MongoResult<()> {
        self.check_primary()?;
        match self.db.create_collection(UPGRADES).run() {
            Err(error) if !matches!(error.kind.as_ref(), ErrorKind::Command(command) if command.code == NAMESPACE_EXISTS) =>
            {
                return Err(error);
            }
            _ => {}
        }
        // Before the row that says it is done. It is also repeated after that,
        // which repairs files that an older worker stored after a rollback.
        self.backfill_attachment_states()?;
        self.grant_attach_files()?;
        self.ready().map(|_| ())
    }

    fn grant_attach_files(&self) -> MongoResult<()> {
        let mut session = self.client.start_session().run()?;
        session
            .start_transaction()
            .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
            .read_concern(ReadConcern::snapshot())
            .write_concern(WriteConcern::majority())
            .and_run(|session| {
                let key = key(self.scope, ATTACH_FILES);
                if self.read(session, UPGRADES, key)?.is_some() {
                    return Ok(());
                }
                let current = self.roles(session)?;
                let mut next = current.clone();
                if roles::grant_attach_files(&mut next) {
                    self.replace_roles(session, &current, &next)?;
                }
                let (upgrades, row) = finished(self.scope);
                self.db
                    .collection::<Document>(upgrades)
                    .insert_one(row)
                    .session(session)
                    .run()?;
                Ok(())
            })
    }
}
