import fs from "node:fs";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { launchPrivateStaging } from "./privateStagingLauncher.mjs";

const settings = ["mode", "issuer", "audience", "loginOrigin", "certSha256"];
const operator = [...settings, "clientId", "destination", "localAddress", "connectorAddresses", "port"];
const signals = ["SIGTERM", "SIGINT", "SIGHUP"];

function requireValid(condition) {
    if (!condition) throw new Error();
}

function checkRuntime(runtime, files) {
    const mode = runtime.argv[2];
    requireValid(runtime.platform === "linux" && !runtime.channel && !runtime.execArgv.length && !Object.keys(runtime.env).length &&
        runtime.argv.length === 3 && (mode === "readiness" || mode === "operator-check") &&
        runtime.getuid() > 0 && runtime.getuid() === runtime.geteuid() && runtime.getgid() > 0 &&
        runtime.getgid() === runtime.getegid() && runtime.getgroups().every(group => group === runtime.getgid()));
    const status = files.readFileSync("/proc/self/status", "utf8");
    requireValid(/^NoNewPrivs:\s+1$/m.test(status) && ["CapInh", "CapPrm", "CapEff", "CapAmb"].every(name =>
        new RegExp("^" + name + ":\\s+0+$", "m").test(status)));
    for (const fd of [0, 1, 2]) requireValid(files.readlinkSync("/proc/self/fd/" + fd) === "/dev/null");
    return mode;
}

const inode = stat => stat.dev + ":" + stat.ino;
const snapshot = stat => [inode(stat), stat.uid, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

// Inspect inherited descriptors, not paths from a manifest. The supervisor
// still owns provisioning, the other pipe ends and all cross-process policy.
function claim(files, uid, operatorCheck, owned) {
    const stat = fd => files.fstatSync(fd, { bigint: true });
    const identities = new Set(), locked = new Map();
    const end = operatorCheck ? 8 : 5;
    for (let fd = 3; fd <= end; fd++) {
        const info = stat(fd);
        const flags = files.readFileSync("/proc/self/fdinfo/" + fd, "utf8").match(/^flags:\s+([0-7]+)$/m);
        requireValid(flags && info.uid === BigInt(uid) && !identities.has(inode(info)));
        const bits = Number.parseInt(flags[1], 8);
        requireValid((bits & 3) === (fd >= 7 ? 1 : 0));
        if (fd <= 5) {
            requireValid(info.isFile() && info.nlink === 1n && (info.mode & 0o7777n) === 0o400n &&
                info.size > 0n && info.size <= (fd === 3 ? 4096n : 65536n));
            locked.set(fd, info);
        } else {
            requireValid(info.isFIFO() && (info.mode & 0o7777n) === 0o600n && (bits & files.constants.O_NONBLOCK) &&
                files.readlinkSync("/proc/self/fd/" + fd) === "pipe:[" + info.ino + "]");
        }
        identities.add(inode(info));
        owned.add(fd);
    }

    // The directory FD used to enumerate /proc can already be closed.
    for (const name of files.readdirSync("/proc/self/fd")) {
        const fd = Number(name);
        if (fd <= end) continue;
        try {
            requireValid(!identities.has(inode(stat(fd))));
        } catch (error) {
            if (error.code !== "EBADF") throw error;
        }
    }

    function read(fd) {
        const bytes = Buffer.alloc(Number(locked.get(fd).size));
        try {
            requireValid(files.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length);
            return bytes;
        } catch {
            bytes.fill(0);
            throw new Error();
        }
    }
    return { read, unchanged: () => [...locked].every(([fd, pin]) => snapshot(stat(fd)) === snapshot(pin)) };
}

function configuration(bytes, mode) {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const config = JSON.parse(text);
    const names = mode === "readiness" ? settings : operator;
    // Canonical compact JSON plus one LF also rules out duplicate members.
    requireValid(JSON.stringify(config) + "\n" === text && config.mode === mode && Object.keys(config).length === names.length &&
        names.every(name => Object.hasOwn(config, name)) && (mode === "readiness" || config.port !== 0));
    return config;
}

function empty(files) {
    try {
        files.readSync(6, Buffer.alloc(1), 0, 1, null);
    } catch (error) {
        if (error.code === "EAGAIN") return;
    }
    throw new Error(); // EOF, a queued command or a broken channel
}

function transport(fetch, current, allowed) {
    return (url, { method, headers, body, credentials, redirect, signal }) => {
        requireValid(current() && typeof url === "string" && allowed.has(url) && allowed.get(url) === method &&
            credentials === "omit" &&
            (redirect === "manual" || redirect === "error") && signal instanceof AbortSignal && !signal.aborted);
        return fetch(url, { method, headers, body, signal, credentials: "omit", redirect: "error", cache: "no-store" });
    };
}

// The executable binds these dependencies itself. Nothing in the arguments,
// manifest, browser or control channel can supply a transport or key source.
export async function runPrivateStageWorker({ runtime, files, Socket, fetch }) {
    const controller = new AbortController(), owned = new Set();
    const stop = () => controller.abort();
    let timer, monitor, key, reader, closed, input, output, app;
    let ready = false, handle = false, status, success = false;
    try {
        const mode = checkRuntime(runtime, files);
        const active = mode === "operator-check";
        const start = performance.now(), limit = active ? 190_000 : 10_000;
        timer = setTimeout(stop, limit);
        for (const signal of signals) runtime.on(signal, stop);
        const pins = claim(files, runtime.geteuid(), active, owned);
        function current() {
            try {
                const now = performance.now();
                if (!controller.signal.aborted && now >= start && now < start + limit && pins.unchanged()) return true;
            } catch {
                // Losing access to any pinned input retires the entire launch.
            }
            stop();
            return false;
        }

        const config = configuration(pins.read(3), mode), cert = pins.read(4);
        key = pins.read(5);
        const fetchKeys = transport(fetch, current, new Map([[config.issuer + "/cdn-cgi/access/certs", "GET"]]));
        const options = { ...config, cert, key, fetchKeys, signal: controller.signal };
        requireValid(current());
        monitor = setInterval(current, 250);

        if (active) {
            empty(files);
            reader = new Socket({ fd: 6, readable: true, writable: false, allowHalfOpen: true });
            owned.delete(6);
            input = new Readable({ read() {} });
            reader.on("data", bytes => {
                if (!ready || bytes.length !== 1 || !current() || !input.push(bytes)) stop();
            });
            closed = Promise.withResolvers();
            reader.once("close", failed => { closed.resolve(failed === false); stop(); });
            reader.on("end", stop);
            reader.on("error", stop);
            output = new Writable({ write(bytes, _, done) {
                try {
                    requireValid(ready && status === undefined && current());
                    if (!handle && bytes.length === 43 && /^[\w-]{43}$/.test(bytes.toString("latin1"))) handle = true;
                    else {
                        requireValid(bytes.length === 1 && (bytes[0] === 0 || (handle && bytes[0] === 1)));
                        status = bytes[0];
                    }
                    requireValid(files.writeSync(7, bytes) === bytes.length);
                } catch {
                    stop();
                    return done(new Error());
                }
                done();
            } });
            const fetchDiscord = transport(fetch, current, new Map([
                ["https://discord.com/api/oauth2/token", "POST"], ["https://discord.com/api/v10/users/@me", "GET"]
            ]));
            Object.assign(options, { input, output, fetchDiscord });
        }

        app = await launchPrivateStaging(options);
        key.fill(0);
        requireValid(current());
        if (active) {
            empty(files);
            requireValid(files.writeSync(8, Buffer.of(1)) === 1);
            owned.delete(8);
            files.closeSync(8);
            ready = true;
            success = await app.completed === true && handle && status === 1 && current();
        } else success = app.ready === true;
    } catch {
        // Status only, including on startup or transport failure.
    } finally {
        stop();
        key?.fill(0);
        await app?.completed;
        clearTimeout(timer);
        clearInterval(monitor);
        for (const signal of signals) runtime.off(signal, stop);
        reader?.destroy();
        input?.destroy();
        output?.destroy();
        if (closed && !await closed.promise) success = false;
        for (const fd of owned) {
            try { files.closeSync(fd); } catch { success = false; }
        }
    }
    return success;
}

if (import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))) {
    process.exitCode = 1;
    if (await runPrivateStageWorker({ runtime: process, files: fs, Socket, fetch: globalThis.fetch })) process.exitCode = 0;
}
