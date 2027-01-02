//! The live sign-ins and their bearers, and the rules for replacing a bearer from
//! docs/host-membership-increment.md, "Session renewal".
//!
//! Nothing here asks the database. sign_ins.rs fills this from a stored row, or
//! keeps one for the whole process, and dispatch confirms the member before it
//! acts on a grant.
pub(super) mod stored;

use super::{bots::GENERATION, now, Failure, MAX_MEMBERS};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

const MAX_SIGN_INS: usize = 4096;
/// For several devices. One more ends the member's oldest, so nobody can use up
/// the places of others, and nobody is locked out by devices they lost.
const MAX_MEMBER_SIGN_INS: usize = 10;
const _: () = assert!(MAX_MEMBERS as usize * MAX_MEMBER_SIGN_INS <= MAX_SIGN_INS);
/// One session, and how long a replaced bearer is remembered: an honest client
/// cannot believe in it for longer.
const SESSION_MS: i64 = 900_000;
/// From the accepted identity proof. Renewal never goes past it.
const SIGN_IN_MS: i64 = 7 * 24 * 3_600_000;
const OVERLAP_MS: i64 = 30_000;
const PACE_MS: i64 = 60_000;

pub(super) type Key = [u8; 32];

/// Both clocks count, and the earlier end wins.
#[derive(Clone, Copy)]
pub(super) struct Deadline {
    pub(super) expires: i64,
    until: Instant,
}

impl Deadline {
    pub(super) fn new(expires: i64, max_ms: i64) -> Result<Self, Failure> {
        let start = Instant::now();
        let ms = expires.checked_sub(now()).ok_or(Failure::Denied)?;
        if !(1..=max_ms).contains(&ms) {
            return Err(Failure::Denied);
        }
        Ok(Self {
            expires,
            until: start + Duration::from_millis(ms as u64),
        })
    }

    fn after(ms: i64) -> Self {
        Self {
            until: Instant::now() + Duration::from_millis(ms as u64),
            expires: now() + ms,
        }
    }

    fn earlier(self, other: Self) -> Self {
        Self {
            expires: self.expires.min(other.expires),
            until: self.until.min(other.until),
        }
    }

    /// By the clock that has longer to go, so that a wait is never too short.
    fn left(&self) -> i64 {
        let monotonic = self.until.saturating_duration_since(Instant::now());
        i64::try_from(monotonic.as_millis())
            .unwrap_or(i64::MAX)
            .saturating_add(1)
            .max(self.expires - now())
    }

    pub(super) fn live(&self) -> bool {
        Instant::now() < self.until && now() < self.expires
    }
}

/// One sign-in: a member at one generation, from proof to sign-out.
#[derive(Clone)]
pub(super) struct Grant {
    pub(super) member: String,
    pub(super) discord_id: Option<String>,
    pub(super) revision: i64,
    pub(super) deadline: Deadline,
    /// Survives renewal. Only the gateway learns it.
    pub(super) id: Key,
    ends: Deadline,
    /// Until then, no further renewal.
    rested: Option<Deadline>,
    /// Whether a bot's token stands for it and no sign-in. Every command then
    /// reads what the bot may do and whether that is still its token.
    pub(super) bot: bool,
}

impl Grant {
    /// For one command, or until the gateway asks again.
    pub(super) fn of_bot(member: String, token: Key) -> Self {
        let deadline = Deadline::after(SESSION_MS);
        Self {
            member,
            discord_id: None,
            revision: GENERATION,
            deadline,
            id: token,
            ends: deadline,
            rested: None,
            bot: true,
        }
    }

    pub(super) fn response(&self) -> Value {
        json!({"ok":true, "member":self.member, "active":true,
            "revision":self.revision, "expires":self.deadline.expires})
    }

    /// For the gateway's own use of the session, such as a live socket.
    pub(super) fn identified(&self) -> Value {
        let mut response = self.response();
        response["sign_in"] = json!(hex::encode(self.id));
        response
    }
}

struct Bearer {
    sign_in: Key,
    replaced: Option<Replaced>,
}

struct Replaced {
    by: Key,
    overlap: Deadline,
    remembered: Deadline,
}

/// What presenting a bearer or a sign-in ID means.
pub(super) enum Presented<'a> {
    Live(&'a Grant),
    /// Somebody still uses a bearer that was replaced long ago.
    Reused,
    Unknown,
}

pub(super) enum Renewal<'a> {
    Replace(&'a Grant),
    /// The same request again. It changes nothing.
    Repeat(&'a Grant),
    /// Refusals for a member in good standing, so the database is asked first.
    InUse(&'a Grant),
    /// And how many milliseconds to wait.
    TooSoon(&'a Grant, i64),
    Reused,
    Unknown,
}

#[derive(Default)]
pub(super) struct Grants {
    sign_ins: HashMap<Key, Grant>,
    bearers: HashMap<Key, Bearer>,
}

impl Grants {
    pub(super) fn present(&self, key: &Key) -> Presented<'_> {
        if let Some(grant) = self.sign_ins.get(key) {
            return Presented::Live(grant);
        }
        let Some((bearer, grant)) = self.bearer(key) else {
            return Presented::Unknown;
        };
        match &bearer.replaced {
            None => Presented::Live(grant),
            Some(replaced) if replaced.overlap.live() => Presented::Live(grant),
            Some(replaced) if replaced.remembered.live() => Presented::Reused,
            Some(_) => Presented::Unknown,
        }
    }

    /// Only a bearer can be renewed, never a sign-in ID.
    pub(super) fn renewal(&self, key: &Key, next: &Key) -> Renewal<'_> {
        let Some((bearer, grant)) = self.bearer(key) else {
            return Renewal::Unknown;
        };
        if let Some(replaced) = &bearer.replaced {
            let current = self
                .bearer(next)
                .is_some_and(|(newer, _)| newer.replaced.is_none());
            return if replaced.by == *next && current {
                Renewal::Repeat(grant)
            } else if replaced.remembered.live() {
                Renewal::Reused
            } else {
                Renewal::Unknown
            };
        }
        if self.knows(next) {
            Renewal::InUse(grant)
        } else if let Some(rested) = grant.rested.filter(Deadline::live) {
            Renewal::TooSoon(grant, rested.left().clamp(1, PACE_MS))
        } else {
            Renewal::Replace(grant)
        }
    }

    /// Replace a current bearer after the database has confirmed the member.
    pub(super) fn replace(&mut self, key: &Key, next: Key) -> Option<&Grant> {
        self.sweep();
        if self.knows(&next) {
            return None;
        }
        let bearer = self.bearers.get_mut(key)?;
        let grant = self.sign_ins.get_mut(&bearer.sign_in)?;
        if bearer.replaced.is_some() || !grant.deadline.live() || !grant.ends.live() {
            return None;
        }
        bearer.replaced = Some(Replaced {
            by: next,
            overlap: Deadline::after(OVERLAP_MS),
            remembered: Deadline::after(SESSION_MS),
        });
        grant.deadline = Deadline::after(SESSION_MS).earlier(grant.ends);
        grant.rested = Some(Deadline::after(PACE_MS));
        let sign_in = bearer.sign_in;
        self.bearers.insert(
            next,
            Bearer {
                sign_in,
                replaced: None,
            },
        );
        self.sign_ins.get(&sign_in)
    }

    /// Whether `insert` has room for this member's bearer. Ends nothing yet.
    pub(super) fn accepts(&mut self, bearer: &Key, member: &str) -> bool {
        self.sweep();
        !self.knows(bearer)
            && (self.sign_ins.len() < MAX_SIGN_INS
                || self.held(member).count() >= MAX_MEMBER_SIGN_INS)
    }

    /// Start a sign-in with its first bearer. A member who already has the most
    /// loses the oldest one.
    pub(super) fn insert(
        &mut self,
        bearer: Key,
        member: String,
        discord_id: Option<String>,
        revision: i64,
    ) -> Option<&Grant> {
        if !self.accepts(&bearer, &member) {
            return None;
        }
        if self.held(&member).count() >= MAX_MEMBER_SIGN_INS {
            let oldest = self.held(&member).min_by_key(|grant| grant.ends.until)?.id;
            self.retain(|grant| grant.id != oldest);
        }
        let id = Sha256::new()
            .chain_update(b"ic-sign-in-v1\0")
            .chain_update(bearer)
            .finalize()
            .into();
        self.bearers.insert(
            bearer,
            Bearer {
                sign_in: id,
                replaced: None,
            },
        );
        self.sign_ins.insert(
            id,
            Grant {
                member,
                discord_id,
                revision,
                deadline: Deadline::after(SESSION_MS),
                id,
                ends: Deadline::after(SIGN_IN_MS),
                rested: None,
                bot: false,
            },
        );
        self.sign_ins.get(&id)
    }

    /// End the whole sign-in that this bearer belongs to, current or replaced.
    /// Returns whether there was one. A forgotten bearer ends nothing.
    pub(super) fn end(&mut self, key: &Key) -> bool {
        self.sweep();
        let Some(sign_in) = self.bearers.get(key).map(|bearer| bearer.sign_in) else {
            return false;
        };
        self.retain(|grant| grant.id != sign_in);
        true
    }

    fn held<'a>(&'a self, member: &'a str) -> impl Iterator<Item = &'a Grant> + 'a {
        self.sign_ins
            .values()
            .filter(move |grant| grant.member == member)
    }

    pub(super) fn retain(&mut self, keep: impl Fn(&Grant) -> bool) {
        self.sign_ins.retain(|_, grant| keep(grant));
        let sign_ins = &self.sign_ins;
        self.bearers
            .retain(|_, bearer| sign_ins.contains_key(&bearer.sign_in));
    }

    #[cfg(test)]
    pub(super) fn rests(&self, key: &Key) -> bool {
        let rested = self.bearer(key).and_then(|(_, grant)| grant.rested);
        rested.is_some_and(|rested| rested.live())
    }

    /// Take over the sign-ins of another member.
    pub(super) fn add(&mut self, other: Self) {
        self.sign_ins.extend(other.sign_ins);
        self.bearers.extend(other.bearers);
    }

    fn bearer(&self, key: &Key) -> Option<(&Bearer, &Grant)> {
        let bearer = self.bearers.get(key)?;
        Some((bearer, self.sign_ins.get(&bearer.sign_in)?))
    }

    pub(super) fn knows(&self, key: &Key) -> bool {
        self.bearers.contains_key(key) || self.sign_ins.contains_key(key)
    }

    fn sweep(&mut self) {
        self.retain(|grant| grant.deadline.live());
        self.bearers.retain(|_, bearer| {
            bearer
                .replaced
                .as_ref()
                .is_none_or(|replaced| replaced.remembered.live())
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: Key = [1; 32];
    const B: Key = [2; 32];
    const C: Key = [3; 32];

    fn back(deadline: &mut Deadline, ms: i64, wall: bool, monotonic: bool) {
        if wall {
            deadline.expires -= ms;
        }
        if monotonic {
            // A short-lived machine has no instant that long ago. Any past one
            // means the same here.
            let step = Duration::from_millis(ms as u64);
            deadline.until = deadline.until.checked_sub(step).unwrap_or_else(|| {
                let now = Instant::now();
                now.checked_sub(Duration::from_millis(1)).unwrap_or(now)
            });
        }
    }

    impl Grants {
        /// Let time pass, on both clocks or on one of them.
        fn pass(&mut self, ms: i64, wall: bool, monotonic: bool) {
            for grant in self.sign_ins.values_mut() {
                for deadline in [&mut grant.deadline, &mut grant.ends]
                    .into_iter()
                    .chain(grant.rested.as_mut())
                {
                    back(deadline, ms, wall, monotonic);
                }
            }
            for replaced in self
                .bearers
                .values_mut()
                .filter_map(|bearer| bearer.replaced.as_mut())
            {
                back(&mut replaced.overlap, ms, wall, monotonic);
                back(&mut replaced.remembered, ms, wall, monotonic);
            }
        }
    }

    fn signed_in() -> Grants {
        let mut grants = Grants::default();
        assert!(grants.accepts(&A, "member"));
        grants.insert(A, "member".to_owned(), None, 1);
        grants
    }

    fn live(grants: &Grants, key: &Key) -> bool {
        matches!(grants.present(key), Presented::Live(grant) if grant.deadline.live())
    }

    #[test]
    fn a_replaced_bearer_overlaps_then_ends_the_sign_in() {
        let mut grants = signed_in();
        assert!(matches!(grants.renewal(&A, &B), Renewal::Replace(_)));
        assert!(grants.replace(&A, B).is_some());
        assert!(live(&grants, &A) && live(&grants, &B));
        grants.pass(OVERLAP_MS - 1000, true, true);
        assert!(live(&grants, &A));
        grants.pass(1000, true, true);
        assert!(matches!(grants.present(&A), Presented::Reused));
        assert!(live(&grants, &B));
        // The exact request still gets its answer. Any other one is reuse.
        assert!(matches!(grants.renewal(&A, &B), Renewal::Repeat(_)));
        assert!(matches!(grants.renewal(&A, &C), Renewal::Reused));
        grants.end(&A);
        assert!(matches!(grants.present(&B), Presented::Unknown));
        assert!(grants.bearers.is_empty() && grants.sign_ins.is_empty());
    }

    #[test]
    fn a_different_next_is_reuse_even_during_the_overlap() {
        let mut grants = signed_in();
        grants.replace(&A, B);
        assert!(matches!(grants.renewal(&A, &C), Renewal::Reused));
        // Repeating a request whose bearer has been replaced since is no retry.
        grants.pass(PACE_MS, true, true);
        assert!(grants.replace(&B, C).is_some());
        assert!(matches!(grants.renewal(&A, &B), Renewal::Reused));
        assert!(matches!(grants.renewal(&B, &C), Renewal::Repeat(_)));
        assert!(matches!(grants.present(&A), Presented::Reused));
        assert!(live(&grants, &B) && live(&grants, &C));
    }

    #[test]
    fn renewal_keeps_a_pace_and_never_reuses_a_known_bearer() {
        let mut grants = signed_in();
        let id = match grants.present(&A) {
            Presented::Live(grant) => grant.id,
            _ => unreachable!(),
        };
        grants.insert(C, "other".to_owned(), None, 1);
        for used in [A, C, id] {
            assert!(matches!(grants.renewal(&A, &used), Renewal::InUse(_)));
            assert!(grants.replace(&A, used).is_none());
        }
        assert!(matches!(grants.renewal(&id, &B), Renewal::Unknown));
        assert!(matches!(grants.renewal(&B, &[9; 32]), Renewal::Unknown));
        grants.replace(&A, B);
        assert!(
            matches!(grants.renewal(&B, &[9; 32]), Renewal::TooSoon(_, wait) if (59_000..=PACE_MS).contains(&wait))
        );
        assert!(matches!(grants.renewal(&B, &A), Renewal::InUse(_)));
        grants.pass(PACE_MS - 1000, true, true);
        assert!(matches!(
            grants.renewal(&B, &[9; 32]),
            Renewal::TooSoon(_, 1..=1001)
        ));
        grants.pass(1000, true, true);
        assert!(matches!(grants.renewal(&B, &[9; 32]), Renewal::Replace(_)));
        // The ID stays the same and works in place of a bearer.
        assert!(matches!(grants.present(&id), Presented::Live(grant) if grant.id == id));
    }

    #[test]
    fn a_sign_in_ends_after_seven_days_on_either_clock() {
        for (wall, monotonic) in [(true, true), (true, false), (false, true)] {
            let mut grants = signed_in();
            let mut current = A;
            let mut passed = 0;
            for step in 0_u32.. {
                let mut next = [0; 32];
                next[..4].copy_from_slice(&(step + 100).to_be_bytes());
                let left = SIGN_IN_MS - passed;
                if left <= 0 {
                    break;
                }
                let grant = grants.replace(&current, next).expect("still signed in");
                assert!(grant.deadline.expires - now() <= SESSION_MS);
                current = next;
                let wait = left.min(600_000);
                grants.pass(wait, wall, monotonic);
                passed += wait;
                // Only the bearers of the last 15 minutes are kept.
                assert!(grants.bearers.len() <= 4);
            }
            assert!(!live(&grants, &current));
            assert!(grants.replace(&current, B).is_none());
            assert!(grants.sign_ins.is_empty());
        }
    }

    #[test]
    fn signing_out_works_with_a_remembered_bearer_and_ends_nothing_else() {
        let mut grants = signed_in();
        grants.insert(C, "other".to_owned(), None, 1);
        grants.replace(&A, B);
        grants.pass(OVERLAP_MS, true, true);
        grants.end(&A);
        assert!(matches!(grants.present(&B), Presented::Unknown));
        assert!(live(&grants, &C));
        assert!(!grants.end(&[9; 32]));
        assert!(live(&grants, &C));
    }

    #[test]
    fn a_forgotten_bearer_is_unknown_and_harms_nobody() {
        let mut grants = signed_in();
        grants.replace(&A, B);
        grants.pass(600_000, true, true);
        grants.replace(&B, C);
        grants.pass(SESSION_MS - 600_000, true, true);
        assert!(matches!(grants.present(&A), Presented::Unknown));
        assert!(matches!(grants.renewal(&A, &[9; 32]), Renewal::Unknown));
        assert!(live(&grants, &C));
        assert!(grants.accepts(&[9; 32], "member"));
        assert!(!grants.end(&A) && live(&grants, &C));
        assert!(!grants.bearers.contains_key(&A));
    }

    #[test]
    fn one_more_sign_in_than_allowed_ends_the_members_oldest() {
        let key = |n: usize| {
            let mut key = [7; 32];
            key[..8].copy_from_slice(&n.to_be_bytes());
            key
        };
        let mut grants = signed_in();
        for n in 1..MAX_MEMBER_SIGN_INS {
            grants.pass(1000, true, true);
            assert!(grants
                .insert(key(n), "member".to_owned(), None, 1)
                .is_some());
        }
        assert!(grants.insert(C, "other".to_owned(), None, 1).is_some());
        // The oldest one has the newest bearer. Its age counts, not that.
        assert!(grants.replace(&A, B).is_some());
        // Being asked ends nothing. Neither does a bearer that is in use.
        assert!(grants.accepts(&key(99), "member"));
        assert!(grants.insert(C, "member".to_owned(), None, 1).is_none());
        assert!(live(&grants, &B));
        assert!(grants
            .insert(key(99), "member".to_owned(), None, 1)
            .is_some());
        assert!(matches!(grants.present(&A), Presented::Unknown));
        assert!(matches!(grants.present(&B), Presented::Unknown));
        for n in (1..MAX_MEMBER_SIGN_INS).chain([99]) {
            assert!(live(&grants, &key(n)));
        }
        assert!(live(&grants, &C));
        assert_eq!(grants.held("member").count(), MAX_MEMBER_SIGN_INS);
    }

    #[test]
    fn a_full_table_still_takes_a_member_who_has_the_most() {
        let mut grants = signed_in();
        for n in 1..MAX_SIGN_INS {
            let mut key = [8; 32];
            key[..8].copy_from_slice(&n.to_be_bytes());
            let member = if n < MAX_MEMBER_SIGN_INS { 0 } else { n };
            let name = if member == 0 {
                "member".to_owned()
            } else {
                member.to_string()
            };
            assert!(grants.insert(key, name, None, 1).is_some());
        }
        assert!(!grants.accepts(&B, "new"));
        assert!(grants.insert(B, "new".to_owned(), None, 1).is_none());
        assert!(grants.insert(B, "member".to_owned(), None, 1).is_some());
        assert_eq!(grants.sign_ins.len(), MAX_SIGN_INS);
    }

    #[test]
    fn deadlines_need_both_clocks() {
        for bad in [now() - 1, now() + 130_000, i64::MIN, i64::MAX] {
            assert!(Deadline::new(bad, 120_000).is_err());
        }
        assert!(!Deadline {
            expires: now() + 1000,
            until: Instant::now()
        }
        .live());
        assert!(!Deadline {
            expires: now() - 1,
            until: Instant::now() + Duration::from_secs(1)
        }
        .live());
    }
}
