// The call of the window with the real engine and the real checks of the main process between them.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";

import { createVoiceLine } from "../plugin/voiceBridge.ts";
import { createVoiceCall, duringCalls } from "../plugin/voiceCall.ts";
import { parseVoiceSignalJson } from "../plugin/voiceSignal.ts";
import { Peer, resumeToken, Track, turn } from "./voiceEngineFixture.mjs";

const place = { visit: "view", accountId: "101", address: "good.example", channelId: "lounge", channelName: "Lounge", communityName: "Retro" };
const settle = async () => { for (let i = 0; i < 10; i += 1) await setImmediate(); };

function setup(t, { clicked = true, start, capture, peer } = {}) {
    mock.timers.enable({ apis: ["setTimeout"] });
    const w = { calls: [], sockets: [], tracks: [], lines: new Map(), clicked };
    let keys = 0;
    const open = handlers => {
        const socket = { sent: [], seq: 0, end: handlers.close, give: (type, fields) => handlers.message(JSON.stringify({ version: 1, seq: socket.seq += 1, type, ...fields })) };
        w.sockets.push(socket);
        return { send: text => socket.sent.push(JSON.parse(text)), close() {} };
    };
    const native = {
        async voiceStart(visit, key, channelId, seat) {
            await start?.();
            w.lines.set(key, createVoiceLine(channelId, seat, open, async urls => urls));
        },
        async voiceConnect(key) { w.lines.get(key)?.connect(); },
        async voiceNext(key) { return w.lines.get(key)?.next() ?? { frames: [], closed: true, over: true }; },
        async voiceSend(key, text) { w.lines.get(key)?.send(text); },
        async voiceDisconnect(key) { w.lines.get(key)?.disconnect(); },
        async voiceStop(key) { w.lines.get(key)?.stop(); w.lines.delete(key); }
    };
    for (const [name, run] of Object.entries(native)) native[name] = (...args) => { w.calls.push([name, ...args]); return run(...args); };
    w.voice = createVoiceCall({
        native, newKey: () => "key-" + (keys += 1), clicked: () => w.clicked,
        decode: (text, seq) => parseVoiceSignalJson(text, "gateway", seq),
        async capture() {
            w.calls.push(["capture"]);
            await capture?.();
            const track = new Track();
            w.tracks.push(track);
            return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
        play: () => ({ setSilent() {}, stop() {} }),
        peer: configuration => w.peer = Object.assign(new Peer(configuration), peer),
        now: () => 0, random: () => 0
    });
    w.names = () => w.calls.map(([name]) => name).filter(name => name !== "voiceNext");
    w.join = async (...args) => { void w.voice.join(...args.length ? args : [place, "publish"]); await settle(); };
    w.connect = async () => {
        await w.join();
        w.sockets.at(-1).give("ready", { expires_in_ms: 60_000, resumed: false, resume_token: resumeToken, turn });
        await settle();
    };
    w.live = () => w.tracks.filter(track => track.readyState === "live").length;
    t.after(() => { w.voice.leave(); mock.timers.reset(); });
    return w;
}

test("a click starts the call in the main process, then opens the microphone, then the socket", async t => {
    const w = setup(t);
    await w.connect();
    assert.deepEqual(w.names().slice(0, 4), ["voiceStart", "capture", "voiceConnect", "voiceSend"]);
    assert.deepEqual(w.calls[0], ["voiceStart", "view", "key-1", "lounge", "publish"]);
    assert.deepEqual(w.sockets[0].sent.map(({ type }) => type), ["join", "offer", "candidate"]);
    assert.equal(w.sockets[0].sent[0].takeover, true);
    assert.deepEqual(w.voice.snapshot().place, place);
    assert.equal(w.live(), 1);
});

test("without a click nothing starts", async t => {
    const w = setup(t, { clicked: false });
    await w.join();
    assert.deepEqual(w.calls, []);
    assert.equal(w.voice.snapshot().phase, "idle");
});

test("the microphone stays closed if the main process refuses, or the member leaves before it answers", async t => {
    const refused = setup(t, { start: () => { throw new Error("No voice here"); } });
    await refused.join();
    assert.ok(!refused.names().includes("capture"));
    assert.deepEqual([refused.voice.snapshot().phase, refused.voice.snapshot().ended, refused.voice.snapshot().place], ["idle", "unsupported", place]);
    refused.voice.leave();
    assert.equal(refused.voice.snapshot().place, undefined, "until the member has read it");
    mock.timers.reset();
    const gate = Promise.withResolvers();
    const left = setup(t, { start: () => gate.promise });
    await left.join();
    assert.equal(left.voice.snapshot().phase, "joining");
    left.voice.leave();
    gate.resolve();
    await settle();
    assert.deepEqual(left.names(), ["voiceStart", "voiceStop"]);
    assert.equal(left.voice.snapshot().phase, "idle");
});

test("leaving closes the microphone at once, then tells the host and ends the call", async t => {
    const w = setup(t);
    await w.connect();
    w.calls.length = 0;
    w.voice.leave();
    assert.equal(w.live(), 0, "before anything else has run");
    await settle();
    assert.deepEqual(w.names(), ["voiceSend", "voiceDisconnect", "voiceStop"]);
    assert.equal(w.sockets[0].sent.at(-1).type, "leave");
    assert.equal(w.peer.connectionState, "closed");
    mock.timers.tick(60_000);
    await settle();
    assert.equal(w.sockets.length, 1);
});

test("a call that ends for a call in Discord closes the microphone and says so", async t => {
    const w = setup(t);
    await w.connect();
    w.voice.leave("discord");
    assert.equal(w.live(), 0);
    await settle();
    assert.equal(w.names().at(-1), "voiceStop");
    const { phase, ended, place: left } = w.voice.snapshot();
    assert.deepEqual([phase, ended, left], ["idle", "discord", place]);
});

test("what runs during a call starts once and stops with it", async t => {
    const w = setup(t), log = [];
    duringCalls(w.voice, () => { log.push("start"); return () => log.push("stop"); });
    w.voice.setMuted(true);
    assert.deepEqual(log, []);
    await w.connect();
    w.voice.setMuted(false);
    assert.deepEqual(log, ["start"]);
    w.voice.leave();
    assert.deepEqual(log, ["start", "stop"]);
    await w.connect();
    assert.deepEqual(log, ["start", "stop", "start"]);
});

test("a kick or ban is shown after the call, until the member has read it or joins again", async t => {
    for (const reason of ["kicked", "banned"]) {
        const w = setup(t);
        await w.connect();
        w.sockets[0].end(401, reason);
        await settle();
        const { phase, ended, removal, place: shown } = w.voice.snapshot();
        assert.deepEqual([phase, ended, removal, shown, w.live()], ["idle", "session", reason, place, 0]);
        // The view finds out too, and does not take the message away.
        w.voice.signedOut(() => true);
        assert.equal(w.voice.snapshot().removal, reason);
        await w.join();
        assert.deepEqual([w.voice.snapshot().removal, w.voice.snapshot().ended], [undefined, undefined]);
        mock.timers.reset();
    }
});

test("the end of a sign-in ends only its own running call, with the reason if there is one", async t => {
    for (const why of ["kicked", undefined]) {
        const w = setup(t);
        await w.connect();
        w.voice.signedOut(call => call.address === "other", why);
        assert.equal(w.live(), 1);
        w.voice.signedOut(call => call.address === place.address, why);
        const { phase, ended, removal, place: shown } = w.voice.snapshot();
        assert.deepEqual([w.live(), phase, ended, removal, !!shown], [0, "idle", why && "session", why, !!why]);
        mock.timers.reset();
    }
});

test("only the view, community or account of the call ends it", async t => {
    for (const field of ["visit", "address", "accountId"]) {
        const w = setup(t);
        await w.connect();
        w.voice.leaveIf(call => call[field] === "other");
        assert.equal(w.live(), 1);
        w.voice.leaveIf(call => call[field] === place[field]);
        assert.equal(w.live(), 0);
        mock.timers.reset();
    }
});

test("a call that the main process ended is over without another try", async t => {
    const w = setup(t);
    await w.connect();
    w.lines.get("key-1").stop();
    await settle();
    assert.equal(w.live(), 0);
    const { phase, ended, place: left } = w.voice.snapshot();
    assert.deepEqual([phase, ended, left], ["idle", undefined, undefined]);
    mock.timers.tick(60_000);
    await settle();
    assert.equal(w.sockets.length, 1);
});

test("a refused sign-in ends the call, and a lost socket resumes it with the same microphone", async t => {
    const w = setup(t);
    await w.connect();
    w.sockets[0].give("answer", { sdp: "v=0\r\n" });
    await settle();
    w.sockets[0].end();
    await settle();
    assert.equal(w.live(), 1);
    mock.timers.tick(1);
    await settle();
    assert.equal(w.sockets.length, 2);
    const [{ resume, takeover }] = w.sockets[1].sent;
    assert.deepEqual([resume, takeover], [resumeToken, false]);
    assert.equal(w.names().filter(name => name === "capture").length, 1);
    w.sockets[1].end(401);
    await settle();
    assert.deepEqual([w.voice.snapshot().ended, w.live()], ["session", 0]);
    assert.equal(w.names().at(-1), "voiceStop");
});

test("an offer with the member's own address never reaches the host, and is not tried again", async t => {
    const w = setup(t, { peer: { createOffer: async () => ({ type: "offer", sdp: "v=0\r\na=candidate:1 1 udp 2113937151 192.168.1.2 53 typ host\r\n" }) } });
    await w.connect();
    assert.deepEqual(w.sockets[0].sent.map(({ type }) => type), ["join"]);
    assert.deepEqual([w.voice.snapshot().ended, w.voice.snapshot().phase, w.live()], ["protocol", "idle", 0]);
});

test("the state for the screens has no secret of the call", async t => {
    const denied = setup(t, { capture: () => { throw new DOMException("a=ice-pwd:secret", "NotAllowedError"); } });
    await denied.join();
    assert.deepEqual([denied.voice.snapshot().ended, denied.voice.snapshot().error], ["microphone", "NotAllowedError"]);
    mock.timers.reset();
    const w = setup(t, { peer: { setRemoteDescription: async () => { throw new TypeError("Failed to parse: a=ice-pwd:secret"); } } });
    const states = [];
    w.voice.subscribe(() => states.push(w.voice.snapshot()));
    await w.connect();
    w.sockets[0].give("answer", { sdp: "v=0\r\n" });
    await settle();
    assert.equal(w.voice.snapshot().error, "TypeError");
    const seen = JSON.stringify(states);
    for (const secret of ["secret", resumeToken, turn.credential, turn.username, "v=0"]) assert.ok(!seen.includes(secret), secret);
});

// The host is gone: every socket ends at once, until `wait` milliseconds have passed.
async function hostGone(w, wait) {
    w.sockets.at(-1).give("closed", { reason: "unavailable" });
    for (let waited = 0; waited < wait; waited += 500) {
        await settle();
        const { length } = w.sockets;
        mock.timers.tick(500);
        await settle();
        if (w.sockets.length > length) w.sockets.at(-1).end();
    }
    await settle();
}

test("a lost call comes back without a click, as the same call, and opens the microphone only with the new seat", async t => {
    const w = setup(t);
    await w.connect();
    w.sockets[0].give("answer", { sdp: "v=0\r\n" });
    await settle();
    w.peer.become("connected");
    w.clicked = false;
    await hostGone(w, 20_000);
    assert.equal(w.live(), 0);
    assert.deepEqual([w.voice.snapshot().returning, w.voice.snapshot().place], [true, place]);
    const { length } = w.sockets;
    while (w.sockets.length === length) { mock.timers.tick(500); await settle(); }
    assert.equal(w.live(), 0, "before the host has agreed");
    const { channel_id: channel, takeover, resume } = w.sockets.at(-1).sent[0];
    assert.deepEqual([channel, takeover, resume], ["lounge", false, false]);
    w.sockets.at(-1).give("ready", { expires_in_ms: 60_000, resumed: false, resume_token: resumeToken, turn });
    await settle();
    assert.equal(w.live(), 1);
    assert.equal(w.names().filter(name => name === "voiceStart").length, 1);
});

test("the right to share follows the community, and only for the call's own place", async t => {
    const w = setup(t);
    w.voice.setCanStream(() => true);
    assert.equal(w.voice.snapshot().place, undefined);
    await w.connect();
    let told = 0;
    w.voice.subscribe(() => { told += 1; });
    w.voice.setCanStream(({ address }) => address === place.address || undefined);
    assert.deepEqual([w.voice.snapshot().place, told], [{ ...place, canStream: true }, 1]);
    w.voice.setCanStream(() => true);
    w.voice.setCanStream(() => undefined);
    assert.equal(told, 1);
    w.voice.setCanStream(() => false);
    assert.equal(w.voice.snapshot().place.canStream, false);
});

for (const [what, end, after] of [
    ["signing out", w => w.voice.signedOut(() => true), ["idle", undefined]],
    ["a kick that another request hears of", w => w.voice.signedOut(() => true, "kicked"), ["idle", "session"]],
    ["a host without voice", w => w.voice.leaveIf(() => true), ["idle", undefined]]
]) {
    test(`${what} ends a call that is coming back at once`, async t => {
        const w = setup(t);
        await w.connect();
        await hostGone(w, 10_000);
        assert.notEqual(w.voice.snapshot().phase, "idle");
        end(w);
        assert.deepEqual([w.voice.snapshot().phase, w.voice.snapshot().ended], after);
        await settle();
        assert.equal(w.names().at(-1), "voiceStop");
        const { length } = w.sockets;
        mock.timers.tick(400_000);
        await settle();
        assert.equal(w.sockets.length, length);
        assert.equal(w.live(), 0);
    });
}
