// Run only under units.sh. Signs its own identity proofs with the key that the
// test installed as the sign-in service's, and speaks to the gateway as the web
// server in front of it would.
//   node people.mjs KEY SETTINGS STATE join CODE | resume | post TEXT | read TEXT | upload [SESSION]
// With WEB=1 it goes through the web server.
import assert from "node:assert/strict";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { json } from "node:stream/consumers";

const [keyFile, settingsFile, stateFile, action, value] = process.argv.slice(2);
const key = createPrivateKey(readFileSync(keyFile));
const settings = Object.fromEntries(readFileSync(settingsFile, "utf8").trim().split("\n").map(line => line.split("=")));
const { INTERCORD_ORIGIN: origin, INTERCORD_ID_ISSUER: issuer, INTERCORD_COMMUNITY_ID: id } = settings;
const community = "/v1/communities/" + id, messages = "/v1/channels/general/messages";
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) :
    { member: "m_" + randomBytes(32).toString("base64url"), discord: "810000000000000001" };

const way = process.env.WEB ? { host: "127.0.0.1", port: 418 } : { socketPath: "/run/intercord-gateway/web.sock" };

async function call(method, path, body, credential) {
    const headers = { host: origin.slice(8), "x-forwarded-proto": "https" };
    if (credential) headers.authorization = "Bearer " + credential;
    if (body) headers["content-type"] = "application/json";
    const outgoing = request({ ...way, method, path, headers, agent: false, signal: AbortSignal.timeout(10_000) });
    outgoing.end(body && JSON.stringify(body));
    const [response] = await once(outgoing, "response");
    return { status: response.statusCode, body: await json(response) };
}

function signIn(intent) {
    const iat = Date.now();
    const payload = "icp2." + Buffer.from(JSON.stringify({
        iss: issuer, aud: origin, community_id: id, discord_id: state.discord, sub: state.member,
        jti: randomBytes(32).toString("base64url"), iat, exp: iat + 100_000, intent
    })).toString("base64url");
    const proof = payload + "." + sign(null, Buffer.from(payload), key).toString("base64url");
    return call("POST", community + "/membership/resume", { proof });
}

if (action === "join") {
    const { status, body } = await signIn("join");
    assert.equal(status, 200);
    const { admission, revision } = body;
    const denied = await call("POST", community + "/membership/join", { admission, revision });
    assert.equal(denied.status, 403);
    const again = (await signIn("join")).body;
    const joined = await call("POST", community + "/membership/join", { admission: again.admission, revision: again.revision, invite: value });
    assert.equal(joined.status, 200);
    state.credential = joined.body.credential;
} else if (action === "resume") {
    const { status, body } = await signIn("resume");
    assert.equal(status, 200);
    state.credential = body.credential;
} else if (action === "post") {
    const { status } = await call("POST", messages, { content: value, nonce: randomBytes(8).toString("hex") }, state.credential);
    assert.ok(status >= 200 && status < 300, "status " + status);
} else if (action === "read") {
    const { status, body } = await call("GET", messages, undefined, state.credential);
    assert.equal(status, 200);
    assert.ok(body.some(message => message.content === value), "the message is missing");
} else if (action === "upload") {
    // Prints the status and how many bytes were taken. The file is sent only
    // after half a second, so a stranger is refused before it.
    const body = JSON.stringify({
        channel: "general", nonce: randomBytes(8).toString("hex"), filename: "notes.txt", contentType: "text/plain",
        data: randomBytes(3_000_000).toString("base64")
    });
    const headers = { host: origin.slice(8), "x-forwarded-proto": "https", "content-type": "application/json", "content-length": body.length };
    const session = value ?? state.credential;
    if (session !== "none") headers.authorization = "Bearer " + session;
    const outgoing = request({ ...way, method: "POST", path: community + "/attachments", headers, agent: false, signal: AbortSignal.timeout(20_000) }).on("error", () => {});
    outgoing.flushHeaders();
    const answered = once(outgoing, "response");
    const early = await Promise.race([answered, new Promise(done => setTimeout(done, 500))]);
    if (!early) outgoing.end(body);
    const [{ statusCode }] = await answered;
    console.log(statusCode + (early ? " before the file" : " after the file"));
    process.exit(0);
} else {
    throw new Error("Unknown action");
}
writeFileSync(stateFile, JSON.stringify(state));
