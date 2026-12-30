//! Numbers for forum threads and replies. They grow with time and have the
//! layout of Discord's IDs: milliseconds since 2015, then 22 bits. The bits are
//! random, and the shared counter keeps every number above all earlier ones.
use super::wire_ids::{DISCORD_EPOCH, SHIFT};
use super::{corrupt, DateTime, MongoResult};
use crate::StoreError;
use mongodb::error::Error;

/// Every number from here is at least 2^53. Smaller ones were counted one by
/// one, and `--verify` checks those for gaps.
const EARLIEST: i64 = 1 << (53 - SHIFT);

/// The next number after `last`, the counter that this transaction has read
/// and will move. The clock may be behind it: it was set back, or another
/// worker's clock is ahead. The number then takes the next millisecond.
pub(super) fn next(last: i64, clock: DateTime) -> MongoResult<i64> {
    let mut random = [0; 4];
    getrandom::fill(&mut random).map_err(|_| Error::custom(StoreError::Unavailable))?;
    number(last, clock, u32::from_be_bytes(random)).ok_or_else(corrupt)
}

fn number(last: i64, clock: DateTime, random: u32) -> Option<i64> {
    let time = clock
        .timestamp_millis()
        .saturating_sub(DISCORD_EPOCH)
        .max(EARLIEST)
        .max((last >> SHIFT) + 1);
    // Later than 2084 there is no room in the sign bit.
    (time <= i64::MAX >> SHIFT).then_some((time << SHIFT) | i64::from(random >> (32 - SHIFT)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(ms: i64) -> DateTime {
        DateTime::from_millis(DISCORD_EPOCH + ms)
    }

    #[test]
    fn a_number_is_the_time_and_22_random_bits() {
        let now = 378_000_000_000;
        assert_eq!(number(7, at(now), 0), Some(now << 22));
        assert_eq!(number(7, at(now), u32::MAX), Some((now << 22) | 0x3f_ffff));
        assert_eq!(number(7, at(now), 1 << 10), Some((now << 22) | 1));
        assert_ne!(next(7, at(now)).unwrap(), next(7, at(now)).unwrap());
    }

    #[test]
    fn a_number_is_always_above_the_last_one() {
        let now = 378_000_000_000;
        for last in [now << 22, (now << 22) | 0x3f_ffff, (now + 9_000) << 22] {
            for clock in [now, now - 5_000, 0, -DISCORD_EPOCH] {
                let next = number(last, at(clock), 0).unwrap();
                assert_eq!(next >> 22, (last >> 22) + 1);
            }
        }
        // A clock before 2015 cannot make a number that looks counted.
        for clock in [i64::MIN / 2, 0, 1] {
            assert_eq!(number(0, at(clock), 0), Some(1 << 53));
        }
    }

    #[test]
    fn the_last_millisecond_is_the_end() {
        let end = i64::MAX >> 22;
        assert_eq!(number(0, at(end), u32::MAX), Some(i64::MAX));
        assert_eq!(number(0, at(end + 1), 0), None);
        assert_eq!(number(end << 22, at(0), 0), None);
        assert_eq!(number(i64::MAX, at(0), 0), None);
    }
}
