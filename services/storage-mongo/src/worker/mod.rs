//! Private, single-owner JSON port. The trusted gateway verifies issuer,
//! signature, audience, purpose, consent, and subject before invoking this
//! process. Only digests and pairwise host-local IDs cross this boundary.
mod chat;
mod config;
mod wire;

use super::{changed, rows, Admission, Snapshot, State, Store, StoreError, TransferOutcome};
use intercord_storage::admission::{valid_member, Member, Membership, Method, Request, Scope};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{Error, ErrorKind, Result as MongoResult, WriteFailure},
    sync::ClientSession,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, io,
    time::{Duration, Instant},
};
use wire::{Command, Digest};

const MAX_GENERATION: i64 = (1_i64 << 53) - 1;
const MAX_MEMBERS: u64 = 256;
const MAX_SESSIONS: usize = 4096;
const SESSION_MS: i64 = 900_000;
const MAX_PROOF_MS: i64 = 120_000;

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Denied,
    Unauthorized,
    Conflict,
    RateLimited,
    Invalid,
    Unavailable,
    Unknown,
}

type Reply = Result<Value, Failure>;

impl From<StoreError> for Failure {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Denied => Self::Denied,
            StoreError::CommitUnknown => Self::Unknown,
            StoreError::Corrupt | StoreError::Unavailable => Self::Unavailable,
        }
    }
}

fn digest(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || raw.bytes().any(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let mut bytes = [0; 32];
    hex::decode_to_slice(raw, &mut bytes).ok()?;
    Some(bytes)
}

fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn pairwise(id: &str) -> bool {
    id.len() == 45 && id.starts_with("m_") && valid_id(id)
}

fn now() -> i64 {
    DateTime::now().timestamp_millis()
}

fn denied() -> Error {
    Error::custom(StoreError::Denied)
}

fn corrupt() -> Error {
    Error::custom(StoreError::Corrupt)
}

struct Deadline {
    expires: i64,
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

struct Grant {
    member: String,
    revision: i64,
    deadline: Deadline,
}

impl Grant {
    fn response(&self) -> Value {
        json!({"ok":true, "member":self.member, "active":true,
            "revision":self.revision, "expires":self.deadline.expires})
    }
}

struct Worker<'a> {
    store: Store<'a>,
    // Never persist sessions. A worker restart requires a fresh assertion.
    grants: HashMap<[u8; 32], Grant>,
}

/// Entry point for the gateway's local subprocess, never a network listener.
/// Returning false is fatal. Startup and --check never create missing data.
pub fn run_port(check: bool, input: impl io::Read, output: impl io::Write) -> bool {
    let (Ok(origin), Ok(community)) = (
        env::var("INTERCORD_ORIGIN"),
        env::var("INTERCORD_COMMUNITY_ID"),
    ) else {
        return false;
    };
    let scope = Scope {
        origin: &origin,
        community_id: &community,
    };
    if !valid_member(Member { scope, id: "check" }) {
        return false;
    }
    let Some(client) = config::connect() else {
        return false;
    };
    let mut worker = Worker {
        store: Store::new(&client, "intercord", scope),
        grants: HashMap::new(),
    };
    worker.store.ready().is_ok()
        && (check || wire::serve(input, output, |cmd| worker.dispatch(cmd)).is_ok())
}

impl Store<'_> {
    fn ready(&self) -> MongoResult<bool> {
        let hello = self.db.run_command(doc! {"hello": 1}).run()?;
        if hello.get_bool("isWritablePrimary") != Ok(true)
            || hello.get_str("setName") != Ok("intercord")
        {
            return Err(corrupt());
        }
        let names = self.db.list_collection_names().run()?;
        for name in [
            "policies",
            "ownership_consents",
            "members",
            "audit",
            "invites",
            "proofs",
            "messages",
            "nonces",
            "chat_counters",
        ] {
            if !names.iter().any(|n| n == name) {
                return Err(corrupt());
            }
        }
        self.check_ledger()?;
        let mut session = self.client.start_session().run()?;
        let row = self
            .read(&mut session, "policies", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let (policy, _) = rows::policy(self.scope, &row).map_err(Error::custom)?;
        self.counter(&mut session)?;
        Ok(policy.allow_direct)
    }

    fn check_ledger(&self) -> MongoResult<()> {
        for entry in self
            .db
            .collection::<Document>("proofs")
            .list_indexes()
            .run()?
        {
            let index = entry?;
            if index.keys == doc! {"expires":1}
                && index.options.is_some_and(|o| {
                    o.expire_after == Some(Duration::ZERO) && o.partial_filter_expression.is_none()
                })
            {
                return Ok(());
            }
        }
        Err(corrupt())
    }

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

    fn leave(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
    ) -> MongoResult<()> {
        let row = self
            .read(session, "ownership", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let owner = rows::ownership(self.scope, &row).map_err(Error::custom)?;
        if owner.member == member && owner.generation == generation {
            return Err(Error::custom(StoreError::Denied));
        }
        let id = rows::member_key(member);
        let next = generation
            .checked_add(1)
            .filter(|v| *v <= MAX_GENERATION)
            .ok_or_else(corrupt)?;
        // Every new post touches this same document. Without the shared
        // write, a concurrent post could commit using a pre-leave snapshot.
        self.departure_fence(session)?;
        changed(
            self.db
                .collection::<Document>("members")
                .replace_one(
                    doc! {"_id":&id, "active":true, "generation":generation},
                    doc! {"_id":&id, "active":false, "generation":next},
                )
                .session(&mut *session)
                .run()?,
        )?;
        // A departure revokes any pending offer to receive ownership.
        self.db
            .collection::<Document>("ownership_consents")
            .delete_one(doc! { "_id": rows::consent_key(self.scope, member) })
            .session(&mut *session)
            .run()?;
        self.db
            .collection::<Document>("audit")
            .insert_one(doc! {"_id":{"member":id,"generation":next},"event":"left"})
            .session(session)
            .run()?;
        Ok(())
    }
}

impl Worker<'_> {
    fn dispatch(&mut self, cmd: Command) -> Reply {
        match cmd {
            Command::Ping {} => {
                let direct = self.store.ready().map_err(|_| Failure::Unavailable)?;
                Ok(json!({"ok":true, "origin":self.store.scope.origin,
                    "communityId":self.store.scope.community_id, "direct":direct}))
            }
            Command::Resume {
                member,
                proof,
                expires,
                session,
            } => self.establish(member, proof, expires, session, None),
            Command::Join {
                member,
                proof,
                expires,
                session,
                revision,
                invite,
            } => self.establish(member, proof, expires, session, Some((revision, invite))),
            Command::Revoke { session } => {
                self.grants.remove(&session.0);
                Ok(json!({"ok":true}))
            }
            Command::Auth { session } => {
                self.authorized(session, |_, grant| Ok(Ok(grant.response())))
            }
            Command::Ownership { session } => {
                self.authorized(session, |session, grant| {
                    let state = self.store.ownership_state(session)?;
                    if state.revision > MAX_GENERATION {
                        return Err(denied());
                    }
                    let targets = if state.owner == grant.member {
                        if state.owner_generation != grant.revision {
                            return Err(denied());
                        }
                        state.candidates
                        .into_iter()
                        .map(|(member, generation)| json!({"member":member, "generation":generation}))
                        .collect::<Vec<_>>()
                    } else {
                        Vec::new()
                    };
                    Ok(Ok(json!({
                        "ok": true, "owner": state.owner, "revision": state.revision, "targets": targets
                    })))
                })
            }
            Command::ConsentOwnership { session, revision } => {
                if !(0..=MAX_GENERATION).contains(&revision) {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |session, grant| {
                    let target = Member {
                        scope: self.store.scope,
                        id: &grant.member,
                    };
                    let accepted = self.store.consent_in_transaction(
                        session,
                        target,
                        grant.revision,
                        revision,
                    )?;
                    Ok(Ok(json!({
                        "ok": true,
                        "member": grant.member,
                        "generation": grant.revision,
                        "revision": accepted
                    })))
                })
            }
            Command::Leave { session } => {
                let reply = self.authorized(session, |s, grant| {
                    self.store.leave(
                        s,
                        Member {
                            scope: self.store.scope,
                            id: &grant.member,
                        },
                        grant.revision,
                    )?;
                    Ok(Ok(json!({"ok":true})))
                })?;
                if let Some(grant) = self.grants.remove(&session.0) {
                    self.grants.retain(|_, other| other.member != grant.member);
                }
                Ok(reply)
            }
            Command::TransferOwnership {
                session,
                target,
                target_generation,
                revision,
            } => {
                if !pairwise(&target)
                    || !(1..=MAX_GENERATION - 1).contains(&target_generation)
                    || !(0..=MAX_GENERATION).contains(&revision)
                {
                    return Err(Failure::Invalid);
                }
                self.owner_authorized(session, |session, state, grant| {
                    let actor = Member {
                        scope: self.store.scope,
                        id: &grant.member,
                    };
                    let target_member = Member {
                        scope: self.store.scope,
                        id: &target,
                    };
                    let outcome = self.store.transfer_in_transaction(
                        session,
                        state,
                        actor,
                        grant.revision,
                        target_member,
                        target_generation,
                        revision,
                    )?;
                    Ok(match outcome {
                        TransferOutcome::Committed { revision, retry } => Ok(json!({
                            "ok": true,
                            "member": target,
                            "revision": revision,
                            "retry": retry
                        })),
                        TransferOutcome::Denied => Err(Failure::Denied),
                    })
                })
            }
            Command::Post {
                session,
                channel,
                nonce,
                content,
            } => {
                if channel != chat::CHANNEL || !valid_id(&nonce) || !chat::valid_content(&content) {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, grant| {
                    self.store.post(s, &grant.member, &nonce, &content)
                })
            }
            Command::History { session, channel } => {
                if channel != chat::CHANNEL {
                    return Err(Failure::Invalid);
                }
                self.authorized(session, |s, _| Ok(Ok(self.store.history(s)?)))
            }
        }
    }

    fn establish(
        &mut self,
        id: String,
        proof: Digest,
        expires: i64,
        session: Digest,
        join: Option<(i64, Method)>,
    ) -> Reply {
        if !pairwise(&id)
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
            let result = self.store.admit_checked(request, |s, first| {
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
            self.store.recover(member)?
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
            revision,
            deadline: Deadline::new(now() + SESSION_MS, SESSION_MS)?,
        };
        let reply = grant.response();
        self.grants.insert(session.0, grant);
        Ok(reply)
    }

    fn authorized(
        &self,
        session: Digest,
        operation: impl Fn(&mut ClientSession, &Grant) -> MongoResult<Reply>,
    ) -> Reply {
        let grant = self.grants.get(&session.0).ok_or(Failure::Unauthorized)?;
        let member = Member {
            scope: self.store.scope,
            id: &grant.member,
        };
        // A token alone is not authority. Reads and writes both check the
        // still-active revision in the same snapshot as the operation.
        self.store.transaction(member, |s, state| {
            if !grant.deadline.live() ||
                !matches!(state.membership,Membership::Active {generation,..} if generation == grant.revision)
            {
                return Err(denied());
            }
            let result = operation(s, grant)?;
            if !grant.deadline.live() {
                return Err(denied());
            }
            Ok(result)
        }).map_err(|error| match error {
            StoreError::Denied => Failure::Unauthorized,
            _ => error.into(),
        })?
    }

    fn owner_authorized(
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
                {
                    return Err(denied());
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
