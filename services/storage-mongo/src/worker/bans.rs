//! Banning a person, lifting a ban and listing bans.
//!
//! A ban is about the person, not one membership. Its row is keyed by member
//! and holds the Discord ID that their sign-in proved, so it still matches if
//! their member key changes. `Store::refuse_banned` reads it first in every
//! admission, before the join policy and any invite.
use super::{
    access::{Access, ActOnMember, Moderator, Policy},
    audit_log::Action,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    moderation::{ActionOutcome, ActionRequest},
    moderation_commands::reason,
    pairwise, rows,
    schema::{Collection, Index, Kind},
    valid_id,
    verify::survey::read,
    wire::{request, Digest},
    Failure, Removal, Reply,
};
use crate::{changed, Store, StoreError};
use intercord_storage::{
    admission::{Member, Membership},
    roles::{self, MemberAction, MemberDecision},
};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

const PAGE: usize = 100;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ban {
    pub session: Digest,
    pub target: String,
    #[serde(default, deserialize_with = "reason")]
    pub reason: Option<String>,
    pub request_id: String,
}

request!(
    Ban,
    "ban",
    optional: ["reason"],
    example: { "session": "b".repeat(64), "target": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "reason": "spam", "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Unban {
    pub session: Digest,
    pub target: String,
    #[serde(default, deserialize_with = "reason")]
    pub reason: Option<String>,
    pub request_id: String,
}

request!(
    Unban,
    "unban",
    optional: ["reason"],
    example: { "session": "b".repeat(64), "target": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "reason": "appealed", "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Bans {
    pub session: Digest,
    /// The last member of the page before.
    #[serde(default, deserialize_with = "after")]
    pub after: Option<String>,
}

fn after<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    String::deserialize(input).map(Some)
}

request!(
    Bans,
    "bans",
    optional: ["after"],
    example: { "session": "b".repeat(64), "after": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
);

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Ban>(), member::<Unban>(), member::<Bans>()],
    // One Discord account has at most one ban in each community. Without the
    // collection nobody is banned, and the first ban creates it. Without the
    // index the same lookup reads every ban.
    collections: &[Collection {
        name: "bans",
        required: false,
        check: read::bans,
        indexes: &[Index {
            keys: &[("_id.origin", 1), ("_id.community", 1), ("discord_id", 1)],
            kind: Kind::UniqueString("discord_id"),
            required: false,
        }],
    }],
};

/// Seeing and lifting bans. A banned person has no roles left to compare, so
/// this needs the permission and no rank.
pub(super) struct ManageBans;

impl Policy for ManageBans {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        let allowed = roles::can_manage_bans(&config, actor, (&owner, owner_generation));
        Ok(if allowed {
            Ok(())
        } else {
            Err(Failure::Denied)
        })
    }
}

impl Store<'_> {
    /// Refuse a banned person, by their member key or their proven Discord ID.
    /// The caller has verified their sign-in, so the answer tells nobody else.
    /// A ban also writes the policy row that every join compares, so a join
    /// cannot miss a ban that is being saved.
    pub(crate) fn refuse_banned(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        discord_id: Option<&str>,
    ) -> MongoResult<()> {
        if self.ban(session, member.id)?.is_some() {
            return Err(Error::custom(StoreError::Banned));
        }
        let Some(discord_id) = discord_id else {
            return Ok(());
        };
        let found = self
            .db
            .collection::<Document>("bans")
            .find_one(doc! {
                "_id.origin": self.scope.origin,
                "_id.community": self.scope.community_id,
                // The index covers only rows where this is a string. MongoDB
                // uses it only for a query that says so too.
                "discord_id": { "$eq": discord_id, "$type": "string" },
            })
            .session(session)
            .run()?;
        match found {
            None => Ok(()),
            Some(row) => {
                rows::ban(self.scope, &row).map_err(Error::custom)?;
                Err(Error::custom(StoreError::Banned))
            }
        }
    }

    /// Why the membership of this generation ended, if a moderator ended it. A
    /// ban counts only while it holds.
    pub(super) fn removal(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
    ) -> MongoResult<Option<Removal>> {
        if self.ban(session, member.id)?.is_some() {
            return Ok(Some(Removal::Banned));
        }
        // Every departure writes this row, under the generation that it made.
        let id = doc! {"member": rows::member_key(member), "generation": generation + 1};
        let row = self.read(session, "audit", id)?;
        let kicked = row.is_some_and(|row| row.get_str("event") == Ok("kicked"));
        Ok(kicked.then_some(Removal::Kicked))
    }

    /// The current generation of a member, or the last one of a former member.
    pub(super) fn generation(
        &self,
        session: &mut ClientSession,
        member: &str,
    ) -> MongoResult<Option<i64>> {
        let member = Member {
            scope: self.scope,
            id: member,
        };
        let row = self.read(session, "members", rows::member_key(member))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let (Membership::Active { generation, .. } | Membership::Inactive { generation, .. }) =
            rows::membership(member, Some(&row)).map_err(Error::custom)?;
        Ok(Some(generation))
    }

    fn ban(&self, session: &mut ClientSession, member: &str) -> MongoResult<Option<rows::Ban>> {
        let id = rows::member_key(Member {
            scope: self.scope,
            id: member,
        });
        self.read(session, "bans", id)?
            .map(|row| rows::ban(self.scope, &row).map_err(Error::custom))
            .transpose()
    }

    /// Ban one member, or someone who was one. An active member departs in the
    /// same transaction.
    fn ban_in_transaction(
        &self,
        session: &mut ClientSession,
        request: &ActionRequest<'_>,
        decision: MemberDecision,
    ) -> MongoResult<ActionOutcome> {
        if !request.valid() {
            return Err(Error::custom(StoreError::Invalid));
        }
        let event = rows::ActionEvent::Banned;
        if let Some(outcome) = self.action_receipt(session, event, request)? {
            return Ok(outcome);
        }
        if decision != MemberDecision::Allowed {
            return Ok(ActionOutcome::Denied);
        }
        let member = Member {
            scope: self.scope,
            id: request.target,
        };
        let Some(row) = self.read(session, "members", rows::member_key(member))? else {
            return Ok(ActionOutcome::Denied);
        };
        // Before looking for a ban: an unban whose commit is still open has not
        // removed it yet, and would leave nobody banned after "already banned".
        self.departure_fence(session)?;
        if self.ban(session, request.target)?.is_some() {
            return Ok(ActionOutcome::Conflict);
        }
        let (generation, revision) =
            match rows::membership(member, Some(&row)).map_err(Error::custom)? {
                Membership::Active { generation, .. } => (
                    generation,
                    self.depart_after_fence(session, member, generation, "banned")?,
                ),
                Membership::Inactive { generation, .. } => {
                    // They ended with the membership, unless an older worker
                    // handled that.
                    self.end_invites_of(session, request.target)?;
                    (generation, generation)
                }
            };
        let ban = rows::Ban {
            member: request.target.to_owned(),
            discord_id: rows::discord_id(&row).map_err(Error::custom)?,
            actor: request.actor.to_owned(),
            created_at: DateTime::now().timestamp_millis(),
            reason: request.reason.map(str::to_owned),
        };
        // Every new admission compares and moves this counter, so one that did
        // not see the ban cannot commit after it.
        changed(
            self.db
                .collection::<Document>("policies")
                .update_one(
                    doc! { "_id": rows::key(self.scope) },
                    doc! { "$inc": { "joins": 1_i64 } },
                )
                .session(&mut *session)
                .run()?,
        )?;
        self.db
            .collection::<Document>("bans")
            .insert_one(rows::ban_row(self.scope, &ban))
            .session(&mut *session)
            .run()?;
        let receipt = request.receipt(event, generation, revision);
        self.commit_action(session, &receipt, Action::Ban, vec![])
    }

    /// Lift a ban. It gives nothing back: the person has to join again.
    fn unban_in_transaction(
        &self,
        session: &mut ClientSession,
        request: &ActionRequest<'_>,
    ) -> MongoResult<ActionOutcome> {
        if !request.valid() {
            return Err(Error::custom(StoreError::Invalid));
        }
        let event = rows::ActionEvent::Unbanned;
        if let Some(outcome) = self.action_receipt(session, event, request)? {
            return Ok(outcome);
        }
        // The person has no membership to change. The fence is for the actor, who
        // may be losing the permission at this moment, and for a ban whose commit
        // is still open: it is not there yet, and would come after the answer.
        self.departure_fence(session)?;
        if self.ban(session, request.target)?.is_none() {
            return Ok(ActionOutcome::Conflict);
        }
        let member = Member {
            scope: self.scope,
            id: request.target,
        };
        let row = self
            .read(session, "members", rows::member_key(member))?
            .ok_or_else(corrupt)?;
        let Membership::Inactive { generation, .. } =
            rows::membership(member, Some(&row)).map_err(Error::custom)?
        else {
            return Err(corrupt());
        };
        let removed = self
            .db
            .collection::<Document>("bans")
            .delete_one(doc! { "_id": rows::member_key(member) })
            .session(&mut *session)
            .run()?;
        if removed.deleted_count != 1 {
            return Err(Error::custom(StoreError::Unavailable));
        }
        let receipt = request.receipt(event, generation, generation);
        self.commit_action(session, &receipt, Action::Unban, vec![])
    }

    /// Every ban after this member key.
    fn bans_after(&self, after: Option<&str>) -> Document {
        let bound = |id: &str| {
            rows::member_key(Member {
                scope: self.scope,
                id,
            })
        };
        // Every key starts with `m_`, and "`" follows "_".
        doc! { "_id": { "$gt": bound(after.unwrap_or("m_")), "$lt": bound("m`") } }
    }

    /// Whether everyone whom the audit log calls banned still has their ban. The
    /// worker cannot tell a lost row from a lifted ban, so `--check` asks this.
    pub(super) fn bans_are_kept(&self) -> MongoResult<bool> {
        let mut session = self.client.start_session().snapshot(true).run()?;
        // Bans and removals of one person take turns, so the last one was a ban
        // if there is one more of them. Receipts hold no time to sort by.
        let mut open = BTreeMap::<String, i64>::new();
        for (event, step) in [
            (rows::ActionEvent::Banned, 1),
            (rows::ActionEvent::Unbanned, -1),
        ] {
            let bound = |request: &str| rows::action_receipt_key(self.scope, event, request);
            let mut cursor = self
                .db
                .collection::<Document>("audit")
                // Request IDs are ASCII letters, digits, "_" and "-".
                .find(doc! { "_id": { "$gt": bound(""), "$lt": bound("~") } })
                .session(&mut session)
                .run()?;
            while let Some(row) = cursor.next(&mut session) {
                let row = row?;
                let request = row
                    .get_document("_id")
                    .and_then(|id| id.get_str("request"))
                    .map_err(|_| corrupt())?;
                let receipt = rows::action_receipt(self.scope, event, request, &row)
                    .map_err(Error::custom)?;
                *open.entry(receipt.target).or_default() += step;
            }
        }
        let mut cursor = self
            .db
            .collection::<Document>("bans")
            .find(self.bans_after(None))
            .session(&mut session)
            .run()?;
        while let Some(row) = cursor.next(&mut session) {
            open.remove(&rows::ban(self.scope, &row?).map_err(Error::custom)?.member);
        }
        Ok(open.values().all(|bans| *bans <= 0))
    }

    /// One page of bans in the order of their member keys.
    fn bans(&self, session: &mut ClientSession, after: Option<&str>) -> MongoResult<Value> {
        let mut cursor = self
            .db
            .collection::<Document>("bans")
            .find(self.bans_after(after))
            .sort(doc! { "_id": 1 })
            .limit(PAGE as i64 + 1)
            .session(&mut *session)
            .run()?;
        let mut bans = Vec::new();
        while let Some(row) = cursor.next(&mut *session) {
            bans.push(rows::ban(self.scope, &row?).map_err(Error::custom)?);
        }
        let more = bans.len() > PAGE;
        bans.truncate(PAGE);
        Ok(json!({
            "ok": true,
            "bans": bans.iter().map(|ban| json!({
                "member": ban.member,
                "discordId": ban.discord_id,
                "by": ban.actor,
                "at": ban.created_at,
                "reason": ban.reason
            })).collect::<Vec<_>>(),
            "more": more
        }))
    }
}

fn answer(target: &str, outcome: ActionOutcome) -> Reply {
    match outcome {
        ActionOutcome::Committed { retry, .. } => {
            Ok(json!({"ok": true, "member": target, "retry": retry}))
        }
        ActionOutcome::Denied => Err(Failure::Denied),
        ActionOutcome::Conflict => Err(Failure::Conflict),
    }
}

impl MemberCommand for Ban {
    type Input = Self;
    type Policy = ActOnMember;
    /// It writes the counter that unbans, role changes and kicks write too, before
    /// it looks for a ban. So it waits for an open commit, also when it then
    /// answers that the person is already banned.
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.target) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ActOnMember {
        ActOnMember {
            action: MemberAction::Ban,
            target: input.target.clone(),
            target_generation: None,
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, moderator: Moderator) -> MongoResult<Reply> {
        let request = ActionRequest {
            actor: &ctx.actor.member,
            actor_generation: ctx.actor.revision,
            target: &input.target,
            target_generation: None,
            reason: input.reason.as_deref(),
            request_id: &input.request_id,
        };
        let outcome = ctx
            .store
            .ban_in_transaction(ctx.session, &request, moderator.decision)?;
        Ok(answer(&input.target, outcome))
    }
}

impl MemberCommand for Unban {
    type Input = Self;
    type Policy = ManageBans;
    /// It writes the counter that bans, role changes and kicks write too, before
    /// it looks for the ban. So it waits for an open commit, also when it then
    /// answers that there is nothing to lift.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.target) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageBans {
        ManageBans
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let request = ActionRequest {
            actor: &ctx.actor.member,
            actor_generation: ctx.actor.revision,
            target: &input.target,
            target_generation: None,
            reason: input.reason.as_deref(),
            request_id: &input.request_id,
        };
        let outcome = ctx.store.unban_in_transaction(ctx.session, &request)?;
        Ok(answer(&input.target, outcome))
    }
}

impl MemberCommand for Bans {
    type Input = Self;
    type Policy = ManageBans;
    /// The list is only a view of that moment.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if self.after.as_deref().is_some_and(|after| !pairwise(after)) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageBans {
        ManageBans
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        Ok(Ok(ctx.store.bans(ctx.session, input.after.as_deref())?))
    }
}
