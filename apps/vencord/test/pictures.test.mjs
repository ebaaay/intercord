// Cameras and screens of a call, with the real engine, the real register of tracks and the real checks of the main process.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { setImmediate } from "node:timers/promises";

import { createMediaCapture } from "../plugin/mediaCapture.ts";
import { createPictures } from "../plugin/pictures.ts";
import { createVoiceLine } from "../plugin/voiceBridge.ts";
import { parseVoiceSignalV2Json } from "../plugin/voiceSignal.ts";
import { BO, CY, ME, Peer, person, resumeToken, Track, turn } from "./voiceEngineFixture.mjs";

const settle = async () => { for (let i = 0; i < 12; i += 1) await setImmediate(); };
const urls = ["turn:turn.example.org:3478?transport=udp", "turn:turn.example.org:3478?transport=tcp", "turns:turn.example.org:5349?transport=tcp"];

function setup(t, { clicked = true, pictures = true } = {}) {
    mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0, keys = 0;
    const listeners = new Set(), lines = new Map();
    const w = { asked: [], tracks: [], sockets: [], peers: [], clicked, relay: urls[0] };
    const call = { phase: "connected", channelId: "lounge", pictures, participants: new Map([[ME, person(ME, null)], [BO, person(BO, 0)], [CY, person(CY, 1)]]) };
    w.key = "call";
    const voice = {
        subscribe(run) { listeners.add(run); return () => listeners.delete(run); }, snapshot: () => call,
        callKey: () => call.phase === "idle" ? undefined : w.key, relayUrl: async () => w.relay
    };
    w.call = (next, key = w.key) => { Object.assign(call, next); w.key = key; for (const run of [...listeners]) run(); };
    // Who shows what, as the host says it to the call.
    w.show = shown => w.call({ participants: new Map([ME, BO, CY].map((member, index) => [member, { ...person(member, index ? index - 1 : null), camera: shown.camera === member, screen: shown.screen === member }])) });
    const open = handlers => {
        const socket = { sent: [], seq: 0, open: true, drop: handlers.close, give: (type, fields) => handlers.message(JSON.stringify({ version: 2, seq: socket.seq += 1, type, ...fields })) };
        w.sockets.push(socket);
        return { send: text => socket.sent.push(JSON.parse(text)), close() { socket.open = false; } };
    };
    const native = {
        async voicePicture(of, key, source, seat) {
            if (of !== "call" || w.refuses) throw new Error("No call here");
            lines.set(key, createVoiceLine("lounge", seat, open, async given => given, 2, source));
        },
        async voiceConnect(key) { lines.get(key)?.connect(); },
        async voiceNext(key) { return lines.get(key)?.next() ?? { frames: [], closed: true, over: true }; },
        async voiceSend(key, text) { lines.get(key)?.send(text); },
        async voiceDisconnect(key) { lines.get(key)?.disconnect(); },
        async voiceStop(key) { lines.get(key)?.stop(); lines.delete(key); }
    };
    const device = source => ({
        open: () => { w.asked.push(source); return new Promise((resolve, reject) => { w.allow = async () => { const track = new Track(); track.source = source; w.tracks.push(track); resolve({ getTracks: () => [track], getVideoTracks: () => [track] }); await settle(); return track; }; w.refuse = name => { reject(new DOMException("no", name)); return settle(); }; }); },
        prepare: async () => {}
    });
    w.pictures = createPictures({
        voice, native, capture: createMediaCapture({ camera: device("camera"), screen: device("screen") }),
        decode: (text, seq) => parseVoiceSignalV2Json(text, "gateway", seq),
        send(peer, source, track, quality) { peer.sends = [source, track]; peer.quality = [quality]; return next => peer.quality.push(next); }, receive(peer) { return peer.watches = new Track(); },
        peer(configuration) { const peer = new Peer(configuration); w.peers.push(peer); return peer; },
        now: () => now, random: () => 0, newKey: () => "picture-" + (keys += 1), clicked: () => w.clicked
    });
    w.wait = async ms => { now += ms; mock.timers.tick(ms); await settle(); };
    w.state = () => w.pictures.snapshot();
    w.phases = () => ["shared", "watched"].map(kind => Object.fromEntries(Object.entries(w.state()[kind]).filter(([, entry]) => entry).map(([source, entry]) => [source, entry.phase])));
    w.live = () => w.tracks.filter(({ readyState }) => readyState === "live").map(({ source }) => source);
    // The host and the SFU take it.
    w.accept = async (socket = w.sockets.at(-1)) => {
        socket.give("ready", { expires_in_ms: 60_000, resumed: false, resume_token: resumeToken, turn: { ...turn, urls } });
        await settle();
        socket.give("answer", { sdp: "v=0\r\n" });
        await settle();
        w.peers.at(-1).become("connected");
    };
    w.share = async source => { void w.pictures.share(source); await settle(); const track = await w.allow(); await w.accept(); return { track, socket: w.sockets.at(-1), peer: w.peers.at(-1) }; };
    w.watch = async source => { void w.pictures.watch(source); await settle(); await w.accept(); return { socket: w.sockets.at(-1), peer: w.peers.at(-1) }; };
    // As when the community no longer offers pictures.
    w.endLines = () => { for (const line of lines.values()) line.stop(); };
    w.sent = socket => socket.sent.map(({ type }) => type);
    t.after(() => { w.call({ phase: "idle" }); mock.timers.reset(); });
    return w;
}

test("nothing is asked or received without a click, a call that runs, and a host that has pictures", async t => {
    for (const [options, before] of [[{ clicked: false }], [{ pictures: false }], [{}, w => w.call({ phase: "reconnecting" })], [{}, w => w.call({ phase: "idle" })]]) {
        const w = setup(t, options);
        w.show({ camera: BO, screen: BO });
        before?.(w);
        for (const source of ["camera", "screen"]) for (const act of ["share", ...options.pictures === false ? [] : ["watch"]]) void w.pictures[act](source);
        await settle();
        assert.deepEqual([w.asked, w.sockets, w.phases()], [[], [], [{}, {}]], JSON.stringify(options));
        mock.timers.reset();
    }
});

test("a click opens one kind, and only the track that came goes to the host", async t => {
    const w = setup(t);
    void w.pictures.share("camera");
    void w.pictures.share("camera");
    await settle();
    assert.deepEqual([w.asked, w.phases()[0], w.sockets.length], [["camera"], { camera: "asking" }, 0], "no seat before the permission");
    const track = await w.allow();
    assert.deepEqual(w.phases()[0], { camera: "starting" });
    const [{ channel_id, source, seat, resume, version }] = w.sockets[0].sent;
    assert.deepEqual([channel_id, source, seat, resume, version], ["lounge", "camera", "send", false, 2]);
    await w.accept();
    assert.deepEqual(w.peers[0].sends, ["camera", track]);
    assert.equal(w.state().shared.camera.track, track);
    assert.deepEqual(w.phases()[0], { camera: "live" });

    const screen = await w.share("screen");
    assert.deepEqual([w.asked, w.live()], [["camera", "screen"], ["camera", "screen"]]);
    w.pictures.stopSharing("camera");
    assert.deepEqual(w.live(), ["screen"], "before anything else has run");
    await settle();
    assert.deepEqual([w.sent(w.sockets[0]).at(-1), w.peers[0].connectionState], ["leave", "connected"], "or the voice service would call it lost");
    await w.wait(500);
    assert.equal(w.peers[0].connectionState, "closed");
    assert.deepEqual([w.sent(w.sockets[0]).at(-1), w.sockets[0].open, screen.socket.open, screen.peer.connectionState], ["leave", false, true, "connected"]);
});

test("the quality is chosen before or during a share, and nobody is asked again", async t => {
    const w = setup(t);
    assert.deepEqual(w.state().quality, { camera: 360, screen: 720 });
    w.pictures.setQuality("screen", 480);
    const { socket, peer, track } = await w.share("screen");
    const camera = await w.share("camera");
    w.pictures.setQuality("screen", 720);
    w.pictures.setQuality("screen", 999);
    assert.deepEqual([w.state().quality.screen, peer.quality, camera.peer.quality], [720, [480, 720], [360]]);
    w.pictures.setQuality("screen", 480);
    assert.deepEqual([w.asked, w.sockets.length, w.state().shared.screen.track], [["screen", "camera"], 2, track]);
    // It stays after a lost connection, and for the next share.
    socket.give("closed", { reason: "unavailable" });
    await settle();
    await w.wait(1_000);
    await w.accept();
    assert.deepEqual(w.peers.at(-1).quality, [480]);
    w.pictures.stopSharing("screen");
    w.pictures.setQuality("screen", 720);
    assert.deepEqual(w.peers.at(-1).quality, [480]);
});

test("cancelling, refusing and stopping while asked leave nothing behind", async t => {
    const w = setup(t);
    for (const error of ["NotAllowedError", "AbortError", "NotReadableError"]) {
        void w.pictures.share("screen");
        await settle();
        await w.refuse(error);
        assert.deepEqual([w.phases(), w.state().problem], [[{}, {}], { source: "screen", seat: "send", reason: "capture", error }]);
    }
    void w.pictures.share("screen");
    await settle();
    assert.equal(w.state().problem, undefined, "a new try takes the old words away");
    w.pictures.stopSharing("screen");
    await w.allow();
    assert.deepEqual([w.live(), w.phases(), w.sockets], [[], [{}, {}], []]);
});

test("a double click that turns a picture off does not turn it on again", async t => {
    const w = setup(t);
    for (const source of ["camera", "screen"]) {
        await w.share(source);
        const { length } = w.asked;
        w.pictures.stopSharing(source);
        await w.wait(499);
        void w.pictures.share(source);
        await settle();
        assert.deepEqual([w.asked.length, w.phases()[0], w.live()], [length, {}, []]);
        await w.wait(1);
        void w.pictures.share(source);
        await settle();
        assert.equal(w.asked.length, length + 1);
        w.pictures.stopSharing(source);
    }
});

const ends = {
    "leaving": w => w.call({ phase: "idle" }),
    "another call": w => w.call({ phase: "joining" }, "next"),
    "another call at once": w => w.call({ phase: "connected" }, "next"),
    "a call that is lost": w => w.call({ phase: "waiting" })
};
for (const [name, end] of Object.entries(ends)) {
    test(name + " ends every picture, and the one that is still asked for", async t => {
        const w = setup(t);
        w.show({ camera: BO });
        const camera = await w.share("camera"), watched = await w.watch("camera");
        void w.pictures.share("screen");
        await settle();
        end(w);
        assert.deepEqual([w.live(), w.phases()], [[], [{}, {}]]);
        assert.equal(watched.peer.connectionState, "closed");
        await w.allow();
        await w.wait(500);
        assert.equal(camera.peer.connectionState, "closed");
        assert.deepEqual(w.live(), [], "the permission came late");
        for (const { socket } of [camera, watched]) assert.deepEqual([w.sent(socket).at(-1), socket.open], ["leave", false]);
        await w.wait(60_000);
        assert.equal(w.sockets.length, 2);
        assert.equal(w.state().problem?.reason, name === "a call that is lost" ? "call" : undefined);
    });
}

test("a window that is closed and a stop from the system end that picture only", async t => {
    const w = setup(t), camera = await w.share("camera"), screen = await w.share("screen");
    screen.track.stop();
    screen.track.dispatchEvent(new Event("ended"));
    await settle();
    assert.deepEqual([w.phases()[0], w.sent(screen.socket).at(-1), w.state().problem], [{ camera: "live" }, "leave", undefined]);
    camera.track.stop();
    camera.track.dispatchEvent(new Event("ended"));
    assert.deepEqual([w.phases()[0], w.state().problem.reason], [{}, "gone"]);
});

test("when the host says no, the camera closes at once and the member reads why", async t => {
    for (const reason of ["denied", "authority", "full", "replaced", "session", "protocol"]) {
        const w = setup(t), { socket } = await w.share("camera");
        socket.give("closed", { reason });
        await settle();
        assert.deepEqual([w.live(), w.phases()[0], w.state().problem], [[], {}, { source: "camera", seat: "send", reason }]);
        await w.wait(60_000);
        assert.equal(w.sockets.length, 1, reason);
        w.pictures.dismiss();
        assert.equal(w.state().problem, undefined);
        mock.timers.reset();
    }
    const w = setup(t);
    w.refuses = true;
    void w.pictures.share("camera");
    await settle();
    await w.allow();
    assert.deepEqual([w.live(), w.state().problem.reason], [[], "unsupported"]);
});

test("a picture that the host or the main process ends without a reason is explained too", async t => {
    for (const end of [({ give }) => give("closed", { reason: "leave" }), ({ give }) => give("closed", { reason: "lost" }), (_, w) => w.endLines()]) {
        const w = setup(t);
        w.show({});
        const { socket } = await w.share("camera");
        end(socket, w);
        await settle();
        assert.deepEqual([w.live(), w.phases()[0], w.state().problem], [[], {}, { source: "camera", seat: "send", reason: "unavailable" }]);
        // Leaving says nothing more about it.
        w.call({ phase: "idle" });
        assert.equal(w.state().problem, undefined);
        mock.timers.reset();
    }
});

test("a lost picture comes back for half a minute with the same track, and then it ends", async t => {
    const w = setup(t), { track, socket } = await w.share("screen");
    socket.give("closed", { reason: "unavailable" });
    await settle();
    assert.deepEqual([w.live(), w.phases()[0]], [["screen"], { screen: "reconnecting" }]);
    await w.wait(1_000);
    await w.accept();
    assert.deepEqual([w.sockets.length, w.peers.at(-1).sends[1], w.asked], [2, track, ["screen"]], "nobody is asked again");
    assert.equal(w.sockets[1].sent[0].takeover, false);
    for (let tries = 0; tries < 40 && w.phases()[0].screen; tries += 1) {
        if (w.sockets.at(-1).open) w.sockets.at(-1).drop(503);
        await settle();
        await w.wait(1_000);
    }
    assert.deepEqual([w.live(), w.phases()[0], w.state().problem.reason], [[], {}, "unavailable"]);
});

test("a computer that slept for two minutes does not open the camera's connection again", async t => {
    const w = setup(t), { socket } = await w.share("camera"), now = Date.now;
    t.after(() => { Date.now = now; });
    // The other clock stands still in a sleep.
    Date.now = () => now() + 120_000;
    socket.drop();
    await settle();
    assert.deepEqual([w.live(), w.phases()[0], w.state().problem?.reason], [[], {}, "unavailable"]);
    await w.wait(60_000);
    assert.equal(w.sockets.length, 1);
});

test("a lost socket resumes the same seat, also long after the host confirmed it", async t => {
    const w = setup(t), { socket, peer } = await w.share("screen");
    await w.wait(29_000);
    socket.give("ready", { expires_in_ms: 60_000, resumed: true, resume_token: resumeToken, turn: { ...turn, urls } });
    await settle();
    // The next renewal is not due yet.
    await w.wait(29_900);
    await w.wait(5_000);
    socket.drop();
    await settle();
    await w.wait(1);
    assert.deepEqual([w.phases()[0], w.live(), peer.connectionState], [{ screen: "reconnecting" }, ["screen"], "connected"]);
    assert.equal(w.sockets[1].sent[0].resume, resumeToken);
    w.sockets[1].give("ready", { expires_in_ms: 60_000, resumed: true, resume_token: resumeToken, turn: { ...turn, urls } });
    await settle();
    assert.deepEqual([w.phases()[0], w.peers.length], [{ screen: "live" }, 1], "the picture never stopped");
});

test("watching takes a click, and ends when the picture or the member changes", async t => {
    const w = setup(t);
    await w.pictures.watch("screen");
    assert.equal(w.sockets.length, 0, "nobody shows one");
    w.show({ screen: BO, camera: CY });
    await settle();
    assert.equal(w.sockets.length, 0, "no click yet");
    const { socket, peer } = await w.watch("screen");
    assert.deepEqual([socket.sent[0].source, socket.sent[0].seat], ["screen", "watch"]);
    assert.deepEqual([w.state().watched.screen.track, w.state().watched.screen.member, w.asked], [peer.watches, BO, []]);
    w.show({});
    assert.deepEqual(w.phases()[1], { screen: "live" }, "the host is about to say why");
    w.show({ screen: CY });
    assert.deepEqual([w.phases()[1], peer.connectionState], [{}, "closed"], "nobody gets a picture that they did not ask for");
    await w.wait(1_000);
    assert.equal(w.sockets.length, 1);
});

test("a viewer comes back to the same member's picture, but not to another one or much later", async t => {
    const w = setup(t);
    w.show({ screen: BO });
    await w.watch("screen");
    w.sockets[0].give("closed", { reason: "lost" });
    await settle();
    assert.deepEqual([w.phases()[1], w.state().problem], [{}, undefined]);
    w.show({});
    w.show({ screen: CY });
    await settle();
    assert.equal(w.sockets.length, 1);
    w.show({ screen: BO });
    await settle();
    assert.equal(w.sockets.length, 2, "the same again");
    await w.accept();

    // After the member's own lost call, whenever it is back.
    w.call({ phase: "waiting", participants: new Map() });
    await w.wait(200_000);
    w.call({ phase: "connected" });
    assert.equal(w.sockets.length, 2);
    w.show({ screen: BO });
    await settle();
    assert.equal(w.sockets.length, 3);
    await w.accept();

    w.show({});
    w.sockets[2].give("closed", { reason: "lost" });
    await settle();
    await w.wait(46_000);
    w.show({ screen: BO });
    await settle();
    assert.equal(w.sockets.length, 3, "too late");
    await w.watch("screen");
    w.pictures.stopWatching("screen");
    w.show({});
    w.show({ screen: BO });
    await settle();
    assert.equal(w.sockets.length, 4, "stopped by the member");
});

test("after a picture that was stopped the viewer clicks again", async t => {
    const w = setup(t);
    w.show({ screen: BO });
    await w.watch("screen");
    w.show({});
    w.sockets[0].give("closed", { reason: "leave" });
    await settle();
    w.show({ screen: BO });
    await w.wait(5_000);
    assert.deepEqual([w.sockets.length, w.phases()[1], w.state().problem], [1, {}, undefined]);
    await w.watch("screen");
    assert.equal(w.phases()[1].screen, "live");
});

test("a lost picture that is back before the host says so is not asked for in a loop", async t => {
    const w = setup(t);
    w.show({ screen: BO });
    await w.watch("screen");
    w.sockets[0].give("closed", { reason: "lost" });
    await settle();
    assert.equal(w.sockets.length, 1);
    await w.wait(1_000);
    assert.equal(w.sockets.length, 2);
    w.sockets[1].give("closed", { reason: "lost" });
    await settle();
    await w.wait(999);
    assert.equal(w.sockets.length, 2);
});

test("a full picture says so to the viewer", async t => {
    const w = setup(t);
    w.show({ screen: BO });
    void w.pictures.watch("screen");
    await settle();
    w.sockets[0].give("closed", { reason: "full" });
    await settle();
    assert.deepEqual([w.phases()[1], w.state().problem], [{}, { source: "screen", seat: "watch", reason: "full" }]);
});

test("a picture takes one relay, the one of the call", async t => {
    for (const [relay, expected] of [[urls[1], urls[1]], ["turn:other.example.org:1?transport=udp", urls[0]], [undefined, urls[0]]]) {
        const w = setup(t);
        w.relay = relay;
        await w.share("camera");
        assert.deepEqual(w.peers[0].configurations[0].iceServers[0].urls, [expected]);
        assert.equal(w.peers[0].configurations[0].iceTransportPolicy, "relay");
        mock.timers.reset();
    }
});
