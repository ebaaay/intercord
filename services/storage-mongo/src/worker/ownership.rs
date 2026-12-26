//! Reading, accepting and transferring ownership.
use super::{denied, pairwise, wire::Digest, Failure, Reply, Worker, MAX_GENERATION};
use crate::TransferOutcome;
use intercord_storage::admission::Member;
use serde::Deserialize;
use serde_json::json;
use std::cell::Cell;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ownership {
    pub session: Digest,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ConsentOwnership {
    pub session: Digest,
    pub revision: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TransferOwnership {
    pub session: Digest,
    pub target: String,
    pub target_generation: i64,
    pub revision: i64,
}

#[derive(Clone)]
pub(super) struct TransferReceipt {
    target: String,
    target_generation: i64,
    revision: i64,
}

impl Worker<'_> {
    pub(super) fn ownership(&self, Ownership { session }: Ownership) -> Reply {
        self.authorized(session, |session, grant| {
            let state = self.store.ownership_state(session)?;
            if state.revision > MAX_GENERATION {
                return Err(denied());
            }
            let targets = if state.owner == grant.member {
                if state.owner_generation != grant.revision {
                    return Err(denied());
                }
                state
                    .candidates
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

    pub(super) fn consent_ownership(
        &self,
        ConsentOwnership { session, revision }: ConsentOwnership,
    ) -> Reply {
        if !(0..=MAX_GENERATION).contains(&revision) {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |session, grant| {
            let target = Member {
                scope: self.store.scope,
                id: &grant.member,
            };
            let accepted =
                self.store
                    .consent_in_transaction(session, target, grant.revision, revision)?;
            Ok(Ok(json!({
                "ok": true,
                "member": grant.member,
                "generation": grant.revision,
                "revision": accepted
            })))
        })
    }

    pub(super) fn transfer_ownership(
        &mut self,
        TransferOwnership {
            session,
            target,
            target_generation,
            revision,
        }: TransferOwnership,
    ) -> Reply {
        if !pairwise(&target)
            || !(1..=MAX_GENERATION - 1).contains(&target_generation)
            || !(0..=MAX_GENERATION).contains(&revision)
        {
            return Err(Failure::Invalid);
        }
        let allow_retry = self
            .completed_transfers
            .get(&session.0)
            .is_some_and(|receipt| {
                receipt.target == target
                    && receipt.target_generation == target_generation
                    && receipt.revision == revision
            });
        let committed = Cell::new(false);
        let reply = self.owner_authorized(session, |session, state, grant| {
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
                allow_retry,
            )?;
            Ok(match outcome {
                TransferOutcome::Committed { revision, retry } => {
                    if !retry {
                        committed.set(true);
                    }
                    Ok(json!({
                    "ok": true,
                    "member": target,
                    "revision": revision,
                    "retry": retry
                    }))
                }
                TransferOutcome::Denied => Err(Failure::Denied),
            })
        })?;
        if committed.get() {
            self.completed_transfers.insert(
                session.0,
                TransferReceipt {
                    target,
                    target_generation,
                    revision,
                },
            );
        }
        Ok(reply)
    }
}
