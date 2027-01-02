//! Per-seat rate limits and the speaking indicator.

use std::time::{Duration, Instant};

use crate::contract::{
    CAMERA_BYTES, CAMERA_PACKETS, REPORT_BYTES, REPORT_PACKETS, SCREEN_BYTES, SCREEN_PACKETS,
    SPEAKER_BYTES, SPEAKER_PACKETS,
};
use crate::grant::{Role, Source};

/// A token bucket.
struct Bucket {
    tokens: f64,
    burst: f64,
    per_second: f64,
    at: Instant,
}

impl Bucket {
    fn new(per_second: u32, burst: u32, now: Instant) -> Self {
        Self {
            tokens: burst.into(),
            burst: burst.into(),
            per_second: per_second.into(),
            at: now,
        }
    }

    fn take(&mut self, cost: usize, now: Instant) -> bool {
        let earned = now.saturating_duration_since(self.at).as_secs_f64() * self.per_second;
        self.tokens = (self.tokens + earned).min(self.burst);
        self.at = now;
        let cost = cost as f64;
        let enough = self.tokens >= cost;
        if enough {
            self.tokens -= cost;
        }
        enough
    }
}

/// What one speaker may send.
pub struct Allowance {
    packets: Bucket,
    bytes: Bucket,
}

impl Allowance {
    pub fn new(now: Instant) -> Self {
        // Half a second in one go is what a short network stall delivers.
        let bucket = |limit: usize| Bucket::new(limit as u32, limit as u32 / 2, now);
        Self {
            packets: bucket(SPEAKER_PACKETS),
            bytes: bucket(SPEAKER_BYTES),
        }
    }

    pub fn take(&mut self, payload: usize, now: Instant) -> bool {
        self.packets.take(1, now) && self.bytes.take(payload, now)
    }
}

/// What may come in from the client of a picture. It counts whole datagrams
/// before anything decrypts them. What is over the limit looks like loss to the
/// browser that sends it, and then it sends less.
pub struct Intake {
    /// A viewer has none.
    media: Option<Allowance>,
    reports: Allowance,
}

impl Intake {
    pub fn new(role: Role, now: Instant) -> Self {
        // A whole second in one go, because a key frame is that large.
        let allowance = |packets: usize, bytes: usize| Allowance {
            packets: Bucket::new(packets as u32, packets as u32, now),
            bytes: Bucket::new(bytes as u32, bytes as u32, now),
        };
        Self {
            media: match role {
                Role::Send(Source::Camera) => Some(allowance(CAMERA_PACKETS, CAMERA_BYTES)),
                Role::Send(Source::Screen) => Some(allowance(SCREEN_PACKETS, SCREEN_BYTES)),
                _ => None,
            },
            reports: allowance(REPORT_PACKETS, REPORT_BYTES),
        }
    }

    pub fn take(&mut self, is_media: bool, bytes: usize, now: Instant) -> bool {
        if is_media {
            let media = self.media.as_mut();
            media.is_some_and(|allowance| allowance.take(bytes, now))
        } else {
            self.reports.take(bytes, now)
        }
    }
}

/// Levels are negative decibels below the loudest signal. Room noise is quieter.
const LOUD: i8 = -50;
/// Opus sends 1 or 2 bytes for silence.
const SILENCE_BYTES: usize = 3;
/// Bridges the pauses between words.
const HANG: Duration = Duration::from_millis(400);

#[derive(Default)]
pub struct Voice {
    speaking: bool,
    loud_at: Option<Instant>,
}

impl Voice {
    /// Note one packet. The level comes from the sender, so it can only
    /// misreport the sender's own indicator.
    pub fn hear(&mut self, level: Option<i8>, bytes: usize, now: Instant) {
        if bytes > SILENCE_BYTES && level.is_none_or(|level| level >= LOUD) {
            self.loud_at = Some(now);
        }
    }

    pub fn is_speaking(&self) -> bool {
        self.speaking
    }

    pub fn silence(&mut self) {
        self.loud_at = None;
    }

    /// The new state, if it changed.
    pub fn change(&mut self, now: Instant) -> Option<bool> {
        let speaking = self.ends().is_some_and(|end| now < end);
        (speaking != self.speaking).then(|| {
            self.speaking = speaking;
            speaking
        })
    }

    /// When `change` next has something to say without another packet.
    pub fn wake(&self) -> Option<Instant> {
        self.ends().filter(|_| self.speaking)
    }

    fn ends(&self) -> Option<Instant> {
        self.loud_at.map(|at| at + HANG)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bucket_allows_a_burst_and_then_its_rate() {
        let start = Instant::now();
        let mut bucket = Bucket::new(10, 5, start);
        assert_eq!((0..20).filter(|_| bucket.take(1, start)).count(), 5);
        let later = start + Duration::from_millis(200);
        assert_eq!((0..20).filter(|_| bucket.take(1, later)).count(), 2);
        let much_later = start + Duration::from_secs(60);
        assert!(!bucket.take(6, much_later));
        assert!(bucket.take(5, much_later));
    }

    #[test]
    fn the_best_quality_fits_and_a_flood_is_cut() {
        let start = Instant::now();
        let passed = |payload: usize, times: &mut dyn Iterator<Item = u64>| {
            let mut allowance = Allowance::new(start);
            let at = |ms| start + Duration::from_millis(ms);
            times.filter(|ms| allowance.take(payload, at(*ms))).count()
        };
        // 96 kbit/s for a minute, with 0.4 seconds that arrive in one go.
        let stalled = (0..3_000).map(|n| {
            if (100..120).contains(&n) {
                2_400
            } else {
                n * 20
            }
        });
        assert_eq!(passed(240, &mut { stalled }), 3_000);
        // Frames of 10 ms at 64 kbit/s.
        assert_eq!(passed(80, &mut (0..6_000).map(|n| n * 10)), 6_000);
        // A thousand packets a second for ten seconds, small and large.
        let small = passed(20, &mut (0..10_000));
        assert!((1_000..=1_050).contains(&small), "{small}");
        let large = passed(1_000, &mut (0..10_000));
        assert!((120..=126).contains(&large), "{large}");
    }

    #[test]
    fn a_picture_fits_with_its_key_frames_and_a_flood_is_cut() {
        let start = Instant::now();
        let at = |us: u64| start + Duration::from_micros(us);
        for (source, packets, bytes) in [
            (Source::Camera, 150, 62_500),
            (Source::Screen, 300, 156_250),
        ] {
            let role = Role::Send(source);
            // The full bitrate in packets of 1,200 bytes for a minute, and every
            // ten seconds a key frame of most of a second in a tenth of the time.
            let mut intake = Intake::new(role, start);
            let gap = 1_200 * 1_000_000 * 5 / 4 / bytes;
            let mut now = 0;
            for n in 0_u64.. {
                now += if n % 512 < 24 { gap / 10 } else { gap };
                if now > 60_000_000 {
                    break;
                }
                assert!(intake.take(true, 1_200, at(now)), "{source:?} {n}");
            }
            // Ten thousand packets a second for ten seconds, small and large.
            for size in [60, 1_200] {
                let mut intake = Intake::new(role, start);
                let passed = (0..100_000).filter(|n| intake.take(true, size, at(n * 100)));
                let passed = passed.count() as u64;
                let most = (11 * packets).min(11 * bytes / size as u64);
                assert!(
                    (most - most / 10..=most + 1).contains(&passed),
                    "{passed} {most}"
                );
            }
        }
        // Reports have their own limit, and a viewer sends nothing else.
        let mut viewer = Intake::new(Role::Watch(Source::Screen), start);
        assert!(!viewer.take(true, 100, start));
        let reports = (0..10_000).filter(|n| viewer.take(false, 60, at(n * 1_000)));
        assert!((1_000..=1_101).contains(&reports.count()));
    }

    #[test]
    fn speaking_starts_with_a_loud_packet_and_ends_after_a_pause() {
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let mut voice = Voice::default();
        voice.hear(Some(-90), 80, at(0));
        voice.hear(Some(0), 2, at(0));
        assert_eq!(voice.change(at(0)), None);

        voice.hear(Some(-20), 80, at(20));
        assert_eq!(voice.change(at(20)), Some(true));
        assert_eq!(voice.change(at(40)), None);
        voice.hear(None, 80, at(300));
        assert_eq!(voice.change(at(699)), None);
        assert_eq!(voice.wake(), Some(at(700)));
        assert_eq!(voice.change(at(700)), Some(false));
        assert_eq!(voice.wake(), None);

        voice.hear(Some(-20), 80, at(800));
        assert_eq!(voice.change(at(800)), Some(true));
        voice.silence();
        assert_eq!(voice.change(at(801)), Some(false));
    }
}
