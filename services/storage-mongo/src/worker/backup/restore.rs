//! A community that is being restored stays closed until all of it is there.
//!
//! The rows are too many for one transaction. So the first one written is a mark
//! in place of the join policy, which every worker reads and none accepts like
//! that. The policy itself takes its place as the very last step.
use crate::{rows, Store};
use mongodb::{error::Result as MongoResult, sync::ClientSession};

pub(in crate::worker) const POLICIES: &str = "policies";
/// The field of the mark. No policy has it.
pub(in crate::worker) const RESTORING: &str = "restoring";

impl Store<'_> {
    /// Whether a restore of this community has begun and not finished.
    pub(in crate::worker) fn restoring(&self, session: &mut ClientSession) -> MongoResult<bool> {
        let row = self.read(session, POLICIES, rows::key(self.scope))?;
        Ok(row.is_some_and(|row| row.contains_key(RESTORING)))
    }

    /// The same for `--check`, which knows already that something is wrong.
    pub(in crate::worker) fn unfinished(&self) -> bool {
        let session = self.client.start_session().run();
        session.is_ok_and(|mut session| self.restoring(&mut session).unwrap_or(false))
    }
}
