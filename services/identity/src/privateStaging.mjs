import { X509Certificate } from "node:crypto";
import { addAbortListener } from "node:events";
import { createServer } from "node:https";
import { performance } from "node:perf_hooks";
import { types } from "node:util";

import { createPrivateDiscordCanary } from "./browserLogin.mjs";

const fields = [
    "mode", "clientId", "loginOrigin", "destination", "fetch", "localAddress", "connectorAddresses",
    "port", "cert", "key", "access", "bindNative", "signal"
];

function synchronous(fn) {
    if (typeof fn !== "function" || types.isAsyncFunction(fn)) throw new Error();
    return (...args) => {
        const result = fn(...args);
        if (types.isPromise(result)) {
            result.catch(() => {});
            throw new Error();
        }
        return result;
    };
}

// One immutable Access generation, one listener. The external supervisor must
// abort on refresh, control failure or shutdown. No discovery or key loading here.
/** @typedef {"closed" | "aborted" | "expired" | "unavailable"} StopStatus */
/** @returns {Promise<Readonly<{port: number, close: () => Promise<StopStatus>, closed: Promise<StopStatus>}>>} */
export async function startPrivateStaging(options) {
    try {
        if (Reflect.ownKeys(options).length !== fields.length || !fields.every(key => Object.hasOwn(options, key))) {
            throw new Error();
        }
        return await start(options);
    } catch {
        throw new Error("Private staging unavailable");
    }
}

function start({ mode, clientId, loginOrigin, destination, fetch, localAddress, connectorAddresses,
    port, cert, key, access, bindNative, signal }) {
    if (!(signal instanceof AbortSignal) || signal.aborted || !Number.isInteger(port) || port < 0 || port > 65535 ||
        (port === 0 && localAddress !== "127.0.0.1") || !Array.isArray(connectorAddresses) || connectorAddresses.length > 16 ||
        !Buffer.isBuffer(cert) || !Buffer.isBuffer(key) || cert.length > 65536 || key.length > 65536) throw new Error();
    const pins = Object.freeze([...connectorAddresses]);
    const bind = synchronous(bindNative), accepts = synchronous(access.accepts);
    const { expiresAtMs, fresh } = synchronous(access.lease)();
    const current = synchronous(fresh);
    let last = performance.now();
    const remaining = expiresAtMs - last;
    if (!Number.isFinite(expiresAtMs) || !Number.isFinite(last) || last < 0 ||
        remaining < 1 || remaining > 3_600_000) throw new Error();
    const leaf = new X509Certificate(cert);
    const host = new URL(loginOrigin).hostname;
    const time = Date.now();
    if (leaf.ca || leaf.checkHost(host, { subject: "never", wildcards: false }) !== host ||
        !(leaf.validFromDate <= time && time + remaining < leaf.validToDate)) throw new Error();

    const ready = Promise.withResolvers(), done = Promise.withResolvers();
    const controller = new AbortController();
    const sockets = new Set();
    let bound = false, stopping = false;
    let native, deadline, heartbeat, subscription;
    const canary = createPrivateDiscordCanary({
        mode, clientId, loginOrigin, destination, fetch, localAddress, connectorAddresses: pins,
        now: sample, verifyAccess, bindNative(capability) { native = capability; }
    });
    let server = createServer({
        cert, key, minVersion: "TLSv1.3", maxVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"],
        handshakeTimeout: 5000, headersTimeout: 5000, requestTimeout: 10_000,
        connectionsCheckingInterval: 1000, maxHeaderSize: 32768
    });
    server.maxConnections = 32;
    server.maxRequestsPerSocket = 1;
    server.setTimeout(25_000);
    // Node's count limit silently truncates headers. Bound their bytes in the
    // parser, then reject excess fields without hiding a duplicate assertion.
    server.maxHeadersCount = 0;

    function stop(status) {
        if (stopping) return done.promise;
        stopping = true;
        clearTimeout(deadline);
        clearInterval(heartbeat);
        subscription?.[Symbol.dispose]();
        canary.dispose();
        controller.abort();
        server.close(() => {
            server = undefined;
            if (!bound) ready.reject(new Error());
            done.resolve(status);
        });
        // closeAllConnections alone does not cover unfinished TLS handshakes.
        for (const socket of sockets) socket.destroy();
        return done.promise;
    }

    // The same clock guards approval, asynchronous publication and the native
    // handoff's final redemption check, even if the event loop delayed a timer.
    function sample() {
        if (stopping) return NaN;
        try {
            const valid = current();
            const now = performance.now();
            if (signal.aborted) stop("aborted");
            else if (now >= expiresAtMs) stop("expired");
            else if (valid !== true) stop("unavailable");
            else if (Number.isFinite(now) && now >= last && !stopping) {
                last = now;
                return now;
            } else stop("unavailable");
        } catch {
            stop("unavailable");
        }
        return NaN;
    }

    function verifyAccess(headers) {
        if (!Number.isFinite(sample())) return false;
        try {
            const allowed = accepts(headers);
            if (typeof allowed === "boolean") return Number.isFinite(sample()) && allowed;
        } catch {
            // An ordinary false is request-local. A broken source is terminal.
        }
        stop("unavailable");
        return false;
    }

    const drop = (_, socket) => socket.destroy();
    server.on("clientError", drop);
    server.on("tlsClientError", drop);
    server.on("upgrade", drop);
    server.on("connect", drop);
    server.on("checkContinue", req => req.destroy());
    server.on("checkExpectation", req => req.destroy());
    server.on("connection", socket => {
        if (!bound || stopping || socket.localAddress !== localAddress || !pins.includes(socket.remoteAddress)) return socket.destroy();
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });
    server.on("request", (req, res) => {
        if (!bound || stopping || req.rawHeaders.length > 256) return req.destroy();
        res.setHeader("Connection", "close");
        canary.handler(req, res).catch(() => stop("unavailable"));
    });
    server.on("error", () => stop("unavailable"));
    server.once("listening", () => {
        if (!Number.isFinite(sample())) return;
        try {
            if (bind(native, controller.signal) !== undefined) throw new Error();
            if (!Number.isFinite(sample())) return;
            const port = server.address().port;
            bound = true;
            ready.resolve(Object.freeze({ port, close: () => stop("closed"), closed: done.promise }));
        } catch {
            stop("unavailable");
        }
    });

    try {
        subscription = addAbortListener(signal, () => stop("aborted"));
        const delay = Math.floor(expiresAtMs - sample());
        if (delay > 0) {
            deadline = setTimeout(() => stop("expired"), delay).unref();
            heartbeat = setInterval(sample, 250).unref();
            server.listen({ host: localAddress, port, exclusive: true, backlog: 32 });
        } else stop("expired");
    } catch {
        stop("unavailable");
    }
    return ready.promise;
}
