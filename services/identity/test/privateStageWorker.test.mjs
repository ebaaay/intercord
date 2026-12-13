import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { request } from "node:https";
import { Server } from "node:net";
import { text } from "node:stream/consumers";
import test from "node:test";

import { ephemeralTls } from "./ephemeralTls.mjs";

const host = "login.example", local = "127.0.0.1", origin = "https://" + host;
const issuer = "https://fixture-team.cloudflareaccess.com", audience = "a".repeat(64), kid = "b".repeat(64);
const { ca, cert, key } = ephemeralTls(host);
const certSha256 = createHash("sha256").update(new X509Certificate(cert).raw).digest("hex");
const signer = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = [{ ...signer.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }];
const keyUrl = issuer + "/cdn-cgi/access/certs";
const unavailable = () => { throw new Error("Private error"); };

function check(name, run) {
    test("stage worker: " + name, { timeout: 8000 }, async t => {
        const hooks = [t.mock.method(globalThis, "fetch", unavailable),
            ...["error", "info", "log", "warn", "debug"].map(key => t.mock.method(console, key, unavailable))];
        const listen = t.mock.method(Server.prototype, "listen", unavailable);
        const { runPrivateStageWorker } = await import("../src/privateStageWorker.mjs");
        assert.equal(listen.mock.callCount(), 0);
        listen.mock.restore();
        t.after(() => assert.ok(hooks.every(hook => !hook.mock.callCount())));
        await run(t, runPrivateStageWorker);
    });
}

function fixture(port) {
    const operator = port !== undefined, mode = operator ? "operator-check" : "readiness";
    const runtime = Object.assign(new EventEmitter(), {
        argv: ["node", "worker", mode], execArgv: [], platform: "linux", env: {},
        getuid: () => 1000, geteuid: () => 1000, getgid: () => 1000, getegid: () => 1000, getgroups: () => [1000]
    });
    const options = { mode, issuer, audience, loginOrigin: origin, certSha256 };
    if (operator) Object.assign(options, {
        clientId: "101", destination: { origin: "https://chat.example", communityId: "retro", name: "Arcade", domain: "games.example" },
        localAddress: local, connectorAddresses: [local], port
    });
    const records = new Map(), calls = [], writes = [], closed = [];
    const ready = Promise.withResolvers(), handle = Promise.withResolvers();
    const status = "NoNewPrivs:\t1\nCapPrm:\t0000\nCapEff:\t0000\nCapInh:\t0000\nCapAmb:\t0000\n";
    const config = Buffer.from(JSON.stringify(options) + "\n");
    for (const fd of operator ? [3, 4, 5, 6, 7, 8] : [3, 4, 5]) {
        const bytes = [config, cert, key][fd - 3];
        records.set(fd, {
            dev: 1n, ino: BigInt(fd), mode: bytes ? 0o100400n : 0o10600n, nlink: 1n, uid: 1000n,
            size: BigInt(bytes?.length ?? 0), mtimeNs: 0n, ctimeNs: 0n, isFile: () => !!bytes, isFIFO: () => !bytes,
            bytes, flags: bytes ? "0100000" : fd === 6 ? "04000" : "04001"
        });
    }
    const pipe = new EventEmitter();
    pipe.destroy = () => { closed.push(6); pipe.emit("close", false); };
    const files = {
        constants: { O_NONBLOCK: 0o4000 },
        readdirSync: () => [...records.keys()].map(String),
        readlinkSync(path) {
            const fd = Number(path.split("/").at(-1));
            return fd <= 2 ? "/dev/null" : "pipe:[" + records.get(fd).ino + "]";
        },
        fstatSync(fd) {
            if (!records.has(fd) || closed.includes(fd)) return unavailable();
            return { ...records.get(fd) };
        },
        readFileSync(path) {
            if (path === "/proc/self/status") return status;
            const fd = Number(path.split("/").at(-1));
            return "flags:\t" + records.get(fd).flags + "\n";
        },
        readSync(fd, buffer, offset, size, position) {
            if (fd === 6) throw Object.assign(new Error(), { code: "EAGAIN" });
            if (fd === 5) files.capturedKey = buffer;
            return records.get(fd).bytes.copy(buffer, offset, position, position + size);
        },
        writeSync(fd, buffer) {
            assert.ok(fd === 7 || fd === 8);
            writes.push([fd, Buffer.from(buffer)]);
            if (fd === 8) ready.resolve();
            if (fd === 7 && buffer.length === 43) handle.resolve(buffer.toString());
            return buffer.length;
        },
        closeSync(fd) { closed.push(fd); }
    };
    const system = {
        runtime, files,
        Socket: class { constructor({ fd }) { assert.equal(fd, 6); return pipe; } },
        fetch(url, init) {
            const { method, redirect, credentials, cache, signal } = init;
            calls.push([method, url, redirect, credentials, cache]);
            assert.ok(signal instanceof AbortSignal && !signal.aborted);
            const body = url === keyUrl ? { keys } : method === "GET" ? { id: "202" }
                : { token_type: "Bearer", scope: "identify", access_token: "private-token", expires_in: 60 };
            return Object.defineProperty(Response.json(body), "url", { value: url });
        }
    };
    return { system, pipe, records, runtime, files, calls, writes, closed, config, ready: ready.promise, handle: handle.promise };
}

check("no default mode, ambient settings, elevated process, inherited terminal or capability", async (_, run) => {
    for (const change of [
        { argv: [] }, { argv: ["node", "worker", "operator-check"] }, { argv: ["node", "worker", "readiness", "extra"] },
        { platform: "other" }, { execArgv: ["--use-system-ca"] }, { env: { HTTPS_PROXY: "unused" } },
        { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }, { getuid: () => 0, geteuid: () => 0 },
        { geteuid: () => 2000 }, { getgid: () => 0, getegid: () => 0, getgroups: () => [0] },
        { getgroups: () => [0, 1000] }, { getgroups: () => [1000, 1001] }
    ]) {
        const f = fixture();
        Object.assign(f.runtime, change);
        // Keep owner checks satisfied so only the privilege gate can reject root.
        if (change.getuid?.() === 0) for (const record of f.records.values()) record.uid = 0n;
        assert.equal(await run(f.system), false);
        assert.deepEqual(f.calls, []);
    }
    for (const name of ["NoNewPrivs", "CapPrm", "CapEff", "CapAmb", "CapInh", "stdio"]) {
        const f = fixture(), read = f.files.readFileSync;
        if (name === "stdio") f.files.readlinkSync = () => "/dev/tty";
        else f.files.readFileSync = path => read(path).replace(name + ":\t", name + ":\t9");
        assert.equal(await run(f.system), false);
        assert.deepEqual(f.calls, []);
    }
});

check("missing, duplicate, writable, shared, wrong-owner or changed files fail before transport", async (_, run) => {
    for (const fd of [3, 4, 5]) {
        for (const change of [
            null, { uid: 0n }, { mode: 0o100440n }, { mode: 0o100600n }, { nlink: 2n }, { flags: "0100002" },
            { size: 0n }, { size: 65537n }, { isFile: () => false }, { ino: fd === 3 ? 4n : 3n }
        ]) {
            const f = fixture();
            if (change) Object.assign(f.records.get(fd), change);
            else f.records.delete(fd);
            assert.equal(await run(f.system), false);
            assert.deepEqual(f.calls, []);
        }
    }
    const f = fixture(), read = f.files.readSync;
    f.files.readSync = (...args) => { f.records.get(3).mtimeNs++; return read(...args); };
    assert.equal(await run(f.system), false);
    assert.deepEqual(f.calls, []);
});

check("noncanonical config, duplicate pins, unsupported overrides and malformed material are refused", async (_, run) => {
    const source = fixture().config.toString();
    assert.equal(source[0], "{");
    const insertAfterBrace = fragment => "{" + fragment + source.slice(1);
    for (const raw of [
        insertAfterBrace('"mode":"readiness",'), insertAfterBrace('"clientSecret":"unused",'),
        source.replace("readiness", "operator-check"), source.replace(certSha256, "f".repeat(64)),
        source.replace(issuer, issuer + "/"), insertAfterBrace(" "), source + "\n", "null\n", "[]\n", "\uFEFF" + source
    ]) {
        const f = fixture();
        Object.assign(f.records.get(3), { bytes: Buffer.from(raw), size: BigInt(Buffer.byteLength(raw)) });
        assert.equal(await run(f.system), false);
        assert.deepEqual(f.calls, []);
    }
});

check("only distinct nonblocking anonymous pipes with the correct direction and no preloaded commands", async (_, run) => {
    for (const fd of [6, 7, 8]) {
        for (const change of [
            null, { uid: 1n }, { mode: 0o10640n }, { isFIFO: () => false }, { flags: fd === 6 ? "04001" : "04000" },
            { flags: fd === 6 ? "00" : "01" }, { ino: fd === 6 ? 7n : 6n }
        ]) {
            const f = fixture(12400);
            if (change) Object.assign(f.records.get(fd), change);
            else f.records.delete(fd);
            assert.equal(await run(f.system), false);
            assert.deepEqual(f.calls, []);
        }
    }
    for (const invalid of ["named", "extra", "queued", "eof"]) {
        const f = fixture(12400), link = f.files.readlinkSync, read = f.files.readSync;
        if (invalid === "named") f.files.readlinkSync = path => path.endsWith("/6") ? "/tmp/control" : link(path);
        if (invalid === "extra") f.records.set(12, f.records.get(6));
        if (invalid === "queued" || invalid === "eof")
            f.files.readSync = (...args) => args[0] === 6 ? Number(invalid === "queued") : read(...args);
        assert.equal(await run(f.system), false);
        assert.deepEqual(f.calls, []);
        assert.deepEqual(f.writes, []);
    }
});

const expected = (method, url) => [method, url, "error", "omit", "no-store"];

check("preflight opens no listener, erases the key and never enables Discord", async (t, run) => {
    const listen = t.mock.method(Server.prototype, "listen", unavailable);
    const f = fixture();
    assert.equal(await run(f.system), true);
    assert.deepEqual(f.calls, [expected("GET", keyUrl)]);
    assert.equal(listen.mock.callCount(), 0);
    assert.deepEqual(f.closed.sort(), [3, 4, 5]);
    assert.deepEqual(f.writes, []);
    assert.equal(f.runtime.eventNames().length, 0);
    assert.ok(f.files.capturedKey.length && f.files.capturedKey.every(byte => !byte));
});

check("startup cancellation and a stalled issuer cannot leave the operator waiting", async (t, run) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const fault of ["timeout", "SIGINT", "SIGTERM", "SIGHUP", "early", "EOF"]) {
        const f = fixture(12400), entered = Promise.withResolvers();
        f.system.fetch = (_, init) => {
            entered.resolve(init.signal);
            return new Promise(() => {});
        };
        const result = run(f.system);
        const signal = await Promise.race([entered.promise, result]);
        assert.ok(signal instanceof AbortSignal);
        if (fault === "timeout") t.mock.timers.tick(5000);
        else if (fault === "early") f.pipe.emit("data", Buffer.of(1));
        else if (fault === "EOF") f.pipe.emit("end");
        else f.runtime.emit(fault);
        assert.equal(await result, false);
        assert.ok(signal.aborted);
        assert.deepEqual(f.closed.sort(), [3, 4, 5, 6, 7, 8]);
        assert.deepEqual(f.writes, []);
    }
});

async function stage(t, run, setup) {
    const spare = new Server();
    spare.listen({ host: local, port: 0 });
    await once(spare, "listening");
    const { port } = spare.address();
    await new Promise(resolve => spare.close(resolve));
    const f = fixture(port);
    t.after(() => f.runtime.emit("SIGTERM"));
    setup?.(f);
    const result = run(f.system);
    assert.equal(await Promise.race([f.ready, result]), undefined);
    assert.deepEqual(f.writes, [[8, Buffer.of(1)]]);
    assert.ok(f.closed.includes(8));
    return { ...f, result, port };
}

check("disconnect, rotation and output failure retire a live worker without browser traffic", async (t, run) => {
    for (const fault of ["end", "close", "error", "rotate", "write"]) {
        const f = await stage(t, run);
        if (fault === "rotate") f.records.get(5).ctimeNs++;
        else if (fault === "write") {
            f.files.writeSync = () => 0;
            f.pipe.emit("data", Buffer.of(1));
        } else f.pipe.emit(fault);
        assert.equal(await f.result, false);
        assert.deepEqual(f.calls, [expected("GET", keyUrl)]);
        assert.deepEqual(f.closed.sort(), [3, 4, 5, 6, 7, 8]);
        assert.ok(f.writes.every(([, bytes]) => bytes.length === 1));
    }
});

async function send(port, path, form, cookie) {
    const at = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, aud: [audience], sub: "synthetic", type: "app", iat: at, nbf: at, exp: at + 300 };
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
    const head = encode({ alg: "RS256", typ: "JWT", kid }) + "." + encode(claims);
    const jwt = head + "." + sign("sha256", Buffer.from(head), signer.privateKey).toString("base64url");
    const headers = { host, "cf-access-jwt-assertion": jwt };
    const body = form && new URLSearchParams(form).toString();
    if (cookie) headers.cookie = cookie;
    if (body) {
        headers.origin = origin;
        headers["content-type"] = "application/x-www-form-urlencoded";
        headers["content-length"] = Buffer.byteLength(body);
    }
    const req = request({
        host: local, port, path, headers, method: body ? "POST" : "GET", agent: false,
        ca, servername: host, minVersion: "TLSv1.3", signal: AbortSignal.timeout(4000)
    });
    const reply = once(req, "response");
    req.end(body);
    const [res] = await reply;
    assert.ok(res.socket.authorized);
    return { headers: res.headers, body: await text(res) };
}

check("only a full private exchange and intact shutdown can pass, never the status byte alone", async (t, run) => {
    for (const fault of ["none", "stop", "changed", "close", "reader"]) {
        const f = await stage(t, run);
        f.pipe.emit("data", Buffer.of(1));
        const handle = await Promise.race([f.handle, f.result]);
        assert.match(handle, /^[\w-]{43}$/);
        const review = await send(f.port, "/pair", { handle });
        const cookie = review.headers["set-cookie"][0].split(";")[0];
        const nonce = review.body.match(/name="nonce" value="([\w-]{43})"/)[1];
        const approval = await send(f.port, "/consent", { nonce, action: "approve" }, cookie);
        const state = new URL(approval.headers.location).searchParams.get("state");
        const query = new URLSearchParams({ state, code: "private-code", iss: "https://discord.com" });
        const callback = await send(f.port, "/oauth/discord/callback?" + query, undefined, cookie);
        assert.equal(callback.headers.location, "/complete");
        assert.deepEqual(f.calls, [
            expected("GET", keyUrl), expected("POST", "https://discord.com/api/oauth2/token"),
            expected("GET", "https://discord.com/api/v10/users/@me")
        ]);
        const write = f.files.writeSync;
        f.files.writeSync = (fd, bytes) => {
            const sent = write(fd, bytes);
            if (fault === "stop") f.runtime.emit("SIGTERM");
            if (fault === "changed") f.records.get(3).nlink = 0n;
            if (fault === "close") f.files.closeSync = unavailable;
            if (fault === "reader") f.pipe.destroy = () => f.pipe.emit("close", true);
            return sent;
        };
        f.pipe.emit("data", Buffer.of(2));
        assert.equal(await f.result, fault === "none");
        assert.deepEqual(f.writes, [[8, Buffer.of(1)], [7, Buffer.from(handle)], [7, Buffer.of(1)]]);
        assert.ok(f.files.capturedKey.every(byte => !byte));
    }
});
