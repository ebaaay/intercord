// Run only under desktop.rs, in its private fixture directory.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, request } from "node:https";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { createDesktopAcceptance } from "../../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import { startDiscordIssuer } from "../../../identity/fixtures/issuer/discordAcceptance.mjs";
import { ephemeralTls } from "../../../identity/test/ephemeralTls.mjs";
import { createHostProxy, encode, leaks } from "./hostProxy.mjs";

const host = "intercord.test";
const loopback = "127.0.0.1";
const id = "0194ad36-298f-7b7a-aee5-a860e50fef23";
const community = "/v1/communities/" + id;
const discordIds = ["810000000000000001", "810000000000000002"];

const traffic = createHostProxy(host);

function checkTraffic(secrets) {
    assert.ok(secrets.size > 0);
    for (const secret of secrets) {
        const inner = encode(JSON.stringify({ secret }), "base64url");
        for (const text of [secret, encode(secret, "hex"), inner, encode(inner, "base64url")]) {
            assert.ok(leaks(["x." + text + ".x"], [secret]));
        }
    }
    assert.ok(!leaks(traffic.received, secrets));
    assert.ok(!traffic.received.some(text => /^(?:cookie|x-fixture-.*)$/i.test(text)));
    const accounts = traffic.received.join("\n").matchAll(/"proof":"icp2\.([\w-]+)\.[\w-]{86}"/g).map(([, payload]) => {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        assert.deepEqual(Object.keys(claims), ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
        return claims.discord_id;
    });
    assert.deepEqual([...new Set(accounts)].sort(), discordIds);
}

async function open(route, path, headers = {}, method = "GET", body = undefined) {
    const req = request({
        host: loopback, port: route.gatewayPort, servername: host, headers: { host, ...headers },
        agent: false, ca: route.gatewayCA, path, method, signal: AbortSignal.timeout(6000)
    });
    req.end(body);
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
    const { credentials, ended } = traffic;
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

// The owner renames the community through the host's own route. Of the four
// sessions so far, two ended with the old worker and one is not the owner's.
async function rename(route, name) {
    const settings = community + "/settings";
    const owners = [], others = [];
    for (const authorization of [...traffic.credentials]) {
        const response = await open(route, community + "/directory", { authorization });
        const directory = await json(response);
        if (response.statusCode === 200) (directory.head.can.manageCommunity ? owners : others).push(authorization);
        else assert.equal(response.statusCode, 401);
    }
    assert.ok(owners.length === 1 && others.length === 1);
    const refused = await open(route, settings, { authorization: others[0] });
    refused.resume();
    assert.equal(refused.statusCode, 403);
    const [authorization] = owners;
    const { revision, ...current } = await json(await open(route, settings, { authorization }));
    const body = JSON.stringify({ ...current, name, revision, request_id: "rename" });
    const saved = await open(route, settings, { authorization, "content-type": "application/json" }, "PUT", body);
    assert.deepEqual(await json(saved), { revision: revision + 1, retry: false });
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
        signIn: { version: 1, issuer: "https://id.intercord.test" },
        historyPagination: { version: 1 },
        invites: { version: 1 },
        messageAttachments: { version: 1 },
        forumPagination: { version: 1 },
        memberDirectory: { version: 1 },
        attachmentLimits: { version: 1, maxFileBytes: 1048576, maxFilesPerMessage: 2 }
    });
}

async function run() {
    assert.equal(process.env.HOME, process.cwd());
    const lines = createInterface({ input: process.stdin, terminal: false });
    const commands = lines[Symbol.asyncIterator]();
    const tls = ephemeralTls(host);
    let issuer, desktop;
    const server = createServer(tls, traffic.handler);
    server.on("upgrade", traffic.upgrade);
    try {
        issuer = await startDiscordIssuer();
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
            traffic.backend = Number(match[2]);
            assert.ok(traffic.backend <= 65535);
            await ready(route);
            process.stdout.write("discovery\n");
            if (phase === "before") {
                await desktop.beforeRestart();
                assert.ok(traffic.liveSockets > 0);
            } else await desktop.afterRestart({ ...route, checkSessions: () => checkSessions(route), rename: name => rename(route, name) });
            checkTraffic(issuer.secrets);
            traffic.backend = undefined;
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
