//! Durable member timeouts, kicks and their scoped moderation receipts.
//!
//! Timeout rows retain the request that last changed them and are never
//! deleted on expiry or generation replacement. An unexpired row applies to
//! every later generation of the member, so a kick and rejoin cannot clear it.
//! Authorization, application and observation all re-read the strict row inside
//! the same transaction as the membership and ownership checks.

use super::{
    corrupt, pairwise, rows, ClientSession, DateTime, Document, Error, ErrorKind, Member,
    Membership, MongoResult, Store, StoreError, WriteFailure, MAX_GENERATION, MAX_MEMBERS,
};
use crate::CompareMiss;
use intercord_storage::roles::{self, MemberAction, MemberDecision};
use mongodb::bson::doc;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub(super) enum TimeoutOutcome {
    Committed {
        until: i64,
        revision: i64,
        retry: bool,
        active_generation: bool,
    },
    Denied,
    Conflict,
}

pub(super) enum KickOutcome {
    Committed { revision: i64, retry: bool },
    Denied,
    Conflict,
}

fn duplicate_key(error: &Error) -> bool {
    matches!(
        error.kind.as_ref(),
        ErrorKind::Write(WriteFailure::WriteError(write)) if write.code == 11000
    )
}

fn valid_request_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

impl Store<'_> {
    /// Apply a timeout for one active, exact-generation member. The caller has
    /// already authenticated the actor and established the active grant.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_timeout_in_transaction(
        &self,
        session: &mut ClientSession,
        actor: &str,
        actor_generation: i64,
        target: &str,
        target_generation: i64,
        duration_seconds: i64,
        request_id: &str,
    ) -> MongoResult<TimeoutOutcome> {
        if !pairwise(actor)
            || !(1..=MAX_GENERATION).contains(&actor_generation)
            || !pairwise(target)
            || !(1..=MAX_GENERATION).contains(&target_generation)
            || !(1..=rows::MAX_TIMEOUT_SECONDS).contains(&duration_seconds)
            || !valid_request_id(request_id)
        {
            return Err(Error::custom(StoreError::Invalid));
        }

        let (owner, owner_generation) = self.ownership_binding(session)?;
        let config = self.roles(session)?;
        let owner = (owner.as_str(), owner_generation);
        let decision = roles::decide_member_action(
            &config,
            MemberAction::TimeOut,
            (actor, actor_generation),
            (target, target_generation),
            owner,
        );
        if decision == MemberDecision::Denied {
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
            {
                return Ok(TimeoutOutcome::Conflict);
            }
            let active_generation = current.as_ref().is_some_and(|entry| {
                entry.generation == target_generation
                    && DateTime::now().timestamp_millis() < entry.until
                    && !roles::exempt_from_timeouts(&config, (target, target_generation), owner)
            });
            return Ok(TimeoutOutcome::Committed {
                until: receipt.until,
                revision: receipt.revision,
                retry: true,
                active_generation,
            });
        }

        // A new timeout and a change to a running one follow the same rule.
        // The shared fence below serializes this decision with role changes
        // and ownership transfers.
        if !matches!(
            decision,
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
        if decision == MemberDecision::OnlyShortenTimeout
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
            request_id: request_id.to_owned(),
        };
        self.db
            .collection::<Document>("audit")
            .insert_one(rows::timeout_receipt_row(self.scope, &receipt))
            .session(session)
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

        Ok(TimeoutOutcome::Committed {
            until,
            revision,
            retry: false,
            active_generation: decision == MemberDecision::Allowed,
        })
    }

    /// Remove one active, exact-generation member. The caller has already
    /// authenticated the actor and established the active grant.
    pub(super) fn kick_in_transaction(
        &self,
        session: &mut ClientSession,
        actor: &str,
        actor_generation: i64,
        target: &str,
        target_generation: i64,
        request_id: &str,
    ) -> MongoResult<KickOutcome> {
        if !pairwise(actor)
            || !(1..=MAX_GENERATION).contains(&actor_generation)
            || !pairwise(target)
            || !(1..=MAX_GENERATION).contains(&target_generation)
            || !valid_request_id(request_id)
        {
            return Err(Error::custom(StoreError::Invalid));
        }

        let (owner, owner_generation) = self.ownership_binding(session)?;
        let config = self.roles(session)?;
        let decision = roles::decide_member_action(
            &config,
            MemberAction::Kick,
            (actor, actor_generation),
            (target, target_generation),
            (&owner, owner_generation),
        );
        if decision == MemberDecision::Denied {
            return Ok(KickOutcome::Denied);
        }

        // An exact committed request is idempotent and writes nothing, even
        // after the target rejoins. Check it before the hierarchy because a
        // departed target no longer has any roles to compare.
        let receipt_row = self.read(
            session,
            "audit",
            rows::kick_receipt_key(self.scope, request_id),
        )?;
        if let Some(row) = receipt_row.as_ref() {
            let receipt = rows::kick_receipt(self.scope, request_id, row).map_err(Error::custom)?;
            if receipt.actor != actor
                || receipt.actor_generation != actor_generation
                || receipt.target != target
                || receipt.target_generation != target_generation
            {
                return Ok(KickOutcome::Conflict);
            }
            return Ok(KickOutcome::Committed {
                revision: receipt.revision,
                retry: true,
            });
        }

        if decision != MemberDecision::Allowed {
            return Ok(KickOutcome::Denied);
        }
        let member = Member {
            scope: self.scope,
            id: target,
        };
        let Some(row) = self.read(session, "members", rows::member_key(member))? else {
            return Ok(KickOutcome::Denied);
        };
        if !matches!(
            rows::membership(member, Some(&row)).map_err(Error::custom)?,
            Membership::Active { generation, .. } if generation == target_generation
        ) {
            return Ok(KickOutcome::Conflict);
        }

        // The timeout row is left alone. It keeps binding this member until its
        // original expiry, whatever generation a rejoin starts.
        let revision = self.depart(session, member, target_generation, "kicked")?;
        let receipt = rows::KickReceipt {
            actor: actor.to_owned(),
            actor_generation,
            target: target.to_owned(),
            target_generation,
            revision,
            request_id: request_id.to_owned(),
        };
        self.db
            .collection::<Document>("audit")
            .insert_one(rows::kick_receipt_row(self.scope, &receipt))
            .session(session)
            .run()
            .map_err(|error| {
                if duplicate_key(&error) {
                    // A concurrent identical kick committed first. Abort and
                    // retry once to return its durable receipt.
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        Ok(KickOutcome::Committed {
            revision,
            retry: false,
        })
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

    /// Authoritative moderation observation for an exact-generation owner or
    /// moderator. Every scoped timeout row is parsed, including expired and
    /// older-generation rows. An unexpired timeout is returned under the
    /// member's current active generation, which is the one to change it for.
    /// The list is the same for every moderator. It includes members the actor
    /// cannot act on, because hiding a running timeout would show that member
    /// as free. It also includes administrators, whose timeout applies again
    /// if they lose the role before it expires.
    pub(super) fn observe_timeouts(
        &self,
        session: &mut ClientSession,
        actor: &str,
        actor_generation: i64,
    ) -> MongoResult<Option<Value>> {
        let (owner, owner_generation) = self.ownership_binding(session)?;
        let config = self.roles(session)?;
        if !roles::can_moderate(
            &config,
            Some((actor, actor_generation)),
            Some((&owner, owner_generation)),
        ) {
            return Ok(None);
        }

        let scope = doc! {
            "_id.origin": self.scope.origin,
            "_id.community": self.scope.community_id
        };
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
        Ok(Some(json!({
            "ok": true,
            "members": members,
            "timeouts": timeouts
        })))
    }
}
