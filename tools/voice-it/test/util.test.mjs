import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { readJson } from "../lib/util.mjs";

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
