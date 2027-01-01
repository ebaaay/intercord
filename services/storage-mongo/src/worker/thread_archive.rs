//! Threads of text and announcement channels close themselves some time after
//! the last activity, as in Discord. Nothing is written when that happens: a
//! thread keeps the time at which it closes, and every command compares that
//! time with the clock.
//!
//! A new thread, a reply, opening a closed thread and another duration start
//! the time again. Threads from before the upgrade step have no such time and
//! stay open until somebody closes them or gives them one. Forums have none.
use super::{corrupt, ClientSession, DateTime, Document, MongoResult, Store};
use mongodb::bson::doc;

pub(super) const STEP: &str = "thread-auto-archive";
/// Discord's choices, in minutes.
const MINUTES: [i64; 4] = [60, 1_440, 4_320, 10_080];
const DEFAULT: i64 = 1_440;
const MINUTE_MS: i64 = 60_000;

pub(super) fn valid(minutes: i64) -> bool {
    MINUTES.contains(&minutes)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct AutoArchive {
    pub(super) minutes: i64,
    /// When the thread closes, unless something happens in it before.
    pub(super) at: DateTime,
}

impl AutoArchive {
    pub(super) fn after(minutes: i64, activity: DateTime) -> Self {
        let at = activity
            .timestamp_millis()
            .saturating_add(minutes * MINUTE_MS);
        Self {
            minutes,
            at: DateTime::from_millis(at),
        }
    }

    /// From a thread, or from what `audit` and `outbox` say about an update.
    pub(super) fn stored(row: &Document) -> MongoResult<Option<Self>> {
        if !row.contains_key("autoArchive") && !row.contains_key("archivesAt") {
            return Ok(None);
        }
        let minutes = row.get_i64("autoArchive").map_err(|_| corrupt())?;
        let at = *row.get_datetime("archivesAt").map_err(|_| corrupt())?;
        if !valid(minutes) || at.timestamp_millis() < minutes * MINUTE_MS {
            return Err(corrupt());
        }
        Ok(Some(Self { minutes, at }))
    }

    pub(super) fn fields(self) -> Document {
        doc! {"autoArchive": self.minutes, "archivesAt": self.at}
    }

    pub(super) fn passed(self, now: DateTime) -> bool {
        self.at <= now
    }
}

/// Threads of text channels that are open now, also those without such a time.
pub(super) fn open(now: DateTime) -> Document {
    doc! {"archived": false, "archivesAt": {"$not": {"$lte": now}}}
}

/// All others, in two parts that each have an index in the order of a list.
pub(super) fn closed(now: DateTime) -> [Document; 2] {
    [
        doc! {"archived": true},
        doc! {"archived": false, "archivesAt": {"$lte": now}},
    ]
}

impl Store<'_> {
    /// Whether the operator has run the step.
    pub(super) fn archives_threads(&self, session: &mut ClientSession) -> MongoResult<bool> {
        self.has_step(session, STEP)
    }

    /// The minutes for a new thread, or nothing without the step.
    pub(super) fn minutes_for_new(
        &self,
        session: &mut ClientSession,
        asked: Option<i64>,
    ) -> MongoResult<Option<i64>> {
        let ready = self.archives_threads(session)?;
        Ok(ready.then_some(asked.unwrap_or(DEFAULT)))
    }

    /// For `ping`.
    pub(super) fn offers_auto_archive(&self) -> bool {
        let session = self.client.start_session().run();
        session.is_ok_and(|mut session| self.archives_threads(&mut session).unwrap_or(false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_thread_closes_at_its_time_and_not_before() {
        let at = |millis| DateTime::from_millis(millis);
        let hour = AutoArchive::after(60, at(1_000));
        assert_eq!(hour.at, at(3_601_000));
        assert!(!hour.passed(at(3_600_999)) && hour.passed(at(3_601_000)));
        assert_eq!(AutoArchive::stored(&hour.fields()).unwrap(), Some(hour));
        assert_eq!(AutoArchive::stored(&doc! {}).unwrap(), None);
        for bad in [
            doc! {"autoArchive": 60_i64},
            doc! {"archivesAt": at(3_601_000)},
            doc! {"autoArchive": 60_i32, "archivesAt": at(3_601_000)},
            doc! {"autoArchive": 61_i64, "archivesAt": at(3_661_000)},
            doc! {"autoArchive": 60_i64, "archivesAt": at(3_599_999)},
        ] {
            assert!(AutoArchive::stored(&bad).is_err(), "{bad}");
        }
    }
}
