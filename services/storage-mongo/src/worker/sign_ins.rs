//! Where the live sign-ins are. With the collection `sign_ins` they outlive the
//! worker, and the database alone says what is live, also to a second worker.
//! Without it they are in this process only, and a restart ends them all.
//!
//! The rules are in grants.rs and the rows in grants/stored.rs. Here every end
//! is stored before an answer says so. While one is not, this worker refuses
//! the sign-in and goes on trying.
use super::{
    corrupt,
    dispatch::{Context, Feature},
    grants::{
        stored::{Clock, STEP_MS},
        Grant, Grants, Key, Presented, Renewal,
    },
    now, rate_limited, rows,
    schema::{Collection, Index, Kind},
    verify::survey::read,
    wire::Digest,
    Failure, Reply,
};
use crate::{attempt::Attempt, classify, run_transaction, Store, DEFAULT_TIME};
use intercord_storage::admission::{valid_member, Member};
use mongodb::{
    bson::{doc, Bson, Document},
    error::Result as MongoResult,
    options::ReadConcern,
    sync::ClientSession,
};
use std::{
    collections::BTreeSet,
    sync::{Mutex, OnceLock},
    time::Duration,
};

pub(super) const SIGN_INS: &str = "sign_ins";
pub(super) const STEP: &str = "stored-sign-ins";
/// Ends that wait for the database. With so many, nobody is let in until it
/// has taken some.
const MAX_ENDING: usize = 4096;
/// Clocks are corrected by a few seconds when a machine starts.
const CLOCK_MS: i64 = 3 * STEP_MS;

pub(super) const FEATURE: Feature = Feature {
    commands: &[],
    collections: &[Collection {
        name: SIGN_INS,
        required: false,
        saved: false,
        indexes: &[
            Index {
                keys: &[("_id.origin", 1), ("_id.community", 1), ("keys", 1)],
                kind: Kind::Plain,
                required: false,
            },
            Index {
                keys: &[("expires", 1)],
                kind: Kind::Expiry,
                required: false,
            },
        ],
        check: read::sign_ins,
    }],
};

#[derive(Default)]
pub(super) struct SignIns {
    /// Those of this process, without the collection.
    memory: Mutex<Grants>,
    /// Set if the collection was there when the worker started.
    stored: OnceLock<Clock>,
    /// Bearers whose sign-in has to end, until that is stored.
    ending: Mutex<BTreeSet<Key>>,
}

impl SignIns {
    /// Once, before the first command. An error means that the worker must not
    /// start, because it cannot know where the sign-ins are.
    pub(super) fn open(&self, store: &Store<'_>) -> MongoResult<()> {
        let names = store.db.list_collection_names().run()?;
        if names.iter().any(|name| name == SIGN_INS) {
            if store.clock_was_set_back()? {
                store.forget_sign_ins()?;
            }
            let _ = self.stored.set(Clock::start());
        }
        Ok(())
    }

    pub(super) fn are_stored(&self) -> bool {
        self.stored.get().is_some()
    }

    /// Whether a new sign-in can begin with this bearer. Ends nothing yet.
    pub(super) fn accepts(
        &self,
        store: &Store<'_>,
        bearer: &Key,
        member: &str,
    ) -> Result<bool, Failure> {
        Ok(match self.stored.get() {
            None => self.memory.lock().unwrap().accepts(bearer, member),
            Some(_) => store.sign_in_row(bearer).map_err(classify)?.is_none(),
        })
    }

    pub(super) fn insert(
        &self,
        store: &Store<'_>,
        bearer: Key,
        member: String,
        discord_id: Option<String>,
        revision: i64,
    ) -> Result<Grant, Failure> {
        let Some(clock) = self.stored.get() else {
            let mut grants = self.memory.lock().unwrap();
            let grant = grants.insert(bearer, member, discord_id, revision);
            return grant.cloned().ok_or(Failure::Denied);
        };
        let owner = Member {
            scope: store.scope,
            id: &member,
        };
        let begun = store.sign_in_transaction(|session| {
            if store.sign_in_row_in(session, &bearer)?.is_some() {
                return Ok(None);
            }
            let mut grants = store.member_sign_ins(session, owner, clock)?;
            let grant = grants.insert(bearer, member.clone(), discord_id.clone(), revision);
            let grant = grant.cloned();
            store.save_sign_ins(session, owner, &mut grants, clock)?;
            Ok(grant)
        });
        // The membership may be saved already, so this is never "nothing".
        begun.map_err(|_| Failure::Unknown)?.ok_or(Failure::Denied)
    }

    /// The live sign-in that this key stands for. Its copy can be out of date by
    /// the time it is used, but every command asks for the member again.
    pub(super) fn presented(&self, store: &Store<'_>, key: &Key) -> Result<Grant, Failure> {
        let found = self.look(store, key, |grants| match grants.present(key) {
            Presented::Live(grant) => Some(Ok(grant.clone())),
            Presented::Reused => None,
            Presented::Unknown => Some(Err(Failure::Unauthorized)),
        })?;
        match found {
            Some(answer) => answer,
            // Only a renewal tells the gateway more than this.
            None => Err(match self.reused(store, key) {
                Failure::Reused => Failure::Unauthorized,
                unsaved => unsaved,
            }),
        }
    }

    /// The sign-in that this renewal is about, so that the database can confirm
    /// its member first. `renewed` or `renew` then decides.
    pub(super) fn renewing(
        &self,
        store: &Store<'_>,
        key: &Key,
        next: &Key,
    ) -> Result<Grant, Failure> {
        let found = self.look(store, key, |grants| match grants.renewal(key, next) {
            Renewal::Replace(grant)
            | Renewal::Repeat(grant)
            | Renewal::InUse(grant)
            | Renewal::TooSoon(grant, _) => Some(Ok(grant.clone())),
            Renewal::Reused => None,
            Renewal::Unknown => Some(Err(Failure::Unauthorized)),
        })?;
        found.unwrap_or_else(|| Err(self.reused(store, key)))
    }

    /// Ask the sign-ins that have to do with this key.
    fn look<T>(
        &self,
        store: &Store<'_>,
        key: &Key,
        ask: impl FnOnce(&Grants) -> T,
    ) -> Result<T, Failure> {
        let Some(clock) = self.stored.get() else {
            return Ok(ask(&self.memory.lock().unwrap()));
        };
        let before = self.waiting();
        let Some((member, row)) = store.sign_in_row(key).map_err(classify)? else {
            return Ok(ask(&Grants::default()));
        };
        let member = Member {
            scope: store.scope,
            id: &member,
        };
        let grants = Grants::read(member, &row, clock).map_err(classify)?;
        if self.is_ending(&before, &grants, key) {
            return Err(Failure::Unavailable);
        }
        // The row has it, but with a time that cannot be. Remove it, or it would
        // count again once the clock is right.
        if !grants.knows(key) {
            self.end(store, key)?;
        }
        Ok(ask(&grants))
    }

    /// The ends that wait now. Take them before reading a row: one of them can be
    /// stored and leave the list between that read and `is_ending`.
    fn waiting(&self) -> BTreeSet<Key> {
        self.ending.lock().unwrap().clone()
    }

    fn is_ending(&self, before: &BTreeSet<Key>, grants: &Grants, key: &Key) -> bool {
        let refuses =
            |ending: &BTreeSet<Key>| ending.len() >= MAX_ENDING || grants.among(key, ending);
        refuses(before) || refuses(&self.ending.lock().unwrap())
    }

    /// Replace a bearer that is in memory. The database has confirmed the member.
    pub(super) fn renewed(&self, key: &Key, next: Key) -> Reply {
        let mut grants = self.memory.lock().unwrap();
        let decided = decide(&mut grants, key, next);
        if matches!(decided, Err(Failure::Reused)) {
            grants.end(key);
        }
        decided
    }

    /// Replace a stored bearer, in the transaction that confirmed the member.
    /// After `Reused` the caller still has to end the sign-in.
    pub(super) fn renew(&self, ctx: &mut Context<'_>, key: &Key, next: Key) -> MongoResult<Reply> {
        let clock = self.stored.get().ok_or_else(corrupt)?;
        let member = Member {
            scope: ctx.store.scope,
            id: &ctx.actor.member,
        };
        let before = self.waiting();
        let mut grants = ctx.store.member_sign_ins(ctx.session, member, clock)?;
        if self.is_ending(&before, &grants, key) {
            return Ok(Err(Failure::Unavailable));
        }
        let meant = grants.renewal(key, &next);
        let replaces = matches!(meant, Renewal::Replace(_));
        // Another member's sign-in is not among these.
        let asks = replaces || matches!(meant, Renewal::TooSoon(..));
        if asks && ctx.store.sign_in_row_in(ctx.session, &next)?.is_some() {
            return Ok(Err(Failure::Invalid));
        }
        let decided = decide(&mut grants, key, next);
        if replaces && decided.is_ok() {
            (ctx.store).save_sign_ins(ctx.session, member, &mut grants, clock)?;
        }
        Ok(decided)
    }

    /// Two parties hold this bearer. End the sign-in for both. `Reused` only if
    /// that is certain.
    pub(super) fn reused(&self, store: &Store<'_>, key: &Key) -> Failure {
        self.end(store, key).err().unwrap_or(Failure::Reused)
    }

    /// End the whole sign-in that this bearer belongs to, and say whether there
    /// was one. An error means that this may not be stored yet. The sign-in is
    /// refused from now on all the same.
    pub(super) fn end(&self, store: &Store<'_>, key: &Key) -> Result<bool, Failure> {
        let Some(clock) = self.stored.get() else {
            return Ok(self.memory.lock().unwrap().end(key));
        };
        {
            let mut ending = self.ending.lock().unwrap();
            if ending.len() < MAX_ENDING {
                ending.insert(*key);
            }
        }
        // Anybody can send a bearer that nobody has. That must cost one read, and
        // no transaction, whose commit waits for the disk.
        let found = store.sign_in_rows(&[Digest(*key)]).map_err(classify)?;
        if found.is_empty() {
            self.ending.lock().unwrap().remove(key);
            return Ok(false);
        }
        // Set by any run. Once the answer to a commit was lost, the next run finds
        // nothing, because the first one has ended it.
        let mut ended = false;
        let stored = store.sign_in_transaction(|session| {
            let Some((member, row)) = store.sign_in_row_in(session, key)? else {
                return Ok(());
            };
            let member = Member {
                scope: store.scope,
                id: &member,
            };
            let mut grants = Grants::read(member, &row, clock)?;
            ended |= grants.end(key);
            store.save_sign_ins(session, member, &mut grants, clock)
        });
        stored.map_err(classify)?;
        self.ending.lock().unwrap().remove(key);
        Ok(ended)
    }

    /// Store the ends that could not be stored when they were asked for.
    pub(super) fn end_waiting(&self, store: &Store<'_>) {
        for key in self.waiting() {
            // One that fails, such as an unreadable row, holds up no other.
            let attempt = Attempt::within(Duration::from_secs(5));
            let _ = self.end(&store.during(&attempt), &key);
        }
    }

    /// The live sign-ins that these keys stand for, each in its place. Only the
    /// database knows whether their members are still active.
    pub(super) fn live(
        &self,
        store: &Store<'_>,
        keys: &[Digest],
    ) -> Result<Vec<Option<Grant>>, Failure> {
        let Some(clock) = self.stored.get() else {
            return Ok(live(&self.memory.lock().unwrap(), keys));
        };
        let before = self.waiting();
        let mut all = Grants::default();
        for (member, row) in store.sign_in_rows(keys).map_err(classify)? {
            let member = Member {
                scope: store.scope,
                id: &member,
            };
            // One that cannot be read lets nobody in.
            if let Ok(grants) = Grants::read(member, &row, clock) {
                all.add(grants);
            }
        }
        let mut live = live(&all, keys);
        for (grant, key) in live.iter_mut().zip(keys) {
            if self.is_ending(&before, &all, &key.0) {
                *grant = None;
            }
        }
        Ok(live)
    }

    /// The member is gone at this generation. A stored sign-in names its
    /// generation, which never comes back, so its row can go by itself.
    pub(super) fn end_generation(&self, member: &str, generation: i64) {
        let mut grants = self.memory.lock().unwrap();
        grants.retain(|grant| grant.member != member || grant.revision != generation);
    }

    #[cfg(test)]
    pub(super) fn memory(&self) -> std::sync::MutexGuard<'_, Grants> {
        self.memory.lock().unwrap()
    }
}

/// What a renewal means now, in one step with the change.
fn decide(grants: &mut Grants, key: &Key, next: Key) -> Reply {
    match grants.renewal(key, &next) {
        Renewal::Replace(_) => {}
        Renewal::Repeat(grant) => return Ok(grant.identified()),
        Renewal::InUse(_) => return Err(Failure::Invalid),
        Renewal::TooSoon(_, wait_ms) => return Err(rate_limited(wait_ms)),
        Renewal::Reused => return Err(Failure::Reused),
        Renewal::Unknown => return Err(Failure::Unauthorized),
    }
    let renewed = grants.replace(key, next);
    Ok(renewed.ok_or(Failure::Unauthorized)?.identified())
}

fn live(grants: &Grants, keys: &[Digest]) -> Vec<Option<Grant>> {
    keys.iter()
        .map(|key| match grants.present(&key.0) {
            Presented::Live(grant) if grant.deadline.live() => Some(grant.clone()),
            _ => None,
        })
        .collect()
}

impl Store<'_> {
    /// The time of the last entry in the server's log never goes back. A clock
    /// that is behind it was set back, perhaps while nothing was running.
    fn clock_was_set_back(&self) -> MongoResult<bool> {
        let hello = self.db.run_command(doc! { "hello": 1 }).run()?;
        let written = hello
            .get_document("lastWrite")
            .and_then(|last| last.get_document("opTime"))
            .and_then(|time| time.get_timestamp("ts"))
            .map_err(|_| corrupt())?;
        Ok(i64::from(written.time) * 1000 > now() + CLOCK_MS)
    }

    fn forget_sign_ins(&self) -> MongoResult<()> {
        let rows = self.db.collection::<Document>(SIGN_INS);
        rows.delete_many(rows::of_community(self.scope)).run()?;
        Ok(())
    }

    fn with_keys(&self, keys: Bson) -> Document {
        doc! { "_id.origin": self.scope.origin, "_id.community": self.scope.community_id,
        "keys": keys }
    }

    /// Whose row it is. Its key is checked when the row is read.
    fn sign_in_owner(&self, row: Document) -> MongoResult<(String, Document)> {
        let id = row.get_document("_id").map_err(|_| corrupt())?;
        let id = id.get_str("member").map_err(|_| corrupt())?.to_owned();
        let scope = self.scope;
        valid_member(Member { scope, id: &id })
            .then_some((id, row))
            .ok_or_else(corrupt)
    }

    /// The rows that hold one of these keys. Only what a crash cannot take back,
    /// so that an end which is seen here stays one.
    fn sign_in_rows(&self, keys: &[Digest]) -> MongoResult<Vec<(String, Document)>> {
        self.still_wanted()?;
        let keys = keys.iter().map(|key| hex::encode(key.0));
        let keys = doc! { "$in": keys.collect::<Vec<_>>() };
        let rows = self.db.collection::<Document>(SIGN_INS);
        let found = rows
            .find(self.with_keys(keys.into()))
            .read_concern(ReadConcern::majority())
            .run()?;
        found.map(|row| self.sign_in_owner(row?)).collect()
    }

    fn sign_in_row(&self, key: &Key) -> MongoResult<Option<(String, Document)>> {
        let mut found = self.sign_in_rows(&[Digest(*key)])?;
        // Two members with one bearer cannot be. Neither gets in.
        match found.len() {
            0 | 1 => Ok(found.pop()),
            _ => Err(corrupt()),
        }
    }

    fn sign_in_row_in(
        &self,
        session: &mut ClientSession,
        key: &Key,
    ) -> MongoResult<Option<(String, Document)>> {
        self.still_wanted()?;
        let rows = self.db.collection::<Document>(SIGN_INS);
        let row = rows
            .find_one(self.with_keys(hex::encode(key).into()))
            .session(session)
            .run()?;
        row.map(|row| self.sign_in_owner(row)).transpose()
    }

    fn member_sign_ins(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        clock: &Clock,
    ) -> MongoResult<Grants> {
        let row = self.read(session, SIGN_INS, rows::member_key(member))?;
        row.map_or_else(
            || Ok(Grants::default()),
            |row| Grants::read(member, &row, clock),
        )
    }

    fn save_sign_ins(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        grants: &mut Grants,
        clock: &Clock,
    ) -> MongoResult<()> {
        let rows = self.db.collection::<Document>(SIGN_INS);
        let id = doc! { "_id": rows::member_key(member) };
        match grants.row(member, clock) {
            Some(row) => {
                let saved = rows.replace_one(id, row).upsert(true);
                saved.session(session).run().map(|_| ())
            }
            None => rows.delete_one(id).session(session).run().map(|_| ()),
        }
    }

    fn sign_in_transaction<T>(
        &self,
        run: impl FnMut(&mut ClientSession) -> MongoResult<T>,
    ) -> MongoResult<T> {
        let mut session = self.client.start_session().run()?;
        let attempt = self.attempt.clone();
        let deadline = attempt.unwrap_or_else(|| Attempt::within(DEFAULT_TIME));
        run_transaction(&self.db, &mut session, &deadline, run)
    }
}
