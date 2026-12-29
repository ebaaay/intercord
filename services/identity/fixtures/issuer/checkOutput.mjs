// Linux-only process check of what a running service prints. It starts
// the real program from a copy of its source. Only the copy's oauth4webapi is
// replaced: the replacement re-exports the locked package and simulates
// discord.com, so nothing reaches the network. Use new disposable files only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { browser, callback, discord, enterCode, materials, pairingCode, random } from "../../test/productPeer.mjs";

const source = fileURLToPath(new URL("../../src", import.meta.url));
const totals = (failed, revoked) =>
    "intercord-id: Discord token revocations since start: " + failed + " failed, 0 unknown, " + revoked + " succeeded\n";

async function reservePort() {
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address();
    await listener[Symbol.asyncDispose]();
    return port;
}

// Discord signs Alice in and gives `revocation` as its answer to every one, after
// a wait if it has a third value.
// `minute` replaces the real reporting interval.
const refusal = [401, { error: "invalid_client" }];
const standIn = (minute, revocation) => `
export * from ${JSON.stringify(import.meta.resolve("oauth4webapi"))};
const answers = {
    "/api/oauth2/token": [200, { access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 300, scope: "identify" }],
    "/api/v10/users/@me": [200, { id: "810000000000000001", username: "alice" }],
    "/api/oauth2/token/revoke": ${JSON.stringify(revocation)}
};
globalThis.fetch = async url => {
    const [status, body, wait] = answers[url.slice(${discord.length})];
    if (wait) await new Promise(done => setTimeout(done, wait));
    return Object.defineProperty(Response.json(body, { status }), "url", { value: url });
};
const every = setInterval;
globalThis.setInterval = (run, ms) => every(run, ms === 60_000 ? ${minute} : ms);
`;

async function start(t, minute, revocation = refusal) {
    const directory = await mkdtemp(join(process.cwd(), ".identity-output-"));
    const custody = join(directory, "custody"), dependency = join(directory, "node_modules", "oauth4webapi");
    t.after(async () => {
        await chmod(custody, 0o700);
        await rm(directory, { recursive: true });
    });
    await cp(source, join(directory, "src"), { recursive: true });
    await mkdir(dependency, { recursive: true });
    await writeFile(join(dependency, "package.json"), '{"type":"module","exports":"./index.js"}');
    await writeFile(join(dependency, "index.js"), standIn(minute, revocation));

    const { config, keys, ca } = materials();
    config.port = await reservePort();
    await mkdir(custody);
    for (const [name, data] of Object.entries({
        "signing-key": keys.signingSeed, "member-key": keys.memberKey, "session-key": keys.sessionKey,
        "cert.pem": keys.cert, "key.pem": keys.key, "identity.json": JSON.stringify(config) + "\n"
    })) await writeFile(join(custody, name), data, { flag: "wx", mode: 0o400 });
    await chmod(custody, 0o500);

    const child = spawn(process.execPath, [join(directory, "src", "startIdentity.mjs"), "--serve", custody], {
        env: {}, stdio: ["ignore", "pipe", "pipe"], timeout: 20_000, killSignal: "SIGKILL"
    });
    t.after(() => child.kill("SIGKILL"));
    const output = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].on("data", chunk => output[name] += chunk);
    const exited = once(child, "exit");
    const client = { ca, port: config.port };

    async function page() {
        for (let i = 0; ; i++) {
            try {
                return await browser(client).page("/pair");
            } catch (error) {
                if (error.code !== "ECONNREFUSED" || child.exitCode !== null || i === 200) throw error;
                await delay(25);
            }
        }
    }
    async function signIn() {
        await page();
        const b = browser(client);
        const first = await enterCode(b, await pairingCode(client));
        const { location } = await b.page("/sign-in", { nonce: first.nonce });
        const state = new URL(location).searchParams.get("state");
        assert.equal((await b.page(callback + "?" + new URLSearchParams({ code: random(), iss: discord, state }))).location, "/pair");
        assert.ok((await b.page("/pair")).body.includes("@alice"));
    }
    async function stop() {
        child.kill("SIGTERM");
        assert.deepEqual(await exited, [0, null]);
    }
    return { child, output, page, signIn, stop };
}

test("program output: one line of totals within the interval, and no repeat", { timeout: 30_000 }, async t => {
    const s = await start(t, 100);
    await s.signIn();
    for (let i = 0; i < 100 && !s.output.stderr; i++) await delay(50);
    await delay(400);
    assert.deepEqual(s.output, { stdout: "", stderr: totals(1, 0) });
    await s.stop();
    assert.deepEqual(s.output, { stdout: "", stderr: totals(1, 0) });
});

test("program output: a stop before the first interval still prints the totals", { timeout: 30_000 }, async t => {
    const s = await start(t, 60_000);
    await s.signIn();
    assert.equal(s.output.stderr, "");
    const ended = once(s.child, "close");
    await s.stop();
    await ended;
    assert.deepEqual(s.output, { stdout: "", stderr: totals(1, 0) });
});

test("program output: a clean stop prints the totals when every revocation succeeded", { timeout: 30_000 }, async t => {
    const s = await start(t, 100, [200, {}]);
    await s.signIn();
    await s.signIn();
    await delay(400);
    assert.equal(s.output.stderr, "");
    const ended = once(s.child, "close");
    await s.stop();
    await ended;
    assert.deepEqual(s.output, { stdout: "", stderr: totals(0, 2) });
});

test("program output: more signals while stopping lose neither the last revocation nor the totals", { timeout: 30_000 }, async t => {
    const s = await start(t, 60_000, [200, {}, 1000]);
    await s.signIn();
    const ended = once(s.child, "close");
    const stopped = s.stop();
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGINT"]) {
        await delay(100);
        assert.equal(s.child.exitCode, null);
        s.child.kill(signal);
    }
    await stopped;
    await ended;
    assert.deepEqual(s.output, { stdout: "", stderr: totals(0, 1) });
});

test("program output: closing the terminal is a clean stop too", { timeout: 30_000 }, async t => {
    const s = await start(t, 60_000, [200, {}, 1000]);
    await s.signIn();
    const ended = once(s.child, "close");
    s.child.kill("SIGHUP");
    assert.deepEqual(await ended, [0, null]);
    assert.deepEqual(s.output, { stdout: "", stderr: totals(0, 1) });
});

test("program output: a closed standard error does not stop the service", { timeout: 30_000 }, async t => {
    const s = await start(t, 100);
    await s.page();
    s.child.stderr.destroy();
    await s.signIn();
    await delay(1000);
    assert.equal(s.child.exitCode, null);
    assert.equal((await s.page()).status, 200);
    await s.stop();
});
