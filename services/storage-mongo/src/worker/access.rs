//! Who may use a command.
//!
//! Every command that acts for a member names one policy. Dispatch checks the
//! session, then the policy, and only then calls the handler, all inside one
//! transaction. What the policy read and proved reaches the handler as
//! `Granted`, a value that nothing else creates.
use super::{dispatch::Context, Failure};
use intercord_storage::roles::{self, Config, MemberAction, MemberDecision};
use mongodb::error::Result as MongoResult;

/// The kinds of access, for the tests that walk over every command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// Host metadata. Needs no session and changes nothing.
    Public,
    /// Spends a fresh identity proof and starts a session.
    Proof,
    /// Ends the session that it names, if there is one.
    SignOut,
    /// Any active member who is not timed out.
    Member,
    /// A member who holds a permission or role for this action.
    Permission,
    /// The current owner.
    Owner,
}

pub(super) trait Policy {
    const ACCESS: Access;
    /// Whether an ended session answers `unauthorized`. The owner's commands
    /// have always answered `denied` instead.
    const REPORTS_ENDED_SESSION: bool = true;
    type Granted;

    /// Runs in the command's transaction, before the handler. The driver may
    /// run it again, so it must not write.
    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Self::Granted, Failure>>;
}

/// Any active member. Choose this only for a command that every member may use
/// on themselves or that filters its own answer. A test lists its users.
pub(super) struct AnyMember;

impl Policy for AnyMember {
    const ACCESS: Access = Access::Member;
    type Granted = ();

    fn check(&self, _: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        Ok(Ok(()))
    }
}

/// The owner, at the exact generation that the ownership row names.
pub(super) struct OwnerOnly;

impl Policy for OwnerOnly {
    const ACCESS: Access = Access::Owner;
    const REPORTS_ENDED_SESSION: bool = false;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        if owner != ctx.actor.member || owner_generation != ctx.actor.revision {
            return Ok(Err(Failure::Denied));
        }
        Ok(Ok(()))
    }
}

/// Sees the running timeouts.
pub(super) struct Moderators;

impl Policy for Moderators {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
        let owner = Some((owner.as_str(), owner_generation));
        Ok(if roles::can_moderate(&config, actor, owner) {
            Ok(())
        } else {
            Err(Failure::Denied)
        })
    }
}

/// Acts on one other member. This refuses an actor who may never do so. A
/// target who is protected at the moment is left to the action, because an
/// exact retry must still return its first result.
pub(super) struct ActOnMember {
    pub(super) action: MemberAction,
    /// A member key. For a ban also a Discord ID, as `rows::banned_account`.
    pub(super) target: String,
    /// The membership that the actor saw. Without one, the current membership
    /// counts, for an action on the person and not on one membership.
    pub(super) target_generation: Option<i64>,
}

/// The decision, with the roles and owner that it was made from.
pub(super) struct Moderator {
    /// The member, if the request named one by Discord ID.
    pub(super) target: String,
    pub(super) config: Config,
    pub(super) owner: String,
    pub(super) owner_generation: i64,
    pub(super) decision: MemberDecision,
}

impl Policy for ActOnMember {
    const ACCESS: Access = Access::Permission;
    type Granted = Moderator;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Moderator, Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let target = ctx.store.ban_key(ctx.session, &self.target)?;
        let target_generation = match self.target_generation {
            Some(generation) => generation,
            // Nobody holds roles at generation zero.
            None => ctx.store.generation(ctx.session, &target)?.unwrap_or(0),
        };
        let decision = roles::decide_member_action(
            &config,
            self.action,
            (&ctx.actor.member, ctx.actor.revision),
            (&target, target_generation),
            (&owner, owner_generation),
        );
        if decision == MemberDecision::Denied {
            return Ok(Err(Failure::Denied));
        }
        Ok(Ok(Moderator {
            target,
            config,
            owner,
            owner_generation,
            decision,
        }))
    }
}
