//! The numbers shared with the client signaling format in `docs/voice-chat.md`
//! and `Intercord.Gateway.VoiceSignal`. Change them together.

/// Receive sections in every offer. Each carries one other person.
pub const SLOTS: usize = 16;
/// First the section that sends, then the slots in order.
pub const SECTIONS: usize = 1 + SLOTS;
/// The session part and each section of an offer, in bytes.
pub const MAX_SDP: usize = 4_096 + SECTIONS * 1_536;
/// People in one room, listeners included.
pub const MAX_ROOM: usize = 64;
/// People who may speak in one room. A listener has a slot for each of them.
pub const MAX_PUBLISHERS: usize = SLOTS;

/// What the TURN server carries to one listener, in bytes a second. This is
/// `max-bps` in `deploy/coturn/turnserver.conf`.
const RELAY_BYTES: usize = 250_000;
/// What one speaker may use of it, headers included. 96 kbit/s of Opus in
/// packets of 20 ms, the most that a room uses, takes 14,600.
pub const SPEAKER_BYTES: usize = 15_000;
/// RTP header with extensions, SRTP tag and the relay's own header.
pub const PACKET_OVERHEAD: usize = 52;

// A full room of speakers at their limit must fit, or a few of them could cut
// off everyone else.
const _: () = assert!(MAX_PUBLISHERS * SPEAKER_BYTES <= RELAY_BYTES);
