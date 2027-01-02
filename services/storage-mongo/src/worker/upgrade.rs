//! `intercord-mongo --upgrade`: changes to an existing community that a new
//! version needs.
//!
//! Each step leaves a row in `upgrades`, in the same transaction as the part of
//! it that must happen only once. The worker and `--check` refuse a community
//! that lacks such a row, so a skipped upgrade cannot go unnoticed, and reading
//! never changes anything. Running the command again is safe.
use super::{
    backup::restore::RESTORING,
    configured, corrupt,
    dispatch::Feature,
    init::{report, Refusal},
    mentions::{self, MENTIONS},
    rows,
    schema::{collection, collections, IndexState},
    search_index::{SEARCH, STEP as MESSAGE_SEARCH},
    sign_ins::{self, SIGN_INS},
    stages,
    text_threads::SOURCES,
    thread_archive,
    thread_members::{self, MEMBERS},
    verify::survey::read,
};
use crate::{Store, StoreError};
use intercord_storage::{admission::Scope, roles};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{Error, ErrorKind, Result as MongoResult, UNKNOWN_TRANSACTION_COMMIT_RESULT},
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
    sync::ClientSession,
};
use std::{ffi::OsString, fmt, io::Write};

pub(super) const UPGRADES: &str = "upgrades";
const UNAUTHORIZED: i32 = 13;
const NAMESPACE_EXISTS: i32 = 48;

/// Which stored data this worker understands. Add one when a step leads to
/// rows that earlier workers would refuse, misread or overwrite, and name the
/// new number in that step.
///
/// 2 knows stage channels.
pub(super) const WORKER: i32 = 2;

pub(super) const FEATURE: Feature = Feature {
    commands: &[],
    collections: &[collection(UPGRADES, read::upgrades)],
};

/// One change that existing communities need. New communities start with every
/// step finished, so `--init` must create what the steps lead to.
struct Step {
    /// Stored in the step's row. Never change it or use it again.
    name: &'static str,
    /// Whether the worker refuses a community without it. Otherwise `--check` and
    /// `--verify` pass and recommend `--upgrade`.
    required: bool,
    /// The oldest worker, by its `WORKER`, that may still run after this step.
    oldest_worker: i32,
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
    // file gets a state. Older workers ignore both.
    Step {
        name: "attach-files",
        required: true,
        oldest_worker: 1,
        collections: &[],
        repeat: |store| store.backfill_attachment_states(),
        once: |store, session| store.grant_to_senders(session, roles::ATTACH_FILES),
    },
    // Workers keep the rows of new messages from the start, with or without it.
    Step {
        name: MESSAGE_SEARCH,
        required: false,
        oldest_worker: 1,
        collections: &[SEARCH],
        repeat: |store| store.fill_search(),
        once: |_, _| Ok(()),
    },
    Step {
        name: "text-threads",
        required: false,
        oldest_worker: 1,
        collections: &[SOURCES, "forum_threads"],
        repeat: |_| Ok(()),
        once: |_, _| Ok(()),
    },
    // Older messages mention nobody, because nothing says who could be meant.
    Step {
        name: mentions::STEP,
        required: false,
        oldest_worker: 1,
        collections: &[MENTIONS],
        repeat: |_| Ok(()),
        once: |_, _| Ok(()),
    },
    Step {
        name: thread_members::STEP,
        required: false,
        oldest_worker: 1,
        collections: &[MEMBERS],
        repeat: |_| Ok(()),
        once: |_, _| Ok(()),
    },
    // Threads that start from now on close by themselves. Older workers refuse the
    // rows of these, and serve everything else. Its index is made here,
    // because `collections` would also replace a lost `forum_threads`.
    Step {
        name: thread_archive::STEP,
        required: false,
        oldest_worker: 1,
        collections: &[],
        repeat: |store| store.create_missing("forum_threads"),
        once: |_, _| Ok(()),
    },
    // Without the collection, sign-ins end with the worker. Older workers leave
    // it alone: they neither know these sign-ins nor end them.
    Step {
        name: sign_ins::STEP,
        required: false,
        oldest_worker: 1,
        collections: &[SIGN_INS],
        repeat: |_| Ok(()),
        once: |_, _| Ok(()),
    },
    // `EMBED_LINKS` is granted wherever `SEND_MESSAGES` is. Without it, links stay
    // without a card. Older workers ignore the permission.
    Step {
        name: "embed-links",
        required: false,
        oldest_worker: 1,
        collections: &[],
        repeat: |_| Ok(()),
        once: |store, session| store.grant_to_senders(session, roles::EMBED_LINKS),
    },
    // From then on, somebody may create a channel of the type `stage`. An older
    // worker calls the whole community damaged then, so it must not run at all.
    // `REQUEST_TO_SPEAK` is granted wherever `CONNECT` is.
    Step {
        name: stages::STEP,
        required: false,
        oldest_worker: 2,
        collections: &[],
        repeat: |_| Ok(()),
        once: |store, session| store.grant_beside(session, roles::CONNECT, roles::REQUEST_TO_SPEAK),
    },
];

/// The rows that mark every step as done, for a new community.
pub(super) fn finished(scope: Scope) -> Vec<Document> {
    STEPS.iter().map(|step| row(scope, step)).collect()
}

/// Later versions may add fields. `oldestWorker` keeps its name and meaning in
/// all of them, because earlier workers read it.
fn row(scope: Scope, step: &Step) -> Document {
    doc! {"_id": key(scope, step.name), "oldestWorker": step.oldest_worker,
    "appliedAt": DateTime::now()}
}

/// The name of a step and the oldest worker that may still run after it.
pub(super) fn finished_step(row: &Document) -> MongoResult<(String, i32)> {
    let oldest = row.get_i32("oldestWorker").map_err(|_| corrupt())?;
    let key = row.get_document("_id").map_err(|_| corrupt())?;
    let name = key.get_str("upgrade").map_err(|_| corrupt())?;
    Ok((name.to_owned(), oldest))
}

/// Whether these are all the steps that this worker cannot do without.
pub(super) fn complete(finished: &[String]) -> bool {
    STEPS
        .iter()
        .filter(|step| step.required)
        .all(|step| finished.iter().any(|name| name == step.name))
}

fn key(scope: Scope, step: &str) -> Document {
    let mut key = rows::key(scope);
    key.insert("upgrade", step);
    key
}

/// Why this worker cannot serve a community that exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mismatch {
    /// The community lacks a step that this worker needs.
    Older,
    /// A newer version has upgraded it beyond what this worker understands.
    Newer,
}

impl fmt::Display for Mismatch {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Older => {
                "This community needs an upgrade. Stop the gateway, take a backup, then run \
                 `intercord-mongo --upgrade`."
            }
            Self::Newer => {
                "A newer version has upgraded this community, and this version cannot read it. \
                 Run the newer version, or restore a backup from before that upgrade."
            }
        })
    }
}

/// Why `--upgrade` stopped. Never holds a driver error, because those can
/// contain key material.
enum Stop {
    Mismatch(Mismatch),
    NoCommunity,
    Restoring,
    /// The community exists, but its roles and channels do not.
    NoRoles,
    /// The named collection is missing or lacks an index.
    Unfit(&'static str),
    Malformed,
    Unauthorized,
    Unavailable,
    /// The answer to a commit was lost.
    Unknown,
    /// Every step is saved, but the final check failed.
    Unchecked,
}

impl fmt::Display for Stop {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Mismatch(mismatch) => mismatch.fmt(out),
            Self::NoCommunity => write!(
                out,
                "This database has no such community. Check INTERCORD_ORIGIN and \
                 INTERCORD_COMMUNITY_ID. Nothing was changed."
            ),
            Self::Restoring => Refusal::Restoring.fmt(out),
            Self::NoRoles => write!(
                out,
                "The row of this community in the collection role_config is missing. It holds the \
                 roles and channels, and nothing can make it anew. If this database was restored, \
                 the restore is incomplete. Restore a backup that has the row. Nothing was changed."
            ),
            Self::Unfit(name) => write!(
                out,
                "The collection {name} is missing or lacks an index. If this database was \
                 restored, the restore is incomplete. Otherwise see the README for what to create. \
                 No stored data was changed."
            ),
            Self::Malformed => write!(
                out,
                "The upgrade stopped at a stored row that is not valid. Restore a backup, or repair \
                 the row and run --upgrade again."
            ),
            Self::Unauthorized => write!(
                out,
                "The database user lacks a right that this command needs. Correct that and run \
                 --upgrade again."
            ),
            Self::Unavailable => write!(
                out,
                "MongoDB is not available as a writable primary of the replica set intercord, or a \
                 request failed. It is safe to run --upgrade again."
            ),
            Self::Unknown => write!(
                out,
                "The connection was lost while saving, so a step may or may not be done. Run \
                 --upgrade again. It never repeats a finished step."
            ),
            Self::Unchecked => write!(
                out,
                "The upgrade is saved, but the final check failed. Run --check when MongoDB is \
                 available."
            ),
        }
    }
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        if error.contains_label(UNKNOWN_TRANSACTION_COMMIT_RESULT) {
            return Self::Unknown;
        }
        if error.get_custom::<StoreError>() == Some(&StoreError::Corrupt) {
            return Self::Malformed;
        }
        match error.kind.as_ref() {
            ErrorKind::Command(command) if command.code == UNAUTHORIZED => Self::Unauthorized,
            _ => Self::Unavailable,
        }
    }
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
    let stop = match configured(|host| host.store.upgrade(&mut output)) {
        Err(problem) => return report(Err(Refusal::from(problem)), errors),
        Ok(Ok(())) => return writeln!(output, "The database is ready for this version.").is_ok(),
        Ok(Err(stop)) => stop,
    };
    let _ = writeln!(errors, "{stop}");
    false
}

impl Store<'_> {
    /// Every row counts, also those of steps that only a newer version knows.
    pub(super) fn mismatch(&self, session: &mut ClientSession) -> MongoResult<Option<Mismatch>> {
        let mut finished = Vec::new();
        let mut cursor = self
            .db
            .collection::<Document>(UPGRADES)
            .find(rows::of_community(self.scope))
            .session(&mut *session)
            .run()?;
        for row in cursor.iter(session) {
            let row = row?;
            let (name, oldest) = finished_step(&row)?;
            if oldest > WORKER {
                return Ok(Some(Mismatch::Newer));
            }
            finished.push(name);
        }
        Ok((!complete(&finished)).then_some(Mismatch::Older))
    }

    pub(super) fn check_upgraded(&self, session: &mut ClientSession) -> MongoResult<()> {
        match self.mismatch(session)? {
            None => Ok(()),
            Some(_) => Err(corrupt()),
        }
    }

    /// Whether an upgrade explains why the community is not ready. Nothing if
    /// the community does not exist or something else is wrong.
    pub(super) fn upgrade_mismatch(&self) -> Option<Mismatch> {
        let mut session = self.client.start_session().run().ok()?;
        self.exists(&mut session).ok()?.then_some(())?;
        self.mismatch(&mut session).ok()?
    }

    fn exists(&self, session: &mut ClientSession) -> MongoResult<bool> {
        let row = self.read(session, "policies", rows::key(self.scope))?;
        // What a restore has not finished cannot be upgraded.
        Ok(row.is_some_and(|row| !row.contains_key(RESTORING)))
    }

    pub(super) fn has_step(&self, session: &mut ClientSession, step: &str) -> MongoResult<bool> {
        let row = self.read(session, UPGRADES, key(self.scope, step))?;
        Ok(row.is_some())
    }

    /// For a step whose repeated part found something to do. It counts as open
    /// until the run has finished.
    pub(super) fn forget_step(&self, session: &mut ClientSession, step: &str) -> MongoResult<()> {
        self.db
            .collection::<Document>(UPGRADES)
            .delete_one(doc! {"_id": key(self.scope, step)})
            .session(session)
            .run()?;
        Ok(())
    }

    fn upgrade(&self, output: &mut impl Write) -> Result<(), Stop> {
        self.check_primary()?;
        let mut session = self.client.start_session().run()?;
        if self.restoring(&mut session)? {
            return Err(Stop::Restoring);
        }
        if !self.exists(&mut session)? {
            return Err(Stop::NoCommunity);
        }
        if self.mismatch(&mut session)? == Some(Mismatch::Newer) {
            return Err(Stop::Mismatch(Mismatch::Newer));
        }
        // Everything that can be refused comes before the first changed row.
        let roles = self.read(&mut session, "role_config", rows::key(self.scope))?;
        if roles.is_none() {
            return Err(Stop::NoRoles);
        }
        self.create_missing(UPGRADES)?;
        for step in STEPS {
            if !self.has_step(&mut session, step.name)? {
                for name in step.collections {
                    self.create_missing(name)?;
                }
            }
        }
        if let Some(name) = self.unfit()? {
            return Err(Stop::Unfit(name));
        }
        let _ = writeln!(
            output,
            "Upgrading. This can take minutes when many messages or files are stored."
        );
        for step in STEPS {
            // Before the row that says it is done.
            (step.repeat)(self)?;
            self.in_transaction(&mut session, |session| {
                if self.has_step(session, step.name)? {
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
        self.ready().map(|_| ()).map_err(|_| Stop::Unchecked)
    }

    pub(super) fn in_transaction<T>(
        &self,
        session: &mut ClientSession,
        run: impl FnMut(&mut ClientSession) -> MongoResult<T>,
    ) -> MongoResult<T> {
        session
            .start_transaction()
            .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
            .read_concern(ReadConcern::snapshot())
            .write_concern(WriteConcern::majority())
            .and_run(run)
    }

    /// Create a listed collection, or the indexes that it lacks. A wrong index
    /// stays as it is, and the check at the end judges it.
    pub(super) fn create_missing(&self, name: &str) -> MongoResult<()> {
        let entry = collections()
            .into_iter()
            .find(|entry| entry.name == name)
            .ok_or_else(corrupt)?;
        if let Err(error) = self.db.create_collection(name).run() {
            match error.kind.as_ref() {
                ErrorKind::Command(command) if command.code == NAMESPACE_EXISTS => {}
                _ => return Err(error),
            }
        }
        for index in entry.indexes {
            // Asking for one that exists would need a right all the same.
            if self.index_state(name, index)? == IndexState::Missing {
                self.db
                    .collection::<Document>(name)
                    .create_index(index.model())
                    .run()?;
            }
        }
        Ok(())
    }

    fn grant_to_senders(&self, session: &mut ClientSession, permission: u64) -> MongoResult<()> {
        self.grant_beside(session, roles::SEND_MESSAGES, permission)
    }

    fn grant_beside(
        &self,
        session: &mut ClientSession,
        beside: u64,
        permission: u64,
    ) -> MongoResult<()> {
        let current = self.roles(session)?;
        let mut next = current.clone();
        if roles::grant_beside(&mut next, beside, permission) {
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
            assert!(
                (1..=WORKER).contains(&step.oldest_worker),
                "this worker cannot run after its own step {}",
                step.name
            );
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
            assert_eq!(row.get_i32("oldestWorker"), Ok(step.oldest_worker));
        }
    }
}
