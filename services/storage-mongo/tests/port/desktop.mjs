// Run only under desktop.rs, in its private fixture directory.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer, get } from "node:https";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { createDesktopAcceptance } from "../../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import { startIssuer } from "../../../identity/fixtures/issuer/acceptance.mjs";
import { ephemeralTls } from "../../../identity/test/ephemeralTls.mjs";

const host = "intercord.test";
const loopback = "127.0.0.1";
const id = "0194ad36-298f-7b7a-aee5-a860e50fef23";

// Phoenix's member plug requires its TLS proxy to set both headers. Never
// forward a client-supplied authority, destination, or forwarding chain.
function proxy(port, incoming, outgoing) {
    if (!port || incoming.headers.host !== host || !incoming.url.startsWith("/")) {
        outgoing.destroy();
        return;
    }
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

async function inspect(route, path) {
    const req = get({
        host: loopback, port: route.gatewayPort, servername: host, headers: { host },
        agent: false, ca: route.gatewayCA, path, signal: AbortSignal.timeout(6000)
    });
    const [response] = await once(req, "response");
    const body = await json(response);
    assert.equal(response.headers["cache-control"], "no-store");
    if (response.statusCode === 503) return null;
    assert.equal(response.statusCode, 200);
    return body;
}

async function ready(route) {
    assert.deepEqual(await inspect(route, "/.well-known/communities"), {
        version: 1, origin: "https://" + host, default: "retro", communities: { retro: id }
    });
    // This route pings the actual MemberStore port and validates its scope.
    const signal = AbortSignal.timeout(20_000);
    const path = "/v1/communities/" + id;
    let policy = await inspect(route, path);
    while (policy === null) {
        await delay(100, undefined, { signal });
        policy = await inspect(route, path);
    }
    assert.deepEqual(policy, {
        id, name: "Retro Games",
        branding: { version: 1, description: "A community for classic games, hardware and high scores." },
        membership: { version: 1, direct: true },
        historyPagination: { version: 1 },
        messageAttachments: { version: 1 },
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
    try {
        issuer = await startIssuer();
        const options = { flag: "wx", mode: 0o400 };
        await writeFile("public", issuer.publicKey, options);
        await writeFile("admission", randomBytes(32), options);
        server.listen(0, loopback);
        await once(server, "listening");
        const route = { gatewayCA: tls.ca, gatewayPort: server.address().port };
        desktop = await createDesktopAcceptance({ ...route, issuer });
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
            else await desktop.afterRestart(route);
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
