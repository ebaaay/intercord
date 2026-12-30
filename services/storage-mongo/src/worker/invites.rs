//! Creating, listing and revoking invites. Joining with one is part of the
//! admission in `lib.rs`.
//!
//! The gateway makes the code and shows it once. Only its digest is stored, so
//! the list cannot show it again and a copy of the database lets nobody in.
use super::{
    access::{Access, Policy},
    audit_log::{Action, Change},
    chat::{exact_key, RateLimit},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    rows,
    schema::collection,
    valid_id,
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::{Store, StoreError};
use intercord_storage::{
    admission::{InviteDigest, Scope, MAX_INVITE_MS},
    roles,
};
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};

pub(super) const CREATED: &str = "invite_created";
pub(super) const REVOKED: &str = "invite_revoked";
pub(super) const MIN_AGE_SECONDS: i64 = 60;
/// Invites that still work, in the community and from one member.
const MAX_LIVE: usize = 100;
const MAX_LIVE_PER_MEMBER: usize = 20;
/// New invites from one member in the time below.
const MAX_RECENT: u64 = 10;
const RECENT_MS: i64 = 600_000;
/// Operators may have added rows of their own, but not without a bound.
const MAX_SCAN: usize = 1_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct InviteCreate {
    pub session: Digest,
    pub digest: Digest,
    pub max_age: i64,
    pub max_uses: i32,
    pub request_id: String,
}

request!(
    InviteCreate,
    "invite_create",
    optional: [],
    example: { "session": "b".repeat(64), "digest": "d".repeat(64), "max_age": 86_400,
        "max_uses": 5, "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Invites {
    pub session: Digest,
}

request!(
    Invites,
    "invites",
    optional: [],
    example: { "session": "b".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct InviteRevoke {
    pub session: Digest,
    pub invite: String,
    pub request_id: String,
}

request!(
    InviteRevoke,
    "invite_revoke",
    optional: [],
    example: { "session": "b".repeat(64), "invite": "inv-00000000000000000000000000000000",
        "request_id": "req-1" }
);

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<InviteCreate>(),
        member::<InviteRevoke>(),
        member::<Invites>(),
    ],
    collections: &[collection("invites", read::invites)],
};

/// `CREATE_INSTANT_INVITE` lets a member make invites, and see and revoke
/// their own. `MANAGE_GUILD` covers everyone's, but does not include making
/// them. As in Discord, a member can hold either without the other.
pub(super) enum InviteAccess {
    Create,
    SeeOrRevoke,
}

pub(super) struct InviteGrant {
    everyones: bool,
}

impl Policy for InviteAccess {
    const ACCESS: Access = Access::Permission;
    type Granted = InviteGrant;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<InviteGrant, Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        let owner = (owner.as_str(), owner_generation);
        let holds = |permission| roles::holds(&config, actor, owner, permission);
        let create = holds(roles::CREATE_INSTANT_INVITE);
        let everyones = holds(roles::MANAGE_GUILD);
        let allowed = match self {
            Self::Create => create,
            Self::SeeOrRevoke => create || everyones,
        };
        Ok(if allowed {
            Ok(InviteGrant { everyones })
        } else {
            Err(Failure::Denied)
        })
    }
}

/// A stored invite. Rows that an operator inserted by hand name no creator.
struct Stored {
    digest: InviteDigest,
    id: String,
    inviter: Option<String>,
    created: Option<i64>,
    expires: i64,
    remaining: i32,
    max_uses: Option<i32>,
}

impl Stored {
    fn value(&self) -> Value {
        json!({
            "id": self.id,
            "inviter": self.inviter,
            "created": self.created,
            // A row made by hand can hold more than JSON numbers can.
            "expires": self.expires.min(MAX_GENERATION),
            "remaining": self.remaining,
            "maxUses": self.max_uses
        })
    }
}

fn public_id(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update((part.len() as u64).to_be_bytes());
        hash.update(part);
    }
    format!("inv-{}", &hex::encode(hash.finalize())[..32])
}

/// The ID of an invite that a member made with this request.
pub(super) fn requested_id(scope: Scope, request: &str) -> String {
    public_id(&[
        scope.origin.as_bytes(),
        scope.community_id.as_bytes(),
        request.as_bytes(),
    ])
}

/// The ID of an invite that an operator inserted by hand.
pub(super) fn operator_id(digest: InviteDigest) -> String {
    public_id(&[b"operator", &digest.0])
}

fn at(now: i64) -> DateTime {
    DateTime::from_millis(now)
}

impl Store<'_> {
    fn stored_invite(&self, row: &Document) -> MongoResult<Stored> {
        let digest = row
            .get_document("_id")
            .and_then(|key| key.get_binary_generic("digest"))
            .map_err(|_| corrupt())?;
        let digest = InviteDigest(digest.as_slice().try_into().map_err(|_| corrupt())?);
        // The same checks as for a join.
        rows::invite(self.scope, digest, row).map_err(Error::custom)?;
        exact_key(row, rows::invite_key(self.scope, digest))?;
        let expires = row.get_i64("expires").map_err(|_| corrupt())?;
        let remaining = row.get_i32("remaining").map_err(|_| corrupt())?;
        Ok(match rows::invite_origin(row).map_err(Error::custom)? {
            None => Stored {
                id: operator_id(digest),
                digest,
                inviter: None,
                created: None,
                expires,
                remaining,
                max_uses: None,
            },
            Some(origin) => Stored {
                digest,
                id: origin.id,
                inviter: Some(origin.inviter),
                created: Some(origin.created),
                expires,
                remaining,
                max_uses: Some(origin.max_uses),
            },
        })
    }

    fn live_invites(&self, session: &mut ClientSession, now: i64) -> MongoResult<Vec<Stored>> {
        let mut live = rows::of_community(self.scope);
        live.insert("revoked", false);
        live.insert("remaining", doc! { "$gt": 0 });
        live.insert("expires", doc! { "$gt": now });
        let mut cursor = self
            .db
            .collection::<Document>("invites")
            .find(live)
            .limit(MAX_SCAN as i64 + 1)
            .session(&mut *session)
            .run()?;
        let mut found = Vec::new();
        while let Some(row) = cursor.next(&mut *session) {
            // A row made by hand can be malformed. A join refuses it anyway, and
            // it must not keep anyone from revoking the others.
            found.extend(self.stored_invite(&row?).ok());
        }
        if found.len() > MAX_SCAN {
            return Err(corrupt());
        }
        found.sort_by(|a, b| (b.created, &a.id).cmp(&(a.created, &b.id)));
        Ok(found)
    }

    fn insert_invite(
        &self,
        session: &mut ClientSession,
        invite: &Stored,
        inviter: &str,
        created: i64,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>("invites")
            .insert_one(doc! {
                "_id": rows::invite_key(self.scope, invite.digest),
                "revoked": false,
                "remaining": invite.remaining,
                "expires": invite.expires,
                "id": &invite.id,
                "inviter": inviter,
                "createdAt": at(created),
                "maxUses": invite.remaining
            })
            .session(session)
            .run()?;
        Ok(())
    }

    fn invite_receipt_key(&self, event: &str, request_id: &str) -> Document {
        let mut key = rows::key(self.scope);
        key.insert("event", event);
        key.insert("request", request_id);
        key
    }

    /// Part of every departure. A member who left or was kicked could otherwise
    /// come back with an invite of their own.
    pub(super) fn end_invites_of(
        &self,
        session: &mut ClientSession,
        inviter: &str,
    ) -> MongoResult<()> {
        let mut theirs = rows::of_community(self.scope);
        theirs.insert("inviter", inviter);
        self.db
            .collection::<Document>("invites")
            .delete_many(theirs)
            .session(session)
            .run()?;
        Ok(())
    }
}

impl MemberCommand for InviteCreate {
    type Input = Self;
    type Policy = InviteAccess;
    // The code outlives the check, but every way to it writes a row that an open
    // kick or departure also writes: the shared counter for a new invite, and
    // the invite itself for a repeat with a new code.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !(MIN_AGE_SECONDS..=MAX_INVITE_MS / 1_000).contains(&self.max_age)
            || !(1..=rows::MAX_INVITE_USES).contains(&self.max_uses)
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> InviteAccess {
        InviteAccess::Create
    }

    fn run(input: &Self, ctx: &mut Context<'_>, _: InviteGrant) -> MongoResult<Reply> {
        let (store, actor) = (ctx.store, ctx.actor);
        let now = DateTime::now().timestamp_millis();
        let digest = InviteDigest(input.digest.0);
        let key = store.invite_receipt_key(CREATED, &input.request_id);
        let id = requested_id(store.scope, &input.request_id);
        let live = store.live_invites(ctx.session, now)?;

        if let Some(receipt) = store.read(ctx.session, "audit", key.clone())? {
            if receipt.get_str("actor") != Ok(&actor.member)
                || receipt.get_i64("actorGeneration") != Ok(actor.revision)
                || receipt.get_i64("maxAge") != Ok(input.max_age)
                || receipt.get_i32("maxUses") != Ok(input.max_uses)
            {
                return Ok(Err(Failure::Conflict));
            }
            let Some(mut invite) = live.into_iter().find(|invite| invite.id == id) else {
                return Ok(Ok(
                    json!({"ok":true,"retry":true,"code":false,"invite":null}),
                ));
            };
            // Nobody has used it, so its creator may never have seen the code.
            // Give the same invite a new one. A join in the meantime conflicts
            // with this write.
            let unused = invite.remaining == input.max_uses;
            if unused && invite.digest != digest {
                let created = invite.created.ok_or_else(corrupt)?;
                let old = doc! {
                    "_id": rows::invite_key(store.scope, invite.digest),
                    "remaining": invite.remaining
                };
                let gone = store
                    .db
                    .collection::<Document>("invites")
                    .delete_one(old)
                    .session(&mut *ctx.session)
                    .run()?;
                if gone.deleted_count != 1 {
                    return Err(Error::custom(StoreError::Unavailable));
                }
                invite.digest = digest;
                store.insert_invite(ctx.session, &invite, &actor.member, created)?;
            }
            return Ok(Ok(json!({
                "ok": true, "retry": true, "code": unused, "invite": invite.value()
            })));
        }

        let mut recent = rows::key(store.scope)
            .into_iter()
            .map(|(field, value)| (format!("_id.{field}"), value))
            .collect::<Document>();
        // The same index as the forum write limits. These rows have no channel.
        recent.insert("channel", Bson::Null);
        recent.insert("actor", &actor.member);
        recent.insert("event", CREATED);
        recent.insert("createdAt", doc! { "$gt": at(now - RECENT_MS) });
        let tenth = store.nth_newest(ctx.session, "audit", recent, MAX_RECENT - 1)?;
        let own = live
            .iter()
            .filter(|invite| invite.inviter.as_ref() == Some(&actor.member))
            .count();
        if live.len() >= MAX_LIVE || own >= MAX_LIVE_PER_MEMBER {
            return Ok(Err(Failure::TooMany));
        }
        if let Some(tenth) = tenth {
            // The limit ends when the tenth newest one is old enough.
            let wait_ms = tenth.timestamp_millis() + RECENT_MS - now;
            return Ok(Err(Failure::RateLimited(RateLimit {
                wait_ms: wait_ms.clamp(1, RECENT_MS),
                slowmode: false,
            })));
        }

        // Role changes, kicks and other new invites write the same row, so
        // neither the permission nor the limits can change unnoticed.
        store.departure_fence(ctx.session)?;
        // Dead rows made here have no more use. Leave an operator's own alone.
        let mut dead = rows::of_community(store.scope);
        dead.insert("id", doc! { "$exists": true });
        dead.insert(
            "$or",
            vec![
                doc! { "remaining": { "$lte": 0 } },
                doc! { "expires": { "$lte": now } },
            ],
        );
        store
            .db
            .collection::<Document>("invites")
            .delete_many(dead)
            .session(&mut *ctx.session)
            .run()?;

        let invite = Stored {
            digest,
            id,
            inviter: Some(actor.member.clone()),
            created: Some(now),
            expires: now + input.max_age * 1_000,
            remaining: input.max_uses,
            max_uses: Some(input.max_uses),
        };
        store.insert_invite(ctx.session, &invite, &actor.member, now)?;
        store
            .db
            .collection::<Document>("audit")
            .insert_one(doc! {
                "_id": key,
                "event": CREATED,
                "actor": &actor.member,
                "actorGeneration": actor.revision,
                "invite": &invite.id,
                "maxAge": input.max_age,
                "maxUses": input.max_uses,
                "createdAt": at(now)
            })
            .session(&mut *ctx.session)
            .run()?;
        let changes = vec![
            Change::new("max_age", None, Some(input.max_age)),
            Change::new("max_uses", None, Some(i64::from(input.max_uses))),
        ];
        let found = (Action::InviteCreate, Some(invite.id.clone()), changes);
        store.log_changes(ctx.session, &actor.member, found)?;
        Ok(Ok(json!({
            "ok": true, "retry": false, "code": true, "invite": invite.value()
        })))
    }
}

impl MemberCommand for Invites {
    type Input = Self;
    type Policy = InviteAccess;
    // The list is only a view of this moment.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> InviteAccess {
        InviteAccess::SeeOrRevoke
    }

    fn run(_: &Self, ctx: &mut Context<'_>, granted: InviteGrant) -> MongoResult<Reply> {
        let now = DateTime::now().timestamp_millis();
        let invites = ctx
            .store
            .live_invites(ctx.session, now)?
            .iter()
            .filter(|invite| {
                granted.everyones || invite.inviter.as_ref() == Some(&ctx.actor.member)
            })
            .map(Stored::value)
            .collect::<Vec<_>>();
        Ok(Ok(
            json!({"ok":true,"all":granted.everyones,"invites":invites}),
        ))
    }
}

impl MemberCommand for InviteRevoke {
    type Input = Self;
    type Policy = InviteAccess;
    // It gives nobody a right, and it writes the shared counter.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !rows::valid_invite_id(&self.invite) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> InviteAccess {
        InviteAccess::SeeOrRevoke
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: InviteGrant) -> MongoResult<Reply> {
        let (store, actor) = (ctx.store, ctx.actor);
        let now = DateTime::now().timestamp_millis();
        let key = store.invite_receipt_key(REVOKED, &input.request_id);
        let reply = |retry: bool| json!({"ok":true,"invite":&input.invite,"retry":retry});
        if let Some(receipt) = store.read(ctx.session, "audit", key.clone())? {
            return Ok(
                if receipt.get_str("actor") == Ok(&actor.member)
                    && receipt.get_i64("actorGeneration") == Ok(actor.revision)
                    && receipt.get_str("invite") == Ok(&input.invite)
                {
                    Ok(reply(true))
                } else {
                    Err(Failure::Conflict)
                },
            );
        }
        // Someone else's invite looks the same as none to its non-managers.
        let Some(invite) = store
            .live_invites(ctx.session, now)?
            .into_iter()
            .filter(|invite| granted.everyones || invite.inviter.as_ref() == Some(&actor.member))
            .find(|invite| invite.id == input.invite)
        else {
            return Ok(Err(Failure::NotFound));
        };
        store.departure_fence(ctx.session)?;
        // A join spends a use in the same row, so only one of the two commits
        // first. The other then sees the result.
        let gone = store
            .db
            .collection::<Document>("invites")
            .delete_one(doc! { "_id": rows::invite_key(store.scope, invite.digest) })
            .session(&mut *ctx.session)
            .run()?;
        if gone.deleted_count != 1 {
            return Err(Error::custom(StoreError::Unavailable));
        }
        store
            .db
            .collection::<Document>("audit")
            .insert_one(doc! {
                "_id": key,
                "event": REVOKED,
                "actor": &actor.member,
                "actorGeneration": actor.revision,
                "invite": &invite.id,
                "inviter": invite.inviter.clone(),
                "createdAt": at(now)
            })
            .session(&mut *ctx.session)
            .run()?;
        let uses = Some(i64::from(invite.remaining));
        let mut changes = vec![Change::new("uses_left", uses, None)];
        // An invite that an operator made has no inviter.
        changes.extend((invite.inviter).map(|id| Change::new("inviter_id", Some(id), None)));
        let found = (Action::InviteDelete, Some(invite.id), changes);
        store.log_changes(ctx.session, &actor.member, found)?;
        Ok(Ok(reply(false)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_ids_are_stable_and_separate_their_parts() {
        let id = public_id(&[b"a", b"bc"]);
        assert!(rows::valid_invite_id(&id));
        assert_eq!(id, public_id(&[b"a", b"bc"]));
        assert_ne!(id, public_id(&[b"ab", b"c"]));
        for bad in [
            "",
            "inv-",
            &id[4..],
            &id.to_uppercase(),
            &format!("{id}0"),
            &format!("{}g", &id[..35]),
        ] {
            assert!(!rows::valid_invite_id(bad), "{bad}");
        }
    }
}
