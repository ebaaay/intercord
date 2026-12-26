//! Who may use a command.
//!
//! Every command that acts for a member names one policy. Dispatch checks the
//! session, then the policy, and only then calls the handler, all inside one
//! transaction. What the policy read and proved reaches the handler as
//! `Granted`, a value that nothing else creates.
use super::{dispatch::Context, Failure};
use intercord_storage::roles::{self, Config};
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

/// General authority over other members. The rank of the target is a rule of
/// the action itself, because an exact retry must not depend on it.
pub(super) enum Moderation {
    TimeOut,
    Kick,
}

/// The roles and owner that `Moderation` read.
pub(super) struct Moderator {
    pub(super) config: Config,
    pub(super) owner: String,
    pub(super) owner_generation: i64,
}

impl Policy for Moderation {
    const ACCESS: Access = Access::Permission;
    type Granted = Moderator;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Moderator, Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
        let current = Some((owner.as_str(), owner_generation));
        let allowed = match self {
            Self::TimeOut => roles::can_moderate(&config, actor, current),
            Self::Kick => roles::can_kick_members(&config, actor, current),
        };
        Ok(if allowed {
            Ok(Moderator {
                config,
                owner,
                owner_generation,
            })
        } else {
            Err(Failure::Denied)
        })
    }
}
