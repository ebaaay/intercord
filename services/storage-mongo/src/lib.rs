//! Private, synchronous MongoDB membership adapter. A trusted caller selects the
//! database and scope, verifies identity, eligibility and consent, and hashes
//! encoded invites. No Store result is itself proof of authorization.

mod attempt;
mod display;
mod rows;
mod worker;

pub use worker::{
    commands, explain_usage, run_backup, run_check_backup, run_init, run_owner_invite, run_port,
    run_remove_unfinished_restore, run_restore, run_upgrade, run_verify, schema, Access, Command,
    Ended, Mismatch, Verdict,
};

use attempt::Attempt;
use intercord_storage::admission::{
    plan, valid_member, Invite, Member, Membership, Method, Plan, Policy, Request, Scope,
};
use intercord_storage::ownership::{
    plan_consent, plan_transfer, Owner, Request as OwnershipRequest,
};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{
        Error, ErrorKind, Result as MongoResult, WriteFailure, TRANSIENT_TRANSACTION_ERROR,
        UNKNOWN_TRANSACTION_COMMIT_RESULT,
    },
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
    results::UpdateResult,
    sync::{Client, ClientSession, Database},
};
use std::{
    sync::{atomic::AtomicBool, Arc},
    thread,
    time::Duration,
};

/// How long a caller without its own deadline waits, retries included.
const DEFAULT_TIME: Duration = Duration::from_secs(120);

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
    /// The person is banned. Only a verified sign-in learns this.
    Banned,
    Conflict,
    Invalid,
    Corrupt,
    Unavailable,
    /// Do not infer failure. Recover or replay only the original intent.
    CommitUnknown,
}

pub struct Store<'a> {
    client: Client,
    db: Database,
    layout: Layout<'a>,
    /// Whether the index over messages that still exist was there at the last
    /// readiness check.
    live_index: Arc<AtomicBool>,
    automod: worker::automod::Cache,
    /// The deadline of the command that uses this store.
    attempt: Option<Attempt>,
}

/// The keys and rows of one community. It needs no database, so a backup can be
/// checked without one.
#[derive(Clone, Copy)]
pub struct Layout<'a> {
    scope: Scope<'a>,
}

impl<'a> std::ops::Deref for Store<'a> {
    type Target = Layout<'a>;

    fn deref(&self) -> &Layout<'a> {
        &self.layout
    }
}

struct Snapshot<'a> {
    policy: Policy<'a>,
    /// The stored join policy, which applies once the owner has joined.
    direct: bool,
    owner_invite: Option<rows::OwnerInvite>,
    joins: i64,
    membership: Membership<'a>,
    persisted: bool,
    discord_id: Option<String>,
    /// The timeout that applies to this member. A running one is left out while
    /// the member is exempt as the owner or an administrator.
    timeout: Option<rows::TimeoutRecord>,
}

/// A timeout binds the member until it expires, not only the generation it was
/// applied to. Otherwise a kick and rejoin would clear it.
fn active_timeout(timeout: &Option<rows::TimeoutRecord>, now: i64) -> bool {
    timeout.as_ref().is_some_and(|entry| now < entry.until)
}

struct OwnershipState {
    owner: String,
    owner_generation: i64,
    revision: i64,
    candidates: Vec<(String, i64)>,
}

/// The rows that decided who may transfer, for the write that follows.
pub(crate) enum TransferGrant {
    /// The exact transfer is already durable and made this revision.
    Completed(i64),
    Proceed {
        owner_row: Document,
        target_row: Option<Document>,
    },
}

pub(crate) enum TransferOutcome {
    Committed { revision: i64, retry: bool },
    Denied,
}

struct CompareMiss;

pub(crate) fn valid_discord_id(value: &str) -> bool {
    if !(1..=20).contains(&value.len()) {
        return false;
    }
    let bytes = value.as_bytes();
    bytes[0] != b'0'
        && bytes[0].is_ascii_digit()
        && bytes[1..].iter().all(u8::is_ascii_digit)
        && value.parse::<u64>().is_ok()
}

fn member_write(error: Error, canonical: bool) -> Error {
    if canonical
        && matches!(
            error.kind.as_ref(),
            ErrorKind::Write(WriteFailure::WriteError(write)) if write.code == 11000
        )
    {
        Error::custom(StoreError::Conflict)
    } else {
        error
    }
}

fn changed(result: UpdateResult) -> MongoResult<()> {
    match (result.matched_count, result.modified_count) {
        (1, 1) => Ok(()),
        (0, 0) => Err(Error::custom(CompareMiss)),
        _ => Err(Error::custom(StoreError::Unavailable)),
    }
}

// Driver errors can contain command and key material. Keep labels intact until
// `run_transaction` has handled retries, then expose only the outcome category.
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

/// Run and commit one transaction, with the driver's own retry rules but our
/// deadline. The driver's version may retry for two minutes, long after the
/// caller has gone.
fn run_transaction<T>(
    db: &Database,
    session: &mut ClientSession,
    deadline: &Attempt,
    mut operation: impl FnMut(&mut ClientSession) -> MongoResult<T>,
) -> MongoResult<T> {
    let mut pause = Duration::from_millis(2);
    // Set once the server may have committed without telling us.
    let mut uncertain = false;
    'transaction: loop {
        session
            .start_transaction()
            .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
            .read_concern(ReadConcern::snapshot())
            .write_concern(WriteConcern::majority())
            .run()?;
        let error = match operation(session) {
            Ok(value) if deadline.begin_commit() => loop {
                match session.commit_transaction().run() {
                    Ok(()) => return Ok(value),
                    Err(error) if error.contains_label(UNKNOWN_TRANSACTION_COMMIT_RESULT) => {
                        uncertain = true;
                        if !deadline.live() {
                            return Err(error);
                        }
                    }
                    Err(error) if error.contains_label(TRANSIENT_TRANSACTION_ERROR) => {
                        // The transaction runs again. Only now can it find what
                        // an unclear commit has saved, and refuse its own change.
                        if uncertain {
                            deadline.commit_unclear();
                        } else {
                            deadline.commit_failed();
                        }
                        break error;
                    }
                    // Any other error answers only the last attempt. An earlier
                    // one, also one that the driver repeated by itself, may
                    // have committed.
                    Err(_) => {
                        give_up_locks(db, session);
                        return Err(Error::custom(StoreError::CommitUnknown));
                    }
                }
            },
            Ok(_) => {
                session.abort_transaction().run()?;
                return Err(Error::custom(StoreError::Unavailable));
            }
            Err(error) => {
                session.abort_transaction().run()?;
                if !error.contains_label(TRANSIENT_TRANSACTION_ERROR) {
                    return Err(error);
                }
                error
            }
        };
        if deadline.remaining() <= pause || !deadline.live() {
            return Err(if uncertain {
                Error::custom(StoreError::CommitUnknown)
            } else {
                error
            });
        }
        thread::sleep(pause);
        pause = (pause * 3 / 2).min(Duration::from_millis(250));
        continue 'transaction;
    }
}

/// A transaction whose commit the server refused stays open there for a minute,
/// with its locks in the way of every other change. The server gives it up when
/// the session sends the first command of another one.
fn give_up_locks(db: &Database, session: &mut ClientSession) {
    let started = session
        .start_transaction()
        .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
        .run();
    if started.is_ok() {
        let members = db.collection::<Document>("members");
        let none = members.find_one(doc! {"_id": 0});
        let time = Duration::from_secs(1);
        let _ = none.max_time(time).session(&mut *session).run();
        let _ = session.abort_transaction().run();
    }
}

impl<'a> Store<'a> {
    /// Bind a configured scope independently of the member named by a request.
    pub fn new(client: &Client, database: &str, scope: Scope<'a>) -> Self {
        Self {
            client: client.clone(),
            db: client.database(database),
            layout: Layout { scope },
            live_index: Default::default(),
            automod: Default::default(),
            attempt: None,
        }
    }

    /// Say that the command's transactions have only read so far. Otherwise its
    /// deadline would end in "unknown", as if something might be stored.
    pub(crate) fn stored_nothing(&self) {
        if let Some(attempt) = &self.attempt {
            attempt.stored_nothing();
        }
    }

    /// An earlier transaction in this command may have committed.
    pub(crate) fn commit_was_unclear(&self) -> bool {
        self.attempt.as_ref().is_some_and(Attempt::is_unclear)
    }

    /// The same store for one command with a deadline.
    pub(crate) fn during(&self, attempt: &Attempt) -> Self {
        Self {
            client: self.client.clone(),
            db: self.db.clone(),
            layout: self.layout,
            live_index: self.live_index.clone(),
            automod: self.automod.clone(),
            attempt: Some(attempt.clone()),
        }
    }

    /// Refuse to start more work for a command that nobody waits for.
    pub(crate) fn still_wanted(&self) -> MongoResult<()> {
        if self.attempt.as_ref().is_none_or(Attempt::live) {
            Ok(())
        } else {
            Err(Error::custom(StoreError::Unavailable))
        }
    }

    /// For `maxTimeMS`, so that the server ends a query that nobody waits for.
    /// Zero would mean no limit.
    pub(crate) fn time_left(&self) -> Duration {
        let left = self.attempt.as_ref().map(Attempt::remaining);
        left.unwrap_or(DEFAULT_TIME).max(Duration::from_millis(1))
    }

    pub(crate) fn settings(&self) -> Result<rows::CommunitySettings, StoreError> {
        let mut session = self.client.start_session().run().map_err(classify)?;
        let row = self
            .read(&mut session, "community_settings", rows::key(self.scope))
            .map_err(classify)?
            .ok_or(StoreError::Corrupt)?;
        rows::settings(self.scope, &row)
    }

    /// Read a consistent view without joining. An absent row on a configured
    /// scope means a new member only after a successful read. This compatibility
    /// path does not bind or verify a canonical Discord identity.
    pub fn recover(&self, member: Member<'_>) -> Result<State, StoreError> {
        self.recover_mode(member, None, |_, _| Ok(()))
    }

    /// Read without joining while binding a legacy row or verifying that the
    /// member's persisted canonical Discord identity matches the verified proof.
    pub fn recover_bound(&self, member: Member<'_>, discord_id: &str) -> Result<State, StoreError> {
        if !valid_discord_id(discord_id) {
            return Err(StoreError::Invalid);
        }
        self.recover_mode(member, Some(discord_id), |_, _| Ok(()))
    }

    /// `recover` and `recover_bound` as one, with `active` in the same
    /// transaction.
    pub(crate) fn recover_then(
        &self,
        member: Member<'_>,
        discord_id: Option<&str>,
        active: impl Fn(&mut ClientSession, i64) -> MongoResult<()>,
    ) -> Result<State, StoreError> {
        if discord_id.is_some_and(|id| !valid_discord_id(id)) {
            return Err(StoreError::Invalid);
        }
        self.recover_mode(member, discord_id, active)
    }

    // `active` runs in the same transaction, with the generation of a member
    // who is one.
    fn recover_mode(
        &self,
        member: Member<'_>,
        discord_id: Option<&str>,
        active: impl Fn(&mut ClientSession, i64) -> MongoResult<()>,
    ) -> Result<State, StoreError> {
        self.transaction(member, |session, mut state| {
            self.refuse_banned(session, member, discord_id)?;
            if let Some(discord_id) = discord_id {
                self.bind_discord(session, member, discord_id, &mut state)?;
            }
            Ok(match state.membership {
                Membership::Inactive { generation, .. } => State::Inactive(generation),
                // Also during a timeout, which only limits what they may do.
                Membership::Active { generation, .. } => {
                    active(session, generation)?;
                    State::Active(generation)
                }
            })
        })
    }

    /// Request an explicit join. Replay the same request after a lost response,
    /// never a refreshed generation or a different admission method. This
    /// compatibility path does not bind or verify a canonical Discord identity.
    pub fn admit(&self, request: Request<'_>) -> Result<Admission, StoreError> {
        self.admit_checked(request, None, |_, _| Ok(()), |_, _| Ok(()))
    }

    /// Admit a member while transactionally binding or verifying the canonical
    /// Discord identity from the signed proof.
    pub fn admit_bound(
        &self,
        request: Request<'_>,
        discord_id: &str,
    ) -> Result<Admission, StoreError> {
        if !valid_discord_id(discord_id) {
            return Err(StoreError::Invalid);
        }
        self.admit_checked(request, Some(discord_id), |_, _| Ok(()), |_, _| Ok(()))
    }

    fn discord_owners(
        &self,
        session: &mut ClientSession,
        discord_id: &str,
    ) -> MongoResult<Vec<String>> {
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(doc! {
                "_id.origin": self.scope.origin,
                "_id.community": self.scope.community_id,
                // The index covers only rows where this is a string. MongoDB
                // uses it only for a query that says so too.
                "discord_id": {"$eq": discord_id, "$type": "string"},
            })
            .limit(2)
            .session(&mut *session)
            .run()?;
        let mut owners = Vec::new();
        while let Some(row) = cursor.next(&mut *session) {
            let row = row?;
            let key = row
                .get_document("_id")
                .map_err(|_| Error::custom(StoreError::Corrupt))?;
            let id = key
                .get_str("member")
                .map_err(|_| Error::custom(StoreError::Corrupt))?;
            let member = Member {
                scope: self.scope,
                id,
            };
            if !valid_member(member) || key != &rows::member_key(member) {
                return Err(Error::custom(StoreError::Corrupt));
            }
            let _ = rows::membership(member, Some(&row)).map_err(Error::custom)?;
            if rows::discord_id(&row).map_err(Error::custom)?.as_deref() != Some(discord_id) {
                return Err(Error::custom(StoreError::Corrupt));
            }
            owners.push(id.to_owned());
        }
        Ok(owners)
    }

    /// Bind a legacy row or verify an existing one-to-one canonical mapping.
    /// The caller must already be inside a transaction with `state` read from
    /// the same snapshot. Modern exact retries perform no write; only a legacy
    /// row without the field is atomically upgraded.
    fn bind_discord(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        discord_id: &str,
        state: &mut Snapshot<'_>,
    ) -> MongoResult<()> {
        let owners = self.discord_owners(session, discord_id)?;
        if owners.len() > 1 {
            return Err(Error::custom(StoreError::Corrupt));
        }
        match state.discord_id.as_deref() {
            Some(stored) if stored != discord_id => Err(Error::custom(StoreError::Conflict)),
            Some(_) => {
                if owners.len() != 1 || owners[0].as_str() != member.id {
                    return Err(Error::custom(StoreError::Corrupt));
                }
                Ok(())
            }
            None => {
                if let Some(owner) = owners.first() {
                    if owner.as_str() != member.id {
                        return Err(Error::custom(StoreError::Conflict));
                    }
                    return Err(Error::custom(StoreError::Corrupt));
                }
                if state.persisted {
                    let (active, generation) = match state.membership {
                        Membership::Inactive { generation, .. } => (false, generation),
                        Membership::Active { generation, .. } => (true, generation),
                    };
                    let id = rows::member_key(member);
                    let result = self
                        .db
                        .collection::<Document>("members")
                        .update_one(
                            doc! {
                                "_id": &id,
                                "active": active,
                                "generation": generation,
                                "discord_id": { "$exists": false },
                            },
                            doc! { "$set": { "discord_id": discord_id } },
                        )
                        .session(&mut *session)
                        .run()
                        .map_err(|error| member_write(error, true))?;
                    changed(result)?;
                }
                state.discord_id = Some(discord_id.to_owned());
                Ok(())
            }
        }
    }

    /// Recheck the persisted scoped mapping on every authorized operation.
    /// A missing or reassigned mapping denies; an ambiguous mapping is corrupt.
    pub(crate) fn verify_discord_binding(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        discord_id: &str,
    ) -> MongoResult<()> {
        if !valid_discord_id(discord_id) {
            return Err(Error::custom(StoreError::Denied));
        }
        let owners = self.discord_owners(session, discord_id)?;
        if owners.len() > 1 {
            return Err(Error::custom(StoreError::Corrupt));
        }
        match owners.first() {
            Some(owner) if owner.as_str() == member.id => Ok(()),
            _ => Err(Error::custom(StoreError::Denied)),
        }
    }

    /// Read one consistent owner snapshot in the same transaction as the
    /// caller's owner check. Absent or malformed state fails closed.
    pub(crate) fn ownership_state(
        &self,
        session: &mut ClientSession,
    ) -> MongoResult<OwnershipState> {
        let owner_row = self
            .read(session, "ownership", rows::key(self.scope))?
            .ok_or_else(|| Error::custom(StoreError::Denied))?;
        let owner = rows::ownership(self.scope, &owner_row).map_err(Error::custom)?;
        let mut active = rows::of_community(self.scope);
        active.insert("active", true);
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(active)
            .limit(257)
            .session(&mut *session)
            .run()?;
        let mut candidates = Vec::new();
        while let Some(row) = cursor.next(session) {
            let row = row?;
            let (id, generation) =
                rows::member_from_row(self.scope, &row).map_err(Error::custom)?;
            if id != owner.member.id {
                candidates.push((id, generation));
            }
        }
        if candidates.len() > 256 {
            return Err(Error::custom(StoreError::Corrupt));
        }
        candidates.sort();
        Ok(OwnershipState {
            owner: owner.member.id.to_owned(),
            owner_generation: owner.generation,
            revision: owner.revision,
            candidates,
        })
    }

    /// Read the exact current ownership binding without scanning candidates.
    /// A missing row denies; a malformed row is corrupt rather than absent.
    pub(crate) fn ownership_binding(
        &self,
        session: &mut ClientSession,
    ) -> MongoResult<(String, i64)> {
        let owner_row = self
            .read(session, "ownership", rows::key(self.scope))?
            .ok_or_else(|| Error::custom(StoreError::Denied))?;
        let owner = rows::ownership(self.scope, &owner_row).map_err(Error::custom)?;
        Ok((owner.member.id.to_owned(), owner.generation))
    }

    /// Whether a timeout is running for this member, also while they are exempt
    /// from it as an administrator. Ownership does not move to such a member.
    pub(crate) fn timeout_is_running(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        membership: Membership<'_>,
    ) -> MongoResult<bool> {
        let row = self.read(
            session,
            "member_timeouts",
            rows::timeout_key(self.scope, member.id),
        )?;
        let timeout = row
            .as_ref()
            .map(|row| rows::timeout(self.scope, member.id, row))
            .transpose()
            .map_err(Error::custom)?;
        let (Membership::Active { generation, .. } | Membership::Inactive { generation, .. }) =
            membership;
        if timeout
            .as_ref()
            .is_some_and(|entry| entry.generation > generation)
        {
            return Err(Error::custom(StoreError::Corrupt));
        }
        Ok(active_timeout(&timeout, DateTime::now().timestamp_millis()))
    }

    /// Persist the authenticated target's consent only while it matches the
    /// current ownership revision and active target generation, and no timeout
    /// is running for them. A later consent for the same target replaces the
    /// old one.
    pub(crate) fn consent_in_transaction(
        &self,
        session: &mut ClientSession,
        target: Member<'_>,
        target_generation: i64,
        expected_revision: i64,
    ) -> MongoResult<i64> {
        let owner_row = self
            .read(session, "ownership", rows::key(self.scope))?
            .ok_or_else(|| Error::custom(StoreError::Denied))?;
        let current = rows::ownership(self.scope, &owner_row).map_err(Error::custom)?;
        let target_row = self.read(session, "members", rows::member_key(target))?;
        let target_membership =
            rows::membership(target, target_row.as_ref()).map_err(Error::custom)?;
        let consent = plan_consent(
            current,
            target,
            target_generation,
            expected_revision,
            target_membership,
        )
        .ok_or_else(|| Error::custom(StoreError::Denied))?;
        // An administrator is exempt from a running timeout, but a consent
        // given now would still count after they lose the role and the timeout
        // ends. Refuse it, also when it repeats a stored one.
        if self.timeout_is_running(session, target, target_membership)? {
            return Err(Error::custom(StoreError::Denied));
        }
        // Only one consent is valid for a member at a time, so a repeat of the
        // stored one writes nothing. Otherwise a member could repeat it to
        // hold up every post and role change that needs the fence below. This
        // cannot restore a consent: a timeout that commits meanwhile still
        // deletes the stored row.
        let stored = self.read(
            session,
            "ownership_consents",
            rows::consent_key(self.scope, target),
        )?;
        if stored.is_some_and(|row| row == rows::consent_row(consent)) {
            return Ok(consent.revision);
        }
        // The caller checked the target's timeout in this snapshot. A timeout
        // that commits meanwhile finds no consent to delete, so without this
        // shared write both would commit and the consent would outlive the
        // timeout. The same holds for a departure.
        self.departure_fence(session)?;
        let result = self
            .db
            .collection::<Document>("ownership_consents")
            .replace_one(
                doc! { "_id": rows::consent_key(self.scope, target) },
                rows::consent_row(consent),
            )
            .upsert(true)
            .session(&mut *session)
            .run()?;
        if result.matched_count > 1 || (result.matched_count == 0 && result.upserted_id.is_none()) {
            return Err(Error::custom(StoreError::Unavailable));
        }
        Ok(consent.revision)
    }

    /// Decide who may transfer: the current owner, or the former owner who
    /// repeats an exact completed transfer. `None` denies.
    pub(crate) fn transfer_grant(
        &self,
        session: &mut ClientSession,
        actor_membership: Membership<'_>,
        request: OwnershipRequest<'_>,
        allow_retry: bool,
    ) -> MongoResult<Option<TransferGrant>> {
        let OwnershipRequest {
            actor,
            actor_generation,
            target,
            target_generation,
            expected_revision,
        } = request;
        let owner_row = self
            .read(session, "ownership", rows::key(self.scope))?
            .ok_or_else(|| Error::custom(StoreError::Denied))?;
        let current = rows::ownership(self.scope, &owner_row).map_err(Error::custom)?;
        let target_row = self.read(session, "members", rows::member_key(target))?;
        let target_membership =
            rows::membership(target, target_row.as_ref()).map_err(Error::custom)?;
        let target_timed_out = self.timeout_is_running(session, target, target_membership)?;
        // A retry is successful only when the exact target and next
        // revision are already durable. It still requires the actor's
        // active membership, preserving the owner-only authorization.
        if allow_retry
            && current.member == target
            && matches!(
                actor_membership,
                Membership::Active { receipt, generation }
                    if receipt.member == actor
                        && generation == actor_generation
                        && receipt.previous_generation.checked_add(1) == Some(generation)
            )
            && current.revision == expected_revision.checked_add(1).unwrap_or(-1)
            && self
                .db
                .collection::<Document>("audit")
                .find_one(doc! {
                    "event": "ownership_transferred", "from": actor.id, "to": target.id,
                    "fromGeneration": actor_generation, "toGeneration": target_generation,
                    "_id": { "scope": rows::key(self.scope), "revision": current.revision }
                })
                .session(&mut *session)
                .run()?
                .is_some()
        {
            return Ok(Some(TransferGrant::Completed(current.revision)));
        }

        // An active timeout for the target prevents a new transfer, even while
        // the target is exempt from it as an administrator. Check it before
        // consuming consent, so that a denied attempt cannot spend it.
        if target_timed_out {
            return Ok(None);
        }

        // Only the current owner can spend a recipient's consent. Otherwise a
        // different active member could consume it without authorization.
        if current.member != actor || current.generation != actor_generation {
            return Ok(None);
        }
        Ok(Some(TransferGrant::Proceed {
            owner_row,
            target_row,
        }))
    }

    /// Atomically consume consent and transfer the scoped owner after
    /// rechecking both active membership generations and the ownership
    /// revision. The original request is retained on an exact retry, so a lost
    /// response cannot write a second audit event. A non-retry attempt that
    /// consumes consent commits even when stale or otherwise denied, so that
    /// consent cannot be reused.
    pub(crate) fn transfer_in_transaction(
        &self,
        session: &mut ClientSession,
        actor_membership: Membership<'_>,
        request: OwnershipRequest<'_>,
        request_id: Option<&str>,
        granted: &TransferGrant,
    ) -> MongoResult<TransferOutcome> {
        let (owner_row, target_row) = match granted {
            TransferGrant::Completed(revision) => {
                return Ok(TransferOutcome::Committed {
                    revision: *revision,
                    retry: true,
                })
            }
            TransferGrant::Proceed {
                owner_row,
                target_row,
            } => (owner_row, target_row),
        };
        let target = request.target;
        let current = rows::ownership(self.scope, owner_row).map_err(Error::custom)?;
        let target_membership =
            rows::membership(target, target_row.as_ref()).map_err(Error::custom)?;
        let consent_row = self
            .db
            .collection::<Document>("ownership_consents")
            .find_one_and_delete(doc! { "_id": rows::consent_key(self.scope, target) })
            .session(&mut *session)
            .run()?;
        let Some(consent_row) = consent_row else {
            return Ok(TransferOutcome::Denied);
        };
        let consent = rows::consent(self.scope, target, &consent_row).map_err(Error::custom)?;

        // Share the membership CAS with departure so a target cannot be
        // deactivated after this snapshot and still receive ownership.
        self.departure_fence(session)?;
        if let Some(plan) = plan_transfer(
            current,
            request,
            actor_membership,
            target_membership,
            Some(consent),
        ) {
            let selector = doc! {
                "_id": rows::key(self.scope), "member": plan.before.member.id,
                "generation": plan.before.generation, "revision": plan.before.revision
            };
            let result = self
                .db
                .collection::<Document>("ownership")
                .replace_one(selector, rows::owner(plan.after))
                .session(&mut *session)
                .run()?;
            match (result.matched_count, result.modified_count) {
                (1, 1) => {}
                (0, 0) => return Ok(TransferOutcome::Denied),
                _ => return Err(Error::custom(StoreError::Unavailable)),
            }
            self.db
                .collection::<Document>("audit")
                .insert_one(doc! {
                    "_id": { "scope": rows::key(self.scope), "revision": plan.after.revision },
                    "event": "ownership_transferred", "from": plan.before.member.id,
                    "to": plan.after.member.id, "fromGeneration": plan.before.generation,
                    "toGeneration": plan.after.generation
                })
                .session(&mut *session)
                .run()?;
            if let Some(request_id) = request_id {
                let receipt = rows::TransferReceipt {
                    actor: request.actor.id.to_owned(),
                    actor_generation: request.actor_generation,
                    target: target.id.to_owned(),
                    target_generation: request.target_generation,
                    expected_revision: request.expected_revision,
                };
                // Two identical requests also compete for the ownership row,
                // so the loser runs again and finds this receipt.
                self.db
                    .collection::<Document>("audit")
                    .insert_one(rows::transfer_receipt_row(self.scope, request_id, &receipt))
                    .session(&mut *session)
                    .run()?;
            }
            return Ok(TransferOutcome::Committed {
                revision: plan.after.revision,
                retry: false,
            });
        }
        Ok(TransferOutcome::Denied)
    }

    // The port can veto a new admission inside the transaction (e.g. an
    // expired assertion or a full community). An exact retry for a modern
    // bound row does not write; the first binding of a legacy row is the sole
    // retry-time upgrade.
    fn admit_checked(
        &self,
        request: Request<'_>,
        discord_id: Option<&str>,
        before_commit: impl Fn(&mut ClientSession, bool) -> MongoResult<()>,
        active: impl Fn(&mut ClientSession, i64) -> MongoResult<()>,
    ) -> Result<Admission, StoreError> {
        self.transaction(request.member, |session, mut state| {
            // Before the join policy and any invite, which it does not spend.
            self.refuse_banned(session, request.member, discord_id)?;
            if let Some(discord_id) = discord_id {
                self.bind_discord(session, request.member, discord_id, &mut state)?;
            }
            // An exact retry does not depend on the invite still existing.
            let invite = match (state.membership, request.method, state.owner_invite) {
                // Until the owner has joined, no other invite admits anyone.
                (Membership::Inactive { .. }, Method::Invite(digest), Some(owner)) => {
                    (digest == owner.digest).then_some(Invite {
                        scope: self.scope,
                        digest,
                        remaining: 1,
                        expires_at_unix_ms: owner.expires,
                    })
                }
                (Membership::Inactive { .. }, Method::Invite(digest), None) => {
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
                Some(Plan::Retry { generation, .. }) => {
                    active(session, generation)?;
                    Ok(Admission::Retry(generation))
                }
                Some(Plan::Commit {
                    receipt,
                    generation,
                    spend,
                    ..
                }) => {
                    let first = !state.persisted;
                    self.commit(session, state, receipt, generation, spend)?;
                    before_commit(session, first)?;
                    active(session, generation)?;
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
        self.still_wanted()?;
        let row = self
            .db
            .collection::<Document>(collection)
            .find_one(doc! { "_id": &id })
            .session(&mut *session)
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
        let deadline = match &self.attempt {
            Some(attempt) => attempt.clone(),
            None => Attempt::within(DEFAULT_TIME),
        };
        let mut attempt = || {
            run_transaction(&self.db, &mut session, &deadline, |session| {
                let scope = self
                    .read(session, "policies", rows::key(self.scope))?
                    .ok_or_else(|| Error::custom(StoreError::Denied))?;
                let (policy, joins) = rows::policy(self.scope, &scope).map_err(Error::custom)?;
                let owner_invite = rows::owner_invite(&scope).map_err(Error::custom)?;
                let row = self.read(session, "members", rows::member_key(member))?;
                let membership = rows::membership(member, row.as_ref()).map_err(Error::custom)?;
                let discord_id = row
                    .as_ref()
                    .map(rows::discord_id)
                    .transpose()
                    .map_err(Error::custom)?
                    .flatten();
                let timeout_row = self.read(
                    session,
                    "member_timeouts",
                    rows::timeout_key(self.scope, member.id),
                )?;
                let timeout = timeout_row
                    .as_ref()
                    .map(|row| rows::timeout(self.scope, member.id, row))
                    .transpose()
                    .map_err(Error::custom)?;
                let current_generation = match &membership {
                    Membership::Active { generation, .. }
                    | Membership::Inactive { generation, .. } => *generation,
                };
                if timeout
                    .as_ref()
                    .is_some_and(|entry| entry.generation > current_generation)
                {
                    return Err(Error::custom(StoreError::Corrupt));
                }
                // As in Discord, a running timeout has no effect while the
                // member owns the community or is an administrator.
                let timeout = match membership {
                    Membership::Active { generation, .. }
                        if active_timeout(&timeout, DateTime::now().timestamp_millis())
                            && self.exempt_from_timeouts(session, member.id, generation)? =>
                    {
                        None
                    }
                    _ => timeout,
                };
                operation(
                    session,
                    Snapshot {
                        policy,
                        direct: scope.get_bool("direct") == Ok(true),
                        owner_invite,
                        joins,
                        membership,
                        persisted: row.is_some(),
                        discord_id,
                        timeout,
                    },
                )
            })
        };

        // Transient transactions and unknown commits are retried separately.
        // Only a failed comparison gets one fresh application attempt.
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
        let mut policy = doc! {
            "_id": rows::key(self.scope), "direct": state.direct, "joins": state.joins
        };
        let mut change = doc! { "$inc": { "joins": 1 } };
        match state.owner_invite {
            None => {
                policy.insert("owner_invite", doc! { "$exists": false });
            }
            // The plan already matched the digest. The same write spends the
            // invite and opens the community to the stored policy.
            Some(invite) => {
                policy.insert("owner_invite", rows::owner_invite_row(invite));
                policy.insert(
                    "$expr",
                    doc! { "$gt": ["$owner_invite.expires", { "$toLong": "$$NOW" }] },
                );
                change.insert("$unset", doc! { "owner_invite": "" });
            }
        }
        changed(
            self.db
                .collection::<Document>("policies")
                .update_one(policy, change)
                .session(&mut *session)
                .run()?,
        )?;

        if let Some(invite) = spend.filter(|_| state.owner_invite.is_none()) {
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
        let active = match state.discord_id.as_deref() {
            Some(discord_id) => rows::active_bound(receipt, generation, discord_id),
            None => rows::active(receipt, generation),
        };
        if state.persisted {
            let mut selector = doc! {
                "_id": &id, "active": false, "generation": receipt.previous_generation
            };
            match state.discord_id.as_deref() {
                Some(discord_id) => {
                    selector.insert("discord_id", discord_id);
                }
                None => {
                    selector.insert("discord_id", doc! { "$exists": false });
                }
            }
            let result = members
                .replace_one(selector, active)
                .session(&mut *session)
                .run()
                .map_err(|error| member_write(error, state.discord_id.is_some()))?;
            changed(result)?;
            self.forget_interest(session, receipt.member.id)?;
        } else {
            members
                .insert_one(active)
                .session(&mut *session)
                .run()
                .map_err(|error| member_write(error, state.discord_id.is_some()))?;
        }
        self.db
            .collection::<Document>("audit")
            .insert_one(doc! {
                "_id": { "member": id, "generation": generation }, "event": "joined"
            })
            .session(&mut *session)
            .run()?;
        self.ask_newcomer(session, receipt.member, generation)?;
        if state.joins == 0 {
            match self.read(session, "ownership", rows::key(self.scope))? {
                Some(row) => {
                    rows::ownership(self.scope, &row).map_err(Error::custom)?;
                    if state.owner_invite.is_some() {
                        return Err(Error::custom(StoreError::Corrupt));
                    }
                }
                None => {
                    self.db
                        .collection::<Document>("ownership")
                        .insert_one(rows::owner(Owner {
                            member: receipt.member,
                            generation,
                            revision: 0,
                        }))
                        .session(&mut *session)
                        .run()?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
