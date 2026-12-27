// Linux-only process boundary check. No OAuth request: the service
// is probed through the signed-out page only. Use new disposable files only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { createServer as createTlsServer } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createDiscordIdentity } from "../../src/discordIdentity.mjs";
import { startIdentity } from "../../src/startIdentity.mjs";
import { local, materials } from "../../test/productPeer.mjs";

const totals = "intercord-id: Discord token revocations since start: 0 failed, 0 unknown, 0 succeeded\n";
const script = fileURLToPath(new URL("../../src/startIdentity.mjs", import.meta.url));

async function reservePort() {
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address();
    await listener[Symbol.asyncDispose]();
    return port;
}

test("standalone provider startup: pinned TLS entry, no output except totals and a rejected field, rejected env and unsafe custody", { timeout: 30_000 }, async t => {
    const directory = await mkdtemp(join(process.cwd(), ".identity-start-"));
    const files = [];
    t.after(async () => {
        await chmod(directory, 0o700);
        for (const file of files) await unlink(file);
        await rmdir(directory);
    });
    const { config, keys, ca } = materials();
    const port = config.port = await reservePort();
    const entries = {
        "signing-key": keys.signingSeed, "member-key": keys.memberKey, "session-key": keys.sessionKey,
        "cert.pem": keys.cert, "key.pem": keys.key, "identity.json": JSON.stringify(config) + "\n"
    };
    for (const [name, data] of Object.entries(entries)) {
        const file = join(directory, name);
        await writeFile(file, data, { flag: "wx", mode: 0o400 });
        files.push(file);
    }
    for (const key of Object.values(keys)) key.fill(0);
    await chmod(directory, 0o500);

    async function run(env, accepted, form = 'action="/sign-in"', report = accepted ? totals : "") {
        const child = spawn(process.execPath, [script, "--serve", directory], {
            env, stdio: ["ignore", "pipe", "pipe"], timeout: 5000, killSignal: "SIGKILL"
        });
        const closed = once(child, "close");
        let stdout = "", stderr = "";
        child.stdout.on("data", chunk => stdout += chunk);
        child.stderr.on("data", chunk => stderr += chunk);
        try {
            if (accepted) {
                let res;
                for (let i = 0; i < 100 && !res && child.exitCode === null; i++) {
                    try {
                        res = await local({ ca, port }, "/pair");
                    } catch (error) {
                        if (error.code !== "ECONNREFUSED") throw error;
                        await delay(25);
                    }
                }
                const other = form === 'name="handle"' ? 'action="/sign-in"' : 'name="handle"';
                assert.ok(res?.status === 200 && res.body.includes(form) && !res.body.includes(other) && res.headers["cache-control"] === "no-store");
                child.kill("SIGTERM");
            }
            assert.deepEqual(await closed, [accepted ? 0 : 1, null]);
            assert.deepEqual([stdout, stderr], ["", report]);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await closed;
        }
    }
    const refused = place => run({}, false, undefined, "identity.json rejected: " + place + "\n");
    async function configure(value, raw = JSON.stringify(value) + "\n") {
        const file = join(directory, "identity.json");
        await chmod(directory, 0o700);
        await unlink(file);
        await writeFile(file, raw, { flag: "wx", mode: 0o400 });
        await chmod(directory, 0o500);
    }
    await run({}, true);
    // The longest valid list must fit the size limit on identity.json.
    const { origin, domain, communityId, name, ...service } = config;
    const destinations = Array.from({ length: 16 }, (_, i) => {
        const host = ("a".repeat(63) + ".").repeat(3) + String(i).padStart(44, "a") + "." + origin.split(".").at(-1);
        assert.equal(host.length, 253);
        return { origin: "https://" + host, domain: host, communityId, name: "\u{1f3ae}".repeat(100) };
    });
    await configure({ ...service, destinations });
    await run({}, true, 'name="handle"');
    await configure({ ...service, destinations: [...destinations.slice(1), destinations[1]] });
    await refused("entry 16, communityId");
    await configure({ ...config, clientSecret: "unsupported" });
    await refused("keys");
    await configure({ ...config, port: 0 });
    await refused("port");
    await configure(config, JSON.stringify(config, null, 4) + "\n");
    await refused("format");
    await configure(config, '{"issuer": private}');
    await refused("format");
    await configure(config, " ".repeat(20_481));
    await refused("size");
    await configure(config);
    await run({ INTERCORD_TEST_ACTOR: "alice" }, false);
    await chmod(join(directory, "session-key"), 0o600);
    await run({}, false);
    await chmod(join(directory, "session-key"), 0o400);
    await chmod(directory, 0o700);
    await run({}, false);
});

test("a Unix socket takes the place of the port", async t => {
    const folder = await mkdtemp(join(tmpdir(), "identity-"));
    t.after(() => rmdir(folder));
    const { config: { port, ...config }, keys, ca } = materials();
    const socket = join(folder, "web.sock");
    const app = await startIdentity({ ...config, socket }, keys);
    t.after(app.close);
    assert.equal((await stat(socket)).mode & 0o777, 0o660);
    assert.equal((await local({ ca, socketPath: socket }, "/pair")).status, 200);
    app.close();
    await app.closed;
    await assert.rejects(stat(socket), { code: "ENOENT" });
    // In a folder of everybody, or of a group, others could take its place.
    for (const mode of [0o777, 0o1777, 0o770]) {
        await chmod(folder, mode);
        await assert.rejects(startIdentity({ ...config, socket }, keys), { report: "identity.json rejected: socket" });
    }
});

// A connection that is already broken has no addresses either, so a missing one
// may count only where no connection has any.
test("only a Unix socket may do without addresses", async t => {
    const folder = await mkdtemp(join(tmpdir(), "identity-"));
    t.after(() => rmdir(folder));
    const { config: { issuer, clientId, origin, domain, communityId, name }, keys, ca } = materials();
    const { signingSeed, memberKey, sessionKey, cert, key } = keys;
    for (const unixSocket of [false, true]) {
        const app = createDiscordIdentity({
            issuer, clientId, signingSeed, memberKey, sessionKey, clock: Date.now, unixSocket,
            destination: { origin, domain, communityId, name }
        });
        t.after(() => app.dispose());
        for (const socketPath of [undefined, join(folder, "web.sock")]) {
            const server = createTlsServer({ cert, key, minVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"] }, app.handler);
            server.listen(socketPath ? { path: socketPath } : { host: "127.0.0.1", port: 0 });
            await once(server, "listening");
            const { status } = await local({ ca, socketPath, port: server.address().port }, "/pair");
            await server[Symbol.asyncDispose]();
            assert.equal(status, unixSocket === Boolean(socketPath) ? 200 : 403, JSON.stringify({ unixSocket, socketPath }));
        }
    }
});
