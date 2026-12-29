import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceEngine } from "../plugin/voiceEngine.ts";

test("the dormant engine stops every acquired track before closing the socket", async () => {
    const stopped = [];
    const tracks = [0, 1].map(index => Object.assign(new EventTarget(), { enabled: true, stop: () => stopped.push(index) }));
    const stream = { getTracks: () => tracks, getAudioTracks: () => tracks };
    const engine = createVoiceEngine({
        capture: async () => stream,
        connect: () => ({ send() {}, close: () => stopped.push("socket") })
    }, () => {});
    assert.deepEqual(stopped, []);
    try {
        await engine.join("voice", "publish");
    } finally {
        engine.leave();
    }
    assert.deepEqual(stopped, [0, 1, "socket"]);
    assert.equal(engine.snapshot().phase, "idle");
});

for (const first of ["listen", "publish"]) {
    for (const leaving of [false, true]) {
        test(`${first} followed by ${leaving ? "leave" : "another seat"} owns its own join deadline`, async t => {
            t.mock.timers.enable({ apis: ["setTimeout"] });
            const capture = Promise.withResolvers();
            const wires = [];
            let stopped = 0;
            const track = Object.assign(new EventTarget(), { stop: () => { stopped += 1; } });
            const engine = createVoiceEngine({
                capture: () => capture.promise,
                random: () => 0,
                connect: () => ({ send: text => wires.push(JSON.parse(text).seat), close() {} })
            }, () => {});
            t.after(() => engine.leave());
            const abandoned = engine.join("first", first);
            const second = first === "listen" ? "publish" : "listen";
            const current = leaving ? engine.leave() : engine.join("second", second);
            await Promise.resolve();
            if (second === "publish" || leaving) t.mock.timers.tick(10_000);
            capture.resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
            await Promise.all([abandoned, current]);
            assert.deepEqual(wires, leaving ? [] : [second]);
            assert.equal(engine.snapshot().phase, leaving ? "idle" : "joining");
            assert.equal(engine.snapshot().ended, undefined);
            assert.equal(stopped, first === "publish" ? 1 : 0);
        });
    }
}

test("leaving from a queued capture notification never opens a socket", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const track = Object.assign(new EventTarget(), { readyState: "live", stop() { this.readyState = "ended"; } });
    let opened = 0;
    const engine = createVoiceEngine({
        capture: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
        random: () => 0,
        connect: () => { opened += 1; return { close() {} }; }
    }, ({ microphone }) => { if (microphone) queueMicrotask(() => engine.leave()); });
    await engine.join("voice", "publish");
    t.mock.timers.tick(10_000);
    assert.equal(opened, 0);
    assert.equal(engine.snapshot().ended, undefined);
    assert.equal(track.readyState, "ended");
});
