//! Remembers which grants may no longer open a seat.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use crate::engine::Clock;
use crate::grant::SeatId;

/// A grant lives for at most a minute. The contract asks for 15.
const REMEMBER: Duration = Duration::from_secs(15 * 60);
const CAPACITY: usize = 65_536;

pub struct Ended {
    seats: HashMap<SeatId, Instant>,
    /// Per community, the last issue time that is refused.
    communities: Vec<u64>,
    /// The same for every community.
    all: u64,
    capacity: usize,
    prune_at: Instant,
}

impl Ended {
    pub fn new(communities: usize, now: Instant) -> Self {
        Self {
            seats: HashMap::new(),
            communities: vec![0; communities],
            all: 0,
            capacity: CAPACITY,
            prune_at: now + REMEMBER,
        }
    }

    /// Whether the seats that are open now could all still be remembered,
    /// plus one more.
    pub fn has_room(&self, open: usize) -> bool {
        self.seats.len() + open < self.capacity
    }

    pub fn refuses(&self, community: usize, seat: SeatId, issued_at: u64) -> bool {
        issued_at <= self.all.max(self.communities[community]) || self.seats.contains_key(&seat)
    }

    pub fn end_seat(&mut self, seat: SeatId, now: Clock) {
        if self.seats.len() < self.capacity || self.seats.contains_key(&seat) {
            self.seats.insert(seat, now.mono + REMEMBER);
        } else {
            // No memory left for one ID, so refuse every grant made so far.
            self.all = self.all.max(now.wall);
        }
    }

    /// `before` is the gateway's clock. A time in the future would lock the
    /// community out, so it counts as now.
    pub fn end_community(&mut self, community: usize, before: u64, now: Clock) {
        let mark = &mut self.communities[community];
        *mark = (*mark).max(before.min(now.wall));
    }

    pub fn prune(&mut self, now: Instant) {
        if now >= self.prune_at {
            self.prune_at = now + Duration::from_secs(10);
            self.seats.retain(|_, until| *until > now);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seat(n: u8) -> SeatId {
        SeatId::parse(&data_encoding::BASE64URL_NOPAD.encode(&[n; 16])).unwrap()
    }

    #[test]
    fn ended_seats_are_refused_long_after_their_grants() {
        let start = Clock {
            mono: Instant::now(),
            wall: 1_000,
        };
        let mut ended = Ended::new(2, start.mono);
        assert!(!ended.refuses(0, seat(1), 900));
        ended.end_seat(seat(1), start);
        assert!(ended.refuses(0, seat(1), 900));
        assert!(ended.refuses(1, seat(1), 5_000));
        assert!(!ended.refuses(0, seat(2), 900));

        ended.prune(start.mono + REMEMBER - Duration::from_millis(1));
        assert!(ended.refuses(0, seat(1), 900));
        ended.prune(start.mono + REMEMBER);
        assert!(!ended.refuses(0, seat(1), 900));
    }

    #[test]
    fn a_community_mark_covers_older_grants_there_only() {
        let now = Clock {
            mono: Instant::now(),
            wall: 1_000,
        };
        let mut ended = Ended::new(2, now.mono);
        ended.end_community(0, 900, now);
        assert!(ended.refuses(0, seat(1), 900));
        assert!(!ended.refuses(0, seat(1), 901));
        assert!(!ended.refuses(1, seat(1), 900));
        ended.end_community(0, 800, now);
        assert!(ended.refuses(0, seat(1), 900));
        ended.end_community(0, u64::MAX, now);
        assert!(ended.refuses(0, seat(1), 1_000));
        assert!(!ended.refuses(0, seat(1), 1_001));
    }

    #[test]
    fn full_memory_refuses_more_rather_than_less() {
        let now = Clock {
            mono: Instant::now(),
            wall: 1_000,
        };
        let mut ended = Ended::new(1, now.mono);
        ended.capacity = 2;
        assert!(ended.has_room(1));
        assert!(!ended.has_room(2));
        ended.end_seat(seat(1), now);
        ended.end_seat(seat(2), now);
        assert!(!ended.has_room(0));
        ended.end_seat(seat(3), now);
        assert!(ended.refuses(0, seat(3), 1_000));
        assert!(ended.refuses(0, seat(4), 1_000));
        assert!(!ended.refuses(0, seat(4), 1_001));
    }
}
