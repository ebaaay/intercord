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
