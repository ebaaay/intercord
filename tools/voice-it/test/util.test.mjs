import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readJson, strangeReadings } from "../lib/util.mjs";

const fakeChild = () => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });

test("output that arrives after the exit is still read", async () => {
    const child = fakeChild();
    const answer = readJson(child, "probe");
    child.emit("exit", 0);
    child.stdout.emit("data", "{\"udp\":");
    child.stdout.emit("data", "false}");
    child.emit("close", 0);
    assert.deepEqual(await answer, { udp: false });
});

test("missing output, a failure and a program that cannot start reject", async () => {
    const outcomes = [
        [child => child.emit("close", 0), /probe failed: Unexpected end of JSON input/],
        [child => { child.stderr.emit("data", "x\nError: no route\n"); child.emit("close", 1); }, /probe failed: Error: no route/],
        [child => child.emit("close", null), /probe failed: exit code null/],
        [child => child.emit("error", new Error("spawn ENOENT")), /ENOENT/]
    ];
    for (const [happen, reason] of outcomes) {
        const child = fakeChild();
        const answer = readJson(child, "probe");
        happen(child);
        await assert.rejects(answer, reason);
    }
});

test("a slot with another voice than its name is found, and the start of a tone is not", () => {
    const tones = new Map([["a", 440], ["b", 880], ["muted", 660]]);
    const judged = played => strangeReadings(played, tones, [440, 880]);
    const reading = (at, hz, holder = "a", slot = 4) => ({ at, hz, holder, slot });
    const clean = [reading(0, 440), reading(50, 445)];
    assert.deepEqual(judged(clean), { starts: [], wrong: undefined });
    for (const hz of [0, 400, 660]) {
        const { starts, wrong } = judged([reading(0, hz), reading(50, 880, "b", 5), reading(60, 440)]);
        assert.equal(wrong, undefined);
        assert.deepEqual(starts.map(start => start.hz), [hz]);
    }
    assert.equal(judged([reading(0, 0), reading(50, 400), reading(100, 440)]).starts.length, 2);
    for (const played of [
        [reading(0, 880), reading(50, 440)], [reading(0, 0)], [reading(0, 660), reading(50, 880), reading(100, 440)], [reading(0, 0), reading(150, 0), reading(300, 440)], [reading(0, 0), reading(300, 440)],
        [reading(0, 0), reading(50, 880, "b")], [reading(0, 0, null), reading(50, 440)], [reading(0, 440, "nobody"), reading(50, 440)]
    ]) assert.equal(judged(played).wrong, played[0], JSON.stringify(played));
    const late = [...clean, reading(100, 880)];
    assert.equal(judged(late).wrong, late[2]);
});
