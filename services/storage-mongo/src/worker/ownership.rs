//! Reading, accepting and transferring ownership.
use super::{
    access::{Access, AnyMember, Policy},
    denied,
    dispatch::{member, After, Context, Feature, MemberCommand},
    pairwise,
    schema::{collection, Collection},
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::{TransferGrant, TransferOutcome};
use intercord_storage::{admission::Member, ownership::Request};
use mongodb::error::Result as MongoResult;
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ownership {
    pub session: Digest,
}

request!(
    Ownership,
    "ownership",
    optional: [],
    example: { "session": "b".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ConsentOwnership {
    pub session: Digest,
    pub revision: i64,
}

request!(
    ConsentOwnership,
    "consent_ownership",
    optional: [],
    example: { "session": "b".repeat(64), "revision": 0 }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct TransferOwnership {
    pub session: Digest,
    pub target: String,
    pub target_generation: i64,
    pub revision: i64,
}

request!(
    TransferOwnership,
    "transfer_ownership",
    optional: [],
    example: { "session": "b".repeat(64), "target": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "target_generation": 1, "revision": 0 }
);

#[derive(Clone)]
pub(super) struct TransferReceipt {
    target: String,
    target_generation: i64,
    revision: i64,
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<ConsentOwnership>(),
        member::<Ownership>(),
        member::<TransferOwnership>(),
    ],
    collections: &[
        // Not required, because the first join creates it. If it is lost later,
        // members can still sign in, but everything that depends on the owner
        // is refused: channels, messages, forums, roles, moderation, voice,
        // transfers and leaving.
        Collection {
            name: "ownership",
            required: false,
            indexes: &[],
            check: read::ownership,
        },
        collection("ownership_consents", read::ownership_consents),
    ],
};

/// The current owner, or the former owner who repeats the exact transfer that
/// this session completed.
pub(super) struct TransferFrom {
    target: String,
    target_generation: i64,
    revision: i64,
}

impl Policy for TransferFrom {
    const ACCESS: Access = Access::Owner;
    const REPORTS_ENDED_SESSION: bool = false;
    type Granted = TransferGrant;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<TransferGrant, Failure>> {
        let allow_retry = ctx.completed_transfer.is_some_and(|receipt| {
            receipt.target == self.target
                && receipt.target_generation == self.target_generation
                && receipt.revision == self.revision
        });
        let granted = ctx.store.transfer_grant(
            ctx.session,
            ctx.membership,
            transfer(ctx, &self.target, self.target_generation, self.revision),
            allow_retry,
        )?;
        Ok(granted.ok_or(Failure::Denied))
    }
}

fn transfer<'a>(
    ctx: &Context<'a>,
    target: &'a str,
    target_generation: i64,
    expected_revision: i64,
) -> Request<'a> {
    let scope = ctx.store.scope;
    Request {
        actor: Member {
            scope,
            id: &ctx.actor.member,
        },
        actor_generation: ctx.actor.revision,
        target: Member { scope, id: target },
        target_generation,
        expected_revision,
    }
}

impl MemberCommand for Ownership {
    type Input = Self;
    type Policy = AnyMember;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let grant = ctx.actor;
        let state = ctx.store.ownership_state(ctx.session)?;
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
    }
}

impl MemberCommand for ConsentOwnership {
    type Input = Self;
    type Policy = AnyMember;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !(0..=MAX_GENERATION).contains(&self.revision) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let grant = ctx.actor;
        let target = Member {
            scope: ctx.store.scope,
            id: &grant.member,
        };
        let accepted = ctx.store.consent_in_transaction(
            ctx.session,
            target,
            grant.revision,
            input.revision,
        )?;
        Ok(Ok(json!({
            "ok": true,
            "member": grant.member,
            "generation": grant.revision,
            "revision": accepted
        })))
    }
}

impl MemberCommand for TransferOwnership {
    type Input = Self;
    type Policy = TransferFrom;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.target)
            || !(1..=MAX_GENERATION - 1).contains(&self.target_generation)
            || !(0..=MAX_GENERATION).contains(&self.revision)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TransferFrom {
        TransferFrom {
            target: input.target.clone(),
            target_generation: input.target_generation,
            revision: input.revision,
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: TransferGrant) -> MongoResult<Reply> {
        let outcome = ctx.store.transfer_in_transaction(
            ctx.session,
            ctx.membership,
            transfer(ctx, &input.target, input.target_generation, input.revision),
            &granted,
        )?;
        Ok(match outcome {
            TransferOutcome::Committed { revision, retry } => {
                if !retry {
                    ctx.after = After::Transferred(TransferReceipt {
                        target: input.target.clone(),
                        target_generation: input.target_generation,
                        revision: input.revision,
                    });
                }
                Ok(json!({
                    "ok": true,
                    "member": &input.target,
                    "revision": revision,
                    "retry": retry
                }))
            }
            TransferOutcome::Denied => Err(Failure::Denied),
        })
    }
}
