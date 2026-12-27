import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { native, address, alice, aliceVisit, origin, id, base, fixture } from "./desktopFixture.mjs";

const body = (retryAfterMs, reason = "slowmode") => ({ error: "Too Many Requests", retryAfterMs, reason });

async function signedIn(t, options) {
    const state = fixture(t, options);
    const event = { sender: new EventEmitter() };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    for (let i = 0; i < 40; i++) await setImmediate();
    await native.join(event, aliceVisit, origin, id);
    for (let i = 0; i < 40; i++) await setImmediate();
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
    await native.community(event, address, aliceVisit);
    return { state, event };
}

test("the desktop bridge returns the host's wait as data and keeps the session", async t => {
    let answer = [429, body(4_321)];
    const { state, event } = await signedIn(t, { forum: true, refuse: () => answer, attachment: () => answer });
    const post = { nonce: "n", title: "T", tags: [], content: "c" };
    const file = { nonce: "n", data: "aGVsbG8=", filename: "a.txt", contentType: "text/plain" };
    const writes = [
        () => native.attachmentUpload(event, address, origin, id, "general", file, aliceVisit),
        () => native.send(event, address, origin, id, "general", "Hi", "n", undefined, undefined, aliceVisit),
        () => native.forumPost(event, address, origin, id, "help", post, aliceVisit),
        () => native.forumReply(event, address, origin, id, "help", "thread-1", { nonce: "n", content: "c" }, aliceVisit)
    ];
    const reads = [
        () => native.forumList(event, address, origin, id, "help", aliceVisit),
        () => native.forumThread(event, address, origin, id, "help", "thread-1", aliceVisit)
    ];
    for (const write of [...writes, ...reads]) {
        // Electron copies the result, so it must be plain data.
        assert.deepEqual(structuredClone(await write()), { rateLimited: { retryAfterMs: 4_321, slowmode: true } });
    }
    for (const bad of [{ error: "Too Many Requests" }, body(-1), { ...body(5), pad: "x".repeat(2_000) }]) {
        answer = [429, bad];
        for (const write of [...writes, ...reads]) await assert.rejects(write(), /Member request failed/);
    }
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
    answer = undefined;
    assert.equal((await writes[3]()).message.content, "c");
    assert.ok(state.requests.some(({ method, path }) => method === "POST" && path === base + "/threads/thread-1/messages"));
});

test("a refusal is read up to 1 KiB and no further", async t => {
    const padded = size => Buffer.from(JSON.stringify(body(5)).padEnd(size));
    let answer;
    const { event } = await signedIn(t, { forum: true, refuse: () => [429, answer] });
    const write = () => native.send(event, address, origin, id, "general", "Hi", "n", undefined, undefined, aliceVisit);
    answer = padded(1024);
    assert.deepEqual(await write(), { rateLimited: { retryAfterMs: 5, slowmode: true } });
    answer = padded(1025);
    await assert.rejects(write(), /Member request failed/);
});
