import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { native, address, alice, bob, aliceVisit, bobVisit, origin, id, base, fixture } from "./desktopFixture.mjs";

async function waitFor(event, visit, expected) {
    for (let i = 0; i < 40; i++) {
        await setImmediate();
        const result = await native.status(event, visit);
        if (result.state !== "pending") return assert.deepEqual(result, expected);
    }
    assert.fail("still pending");
}

async function join(event, visit, accountId, member) {
    assert.deepEqual(await native.observe(event, visit, accountId, address), {
        state: "ready", domain: "intercord.test", origin, id, name: "Retro Games", direct: true
    });
    assert.deepEqual(await native.signIn(event, visit, origin, id), { state: "pending" });
    let status;
    for (let i = 0; i < 40; i++) {
        await setImmediate();
        status = await native.status(event, visit);
        if (status.state !== "pending") break;
    }
    if (status.state === "active") return assert.deepEqual(status, { state: "active", memberId: member });
    assert.deepEqual(status, { state: "inactive", memberId: member });
    assert.deepEqual(await native.join(event, visit, origin, id), { state: "pending" });
    await waitFor(event, visit, { state: "active", memberId: member });
}

async function members(event) {
    await join(event, aliceVisit, "101", alice);
    await join(event, bobVisit, "102", bob);
}

const consentPath = base + "/ownership/consent";
const ownershipPath = base + "/ownership";

test("recipient consent uses the member's current revision without transferring ownership", async t => {
    const fake = fixture(t, { owner: alice });
    const event = { sender: new EventEmitter() };
    await members(event);
    const before = fake.requests.length;

    assert.deepEqual(await native.consentOwnership(event, bobVisit, origin, id), {
        memberId: bob, targetGeneration: 1, revision: 0
    });

    assert.deepEqual(fake.requests.slice(before).map(({ method, path, body, auth }) => ({ method, path, body, auth })),
        [
            { method: "GET", path: ownershipPath, body: undefined, auth: fake.requests[before].auth },
            { method: "POST", path: consentPath, body: { revision: 0 }, auth: fake.requests[before + 1].auth }
        ]);
    assert.ok(fake.requests.slice(before).every(request => request.auth));
    assert.deepEqual(fake.consents.get(bob), { targetGeneration: 1, revision: 0 });
    assert.equal(fake.ownershipOwner, alice);
    assert.ok(!fake.requests.some(request => request.path.endsWith("/ownership/transfer")));
});

test("a stale revision rejects once without retrying or claiming the transfer", async t => {
    const fake = fixture(t, { owner: alice, advanceBeforeConsent: 1 });
    const event = { sender: new EventEmitter() };
    await members(event);
    const before = fake.requests.length;

    await assert.rejects(native.consentOwnership(event, bobVisit, origin, id), /Ownership consent failed/);

    const sent = fake.requests.slice(before);
    assert.deepEqual(sent.map(({ method, path }) => [method, path]), [["GET", ownershipPath], ["POST", consentPath]]);
    assert.deepEqual(sent[1].body, { revision: 0 });
    assert.deepEqual(await native.status(event, bobVisit), { state: "active", memberId: bob });
    assert.equal(fake.ownershipOwner, alice);
});

for (const [label, options, posts] of [
    ["malformed ownership state", { ownershipState: { owner: alice, revision: 0, targets: [{ member: bob, generation: 1 }] } }, 0],
    ["malformed consent response", { consentResponse: { member_id: bob, target_generation: 1, revision: 0, extra: true } }, 1]
]) {
    test(label + " is rejected without a retry", async t => {
        const fake = fixture(t, { owner: alice, ...options });
        const event = { sender: new EventEmitter() };
        await members(event);
        const before = fake.requests.length;

        await assert.rejects(native.consentOwnership(event, bobVisit, origin, id));

        const sent = fake.requests.slice(before);
        assert.equal(sent.filter(request => request.path === ownershipPath && request.method === "GET").length, 1);
        assert.equal(sent.filter(request => request.path === consentPath && request.method === "POST").length, posts);
    });
}

test("a revoked session rejects consent and retires the private view", async t => {
    const fake = fixture(t, { owner: alice });
    const event = { sender: new EventEmitter() };
    await members(event);
    fake.sessions.clear();
    const before = fake.requests.length;

    await assert.rejects(native.consentOwnership(event, bobVisit, origin, id));

    assert.deepEqual(await native.status(event, bobVisit), { state: "disconnected" });
    assert.deepEqual(fake.requests.slice(before).map(({ method, path }) => [method, path]), [["GET", ownershipPath]]);
    assert.ok(fake.requests.at(-1).auth);
});

test("duplicate consent clicks share one native request", async t => {
    const fake = fixture(t, { owner: alice });
    const event = { sender: new EventEmitter() };
    await members(event);
    const before = fake.requests.length;

    const first = native.consentOwnership(event, bobVisit, origin, id);
    const second = native.consentOwnership(event, bobVisit, origin, id);
    const expected = { memberId: bob, targetGeneration: 1, revision: 0 };
    assert.deepEqual(await Promise.all([first, second]), [expected, expected]);

    const sent = fake.requests.slice(before);
    assert.deepEqual(sent.map(({ method, path }) => [method, path]), [["GET", ownershipPath], ["POST", consentPath]]);
    assert.equal(sent.filter(request => request.path === consentPath).length, 1);
});

test("consent requests stay scoped to the authenticated community and visit", async t => {
    const fake = fixture(t, { owner: bob });
    const event = { sender: new EventEmitter() };
    await join(event, aliceVisit, "101", alice);
    await join({ sender: new EventEmitter() }, bobVisit, "102", bob);
    const before = fake.requests.length;

    await assert.rejects(native.consentOwnership(event, aliceVisit, origin, "other"), /unavailable for this community/);
    await assert.rejects(native.consentOwnership(event, aliceVisit, origin, id, { revision: 0 }), /Invalid ownership consent request/);
    assert.equal(fake.requests.length, before);
    assert.equal(fake.consents.size, 0);

    const other = { sender: new EventEmitter() };
    await join(other, bobVisit, "101", alice);
    const beforeConsent = fake.requests.length;
    const isolated = await native.consentOwnership(other, bobVisit, origin, id);
    assert.deepEqual(isolated, { memberId: alice, targetGeneration: 1, revision: 0 });
    assert.equal(fake.requests.length, beforeConsent + 2);
});
