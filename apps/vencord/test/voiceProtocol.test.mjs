import test from "node:test";
import assert from "node:assert/strict";
import {
    MAX_VOICE_CANDIDATE_CHARS,
    MAX_VOICE_SDP_CHARS,
    MAX_VOICE_SIGNAL_CHARS,
    parseVoiceSignal,
    parseVoiceSignalJson,
} from "../../../packages/protocol/voice.ts";

test("voice signaling accepts the bounded versioned control messages", () => {
    const messages = [
        { version: 1, type: "join", channel_id: "voice-1", seat: "listen" },
        { version: 1, type: "offer", sdp: "v=0\r\n" },
        { version: 1, type: "answer", sdp: "v=0\r\n" },
        { version: 1, type: "candidate", candidate: "candidate:1 1 UDP 1 192.0.2.1 9 typ host", sdp_mid: "0", sdp_mline_index: 0 },
        { version: 1, type: "renew" },
        { version: 1, type: "leave" },
        { version: 1, type: "mute", muted: true },
        { version: 1, type: "error", code: "lease_expired" },
    ];
    for (const message of messages) assert.deepEqual(parseVoiceSignal(message), message);
    assert.deepEqual(parseVoiceSignalJson(JSON.stringify(messages[0])), messages[0]);
});

test("voice signaling rejects unknown fields and client authorization claims", () => {
    const valid = { version: 1, type: "join", channel_id: "voice-1", seat: "listen" };
    for (const invalid of [
        { ...valid, extra: true },
        { ...valid, allowed: true },
        { ...valid, grant: "opaque" },
        { ...valid, token: "secret" },
        { ...valid, channel_id: "../voice" },
        { ...valid, seat: "admin" },
        { version: 2, type: "join", channel_id: "voice-1", seat: "listen" },
    ]) assert.throws(() => parseVoiceSignal(invalid), /Invalid voice signaling message/);
});

test("voice signaling bounds SDP and ICE data and rejects arbitrary URLs", () => {
    const validSdp = { version: 1, type: "offer", sdp: "x".repeat(MAX_VOICE_SDP_CHARS) };
    assert.deepEqual(parseVoiceSignal(validSdp), validSdp);
    assert.throws(() => parseVoiceSignal({ ...validSdp, sdp: "x".repeat(MAX_VOICE_SDP_CHARS + 1) }));
    const validCandidate = { version: 1, type: "candidate", candidate: "x".repeat(MAX_VOICE_CANDIDATE_CHARS) };
    assert.deepEqual(parseVoiceSignal(validCandidate), validCandidate);
    assert.throws(() => parseVoiceSignal({ ...validCandidate, candidate: "https://example.invalid/ice" }));
    assert.throws(() => parseVoiceSignal({ ...validCandidate, sdp_mline_index: 129 }));
});

test("voice JSON decoding rejects duplicate keys and malformed JSON", () => {
    const valid = '{"version":1,"type":"leave"}';
    assert.deepEqual(parseVoiceSignalJson(valid), { version: 1, type: "leave" });
    for (const invalid of [
        '{"version":1,"version":1,"type":"leave"}',
        '{"version":1,"type":"leave","type":"join"}',
        '{"version":1,"type":"leave",}',
        '{"version":1,"type":"leave"} trailing',
        "not-json",
    ]) assert.throws(() => parseVoiceSignalJson(invalid), /Invalid voice signaling message/);
});

test("voice signaling limits count UTF-8 bytes like the gateway", () => {
    const offer = length => ({ version: 1, type: "offer", sdp: "é".repeat(length) });
    const candidate = length => ({ version: 1, type: "candidate", candidate: "candidate:1", sdp_mid: "é".repeat(length) });
    for (const [message, limit] of [[offer, MAX_VOICE_SDP_CHARS / 2], [candidate, 128]]) {
        assert.deepEqual(parseVoiceSignal(message(limit)), message(limit));
        assert.throws(() => parseVoiceSignal(message(limit + 1)), /Invalid voice signaling message/);
    }
    const frame = length => JSON.stringify({ version: 1, type: "leave" }) + " ".repeat(length);
    const room = MAX_VOICE_SIGNAL_CHARS - frame(0).length;
    assert.deepEqual(parseVoiceSignalJson(frame(room)), { version: 1, type: "leave" });
    assert.throws(() => parseVoiceSignalJson(frame(room + 1)), /Invalid voice signaling message/);
});
