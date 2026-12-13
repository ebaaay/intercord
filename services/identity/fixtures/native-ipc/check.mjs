import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import test from "node:test";

import { createPairedBrowserLogin } from "../../src/browserLogin.mjs";
import { frames } from "./frames.mjs";
import { openPeer } from "./peer.mjs";

if (!process.permission?.has("child")) throw new Error("Use the opt-in private pipe test command");

const site = "https://login.example";
const callback = "/oauth/discord/callback";
const issuer = "https://discord.com";

async function fixture(t, pause = false) {
    const ambient = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected fetch"); });
    const clock = { ms: 0 };
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const calls = [];
    async function mockFetch(url, init) {
        if (url === issuer + "/api/oauth2/token") {
            const form = new URLSearchParams(init.body);
            const code = form.get("code");
            if (!["left", "right"].includes(code) || form.get("redirect_uri") !== site + callback)
                throw new Error("Unexpected grant");
            calls.push("token");
            return Response.json({ access_token: "mock-" + code, token_type: "Bearer", scope: "identify", expires_in: 300 });
        }
        if (url !== issuer + "/api/v10/users/@me") throw new Error("Unexpected provider call");
        calls.push("profile");
        const auth = init.headers.authorization;
        if (auth === "Bearer mock-right") return Response.json({ id: "303" });
        if (auth !== "Bearer mock-left") throw new Error("Unknown mock identity");
        if (pause) {
            entered.resolve(init.signal);
            await release.promise;
        }
        return Response.json({ id: "202" });
    }

    const app = createPairedBrowserLogin({
        mode: "fixture", now: () => clock.ms, mockFetch, clientId: "101", clientSecret: "synthetic-only",
        env: { INTERCORD_OAUTH_ORIGIN: site },
        destination: { origin: "https://chat.example", communityId: "retro", name: "Retro", domain: "games.example" }
    });
    const server = createServer(app.handler);
    t.after(async () => {
        release.resolve();
        app.dispose();
        const closed = server[Symbol.asyncDispose]();
        server.closeAllConnections();
        await closed;
        assert.equal(ambient.mock.callCount(), 0);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();

    // Send only to the test listener. Inspect redirects without following them.
    async function send(path, cookie, fields) {
        const headers = { host: new URL(site).host };
        if (cookie) headers.cookie = cookie;
        const body = fields && new URLSearchParams(fields).toString();
        if (fields) {
            headers.origin = site;
            headers["content-type"] = "application/x-www-form-urlencoded";
            headers["content-length"] = Buffer.byteLength(body);
        }
        const req = request({
            hostname: "127.0.0.1", port, path, headers, agent: false,
            method: fields ? "POST" : "GET", signal: AbortSignal.timeout(5000)
        });
        const pending = once(req, "response");
        req.end(body);
        const [res] = await pending;
        return { status: res.statusCode, headers: res.headers, body: await text(res) };
    }

    async function review(peer, code) {
        const page = await send("/pair", undefined, { handle: peer.handle });
        const cookie = page.headers["set-cookie"]?.[0].split(";")[0];
        const nonce = page.body.match(/name="nonce" value="([\w-]{43})"/)?.[1];
        assert.ok(page.status === 200 && cookie && nonce);
        const approval = await send("/consent", cookie, { nonce, action: "approve" });
        assert.ok(approval.status === 303 && approval.headers.location.startsWith(issuer + "/api/oauth2/authorize?"));
        const state = new URL(approval.headers.location).searchParams.get("state");
        const path = callback + "?" + new URLSearchParams({ state, iss: issuer, code });
        return {
            cookie,
            async finish(withCookie = cookie) {
                const result = await send(path, withCookie);
                if (result.status === 400) return "rejected";
                assert.ok(result.status === 303 && !result.body);
                assert.ok(["/complete", "/failed"].includes(result.headers.location));
                return result.headers.location;
            }
        };
    }

    return { clock, calls, entered, release, review, open: side => openPeer(t, app.native, side) };
}

test("private pipes accept split frames and reject partial, oversized or malformed input", async () => {
    async function read(...parts) {
        const lines = [];
        for await (const line of frames(Readable.from(parts.map(part => Buffer.from(part))))) lines.push(line);
        return lines;
    }
    assert.deepEqual(await read("can", "cel\nclaim\n"), ["cancel", "claim"]);
    async function* oversized() {
        yield Buffer.alloc(97, 97);
        throw new Error("Waited past the frame limit");
    }
    await assert.rejects(frames(oversized()).next(), /Invalid frame/);
    for (const line of ["\n", "claim", "a".repeat(97) + "\n", "claim\r\n", "claim a b c\n", "x\n".repeat(17)])
        await assert.rejects(read(line), /Invalid frame/);
});

test("two processes collect only their own result after crossed cookies and reverse completions", async t => {
    const f = await fixture(t);
    const [left, right] = await Promise.all([f.open("left"), f.open("right")]);
    assert.ok(left.pid !== right.pid && left.pid !== process.pid && right.pid !== process.pid);
    const [a, b] = await Promise.all([f.review(left, "left"), f.review(right, "right")]);
    assert.equal(await a.finish(b.cookie), "rejected");
    assert.equal(await b.finish(a.cookie), "rejected");
    assert.deepEqual(f.calls, []);
    assert.equal(await b.finish(), "/complete");
    assert.equal(await a.finish(), "/complete");
    assert.equal(await left.claim(right), "empty");
    assert.equal(await right.claim(left), "empty");
    const first = left.claim();
    await assert.rejects(left.claim(), /Unavailable peer/); // No interleaving inside one private exchange.
    assert.deepEqual(await Promise.all([first, right.claim()]), ["matched", "matched"]);
    assert.deepEqual(await Promise.all([left.claim(), right.claim()]), ["empty", "empty"]);
    assert.deepEqual(f.calls, ["token", "profile", "token", "profile"]);
});

test("an incorrect one-use proof spends only that child's completed result", async t => {
    const f = await fixture(t);
    const [left, right] = await Promise.all([f.open("left"), f.open("right")]);
    for (const [peer, code] of [[left, "left"], [right, "right"]]) {
        const browser = await f.review(peer, code);
        assert.equal(await browser.finish(), "/complete");
    }
    assert.equal(await left.wrongProof(), "empty");
    assert.equal(await left.claim(), "empty");
    assert.equal(await right.claim(), "matched");
});

for (const reason of ["cancel", "eof", "exit", "expiry"]) {
    test("private owner " + reason + " stops pending delivery without interrupting a younger sibling", async t => {
        const f = await fixture(t, true);
        const first = await f.open("left");
        f.clock.ms += 1000;
        const second = await f.open("right");
        const a = await f.review(first, "left"), b = await f.review(second, "right");
        const slow = a.finish();
        const signal = await Promise.race([f.entered.promise, slow.then(() => null)]);
        assert.ok(signal && !signal.aborted);
        if (reason === "expiry") f.clock.ms = 120_000;
        else await first[reason]();
        assert.equal(await b.finish(), "/complete");
        assert.equal(signal.aborted, true);
        f.release.resolve();
        assert.equal(await slow, "/failed");
        assert.equal(await second.claim(), "matched");
        if (reason === "expiry" || reason === "cancel") assert.equal(await first.claim(), "empty");
        else await assert.rejects(first.claim(), /Unavailable peer/);
    });
}
