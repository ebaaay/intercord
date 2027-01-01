//! Rows of `thread_members` from memberships that have ended.
//!
//! They count for nothing, so a departure leaves them alone, and they go
//! afterwards in parts. Nothing has to remember them: the next round finds what
//! an earlier one, another worker or an older version left.
use super::{super::rows, corrupt, field, Store, MEMBERS};
use crate::attempt::Attempt;
use intercord_storage::admission::{Member, Membership};
use mongodb::{
    bson::{doc, Bson, Document},
    error::{Error, Result as MongoResult},
    options::ReadConcern,
};
use std::{collections::HashMap, thread, time::Duration};

/// So many rows go at a time.
const PART: i64 = 1000;
/// How often to ask whether somebody has left, and how long one round may take.
const ROUND: Duration = Duration::from_secs(60);

/// What the last complete round has seen.
#[derive(Default)]
struct Seen {
    /// Every departure moves this counter.
    departures: Option<i64>,
    /// The membership of each member without other rows.
    members: HashMap<String, i64>,
}

/// Runs beside the commands for as long as the worker does.
pub(in crate::worker) fn keep_removing(store: &Store<'_>) -> ! {
    let mut seen = Seen::default();
    loop {
        // What fails or takes too long goes on in the next round.
        let _ = store
            .during(&Attempt::within(ROUND))
            .remove_ended(&mut seen);
        thread::sleep(ROUND);
    }
}

impl Store<'_> {
    fn remove_ended(&self, seen: &mut Seen) -> MongoResult<()> {
        let mut session = self.client.start_session().run()?;
        let (_, departures) = self.counters(&mut session)?;
        if seen.departures == Some(departures) {
            return Ok(());
        }
        let rows = self.db.collection::<Document>(MEMBERS);
        let [mut next, end] = rows::key_bounds(self.scope);
        let mut complete = true;
        // One step for each member, however many rows they have.
        while let Some(row) = rows
            .find_one(doc! {"_id":{"$gte":&next, "$lt":&end}})
            .projection(doc! {"_id":1})
            .sort(doc! {"_id":1})
            .run()?
        {
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let member = field(key, "member")?;
            next = rows::key(self.scope);
            next.extend(doc! {"member":member, "channel":Bson::MaxKey});
            // What is wrong with one member does not keep the rows of the others.
            if self.remove_ended_of(member, seen).is_err() {
                self.still_wanted()?;
                complete = false;
            }
        }
        if complete {
            seen.departures = Some(departures);
        }
        Ok(())
    }

    fn remove_ended_of(&self, id: &str, seen: &mut Seen) -> MongoResult<()> {
        let scope = self.scope;
        let member = Member { scope, id };
        // Only a membership that no failover can take back.
        let row = self
            .db
            .collection::<Document>("members")
            .find_one(doc! {"_id":rows::member_key(member)})
            .read_concern(ReadConcern::majority())
            .run()?;
        // `--verify` names rows of somebody who is unknown.
        let Some(row) = row else { return Ok(()) };
        let (Membership::Active { generation, .. } | Membership::Inactive { generation, .. }) =
            rows::membership(member, Some(&row)).map_err(Error::custom)?;
        if seen.members.get(id) == Some(&generation) {
            return Ok(());
        }
        let rows = self.db.collection::<Document>(MEMBERS);
        let mut ended = self.rows_of(id, None);
        ended.insert("generation", doc! {"$lt":generation});
        loop {
            self.still_wanted()?;
            let part = rows
                .find(ended.clone())
                .projection(doc! {"_id":1})
                .limit(PART)
                .run()?
                .map(|row| row?.remove("_id").ok_or_else(corrupt))
                .collect::<MongoResult<Vec<_>>>()?;
            if part.is_empty() {
                break;
            }
            // Not those that a new invitation has replaced meanwhile.
            rows.delete_many(doc! {"_id":{"$in":part}, "generation":{"$lt":generation}})
                .run()?;
        }
        seen.members.insert(id.to_owned(), generation);
        Ok(())
    }
}
