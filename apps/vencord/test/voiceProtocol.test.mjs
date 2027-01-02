import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import vectors from "../../../packages/protocol/voice-signal-vectors.json" with { type: "json" };
import vectorsV2 from "../../../packages/protocol/voice-signal-v2-vectors.json" with { type: "json" };
import {
    MAX_VOICE_SDP_BYTES,
    MAX_VOICE_SIGNAL_BYTES,
    MAX_VOICE_SLOTS,
    parseVoiceSignalJson,
    parseVoiceSignalV2Json,
} from "../plugin/voiceSignal.ts";

function expand(frame) {
    return frame.replace(/<<(.+?)\*([0-9]+)>>/gs, (_, text, count) =>
        Array.from({ length: Number(count) }, (_, index) =>
            text.replaceAll("{i}", String(index).padStart(2, "0"))).join(""));
}

function sha256(text) {
    return createHash("sha256").update(text).digest("hex");
}

function decode(frame, from, seq, parse = parseVoiceSignalJson) {
    try {
        return parse(frame, from, seq);
    } catch (error) {
        assert.equal(error.message, "Invalid voice signaling message");
        return undefined;
    }
}

function checkVectors(vectors, parse) {
    const results = [];
    for (const { name, from, seq, ok, frame } of vectors.frames) {
        const text = expand(frame);
        const message = decode(text, from, seq, parse);
        assert.equal(message !== undefined, ok, name);
        // Only the text form can hold -0. The decoders return 0.
        if (ok) assert.deepEqual(message, JSON.parse(text, (_, value) => value === 0 ? 0 : value), name);
        results.push(`${name}\t${from}\t${seq}\t${message !== undefined}\t${sha256(text)}`);
    }
    for (const { name, from, accepted, frames } of vectors.streams) {
        const texts = frames.map(expand);
        const refused = texts.findIndex((text, index) => !decode(text, from, index + 1, parse));
        const count = refused === -1 ? texts.length : refused;
        assert.equal(count, accepted, name);
        results.push(`${name}\t${from}\t${count}\t${sha256(texts.join("\n"))}`);
    }
    // A vector that was skipped, removed or read differently changes this hash. The gateway suite checks the same one.
    assert.equal(sha256(results.join("\n")), vectors.digest);
}

test("voice signaling matches every shared vector", () => {
    checkVectors(vectors, parseVoiceSignalJson);
    checkVectors(vectorsV2, parseVoiceSignalV2Json);
});

test("version 2 changes nothing but the join of a picture, the participants and one reason", () => {
    const inV2 = text => text.replaceAll('"version":1', '"version":2');
    let same = 0;
    for (const { name, from, seq, ok, frame } of vectors.frames) {
        const text = expand(frame);
        // A connection has one version, in both directions.
        if (ok) assert.equal(decode(text, from, seq, parseVoiceSignalV2Json), undefined, name);
        if (!/"version":1,/.test(text)) continue;
        // A member in there lacks who shows a picture.
        const expected = ok && !text.includes('"type":"participants","set":[{');
        const message = decode(inV2(text), from, seq, parseVoiceSignalV2Json);
        assert.equal(message !== undefined, expected, name);
        if (expected) same += 1;
    }
    assert.ok(same > 20, `${same} messages`);
});

test("voice signaling limits follow from the slot count", () => {
    assert.equal(MAX_VOICE_SLOTS, 16);
    assert.equal(MAX_VOICE_SDP_BYTES, 30_208);
    assert.equal(MAX_VOICE_SIGNAL_BYTES, 61_440);
});

test("resume requests and outcomes use the shared wire contract", () => {
    const join = JSON.parse(vectors.frames.find(({ name }) => name === "client join").frame);
    const ready = JSON.parse(vectors.frames.find(({ name }) => name === "gateway ready").frame);
    for (const { name, changes, outcome } of vectors.resume) {
        const frame = { ...join, resume: ready.resume_token, channel_id: changes.channel_id ?? "voice", seat: changes.seat ?? "publish" };
        assert.deepEqual(parseVoiceSignalJson(JSON.stringify(frame), "client", 1), frame, name);
        if (outcome === "refuse") continue; // The attempted socket closes without a voice message.
        const reply = outcome === "replaced" ? { version: 1, seq: 1, type: "closed", reason: outcome }
            : { ...ready, resumed: outcome === "resume" };
        assert.deepEqual(parseVoiceSignalJson(JSON.stringify(reply), "gateway", 1), reply, name);
    }
});

test("voice signaling refuses input that only a caller in this process can pass", () => {
    const leave = '{"version":1,"seq":1,"type":"leave"}';
    assert.deepEqual(parseVoiceSignalJson(leave, "client", 1), { version: 1, seq: 1, type: "leave" });
    const offer = text => `{"version":1,"seq":1,"type":"offer","sdp":"${text}"}`;
    for (const [value, from, seq] of [
        [JSON.parse(leave), "client", 1],
        [undefined, "client", 1],
        [leave, "server", 1],
        [leave, "client", "1"],
        [leave, "client", undefined],
        // A JavaScript string can hold these without an escape. UTF-8 cannot.
        [offer("\ud800"), "client", 1],
        [offer("\udc00x"), "client", 1],
    ]) assert.throws(() => parseVoiceSignalJson(value, from, seq), /^Error: Invalid voice signaling message$/);
});

test("voice signaling sizes count bytes, whatever the characters", () => {
    const join = candidate => JSON.stringify({ version: 1, seq: 1, type: "candidate", candidate, sdp_mid: "0" });
    for (const [character, bytes] of [["a", 1], ["\u007f", 1], ["\u0080", 2], ["\u07ff", 2], ["\u0800", 3], ["\uffff", 3], ["\u{10000}", 4], ["\u{10ffff}", 4]]) {
        assert.equal(Buffer.byteLength(character), bytes);
        const fitting = character.repeat(Math.floor(4096 / bytes)).padEnd(4096 % bytes + Math.floor(4096 / bytes) * character.length, "x");
        assert.equal(Buffer.byteLength(fitting), 4096);
        assert.equal(parseVoiceSignalJson(join(fitting), "client", 1).candidate, fitting);
        assert.throws(() => parseVoiceSignalJson(join(fitting + "x"), "client", 1), /Invalid voice signaling message/);
    }
});
