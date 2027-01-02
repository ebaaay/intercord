//! Leaving a community, by choice or by a kick.
use super::{
    access::AnyMember,
    corrupt,
    dispatch::{member, After, Context, Feature, MemberCommand},
    rows,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::{changed, Store, StoreError};
use intercord_storage::{admission::Member, roles};
use mongodb::{
    bson::{doc, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Leave {
    pub session: Digest,
}

request!(
    Leave,
    "leave",
    optional: [],
    example: { "session": "b".repeat(64) }
);

impl Store<'_> {
    fn leave(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
    ) -> MongoResult<()> {
        self.depart(session, member, generation, "left").map(|_| ())
    }

    /// End one exact active generation and return the new inactive one. Both
    /// voluntary departures and kicks use this path; `event` names the audit.
    pub(super) fn depart(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
        event: &str,
    ) -> MongoResult<i64> {
        // Every new post touches this same document. Without the shared
        // write, a concurrent post could commit using a pre-leave snapshot.
        self.departure_fence(session)?;
        self.depart_after_fence(session, member, generation, event)
    }

    /// The same for a command that has already written the shared counter in
    /// this transaction.
    pub(super) fn depart_after_fence(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
        event: &str,
    ) -> MongoResult<i64> {
        let row = self
            .read(session, "ownership", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let owner = rows::ownership(self.scope, &row).map_err(Error::custom)?;
        if owner.member == member && owner.generation == generation {
            return Err(Error::custom(StoreError::Denied));
        }
        let id = rows::member_key(member);
        let member_row = self
            .read(session, "members", id.clone())?
            .ok_or_else(corrupt)?;
        let _ = rows::membership(member, Some(&member_row)).map_err(Error::custom)?;
        let discord_id = rows::discord_id(&member_row).map_err(Error::custom)?;
        let next = generation
            .checked_add(1)
            .filter(|v| *v <= MAX_GENERATION)
            .ok_or_else(corrupt)?;
        // Validate the role aggregate while the departing member is still
        // active, then strip every assignment and member overwrite bound to
        // this member in the same transaction as the membership change.
        let mut role_config = self.roles(session)?;
        let strip_roles = roles::remove_member(&mut role_config, member.id);
        let role_revision = role_config.revision;
        if strip_roles {
            role_config.revision = role_revision
                .checked_add(1)
                .filter(|revision| *revision <= roles::MAX_REVISION)
                .ok_or_else(corrupt)?;
        }
        let inactive = match discord_id.as_deref() {
            Some(discord_id) => rows::inactive_bound(member, next, discord_id),
            None => rows::inactive(member, next),
        };
        let mut selector = doc! {"_id":&id, "active":true, "generation":generation};
        match discord_id.as_deref() {
            Some(discord_id) => {
                selector.insert("discord_id", discord_id);
            }
            None => {
                selector.insert("discord_id", doc! { "$exists": false });
            }
        }
        changed(
            self.db
                .collection::<Document>("members")
                .replace_one(selector, inactive)
                .session(&mut *session)
                .run()?,
        )?;
        if strip_roles {
            changed(
                self.db
                    .collection::<Document>("role_config")
                    .replace_one(
                        doc! {"_id": rows::key(self.scope), "revision": role_revision},
                        rows::role_config_row(self.scope, &role_config),
                    )
                    .session(&mut *session)
                    .run()?,
            )?;
        }
        self.forget_reads(session, member, next)?;
        // Nobody lets themselves back in with an invite of their own.
        self.end_invites_of(session, member.id)?;
        self.forget_profile(session, member)?;
        self.forget_interest(session, member.id)?;
        self.forget_answers(session, member)?;
        self.end_bot_token(session, member)?;
        // A departure revokes any pending offer to receive ownership.
        self.db
            .collection::<Document>("ownership_consents")
            .delete_one(doc! { "_id": rows::consent_key(self.scope, member) })
            .session(&mut *session)
            .run()?;
        self.db
            .collection::<Document>("audit")
            .insert_one(doc! {"_id":{"member":id,"generation":next},"event":event})
            .session(session)
            .run()?;
        Ok(next)
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Leave>()],
    collections: &[],
};

impl MemberCommand for Leave {
    type Input = Self;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let grant = ctx.actor;
        ctx.store.leave(
            ctx.session,
            Member {
                scope: ctx.store.scope,
                id: &grant.member,
            },
            grant.revision,
        )?;
        // A late answer must not end the sessions of a quick rejoin.
        ctx.after = After::EndGeneration(grant.member.clone(), grant.revision);
        Ok(Ok(json!({"ok":true})))
    }
}
