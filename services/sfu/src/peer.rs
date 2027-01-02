//! One WebRTC transport. This is the only module that calls str0m.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::time::Instant;

use data_encoding::BASE64_NOPAD;
use mio::net::UdpSocket;
use str0m::change::SdpOffer;
use str0m::format::{Codec, FormatParams};
use str0m::media::{Direction, Frequency, KeyframeRequestKind, MediaKind, Mid, Pt};
use str0m::net::{DatagramRecv, Protocol, Receive};
use str0m::rtp::{ExtensionValues, RtpPacket, RtpWrite};
use str0m::{Candidate, Event, IceConnectionState, IceCreds, Input, Output, Rtc};

use crate::dtls;
use crate::grant::Role;
use crate::offer::Plan;
use crate::slots::Rewritten;

/// str0m keeps state for every remote address and every SSRC it has seen, and
/// never forgets either. An admitted client could use that to fill the memory.
const MAX_SOURCES: usize = 8;
const MAX_SSRCS: usize = 16;
/// Packets that a viewer can ask for again. All viewers share the payloads.
const RESENDS: usize = 256;
/// Far more than one datagram or timeout can produce.
const MAX_OUTPUTS: usize = 1_024;

/// The one media socket, open to the relay only.
pub struct Net {
    pub socket: UdpSocket,
    pub local: SocketAddr,
    pub relay: IpAddr,
}

impl Net {
    pub fn receive(&self, buffer: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        self.socket.recv_from(buffer)
    }

    // A full socket buffer or an unreachable relay is packet loss.
    fn send(&self, to: SocketAddr, bytes: &[u8]) {
        if to.ip() == self.relay {
            let _ = self.socket.send_to(bytes, to);
        }
    }
}

pub struct Peer {
    rtc: Rtc,
    /// The payload type of Opus or VP8.
    codec: Pt,
    /// The sections of the slots, in order. A picture has one section.
    slots: Vec<Mid>,
    /// Whether a viewer has asked for a key frame.
    wants_key: bool,
    sources: Vec<SocketAddr>,
    ssrcs: Vec<u32>,
    video: bool,
    secured: bool,
    reachable: bool,
    failed: bool,
    /// Whether `write` has queued something that is not sent yet.
    queued: bool,
    /// The ICE name that str0m made for the last restart and that we replaced.
    /// It still writes it into the candidate lines of later answers.
    replaced: Option<String>,
    next: Instant,
}

impl Peer {
    /// Answer an offer that `offer::check` has planned.
    pub fn open(
        plan: &Plan,
        role: Role,
        local: SocketAddr,
        now: Instant,
    ) -> Option<(Self, String)> {
        let mut rtc = guard(|| {
            let mut config = dtls::configure(Rtc::builder())
                .set_local_ice_credentials(credentials()?)
                .set_ice_lite(true)
                .set_rtp_mode(true)
                .clear_codecs();
            if role.is_picture() {
                config.codec_config().enable_vp8(true);
                config = config.set_send_buffer_video(RESENDS);
                let mut rtc = config.build(now);
                rtc.add_local_candidate(Candidate::host(local, "udp").ok()?)?;
                return Some(rtc);
            }
            // Asks browsers to send almost nothing while nobody speaks.
            let silence = FormatParams {
                min_p_time: Some(10),
                use_inband_fec: Some(true),
                use_dtx: Some(true),
                ..Default::default()
            };
            config.codec_config().add_config(
                Pt::new_with_value(111),
                None,
                Codec::Opus,
                Frequency::FORTY_EIGHT_KHZ,
                Some(2),
                silence,
            );
            let mut rtc = config.build(now);
            rtc.add_local_candidate(Candidate::host(local, "udp").ok()?)?;
            Some(rtc)
        })??;
        let (answer, codec) = negotiate(&mut rtc, plan, role)?;
        let peer = Self {
            rtc,
            codec,
            slots: slots(plan, role).collect(),
            wants_key: false,
            sources: Vec::new(),
            ssrcs: Vec::new(),
            video: role.is_picture(),
            secured: false,
            reachable: false,
            failed: false,
            queued: false,
            replaced: None,
            next: now,
        };
        Some((peer, answer))
    }

    /// Answer a later offer with the same sections. It restarts ICE only if it
    /// has new credentials. Otherwise the connection stays as it is.
    /// A failure may leave half of it applied, so it ends the peer.
    pub fn restart(&mut self, plan: &Plan, role: Role, now: Instant) -> Option<String> {
        if self.failed || !slots(plan, role).eq(self.slots.iter().copied()) {
            return None;
        }
        let before = self.credentials();
        let answer = negotiate(&mut self.rtc, plan, role);
        match answer {
            Some((answer, codec)) if codec == self.codec => {
                let made = self.credentials();
                self.next = now;
                if made == before {
                    return Some(match &self.replaced {
                        Some(name) => answer.replace(name, &made?.ufrag),
                        None => answer,
                    });
                }
                // str0m has just forgotten the old addresses as well.
                self.sources.clear();
                self.reachable = false;
                let secured = self.replace_credentials(made?, &answer);
                self.failed = secured.is_none();
                secured
            }
            _ => {
                self.failed = true;
                None
            }
        }
    }

    /// Use our own credentials instead of the ones str0m made for a restart.
    fn replace_credentials(&mut self, made: IceCreds, answer: &str) -> Option<String> {
        let ours = credentials()?;
        let answer = answer
            .replace(&made.ufrag, &ours.ufrag)
            .replace(&made.pass, &ours.pass);
        guard(|| self.rtc.direct_api().set_local_ice_credentials(ours))?;
        self.replaced = Some(made.ufrag);
        Some(answer)
    }

    fn credentials(&mut self) -> Option<IceCreds> {
        guard(|| self.rtc.direct_api().local_ice_credentials())
    }

    /// Whether the client is connected at this moment.
    pub fn is_ready(&self) -> bool {
        self.secured && self.reachable
    }

    #[cfg(test)]
    pub fn pretend_ready(&mut self) {
        self.secured = true;
        self.reachable = true;
    }

    pub fn has_failed(&self) -> bool {
        self.failed
    }

    pub fn has_queued(&self) -> bool {
        self.queued
    }

    /// Whether the client has asked for a key frame since the last call.
    pub fn take_key_wish(&mut self) -> bool {
        std::mem::take(&mut self.wants_key)
    }

    /// Ask a client that sends a picture for a key frame.
    pub fn ask_for_key(&mut self, now: Instant) {
        let mid = self.slots[0];
        let asked = guard(|| {
            let mut direct = self.rtc.direct_api();
            if let Some(stream) = direct.stream_rx_by_mid(mid, None) {
                stream.request_keyframe(KeyframeRequestKind::Pli);
            }
        });
        self.failed |= asked.is_none();
        self.next = now;
    }

    pub fn wake(&self) -> Instant {
        self.next
    }

    pub fn accepts(&self, input: &Input<'_>) -> bool {
        !self.failed && guard(|| self.rtc.accepts(input)).unwrap_or(false)
    }

    /// Take a datagram that this peer accepts, and return its media.
    pub fn receive(
        &mut self,
        input: Input<'_>,
        source: SocketAddr,
        bytes: &[u8],
        net: &Net,
        now: Instant,
    ) -> Option<RtpPacket> {
        if !remember(&mut self.sources, source, MAX_SOURCES) {
            return None;
        }
        if let Some(ssrc) = rtp_ssrc(bytes)
            && !remember(&mut self.ssrcs, ssrc, MAX_SSRCS)
        {
            return None;
        }
        self.feed(input);
        self.drain(net, now)
    }

    /// Run timers and send what is due.
    pub fn advance(&mut self, net: &Net, now: Instant) {
        self.queued = false;
        self.feed(Input::Timeout(now));
        self.drain(net, now);
    }

    /// Queue one packet for a slot. `advance` sends it, and is due at once. A
    /// busy listener then gets the packets of many speakers in one pass.
    pub fn write(&mut self, slot: usize, position: &Rewritten, packet: &RtpPacket, now: Instant) {
        if self.failed {
            return;
        }
        // Only these describe the media. The rest belong to one hop.
        let extensions = ExtensionValues {
            audio_level: packet.header.ext_vals.audio_level,
            voice_activity: packet.header.ext_vals.voice_activity,
            video_orientation: packet.header.ext_vals.video_orientation,
            ..Default::default()
        };
        let rtp = RtpWrite::new(
            self.codec,
            position.seq.into(),
            position.time,
            now,
            packet.payload.clone(),
        )
        .marker(position.start || packet.header.marker)
        .nackable(self.video)
        .ext_vals(extensions);
        let mid = self.slots[slot];
        let written = guard(|| {
            let mut direct = self.rtc.direct_api();
            direct
                .stream_tx_by_mid(mid, None)
                .map(|stream| stream.write_rtp(rtp))
        });
        self.failed |= written.flatten().is_none();
        self.queued = true;
        self.next = now;
    }

    /// Say goodbye with a DTLS alert and an RTCP BYE. Nothing is
    /// sent or accepted for this peer afterwards, because it no longer exists.
    pub fn close(mut self, net: &Net, now: Instant) {
        if !self.failed {
            self.failed = guard(|| self.rtc.close()).is_none_or(|closed| closed.is_err());
            self.drain(net, now);
        }
    }

    fn feed(&mut self, input: Input<'_>) {
        if !self.failed {
            let result = guard(|| self.rtc.handle_input(input));
            self.failed = result.is_none_or(|handled| handled.is_err());
        }
    }

    fn drain(&mut self, net: &Net, now: Instant) -> Option<RtpPacket> {
        let mut received = None;
        for _ in 0..MAX_OUTPUTS {
            if self.failed {
                return None;
            }
            match guard(|| self.rtc.poll_output()) {
                Some(Ok(Output::Timeout(at))) => {
                    self.next = at.max(now);
                    self.failed |= !self.rtc.is_alive();
                    return received;
                }
                Some(Ok(Output::Transmit(datagram))) => {
                    net.send(datagram.destination, &datagram.contents);
                }
                Some(Ok(Output::Event(event))) => match event {
                    Event::Connected => self.secured = true,
                    Event::KeyframeRequest(_) => self.wants_key = true,
                    Event::RtpPacket(packet) => received = Some(packet),
                    Event::IceConnectionStateChange(state) => match state {
                        IceConnectionState::Connected | IceConnectionState::Completed => {
                            self.reachable = true;
                        }
                        IceConnectionState::Disconnected => self.failed = true,
                        _ => {}
                    },
                    _ => {}
                },
                Some(Err(_)) | None => self.failed = true,
            }
        }
        self.failed = true;
        None
    }
}

/// ICE credentials from the system's secure generator.
///
/// str0m 0.26.0 makes them with `fastrand`, whose output can be predicted from
/// the part that every client sees. Whoever knows a seat's password can forge
/// the check that redirects the audio sent to it. str0m has fixed this in its
/// pull request 1207, which is not released yet.
fn credentials() -> Option<IceCreds> {
    let (mut ufrag, mut pass) = ([0; 12], [0; 24]);
    getrandom::fill(&mut ufrag).ok()?;
    getrandom::fill(&mut pass).ok()?;
    // The characters of this alphabet are exactly those that ICE allows.
    Some(IceCreds {
        ufrag: BASE64_NOPAD.encode(&ufrag),
        pass: BASE64_NOPAD.encode(&pass),
    })
}

/// For voice, the first section only sends to the SFU and is no slot.
fn slots(plan: &Plan, role: Role) -> impl Iterator<Item = Mid> {
    let first = usize::from(!role.is_picture());
    plan.mids[first..].iter().map(|mid| Mid::from(mid.as_str()))
}

/// Let str0m answer, then check what it negotiated rather than what the text
/// seemed to say. Returns the answer and the payload type of the one codec.
fn negotiate(rtc: &mut Rtc, plan: &Plan, role: Role) -> Option<(String, Pt)> {
    guard(|| {
        let offer = SdpOffer::from_sdp_string(&plan.sdp).ok()?;
        let answer = rtc.sdp_api().accept_offer(offer).ok()?;

        let (kind, codec) = if role.is_picture() {
            (MediaKind::Video, Codec::Vp8)
        } else {
            (MediaKind::Audio, Codec::Opus)
        };
        let mut pt = None;
        for (index, mid) in plan.mids.iter().enumerate() {
            let expected = match (index, role) {
                (0, Role::Publish | Role::Send(_)) => Direction::RecvOnly,
                (0, Role::Listen) => Direction::Inactive,
                _ => Direction::SendOnly,
            };
            let mid = Mid::from(mid.as_str());
            let media = rtc.media(mid)?;
            if media.kind() != kind || media.direction() != expected {
                return None;
            }
            let agreed = *media.remote_pts().first()?;
            if *pt.get_or_insert(agreed) != agreed {
                return None;
            }
            if expected == Direction::SendOnly {
                rtc.direct_api().stream_tx_by_mid(mid, None)?;
            }
        }
        let pt = pt?;
        rtc.codec_config()
            .find(|params| params.pt() == pt && params.spec().codec == codec)?;
        Some((answer.to_sdp_string(), pt))
    })?
}

pub fn parse(
    bytes: &[u8],
    source: SocketAddr,
    destination: SocketAddr,
    now: Instant,
) -> Option<Input<'_>> {
    let contents = guard(|| DatagramRecv::try_from(bytes).ok())??;
    Some(Input::Receive(
        now,
        Receive {
            proto: Protocol::Udp,
            source,
            destination,
            contents,
        },
    ))
}

/// A panic in the parser must end one seat, not every call on the host. The
/// peer it happened in is never used again.
fn guard<T>(call: impl FnOnce() -> T) -> Option<T> {
    catch_unwind(AssertUnwindSafe(call)).ok()
}

/// Whether `item` is known or there was still space to note it.
fn remember<T: PartialEq>(known: &mut Vec<T>, item: T, limit: usize) -> bool {
    if known.contains(&item) {
        return true;
    }
    if known.len() < limit {
        known.push(item);
        return true;
    }
    false
}

pub fn is_rtp(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && bytes[0] >> 6 == 2 && !(192..=223).contains(&bytes[1])
}

/// The SSRC of an RTP packet, as opposed to RTCP, STUN or DTLS (RFC 7983).
fn rtp_ssrc(bytes: &[u8]) -> Option<u32> {
    is_rtp(bytes).then(|| u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grant::Source;
    use crate::offer;

    const PUBLISH: &str = include_str!("../tests/fixtures/chromium_publish.sdp");
    const LISTEN: &str = include_str!("../tests/fixtures/chromium_listen.sdp");
    const SEND: &str = include_str!("../tests/fixtures/chromium_picture_send.sdp");
    const WATCH: &str = include_str!("../tests/fixtures/chromium_picture_watch.sdp");

    fn open(offer: &str, role: Role) -> Option<(Peer, String)> {
        let plan = offer::check(offer, role).unwrap();
        let local = "10.77.3.2:3479".parse().unwrap();
        Peer::open(&plan, role, local, Instant::now())
    }

    #[test]
    fn answers_real_chromium_offers_with_opus_and_one_candidate() {
        for (offer, role, first) in [
            (PUBLISH, Role::Publish, "a=recvonly"),
            (LISTEN, Role::Listen, "a=inactive"),
        ] {
            let (_, answer) = open(offer, role).unwrap();
            assert!(answer.contains("a=ice-lite"));
            assert_eq!(answer.matches(first).count(), 1);
            assert_eq!(answer.matches("a=sendonly").count(), 16);
            assert!(answer.contains("opus/48000") && answer.contains("usedtx=1"));
            assert!(!answer.contains("G722") && !answer.contains("red/"));
            let candidates: Vec<_> = answer
                .lines()
                .filter(|line| line.starts_with("a=candidate:"))
                .collect();
            assert!(!candidates.is_empty());
            for candidate in candidates {
                assert!(candidate.contains(" 10.77.3.2 3479 typ host"));
            }
        }
        // One certificate for the process, so a join does not wait for one.
        let print = |answer: &str| {
            let line = answer.lines().find(|l| l.starts_with("a=fingerprint:"));
            line.unwrap().to_owned()
        };
        let (_, first) = open(PUBLISH, Role::Publish).unwrap();
        let (_, second) = open(LISTEN, Role::Listen).unwrap();
        assert_eq!(print(&first), print(&second));

        let no_opus = PUBLISH.replace("opus/48000/2", "speex/48000/2");
        assert!(open(&no_opus, Role::Publish).is_none());
    }

    #[test]
    fn answers_a_picture_from_chromium_with_vp8_alone() {
        let (send, watch) = (Role::Send(Source::Camera), Role::Watch(Source::Camera));
        for (offer, role, direction) in [(SEND, send, "a=recvonly"), (WATCH, watch, "a=sendonly")] {
            let (mut peer, answer) = open(offer, role).unwrap();
            assert_eq!(answer.matches("m=video").count(), 1);
            assert!(answer.contains(direction) && answer.contains("a=ice-lite"));
            assert!(answer.contains("VP8/90000") && answer.contains("rtx/90000"));
            for other in ["VP9", "H264", "AV1"] {
                assert!(offer.contains(other) && !answer.contains(other), "{other}");
            }
            assert!(
                answer.contains("nack pli"),
                "viewers may ask for key frames"
            );

            // An ICE restart keeps the section.
            let old = offer.lines().find(|line| line.starts_with("a=ice-ufrag:"));
            let restart = offer.replace(old.unwrap(), "a=ice-ufrag:abcd");
            let plan = offer::check(&restart, role).unwrap();
            assert!(peer.restart(&plan, role, Instant::now()).is_some());
            let plan = offer::check(&restart.replace("a=mid:0", "a=mid:7"), role).unwrap();
            assert!(peer.restart(&plan, role, Instant::now()).is_none());

            let no_vp8 = offer.replace("VP8/90000", "VP7/90000");
            assert!(open(&no_vp8, role).is_none());
        }
    }

    #[test]
    fn a_restart_keeps_the_sections_and_changes_the_credentials() {
        let (mut peer, first) = open(PUBLISH, Role::Publish).unwrap();
        let line = |sdp: &str, name: &str| {
            let found = sdp.lines().find(|line| line.starts_with(name));
            found.unwrap().to_owned()
        };
        let old = line(PUBLISH, "a=ice-ufrag:");
        let offer = PUBLISH.replace(&old, "a=ice-ufrag:abcd");
        let plan = offer::check(&offer, Role::Publish).unwrap();
        let answer = peer.restart(&plan, Role::Publish, Instant::now()).unwrap();
        assert_ne!(line(&first, "a=ice-ufrag:"), line(&answer, "a=ice-ufrag:"));
        assert_eq!(
            line(&first, "a=fingerprint:"),
            line(&answer, "a=fingerprint:")
        );

        // Naming streams at every restart leaves none of them behind.
        for round in 0..12 {
            let lines: String = (0..100)
                .map(|n| {
                    format!(
                        "a=sendonly\na=ssrc:{} a:b\na=ssrc-group:FID 1 2\n",
                        1_000 + round * 100 + n
                    )
                })
                .map(|line| line.replacen("a=sendonly\n", "", 1))
                .collect();
            let offer = PUBLISH
                .replace(&old, &format!("a=ice-ufrag:r{round:03}"))
                .replacen("a=sendonly\n", &format!("a=sendonly\n{lines}"), 1);
            let plan = offer::check(&offer, Role::Publish).unwrap();
            assert!(peer.restart(&plan, Role::Publish, Instant::now()).is_some());
        }
        let mut direct = peer.rtc.direct_api();
        assert!((1_000..2_200_u32).all(|ssrc| direct.stream_rx(&ssrc.into()).is_none()));

        let moved = offer.replace("a=mid:16", "a=mid:99");
        let plan = offer::check(&moved, Role::Publish).unwrap();
        assert!(peer.restart(&plan, Role::Publish, Instant::now()).is_none());
    }

    #[test]
    fn no_ice_credential_comes_from_a_predictable_generator() {
        let read = |sdp: &str| {
            let value = |name: &str| {
                let mut values = sdp.lines().filter_map(|line| line.strip_prefix(name));
                let first = values.next().unwrap().to_owned();
                assert!(values.all(|other| other == first));
                first
            };
            (value("a=ice-ufrag:"), value("a=ice-pwd:"))
        };
        let old = PUBLISH
            .lines()
            .find(|line| line.starts_with("a=ice-ufrag:"));
        let restart = PUBLISH.replace(old.unwrap(), "a=ice-ufrag:abcd");
        let restart = offer::check(&restart, Role::Publish).unwrap();
        // Both rounds start str0m's generator from the same state, so whatever
        // comes from it is the same twice.
        let round = || {
            fastrand::seed(7);
            let (mut peer, answer) = open(PUBLISH, Role::Publish).unwrap();
            let first = read(&answer);
            fastrand::seed(8);
            let answer = peer.restart(&restart, Role::Publish, Instant::now());
            let second = read(answer.as_ref().unwrap());
            // The answer names what the connection really uses, and so does
            // the one to an ordinary offer afterwards, in every line.
            let used = peer.credentials().unwrap();
            assert_eq!(second, (used.ufrag.clone(), used.pass));
            let again = peer.restart(&restart, Role::Publish, Instant::now());
            for answer in [answer.clone().unwrap(), again.unwrap()] {
                assert_eq!(read(&answer), second);
                let mut names = answer.split_ascii_whitespace();
                let mut named = 0;
                while names.any(|word| word == "ufrag") {
                    assert_eq!(names.next(), Some(used.ufrag.as_str()));
                    named += 1;
                }
                assert!(named > 0, "the candidate lines name it too");
            }
            [first.0, first.1, second.0, second.1]
        };
        let (one, two) = (round(), round());
        for (a, b) in one.iter().zip(&two) {
            assert_ne!(a, b);
        }
        // More than the 24 and 128 bits that RFC 8445 asks for.
        assert_eq!(one.each_ref().map(String::len), [16, 32, 16, 32]);
        fastrand::seed(7);
        let made = IceCreds::new();
        fastrand::seed(7);
        assert_eq!(made, IceCreds::new(), "str0m has a secure generator now");
    }

    #[test]
    fn caps_what_one_peer_makes_str0m_remember() {
        let mut known = Vec::new();
        assert_eq!((0..100).filter(|n| remember(&mut known, *n, 8)).count(), 8);
        assert!(remember(&mut known, 3, 8));
        assert_eq!(known.len(), 8);

        let mut rtp = [0; 12];
        rtp[0] = 0x80;
        rtp[1] = 111;
        rtp[11] = 9;
        assert_eq!(rtp_ssrc(&rtp), Some(9));
        rtp[1] = 200;
        assert_eq!(rtp_ssrc(&rtp), None);
        assert_eq!(rtp_ssrc(&rtp[..11]), None);
    }
}
