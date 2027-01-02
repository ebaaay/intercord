//! What a camera or screen needs beyond a voice seat: the numbering of its
//! packets at each viewer, and the requests for key frames.

use std::time::{Duration, Instant};

use crate::grant::{Role, SeatId};
use crate::meter::Intake;
use crate::slots::{Position, Rewritten};

/// Later packets start the picture again. SRTP receivers guess the upper
/// sequence bits, and a jump of 32,768 would defeat that for good.
const MAX_GAP: u64 = 1_000;
/// A key frame is many times as large as another one. So all viewers together
/// get at most one in this time.
const KEY_EVERY: Duration = Duration::from_secs(1);

pub struct Picture {
    /// The voice seat of the same member, and for a viewer also the seat that
    /// sends. All of them were opened earlier. This seat ends with each.
    pub needs: Vec<SeatId>,
    /// For a viewer.
    pub follow: Follow,
    /// For the one who sends.
    pub keys: Keys,
    pub intake: Intake,
}

impl Picture {
    pub fn new(role: Role, needs: Vec<SeatId>, now: Instant) -> Self {
        Self {
            needs,
            follow: Follow::default(),
            keys: Keys::default(),
            intake: Intake::new(role, now),
        }
    }

    /// Whether this is a viewer of `sender`.
    pub fn watches(&self, sender: SeatId) -> bool {
        self.needs.get(1) == Some(&sender)
    }
}

/// Where a viewer is in the stream. It starts with a key frame, because nothing
/// before one can be shown, and gets numbers of its own from 1.
#[derive(Default)]
pub struct Follow {
    run: Option<Run>,
    sent: u64,
}

struct Run {
    ssrc: u32,
    seq_in: u64,
    seq_out: u64,
    highest: u64,
    /// Earlier packets have no number here.
    floor: u64,
}

impl Follow {
    /// Whether nothing can be shown before the next key frame.
    pub fn is_waiting(&self) -> bool {
        self.run.is_none()
    }

    /// The numbers of one packet for this viewer. `key` says that it starts a key
    /// frame. An empty packet is a probe: it only closes its own gap.
    pub fn rewrite(&mut self, packet: Position, key: bool, empty: bool) -> Option<Rewritten> {
        let known = self.run.take();
        self.run =
            known.filter(|run| run.ssrc == packet.ssrc && packet.seq <= run.highest + MAX_GAP);
        if self.run.is_none() && key {
            self.run = Some(Run {
                ssrc: packet.ssrc,
                seq_in: packet.seq,
                seq_out: self.sent + 1,
                highest: packet.seq,
                floor: packet.seq,
            });
        }
        let run = self.run.as_mut()?;
        if empty {
            if packet.seq > run.highest {
                run.seq_in += 1;
                run.highest = packet.seq;
                run.floor = packet.seq + 1;
            }
            return None;
        }
        if packet.seq < run.floor {
            return None;
        }
        run.highest = run.highest.max(packet.seq);
        let seq = packet.seq - run.seq_in + run.seq_out;
        self.sent = self.sent.max(seq);
        Some(Rewritten {
            seq,
            time: packet.time,
            // That flag would set the marker, which ends a frame here.
            start: false,
        })
    }
}

#[derive(Default)]
pub struct Keys {
    wanted: bool,
    asked_at: Option<Instant>,
}

impl Keys {
    pub fn want(&mut self) {
        self.wanted = true;
    }

    /// One has arrived, which helps everybody who wanted one.
    pub fn arrived(&mut self) {
        self.wanted = false;
    }

    /// When the sender may be asked again, if anybody wants a key frame.
    pub fn wake(&self) -> Option<Instant> {
        self.asked_at
            .filter(|_| self.wanted)
            .map(|at| at + KEY_EVERY)
    }

    /// Whether to ask the sender now. `still` keeps the wish for a viewer who sees
    /// nothing yet, because the request or the key frame can get lost.
    pub fn due(&mut self, still: bool, now: Instant) -> bool {
        let due = self.wanted && self.wake().is_none_or(|at| now >= at);
        if due {
            self.asked_at = Some(now);
            self.wanted = still;
        }
        due
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_viewer_starts_with_a_key_frame_and_gets_numbers_without_holes() {
        let mut follow = Follow::default();
        let mut take = |ssrc, seq, key, empty| {
            let position = Position { ssrc, seq, time: 7 };
            let taken = follow.rewrite(position, key, empty);
            (taken.map(|r| r.seq), follow.is_waiting())
        };
        // Long after the sender started, so that the upper bits are not zero.
        assert_eq!(take(1, 200_000, false, false), (None, true));
        assert_eq!(take(1, 200_001, true, false), (Some(1), false));
        assert_eq!(take(1, 200_003, false, false), (Some(3), false));
        // Late, and from before the key frame.
        assert_eq!(take(1, 200_002, false, false), (Some(2), false));
        assert_eq!(take(1, 200_000, false, false), (None, false));
        // A probe leaves no hole.
        assert_eq!(take(1, 200_004, false, true), (None, false));
        assert_eq!(take(1, 200_005, false, false), (Some(4), false));
        // A jump or another stream starts again, and never goes back.
        assert_eq!(take(1, 240_000, false, false), (None, true));
        assert_eq!(take(1, 240_001, true, false), (Some(5), false));
        assert_eq!(take(2, 9, false, false), (None, true));
        assert_eq!(take(2, 10, true, false), (Some(6), false));
        assert_eq!(take(2, 11, false, false), (Some(7), false));
    }

    #[test]
    fn wishes_for_a_key_frame_are_merged() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut keys = Keys::default();
        assert!(!keys.due(false, at(0)));
        keys.want();
        assert!(keys.due(false, at(0)), "the first one at once");
        assert_eq!(keys.wake(), None);
        let asked = (1..=3_000).filter(|ms| {
            keys.want();
            keys.due(false, at(*ms))
        });
        assert_eq!(asked.count(), 3);
        // Nothing came, and somebody still sees nothing.
        keys.want();
        assert!(!keys.due(true, at(3_500)));
        assert!(keys.due(true, at(4_000)));
        assert!(keys.due(true, at(5_000)));
        keys.arrived();
        assert!(!keys.due(true, at(9_000)));
    }
}
