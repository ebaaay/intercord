//! Sessions: sign-in with a proof, the grants it creates and the check that
//! every command makes against durable state. Grants live only in memory.
use super::{
    denied, now, pairwise, rows, wire::Digest, Failure, Reply, Worker, MAX_GENERATION, MAX_MEMBERS,
};
use crate::{active_timeout, valid_discord_id, Admission, Snapshot, State, Store, StoreError};
use intercord_storage::admission::{InviteDigest, Member, Membership, Method, Request};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{ErrorKind, Result as MongoResult, WriteFailure},
    sync::ClientSession,
};
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

const MAX_SESSIONS: usize = 4096;
const SESSION_MS: i64 = 900_000;
const MAX_PROOF_MS: i64 = 120_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Resume {
    pub member: String,
    #[serde(default, deserialize_with = "optional_canonical_discord_id")]
    pub discord_id: Option<String>,
    pub proof: Digest,
    pub expires: i64,
    pub session: Digest,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Join {
    pub member: String,
    #[serde(default, deserialize_with = "optional_canonical_discord_id")]
    pub discord_id: Option<String>,
    pub proof: Digest,
    pub expires: i64,
    pub session: Digest,
    pub revision: i64,
    #[serde(default = "direct", deserialize_with = "invite")]
    pub invite: Method,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Auth {
    pub session: Digest,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Revoke {
    pub session: Digest,
}

// Absence requests direct admission. In particular, null is not direct.
fn direct() -> Method {
    Method::Direct
}

fn invite<'de, D: Deserializer<'de>>(input: D) -> Result<Method, D::Error> {
    Ok(Method::Invite(InviteDigest(Digest::deserialize(input)?.0)))
}

// Missing means a legacy v1 command and retains legacy admission semantics.
// A present value (including explicit null) must be a canonical Discord ID.
fn optional_canonical_discord_id<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<String>, D::Error> {
    let raw = String::deserialize(input)?;
    if valid_discord_id(&raw) {
        Ok(Some(raw))
    } else {
        Err(D::Error::custom("invalid canonical discord id"))
    }
}

pub(super) struct Deadline {
    pub(super) expires: i64,
    until: Instant,
}

impl Deadline {
    fn new(expires: i64, max_ms: i64) -> Result<Self, Failure> {
        let start = Instant::now();
        let ms = expires.checked_sub(now()).ok_or(Failure::Denied)?;
        if !(1..=max_ms).contains(&ms) {
            return Err(Failure::Denied);
        }
        Ok(Self {
            expires,
            until: start + Duration::from_millis(ms as u64),
        })
    }

    fn live(&self) -> bool {
        Instant::now() < self.until && now() < self.expires
    }
}

pub(super) struct Grant {
    pub(super) member: String,
    pub(super) discord_id: Option<String>,
    pub(super) revision: i64,
    pub(super) deadline: Deadline,
}

impl Grant {
    fn response(&self) -> Value {
        json!({"ok":true, "member":self.member, "active":true,
            "revision":self.revision, "expires":self.deadline.expires})
    }
}

impl Store<'_> {
    // Deliberately independent of the admission transaction. A valid proof
    // is spent even on denial or a lost response. A fresh proof can recover
    // or retry the original intent without duplicating membership writes.
    fn consume(&self, proof: Digest, deadline: &Deadline) -> Result<(), Failure> {
        self.check_ledger().map_err(|_| Failure::Unavailable)?;
        if !deadline.live() {
            return Err(Failure::Denied);
        }
        let mut key = rows::key(self.scope);
        key.insert("proof", hex::encode(proof.0));
        self.db.collection::<Document>("proofs")
            .insert_one(doc! {"_id":key, "expires":DateTime::from_millis(deadline.expires)})
            .run().map_err(|e| {
                if matches!(e.kind.as_ref(), ErrorKind::Write(WriteFailure::WriteError(write)) if write.code == 11000) {
                    Failure::Denied
                } else {
                    Failure::Unavailable
                }
            })?;
        Ok(())
    }
}

impl Worker<'_> {
    pub(super) fn resume(
        &mut self,
        Resume {
            member,
            discord_id,
            proof,
            expires,
            session,
        }: Resume,
    ) -> Reply {
        self.establish(member, discord_id, proof, expires, session, None)
    }

    pub(super) fn join(
        &mut self,
        Join {
            member,
            discord_id,
            proof,
            expires,
            session,
            revision,
            invite,
        }: Join,
    ) -> Reply {
        self.establish(
            member,
            discord_id,
            proof,
            expires,
            session,
            Some((revision, invite)),
        )
    }

    pub(super) fn revoke(&mut self, Revoke { session }: Revoke) -> Reply {
        self.grants.remove(&session.0);
        Ok(json!({"ok":true}))
    }

    pub(super) fn auth(&self, Auth { session }: Auth) -> Reply {
        self.authorized(session, |_, grant| Ok(Ok(grant.response())))
    }

    fn establish(
        &mut self,
        id: String,
        discord_id: Option<String>,
        proof: Digest,
        expires: i64,
        session: Digest,
        join: Option<(i64, Method)>,
    ) -> Reply {
        if !pairwise(&id)
            || discord_id
                .as_deref()
                .is_some_and(|discord_id| !valid_discord_id(discord_id))
            || join.is_some_and(|(revision, _)| !(0..MAX_GENERATION - 1).contains(&revision))
        {
            return Err(Failure::Invalid);
        }
        let member = Member {
            scope: self.store.scope,
            id: &id,
        };
        let deadline = Deadline::new(expires, MAX_PROOF_MS)?;
        self.store.consume(proof, &deadline)?;
        self.grants.retain(|_, grant| grant.deadline.live());
        if self.grants.contains_key(&session.0) || self.grants.len() >= MAX_SESSIONS {
            return Err(Failure::Denied);
        }
        let status = if let Some((previous_generation, method)) = join {
            let request = Request {
                member,
                previous_generation,
                method,
            };
            let result = self
                .store
                .admit_checked(request, discord_id.as_deref(), |s, first| {
                    if first && self.store.member_count(s)? > MAX_MEMBERS {
                        return Err(denied());
                    }
                    if !deadline.live() {
                        return Err(denied());
                    }
                    Ok(())
                })?;
            match result {
                Admission::Committed(revision) | Admission::Retry(revision) => {
                    State::Active(revision)
                }
            }
        } else {
            match discord_id.as_deref() {
                Some(discord_id) => self.store.recover_bound(member, discord_id)?,
                None => self.store.recover(member)?,
            }
        };
        if !deadline.live() {
            return Err(Failure::Denied);
        }
        let revision = match status {
            State::Inactive(revision) if revision <= MAX_GENERATION => {
                return Ok(json!({"ok":true, "active":false, "member":id, "revision":revision}));
            }
            State::Active(revision) if revision < MAX_GENERATION => revision,
            _ => return Err(Failure::Unavailable),
        };
        let grant = Grant {
            member: id,
            discord_id,
            revision,
            deadline: Deadline::new(now() + SESSION_MS, SESSION_MS)?,
        };
        let reply = grant.response();
        self.grants.insert(session.0, grant);
        Ok(reply)
    }

    pub(super) fn authorized(
        &self,
        session: Digest,
        operation: impl Fn(&mut ClientSession, &Grant) -> MongoResult<Reply>,
    ) -> Reply {
        let grant = self.grants.get(&session.0).ok_or(Failure::Unauthorized)?;
        let member = Member {
            scope: self.store.scope,
            id: &grant.member,
        };
        // Set when the operation itself refused a live session. The error must
        // still abort the transaction, but it does not end the session.
        let refused = Cell::new(false);
        // A token alone is not authority. Reads and writes both check the
        // still-active revision in the same snapshot as the operation.
        self.store.transaction(member, |s, state| {
            refused.set(false);
            if !grant.deadline.live()
                || !matches!(state.membership,Membership::Active {generation,..} if generation == grant.revision)
                || grant.discord_id.as_deref().is_some_and(|discord_id| {
                    state.discord_id.as_deref() != Some(discord_id)
                })
                || active_timeout(&state.timeout, now())
            {
                return Err(denied());
            }
            if let Some(discord_id) = grant.discord_id.as_deref() {
                if state.discord_id.as_deref() != Some(discord_id) {
                    return Err(denied());
                }
                self.store.verify_discord_binding(s, member, discord_id)?;
            }
            let result = operation(s, grant).inspect_err(|error| {
                refused.set(
                    matches!(
                        error.get_custom::<StoreError>(),
                        Some(StoreError::Denied)
                    ) && grant.deadline.live(),
                );
            })?;
            if !grant.deadline.live() {
                return Err(denied());
            }
            Ok(result)
        }).map_err(|error| match error {
            StoreError::Denied if !refused.get() => Failure::Unauthorized,
            _ => error.into(),
        })?
    }

    pub(super) fn owner_authorized(
        &self,
        session: Digest,
        operation: impl Fn(&mut ClientSession, Snapshot<'_>, &Grant) -> MongoResult<Reply>,
    ) -> Reply {
        let grant = self.grants.get(&session.0).ok_or(Failure::Unauthorized)?;
        let member = Member {
            scope: self.store.scope,
            id: &grant.member,
        };
        self.store
            .transaction(member, |s, state| {
                if !grant.deadline.live()
                    || !matches!(
                        state.membership,
                        Membership::Active { generation, .. } if generation == grant.revision
                    )
                    || grant
                        .discord_id
                        .as_deref()
                        .is_some_and(|discord_id| state.discord_id.as_deref() != Some(discord_id))
                    || active_timeout(&state.timeout, now())
                {
                    return Err(denied());
                }
                if let Some(discord_id) = grant.discord_id.as_deref() {
                    if state.discord_id.as_deref() != Some(discord_id) {
                        return Err(denied());
                    }
                    self.store.verify_discord_binding(s, member, discord_id)?;
                }
                let result = operation(s, state, grant)?;
                if !grant.deadline.live() {
                    return Err(denied());
                }
                Ok(result)
            })
            .map_err(|error| match error {
                StoreError::Denied => Failure::Denied,
                _ => error.into(),
            })?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_identity_and_proof_bounds() {
        assert!(pairwise(&format!("m_{}", "a".repeat(43))));
        for bad in ["guest", "m_a", &format!("m_{}", "a".repeat(44))] {
            assert!(!pairwise(bad));
        }
        for bad in [now() - 1, now() + MAX_PROOF_MS + 10_000, i64::MIN, i64::MAX] {
            assert!(Deadline::new(bad, MAX_PROOF_MS).is_err());
        }
        assert!(!Deadline {
            expires: now() + 1000,
            until: Instant::now()
        }
        .live());
        assert!(!Deadline {
            expires: now() - 1,
            until: Instant::now() + Duration::from_secs(1)
        }
        .live());
    }
}
