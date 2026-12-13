//! Conditional proposals only. No session authentication or database writes.
//! The caller verifies consent and eligibility and reads the owner and both
//! memberships from authoritative storage. Never invent a row on read failure.

use crate::admission::{Member, Membership};

/// The membership generation pins the owner's current admission. The separate
/// ownership revision must advance on every transfer, even back to an old owner.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Owner<'a> {
    pub member: Member<'a>,
    pub generation: i64,
    pub revision: i64,
}

/// Bind the authenticated actor and chosen recipient to the generations and
/// ownership revision of the original decision. Never refresh them on retry.
#[derive(Clone, Copy)]
pub struct Request<'a> {
    pub actor: Member<'a>,
    pub actor_generation: i64,
    pub target: Member<'a>,
    pub target_generation: i64,
    pub expected_revision: i64,
}

/// At commit, match the complete previous owner and fence both active
/// memberships at these generations. Replace the owner and write the audit
/// event atomically, serialized with departures. A plan reserves nothing.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Plan<'a> {
    pub before: Owner<'a>,
    pub after: Owner<'a>,
}

fn matches_active(row: Membership, member: Member, expected: i64) -> bool {
    matches!(row, Membership::Active { receipt, generation }
        if receipt.member == member && generation == expected
            && crate::admission::active_generation(receipt) == Some(generation))
}

/// Only the current owner can propose a transfer. An administrator role or
/// operating the host is not a substitute for that exact scoped membership.
pub fn plan_transfer<'a>(
    current: Owner<'a>,
    request: Request<'a>,
    actor: Membership<'a>,
    target: Membership<'a>,
) -> Option<Plan<'a>> {
    if current.revision < 0
        || request.expected_revision != current.revision
        || request.actor != current.member
        || request.actor_generation != current.generation
        || request.target.scope != current.member.scope
        || request.target == current.member
        || !matches_active(actor, request.actor, request.actor_generation)
        || !matches_active(target, request.target, request.target_generation)
    {
        return None;
    }
    Some(Plan {
        before: current,
        after: Owner {
            member: request.target,
            generation: request.target_generation,
            revision: current.revision.checked_add(1)?,
        },
    })
}

#[cfg(test)]
mod tests;
