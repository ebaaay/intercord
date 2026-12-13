import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { Server } from "node:net";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";

import { createCanaryAttemptRouter } from "../src/attemptRouter.mjs";

const destination = Object.freeze({ origin: "https://chat.example", communityId: "retro" });
const result = { destination, subject: "202" };
const digest = value => createHash("sha256").update(value).digest("base64url");
const receipt = { requestId: digest("receipt"), pairingHandle: digest("pairing") };
const other = [{ ...destination, origin: "https://other.example" }, { ...destination, communityId: "other" }];

function offline(name, run) {
    test("stage control: " + name, { timeout: 5000 }, async t => {
        const deny = () => { throw new Error("Unexpected I/O"); };
        const spies = [t.mock.method(globalThis, "fetch", deny), t.mock.method(Server.prototype, "listen", deny),
            ...["debug", "log", "info", "warn", "error"].map(key => t.mock.method(console, key, () => {}))];
        t.after(() => assert.ok(spies.every(spy => spy.mock.callCount() === 0)));
        const { runStageController } = await import("../src/stageController.mjs");
        const start = (native, options) => channel(t, runStageController, native, options);
        await run(t, start, runStageController);
    });
}

function channel(t, run, source = {}, options = {}) {
    const input = new PassThrough(), shutdown = new AbortController(), writes = [];
    const output = new Writable({ write(bytes, _, done) { writes.push(bytes); done(); } });
    const native = {
        destination: source.destination ?? destination,
        approve: t.mock.fn(source.approve ?? (() => receipt)),
        redeem: t.mock.fn(source.redeem ?? (async () => result)),
        cancel: t.mock.fn(source.cancel ?? (() => {}))
    };
    const config = { input, output, native, destination, signal: shutdown.signal, now: () => 1000, ...options };
    const answer = run(config);
    t.after(() => shutdown.abort());
    async function send(...bytes) {
        input.write(Buffer.from(bytes));
        await turn();
    }
    async function finish(pass, handle, status = true) {
        assert.equal(await answer, pass);
        assert.deepEqual(Buffer.concat(writes), Buffer.concat([
            Buffer.from(handle ?? ""), status ? Buffer.of(pass ? 1 : 0) : Buffer.alloc(0)
        ]));
        assert.ok(input.destroyed && config.output.destroyed);
        assert.equal(getEventListeners(shutdown.signal, "abort").length, 0);
        assert.equal(input.listenerCount("data"), 0);
    }
    return { input, output, native, shutdown, send, finish, writes, answer };
}

function canary(t, profile) {
    const issuer = "https://discord.com", calls = [];
    const router = createCanaryAttemptRouter({
        mode: "discord-staging", clientId: "101", loginOrigin: "https://login.example", destination, now: () => 1000,
        async fetch(url, { method, body, signal }) {
            if (method === "GET") await profile?.(signal);
            calls.push([method, url, body?.get("code_verifier")]);
            const data = method === "POST" ? { access_token: "synthetic", token_type: "Bearer", scope: "identify", expires_in: 300 }
                : { id: "202", username: "not-for-display" };
            return Object.defineProperty(Response.json(data), "url", { value: url });
        }
    });
    t.after(router.dispose);
    return { router, calls, issuer };
}

offline("two independent native proofs through the real canary; only handles and status reach the console", async (t, start) => {
    const { router, calls, issuer } = canary(t);
    const a = start(router.native), b = start(router.native);
    assert.equal(a.native.approve.mock.callCount(), 0);
    await a.send(1);
    await b.send(1);
    const owners = [], proofs = [];
    for (const peer of [b, a]) {
        const { arguments: [owner, challenge], result: { requestId, pairingHandle } } = peer.native.approve.mock.calls[0];
        owners.push(owner);
        assert.equal(peer.writes[0].toString(), pairingHandle);
        const slot = router.pair(pairingHandle);
        assert.ok(slot);
        assert.equal(router.pair(pairingHandle), undefined);
        const params = new URL(await slot.approve()).searchParams;
        assert.notEqual(challenge, params.get("code_challenge"));
        assert.equal(await slot.finish(new URLSearchParams({ state: params.get("state"), code: "fixture", iss: issuer }).toString()), true);
        await peer.send(2);
        await peer.finish(true, pairingHandle);
        assert.equal(peer.native.redeem.mock.callCount(), 1);
        const [who, id, proof] = peer.native.redeem.mock.calls[0].arguments;
        assert.equal(who, owner);
        assert.equal(id, requestId);
        assert.equal(digest(proof), challenge);
        assert.notEqual(proof, calls.at(-2)[2]);
        proofs.push(proof);
        assert.equal(await router.native.redeem(owner, requestId, proof), undefined);
    }
    assert.notEqual(owners[0], owners[1]);
    assert.notEqual(proofs[0], proofs[1]);
    assert.deepEqual(calls.map(call => call.slice(0, 2)), [
        ["POST", issuer + "/api/oauth2/token"], ["GET", issuer + "/api/v10/users/@me"],
        ["POST", issuer + "/api/oauth2/token"], ["GET", issuer + "/api/v10/users/@me"]
    ]);
});

offline("only the explicit approval for the preconfigured target can start work", async (_, start) => {
    for (const bytes of [[0], [2], [255], [1, 2], Array(1024).fill(1)]) {
        const c = start();
        await c.send(...bytes);
        assert.equal(c.native.approve.mock.callCount(), 0);
        await c.finish(false);
    }
    for (const wrong of other) {
        const c = start({ destination: wrong });
        await c.send(1);
        assert.equal(c.native.approve.mock.callCount(), 0);
        await c.finish(false);
    }
});

offline("a missing receipt, invalid handle or synchronous shutdown cannot leave a usable approval", async (_, start) => {
    for (const value of [undefined, receipt.requestId, "bad", "challenge", "reset"]) {
        const c = start({ approve(_, challenge) {
            if (value === "reset") c.shutdown.abort();
            if (value === "challenge") return { ...receipt, pairingHandle: challenge };
            if (value === "reset") return receipt;
            return value && { ...receipt, pairingHandle: value };
        } });
        await c.send(1);
        assert.equal(c.native.cancel.mock.callCount(), value ? 1 : 0);
        await c.finish(false);
        assert.equal(c.native.redeem.mock.callCount(), 0);
    }
});

offline("an early check is final, not a poll; discard wrong scope, malformed identities and private errors", async (t, start) => {
    const { router } = canary(t);
    const early = start(router.native);
    await early.send(1);
    const handle = early.writes[0].toString();
    await early.send(2);
    await early.finish(false, handle);
    assert.equal(router.pair(handle), undefined);
    const invalid = ["", "0", "0202", "18446744073709551616", 202].map(subject => ({ ...result, subject }));
    for (const value of [...other.map(destination => ({ ...result, destination })), ...invalid, null]) {
        const c = start({ async redeem() {
            if (!value) throw new Error("Private diagnostic");
            return value;
        } });
        await c.send(1);
        await c.send(2);
        await c.finish(false, receipt.pairingHandle);
        assert.equal(c.native.redeem.mock.callCount(), 1);
        const [owner] = c.native.approve.mock.calls[0].arguments;
        assert.equal(c.native.cancel.mock.calls[0].arguments[0], owner);
        assert.equal(c.native.cancel.mock.calls[0].arguments[1], receipt.requestId);
    }
});

offline("cancel, repeated commands, EOF, pipe errors, and account reset beat an in-flight result", async (_, start) => {
    for (const action of ["cancel", "approve", "check", "eof", "input", "output", "reset", "change"]) {
        const gate = Promise.withResolvers();
        const scope = { ...destination };
        const c = start({ redeem: () => gate.promise }, { destination: scope });
        await c.send(1);
        await c.send(2);
        if (action === "cancel") await c.send(0);
        if (action === "approve") await c.send(1);
        if (action === "check") await c.send(2);
        if (action === "eof") c.input.end();
        if (action === "input") c.input.destroy(new Error("Private error"));
        if (action === "output") c.output.destroy(new Error("Private error"));
        if (action === "reset") c.shutdown.abort();
        if (action === "change") {
            scope.communityId = "changed";
            gate.resolve(result);
        }
        await c.finish(false, receipt.pairingHandle, action !== "output");
        gate.resolve(result);
        await turn();
        assert.equal(c.native.approve.mock.callCount(), 1);
        assert.equal(c.native.redeem.mock.callCount(), 1);
        assert.equal(c.native.cancel.mock.callCount(), 1);
    }
});

offline("input EOF queued in the same turn as redemption prevents a success byte", async (_, start) => {
    const gate = Promise.withResolvers();
    const c = start({ redeem: () => gate.promise });
    await c.send(1);
    await c.send(2);
    assert.equal(c.native.redeem.mock.callCount(), 1);
    c.input.end();
    gate.resolve(result);
    await c.finish(false, receipt.pairingHandle);
    assert.equal(c.native.cancel.mock.callCount(), 1);
});

offline("the deadline starts at approval; idle expiry and stalled native work release the owner", async (t, start) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const pending of [false, true]) {
        const c = start({ redeem: () => new Promise(() => {}) });
        t.mock.timers.tick(150_000);
        await c.send(1);
        t.mock.timers.tick(119_999);
        if (pending) await c.send(2);
        assert.equal(c.native.cancel.mock.callCount(), 0);
        t.mock.timers.tick(1);
        await c.finish(false, receipt.pairingHandle);
        assert.equal(c.native.cancel.mock.callCount(), 1);
    }
});

offline("monotonic bounds apply before and after redemption without wall-clock authority", async (_, start) => {
    for (const at of [120_999, 121_000, 999, NaN, Infinity, null]) {
        let ms = 1000;
        const c = start({ async redeem() { ms = at; return result; } }, { now() {
            if (ms === null) throw new Error("Private clock failure");
            return ms;
        } });
        await c.send(1);
        await c.send(2);
        await c.finish(at === 120_999, receipt.pairingHandle);
    }
    let ms = 1000;
    const c = start({}, { now: () => ms });
    await c.send(1);
    ms += 120_000;
    await c.send(2);
    await c.finish(false, receipt.pairingHandle);
    assert.equal(c.native.redeem.mock.callCount(), 0);
});

offline("a private cancellation reaches the in-flight synthetic provider through the real router", async (t, start) => {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    t.after(() => resume.resolve());
    const { router, issuer } = canary(t, signal => {
        entered.resolve(signal);
        return resume.promise;
    });
    const c = start(router.native);
    await c.send(1);
    const handle = c.writes[0].toString();
    const slot = router.pair(handle);
    const state = new URL(await slot.approve()).searchParams.get("state");
    const pending = slot.finish(new URLSearchParams({ state, code: "fixture", iss: issuer }).toString());
    const signal = await Promise.race([entered.promise, pending.then(() => null)]);
    assert.ok(signal && !signal.aborted);
    c.shutdown.abort();
    await c.finish(false, handle);
    assert.equal(signal.aborted, true);
    resume.resolve();
    assert.equal(await pending, false);
    assert.equal(c.native.redeem.mock.callCount(), 0);
});

offline("dedicated byte streams only; no aliases, reused channels, TTY or object-mode input", async (_, start, run) => {
    const c = start();
    const valid = { native: c.native, now: () => 1000, destination, signal: c.shutdown.signal };
    const a = new PassThrough(), b = new PassThrough(), objects = new PassThrough({ objectMode: true });
    for (const [input, output] of [[a, a], [c.input, b], [a, c.output], [objects, b], [a, objects]]) {
        const reply = run({ ...valid, input, output });
        await assert.rejects(Promise.race([reply, turn()]), /Invalid stage control/);
    }
    b.isTTY = true;
    await assert.rejects(run({ ...valid, input: a, output: b }), /Invalid stage control/);
    a.destroy();
    b.destroy();
    objects.destroy();
    c.shutdown.abort();
    await c.finish(false);
    assert.equal(c.native.approve.mock.callCount(), 0);
});

offline("a blocked output cannot retain the attempt or leave the operator waiting indefinitely", async (t, start) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const phase of ["handle", "status", "shutdown", "input EOF", "output close"]) {
        const blocked = Promise.withResolvers();
        const output = new Writable({ write(bytes, _, done) {
            if (phase !== "handle" && bytes.length === 43) return done();
            blocked.resolve(bytes);
        } });
        const c = start({}, { output });
        await c.send(1);
        if (phase !== "handle") await c.send(2);
        assert.deepEqual(await blocked.promise, phase === "handle" ? Buffer.from(receipt.pairingHandle) : Buffer.of(1));
        assert.equal(output.writableLength, phase === "handle" ? 43 : 1);
        if (phase === "shutdown") c.shutdown.abort();
        else if (phase === "input EOF") c.input.end();
        else if (phase === "output close") output.destroy();
        else t.mock.timers.tick(phase === "handle" ? 120_000 : 1000);
        assert.equal(await Promise.race([c.answer, turn()]), false);
        assert.ok(c.input.destroyed && output.destroyed);
        assert.equal(c.native.cancel.mock.callCount(), 1);
    }
});
