//! Every collection and index in the community database.
//!
//! Each feature lists its own. Startup, `--check` and each ping refuse a
//! database that lacks a required entry, `--init` creates every entry, and
//! `--verify` checks the rows of every entry with the function it names.
use super::{
    chat_commands::LIVE_MESSAGES, corrupt, rows, search_index::SEARCH, sign_ins::SIGN_INS,
    verify::survey::Check, FEATURES,
};
use crate::Store;
use mongodb::{
    bson::{doc, from_document, Bson, Document},
    error::{Error, Result as MongoResult},
    options::IndexOptions,
    IndexModel,
};
use std::{sync::atomic::Ordering::Relaxed, time::Duration};

pub struct Collection {
    pub name: &'static str,
    /// Whether the worker refuses to run without it.
    pub required: bool,
    /// Whether a backup holds it. What is not saved ends with a restore.
    pub saved: bool,
    pub indexes: &'static [Index],
    /// Takes each row when `--verify` reads the community.
    pub(super) check: Check,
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
    /// Holds only the rows that have this field. A query must ask for it too.
    Present(&'static str),
}

pub(super) const fn collection(name: &'static str, check: Check) -> Collection {
    indexed(name, check, &[])
}

pub(super) const fn indexed(
    name: &'static str,
    check: Check,
    indexes: &'static [Index],
) -> Collection {
    Collection {
        name,
        required: true,
        saved: true,
        indexes,
        check,
    }
}

/// A collection that MongoDB creates with its first row.
pub(super) const fn optional(name: &'static str, check: Check) -> Collection {
    Collection {
        name,
        required: false,
        saved: true,
        indexes: &[],
        check,
    }
}

/// Every collection of every feature, in alphabetical order.
pub fn collections() -> Vec<&'static Collection> {
    let mut all = FEATURES
        .iter()
        .flat_map(|feature| feature.collections)
        .collect::<Vec<_>>();
    all.sort_unstable_by_key(|entry| entry.name);
    all
}

pub(super) const PROOFS: &str = "proofs";

impl Index {
    pub(super) fn key_document(&self) -> Document {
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
            Kind::Present(field) => Some(
                IndexOptions::builder()
                    .partial_filter_expression(doc! { field: { "$exists": true } })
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
                Kind::Present(field) => present(found, field),
            }
    }

    /// Whether an existing index is over the same keys, so that this one takes
    /// its place. Documents are equal in any order of their keys. The order
    /// matters here except for a unique index, where a second one over the same
    /// fields could refuse other rows.
    fn replaces(&self, found: &IndexModel) -> bool {
        let keys = self.key_document();
        found.keys == keys
            && (matches!(self.kind, Kind::UniqueString(_)) || found.keys.iter().eq(&keys))
    }

    /// What to tell an operator whose database lacks this index, which the worker
    /// can do without. MongoDB refuses to create an index beside one that has the
    /// same name and other options, so those must go first.
    fn advice(&self, collection: &str, found: &[IndexModel]) -> Option<String> {
        const COST: &str = "Everything works without it, but some commands read many more rows, \
             also those of other communities.";
        let create = self.shell_command(collection);
        match self.state(found) {
            IndexState::Accepted => None,
            IndexState::Missing => Some(format!(
                "An index is missing. {COST} Create it in the MongoDB shell: {create}"
            )),
            IndexState::Wrong => {
                let drops: String = found
                    .iter()
                    .filter(|entry| self.replaces(entry) && !self.accepts(entry))
                    .filter_map(|entry| entry.options.as_ref()?.name.as_ref())
                    .map(|name| format!("db.{collection}.dropIndex({}); ", Bson::from(name)))
                    .collect();
                Some(format!(
                    "An index has the right fields, but options that make it useless here. {COST} \
                     Replace it in the MongoDB shell: {drops}{create}"
                ))
            }
        }
    }

    /// The command that creates it in the MongoDB shell.
    fn shell_command(&self, collection: &str) -> String {
        let keys = self
            .keys
            .iter()
            .map(|(field, order)| format!("\"{field}\": {order}"))
            .collect::<Vec<_>>()
            .join(", ");
        let options = match self.kind {
            Kind::Plain => String::new(),
            Kind::Expiry => ", { expireAfterSeconds: 0 }".into(),
            Kind::UniqueString(field) => format!(
                ", {{ unique: true, partialFilterExpression: {{ \"{field}\": {{ $type: \"string\" }} }} }}"
            ),
            Kind::Present(field) => format!(
                ", {{ partialFilterExpression: {{ \"{field}\": {{ $exists: true }} }} }}"
            ),
        };
        format!("db.{collection}.createIndex({{ {keys} }}{options})")
    }

    fn state(&self, found: &[IndexModel]) -> IndexState {
        let accepted = found.iter().filter(|entry| self.accepts(entry)).count();
        let similar = found.iter().filter(|entry| self.replaces(entry)).count();
        match self.kind {
            // A second unique index over the same fields could refuse other
            // rows, so there must be exactly one and it must be the right one.
            Kind::UniqueString(_) => match (accepted, similar) {
                (1, 1) => IndexState::Accepted,
                (_, 0) => IndexState::Missing,
                _ => IndexState::Wrong,
            },
            _ if accepted > 0 => IndexState::Accepted,
            _ if similar > 0 => IndexState::Wrong,
            _ => IndexState::Missing,
        }
    }
}

// A partial, sparse, hidden or collated index cannot serve every query, a
// unique one would refuse writes and a TTL one would delete rows.
fn plain(index: &IndexModel) -> bool {
    index
        .options
        .as_ref()
        .is_none_or(|options| options.partial_filter_expression.is_none() && harmless(options))
}

fn present(index: &IndexModel, field: &str) -> bool {
    index.options.as_ref().is_some_and(|options| {
        options.partial_filter_expression.as_ref() == Some(&doc! { field: { "$exists": true } })
            && harmless(options)
    })
}

fn harmless(options: &IndexOptions) -> bool {
    options.sparse != Some(true)
        && options.hidden != Some(true)
        && options.unique != Some(true)
        && options.collation.is_none()
        && options.expire_after.is_none()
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
        // Each ping looks again, so a new index is used without a restart.
        let live = self.index_state("messages", &LIVE_MESSAGES)?;
        self.live_index.store(live == IndexState::Accepted, Relaxed);
        Ok(policy.allow_direct)
    }

    /// Whether every stored setting can be shown. A worker runs without this,
    /// so that the owner can repair them. `--check` tells the operator.
    pub(super) fn settings_are_sound(&self) -> bool {
        self.settings().is_ok_and(|settings| settings.sound)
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
        for collection in collections().into_iter().filter(|entry| entry.required) {
            if !names.iter().any(|name| name == collection.name) || !self.indexed(collection)? {
                return Ok(Some(collection.name));
            }
        }
        Ok(None)
    }

    /// What to do about the missing or wrong indexes without which the worker
    /// runs, but reads far more rows than it needs, and about an optional upgrade.
    /// For `--check`.
    pub(super) fn slow_without(&self) -> MongoResult<Vec<String>> {
        let names = self.db.list_collection_names().run()?;
        let mut advice = Vec::new();
        for collection in collections() {
            if !names.iter().any(|name| name == collection.name) {
                continue;
            }
            for index in collection.indexes.iter().filter(|index| !index.required) {
                let found = self.indexes(collection.name)?;
                // `--upgrade` also creates this one, see below.
                if collection.name != SEARCH || index.state(&found) == IndexState::Wrong {
                    advice.extend(index.advice(collection.name, &found));
                }
            }
        }
        // Only `--check` can say these, because the worker runs without.
        if !names.iter().any(|name| name == SIGN_INS) {
            advice.push(
                "Every restart of the host signs all members out. Run `intercord-mongo \
                 --upgrade`, so that they stay signed in."
                    .to_owned(),
            );
        }
        let mut session = self.client.start_session().run()?;
        if !advice.iter().any(|line| line.contains(SEARCH))
            && !self.search_complete(&mut session)?
        {
            advice.push(
                "The word index for message search is not complete. Run `intercord-mongo \
                 --upgrade` to add the messages that it lacks. Everything else works without it."
                    .to_owned(),
            );
        }
        Ok(advice)
    }

    /// The proof ledger alone, before each sign-in spends a proof.
    pub(super) fn check_ledger(&self) -> MongoResult<()> {
        for collection in collections()
            .into_iter()
            .filter(|entry| entry.name == PROOFS)
        {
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
        Ok(index.state(&self.indexes(collection)?))
    }

    /// The indexes that queries can use.
    fn indexes(&self, collection: &str) -> MongoResult<Vec<IndexModel>> {
        // Plain `listIndexes` names an index as soon as its build starts, and
        // queries cannot use it before the end. Asked for the builds, the
        // server lists those without `key` at the top level.
        let entries = self
            .db
            .run_cursor_command(doc! {"listIndexes": collection, "includeBuildUUIDs": true})
            .run()?;
        let mut found = Vec::new();
        for entry in entries {
            let entry = entry?;
            if entry.contains_key("key") {
                found.push(from_document(entry).map_err(|_| corrupt())?);
            }
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(collection: &str) -> &'static Index {
        let entry = collections()
            .into_iter()
            .find(|entry| entry.name == collection);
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
    fn collections_are_unique_and_the_table_accepts_its_own_indexes() {
        // One feature owns each collection.
        assert!(collections()
            .windows(2)
            .all(|pair| pair[0].name < pair[1].name));
        for collection in collections() {
            for index in collection.indexes {
                assert!(index.accepts(&index.model()), "{}", collection.name);
            }
        }
    }

    #[test]
    fn indexes_need_their_keys_in_order() {
        for collection in collections() {
            for index in collection.indexes.iter().filter(|i| i.keys.len() > 1) {
                let swapped = swapped(index);
                // Documents are equal in any order, which hid this case.
                assert_eq!(swapped.keys, index.model().keys);
                assert!(!index.accepts(&swapped), "{}", collection.name);
            }
        }
    }

    #[test]
    fn the_shell_command_names_the_keys_and_options() {
        assert_eq!(
            index("proofs").shell_command("proofs"),
            r#"db.proofs.createIndex({ "expires": 1 }, { expireAfterSeconds: 0 })"#
        );
        assert_eq!(
            index("members").shell_command("members"),
            r#"db.members.createIndex({ "_id.origin": 1, "_id.community": 1, "discord_id": 1 }, { unique: true, partialFilterExpression: { "discord_id": { $type: "string" } } })"#
        );
    }

    #[test]
    fn the_advice_drops_only_an_index_that_is_in_the_way() {
        let audit = index("audit");
        let create = audit.shell_command("audit");
        let named = |mut model: IndexModel, name: &str, unique: bool| {
            let options = IndexOptions::builder().name(name.to_owned());
            model.options = Some(options.unique(unique).build());
            model
        };
        let good = named(audit.model(), "good", false);
        let wrong = named(audit.model(), "wrong", true);
        let other = named(swapped(audit), "other", true);
        let advice = |found: &[IndexModel]| audit.advice("audit", found);

        assert_eq!(advice(&[good, wrong.clone()]), None);
        for found in [&[][..], std::slice::from_ref(&other)] {
            let text = advice(found).unwrap();
            assert!(text.starts_with("An index is missing.") && text.ends_with(&create));
            assert!(!text.contains("dropIndex"), "{text}");
        }
        let text = advice(&[other, wrong]).unwrap();
        let drop = r#"shell: db.audit.dropIndex("wrong"); "#;
        assert!(text.ends_with(&format!("{drop}{create}")), "{text}");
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
