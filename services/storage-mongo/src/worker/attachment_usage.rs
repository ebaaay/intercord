//! How much each member and the whole community store.
//!
//! Each upload counts with its own size, also when it shares a file with
//! another one. Otherwise a total that does not grow would tell a member that
//! someone else already has the same file. An upload counts until its row is
//! removed, not until it is set aside, because its bytes are still on disk.
//!
//! The totals change in the same transaction as the upload's row.
use super::{
    corrupt, pairwise, rows, schema::collection, schema::Collection, ClientSession, MongoResult,
    Store,
};
use mongodb::bson::{doc, Bson, Document};
use std::collections::BTreeMap;

pub(super) const USAGE: &str = "attachment_usage";
pub(super) const COLLECTION: Collection = collection(USAGE);

/// Whose space is full.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Full {
    Member,
    Community,
}

impl Full {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Member => "member",
            Self::Community => "community",
        }
    }
}

/// The most bytes to store. None is no limit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Quota {
    pub(super) member: Option<i64>,
    pub(super) community: Option<i64>,
}

/// The member's own limit comes first. They can do something about that one.
fn full(quota: Quota, member: i64, community: i64, size: i64) -> Option<Full> {
    let over = |limit: Option<i64>, used: i64| {
        limit.is_some_and(|limit| used.saturating_add(size) > limit)
    };
    if over(quota.member, member) {
        Some(Full::Member)
    } else if over(quota.community, community) {
        Some(Full::Community)
    } else {
        None
    }
}

/// Whether nothing is left of the upload but its ID. Whoever erases a row like
/// that gives its space back.
fn erased(row: &Document) -> bool {
    row.get_bool("revoked") == Ok(true) && !row.contains_key("author") && !row.contains_key("size")
}

impl Store<'_> {
    fn usage_keys(&self, member: &str) -> [Document; 2] {
        let community = rows::key(self.scope);
        let mut own = community.clone();
        own.insert("member", member);
        [own, community]
    }

    fn used(&self, session: &mut ClientSession, key: Document) -> MongoResult<i64> {
        let Some(row) = self.read(session, USAGE, key)? else {
            return Ok(0);
        };
        let bytes = row.get_i64("bytes").map_err(|_| corrupt())?;
        if row.len() != 2 || bytes < 0 {
            return Err(corrupt());
        }
        Ok(bytes)
    }

    /// Whose space a new upload does not fit in.
    pub(super) fn full(
        &self,
        session: &mut ClientSession,
        member: &str,
        size: i64,
        quota: Quota,
    ) -> MongoResult<Option<Full>> {
        let [own, community] = self.usage_keys(member);
        let mine = self.used(session, own)?;
        let all = self.used(session, community)?;
        Ok(full(quota, mine, all, size))
    }

    /// Count a new upload, or say whose space it does not fit in.
    pub(super) fn add_usage(
        &self,
        session: &mut ClientSession,
        member: &str,
        size: i64,
        quota: Quota,
    ) -> MongoResult<Option<Full>> {
        if let Some(full) = self.full(session, member, size, quota)? {
            return Ok(Some(full));
        }
        for key in self.usage_keys(member) {
            self.db
                .collection::<Document>(USAGE)
                .update_one(doc! {"_id": key}, doc! {"$inc": {"bytes": size}})
                .upsert(true)
                .session(&mut *session)
                .run()?;
        }
        Ok(None)
    }

    /// Give back the space of an upload whose row goes. A total that is too
    /// small already must not keep the file on disk. `--upgrade` counts again.
    pub(super) fn subtract_usage(
        &self,
        session: &mut ClientSession,
        row: &Document,
    ) -> MongoResult<()> {
        if erased(row) {
            return Ok(());
        }
        let member = row.get_str("author").map_err(|_| corrupt())?;
        let size = row.get_i64("size").map_err(|_| corrupt())?;
        for key in self.usage_keys(member) {
            self.db
                .collection::<Document>(USAGE)
                .update_one(
                    doc! {"_id": key, "bytes": {"$gte": size}},
                    doc! {"$inc": {"bytes": -size}},
                )
                .session(&mut *session)
                .run()?;
        }
        Ok(())
    }

    /// Count every stored upload anew. The gateway must be stopped. Safe to
    /// interrupt and to repeat: a member's old total is replaced, and one
    /// without uploads goes to zero.
    pub(super) fn recount_usage(&self) -> MongoResult<()> {
        let mut totals: BTreeMap<String, i64> = BTreeMap::new();
        let mut all = 0_i64;
        let uploads = self
            .db
            .collection::<Document>("attachments")
            .find(doc! {"_id": rows::scope_range(self.scope)})
            .projection(doc! {"author": 1, "size": 1, "revoked": 1})
            .run()?;
        for row in uploads {
            let row = row?;
            if erased(&row) {
                continue;
            }
            let member = row.get_str("author").map_err(|_| corrupt())?;
            let size = row.get_i64("size").map_err(|_| corrupt())?;
            if !pairwise(member) || size < 1 {
                return Err(corrupt());
            }
            all = all.checked_add(size).ok_or_else(corrupt)?;
            *totals.entry(member.to_owned()).or_default() += size;
        }
        let usage = self.db.collection::<Document>(USAGE);
        usage
            .update_many(
                doc! {"_id": rows::scope_range(self.scope)},
                doc! {"$set": {"bytes": 0_i64}},
            )
            .run()?;
        let mut counted: Vec<(Document, i64)> = vec![(rows::key(self.scope), all)];
        for (member, bytes) in totals {
            let [own, _] = self.usage_keys(&member);
            counted.push((own, bytes));
        }
        for (key, bytes) in counted {
            usage
                .update_one(
                    doc! {"_id": Bson::Document(key)},
                    doc! {"$set": {"bytes": bytes}},
                )
                .upsert(true)
                .run()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_includes_its_last_byte_and_the_own_one_comes_first() {
        let quota = |member, community| Quota { member, community };
        for (quota, member, community, expected) in [
            (quota(Some(10), Some(100)), 5, 95, None),
            (quota(Some(10), Some(100)), 6, 6, Some(Full::Member)),
            (quota(Some(10), Some(100)), 5, 96, Some(Full::Community)),
            (quota(Some(10), Some(100)), 6, 96, Some(Full::Member)),
            (quota(None, Some(100)), 1_000, 95, None),
            (quota(Some(10), None), 0, i64::MAX - 1, None),
            (quota(None, None), i64::MAX, i64::MAX, None),
            // Lowered below what is stored already.
            (quota(Some(1), None), 5, 5, Some(Full::Member)),
        ] {
            assert_eq!(full(quota, member, community, 5), expected, "{quota:?}");
        }
    }
}
