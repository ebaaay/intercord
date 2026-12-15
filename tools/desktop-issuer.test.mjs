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
        return next(context.parentURL === entry.href && specifier === "./validation" ? "./validation.ts" : specifier, context);
    }
});
const { identify } = await import(entry.href).finally(() => hooks.deregister());

const host = "id.intercord.test";
const destination = { origin: "https://intercord.test", id: "0194ad36-298f-7b7a-aee5-a860e50fef23" };

async function setup(t) {
    const logs = ["info", "log", "error", "warn", "debug"].map(name => t.mock.method(console, name, () => {}));
    const issuer = await startIssuer();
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

    async function visit(actor, direct, intent) {
        const { memberId, proof } = await identify({ ...destination, direct }, post,
            handle => issuer.pair(handle, actor), AbortSignal.timeout(10_000));
        const [version, payload, signature] = proof.split(".");
        assert.ok(version === "icp1" && verify(null, Buffer.from(version + "." + payload), key, Buffer.from(signature, "base64url")));
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        assert.ok(claims.sub === memberId && claims.aud === destination.origin && claims.community_id === destination.id);
        assert.ok(claims.intent === intent, "Unexpected signed intent");
        return memberId;
    }

    const alice = await visit("alice", true, "join");
    const bob = await visit("bob", true, "join");
    assert.ok(alice !== bob);
    assert.ok(await visit("alice", false, "resume") === alice);
    assert.ok(await visit("bob", false, "resume") === bob);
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
    await assert.rejects(identify({ ...destination, direct: true }, track, async handle => {
        await issuer.pair(handle, "alice");
        visit.abort();
    }, visit.signal), { message: "Sign-in ended" });
    assert.ok(visit.signal.aborted);
    assert.ok((await cancellation)?.state === "cancelled");
    assert.ok(!redeemed);
});
