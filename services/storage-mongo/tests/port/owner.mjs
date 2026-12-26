// Run only under owner_invite.rs and restore.rs, in their private fixture
// directory. Signs its own identity proofs and speaks to the real gateway as its
// TLS proxy would.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";

const id = "0194ad36-298f-7b7a-aee5-a860e50fef23";
const community = "/v1/communities/" + id;
const messages = "/v1/channels/general/messages";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const owner = { member: "m_" + randomBytes(32).toString("base64url"), discord: "810000000000000001" };
const stranger = { member: "m_" + randomBytes(32).toString("base64url"), discord: "810000000000000002" };
let port;

async function call(method, path, body, credential) {
    const headers = { host: "intercord.test", "x-forwarded-proto": "https" };
    if (credential) headers.authorization = "Bearer " + credential;
    if (body) headers["content-type"] = "application/json";
    const outgoing = request({ host: "127.0.0.1", port, method, path, headers, agent: false, signal: AbortSignal.timeout(8000) });
    outgoing.end(body && JSON.stringify(body));
    const [response] = await once(outgoing, "response");
    return { status: response.statusCode, body: response.statusCode === 204 ? null : await json(response) };
}

function proof({ member, discord }, intent) {
    const iat = Date.now();
    const payload = "icp2." + Buffer.from(JSON.stringify({
        iss: "https://id.intercord.test", aud: "https://intercord.test", community_id: id, discord_id: discord,
        sub: member, jti: randomBytes(32).toString("base64url"), iat, exp: iat + 100_000, intent
    })).toString("base64url");
    return payload + "." + sign(null, Buffer.from(payload), privateKey).toString("base64url");
}

const signIn = (person, intent) => call("POST", community + "/membership/resume", { proof: proof(person, intent) });

async function join(person, invite) {
    const { status, body } = await signIn(person, "join");
    assert.equal(status, 200);
    assert.equal(body.state, "inactive");
    const { admission, revision } = body;
    return call("POST", community + "/membership/join", { admission, revision, ...invite && { invite } });
}

async function open() {
    const { status, body } = await call("GET", community);
    assert.equal(status, 200);
    assert.equal(body.name, "Retro Games");
    return body.membership.direct;
}

const phases = {
    async before(invite) {
        // The client asks for a code while this is false.
        assert.equal(await open(), false);
        assert.equal((await join(stranger)).status, 403);
        assert.equal((await join(stranger, randomBytes(32).toString("base64url"))).status, 403);
        const joined = await join(owner, invite);
        assert.equal(joined.status, 200);
        const own = joined.body.credential;
        assert.equal((await call("GET", community + "/ownership", undefined, own)).body.owner, owner.member);
        assert.equal((await call("GET", community + "/roles", undefined, own)).status, 200);

        assert.equal(await open(), true);
        assert.equal((await join(stranger, invite)).status, 403);
        const other = (await join(stranger)).body.credential;
        assert.equal((await call("GET", community + "/ownership", undefined, other)).body.owner, owner.member);
        assert.equal((await call("GET", community + "/roles", undefined, other)).status, 403);
        const post = { content: "First post", nonce: "first" };
        assert.ok((await call("POST", messages, post, own)).status < 300);
    },
    async after() {
        const { status, body } = await signIn(owner, "resume");
        assert.equal(status, 200);
        const page = await call("GET", messages, undefined, body.credential);
        assert.equal(page.body.at(-1).content, "First post");
        assert.equal((await call("GET", community + "/roles", undefined, body.credential)).status, 200);
    },
    // A community from a backup, on a host with new gateway keys.
    async restored(...people) {
        const [bob, cara, dan] = people.map(person => {
            const [member, discord] = person.split(":");
            return { member, discord };
        });
        const { status, body } = await signIn(cara, "resume");
        assert.equal(status, 200);
        const own = body.credential;
        const page = await call("GET", messages + "?limit=50&attachments=1", undefined, own);
        assert.equal(page.status, 200);
        assert.equal(page.body.messages.length, 3);
        assert.ok(page.body.messages.some(message => message.content === "a private message"));
        const [file] = page.body.messages.flatMap(message => message.attachments ?? []);
        const read = await call("GET", community + "/attachments/" + file.id, undefined, own);
        assert.equal(read.status, 200);
        assert.equal((await call("GET", community + "/ownership", undefined, own)).body.owner, bob.member);
        const post = { content: "Back again", nonce: "back-again" };
        assert.ok((await call("POST", messages, post, own)).status < 300);
        assert.equal((await call("GET", messages, undefined, own)).body.at(-1).content, "Back again");
        // Not without signing in, and not for someone who was kicked.
        assert.equal((await call("GET", messages)).status, 401);
        assert.equal((await signIn(dan, "resume")).status, 403);
        assert.equal((await signIn(dan, "join")).body.revision, 2);
    }
};

async function run() {
    const options = { flag: "wx", mode: 0o400 };
    await writeFile("public", Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"), options);
    await writeFile("admission", randomBytes(32), options);
    process.stdout.write("keys\n");
    for await (const line of createInterface({ input: process.stdin })) {
        if (line === "stop") return;
        const [phase, bound, ...rest] = line.split(" ");
        port = Number(bound);
        // The gateway answers 503 until its worker is connected.
        while ((await call("GET", "/health")).status === 503) await new Promise(done => setTimeout(done, 100));
        await phases[phase](...rest);
        process.stdout.write(phase + "\n");
    }
}

// Rust reports only the expected phase. Print a status mismatch at most.
run().then(() => process.exit(0), error => {
    process.stdout.write("failed " + (error.stack ?? "").match(/owner\.mjs:\d+/)?.[0] + "\n");
    process.exit(1);
});
