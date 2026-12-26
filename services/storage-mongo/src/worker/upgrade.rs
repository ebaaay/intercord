//! `intercord-mongo --upgrade`: changes to the rows of an existing community
//! that a new version needs.
//!
//! Each step that must happen only once leaves a row in `upgrades`, in the same
//! transaction as its change. The worker and `--check` refuse a community that
//! lacks such a row, so a skipped upgrade cannot go unnoticed, and reading never
//! changes anything. Running the command again is safe.
use super::{config, corrupt, rows, scope_from_env};
use crate::Store;
use intercord_storage::{admission::Scope, roles};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{ErrorKind, Result as MongoResult},
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
    sync::ClientSession,
};

const UPGRADES: &str = "upgrades";
/// `ATTACH_FILES` was granted wherever `SEND_MESSAGES` was, and every stored
/// file got a state.
const ATTACH_FILES: &str = "attach-files";
const NAMESPACE_EXISTS: i32 = 48;

/// Entry point for the operator. The gateway must be stopped, because an older
/// worker does not know the new fields.
pub fn run_upgrade() -> bool {
    let Some((origin, community)) = scope_from_env() else {
        return false;
    };
    let Some(client) = config::connect() else {
        return false;
    };
    let scope = Scope {
        origin: &origin,
        community_id: &community,
    };
    Store::new(&client, "intercord", scope).upgrade().is_ok()
}

impl Store<'_> {
    fn upgrade_key(&self, step: &str) -> Document {
        let mut key = rows::key(self.scope);
        key.insert("upgrade", step);
        key
    }

    pub(super) fn check_upgraded(&self, session: &mut ClientSession) -> MongoResult<()> {
        let key = self.upgrade_key(ATTACH_FILES);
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
                let key = self.upgrade_key(ATTACH_FILES);
                if self.read(session, UPGRADES, key.clone())?.is_some() {
                    return Ok(());
                }
                let current = self.roles(session)?;
                let mut next = current.clone();
                if roles::grant_attach_files(&mut next) {
                    self.replace_roles(session, &current, &next)?;
                }
                self.db
                    .collection::<Document>(UPGRADES)
                    .insert_one(doc! {"_id": key, "appliedAt": DateTime::now()})
                    .session(session)
                    .run()?;
                Ok(())
            })
    }
}
