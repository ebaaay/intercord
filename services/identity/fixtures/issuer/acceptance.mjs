// Acceptance only. Never mounted by the service. A fresh CA, synthetic sessions
// and a loopback listener belong to this one runner, never to the gateway.
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:https";
import { text } from "node:stream/consumers";

import { createIntercordIssuer } from "../../src/intercordIssuer.mjs";
import { ephemeralTls } from "../../test/ephemeralTls.mjs";

const host = "id.intercord.test";
const issuer = "https://" + host;
const destination = {
    name: "Retro Games", domain: "intercord.test",
    origin: "https://intercord.test", communityId: "0194ad36-298f-7b7a-aee5-a860e50fef23"
};
const actors = new Map([["alice", "810000000000000001"], ["bob", "810000000000000002"]]);
const random = () => randomBytes(32).toString("base64url");

export async function startIssuer({ signingSeed = randomBytes(32), memberKey = randomBytes(32), now = Date.now, proofFormat } = {}) {
    const sessions = new Map();
    const app = createIntercordIssuer({
        issuer, destination, signingSeed, memberKey, now,
        ...(proofFormat === undefined ? {} : { proofFormat }),
        verifySession: cookie => sessions.get(cookie)
    });
    const { ca, cert, key } = ephemeralTls(host);
    const server = createServer({ cert, key, requestTimeout: 5000, maxHeaderSize: 8192 }, app.handler);
    server.maxConnections = 16;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;

    async function send(path, body, headers) {
        const method = body ? "POST" : "GET";
        const req = request({
            host: "127.0.0.1", port, servername: host, ca, agent: false, method, path,
            headers: { host, ...headers, "content-length": Buffer.byteLength(body) },
            signal: AbortSignal.timeout(5000)
        });
        req.end(body);
        const [res] = await once(req, "response");
        const result = await text(res);
        if (res.statusCode !== 200 || res.headers["cache-control"] !== "no-store") throw new Error("Test sign-in failed");
        return { result, cookie: res.headers["set-cookie"]?.[0].split(";")[0] };
    }

    // Only a test-owned browser receives this cookie, not the signing-in client.
    function browserSession(actor, signal = AbortSignal.timeout(120_000)) {
        if (!actors.has(actor) || sessions.size >= 64) throw new Error("Test session unavailable");
        const token = random();
        sessions.set(token, Object.freeze({ subject: actors.get(actor), displayName: actor === "alice" ? "Alice" : "Bob", signal }));
        return "__Host-IntercordIdentity=" + token;
    }

    async function pair(handle, actor) {
        const session = browserSession(actor);
        const headers = { cookie: session, origin: issuer, "content-type": "application/x-www-form-urlencoded" };
        try {
            await send("/pair", "", { cookie: session });
            const review = await send("/pair", new URLSearchParams({ handle }).toString(), headers);
            const nonce = review.result.match(/name="nonce" value="([\w-]{43})"/)?.[1];
            if (!review.cookie || !nonce || !review.result.includes(destination.name) || !review.result.includes(destination.origin) ||
                !review.result.includes(destination.communityId)) throw new Error("Unexpected review");
            await send("/consent", new URLSearchParams({ nonce, action: "approve" }).toString(), {
                ...headers, cookie: session + "; " + review.cookie
            });
        } finally {
            sessions.delete(session.split("=")[1]);
        }
    }

    async function obtain(actor, intent) {
        if (!actors.has(actor)) throw new Error("Test session unavailable");
        const verifier = random();
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const native = async (route, fields) => JSON.parse((await send("/v1/native/" + route,
            JSON.stringify(fields), { "content-type": "application/json" })).result);
        const attempt = await native("attempts", {
            origin: destination.origin, community_id: destination.communityId, challenge, intent
        });
        await pair(attempt.pairing_handle, actor);
        const result = await native("redeem", { request_id: attempt.request_id, verifier });
        if (!result.proof || !result.member_id) throw new Error("Expected a host proof");
        return result;
    }

    async function close() {
        sessions.clear();
        app.dispose();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
    }

    return Object.freeze({ ca, port, publicKey: app.publicKey, pair, obtain, browserSession, close });
}

export async function createAcceptanceIssuer({ signingSeed, memberKey, proofFormat }) {
    if (!signingSeed || !memberKey) throw new Error("Missing acceptance keys");
    const { obtain, close, publicKey } = await startIssuer({ signingSeed, memberKey, proofFormat });
    return Object.freeze({ obtain, close, publicKey });
}
