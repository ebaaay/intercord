// Run only under upload_flood.rs, in its private fixture directory. Signs its
// own identity proofs and speaks to the real gateway as its TLS proxy would.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { fail } from "./failure.mjs";

const id = "0194ad36-298f-7b7a-aee5-a860e50fef23";
const community = "/v1/communities/" + id;
const messages = "/v1/channels/general/messages";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
let port;

async function call(method, path, body, credential) {
    const headers = { host: "intercord.test", "x-forwarded-proto": "https" };
    if (credential) headers.authorization = "Bearer " + credential;
    if (body) Object.assign(headers, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    const outgoing = request({ host: "127.0.0.1", port, method, path, headers, agent: false, signal: AbortSignal.timeout(20_000) });
    // A refused upload is answered before all of it is sent.
    outgoing.end(body);
    const [response] = await once(outgoing, "response");
    return { status: response.statusCode, body: await json(response) };
}

async function join(discord, member = "m_" + randomBytes(32).toString("base64url")) {
    const iat = Date.now();
    const payload = "icp2." + Buffer.from(JSON.stringify({
        iss: "https://id.intercord.test", aud: "https://intercord.test", community_id: id, discord_id: discord,
        sub: member, jti: randomBytes(32).toString("base64url"), iat, exp: iat + 100_000, intent: "join"
    })).toString("base64url");
    const proof = payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url");
    const { body: { admission, revision } } = await call("POST", community + "/membership/resume", JSON.stringify({ proof }));
    const joined = await call("POST", community + "/membership/join", JSON.stringify({ admission, revision }));
    assert.equal(joined.status, 200);
    return joined.body.credential;
}

function upload(credential) {
    return call("POST", community + "/attachments", JSON.stringify({
        channel: "general", nonce: randomBytes(8).toString("hex"), filename: "a.bin", contentType: "application/octet-stream",
        data: randomBytes(8 * 1024 * 1024).toString("base64")
    }), credential);
}

async function flood() {
    const alice = await join("810000000000000001"), bob = await join("810000000000000002");
    for (let round = 0; round < 3; round++) {
        let done = false;
        const answers = Promise.all(Array.from({ length: 32 }, () => upload(alice))).finally(() => { done = true; });
        // The other member reads and writes all the time, and notices nothing.
        for (let n = 0; !done; n++) {
            const post = await call("POST", messages, JSON.stringify({ content: "Hi", nonce: `${round}-${n}` }), bob);
            assert.equal(post.status, 200);
            assert.equal((await call("GET", messages, undefined, bob)).status, 200);
            await delay(1_100);
        }
        const stored = (await answers).filter(({ status }) => status === 200);
        const refused = (await answers).filter(({ status, body }) => status === 429 && body.retryAfterMs === 2_000);
        // Everything else is a failure. Say which one.
        for (const { status } of await answers) if (status !== 429) assert.equal(status, 200);
        assert.ok(stored.length >= 2);
        assert.equal(stored.length + refused.length, 32);
    }
    // Both sessions live on, and the places are free again.
    for (const credential of [alice, bob]) {
        assert.equal((await call("GET", messages, undefined, credential)).status, 200);
        assert.equal((await upload(credential)).status, 200);
    }
}

// An upload on a slow line. Its bearer was good when it arrived.
async function slowly(credential, seconds) {
    const body = Buffer.from(JSON.stringify({ channel: "general", nonce: randomBytes(8).toString("hex"),
        filename: "a.bin", contentType: "application/octet-stream", data: randomBytes(6 * 1024 * 1024).toString("base64") }));
    const outgoing = request({ host: "127.0.0.1", port, method: "POST", path: community + "/attachments", agent: false, headers: {
        host: "intercord.test", "x-forwarded-proto": "https", authorization: "Bearer " + credential,
        "content-type": "application/json", "content-length": body.length } });
    const answer = once(outgoing, "response");
    answer.catch(() => {});
    const piece = Math.ceil(body.length / (seconds * 5));
    for (let at = 0; at < body.length; at += piece) {
        outgoing.write(body.subarray(at, at + piece));
        await delay(200);
    }
    outgoing.end();
    const [response] = await answer;
    return { status: response.statusCode, body: await json(response) };
}

async function renew(credential) {
    const next = randomBytes(32).toString("base64url");
    const digest = createHash("sha256").update(next).digest("hex");
    assert.equal((await call("POST", community + "/membership/session/renew", JSON.stringify({ next: digest }), credential)).status, 200);
    return next;
}

const reads = async credential => (await call("GET", messages, undefined, credential)).status;

async function sessions() {
    const kicked = "m_" + randomBytes(32).toString("base64url");
    const owner = await join("810000000000000001");
    const [bob, carol, dave] = [await join("810000000000000002", kicked), await join("810000000000000003"), await join("810000000000000004")];
    await Promise.all([
        // Longer than a replaced bearer is good for.
        (async () => {
            const upload = slowly(owner, 36);
            await delay(1_000);
            const next = await renew(owner);
            assert.equal((await upload).status, 200);
            assert.equal(await reads(next), 200);
            // Using the old one now is still a theft, and ends both.
            assert.equal(await reads(owner), 401);
            assert.equal(await reads(next), 401);
        })(),
        (async () => {
            const upload = slowly(bob, 6);
            await delay(1_000);
            const kick = { target: kicked, target_generation: 1, request_id: "kick" };
            assert.equal((await call("POST", community + "/moderation/kicks", JSON.stringify(kick), owner)).status, 200);
            assert.ok([401, 403].includes((await upload).status));
            assert.equal(await reads(bob), 401);
        })(),
        (async () => {
            const upload = slowly(carol, 6);
            await delay(1_000);
            await signOut(carol);
            assert.equal((await upload).status, 401);
        })(),
        // A stolen bearer cannot start an upload either.
        (async () => {
            const next = await renew(dave);
            await delay(31_000);
            assert.equal((await slowly(dave, 1)).status, 401);
            assert.equal(await reads(next), 401);
        })()
    ]);
}

async function signOut(credential) {
    const outgoing = request({ host: "127.0.0.1", port, method: "DELETE", path: community + "/membership/session", agent: false,
        headers: { host: "intercord.test", "x-forwarded-proto": "https", authorization: "Bearer " + credential } });
    outgoing.end();
    const [response] = await once(outgoing, "response");
    response.resume();
    assert.equal(response.statusCode, 204);
}

async function run() {
    const options = { flag: "wx", mode: 0o400 };
    await writeFile("public", Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"), options);
    await writeFile("admission", randomBytes(32), options);
    process.stdout.write("keys\n");
    for await (const line of createInterface({ input: process.stdin })) {
        if (line === "stop") return;
        const [phase, bound] = line.split(" ");
        port = Number(bound);
        // The gateway answers 503 until its worker is connected.
        while ((await call("GET", "/health")).status === 503) await delay(100);
        await { flood, sessions }[phase]();
        process.stdout.write("done\n");
    }
}

// Rust reports the expected phase and the line that this prints.
run().then(() => process.exit(0), error => fail(import.meta.url, error));
