//! Plan a join against authoritative rows. This is not an authorization check
//! or a store. The caller must verify identity, issuer, eligibility and consent
//! for this exact host-local member, select the configured policy and supply a
//! reliable UTC clock. Never turn a failed read into an inactive membership.
//! Neither a receipt nor a plan grants access or issues a session.
//!
//! Unlike the in-memory gateway, use per-member generations, not VM references.
//! Use nonnegative signed 64-bit counters, starting at zero for a confirmed
//! new member. Leave must advance the generation, clear the receipt and revoke
//! sessions atomically. Never reuse a generation for the same member, including
//! across restore.

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Scope<'a> {
    pub origin: &'a str,
    pub community_id: &'a str,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Policy<'a> {
    pub scope: Scope<'a>,
    pub allow_direct: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Member<'a> {
    pub scope: Scope<'a>,
    pub id: &'a str,
}

/// SHA-256 of the encoded invite, computed upstream. A sensitive, scoped
/// lookup key, not the raw invite. Keep it out of logs and generic exports,
/// including when retained in a receipt.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct InviteDigest(pub [u8; 32]);

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Direct,
    Invite(InviteDigest),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Request<'a> {
    pub member: Member<'a>,
    pub previous_generation: i64,
    pub method: Method,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Membership<'a> {
    Inactive {
        member: Member<'a>,
        generation: i64,
    },
    Active {
        receipt: Request<'a>,
        generation: i64,
    },
}

/// The longest lifetime of a new invite: seven days, as in Discord.
pub const MAX_INVITE_MS: i64 = 604_800_000;
/// The longest time an invite may still be valid when someone joins. A clock
/// that was set back a little must not refuse a new invite.
pub const MAX_INVITE_LEFT_MS: i64 = MAX_INVITE_MS + 300_000;

/// Only supply an unrevoked invite. Unlike the gateway's local monotonic
/// deadline, this timestamp must be comparable after a restart.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Invite<'a> {
    pub scope: Scope<'a>,
    pub digest: InviteDigest,
    pub remaining: u16,
    pub expires_at_unix_ms: i64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Plan<'a> {
    /// The same join is already active. No writes, audit event or session.
    Retry { member: Member<'a>, generation: i64 },
    /// A proposal, not a successful commit. Require the same policy and an
    /// inactive `receipt.member` at `receipt.previous_generation`. If spending,
    /// match the entire invite, recheck revocation and expiry at write time
    /// and debit exactly one use. Store `Active { receipt, generation }` and
    /// record the admission audit event in that same transaction.
    Commit {
        policy: Policy<'a>,
        receipt: Request<'a>,
        generation: i64,
        spend: Option<Invite<'a>>,
    },
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

// Same shape as MembershipAdmission.valid_scope?, not URL normalization.
fn valid_origin(origin: &str) -> bool {
    let Some(host) = origin.strip_prefix("https://") else {
        return false;
    };
    let Some((_, last)) = host.rsplit_once('.') else {
        return false;
    };
    host.len() <= 253
        && last.starts_with(|c: char| c.is_ascii_lowercase())
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// Shape only. This does not establish identity, consent or membership.
pub fn valid_member(member: Member<'_>) -> bool {
    valid_origin(member.scope.origin)
        && valid_id(member.scope.community_id)
        && valid_id(member.id)
        && member.id != "guest"
}

// Shared shape and counter checks only. A well-formed receipt is not proof of admission.
pub(crate) fn active_generation(request: Request<'_>) -> Option<i64> {
    if request.previous_generation < 0 || !valid_member(request.member) {
        return None;
    }

    // Leave must still be possible at the highest active generation.
    let generation = request.previous_generation.checked_add(1)?;
    (generation != i64::MAX).then_some(generation)
}

/// None denies the request. A failed conditional write must be re-evaluated
/// against fresh state with the original request, never a refreshed generation.
pub fn plan<'a>(
    policy: Policy<'a>,
    request: Request<'a>,
    current: Membership<'a>,
    invite: Option<Invite<'a>>,
    now_unix_ms: i64,
) -> Option<Plan<'a>> {
    let member = request.member;
    if now_unix_ms < 0 || member.scope != policy.scope {
        return None;
    }
    let generation = active_generation(request)?;
    match current {
        // A receipt survives exhaustion, expiry and removal of the invite.
        Membership::Active {
            receipt,
            generation: active,
        } => {
            return (receipt == request && active == generation)
                .then_some(Plan::Retry { member, generation });
        }
        Membership::Inactive {
            member: key,
            generation: prior,
        } if key == member && prior == request.previous_generation => {}
        _ => return None,
    }

    let spend = match (request.method, invite) {
        (Method::Direct, None) if policy.allow_direct => None,
        (Method::Invite(digest), Some(row)) => {
            // Refuse even a matching row outside the gateway's issuance limits.
            let remaining_ms = row.expires_at_unix_ms.checked_sub(now_unix_ms)?;
            if row.scope != member.scope
                || row.digest != digest
                || !(1..=1000).contains(&row.remaining)
                || !(1..=MAX_INVITE_LEFT_MS).contains(&remaining_ms)
            {
                return None;
            }
            Some(row)
        }
        _ => return None,
    };
    Some(Plan::Commit {
        policy,
        receipt: request,
        generation,
        spend,
    })
}

#[cfg(test)]
mod tests;
