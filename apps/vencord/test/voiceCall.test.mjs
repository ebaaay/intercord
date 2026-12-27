import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { createVoiceCall } = await import("../plugin/voiceCall.ts");
hooks.deregister();

const settle = async () => { for (let i = 0; i < 20; i += 1) await setImmediate(); };
const place = { address: "play.example/retro", communityId: "retro", community: "Retro Games", channelId: "lounge", channel: "Lounge", memberId: "m_me" };

class Track extends EventTarget {
    enabled = true;
    readyState = "live";
    stop() { this.readyState = "ended"; }
}

// The main process, with one bridge per call as in native.ts.
function setup(t, options = {}) {
    const world = { log: [], tracks: [], discord: false, keys: 0, waiting: undefined, changes: 0 };
    const answer = news => { const resolve = world.waiting; world.waiting = undefined; resolve?.(news); };
    const native = {
        async voiceStart(visit, key) { world.log.push(["start", visit, key]); if (options.refuse) throw new Error("No member session"); },
        async voiceConnect(key) { world.log.push(["connect", key]); if (options.refuse) throw new Error("No voice call"); },
        voiceNext: () => new Promise(resolve => { world.waiting = resolve; }),
        async voiceSend(key, text) { world.log.push(["send", key, JSON.parse(text).type]); },
        async voiceDisconnect(key) { world.log.push(["disconnect", key]); answer({ frames: [], closed: true }); },
        async voiceStop(key) { world.log.push(["stop", key]); answer({ frames: [], closed: true }); }
    };
    world.give = async (...frames) => {
        answer({ frames: frames.map(frame => JSON.stringify(frame)) });
        await settle();
    };
    world.drop = async status => { answer({ frames: [], closed: true, status }); await settle(); };
    world.call = createVoiceCall({
        native, key: () => "call-" + (world.keys += 1), discordCall: () => world.discord,
        decode: text => JSON.parse(text),
        async capture() {
            const track = new Track();
            world.tracks.push(track);
            return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
        play: () => ({ setSilent() {}, stop() {} }),
        peer: () => { throw new Error("no media in this test"); },
        now: () => performance.now(), random: () => 0
    });
    world.call.subscribe(() => { world.changes += 1; });
    world.live = () => world.tracks.filter(track => track.readyState === "live").length;
    world.names = () => world.log.map(([name, , type]) => name === "send" ? type : name);
    t.after(() => world.call.leave());
    return world;
}

test("a click starts the call for the open view, and views only see its state", async t => {
    const world = setup(t);
    assert.equal(world.call.snapshot().phase, "idle");
    assert.equal(world.call.join(place, "visit-1", "publish"), true);
    await settle();
    assert.deepEqual(world.log, [["start", "visit-1", "call-1"], ["connect", "call-1"], ["send", "call-1", "join"]]);
    const state = world.call.snapshot();
    assert.deepEqual([state.phase, state.microphone, state.place], ["joining", true, place]);
    assert.ok(world.changes > 0);
    assert.equal(world.call.snapshot(), state, "The same object until something changes, for useSyncExternalStore");
});

test("a call in Discord keeps this one from starting and ends a running one", async t => {
    const world = setup(t);
    world.discord = true;
    assert.equal(world.call.join(place, "visit-1", "publish"), false);
    await settle();
    assert.deepEqual([world.log, world.tracks], [[], []]);
    world.discord = false;
    world.call.join(place, "visit-1", "publish");
    await settle();
    world.call.discordCallStarted();
    assert.equal(world.live(), 0, "The microphone must stop before anything else happens");
    const state = world.call.snapshot();
    assert.deepEqual([state.phase, state.ended, state.place], ["idle", "discord", place]);
    await settle();
    assert.equal(world.names().at(-1), "stop");
    world.call.dismiss();
    assert.deepEqual([world.call.snapshot().ended, world.call.snapshot().place], [undefined, undefined]);
});

test("the call stays in the main process between two tries and ends there after leaving", async t => {
    const world = setup(t);
    world.call.join(place, "visit-1", "publish");
    await settle();
    await world.give({ type: "ready", expires_in_ms: 60_000, resumed: false, turn: {} });
    // Without media in this test the engine waits for another try. The call itself goes on.
    assert.equal(world.call.snapshot().phase, "waiting");
    assert.equal(world.names().includes("stop"), false);
    world.call.leave();
    assert.equal(world.live(), 0);
    await settle();
    assert.deepEqual(world.names(), ["start", "connect", "join", "disconnect", "stop"]);
    assert.equal(world.call.snapshot().place, undefined);
});

test("another channel ends the first call before the next one starts", async t => {
    const world = setup(t);
    world.call.join(place, "visit-1", "publish");
    await settle();
    world.call.join({ ...place, channelId: "games", channel: "Games" }, "visit-1", "listen");
    await settle();

    assert.deepEqual(world.names(), ["start", "connect", "join", "disconnect", "stop", "start", "connect", "join"]);
    assert.equal(world.live(), 0);
    assert.equal(world.call.snapshot().place.channel, "Games");
});

test("a session that is gone ends the call and says so", async t => {
    const world = setup(t);
    world.call.join(place, "visit-1", "publish");
    await settle();
    await world.drop(401);
    assert.deepEqual([world.call.snapshot().phase, world.call.snapshot().ended], ["idle", "session"]);
    assert.equal(world.live(), 0);
});

test("a call that the main process refuses keeps no microphone", async t => {
    const world = setup(t, { refuse: true });
    world.call.join(place, "visit-1", "publish");
    await settle();
    assert.equal(world.live(), 0);
    assert.equal(world.call.snapshot().phase, "waiting");
});

test("unmuting while deafened also undeafens, as in Discord", t => {
    const { call } = setup(t);
    const flags = () => [call.snapshot().muted, call.snapshot().deafened];
    call.toggleMute();
    assert.deepEqual(flags(), [true, false]);
    call.toggleDeafen();
    assert.deepEqual(flags(), [true, true]);
    call.toggleDeafen();
    assert.deepEqual(flags(), [true, false]);
    call.toggleDeafen();
    call.toggleMute();
    assert.deepEqual(flags(), [false, false]);
});

test("only losing this community's voice ends the call", async t => {
    const world = setup(t);
    world.call.join(place, "visit-1", "publish");
    await settle();
    world.call.lost("other");
    assert.equal(world.live(), 1);
    world.call.lost("retro");
    assert.equal(world.live(), 0);
    assert.equal(world.call.snapshot().ended, "denied");
});
