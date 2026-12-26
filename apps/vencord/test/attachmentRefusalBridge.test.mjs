import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { native, address, alice, aliceVisit, origin, id, base, fixture } from "./desktopFixture.mjs";

const full = reason => [413, { error: "Content Too Large", reason }];
const input = { nonce: "upload-1", data: "aGVsbG8=", filename: "hello.txt", contentType: "text/plain" };
const fileId = "att-" + "a".repeat(64);

async function signedIn(t, options) {
    const state = fixture(t, options);
    const event = { sender: new EventEmitter() };
    await native.observe(event, aliceVisit, "101", address);
    await native.signIn(event, aliceVisit, origin, id);
    for (let i = 0; i < 40; i++) await setImmediate();
    await native.join(event, aliceVisit, origin, id);
    for (let i = 0; i < 40; i++) await setImmediate();
    await native.community(event, address, aliceVisit);
    return { state, event };
}

test("the desktop bridge says whose space is full and keeps the session", async t => {
    let answer;
    const { event } = await signedIn(t, { attachment: () => answer });
    const upload = () => native.attachmentUpload(event, address, origin, id, "general", input, aliceVisit);
    for (const reason of ["member_storage", "community_storage"]) {
        answer = full(reason);
        // Electron copies the result, so it must be plain data.
        assert.deepEqual(structuredClone(await upload()), { attachmentRefused: reason });
    }
    // A proxy's own limit, or a body that is not the host's, says nothing about space.
    for (const bad of [{}, { error: "x" }, full("disk")[1], { ...full("member_storage")[1], extra: 1 },
        { error: "x".repeat(2_000), reason: "member_storage" }]) {
        answer = [413, bad];
        await assert.rejects(upload(), /Member request failed/);
    }
    answer = [507, full("member_storage")[1]];
    await assert.rejects(upload(), /Member request failed/);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});

test("only a refused message with files says that its files are gone", async t => {
    const { state, event } = await signedIn(t, {
        attachment: () => assert.fail("Unexpected upload"), historyPagination: true, canAttach: true,
        messageAttachments: () => [422, {}], refuse: () => [422, {}]
    });
    const send = (text, files) => native.send(event, address, origin, id, "general", text, "n", undefined, undefined, aliceVisit, files);
    assert.deepEqual(await send("", [fileId]), { attachmentRefused: "files" });
    await assert.rejects(send("Hi"), /Member request failed/);
    assert.ok(state.requests.some(({ path }) => path.startsWith("/v1/channels/")), base);
    assert.deepEqual(await native.status(event, aliceVisit), { state: "active", memberId: alice });
});
