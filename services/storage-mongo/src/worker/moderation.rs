//! Durable member timeouts, kicks and their scoped moderation receipts.
//!
//! Timeout rows retain the request that last changed them and are never
//! deleted on expiry or generation replacement. An unexpired row applies to
//! every later generation of the member, so a kick and rejoin cannot clear it.
//! Authorization, application and observation all re-read the strict row inside
//! the same transaction as the membership and ownership checks.

use super::{
    access::Moderator,
    audit_log::{Action, Change, Entry},
    corrupt, pairwise, rows, ClientSession, DateTime, Document, Error, ErrorKind, Member,
    Membership, MongoResult, Store, StoreError, WriteFailure, MAX_GENERATION, MAX_MEMBERS,
};
use crate::{changed, CompareMiss};
use intercord_storage::{
    moderation::valid_reason,
    roles::{self, MemberDecision},
};
use mongodb::bson::doc;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub(super) enum TimeoutOutcome {
    Committed {
        until: i64,
        revision: i64,
        retry: bool,
    },
    Denied,
    Conflict,
}

/// The outcome of a kick or of removing a timeout.
pub(super) enum ActionOutcome {
    Committed { revision: i64, retry: bool },
    Denied,
    Conflict,
}

pub(super) fn duplicate_key(error: &Error) -> bool {
    matches!(
        error.kind.as_ref(),
        ErrorKind::Write(WriteFailure::WriteError(write)) if write.code == 11000
    )
}

/// One request to act on a member. The policy has already checked the actor's
/// permission.
pub(super) struct ActionRequest<'a> {
    pub(super) actor: &'a str,
    pub(super) actor_generation: i64,
    pub(super) target: &'a str,
    /// Missing for an action on the person and not on one membership.
    pub(super) target_generation: Option<i64>,
    pub(super) reason: Option<&'a str>,
    pub(super) request_id: &'a str,
}

impl ActionRequest<'_> {
    pub(super) fn valid(&self) -> bool {
        pairwise(self.actor)
            && (1..=MAX_GENERATION).contains(&self.actor_generation)
            && pairwise(self.target)
            && self
                .target_generation
                .is_none_or(|generation| (1..=MAX_GENERATION).contains(&generation))
            && self.reason.is_none_or(valid_reason)
            && valid_request_id(self.request_id)
    }

    /// Whether this is an exact repeat of the request that left the receipt.
    fn repeats(&self, receipt: &rows::ActionReceipt) -> bool {
        receipt.actor == self.actor
            && receipt.actor_generation == self.actor_generation
            && receipt.target == self.target
            && self
                .target_generation
                .is_none_or(|generation| generation == receipt.target_generation)
            && receipt.reason.as_deref() == self.reason
    }

    pub(super) fn receipt(
        &self,
        event: rows::ActionEvent,
        target_generation: i64,
        revision: i64,
    ) -> rows::ActionReceipt {
        rows::ActionReceipt {
            event,
            actor: self.actor.to_owned(),
            actor_generation: self.actor_generation,
            target: self.target.to_owned(),
            target_generation,
            revision,
            reason: self.reason.map(str::to_owned),
            request_id: self.request_id.to_owned(),
        }
    }
}

fn valid_request_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// Discord's name and form for the end of a timeout. Nothing if it stays the same.
fn timeout_change(old: Option<i64>, new: Option<i64>) -> MongoResult<Option<Change>> {
    if old == new {
        return Ok(None);
    }
    let text = |until: Option<i64>| {
        until
            .map(|until| DateTime::from_millis(until).try_to_rfc3339_string())
            .transpose()
            .map_err(|_| corrupt())
    };
    Ok(Some(Change {
        key: "communication_disabled_until".to_owned(),
        old: text(old)?,
        new: text(new)?,
    }))
}

impl Store<'_> {
    /// Apply a timeout for one active, exact-generation member.
    pub(super) fn apply_timeout_in_transaction(
        &self,
        session: &mut ClientSession,
        moderator: &Moderator,
        request: &ActionRequest<'_>,
        duration_seconds: i64,
    ) -> MongoResult<TimeoutOutcome> {
        let Some(target_generation) = request.target_generation else {
            return Err(Error::custom(StoreError::Invalid));
        };
        if !request.valid() || !(1..=rows::MAX_TIMEOUT_SECONDS).contains(&duration_seconds) {
            return Err(Error::custom(StoreError::Invalid));
        }
        let &ActionRequest {
            actor,
            actor_generation,
            target,
            reason,
            request_id,
            ..
        } = request;

        if moderator.decision == MemberDecision::Denied {
            return Ok(TimeoutOutcome::Denied);
        }

        // Parse the target row before any receipt shortcut. Expired and
        // stale-generation rows are retained, but malformed state never
        // becomes indistinguishable from an absent timeout.
        let timeout_row = self.read(
            session,
            "member_timeouts",
            rows::timeout_key(self.scope, target),
        )?;
        let current = timeout_row
            .as_ref()
            .map(|row| rows::timeout(self.scope, target, row))
            .transpose()
            .map_err(Error::custom)?;

        // An exact committed request is idempotent and writes nothing. Any
        // reuse of the same scoped request ID with different intent conflicts.
        // This also answers for a target who is now protected, as kicks do,
        // so a later role change cannot hide the result of an accepted request.
        let receipt_row = self.read(
            session,
            "audit",
            rows::timeout_receipt_key(self.scope, request_id),
        )?;
        if let Some(row) = receipt_row.as_ref() {
            let receipt =
                rows::timeout_receipt(self.scope, request_id, row).map_err(Error::custom)?;
            if receipt.actor != actor
                || receipt.actor_generation != actor_generation
                || receipt.target != target
                || receipt.target_generation != target_generation
                || receipt.duration_seconds != duration_seconds
                || receipt.reason.as_deref() != reason
            {
                return Ok(TimeoutOutcome::Conflict);
            }
            return Ok(TimeoutOutcome::Committed {
                until: receipt.until,
                revision: receipt.revision,
                retry: true,
            });
        }

        // A new timeout and a change to a running one follow the same rule.
        // The shared fence below serializes this decision with role changes
        // and ownership transfers.
        if !matches!(
            moderator.decision,
            MemberDecision::Allowed | MemberDecision::OnlyShortenTimeout
        ) {
            return Ok(TimeoutOutcome::Denied);
        }
        let target_member = Member {
            scope: self.scope,
            id: target,
        };
        let target_row = self.read(session, "members", rows::member_key(target_member))?;
        let Some(target_row) = target_row else {
            return Ok(TimeoutOutcome::Denied);
        };
        let membership =
            rows::membership(target_member, Some(&target_row)).map_err(Error::custom)?;
        match membership {
            Membership::Active { generation, .. } if generation == target_generation => {}
            Membership::Active { .. } | Membership::Inactive { .. } => {
                return Ok(TimeoutOutcome::Conflict);
            }
        }
        if current
            .as_ref()
            .is_some_and(|entry| entry.generation > target_generation)
        {
            return Err(Error::custom(StoreError::Corrupt));
        }

        let now = DateTime::now().timestamp_millis();
        let duration_ms = duration_seconds.checked_mul(1_000).ok_or_else(corrupt)?;
        let until = now
            .checked_add(duration_ms)
            .filter(|value| (1..=rows::MAX_MEMBER_VALUE).contains(value))
            .ok_or_else(corrupt)?;
        // An administrator cannot be given a timeout, but immunity must not
        // keep a running one from being shortened or ended.
        if moderator.decision == MemberDecision::OnlyShortenTimeout
            && !current
                .as_ref()
                .is_some_and(|entry| now < entry.until && until < entry.until)
        {
            return Ok(TimeoutOutcome::Denied);
        }
        // A carried-over timeout is observed under the new generation, so its
        // revision must keep advancing when that generation is changed.
        let revision = match current.as_ref() {
            Some(entry) => entry
                .revision
                .checked_add(1)
                .filter(|revision| *revision <= rows::MAX_MEMBER_VALUE)
                .ok_or_else(corrupt)?,
            None => 0,
        };

        // Serialize with departure, ownership transfer and other timeout
        // applications before replacing the row and inserting its receipt.
        self.departure_fence(session)?;
        // Applying a timeout invalidates any pending ownership consent for
        // this target in the same transaction. After expiry the target must
        // consent again before an owner can transfer ownership to them.
        self.db
            .collection::<Document>("ownership_consents")
            .delete_one(doc! { "_id": rows::consent_key(self.scope, target_member) })
            .session(&mut *session)
            .run()?;
        let record = rows::TimeoutRecord {
            member: target.to_owned(),
            generation: target_generation,
            until,
            revision,
            request_id: request_id.to_owned(),
        };
        let stored = self
            .db
            .collection::<Document>("member_timeouts")
            .replace_one(
                doc! { "_id": rows::timeout_key(self.scope, target) },
                rows::timeout_row(self.scope, &record),
            )
            .upsert(true)
            .session(&mut *session)
            .run()
            .map_err(|error| {
                if duplicate_key(&error) {
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        if stored.matched_count > 1 || (stored.matched_count == 0 && stored.upserted_id.is_none()) {
            return Err(Error::custom(StoreError::Unavailable));
        }

        let receipt = rows::TimeoutReceipt {
            actor: actor.to_owned(),
            actor_generation,
            target: target.to_owned(),
            target_generation,
            duration_seconds,
            until,
            revision,
            reason: reason.map(str::to_owned),
            request_id: request_id.to_owned(),
        };
        self.db
            .collection::<Document>("audit")
            .insert_one(rows::timeout_receipt_row(self.scope, &receipt))
            .session(&mut *session)
            .run()
            .map_err(|error| {
                if duplicate_key(&error) {
                    // A concurrent identical apply committed first. Abort
                    // this transaction and let Store::transaction retry once,
                    // where the durable receipt becomes the exact retry reply.
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        let running = current.filter(|entry| now < entry.until);
        let change = timeout_change(running.map(|entry| entry.until), Some(until))?;
        if let Some(change) = change {
            self.log(
                session,
                Entry {
                    action: Action::Member,
                    actor: Some(actor),
                    target: Some(target),
                    channel: None,
                    reason,
                    count: None,
                    changes: vec![change],
                },
            )?;
        }

        Ok(TimeoutOutcome::Committed {
            until,
            revision,
            retry: false,
        })
    }

    /// The stored result of an exact committed request, which is idempotent and
    /// writes nothing. Any other use of the same request ID conflicts. Ask for
    /// it before the hierarchy, because a departed target has no roles left to
    /// compare and a later role change must not hide an accepted result.
    pub(super) fn action_receipt(
        &self,
        session: &mut ClientSession,
        event: rows::ActionEvent,
        request: &ActionRequest<'_>,
    ) -> MongoResult<Option<ActionOutcome>> {
        let row = self.read(
            session,
            "audit",
            rows::action_receipt_key(self.scope, event, request.request_id),
        )?;
        let Some(row) = row else {
            return Ok(None);
        };
        let receipt = rows::action_receipt(self.scope, event, request.request_id, &row)
            .map_err(Error::custom)?;
        Ok(Some(if request.repeats(&receipt) {
            ActionOutcome::Committed {
                revision: receipt.revision,
                retry: true,
            }
        } else {
            ActionOutcome::Conflict
        }))
    }

    /// Save the receipt of a completed action, and its entry in the audit log.
    pub(super) fn commit_action(
        &self,
        session: &mut ClientSession,
        receipt: &rows::ActionReceipt,
        action: Action,
        changes: Vec<Change>,
    ) -> MongoResult<ActionOutcome> {
        self.db
            .collection::<Document>("audit")
            .insert_one(rows::action_receipt_row(self.scope, receipt))
            .session(&mut *session)
            .run()
            .map_err(|error| {
                if duplicate_key(&error) {
                    // A concurrent identical request committed first. Abort and
                    // retry once to return its durable receipt.
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        self.log(
            session,
            Entry {
                action,
                actor: Some(&receipt.actor),
                target: Some(&receipt.target),
                channel: None,
                reason: receipt.reason.as_deref(),
                count: None,
                changes,
            },
        )?;
        Ok(ActionOutcome::Committed {
            revision: receipt.revision,
            retry: false,
        })
    }

    /// Remove one active, exact-generation member.
    pub(super) fn kick_in_transaction(
        &self,
        session: &mut ClientSession,
        moderator: &Moderator,
        request: &ActionRequest<'_>,
    ) -> MongoResult<ActionOutcome> {
        let Some(target_generation) = request.target_generation else {
            return Err(Error::custom(StoreError::Invalid));
        };
        if !request.valid() {
            return Err(Error::custom(StoreError::Invalid));
        }
        if moderator.decision == MemberDecision::Denied {
            return Ok(ActionOutcome::Denied);
        }
        let event = rows::ActionEvent::Kicked;
        if let Some(outcome) = self.action_receipt(session, event, request)? {
            return Ok(outcome);
        }
        if moderator.decision != MemberDecision::Allowed {
            return Ok(ActionOutcome::Denied);
        }
        let member = Member {
            scope: self.scope,
            id: request.target,
        };
        let Some(row) = self.read(session, "members", rows::member_key(member))? else {
            return Ok(ActionOutcome::Denied);
        };
        if !matches!(
            rows::membership(member, Some(&row)).map_err(Error::custom)?,
            Membership::Active { generation, .. } if generation == target_generation
        ) {
            return Ok(ActionOutcome::Conflict);
        }

        // The timeout row is left alone. It keeps binding this member until its
        // original expiry, whatever generation a rejoin starts.
        let revision = self.depart(session, member, target_generation, "kicked")?;
        let receipt = request.receipt(event, target_generation, revision);
        self.commit_action(session, &receipt, Action::Kick, vec![])
    }

    /// End the running timeout of one active, exact-generation member at once.
    /// Whoever may act on the member by rank can do so, also while the member
    /// is exempt from it as an administrator.
    pub(super) fn remove_timeout_in_transaction(
        &self,
        session: &mut ClientSession,
        moderator: &Moderator,
        request: &ActionRequest<'_>,
    ) -> MongoResult<ActionOutcome> {
        let Some(target_generation) = request.target_generation else {
            return Err(Error::custom(StoreError::Invalid));
        };
        if !request.valid() {
            return Err(Error::custom(StoreError::Invalid));
        }
        if moderator.decision == MemberDecision::Denied {
            return Ok(ActionOutcome::Denied);
        }
        let event = rows::ActionEvent::TimeoutRemoved;
        if let Some(outcome) = self.action_receipt(session, event, request)? {
            return Ok(outcome);
        }
        if moderator.decision == MemberDecision::TargetProtected {
            return Ok(ActionOutcome::Denied);
        }
        let member = Member {
            scope: self.scope,
            id: request.target,
        };
        let Some(row) = self.read(session, "members", rows::member_key(member))? else {
            return Ok(ActionOutcome::Denied);
        };
        let membership = rows::membership(member, Some(&row)).map_err(Error::custom)?;
        // Serialize with other changes to the timeout, role changes, departures
        // and ownership transfers. Do it before looking for the timeout: one whose
        // commit is still open is not there yet, and would come after the answer.
        self.departure_fence(session)?;
        // Nothing to end is a conflict, so that a moderator who acts on an old
        // list learns that it is old.
        if !matches!(
            membership,
            Membership::Active { generation, .. } if generation == target_generation
        ) || !self.timeout_is_running(session, member, membership)?
        {
            return Ok(ActionOutcome::Conflict);
        }
        let key = rows::timeout_key(self.scope, request.target);
        let row = self
            .read(session, "member_timeouts", key.clone())?
            .ok_or_else(corrupt)?;
        let current = rows::timeout(self.scope, request.target, &row).map_err(Error::custom)?;
        let revision = current
            .revision
            .checked_add(1)
            .filter(|revision| *revision <= rows::MAX_MEMBER_VALUE)
            .ok_or_else(corrupt)?;

        // The row stays, as it does after its expiry.
        let record = rows::TimeoutRecord {
            member: request.target.to_owned(),
            generation: target_generation,
            until: DateTime::now().timestamp_millis(),
            revision,
            request_id: request.request_id.to_owned(),
        };
        let stored = self
            .db
            .collection::<Document>("member_timeouts")
            .replace_one(
                doc! { "_id": key, "revision": current.revision },
                rows::timeout_row(self.scope, &record),
            )
            .session(&mut *session)
            .run()?;
        changed(stored)?;
        let ended = timeout_change(Some(current.until), None)?;
        let receipt = request.receipt(event, target_generation, revision);
        let ended = ended.into_iter().collect();
        self.commit_action(session, &receipt, Action::Member, ended)
    }

    /// Whether the owner's position or a current administrator role exempts
    /// this active member from a timeout that is still running.
    pub(crate) fn exempt_from_timeouts(
        &self,
        session: &mut ClientSession,
        member: &str,
        generation: i64,
    ) -> MongoResult<bool> {
        let (owner, owner_generation) = self.ownership_binding(session)?;
        let config = self.roles(session)?;
        Ok(roles::exempt_from_timeouts(
            &config,
            (member, generation),
            (&owner, owner_generation),
        ))
    }

    /// Authoritative observation for a moderator, whom the policy has checked.
    /// Every scoped timeout row is parsed, including expired and
    /// older-generation rows. An unexpired timeout is returned under the
    /// member's current active generation, which is the one to change it for.
    /// The list is the same for every moderator. It includes members the actor
    /// cannot act on, because hiding a running timeout would show that member
    /// as free. It also includes administrators, whose timeout applies again
    /// if they lose the role before it expires.
    pub(super) fn observe_timeouts(&self, session: &mut ClientSession) -> MongoResult<Value> {
        let scope = rows::of_community(self.scope);
        let mut members = BTreeMap::new();
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(scope.clone())
            .limit(MAX_MEMBERS as i64 + 1)
            .session(&mut *session)
            .run()?;
        while let Some(row) = cursor.next(session) {
            let row = row?;
            if members.len() >= MAX_MEMBERS as usize {
                return Err(corrupt());
            }
            let id = row
                .get_document("_id")
                .and_then(|key| key.get_str("member"))
                .map_err(|_| corrupt())?;
            let member = Member {
                scope: self.scope,
                id,
            };
            if !pairwise(id)
                || !row
                    .get_document("_id")
                    .is_ok_and(|key| key.iter().eq(rows::member_key(member).iter()))
            {
                return Err(corrupt());
            }
            let membership = rows::membership(member, Some(&row)).map_err(Error::custom)?;
            let entry = match membership {
                Membership::Active { generation, .. } => (true, generation),
                Membership::Inactive { generation, .. } => (false, generation),
            };
            if members.insert(id.to_owned(), entry).is_some() {
                return Err(corrupt());
            }
        }

        let now = DateTime::now().timestamp_millis();
        let mut seen = BTreeSet::new();
        let mut timeouts = Vec::new();
        let mut cursor = self
            .db
            .collection::<Document>("member_timeouts")
            .find(scope)
            .limit(MAX_MEMBERS as i64 + 1)
            .session(&mut *session)
            .run()?;
        while let Some(row) = cursor.next(session) {
            let row = row?;
            if seen.len() >= MAX_MEMBERS as usize {
                return Err(corrupt());
            }
            let entry = rows::timeout_from_row(self.scope, &row).map_err(Error::custom)?;
            if !seen.insert(entry.member.clone()) {
                return Err(corrupt());
            }
            let Some(&(active, generation)) = members.get(&entry.member) else {
                return Err(corrupt());
            };
            if entry.generation > generation {
                return Err(corrupt());
            }
            if active && now < entry.until {
                let value = json!({
                    "member": &entry.member,
                    "generation": generation,
                    "until": entry.until,
                    "revision": entry.revision
                });
                timeouts.push((entry.member, value));
            }
        }
        timeouts.sort_by(|left, right| left.0.cmp(&right.0));
        let timeouts = timeouts
            .into_iter()
            .map(|(_, value)| value)
            .collect::<Vec<_>>();
        let members = members
            .into_iter()
            .filter_map(|(member, (active, generation))| {
                active.then(|| json!({"member": member, "generation": generation}))
            })
            .collect::<Vec<_>>();
        Ok(json!({
            "ok": true,
            "members": members,
            "timeouts": timeouts
        }))
    }
}

#[cfg(test)]
#[test]
fn a_timeout_with_the_same_end_is_no_change() {
    let end = 1_800_000_000_000;
    assert_eq!(timeout_change(Some(end), Some(end)).unwrap(), None);
    for (old, new) in [
        (None, Some(end)),
        (Some(end), Some(end + 1)),
        (Some(end), None),
    ] {
        let change = timeout_change(old, new).unwrap().unwrap();
        assert_eq!(
            (change.old.is_some(), change.new.is_some()),
            (old.is_some(), new.is_some())
        );
        assert_ne!(change.old, change.new);
    }
}
