//! Where the live sign-ins are: in this process only, so a restart ends them all.
//! The rules are in grants.rs.
use super::{
    grants::{Grant, Grants, Key, Presented, Renewal},
    rate_limited,
    wire::Digest,
    Failure, Reply,
};
use crate::Store;
use std::sync::Mutex;

#[derive(Default)]
pub(super) struct SignIns {
    memory: Mutex<Grants>,
}

impl SignIns {
    /// Whether a new sign-in can begin with this bearer. Ends nothing yet.
    pub(super) fn accepts(
        &self,
        _: &Store<'_>,
        bearer: &Key,
        member: &str,
    ) -> Result<bool, Failure> {
        Ok(self.memory.lock().unwrap().accepts(bearer, member))
    }

    pub(super) fn insert(
        &self,
        _: &Store<'_>,
        bearer: Key,
        member: String,
        discord_id: Option<String>,
        revision: i64,
    ) -> Result<Grant, Failure> {
        let mut grants = self.memory.lock().unwrap();
        let grant = grants.insert(bearer, member, discord_id, revision);
        grant.cloned().ok_or(Failure::Denied)
    }

    /// The live sign-in that this key stands for. Its copy can be out of date by
    /// the time it is used, but every command asks for the member again.
    pub(super) fn presented(&self, store: &Store<'_>, key: &Key) -> Result<Grant, Failure> {
        let found = self.look(store, key, |grants| match grants.present(key) {
            Presented::Live(grant) => Some(Ok(grant.clone())),
            Presented::Reused => None,
            Presented::Unknown => Some(Err(Failure::Unauthorized)),
        })?;
        match found {
            Some(answer) => answer,
            // Only a renewal tells the gateway more than this.
            None => Err(match self.reused(store, key) {
                Failure::Reused => Failure::Unauthorized,
                unsaved => unsaved,
            }),
        }
    }

    /// The sign-in that this renewal is about, so that the database can confirm
    /// its member first. `renewed` then decides.
    pub(super) fn renewing(
        &self,
        store: &Store<'_>,
        key: &Key,
        next: &Key,
    ) -> Result<Grant, Failure> {
        let found = self.look(store, key, |grants| match grants.renewal(key, next) {
            Renewal::Replace(grant)
            | Renewal::Repeat(grant)
            | Renewal::InUse(grant)
            | Renewal::TooSoon(grant, _) => Some(Ok(grant.clone())),
            Renewal::Reused => None,
            Renewal::Unknown => Some(Err(Failure::Unauthorized)),
        })?;
        found.unwrap_or_else(|| Err(self.reused(store, key)))
    }

    /// Ask the sign-ins that have to do with this key.
    fn look<T>(
        &self,
        _: &Store<'_>,
        _: &Key,
        ask: impl FnOnce(&Grants) -> T,
    ) -> Result<T, Failure> {
        Ok(ask(&self.memory.lock().unwrap()))
    }

    /// Replace a bearer that is in memory. The database has confirmed the member.
    pub(super) fn renewed(&self, key: &Key, next: Key) -> Reply {
        let mut grants = self.memory.lock().unwrap();
        let decided = decide(&mut grants, key, next);
        if matches!(decided, Err(Failure::Reused)) {
            grants.end(key);
        }
        decided
    }

    /// Two parties hold this bearer. End the sign-in for both. `Reused` only if
    /// that is certain.
    pub(super) fn reused(&self, store: &Store<'_>, key: &Key) -> Failure {
        self.end(store, key).err().unwrap_or(Failure::Reused)
    }

    /// End the whole sign-in that this bearer belongs to, and say whether there
    /// was one.
    pub(super) fn end(&self, _: &Store<'_>, key: &Key) -> Result<bool, Failure> {
        Ok(self.memory.lock().unwrap().end(key))
    }

    /// The live sign-ins that these keys stand for, each in its place. Only the
    /// database knows whether their members are still active.
    pub(super) fn live(
        &self,
        _: &Store<'_>,
        keys: &[Digest],
    ) -> Result<Vec<Option<Grant>>, Failure> {
        Ok(live(&self.memory.lock().unwrap(), keys))
    }

    pub(super) fn end_generation(&self, member: &str, generation: i64) {
        let mut grants = self.memory.lock().unwrap();
        grants.retain(|grant| grant.member != member || grant.revision != generation);
    }

    #[cfg(test)]
    pub(super) fn memory(&self) -> std::sync::MutexGuard<'_, Grants> {
        self.memory.lock().unwrap()
    }
}

/// What a renewal means now, in one step with the change.
fn decide(grants: &mut Grants, key: &Key, next: Key) -> Reply {
    match grants.renewal(key, &next) {
        Renewal::Replace(_) => {}
        Renewal::Repeat(grant) => return Ok(grant.identified()),
        Renewal::InUse(_) => return Err(Failure::Invalid),
        Renewal::TooSoon(_, wait_ms) => return Err(rate_limited(wait_ms)),
        Renewal::Reused => return Err(Failure::Reused),
        Renewal::Unknown => return Err(Failure::Unauthorized),
    }
    let renewed = grants.replace(key, next);
    Ok(renewed.ok_or(Failure::Unauthorized)?.identified())
}

fn live(grants: &Grants, keys: &[Digest]) -> Vec<Option<Grant>> {
    keys.iter()
        .map(|key| match grants.present(&key.0) {
            Presented::Live(grant) if grant.deadline.live() => Some(grant.clone()),
            _ => None,
        })
        .collect()
}
