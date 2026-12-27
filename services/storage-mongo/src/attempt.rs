//! One command's deadline, and whether it may still commit.
//!
//! The command runs on its own thread while another thread waits for the
//! answer. At the deadline the waiting thread abandons the command. That
//! succeeds only while no commit has started, and an abandoned command can no
//! longer start one. So either nothing was changed for certain, or a commit was
//! under way and its outcome is unknown.
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering::SeqCst},
        Arc,
    },
    time::{Duration, Instant},
};

const RUNNING: u8 = 0;
const COMMITTING: u8 = 1;
const ABANDONED: u8 = 2;

#[derive(Clone)]
pub(crate) struct Attempt {
    until: Instant,
    state: Arc<AtomicU8>,
    /// Whether the server may have committed without telling us.
    unclear: Arc<AtomicBool>,
}

impl Attempt {
    pub(crate) fn within(time: Duration) -> Self {
        Self {
            until: Instant::now() + time,
            state: Arc::new(AtomicU8::new(RUNNING)),
            unclear: Arc::default(),
        }
    }

    pub(crate) fn remaining(&self) -> Duration {
        self.until.saturating_duration_since(Instant::now())
    }

    /// Whether starting more work still makes sense.
    pub(crate) fn live(&self) -> bool {
        self.state.load(SeqCst) != ABANDONED && !self.remaining().is_zero()
    }

    /// Call right before sending a commit. `false` means it must not be sent.
    pub(crate) fn begin_commit(&self) -> bool {
        self.live()
            && matches!(
                self.state
                    .compare_exchange(RUNNING, COMMITTING, SeqCst, SeqCst),
                Ok(_) | Err(COMMITTING)
            )
    }

    /// Whether an earlier run of this command may have committed. Its state goes
    /// back to `RUNNING` only when the server certainly did not commit.
    pub(crate) fn may_have_committed(&self) -> bool {
        self.state.load(SeqCst) == COMMITTING
    }

    /// The answer to a commit was lost. A later run of the transaction may then
    /// see its own change and refuse it.
    pub(crate) fn commit_unclear(&self) {
        self.unclear.store(true, SeqCst);
    }

    pub(crate) fn is_unclear(&self) -> bool {
        self.unclear.load(SeqCst)
    }

    /// The transactions so far only read, so it does not matter what became of
    /// their commits.
    pub(crate) fn stored_nothing(&self) {
        self.unclear.store(false, SeqCst);
        self.commit_failed();
    }

    /// The server certainly did not commit, so the transaction may run again.
    pub(crate) fn commit_failed(&self) {
        let _ = self
            .state
            .compare_exchange(COMMITTING, RUNNING, SeqCst, SeqCst);
    }

    /// Give up. `true` means that nothing was or will be committed.
    pub(crate) fn abandon(&self) -> bool {
        self.state
            .compare_exchange(RUNNING, ABANDONED, SeqCst, SeqCst)
            .is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    fn an_abandoned_command_never_commits() {
        let attempt = Attempt::within(Duration::from_secs(60));
        assert!(attempt.live());
        assert!(attempt.abandon());
        assert!(!attempt.live() && !attempt.begin_commit());
    }

    #[test]
    fn a_started_commit_cannot_be_abandoned_until_it_failed() {
        let attempt = Attempt::within(Duration::from_secs(60));
        assert!(attempt.begin_commit() && attempt.begin_commit());
        assert!(!attempt.abandon());
        attempt.commit_failed();
        assert!(attempt.abandon() && !attempt.begin_commit());
    }

    #[test]
    fn nothing_starts_after_the_deadline() {
        let attempt = Attempt::within(Duration::ZERO);
        assert!(!attempt.live() && !attempt.begin_commit());
        assert!(attempt.abandon());
    }

    #[test]
    fn a_commit_and_an_abandonment_never_both_win() {
        for _ in 0..2_000 {
            let attempt = Attempt::within(Duration::from_secs(60));
            let other = attempt.clone();
            let commit = thread::spawn(move || other.begin_commit());
            let abandoned = attempt.abandon();
            assert_ne!(commit.join().unwrap(), abandoned);
        }
    }
}
