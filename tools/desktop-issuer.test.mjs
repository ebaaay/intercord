import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { registerHooks } from "node:module";
import { text } from "node:stream/consumers";
import test from "node:test";

import { startIssuer } from "../services/identity/fixtures/issuer/acceptance.mjs";

const entry = new URL("../apps/vencord/plugin/desktopIdentity.ts", import.meta.url);
const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { identify } = await import(entry.href).finally(() => hooks.deregister());

const host = "id.intercord.test";
const destination = { origin: "https://intercord.test", id: "0194ad36-298f-7b7a-aee5-a860e50fef23" };

async function setup(t, options = {}) {
    const logs = ["info", "log", "error", "warn", "debug"].map(name => t.mock.method(console, name, () => {}));
    const issuer = await startIssuer(options);
    t.after(async () => {
        await issuer.close();
        assert.ok(logs.every(log => !log.mock.callCount()), "Unexpected sign-in diagnostics");
    });

    async function post(path, fields, signal) {
        const body = JSON.stringify(fields);
        const req = request({
            host: "127.0.0.1", port: issuer.port, servername: host, ca: issuer.ca, agent: false,
            method: "POST", path, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
            headers: { host, "content-type": "application/json", "content-length": Buffer.byteLength(body) }
        });
        req.end(body);
        const [res] = await once(req, "response");
        const result = await text(res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["cache-control"], "no-store");
        return JSON.parse(result);
    }
    return { issuer, post };
}

test("desktop sign-in keeps members distinct and preserves identity on return", async t => {
    const { issuer, post } = await setup(t);
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: issuer.publicKey.toString("base64url") } });

    async function visit(actor) {
        const { memberId, proof, format } = await identify(destination, post,
            handle => issuer.pair(handle, actor), AbortSignal.timeout(10_000));
        assert.equal(format, "icp2");
        const [prefix, payload, signature] = proof.split(".");
        const signatureBytes = Buffer.from(signature, "base64url");
        assert.ok(prefix === "icp2" && verify(null, Buffer.from("icp2." + payload), key, signatureBytes));
        assert.ok(!verify(null, Buffer.from("icp1." + payload), key, signatureBytes));
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        assert.deepEqual(Object.keys(claims),
            ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
        assert.ok(claims.sub === memberId && claims.aud === destination.origin && claims.community_id === destination.id);
        assert.ok(/^[1-9][0-9]{0,19}$/.test(claims.discord_id) && BigInt(claims.discord_id) < 1n << 64n);
        assert.equal(claims.intent, "join");
        return memberId;
    }

    const alice = await visit("alice");
    const bob = await visit("bob");
    assert.ok(alice !== bob);
    assert.ok(await visit("alice") === alice);
    assert.ok(await visit("bob") === bob);
});

test("desktop sign-in accepts the PR-165-era icp1 rollback format", async t => {
    const { issuer, post } = await setup(t, { proofFormat: "icp1" });
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: issuer.publicKey.toString("base64url") } });
    const { memberId, proof, format } = await identify(destination, post,
        handle => issuer.pair(handle, "alice"), AbortSignal.timeout(10_000));
    assert.equal(format, "icp1-bound");
    const [prefix, payload, signature] = proof.split(".");
    const signatureBytes = Buffer.from(signature, "base64url");
    assert.equal(prefix, "icp1");
    assert.ok(verify(null, Buffer.from("icp1." + payload), key, signatureBytes));
    assert.ok(!verify(null, Buffer.from("icp2." + payload), key, signatureBytes));
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    assert.deepEqual(Object.keys(claims),
        ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
    assert.ok(claims.sub === memberId && claims.aud === destination.origin && claims.community_id === destination.id);
    assert.ok(/^[1-9][0-9]{0,19}$/.test(claims.discord_id) && BigInt(claims.discord_id) < 1n << 64n);
    assert.equal(claims.intent, "join");
});

test("closing a desktop visit after approval cancels the attempt before redemption", async t => {
    const { issuer, post } = await setup(t);
    const visit = new AbortController();
    let cancellation;
    let redeemed = false;
    function track(path, fields, signal) {
        const response = post(path, fields, signal);
        if (path === "/v1/native/redeem") redeemed = true;
        // identify sends cancellation in the background. Wait for the issuer before teardown.
        if (path === "/v1/native/cancel") cancellation = response;
        return response;
    }
    await assert.rejects(identify(destination, track, async handle => {
        await issuer.pair(handle, "alice");
        visit.abort();
    }, visit.signal), { message: "Sign-in ended" });
    assert.ok(visit.signal.aborted);
    assert.ok((await cancellation)?.state === "cancelled");
    assert.ok(!redeemed);
});
