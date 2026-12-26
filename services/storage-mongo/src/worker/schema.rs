//! Readiness: the collections and indexes that the worker needs.
use super::{corrupt, rows};
use crate::Store;
use mongodb::{
    bson::{doc, Document},
    error::{Error, Result as MongoResult},
};
use std::time::Duration;

// Require the exact one-to-one scoped canonical identity index. Extra index
// options can change uniqueness semantics, so anything beyond the unique
// partial index over discord_id fails readiness closed.
#[allow(deprecated)]
fn canonical_member_index(index: &mongodb::IndexModel) -> bool {
    let Some(options) = index.options.as_ref() else {
        return false;
    };
    let partial = doc! { "discord_id": { "$type": "string" } };
    index.keys == doc! { "_id.origin": 1, "_id.community": 1, "discord_id": 1 }
        && options.unique == Some(true)
        && options.partial_filter_expression.as_ref() == Some(&partial)
        && options.background.is_none()
        && options.expire_after.is_none()
        && options.sparse.is_none()
        && options.storage_engine.is_none()
        && options.default_language.is_none()
        && options.language_override.is_none()
        && options.text_index_version.is_none()
        && options.weights.is_none()
        && options.sphere_2d_index_version.is_none()
        && options.bits.is_none()
        && options.max.is_none()
        && options.min.is_none()
        && options.bucket_size.is_none()
        && options.collation.is_none()
        && options.wildcard_projection.is_none()
        && options.hidden.is_none()
        && options.clustered().is_none()
}

// The forum write limits read these entries on every forum write. A partial,
// sparse, hidden or collated index cannot serve that query, a unique one would
// refuse writes and a TTL one would delete audit rows.
fn forum_limit_index(index: &mongodb::IndexModel) -> bool {
    index.keys
        == doc! {
            "_id.origin": 1, "_id.community": 1, "channel": 1, "actor": 1,
            "event": 1, "createdAt": -1
        }
        && index.options.as_ref().is_none_or(|options| {
            options.partial_filter_expression.is_none()
                && options.sparse != Some(true)
                && options.hidden != Some(true)
                && options.unique != Some(true)
                && options.collation.is_none()
                && options.expire_after.is_none()
        })
}

impl Store<'_> {
    pub(super) fn ready(&self) -> MongoResult<bool> {
        let hello = self.db.run_command(doc! {"hello": 1}).run()?;
        if hello.get_bool("isWritablePrimary") != Ok(true)
            || hello.get_str("setName") != Ok("intercord")
        {
            return Err(corrupt());
        }
        let names = self.db.list_collection_names().run()?;
        for name in [
            "policies",
            "ownership_consents",
            "member_timeouts",
            "community_settings",
            "role_config",
            "channel_tombstones",
            "members",
            "audit",
            "invites",
            "proofs",
            "messages",
            "nonces",
            "chat_counters",
            "forum_threads",
            "forum_messages",
            "forum_nonces",
            "outbox",
            "attachments",
            "attachment_nonces",
        ] {
            if !names.iter().any(|n| n == name) {
                return Err(corrupt());
            }
        }
        self.check_ledger()?;
        self.check_member_identity()?;
        self.check_forum_limits()?;
        let mut session = self.client.start_session().run()?;
        let row = self
            .read(&mut session, "policies", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let (policy, _) = rows::policy(self.scope, &row).map_err(Error::custom)?;
        let settings = self
            .read(&mut session, "community_settings", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        rows::settings(self.scope, &settings).map_err(Error::custom)?;
        self.counter(&mut session)?;
        Ok(policy.allow_direct)
    }

    pub(super) fn check_ledger(&self) -> MongoResult<()> {
        for entry in self
            .db
            .collection::<Document>("proofs")
            .list_indexes()
            .run()?
        {
            let index = entry?;
            if index.keys == doc! {"expires":1}
                && index.options.is_some_and(|o| {
                    o.expire_after == Some(Duration::ZERO) && o.partial_filter_expression.is_none()
                })
            {
                return Ok(());
            }
        }
        Err(corrupt())
    }

    fn check_member_identity(&self) -> MongoResult<()> {
        let mut found = false;
        for entry in self
            .db
            .collection::<Document>("members")
            .list_indexes()
            .run()?
        {
            let index = entry?;
            if index.keys == doc! { "_id.origin": 1, "_id.community": 1, "discord_id": 1 } {
                if !canonical_member_index(&index) || found {
                    return Err(corrupt());
                }
                found = true;
            }
        }
        if found {
            Ok(())
        } else {
            Err(corrupt())
        }
    }

    fn check_forum_limits(&self) -> MongoResult<()> {
        for entry in self
            .db
            .collection::<Document>("audit")
            .list_indexes()
            .run()?
        {
            if forum_limit_index(&entry?) {
                return Ok(());
            }
        }
        Err(corrupt())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn member_identity_index_requires_exact_unique_partial_definition() {
        use mongodb::{options::IndexOptions, IndexModel};
        let keys = doc! { "_id.origin": 1, "_id.community": 1, "discord_id": 1 };
        let partial = doc! { "discord_id": { "$type": "string" } };
        let valid = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(canonical_member_index(&valid));

        let wrong_keys = IndexModel::builder()
            .keys(doc! { "_id.origin": 1, "_id.community": 1 })
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&wrong_keys));

        let non_unique = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&non_unique));

        let wrong_partial = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(doc! { "discord_id": { "$type": "int" } })
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&wrong_partial));

        let sparse = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .sparse(true)
                    .partial_filter_expression(partial)
                    .build(),
            )
            .build();
        assert!(!canonical_member_index(&sparse));

        let missing_options = IndexModel::builder().keys(keys).build();
        assert!(!canonical_member_index(&missing_options));
    }
}
