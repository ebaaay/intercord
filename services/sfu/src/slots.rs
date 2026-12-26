//! Receive slots: which seat a listener hears in which SDP section.
//!
//! A slot is one RTP stream that lives as long as the listener. A later
//! speaker may take it over, so sequence numbers and timestamps are rewritten
//! to continue where the last one stopped.

use std::time::{Duration, Instant};

use crate::grant::SeatId;

/// How long a freed slot stays empty. The client may still play the last audio
/// of the one who left, and that must not appear under the next one's name.
pub const REST: Duration = Duration::from_secs(2);

/// SRTP receivers guess the upper sequence bits, and a jump of 32,768 defeats
/// that for the rest of the stream. A speaker must not break the slot for the
/// next one, so larger gaps than this are closed.
const MAX_GAP: u64 = 1_000;
const MAX_TIME_JUMP: u32 = 480_000;
/// One 20 ms frame at 48 kHz.
const FRAME: u64 = 960;

#[derive(Default)]
pub struct Slot {
    /// Who holds this slot, from joining to leaving.
    speaker: Option<SeatId>,
    freed_at: Option<Instant>,
    splice: Option<Splice>,
    sent: Option<Sent>,
}

struct Splice {
    ssrc: u32,
    seq_in: u64,
    seq_out: u64,
    time_in: u32,
    time_out: u32,
    highest: u64,
    latest: u32,
    /// Earlier packets no longer have a number here.
    floor: u64,
}

struct Sent {
    seq: u64,
    time: u32,
    at: Instant,
}

/// The RTP values of one packet that a rewrite depends on.
#[derive(Clone, Copy)]
pub struct Position {
    pub ssrc: u32,
    pub seq: u64,
    pub time: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Rewritten {
    pub seq: u64,
    pub time: u32,
    /// The first packet after a break.
    pub start: bool,
}

impl Slot {
    pub fn holds(&self, speaker: SeatId) -> bool {
        self.speaker == Some(speaker)
    }

    pub fn give(&mut self, speaker: SeatId) {
        self.speaker = Some(speaker);
    }

    /// The speaker left. The stream itself goes on.
    pub fn free(&mut self, now: Instant) {
        self.speaker = None;
        self.freed_at = Some(now);
        self.interrupt();
    }

    /// Hide a deliberate silence, so that it does not look like loss.
    pub fn interrupt(&mut self) {
        self.splice = None;
    }

    /// Close the gap of a packet that is not forwarded because it carries no
    /// audio. Chromium probes the bandwidth with such packets, and the listener
    /// would count each one as lost.
    pub fn skip(&mut self, packet: Position) {
        if let Some(splice) = &mut self.splice
            && splice.ssrc == packet.ssrc
            && packet.seq > splice.highest
            && packet.seq <= splice.highest + MAX_GAP
        {
            splice.seq_in += 1;
            splice.highest = packet.seq;
            splice.floor = packet.seq + 1;
        }
    }

    /// `None` for a packet from before the current stretch.
    pub fn rewrite(&mut self, packet: Position, now: Instant) -> Option<Rewritten> {
        let splice = self.splice.take().filter(|splice| {
            let jump = packet.time.wrapping_sub(splice.latest);
            splice.ssrc == packet.ssrc
                && packet.seq <= splice.highest + MAX_GAP
                && jump.min(jump.wrapping_neg()) <= MAX_TIME_JUMP
        });
        let start = splice.is_none();
        let splice = self.splice.insert(splice.unwrap_or_else(|| {
            let (seq_out, time_out) = match &self.sent {
                Some(sent) => {
                    let pause = now.saturating_duration_since(sent.at).as_millis() as u64 * 48;
                    let time = sent.time.wrapping_add(pause.max(FRAME) as u32);
                    (sent.seq + 1, time)
                }
                None => (1, packet.time),
            };
            Splice {
                ssrc: packet.ssrc,
                seq_in: packet.seq,
                seq_out,
                time_in: packet.time,
                time_out,
                highest: packet.seq,
                latest: packet.time,
                floor: packet.seq,
            }
        }));
        if packet.seq < splice.floor || packet.seq + MAX_GAP < splice.highest {
            return None;
        }

        let seq = packet.seq - splice.seq_in + splice.seq_out;
        let time = packet
            .time
            .wrapping_sub(splice.time_in)
            .wrapping_add(splice.time_out);
        if packet.seq >= splice.highest {
            splice.highest = packet.seq;
            splice.latest = packet.time;
            self.sent = Some(Sent { seq, time, at: now });
        }
        Some(Rewritten { seq, time, start })
    }
}

/// When the next free slot has rested.
pub fn next_rested(slots: &[Slot]) -> Option<Instant> {
    let free = slots.iter().filter(|slot| slot.speaker.is_none());
    free.filter_map(|slot| slot.freed_at)
        .min()
        .map(|at| at + REST)
}

/// The free slot that has been empty the longest, unless all are still resting.
pub fn available(slots: &[Slot], now: Instant) -> Option<usize> {
    let rested = |at: Instant| now.saturating_duration_since(at) >= REST;
    slots
        .iter()
        .enumerate()
        .filter(|(_, slot)| slot.speaker.is_none() && slot.freed_at.is_none_or(rested))
        .min_by_key(|(_, slot)| slot.freed_at)
        .map(|(index, _)| index)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(ssrc: u32, seq: u64, time: u32) -> Position {
        Position { ssrc, seq, time }
    }

    #[test]
    fn speakers_continue_one_stream() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut slot = Slot::default();
        let mut write = |packet, now| slot.rewrite(packet, now).map(|r| (r.seq, r.time, r.start));

        assert_eq!(write(packet(7, 500, 9_000), at(0)), Some((1, 9_000, true)));
        assert_eq!(
            write(packet(7, 501, 9_960), at(20)),
            Some((2, 9_960, false))
        );
        // A real loss stays visible, and the late packet still fits.
        assert_eq!(
            write(packet(7, 503, 11_880), at(60)),
            Some((4, 11_880, false))
        );
        assert_eq!(
            write(packet(7, 502, 10_920), at(61)),
            Some((3, 10_920, false))
        );

        // Another speaker 100 ms later, with unrelated numbers.
        let next = 11_880 + 100 * 48;
        assert_eq!(write(packet(8, 60_000, 5), at(160)), Some((5, next, true)));
        assert_eq!(
            write(packet(8, 60_001, 965), at(180)),
            Some((6, next + 960, false))
        );
        assert_eq!(write(packet(8, 59_999, 4_294_966_341), at(181)), None);
    }

    #[test]
    fn packets_without_audio_leave_no_gap() {
        let now = Instant::now();
        let mut slot = Slot::default();
        slot.skip(packet(7, 1, 0));
        assert_eq!(slot.rewrite(packet(7, 10, 0), now).unwrap().seq, 1);
        slot.skip(packet(7, 11, 0));
        slot.skip(packet(7, 12, 0));
        assert_eq!(slot.rewrite(packet(7, 13, 960), now).unwrap().seq, 2);
        // 14 is lost, 15 has no audio, and 14 comes too late to be numbered.
        slot.skip(packet(7, 15, 0));
        assert_eq!(slot.rewrite(packet(7, 16, 2_880), now).unwrap().seq, 4);
        assert_eq!(slot.rewrite(packet(7, 14, 1_920), now), None);
        // Another stream or a repeated number changes nothing.
        slot.skip(packet(8, 17, 0));
        slot.skip(packet(7, 16, 0));
        assert_eq!(slot.rewrite(packet(7, 17, 3_840), now).unwrap().seq, 5);
    }

    #[test]
    fn hostile_jumps_never_reach_the_listener() {
        let start = Instant::now();
        let mut slot = Slot::default();
        let mut last = slot.rewrite(packet(7, 10, 0), start).unwrap().seq;
        for step in 1..50_u64 {
            let jump = packet(7, 10 + step * 40_000, step as u32 * 3_000_000);
            let seq = slot.rewrite(jump, start).unwrap().seq;
            assert_eq!(seq, last + 1);
            last = seq;
        }
        // Far too old once the stream has moved on.
        assert_eq!(slot.rewrite(packet(7, 10, 49 * 3_000_000), start), None);
        let later = slot.rewrite(packet(9, 1, 0), start).unwrap();
        assert!(later.seq <= last + 2);
    }

    #[test]
    fn an_interruption_leaves_no_gap() {
        let start = Instant::now();
        let mut slot = Slot::default();
        assert_eq!(slot.rewrite(packet(7, 500, 0), start).unwrap().seq, 1);
        slot.interrupt();
        let next = slot.rewrite(packet(7, 600, 96_000), start + Duration::from_secs(2));
        let expected = Rewritten {
            seq: 2,
            time: 96_000,
            start: true,
        };
        assert_eq!(next, Some(expected));
    }

    #[test]
    fn a_freed_slot_rests_before_the_next_speaker() {
        let seat = |n: u8| {
            let id = data_encoding::BASE64URL_NOPAD.encode(&[n; 16]);
            SeatId::parse(&id).unwrap()
        };
        let start = Instant::now();
        let mut slots: [Slot; 3] = Default::default();
        for n in 0..3 {
            let index = available(&slots, start).unwrap();
            assert_eq!(index, n);
            slots[index].give(seat(n as u8));
        }
        assert_eq!(available(&slots, start), None);

        slots[1].free(start);
        slots[0].free(start + Duration::from_millis(10));
        assert_eq!(
            available(&slots, start + REST - Duration::from_millis(1)),
            None
        );
        assert_eq!(next_rested(&slots), Some(start + REST));
        assert_eq!(available(&slots, start + REST), Some(1));
        assert_eq!(available(&slots, start + 2 * REST), Some(1));
        assert!(slots[2].holds(seat(2)) && !slots[1].holds(seat(1)));
    }
}
