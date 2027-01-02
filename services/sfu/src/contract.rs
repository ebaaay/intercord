//! The numbers shared with the client signaling format in `docs/voice-chat.md`
//! and `Intercord.Gateway.VoiceSignal`. Change them together.

/// Receive sections in every offer. Each carries one other person.
pub const SLOTS: usize = 16;
/// First the section that sends, then the slots in order.
pub const SECTIONS: usize = 1 + SLOTS;
/// The session part and each section of an offer, in bytes.
pub const MAX_SDP: usize = 4_096 + SECTIONS * 1_536;
/// One video section with every codec of a browser, and the session part.
pub const MAX_PICTURE_SDP: usize = 16_384;
/// People in one room, listeners included.
pub const MAX_ROOM: usize = 64;
/// People who may speak in one room. A listener has a slot for each of them.
pub const MAX_PUBLISHERS: usize = SLOTS;

/// What the TURN server carries to one listener, in bytes a second.
///
/// This is a copy of `max-bps` in `deploy/coturn/turnserver.conf`, which is in
/// turn computed from the limits below (it allows for up to 200 packets).
/// Whoever changes one of the two files must change the other.
const RELAY_BYTES: usize = 360_000;
/// Audio that one speaker may send in a second: Opus at 96 kbit/s.
pub const SPEAKER_BYTES: usize = 12_000;
/// Twice what Opus sends in frames of 20 ms.
pub const SPEAKER_PACKETS: usize = 100;
/// RTP header with extensions, SRTP tag and the relay's own header.
pub const PACKET_OVERHEAD: usize = 52;

/// The largest datagram from a client. Browsers stay below 1,300 bytes.
pub const LARGEST_DATAGRAM: usize = 1_500;

// A full room of speakers at their limit must fit, or a few of them could cut
// off everyone else.
const _: () = {
    let speaker = SPEAKER_BYTES + SPEAKER_PACKETS * PACKET_OVERHEAD;
    assert!(MAX_PUBLISHERS * speaker <= RELAY_BYTES);
    assert!(SPEAKER_PACKETS <= 200);
};
