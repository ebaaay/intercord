//! Every collection and index in the community database, in one table.
//!
//! Startup, `--check` and each ping refuse a database that lacks a required
//! entry, and `--init` creates every entry. A new collection or index needs one
//! entry here and a line in the README.
use super::{corrupt, rows};
use crate::Store;
use mongodb::{
    bson::{doc, Bson, Document},
    error::{Error, Result as MongoResult},
    options::IndexOptions,
    IndexModel,
};
use std::time::Duration;

pub struct Collection {
    pub name: &'static str,
    /// Whether the worker refuses to run without it.
    pub required: bool,
    pub indexes: &'static [Index],
}

pub struct Index {
    /// Fields in index order, each ascending (1) or descending (-1).
    pub keys: &'static [(&'static str, i32)],
    pub kind: Kind,
    /// Whether the worker refuses to run without it.
    pub required: bool,
}

/// What a collection has in place of one entry of the table.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum IndexState {
    Accepted,
    Missing,
    /// An index over the same keys does not do the job or must not exist.
    Wrong,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Plain,
    /// Deletes a row once the date in its one key field has passed.
    Expiry,
    /// Unique over the rows in which this field is a string.
    UniqueString(&'static str),
}

const fn collection(name: &'static str) -> Collection {
    indexed(name, &[])
}

const fn indexed(name: &'static str, indexes: &'static [Index]) -> Collection {
    Collection {
        name,
        required: true,
        indexes,
    }
}

/// In alphabetical order.
pub const COLLECTIONS: &[Collection] = &[
    collection("attachment_nonces"),
    collection("attachments"),
    // The forum write limits read this on every forum write.
    indexed(
        "audit",
        &[Index {
            keys: &[
                ("_id.origin", 1),
                ("_id.community", 1),
                ("channel", 1),
                ("actor", 1),
                ("event", 1),
                ("createdAt", -1),
            ],
            kind: Kind::Plain,
            required: true,
        }],
    ),
    collection("channel_tombstones"),
    collection("chat_counters"),
    collection("community_settings"),
    collection("forum_messages"),
    collection("forum_nonces"),
    collection("forum_threads"),
    collection("invites"),
    collection("member_timeouts"),
    // One Discord account maps to one member in each community.
    indexed(
        "members",
        &[Index {
            keys: &[("_id.origin", 1), ("_id.community", 1), ("discord_id", 1)],
            kind: Kind::UniqueString("discord_id"),
            required: true,
        }],
    ),
    // Message queries are correct without these two, only slower.
    indexed(
        "messages",
        &[
            Index {
                keys: &[
                    ("_id.origin", 1),
                    ("_id.community", 1),
                    ("_id.channel", 1),
                    ("author", 1),
                    ("createdAt", -1),
                ],
                kind: Kind::Plain,
                required: false,
            },
            Index {
                keys: &[
                    ("_id.origin", 1),
                    ("_id.community", 1),
                    ("_id.channel", 1),
                    ("bucket", 1),
                    ("messageId", -1),
                ],
                kind: Kind::Plain,
                required: false,
            },
        ],
    ),
    collection("nonces"),
    collection("outbox"),
    // Not required, because the first join creates it. If it is lost later,
    // members can still sign in, but everything that depends on the owner is
    // refused: channels, messages, forums, roles, moderation, voice, transfers
    // and leaving.
    Collection {
        name: "ownership",
        required: false,
        indexes: &[],
    },
    collection("ownership_consents"),
    collection("policies"),
    // Spent sign-in proofs are kept until they expire.
    indexed(
        PROOFS,
        &[Index {
            keys: &[("expires", 1)],
            kind: Kind::Expiry,
            required: true,
        }],
    ),
    collection("role_config"),
    // One row for each finished step of `--upgrade`.
    collection("upgrades"),
];

const PROOFS: &str = "proofs";

impl Index {
    fn key_document(&self) -> Document {
        self.keys
            .iter()
            .map(|(field, order)| ((*field).to_owned(), Bson::Int32(*order)))
            .collect()
    }

    /// The index to create in a new database.
    pub fn model(&self) -> IndexModel {
        let options = match self.kind {
            Kind::Plain => None,
            Kind::Expiry => Some(IndexOptions::builder().expire_after(Duration::ZERO).build()),
            Kind::UniqueString(field) => Some(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(doc! { field: { "$type": "string" } })
                    .build(),
            ),
        };
        IndexModel::builder()
            .keys(self.key_document())
            .options(options)
            .build()
    }

    /// Whether an existing index does the job of this one. The order of the
    /// keys decides which queries an index can serve, and two documents with
    /// the same fields in another order are equal, so compare them in turn.
    fn accepts(&self, found: &IndexModel) -> bool {
        found.keys.iter().eq(&self.key_document())
            && match self.kind {
                Kind::Plain => plain(found),
                Kind::Expiry => expiry(found),
                Kind::UniqueString(field) => unique_string(found, field),
            }
    }

    fn state(&self, found: &[IndexModel]) -> IndexState {
        let accepted = found.iter().filter(|entry| self.accepts(entry)).count();
        // Documents are equal in any order of their keys.
        let similar = found
            .iter()
            .filter(|entry| entry.keys == self.key_document());
        match self.kind {
            // A second unique index over the same fields could refuse other
            // rows, so there must be exactly one and it must be the right one.
            Kind::UniqueString(_) => match (accepted, similar.count()) {
                (1, 1) => IndexState::Accepted,
                (_, 0) => IndexState::Missing,
                _ => IndexState::Wrong,
            },
            _ if accepted > 0 => IndexState::Accepted,
            _ if similar
                .into_iter()
                .any(|entry| entry.keys.iter().eq(&self.key_document())) =>
            {
                IndexState::Wrong
            }
            _ => IndexState::Missing,
        }
    }
}

// A partial, sparse, hidden or collated index cannot serve every query, a
// unique one would refuse writes and a TTL one would delete rows.
fn plain(index: &IndexModel) -> bool {
    index.options.as_ref().is_none_or(|options| {
        options.partial_filter_expression.is_none()
            && options.sparse != Some(true)
            && options.hidden != Some(true)
            && options.unique != Some(true)
            && options.collation.is_none()
            && options.expire_after.is_none()
    })
}

fn expiry(index: &IndexModel) -> bool {
    index.options.as_ref().is_some_and(|o| {
        o.expire_after == Some(Duration::ZERO) && o.partial_filter_expression.is_none()
    })
}

// Extra index options can change uniqueness semantics, so anything beyond the
// unique partial index over the field fails readiness closed.
#[allow(deprecated)]
fn unique_string(index: &IndexModel, field: &str) -> bool {
    let Some(options) = index.options.as_ref() else {
        return false;
    };
    let partial = doc! { field: { "$type": "string" } };
    options.unique == Some(true)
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

impl Store<'_> {
    pub(super) fn ready(&self) -> MongoResult<bool> {
        self.check_primary()?;
        if self.unfit()?.is_some() {
            return Err(corrupt());
        }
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
        self.check_upgraded(&mut session)?;
        Ok(policy.allow_direct)
    }

    pub(super) fn check_primary(&self) -> MongoResult<()> {
        let hello = self.db.run_command(doc! {"hello": 1}).run()?;
        if hello.get_bool("isWritablePrimary") != Ok(true)
            || hello.get_str("setName") != Ok("intercord")
        {
            return Err(corrupt());
        }
        Ok(())
    }

    /// The first required collection that is missing or lacks a required index.
    pub(super) fn unfit(&self) -> MongoResult<Option<&'static str>> {
        let names = self.db.list_collection_names().run()?;
        for collection in COLLECTIONS.iter().filter(|entry| entry.required) {
            if !names.iter().any(|name| name == collection.name) || !self.indexed(collection)? {
                return Ok(Some(collection.name));
            }
        }
        Ok(None)
    }

    /// The proof ledger alone, before each sign-in spends a proof.
    pub(super) fn check_ledger(&self) -> MongoResult<()> {
        for collection in COLLECTIONS.iter().filter(|entry| entry.name == PROOFS) {
            if !self.indexed(collection)? {
                return Err(corrupt());
            }
        }
        Ok(())
    }

    fn indexed(&self, collection: &Collection) -> MongoResult<bool> {
        for index in collection.indexes.iter().filter(|index| index.required) {
            if self.index_state(collection.name, index)? != IndexState::Accepted {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(super) fn index_state(&self, collection: &str, index: &Index) -> MongoResult<IndexState> {
        let found = self
            .db
            .collection::<Document>(collection)
            .list_indexes()
            .run()?
            .collect::<MongoResult<Vec<_>>>()?;
        Ok(index.state(&found))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(collection: &str) -> &'static Index {
        let entry = COLLECTIONS.iter().find(|entry| entry.name == collection);
        &entry.unwrap().indexes[0]
    }

    /// The same index, except that its last two keys changed places.
    fn swapped(index: &Index) -> IndexModel {
        let mut keys = index.keys.to_vec();
        let last = keys.len() - 1;
        keys.swap(last - 1, last);
        let mut model = index.model();
        model.keys = keys
            .iter()
            .map(|(field, order)| ((*field).to_owned(), Bson::Int32(*order)))
            .collect();
        model
    }

    #[test]
    fn the_table_is_sorted_and_accepts_its_own_indexes() {
        assert!(COLLECTIONS
            .windows(2)
            .all(|pair| pair[0].name < pair[1].name));
        for collection in COLLECTIONS {
            for index in collection.indexes {
                assert!(index.accepts(&index.model()), "{}", collection.name);
            }
        }
    }

    #[test]
    fn indexes_need_their_keys_in_order() {
        for collection in COLLECTIONS {
            for index in collection.indexes.iter().filter(|i| i.keys.len() > 1) {
                let swapped = swapped(index);
                // Documents are equal in any order, which hid this case.
                assert_eq!(swapped.keys, index.model().keys);
                assert!(!index.accepts(&swapped), "{}", collection.name);
            }
        }
    }

    #[test]
    fn plain_and_expiry_indexes_refuse_options_that_change_them() {
        let audit = index("audit");
        let proofs = index("proofs");
        let with = |index: &Index, options: IndexOptions| {
            let mut model = index.model();
            model.options = Some(options);
            model
        };
        let filter = doc! { "channel": "help" };
        for options in [
            IndexOptions::builder().unique(true).build(),
            IndexOptions::builder().sparse(true).build(),
            IndexOptions::builder().hidden(true).build(),
            IndexOptions::builder().expire_after(Duration::ZERO).build(),
            IndexOptions::builder()
                .partial_filter_expression(filter.clone())
                .build(),
        ] {
            assert!(!audit.accepts(&with(audit, options)));
        }
        let named = IndexOptions::builder().name("any".to_owned()).build();
        assert!(audit.accepts(&with(audit, named)));
        for options in [
            IndexOptions::default(),
            IndexOptions::builder()
                .expire_after(Duration::from_secs(1))
                .build(),
            IndexOptions::builder()
                .expire_after(Duration::ZERO)
                .partial_filter_expression(filter)
                .build(),
        ] {
            assert!(!proofs.accepts(&with(proofs, options)));
        }
    }

    #[test]
    fn member_identity_index_requires_exact_unique_partial_definition() {
        let members = index("members");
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
        assert!(members.accepts(&valid));

        let wrong_keys = IndexModel::builder()
            .keys(doc! { "_id.origin": 1, "_id.community": 1 })
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(!members.accepts(&wrong_keys));

        let non_unique = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .partial_filter_expression(partial.clone())
                    .build(),
            )
            .build();
        assert!(!members.accepts(&non_unique));

        let wrong_partial = IndexModel::builder()
            .keys(keys.clone())
            .options(
                IndexOptions::builder()
                    .unique(true)
                    .partial_filter_expression(doc! { "discord_id": { "$type": "int" } })
                    .build(),
            )
            .build();
        assert!(!members.accepts(&wrong_partial));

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
        assert!(!members.accepts(&sparse));

        let missing_options = IndexModel::builder().keys(keys).build();
        assert!(!members.accepts(&missing_options));
    }
}
