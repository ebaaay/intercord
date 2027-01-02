//! Sign-ins as the collection `sign_ins` holds them: one row for each member
//! with all of theirs, so that two changes for one member never both happen.
//!
//! A row holds digests and times, never a bearer. Only the wall clock outlives
//! a process, so a time that lies further ahead than it ever can means that
//! the clock was set back, and the sign-in does not count.
use super::{
    Bearer, Deadline, Grant, Grants, Key, Replaced, MAX_MEMBER_SIGN_INS, OVERLAP_MS, PACE_MS,
    SESSION_MS, SIGN_IN_MS,
};
use crate::{
    rows, valid_discord_id,
    worker::{corrupt, digest, now, MAX_GENERATION},
};
use intercord_storage::admission::Member;
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    error::Result as MongoResult,
};
use std::{
    collections::BTreeSet,
    time::{Duration, Instant},
};

/// Clocks are corrected by less than this all the time.
pub(in crate::worker) const STEP_MS: i64 = 2_000;

/// How far the wall clock was set back since this process started. Its rows go on
/// as if it had not been.
pub(in crate::worker) struct Clock {
    wall: i64,
    start: Instant,
}

impl Clock {
    pub(in crate::worker) fn start() -> Self {
        Self {
            wall: now(),
            start: Instant::now(),
        }
    }

    fn behind(&self) -> i64 {
        let passed = i64::try_from(self.start.elapsed().as_millis()).unwrap_or(i64::MAX);
        let behind = self.wall.saturating_add(passed).saturating_sub(now());
        if behind > STEP_MS {
            behind
        } else {
            0
        }
    }

    #[cfg(test)]
    pub(super) fn set_back(ms: i64) -> Self {
        Self {
            wall: now() + ms,
            start: Instant::now(),
        }
    }
}

impl Deadline {
    /// Nothing if it ends later than it can.
    fn stored(at: i64, max_ms: i64, behind: i64) -> Option<Self> {
        let now = now();
        let left = at.checked_sub(behind)?.checked_sub(now)?;
        (left <= max_ms + STEP_MS).then(|| Self {
            expires: now + left.min(max_ms),
            until: Instant::now() + Duration::from_millis(left.clamp(0, max_ms) as u64),
        })
    }
}

/// One sign-in of a row, before anything is said about the time.
struct Entry {
    id: Key,
    generation: i64,
    discord_id: Option<String>,
    ends: i64,
    expires: i64,
    /// Each with the bearer that replaced it, and when.
    bearers: Vec<(Key, Option<(Key, i64)>)>,
}

fn key(row: &Document, field: &str) -> MongoResult<Key> {
    let text = row.get_str(field).map_err(|_| corrupt())?;
    digest(text).ok_or_else(corrupt)
}

fn time(row: &Document, field: &str) -> MongoResult<i64> {
    let time = row.get_datetime(field).map_err(|_| corrupt())?;
    Ok(time.timestamp_millis())
}

fn require(holds: bool) -> MongoResult<()> {
    holds.then_some(()).ok_or_else(corrupt)
}

fn entry(row: &Document) -> MongoResult<Entry> {
    let discord_id = match row.get("discord_id") {
        None => None,
        Some(Bson::String(id)) if valid_discord_id(id) => Some(id.clone()),
        Some(_) => return Err(corrupt()),
    };
    require(row.len() == 5 + usize::from(discord_id.is_some()))?;
    let mut bearers = Vec::new();
    for bearer in row.get_array("bearers").map_err(|_| corrupt())? {
        let bearer = bearer.as_document().ok_or_else(corrupt)?;
        let replaced = match bearer.len() {
            1 => None,
            3 => Some((key(bearer, "by")?, time(bearer, "replaced")?)),
            _ => return Err(corrupt()),
        };
        bearers.push((key(bearer, "digest")?, replaced));
    }
    let entry = Entry {
        id: key(row, "id")?,
        generation: row.get_i64("generation").map_err(|_| corrupt())?,
        discord_id,
        ends: time(row, "ends")?,
        expires: time(row, "expires")?,
        bearers,
    };
    require((1..MAX_GENERATION).contains(&entry.generation) && entry.expires <= entry.ends)?;
    // Exactly one is current, and each other one was replaced by one of these.
    let current = entry.bearers.iter().filter(|(_, by)| by.is_none());
    require(current.count() == 1)?;
    let known = |by: &Key| entry.bearers.iter().any(|(bearer, _)| bearer == by);
    let replaced = entry.bearers.iter().filter_map(|(_, replaced)| *replaced);
    require(replaced.into_iter().all(|(by, _)| known(&by)))?;
    Ok(entry)
}

/// The sign-ins of a row, if it is exactly one that `row` can have written.
fn entries(member: Member, stored: &Document) -> MongoResult<Vec<Entry>> {
    let id = stored.get_document("_id").map_err(|_| corrupt())?;
    require(stored.len() == 4 && id.iter().eq(&rows::member_key(member)))?;
    let list = stored.get_array("sign_ins").map_err(|_| corrupt())?;
    require((1..=MAX_MEMBER_SIGN_INS).contains(&list.len()))?;
    let found = list
        .iter()
        .map(|entry| self::entry(entry.as_document().ok_or_else(corrupt)?))
        .collect::<MongoResult<Vec<_>>>()?;
    // What the index finds and when MongoDB may delete the row.
    let mut keys = BTreeSet::new();
    let all = found.iter().flat_map(|entry| {
        let bearers = entry.bearers.iter().map(|(bearer, _)| *bearer);
        bearers.chain([entry.id])
    });
    for key in all {
        require(keys.insert(hex::encode(key)))?;
    }
    let named = stored.get_array("keys").map_err(|_| corrupt())?;
    require(named.len() == keys.len() && named.iter().filter_map(Bson::as_str).eq(&keys))?;
    let last = found.iter().map(|entry| entry.expires).max();
    require(last == Some(time(stored, "expires")?))?;
    Ok(found)
}

/// For `--verify`: the generation of each sign-in and every digest of a row.
pub(in crate::worker) fn survey(
    member: Member,
    stored: &Document,
) -> MongoResult<(Vec<i64>, Vec<Key>)> {
    let found = entries(member, stored)?;
    let bearers = |entry: &Entry| {
        entry
            .bearers
            .iter()
            .map(|(key, _)| *key)
            .collect::<Vec<_>>()
    };
    let keys = found
        .iter()
        .flat_map(|entry| [bearers(entry), vec![entry.id]].concat());
    Ok((
        found.iter().map(|entry| entry.generation).collect(),
        keys.collect(),
    ))
}

impl Grants {
    /// The sign-ins of one member. One with a time that cannot be is left out,
    /// and the next change of the row removes it.
    pub(in crate::worker) fn read(
        member: Member,
        stored: &Document,
        clock: &Clock,
    ) -> MongoResult<Self> {
        let behind = clock.behind();
        let mut grants = Self::default();
        for entry in entries(member, stored)? {
            let replaced = |(by, at): (Key, i64)| {
                Some(Replaced {
                    by,
                    overlap: Deadline::stored(at.checked_add(OVERLAP_MS)?, OVERLAP_MS, behind)?,
                    remembered: Deadline::stored(at.checked_add(SESSION_MS)?, SESSION_MS, behind)?,
                })
            };
            let newest = entry.bearers.iter().filter_map(|(_, by)| *by);
            let newest = newest.map(|(_, at)| at).max();
            let rested =
                newest.and_then(|at| Deadline::stored(at.checked_add(PACE_MS)?, PACE_MS, behind));
            let bearers: Option<Vec<_>> = entry
                .bearers
                .iter()
                .map(|(bearer, by)| {
                    let replaced = match by {
                        None => None,
                        Some(by) => Some(replaced(*by)?),
                    };
                    let sign_in = entry.id;
                    Some((*bearer, Bearer { sign_in, replaced }))
                })
                .collect();
            let (Some(bearers), Some(deadline), Some(ends)) = (
                bearers,
                Deadline::stored(entry.expires, SESSION_MS, behind),
                Deadline::stored(entry.ends, SIGN_IN_MS, behind),
            ) else {
                continue;
            };
            grants.bearers.extend(bearers);
            grants.sign_ins.insert(
                entry.id,
                Grant {
                    member: member.id.to_owned(),
                    discord_id: entry.discord_id,
                    revision: entry.generation,
                    deadline,
                    id: entry.id,
                    ends,
                    rested,
                    bot: false,
                },
            );
        }
        Ok(grants)
    }

    /// The row for these sign-ins, which are all of this member. Nothing if none
    /// is left.
    pub(in crate::worker) fn row(&mut self, member: Member, clock: &Clock) -> Option<Document> {
        self.sweep();
        let behind = clock.behind();
        let date = |at: i64| DateTime::from_millis(at + behind);
        let mut keys = BTreeSet::new();
        let mut sign_ins: Vec<&Grant> = self.sign_ins.values().collect();
        sign_ins.sort_by_key(|grant| (grant.ends.expires, grant.id));
        let last = sign_ins.iter().map(|grant| grant.deadline.expires).max()?;
        let mut list = Vec::new();
        for grant in sign_ins {
            keys.insert(hex::encode(grant.id));
            let mut bearers = Vec::new();
            for (key, bearer) in &self.bearers {
                if bearer.sign_in != grant.id {
                    continue;
                }
                keys.insert(hex::encode(key));
                let mut row = doc! { "digest": hex::encode(key) };
                if let Some(replaced) = &bearer.replaced {
                    row.insert("by", hex::encode(replaced.by));
                    row.insert("replaced", date(replaced.remembered.expires - SESSION_MS));
                }
                bearers.push(row);
            }
            let mut row = doc! {
                "id": hex::encode(grant.id),
                "generation": grant.revision,
                "ends": date(grant.ends.expires),
                "expires": date(grant.deadline.expires),
                "bearers": bearers,
            };
            if let Some(id) = &grant.discord_id {
                row.insert("discord_id", id);
            }
            list.push(row);
        }
        Some(doc! {
            "_id": rows::member_key(member),
            "sign_ins": list,
            "keys": keys.into_iter().collect::<Vec<_>>(),
            "expires": date(last),
        })
    }

    /// Whether one of these belongs to the sign-in that this key stands for, if
    /// there is one.
    pub(in crate::worker) fn among(&self, key: &Key, ending: &BTreeSet<Key>) -> bool {
        let sign_in = self.bearers.get(key).map_or(key, |bearer| &bearer.sign_in);
        ending.contains(sign_in)
            || ending.iter().any(|key| {
                let bearer = self.bearers.get(key);
                bearer.is_some_and(|bearer| bearer.sign_in == *sign_in)
            })
    }
}

#[cfg(test)]
mod tests {
    use super::{super::Presented, *};
    use intercord_storage::admission::Scope;

    const A: Key = [1; 32];
    const B: Key = [2; 32];
    const C: Key = [3; 32];

    fn member() -> Member<'static> {
        Member {
            scope: Scope {
                origin: "https://intercord.test",
                community_id: "community",
            },
            id: "member",
        }
    }

    /// One sign-in with a replaced bearer, and another one.
    fn row(clock: &Clock) -> Document {
        let mut grants = Grants::default();
        let discord = Some("1".to_owned());
        assert!(grants.insert(A, "member".into(), discord, 3).is_some());
        assert!(grants.insert(C, "member".into(), None, 1).is_some());
        assert!(grants.replace(&A, B).is_some());
        grants.row(member(), clock).unwrap()
    }

    fn live(grants: &Grants, key: &Key) -> bool {
        matches!(grants.present(key), Presented::Live(grant) if grant.deadline.live())
    }

    fn shifted(mut row: Document, ms: i64) -> Document {
        for (_, value) in row.iter_mut() {
            match value {
                Bson::DateTime(at) => {
                    *at = DateTime::from_millis(at.timestamp_millis() + ms);
                }
                Bson::Array(list) => {
                    for entry in list.iter_mut().filter_map(Bson::as_document_mut) {
                        *entry = shifted(std::mem::take(entry), ms);
                    }
                }
                _ => {}
            }
        }
        row
    }

    #[test]
    fn a_row_keeps_every_sign_in_as_it_was() {
        let clock = Clock::start();
        let stored = row(&clock);
        let mut grants = Grants::read(member(), &stored, &clock).unwrap();
        assert!([A, B, C].iter().all(|key| live(&grants, key)));
        let Presented::Live(grant) = grants.present(&B) else {
            unreachable!()
        };
        assert_eq!(
            (grant.revision, grant.discord_id.as_deref()),
            (3, Some("1"))
        );
        assert!(grants.rests(&B) && !grants.rests(&C));
        // Written again, it is the same row.
        let keys = |row: &Document| row.get_array("keys").unwrap().clone();
        let again = grants.row(member(), &clock).unwrap();
        assert_eq!(keys(&again), keys(&stored));
        assert_eq!(again.get("expires"), stored.get("expires"));
        assert!(grants.end(&A) && grants.end(&C));
        assert!(grants.row(member(), &clock).is_none());
    }

    #[test]
    fn time_goes_on_while_the_worker_is_away() {
        let clock = Clock::start();
        let read = |ms: i64| Grants::read(member(), &shifted(row(&clock), -ms), &clock).unwrap();
        assert!(live(&read(OVERLAP_MS - 1000), &A));
        let later = read(OVERLAP_MS);
        assert!(matches!(later.present(&A), Presented::Reused) && live(&later, &B));
        assert!(!read(PACE_MS).rests(&B));
        for key in [A, B, C] {
            assert!(!live(&read(SESSION_MS), &key));
        }
    }

    #[test]
    fn a_clock_set_back_lengthens_nothing() {
        let clock = Clock::start();
        // While the worker was away: the row is from a time to come.
        let ahead = shifted(row(&clock), STEP_MS + 1000);
        let mut grants = Grants::read(member(), &ahead, &clock).unwrap();
        assert!([A, B, C].iter().all(|key| !grants.knows(key)));
        assert!(grants.row(member(), &clock).is_none());
        // While it runs: what it stored before counts on.
        let before = row(&clock);
        let back = Clock::set_back(600_000);
        let grants = Grants::read(member(), &before, &back).unwrap();
        let Presented::Live(grant) = grants.present(&B) else {
            unreachable!()
        };
        let left = grant.deadline.expires - now();
        assert!((299_000..=300_000).contains(&left), "{left}");
        assert!(matches!(grants.present(&A), Presented::Reused));
        // And what it stores then has all of its time, for itself.
        let grants = Grants::read(member(), &row(&back), &back).unwrap();
        assert!([A, B, C].iter().all(|key| live(&grants, key)));
    }

    #[test]
    fn a_row_that_this_worker_did_not_write_is_refused() {
        let clock = Clock::start();
        let good = row(&clock);
        let other = Member {
            id: "other",
            ..member()
        };
        assert!(Grants::read(other, &good, &clock).is_err());
        type Spoil = fn(&mut Document);
        fn first(row: &mut Document) -> &mut Document {
            let list = row.get_array_mut("sign_ins").unwrap();
            let replaced = list.iter_mut().filter_map(Bson::as_document_mut);
            let mut replaced = replaced.filter(|entry| entry.contains_key("discord_id"));
            replaced.next().unwrap()
        }
        let spoils: &[Spoil] = &[
            |row| drop(row.insert("extra", 1)),
            |row| drop(row.remove("keys")),
            |row| row.get_array_mut("keys").unwrap().truncate(1),
            |row| row.get_array_mut("keys").unwrap().reverse(),
            |row| drop(row.insert("expires", DateTime::from_millis(1))),
            |row| row.get_array_mut("sign_ins").unwrap().clear(),
            |row| drop(first(row).insert("extra", 1)),
            |row| drop(first(row).insert("discord_id", "01")),
            |row| drop(first(row).insert("generation", 0_i64)),
            |row| drop(first(row).insert("generation", 3)),
            |row| drop(first(row).insert("id", "A".repeat(64))),
            |row| drop(first(row).insert("ends", DateTime::from_millis(1))),
            |row| first(row).get_array_mut("bearers").unwrap().clear(),
            |row| first(row).get_array_mut("bearers").unwrap().truncate(1),
            |row| {
                let list = first(row).get_array_mut("bearers").unwrap();
                list.push(list[0].clone());
            },
        ];
        for (number, spoil) in spoils.iter().enumerate() {
            let mut bad = good.clone();
            spoil(&mut bad);
            assert!(Grants::read(member(), &bad, &clock).is_err(), "{number}");
        }
    }
}
