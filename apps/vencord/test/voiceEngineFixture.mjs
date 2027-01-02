// A voice call with everything outside the engine replaced. Frames in both directions go through the real decoder.
import { mock } from "node:test";
import assert from "node:assert/strict";
import { parseVoiceSignalJson, parseVoiceSignalV2Json } from "../plugin/voiceSignal.ts";
import { createVoiceEngine } from "../plugin/voiceEngine.ts";

export const ME = "m_" + "a".repeat(42) + "A", BO = "m_" + "b".repeat(42) + "A", CY = "m_" + "c".repeat(42) + "A";
export const turn = { urls: ["turn:turn.example.org:3478?transport=udp"], username: "1798300000:label", credential: "c2FtcGxlLWNyZWRlbnRpYWw=", expires_in_ms: 1 };
export const person = (member, slot, more) => ({ member, muted: false, deafened: false, slot, ...more });

export class Track extends EventTarget {
    enabled = true;
    readyState = "live";
    stop() { this.readyState = "ended"; }
}

export class Peer {
    connectionState = "new";
    transceivers = [];
    offers = [];
    configurations = [];
    constructor(configuration) { this.configurations.push(configuration); }
    addTransceiver(track, options) {
        const transceiver = { track, options, receiver: { track: new Track() }, sender: { replaceTrack: async next => { await this.replacing?.(next, transceiver); transceiver.track = next; } } };
        this.transceivers.push(transceiver);
        return transceiver;
    }
    getTransceivers() { return this.transceivers; }
    setConfiguration(configuration) { this.configurations.push(configuration); }
    async createOffer(options) { this.offers.push(options); return { type: "offer", sdp: "v=0\r\n" }; }
    async setLocalDescription() { this.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 1 10.0.0.1 9 typ relay", sdpMid: "0", sdpMLineIndex: 0 } }); }
    async setRemoteDescription(answer) { this.answer = answer; }
    added = [];
    async addIceCandidate(candidate) {
        assert.ok(this.answer, "A candidate needs the answer first");
        this.added.push(candidate);
    }
    close() { this.connectionState = "closed"; }
    become(state) { this.connectionState = state; this.onconnectionstatechange?.(); }
}

export const resumeToken = "r".repeat(42) + "A";
export const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

export function setup(t, { capture, replaceTrack, sendFails, changed, random = () => 0, version = 1 } = {}) {
    const parse = version === 2 ? parseVoiceSignalV2Json : parseVoiceSignalJson;
    mock.timers.enable({ apis: ["setTimeout"] });
    let now = 0;
    const none = version === 2 ? { camera: false, screen: false } : {};
    const world = { wires: [], peers: [], streams: [], playbacks: [], states: [], captures: 0 };
    const engine = world.engine = createVoiceEngine({
        decode: (text, seq) => parse(text, "gateway", seq),
        connect(handlers) {
            const wire = {
                sent: [], closed: false, received: 0,
                send(text) {
                    if (sendFails?.(JSON.parse(text))) throw new Error("the socket is gone");
                    wire.sent.push(parse(text, "client", wire.sent.length + 1));
                },
                close() { wire.closed = true; },
                give(type, fields) { handlers.message(JSON.stringify({ version, seq: wire.received += 1, type, ...fields })); },
                ready(fields) { wire.give("ready", { expires_in_ms: 60_000, resumed: false, resume_token: resumeToken, turn, ...fields }); },
                raw: handlers.message,
                drop: handlers.close,
                types: () => wire.sent.map(signal => signal.type)
            };
            world.wires.push(wire);
            return wire;
        },
        async capture() {
            world.captures += 1;
            await capture?.(world.captures);
            const track = new Track();
            const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
            world.streams.push(track);
            return stream;
        },
        play() {
            const playback = { silent: true, stopped: false, setSilent(value) { playback.silent = value; }, stop() { playback.stopped = true; } };
            world.playbacks.push(playback);
            return playback;
        },
        peer(configuration) {
            const peer = new Peer(configuration);
            peer.replacing = replaceTrack;
            world.peers.push(peer);
            return peer;
        },
        now: () => now,
        random
    }, snapshot => {
        world.states.push(snapshot);
        changed?.(snapshot, world);
    });
    world.wait = async ms => { now += ms; mock.timers.tick(ms); await settle(); };
    world.wire = () => world.wires.at(-1);
    world.peer = () => world.peers.at(-1);
    world.mic = () => world.streams.at(-1);
    world.state = () => engine.snapshot();
    world.join = async (seat = "publish") => {
        void engine.join("lounge", seat, version);
        await settle();
    };
    world.connect = async seat => {
        await world.join(seat);
        world.wire().ready();
        await settle();
        world.wire().give("answer", { sdp: "v=0\r\n" });
        await settle();
        world.wire().give("participants", { set: [person(ME, null, none), person(BO, 0, none)], left: [] });
        world.peer().become("connected");
        await settle();
    };
    // Nothing of the call may be left, whatever ended it.
    world.silent = () => {
        assert.deepEqual(world.streams.map(track => track.readyState).filter(state => state === "live"), []);
        assert.ok(world.peers.every(peer => peer.connectionState === "closed"));
        assert.ok(world.playbacks.every(playback => playback.stopped));
        assert.equal(world.state().microphone, false);
    };
    t.after(() => { engine.leave(); mock.timers.reset(); });
    return world;
}
