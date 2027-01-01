//! Changing the community's name, description and join policy.
//!
//! The name and description are in `community_settings`, the join policy is in
//! the `policies` row that every join writes. One revision covers both, and a
//! save changes them in one transaction. A join that read the old policy
//! therefore meets the save at that row, and is decided again under the new one.
use super::{
    access::{Access, Policy},
    audit_changes::field,
    audit_log::{self, Action},
    community_icon::BANNER,
    corrupt,
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    moderation::duplicate_key,
    rows, valid_id,
    wire::{optional_non_null, request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::{
    changed,
    display::{displayable, MAX_DESCRIPTION, MAX_NAME},
    valid_discord_id, CompareMiss, Store,
};
use intercord_storage::roles;
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::{Deserialize, Deserializer};
use serde_json::json;

pub(super) const EVENT: &str = "settings_changed";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EditableSettings {
    pub session: Digest,
    /// The community's ID in Discord's form, from a gateway that changes the
    /// banner. It gets the hash of the present one as well.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub guild: Option<String>,
}

request!(
    EditableSettings,
    "editable_settings",
    optional: ["guild"],
    example: { "session": "b".repeat(64), "guild": "1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateSettings {
    pub session: Digest,
    /// The revision that the values were read at.
    pub revision: i64,
    /// The values that were read. An operator may change the database without
    /// raising the revision, and a save from an old page must not undo that.
    pub from: Settings,
    pub name: String,
    #[serde(deserialize_with = "nullable")]
    pub description: Option<String>,
    /// Whether people can join without an invite.
    pub direct: bool,
    pub request_id: String,
}

request!(
    UpdateSettings,
    "update_settings",
    optional: [],
    example: { "session": "b".repeat(64), "revision": 0,
        "from": { "name": "Retro", "description": null, "direct": false },
        "name": "Retro Games", "description": "Classic games", "direct": true, "request_id": "req-1" }
);

/// Null clears the value. Leaving the field out is an error.
pub(super) fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    input: D,
) -> Result<Option<T>, D::Error> {
    Option::deserialize(input)
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<EditableSettings>(), member::<UpdateSettings>()],
    collections: &[],
};

/// The owner, or a member with `ADMINISTRATOR` or `MANAGE_GUILD`.
pub(super) struct ManageCommunity;

impl Policy for ManageCommunity {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.store.roles(ctx.session)?;
        let allowed = roles::holds(
            &config,
            (&ctx.actor.member, ctx.actor.revision),
            (&owner, owner_generation),
            roles::MANAGE_GUILD,
        );
        Ok(if allowed {
            Ok(())
        } else {
            Err(Failure::Denied)
        })
    }
}

/// Everything that a save sets.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    name: String,
    #[serde(deserialize_with = "nullable")]
    description: Option<String>,
    direct: bool,
}

impl Settings {
    fn changes(&self, after: &Self) -> Vec<audit_log::Change> {
        let pair = (Some(self), Some(after));
        [
            field("name", pair, |one| Some(one.name.clone())),
            field("description", pair, |one| one.description.clone()),
            field("direct", pair, |one| Some(one.direct)),
        ]
        .into_iter()
        .flatten()
        .collect()
    }

    fn row(&self) -> Document {
        doc! { "name": &self.name, "description": nullable_text(&self.description),
        "direct": self.direct }
    }
}

fn nullable_text(value: &Option<String>) -> Bson {
    value.clone().map_or(Bson::Null, Bson::String)
}

/// What the database holds, as clients can show it.
struct Stored {
    settings: Settings,
    revision: i64,
    sound: bool,
    icon: bool,
}

pub(super) struct Change {
    revision: i64,
    from: Settings,
    settings: Settings,
    request_id: String,
}

impl Change {
    fn receipt(&self, ctx: &Context<'_>, before: &Settings, revision: i64) -> Document {
        doc! {
            "_id": receipt_key(ctx.store, &self.request_id),
            "event": EVENT,
            "actor": &ctx.actor.member,
            "actorGeneration": ctx.actor.revision,
            "revision": revision,
            "createdAt": DateTime::now(),
            "before": before.row(),
            "after": self.settings.row(),
        }
    }

    /// The revision of the same request from the same member, or `None` if the
    /// ID was used for anything else.
    fn completed(&self, ctx: &Context<'_>, receipt: &Document) -> MongoResult<Option<i64>> {
        let revision = receipt.get_i64("revision").map_err(|_| corrupt())?;
        let after = receipt.get_document("after").map_err(|_| corrupt())?;
        if receipt.len() != 8
            || receipt.get_str("event") != Ok(EVENT)
            || !(1..=MAX_GENERATION).contains(&revision)
        {
            return Err(corrupt());
        }
        let same = receipt.get_str("actor") == Ok(&ctx.actor.member)
            && receipt.get_i64("actorGeneration") == Ok(ctx.actor.revision)
            && revision == self.revision + 1
            && *after == self.settings.row();
        Ok(same.then_some(revision))
    }
}

fn receipt_key(store: &Store<'_>, request_id: &str) -> Document {
    let mut id = rows::key(store.scope);
    id.insert("event", EVENT);
    id.insert("request", request_id);
    id
}

impl Store<'_> {
    fn stored_settings(&self, session: &mut ClientSession) -> MongoResult<Stored> {
        let row = self
            .read(session, "community_settings", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let stored = rows::settings(self.scope, &row).map_err(Error::custom)?;
        let row = self
            .read(session, "policies", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let (policy, _) = rows::policy(self.scope, &row).map_err(Error::custom)?;
        Ok(Stored {
            settings: Settings {
                name: stored.name,
                description: stored.description,
                direct: policy.allow_direct,
            },
            revision: stored.revision,
            sound: stored.sound,
            icon: stored.icon.is_some(),
        })
    }

    fn save_settings(
        &self,
        session: &mut ClientSession,
        before: &Stored,
        after: &Settings,
        revision: i64,
    ) -> MongoResult<()> {
        // A transfer, kick, timeout or role change writes the same row. Without
        // it, this could commit from a snapshot in which the member still had
        // the right.
        self.departure_fence(session)?;
        let mut change = doc! {
            "name": &after.name,
            "description": nullable_text(&after.description),
            "revision": revision,
        };
        // Either there is none, or clients refuse the stored one.
        if !before.icon {
            change.insert("icon", Bson::Null);
        }
        changed(
            self.db
                .collection::<Document>("community_settings")
                .update_one(
                    doc! { "_id": rows::key(self.scope), "revision": revision - 1 },
                    doc! { "$set": change },
                )
                .session(&mut *session)
                .run()?,
        )?;
        if before.settings.direct != after.direct {
            changed(
                self.db
                    .collection::<Document>("policies")
                    .update_one(
                        doc! { "_id": rows::key(self.scope), "direct": before.settings.direct },
                        doc! { "$set": { "direct": after.direct } },
                    )
                    .session(&mut *session)
                    .run()?,
            )?;
        }
        Ok(())
    }
}

impl MemberCommand for EditableSettings {
    type Input = Self;
    type Policy = ManageCommunity;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if (self.guild.as_deref()).is_some_and(|id| !valid_discord_id(id)) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageCommunity {
        ManageCommunity
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        if (input.guild.as_ref()).is_some_and(|id| *id != guild_id(ctx.store.scope)) {
            return Ok(Err(Failure::NotFound));
        }
        let Stored {
            settings, revision, ..
        } = ctx.store.stored_settings(ctx.session)?;
        let mut reply = json!({
            "ok": true,
            "revision": revision,
            "name": settings.name,
            "description": settings.description,
            "direct": settings.direct
        });
        if input.guild.is_some() {
            reply["banner"] = json!(ctx.store.picture_hash(ctx.session, BANNER)?);
        }
        Ok(Ok(reply))
    }
}

impl MemberCommand for UpdateSettings {
    type Input = Change;
    type Policy = ManageCommunity;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Change), Failure> {
        if !(0..MAX_GENERATION).contains(&self.revision)
            || !displayable(&self.name, MAX_NAME)
            || self
                .description
                .as_deref()
                .is_some_and(|text| !displayable(text, MAX_DESCRIPTION))
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        let change = Change {
            revision: self.revision,
            from: self.from,
            settings: Settings {
                name: self.name,
                description: self.description,
                direct: self.direct,
            },
            request_id: self.request_id,
        };
        Ok((self.session, change))
    }

    fn policy(_: &Change) -> ManageCommunity {
        ManageCommunity
    }

    fn run(change: &Change, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let saved = |revision: i64, retry: bool| {
            Ok(json!({"ok": true, "revision": revision, "retry": retry}))
        };
        // The receipt decides before the revision does, because the first
        // attempt has already moved the revision on.
        let key = receipt_key(ctx.store, &change.request_id);
        if let Some(receipt) = ctx.store.read(ctx.session, "audit", key)? {
            return Ok(match change.completed(ctx, &receipt)? {
                Some(revision) => saved(revision, true),
                None => Err(Failure::Conflict),
            });
        }
        let before = ctx.store.stored_settings(ctx.session)?;
        let revision = before.revision;
        if revision != change.revision || before.settings != change.from {
            return Ok(Err(Failure::Conflict));
        }
        // Without this, saving what is shown would keep a bad stored value.
        if before.settings == change.settings && before.sound {
            return Ok(saved(revision, false));
        }
        // Each save makes every connected client read again.
        let written = doc! {
            "_id.origin": ctx.store.scope.origin,
            "_id.community": ctx.store.scope.community_id,
            "channel": Bson::Null,
            "actor": &ctx.actor.member,
            "event": EVENT,
        };
        let now = DateTime::now();
        if let Some(limit) = ctx
            .store
            .write_limited(ctx.session, "audit", &written, 0, now)?
        {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let next = revision + 1;
        ctx.store
            .save_settings(ctx.session, &before, &change.settings, next)?;
        ctx.store
            .db
            .collection::<Document>("audit")
            .insert_one(change.receipt(ctx, &before.settings, next))
            .session(&mut *ctx.session)
            .run()
            .map_err(|error| {
                // The same request committed elsewhere first. Look again and
                // find its receipt.
                if duplicate_key(&error) {
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        let changes = before.settings.changes(&change.settings);
        let found = (Action::Community, None, changes);
        ctx.store
            .log_changes(ctx.session, &ctx.actor.member, found)?;
        Ok(saved(next, false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{attempt::Attempt, worker::dispatch::offline};
    use serde_json::Value;
    use std::time::Duration;

    /// Asks an offline worker. A request that gets past its own check ends at
    /// the unknown session.
    fn error(change: impl FnOnce(&mut Value)) -> Value {
        let mut body = json!({"op":"update_settings","session":"b".repeat(64),"revision":0,
            "from":{"name":"Old ","description":null,"direct":true},
            "name":"Retro","description":null,"direct":false,"request_id":"r"});
        change(&mut body);
        let mut reply = json!(null);
        offline(|worker| {
            reply = match worker.dispatch(
                &Attempt::within(Duration::from_secs(5)),
                "update_settings",
                body.to_string().as_bytes(),
            ) {
                Ok(value) => value,
                Err(error) => json!(error),
            }
        });
        reply
    }

    #[test]
    fn a_save_is_checked_before_the_session() {
        assert_eq!(error(|_| {}), "unauthorized");
        assert_eq!(
            error(|body| body["description"] = json!("Games")),
            "unauthorized"
        );
        for (field, bad) in [
            ("revision", json!(-1)),
            ("revision", json!(MAX_GENERATION)),
            ("revision", json!("0")),
            ("from", json!(null)),
            ("from", json!({"name":"Old","direct":true})),
            (
                "from",
                json!({"name":"Old","description":null,"direct":true,"icon":null}),
            ),
            ("name", json!(null)),
            ("name", json!("")),
            ("name", json!("Retro ")),
            ("name", json!("Re\u{202e}tro")),
            ("name", json!("\u{3164}")),
            ("name", json!("\u{1f600}".repeat(51))),
            ("description", json!("")),
            ("description", json!("a\nb")),
            ("description", json!("a".repeat(161))),
            ("direct", json!(null)),
            ("direct", json!(1)),
            ("request_id", json!("")),
            ("request_id", json!("a b")),
        ] {
            assert_eq!(
                error(|body| body[field] = bad.clone()),
                "invalid",
                "{field} {bad}"
            );
        }
    }
}
