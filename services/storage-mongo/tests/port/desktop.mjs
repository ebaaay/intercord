// Run only under desktop.rs, in its private fixture directory.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer, get, request as secureRequest } from "node:https";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { createDesktopAcceptance } from "../../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import { createMessageAcceptance } from "../../../../apps/vencord/fixtures/messageAcceptance.mjs";
import { startDiscordIssuer } from "../../../identity/fixtures/issuer/discordAcceptance.mjs";
import { ephemeralTls } from "../../../identity/test/ephemeralTls.mjs";

const host = "intercord.test";
const loopback = "127.0.0.1";
const id = "0194ad36-298f-7b7a-aee5-a860e50fef23";
const community = "/v1/communities/" + id;
const discordIds = ["810000000000000001", "810000000000000002"];

// Everything the clients send to the host, before the proxy drops a header.
// Phoenix has no other network input here, and its worker only hears from
// Phoenix, so a secret missing from this list reached neither of them.
const received = [];
const credentials = new Set();
let ended;

function record(incoming) {
    received.push(incoming.url, ...incoming.rawHeaders);
    const chunks = [], body = received.push("") - 1;
    // Phoenix gets each chunk at once, so keep a body that never finishes too.
    incoming.on("data", chunk => {
        chunks.push(chunk);
        received[body] = Buffer.concat(chunks).toString();
    });
    const { authorization } = incoming.headers;
    if (authorization) credentials.add(authorization);
    if (incoming.method === "DELETE" && incoming.url === community + "/membership/session") ended = authorization;
}

const encode = (text, encoding) => Buffer.from(text).toString(encoding);

// Proofs and offers carry base64url JSON, so search two decoded layers too,
// and look for each secret as plain text and as hex.
function leaks(messages, secrets) {
    let all = messages.join("\n"), layer = all;
    for (let depth = 0; depth < 2; depth++) {
        layer = (layer.match(/[\w-]{16,}/g) ?? []).map(part => Buffer.from(part, "base64url").toString("latin1")).join("\n");
        all += "\n" + layer;
    }
    const lower = all.toLowerCase();
    return [...secrets].some(secret => all.includes(secret) || lower.includes(encode(secret, "hex")));
}

function checkTraffic(secrets) {
    assert.ok(secrets.size > 0);
    for (const secret of secrets) {
        const inner = encode(JSON.stringify({ secret }), "base64url");
        for (const text of [secret, encode(secret, "hex"), inner, encode(inner, "base64url")]) {
            assert.ok(leaks(["x." + text + ".x"], [secret]));
        }
    }
    assert.ok(!leaks(received, secrets));
    assert.ok(!received.some(text => /^(?:cookie|x-fixture-.*)$/i.test(text)));
    const accounts = received.join("\n").matchAll(/"proof":"icp2\.([\w-]+)\.[\w-]{86}"/g).map(([, payload]) => {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        assert.deepEqual(Object.keys(claims), ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
        return claims.discord_id;
    });
    assert.deepEqual([...new Set(accounts)].sort(), discordIds);
}

// Phoenix's member plug requires its TLS proxy to set both headers. Never
// forward a client-supplied authority, destination, or forwarding chain.
function proxy(port, incoming, outgoing) {
    if (!port || incoming.headers.host !== host || !incoming.url.startsWith("/")) {
        outgoing.destroy();
        return;
    }
    record(incoming);
    if (blocked.has(incoming.headers.authorization)) return outgoing.destroy();
    const headers = { host, "x-forwarded-proto": "https" };
    for (const name of ["authorization", "content-type", "content-length"]) {
        if (incoming.headers[name]) headers[name] = incoming.headers[name];
    }
    const upstream = request({
        host: loopback, port, agent: false, headers,
        method: incoming.method, path: incoming.url, signal: AbortSignal.timeout(8000)
    }, response => {
        response.on("error", () => outgoing.destroy());
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
    });
    upstream.on("error", () => outgoing.destroy());
    outgoing.on("close", () => upstream.destroy());
    incoming.on("error", () => upstream.destroy());
    incoming.pipe(upstream);
}

// The live socket, one TCP stream to Phoenix with the same two proxy headers.
const blocked = new Set(), sockets = new Map();
function upgrade(port, incoming, socket, head) {
    socket.on("error", () => socket.destroy());
    if (!port || incoming.headers.host !== host || !incoming.url.startsWith("/")) return socket.destroy();
    record(incoming);
    const { authorization } = incoming.headers;
    if (blocked.has(authorization)) return socket.destroy();
    const names = ["authorization", "connection", "upgrade", "sec-websocket-key", "sec-websocket-version"];
    const lines = names.filter(name => incoming.headers[name]).map(name => name + ": " + incoming.headers[name]);
    const upstream = connect(port, loopback, () => {
        upstream.write(["GET " + incoming.url + " HTTP/1.1", "host: " + host, "x-forwarded-proto: https", ...lines, "", ""].join("\r\n"));
        upstream.write(head);
        socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => {
        upstream.destroy();
        sockets.delete(socket);
    });
    sockets.set(socket, authorization);
}

// What a scenario may do to the network between one client and the host.
function network(port) {
    return {
        credentials,
        block(authorization) {
            blocked.add(authorization);
            for (const [socket, owner] of sockets) if (owner === authorization) socket.destroy();
        },
        unblock: authorization => blocked.delete(authorization),
        async request({ credential }, method, path, body) {
            const req = secureRequest({
                host: loopback, port, servername: host, agent: false, ca: network.ca, method, path,
                headers: { host, authorization: credential, "content-type": "application/json" }, signal: AbortSignal.timeout(6000)
            });
            req.end(JSON.stringify(body));
            const [response] = await once(req, "response");
            response.resume();
            return response.statusCode;
        }
    };
}

async function open(route, path, headers = {}) {
    const req = get({
        host: loopback, port: route.gatewayPort, servername: host, headers: { host, ...headers },
        agent: false, ca: route.gatewayCA, path, signal: AbortSignal.timeout(6000)
    });
    const [response] = await once(req, "response");
    return response;
}

async function inspect(route, path) {
    const response = await open(route, path);
    const body = await json(response);
    assert.equal(response.headers["cache-control"], "no-store");
    if (response.statusCode === 503) return null;
    assert.equal(response.statusCode, 200);
    return body;
}

// Ask the host itself. Two sessions ended with the old worker and one signed
// out just now. Only the other member's session may still be accepted.
async function checkSessions(route) {
    assert.ok(credentials.size === 4 && credentials.has(ended));
    const accepted = [];
    for (const authorization of [...credentials]) {
        const response = await open(route, community + "/channels", { authorization });
        response.resume();
        if (response.statusCode === 200) accepted.push(authorization);
        else assert.equal(response.statusCode, 401);
    }
    assert.ok(accepted.length === 1 && accepted[0] !== ended);
}

async function ready(route) {
    assert.deepEqual(await inspect(route, "/.well-known/communities"), {
        version: 1, origin: "https://" + host, default: "retro", communities: { retro: id }
    });
    // This route pings the actual MemberStore port and validates its scope.
    const signal = AbortSignal.timeout(20_000);
    let policy = await inspect(route, community);
    while (policy === null) {
        await delay(100, undefined, { signal });
        policy = await inspect(route, community);
    }
    assert.deepEqual(policy, {
        id, name: "Retro Games",
        branding: { version: 1, description: "A community for classic games, hardware and high scores." },
        membership: { version: 1, direct: true },
        historyPagination: { version: 1 },
        messageAttachments: { version: 1 },
        memberMessageActions: { version: 1 },
        attachmentLimits: { version: 1, maxFileBytes: 1048576, maxFilesPerMessage: 2 }
    });
}

async function run() {
    assert.equal(process.env.HOME, process.cwd());
    const lines = createInterface({ input: process.stdin, terminal: false });
    const commands = lines[Symbol.asyncIterator]();
    const tls = ephemeralTls(host);
    let backend, issuer, desktop;
    const server = createServer(tls, (req, res) => proxy(backend, req, res));
    server.on("upgrade", (req, socket, head) => upgrade(backend, req, socket, head));
    try {
        issuer = await startDiscordIssuer();
        const options = { flag: "wx", mode: 0o400 };
        await writeFile("public", issuer.publicKey, options);
        await writeFile("admission", randomBytes(32), options);
        server.listen(0, loopback);
        await once(server, "listening");
        const route = { gatewayCA: tls.ca, gatewayPort: server.address().port };
        network.ca = tls.ca;
        // The other scenario needs old messages, which only the database's owner
        // can add. It asks for them once both members have joined.
        desktop = process.argv[2] !== "messages" ? await createDesktopAcceptance({ ...route, issuer }) :
            await createMessageAcceptance({ ...route, issuer, network: network(route.gatewayPort), async seed() {
                process.stdout.write("joined\n");
                assert.equal((await commands.next()).value, "seeded");
            } });
        process.stdout.write("issuer\n");

        for (const phase of ["before", "after"]) {
            const { value } = await commands.next();
            const match = /^(before|after) ([1-9]\d{0,4})$/.exec(value);
            assert.equal(match?.[1], phase);
            backend = Number(match[2]);
            assert.ok(backend <= 65535);
            await ready(route);
            process.stdout.write("discovery\n");
            if (phase === "before") await desktop.beforeRestart();
            else await desktop.afterRestart({ ...route, checkSessions: () => checkSessions(route) });
            checkTraffic(issuer.secrets);
            backend = undefined;
            process.stdout.write(phase + "\n");
        }
        assert.equal((await commands.next()).value, "stop");
    } finally {
        lines.close();
        desktop?.close();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
        await issuer?.close();
    }
}

// Rust reports only the expected phase. Never print exceptions, assertions,
// HTTP bodies, process output or private credentials.
run().then(() => process.exit(0), () => process.exit(1));
