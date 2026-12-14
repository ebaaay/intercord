//! Private, synchronous MongoDB membership adapter. A trusted caller selects the
//! database and scope, verifies identity, eligibility and consent, and hashes
//! encoded invites. No Store result is itself proof of authorization.

mod rows;
mod worker;

pub use worker::run_port;

use intercord_storage::admission::{
    plan, valid_member, Invite, Member, Membership, Method, Plan, Policy, Request, Scope,
};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{Error, Result as MongoResult, UNKNOWN_TRANSACTION_COMMIT_RESULT},
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
    results::UpdateResult,
    sync::{Client, ClientSession, Database},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Inactive(i64),
    Active(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admission {
    Committed(i64),
    Retry(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreError {
    Denied,
    Corrupt,
    Unavailable,
    /// Do not infer failure. Recover or replay only the original intent.
    CommitUnknown,
}

pub struct Store<'a> {
    client: Client,
    db: Database,
    scope: Scope<'a>,
}

struct Snapshot<'a> {
    policy: Policy<'a>,
    joins: i64,
    membership: Membership<'a>,
    persisted: bool,
}

struct CompareMiss;

fn changed(result: UpdateResult) -> MongoResult<()> {
    match (result.matched_count, result.modified_count) {
        (1, 1) => Ok(()),
        (0, 0) => Err(Error::custom(CompareMiss)),
        _ => Err(Error::custom(StoreError::Unavailable)),
    }
}

// Driver errors can contain command and key material. Keep labels intact until
// the driver has handled retries, then expose only the outcome category.
fn classify(error: Error) -> StoreError {
    if error.contains_label(UNKNOWN_TRANSACTION_COMMIT_RESULT) {
        StoreError::CommitUnknown
    } else {
        error
            .get_custom::<StoreError>()
            .copied()
            .unwrap_or(StoreError::Unavailable)
    }
}

impl<'a> Store<'a> {
    /// Bind a configured scope independently of the member named by a request.
    pub fn new(client: &Client, database: &str, scope: Scope<'a>) -> Self {
        Self {
            client: client.clone(),
            db: client.database(database),
            scope,
        }
    }

    /// Read a consistent view without joining. An absent row on a configured
    /// scope means a new member only after a successful read.
    pub fn recover(&self, member: Member<'_>) -> Result<State, StoreError> {
        self.transaction(member, |_, state| {
            Ok(match state.membership {
                Membership::Inactive { generation, .. } => State::Inactive(generation),
                Membership::Active { generation, .. } => State::Active(generation),
            })
        })
    }

    /// Request an explicit join. Replay the same request after a lost response,
    /// never a refreshed generation or a different admission method.
    pub fn admit(&self, request: Request<'_>) -> Result<Admission, StoreError> {
        self.admit_checked(request, |_, _| Ok(()))
    }

    // The port can veto a new admission inside the transaction (e.g. an
    // expired assertion or a full community). Exact retries do not write.
    fn admit_checked(
        &self,
        request: Request<'_>,
        before_commit: impl Fn(&mut ClientSession, bool) -> MongoResult<()>,
    ) -> Result<Admission, StoreError> {
        self.transaction(request.member, |session, state| {
            // An exact retry does not depend on the invite still existing.
            let invite = match (state.membership, request.method) {
                (Membership::Inactive { .. }, Method::Invite(digest)) => {
                    let key = rows::invite_key(self.scope, digest);
                    let row = self
                        .read(session, "invites", key)?
                        .ok_or_else(|| Error::custom(StoreError::Denied))?;
                    rows::invite(self.scope, digest, &row).map_err(Error::custom)?
                }
                _ => None,
            };
            let now = DateTime::now().timestamp_millis();
            match plan(state.policy, request, state.membership, invite, now) {
                None => Err(Error::custom(StoreError::Denied)),
                Some(Plan::Retry { generation, .. }) => Ok(Admission::Retry(generation)),
                Some(Plan::Commit {
                    receipt,
                    generation,
                    spend,
                    ..
                }) => {
                    let first = !state.persisted;
                    self.commit(session, state, receipt, generation, spend)?;
                    before_commit(session, first)?;
                    Ok(Admission::Committed(generation))
                }
            }
        })
    }

    fn read(
        &self,
        session: &mut ClientSession,
        collection: &str,
        id: Document,
    ) -> MongoResult<Option<Document>> {
        let row = self
            .db
            .collection::<Document>(collection)
            .find_one(doc! { "_id": &id })
            .session(session)
            .run()?;
        if let Some(found) = &row {
            // Don't rely on a collection's collation for exact scope matches.
            if !found
                .get_document("_id")
                .is_ok_and(|key| key.iter().eq(&id))
            {
                return Err(Error::custom(StoreError::Corrupt));
            }
        }
        Ok(row)
    }

    fn transaction<T>(
        &self,
        member: Member<'_>,
        operation: impl Fn(&mut ClientSession, Snapshot<'_>) -> MongoResult<T>,
    ) -> Result<T, StoreError> {
        if member.scope != self.scope || !valid_member(member) {
            return Err(StoreError::Denied);
        }
        let mut session = self.client.start_session().run().map_err(classify)?;
        let mut attempt = || {
            session
                .start_transaction()
                .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
                .read_concern(ReadConcern::snapshot())
                .write_concern(WriteConcern::majority())
                .and_run(|session| {
                    let scope = self
                        .read(session, "policies", rows::key(self.scope))?
                        .ok_or_else(|| Error::custom(StoreError::Denied))?;
                    let (policy, joins) =
                        rows::policy(self.scope, &scope).map_err(Error::custom)?;
                    let row = self.read(session, "members", rows::member_key(member))?;
                    let membership =
                        rows::membership(member, row.as_ref()).map_err(Error::custom)?;
                    operation(
                        session,
                        Snapshot {
                            policy,
                            joins,
                            membership,
                            persisted: row.is_some(),
                        },
                    )
                })
        };

        // The driver separately retries transient transactions and unknown
        // commits. Only a failed comparison gets one fresh application attempt.
        match attempt() {
            Err(error) if error.get_custom::<CompareMiss>().is_some() => attempt(),
            other => other,
        }
        .map_err(classify)
    }

    fn commit(
        &self,
        session: &mut ClientSession,
        state: Snapshot<'_>,
        receipt: Request<'_>,
        generation: i64,
        spend: Option<Invite<'_>>,
    ) -> MongoResult<()> {
        // Write the observed policy first. A snapshot alone cannot fence a
        // policy change or serialize two inserts for a previously absent row.
        if state.joins == i64::MAX {
            return Err(Error::custom(StoreError::Unavailable));
        }
        let policy = doc! {
            "_id": rows::key(self.scope), "direct": state.policy.allow_direct, "joins": state.joins
        };
        changed(
            self.db
                .collection::<Document>("policies")
                .update_one(policy, doc! { "$inc": { "joins": 1 } })
                .session(&mut *session)
                .run()?,
        )?;

        if let Some(invite) = spend {
            // Recheck expiration on the server at debit, not just at planning.
            let current = doc! {
                "_id": rows::invite_key(invite.scope, invite.digest),
                "remaining": i32::from(invite.remaining), "revoked": false,
                "expires": invite.expires_at_unix_ms,
                "$expr": { "$gt": ["$expires", { "$toLong": "$$NOW" }] }
            };
            changed(
                self.db
                    .collection::<Document>("invites")
                    .update_one(current, doc! { "$inc": { "remaining": -1 } })
                    .session(&mut *session)
                    .run()?,
            )?;
        }

        let members = self.db.collection::<Document>("members");
        let id = rows::member_key(receipt.member);
        let active = rows::active(receipt, generation);
        if state.persisted {
            let inactive = doc! {
                "_id": &id, "active": false, "generation": receipt.previous_generation
            };
            changed(
                members
                    .replace_one(inactive, active)
                    .session(&mut *session)
                    .run()?,
            )?;
        } else {
            members.insert_one(active).session(&mut *session).run()?;
        }
        self.db
            .collection::<Document>("audit")
            .insert_one(doc! {
                "_id": { "member": id, "generation": generation }, "event": "joined"
            })
            .session(session)
            .run()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
