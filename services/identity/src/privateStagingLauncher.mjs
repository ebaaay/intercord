import { X509Certificate } from "node:crypto";
import { addAbortListener } from "node:events";
import { isIPv4 } from "node:net";
import { performance } from "node:perf_hooks";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { createSecureContext } from "node:tls";

import { createAccessKeySource } from "./accessKeySource.mjs";
import { validStagingClient } from "./discordBroker.mjs";
import { startPrivateStaging } from "./privateStaging.mjs";
import { runStageController } from "./stageController.mjs";

const common = ["mode", "issuer", "audience", "loginOrigin", "signal", "cert", "key", "certSha256", "fetchKeys"];
const operator = [...common, "clientId", "localAddress", "connectorAddresses", "port", "destination", "input", "output", "fetchDiscord"];
const destinationFields = ["origin", "communityId", "name", "domain"];
const approvalMs = 60_000;
const transferred = new WeakSet();

function exact(object, fields) {
    return [null, Object.prototype].includes(Object.getPrototypeOf(object)) && Reflect.ownKeys(object).length === fields.length &&
        fields.every(name => {
            const field = Object.getOwnPropertyDescriptor(object, name);
            return field?.enumerable && field.value !== undefined;
        });
}

function privateAddress(value) {
    return typeof value === "string" && isIPv4(value) &&
        (value === "127.0.0.1" || /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(value));
}

function operatorPins({ clientId, loginOrigin, destination, port, localAddress, connectorAddresses, fetchKeys, fetchDiscord }) {
    if (!validStagingClient("discord-staging", clientId, loginOrigin, fetchDiscord) || fetchDiscord === fetchKeys ||
        !exact(destination, destinationFields) || destinationFields.some(name => typeof destination[name] !== "string") ||
        !privateAddress(localAddress) ||
        !Number.isInteger(port) || port > 65535 || (port < 1024 && !(port === 0 && localAddress === "127.0.0.1")) ||
        !Array.isArray(connectorAddresses) || !connectorAddresses.length || connectorAddresses.length > 16) throw new Error();
    const peers = Object.freeze([...connectorAddresses]);
    if (!peers.every(privateAddress) || new Set(peers).size !== peers.length) throw new Error();
    return {
        mode: "private-discord-staging", clientId, loginOrigin, destination: Object.freeze({ ...destination }),
        port, localAddress, connectorAddresses: peers, fetch: fetchDiscord
    };
}

function checkTls(loginOrigin, cert, key, certSha256) {
    if (typeof loginOrigin !== "string" || loginOrigin.length > 261) throw new Error();
    const { hostname } = new URL(loginOrigin);
    const leaf = new X509Certificate(cert);
    if (loginOrigin !== "https://" + hostname || !hostname.includes(".") || isIPv4(hostname) ||
        !hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        leaf.ca || leaf.checkHost(hostname, { subject: "never", wildcards: false }) !== hostname ||
        leaf.fingerprint256.replaceAll(":", "").toLowerCase() !== certSha256 ||
        !(leaf.validFromDate <= Date.now() && Date.now() < leaf.validToDate)) throw new Error();
    createSecureContext({ cert, key, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" });
    return leaf.validToDate;
}

// Reject a discontinuity or stalled wall clock even if the integer seconds
// used by the verifier have not moved backwards. Never repair a bad sample.
function wallClock() {
    let wall = 0, elapsed = 0, offset;
    return () => {
        const time = Date.now(), ms = performance.now();
        offset ??= time - ms;
        if (!Number.isSafeInteger(time) || time < wall || !Number.isFinite(ms) || ms < elapsed ||
            Math.abs(time - ms - offset) > 2000) throw new Error();
        wall = time;
        elapsed = ms;
        return Math.floor(time / 1000);
    };
}

function reserve(input, output) {
    if (!(input instanceof Readable) || input instanceof Writable || !(output instanceof Writable) || output instanceof Readable ||
        !input.readable || input.readableEncoding || input.readableObjectMode || input.readableFlowing !== null ||
        input.readableDidRead || input.readableLength || !output.writable || output.writableObjectMode ||
        output.bytesWritten || output.writableLength || output.writableCorked || (input.fd !== undefined && input.fd === output.fd)) throw new Error();
    for (const stream of [input, output]) {
        if (transferred.has(stream) || stream.path !== undefined || stream.isTTY ||
            (stream.fd !== undefined && (!Number.isInteger(stream.fd) || stream.fd < 3))) throw new Error();
    }
    transferred.add(input);
    transferred.add(output);
}

// Called only by a trusted local supervisor. No CLI, environment defaults,
// file loader, native return value or externally supplied assertion checker.
export async function launchPrivateStaging(options) {
    try {
        const mode = Object.getOwnPropertyDescriptor(options, "mode")?.value;
        if (!exact(options, mode === "operator-check" ? operator : common) ||
            (mode !== "readiness" && mode !== "operator-check")) throw new Error();
        return await supervise(options, mode === "operator-check" ? operatorPins(options) : undefined);
    } catch {
        throw new Error("Private staging unavailable");
    }
}

async function supervise({ issuer, audience, loginOrigin, signal, cert, key, certSha256, fetchKeys, input, output }, pins) {
    if (!(signal instanceof AbortSignal) || signal.aborted || !Buffer.isBuffer(cert) || !Buffer.isBuffer(key) ||
        cert.length > 65536 || key.length > 65536) throw new Error();
    const access = createAccessKeySource({ issuer, audience, fetch: fetchKeys, nowSeconds: wallClock() });
    const controller = new AbortController();
    const certificate = Buffer.from(cert), secret = Buffer.from(key);
    let lease, reserved, result, listener, idle, subscription, running;

    function abort() {
        controller.abort();
        access.dispose();
    }

    function dispose() {
        clearTimeout(idle);
        subscription?.[Symbol.dispose]();
        abort();
        if (reserved) {
            input.off("data", abort);
            input.destroy();
            output.destroy();
        }
    }

    function now() {
        if (signal.aborted || controller.signal.aborted || !lease || access.lease() !== lease) return NaN;
        const ms = performance.now();
        return ms >= 0 && ms < lease.expiresAtMs ? ms : NaN;
    }

    function bindNative(native, stopped) {
        const start = now();
        if (!Number.isFinite(start) || !input.readable || !output.writable || input.readableDidRead || input.readableLength)
            throw new Error();
        idle = setTimeout(abort, approvalMs).unref();
        const gated = {
            ...native,
            approve(owner, challenge) {
                if (!(now() < start + approvalMs)) return;
                clearTimeout(idle);
                return native.approve(owner, challenge);
            }
        };
        result = runStageController({ native: gated, destination: pins.destination, now, signal: stopped, input, output })
            .then(pass => pass === true && !stopped.aborted, () => false);
    }

    async function complete() {
        try {
            const pass = await result && Number.isFinite(now());
            const status = await listener.close();
            return pass && status === "closed" && Number.isFinite(now());
        } catch {
            return false;
        } finally {
            dispose();
        }
    }

    try {
        const validTo = checkTls(loginOrigin, certificate, secret, certSha256);
        subscription = addAbortListener(signal, abort);
        if (pins) {
            reserve(input, output);
            reserved = true;
            // Keep the first-data guard ahead of the controller even during
            // bind. An approval queued before startup completes is never valid.
            input.once("data", abort);
            const disconnected = () => { if (!result) abort(); };
            for (const stream of [input, output]) finished(stream, { cleanup: true }).then(disconnected, disconnected);
        }
        if (!await access.refresh()) throw new Error();
        lease = access.lease();
        const remaining = Math.floor(lease?.expiresAtMs - now());
        // Allow time for the idle bound, one attempt and its final write.
        if (!(remaining > approvalMs + 121_000 && Date.now() + remaining < validTo)) throw new Error();
        if (!pins) return Object.freeze({ ready: true });
        listener = await startPrivateStaging({
            ...pins, cert: certificate, key: secret, access, bindNative, signal: controller.signal
        });
        if (!result || !Number.isFinite(now()) || !input.readable || !output.writable) throw new Error();
        input.off("data", abort);
        running = true;
        return Object.freeze({ port: listener.port, completed: complete() });
    } finally {
        secret.fill(0);
        if (!running) {
            dispose();
            await listener?.close();
            await result;
        }
    }
}
