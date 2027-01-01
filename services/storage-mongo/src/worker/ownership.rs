//! Reading, accepting and transferring ownership.
use super::{
    access::{Access, AnyMember, Policy},
    audit_log::{Action, Change},
    denied,
    dispatch::{member, After, Context, Feature, MemberCommand},
    pairwise, rows,
    schema::{collection, Collection},
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::{TransferGrant, TransferOutcome};
use intercord_storage::{admission::Member, ownership::Request};
use mongodb::error::{Error, Result as MongoResult};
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
    /// Finds this transfer again after a lost reply. Older gateways omit it.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub request_id: Option<String>,
}

request!(
    TransferOwnership,
    "transfer_ownership",
    optional: ["request_id"],
    example: { "session": "b".repeat(64), "target": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "target_generation": 1, "revision": 0, "request_id": "req-1" }
);

/// A transfer without a request ID, which only its own session may repeat.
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
            saved: true,
            indexes: &[],
            check: read::ownership,
        },
        collection("ownership_consents", read::ownership_consents),
    ],
};

/// The current owner, or the former owner who repeats an exact completed
/// transfer. With a request ID its receipt is durable, so the repeat works
/// after a restart and from any session of the same membership.
pub(super) struct TransferFrom {
    target: String,
    target_generation: i64,
    revision: i64,
    request_id: Option<String>,
}

impl TransferFrom {
    /// `None` if this request ID has not completed a transfer.
    fn receipt(
        &self,
        ctx: &mut Context<'_>,
        request_id: &str,
    ) -> MongoResult<Option<Result<TransferGrant, Failure>>> {
        let scope = ctx.store.scope;
        let key = rows::transfer_receipt_key(scope, request_id);
        let Some(row) = ctx.store.read(ctx.session, "audit", key)? else {
            return Ok(None);
        };
        let receipt = rows::transfer_receipt(scope, request_id, &row).map_err(Error::custom)?;
        if receipt.actor == ctx.actor.member
            && receipt.actor_generation == ctx.actor.revision
            && receipt.target == self.target
            && receipt.target_generation == self.target_generation
            && receipt.expected_revision == self.revision
        {
            return Ok(Some(Ok(TransferGrant::Completed(
                receipt.expected_revision + 1,
            ))));
        }
        // Only the owner learns that another transfer used this request ID.
        let owner = ctx.store.ownership_binding(ctx.session)?;
        Ok(Some(Err(
            if owner == (ctx.actor.member.clone(), ctx.actor.revision) {
                Failure::Conflict
            } else {
                Failure::Denied
            },
        )))
    }
}

impl Policy for TransferFrom {
    const ACCESS: Access = Access::Owner;
    const REPORTS_ENDED_SESSION: bool = false;
    type Granted = TransferGrant;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<TransferGrant, Failure>> {
        if let Some(request_id) = &self.request_id {
            if let Some(decided) = self.receipt(ctx, request_id)? {
                return Ok(decided);
            }
        }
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
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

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
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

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
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.target)
            || !(1..=MAX_GENERATION - 1).contains(&self.target_generation)
            || !(0..=MAX_GENERATION).contains(&self.revision)
            || self.request_id.as_deref().is_some_and(|id| !valid_id(id))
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
            request_id: input.request_id.clone(),
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: TransferGrant) -> MongoResult<Reply> {
        let outcome = ctx.store.transfer_in_transaction(
            ctx.session,
            ctx.membership,
            transfer(ctx, &input.target, input.target_generation, input.revision),
            input.request_id.as_deref(),
            &granted,
        )?;
        Ok(match outcome {
            TransferOutcome::Committed { revision, retry } => {
                if !retry {
                    let [old, new] = [&ctx.actor.member, &input.target].map(|id| Some(id.clone()));
                    let changes = vec![Change::new("owner_id", old, new)];
                    let found = (Action::Community, None, changes);
                    ctx.store
                        .log_changes(ctx.session, &ctx.actor.member, found)?;
                }
                if !retry && input.request_id.is_none() {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn a_transfer_refuses_a_request_id_that_is_not_one() {
        use super::super::wire::Request as _;
        let accepts = |request_id: Option<Value>| {
            let mut request = TransferOwnership::example();
            request.as_object_mut().unwrap().remove("request_id");
            if let Some(request_id) = request_id {
                request["request_id"] = request_id;
            }
            TransferOwnership::parse(request.to_string().as_bytes())
                .is_some_and(|request| request.prepare().is_ok())
        };
        assert!(accepts(None));
        for good in ["a", "Move_1-b", &"x".repeat(128)] {
            assert!(accepts(Some(json!(good))), "{good}");
        }
        for bad in ["", "a b", "a/b", "a\n", "\u{e9}", &"x".repeat(129)] {
            assert!(!accepts(Some(json!(bad))), "{bad}");
        }
        for bad in [Value::Null, json!(1), json!(true), json!(["a"])] {
            assert!(!accepts(Some(bad)));
        }
    }
}
