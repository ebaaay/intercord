// Linux-only, opt-in process boundary check. No OAuth request: the service
// is probed through the signed-out page only. Use new disposable files only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { local, materials } from "../../test/productPeer.mjs";

const script = fileURLToPath(new URL("../../src/startIdentity.mjs", import.meta.url));

async function reservePort() {
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address();
    await listener[Symbol.asyncDispose]();
    return port;
}

test("standalone provider startup: pinned TLS entry, no output, rejected env and unsafe custody", { timeout: 20_000 }, async t => {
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

    async function run(env, accepted) {
        const child = spawn(process.execPath, [script, "--serve", directory], {
            env, stdio: ["ignore", "pipe", "pipe"], timeout: 5000, killSignal: "SIGKILL"
        });
        const closed = once(child, "close");
        let bytes = 0;
        child.stdout.on("data", chunk => bytes += chunk.length);
        child.stderr.on("data", chunk => bytes += chunk.length);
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
                assert.ok(res?.status === 200 && res.body.includes('action="/sign-in"') &&
                    !res.body.includes('name="handle"') && res.headers["cache-control"] === "no-store");
                child.kill("SIGTERM");
            }
            assert.deepEqual(await closed, [accepted ? 0 : 1, null]);
            assert.equal(bytes, 0);
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await closed;
        }
    }
    await run({}, true);
    await run({ INTERCORD_TEST_ACTOR: "alice" }, false);
    await chmod(join(directory, "session-key"), 0o600);
    await run({}, false);
    await chmod(join(directory, "session-key"), 0o400);
    await chmod(directory, 0o700);
    await run({}, false);
});
