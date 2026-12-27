//! A fair turn at the row that every write of a community shares.
//!
//! `chat_counters` is that row. Because a post and a change of rights both write
//! it, MongoDB lets only one of two overlapping ones commit, and the other runs
//! again from the start. That is what makes a right end with the commit that
//! takes it away, and nothing here changes it. But the one that reads for longer
//! before its write loses every time against a stream of short ones.
//!
//! So a command can write the row early: a change of rights as soon as it is
//! allowed, and any command as its very first step after it has lost twice. The
//! early write counts one message ahead, and the command's own write takes that
//! back. The stored numbers are the same as without it.
use crate::{changed, rows, Store};
use mongodb::{
    bson::{doc, Document},
    error::{Error, ErrorKind, Result as MongoResult},
    sync::ClientSession,
};
use std::{
    collections::hash_map::RandomState,
    hash::BuildHasher,
    sync::atomic::{AtomicBool, AtomicU32, Ordering::SeqCst},
    time::Duration,
};

/// MongoDB's code for a row that somebody else is writing or has just written.
const WRITE_CONFLICT: i32 = 112;
/// From here on, a command takes the row first.
const PATIENCE: u32 = 2;
/// A conflict costs the loser little, and the row is free again within
/// milliseconds. Longer pauses only let newcomers go first.
const LONGEST_PAUSE_MICROS: u64 = 20_000;

/// One command's use of the row, over all its attempts.
#[derive(Default)]
pub(crate) struct Turn {
    /// This attempt has written the row ahead of its own write.
    early: AtomicBool,
    /// Some attempt got as far as writing the row. A command that is refused
    /// before that never competes for it.
    reached: AtomicBool,
    lost: AtomicU32,
    /// This attempt ends with a refusal.
    refused: AtomicBool,
}

impl Turn {
    /// Whether an attempt failed because somebody else wrote the same row. It
    /// counts if this command was already writing the shared one.
    pub(crate) fn lost(&self, error: &Error) -> bool {
        let conflict = matches!(
            error.kind.as_ref(),
            ErrorKind::Command(command) if command.code == WRITE_CONFLICT
        );
        if conflict && self.reached.load(SeqCst) {
            self.lost.fetch_add(1, SeqCst);
        }
        conflict
    }

    pub(crate) fn refuse(&self) {
        self.refused.store(true, SeqCst);
    }

    /// Whether this attempt can end without a commit. It holds the row, so no
    /// other change was open when it decided to refuse, and it wrote nothing
    /// but the early count.
    pub(crate) fn needs_no_commit(&self) -> bool {
        self.early.load(SeqCst) && self.refused.load(SeqCst)
    }
}

/// Random, so that two losers do not meet again.
pub(crate) fn pause() -> Duration {
    Duration::from_micros(1 + RandomState::new().hash_one(()) % LONGEST_PAUSE_MICROS)
}

impl Store<'_> {
    fn write_counter(
        &self,
        session: &mut ClientSession,
        filter: Document,
        increments: Document,
    ) -> MongoResult<()> {
        self.turn.reached.store(true, SeqCst);
        changed(
            self.db
                .collection::<Document>("chat_counters")
                .update_one(filter, doc! { "$inc": increments })
                .session(session)
                .run()?,
        )
    }

    /// The command refuses, in this attempt.
    pub(crate) fn refuse(&self) {
        self.turn.refuse();
    }

    /// The first step of every attempt.
    pub(crate) fn begin_turn(&self, session: &mut ClientSession) -> MongoResult<()> {
        self.turn.early.store(false, SeqCst);
        self.turn.refused.store(false, SeqCst);
        if self.turn.lost.load(SeqCst) >= PATIENCE {
            self.take_turn(session)?;
        }
        Ok(())
    }

    /// Write the row now. Until this transaction ends, no other one can.
    pub(crate) fn take_turn(&self, session: &mut ClientSession) -> MongoResult<()> {
        if !self.turn.early.load(SeqCst) {
            let row = doc! { "_id": rows::key(self.scope) };
            self.write_counter(session, row, doc! { "next": 1_i64 })?;
            self.turn.early.store(true, SeqCst);
        }
        Ok(())
    }

    /// The last step of every attempt: restore the number if the command did not
    /// count after all, such as the repeat of an earlier request. Ending a
    /// refused one takes the early write back by itself.
    pub(crate) fn end_turn(&self, session: &mut ClientSession) -> MongoResult<()> {
        if !self.turn.needs_no_commit() && self.turn.early.swap(false, SeqCst) {
            let row = doc! { "_id": rows::key(self.scope) };
            self.write_counter(session, row, doc! { "next": -1_i64 })?;
        }
        Ok(())
    }

    /// How far the stored number is ahead of the real one in this transaction.
    pub(crate) fn ahead(&self) -> i64 {
        i64::from(self.turn.early.load(SeqCst))
    }

    /// The command's own write. `seen` is the number that it read. Fails if
    /// somebody else has counted since.
    pub(crate) fn advance(
        &self,
        session: &mut ClientSession,
        seen: i64,
        messages: i64,
        departures: i64,
    ) -> MongoResult<()> {
        let ahead = self.ahead();
        let row = doc! { "_id": rows::key(self.scope), "next": seen + ahead };
        let mut increments = Document::new();
        for (field, by) in [("next", messages - ahead), ("departures", departures)] {
            if by != 0 {
                increments.insert(field, by);
            }
        }
        // Nothing is left to add if the early write was this one.
        if !increments.is_empty() {
            self.write_counter(session, row, increments)?;
        }
        self.turn.early.store(false, SeqCst);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pauses_are_short_and_differ() {
        let pauses = (0..200).map(|_| pause()).collect::<Vec<_>>();
        assert!(pauses
            .iter()
            .all(|pause| !pause.is_zero() && *pause <= Duration::from_millis(20)));
        assert!(pauses.iter().any(|pause| *pause < Duration::from_millis(8)));
        assert!(pauses
            .iter()
            .any(|pause| *pause > Duration::from_millis(12)));
    }
}
