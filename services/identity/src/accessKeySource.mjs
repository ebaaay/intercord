import { performance } from "node:perf_hooks";
import { types } from "node:util";

import { createAccessVerifier } from "./accessVerifier.mjs";

const maxBytes = 16_384;
const maxAge = 300;
const timeoutMs = 5000;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function parseKeys(bytes) {
    const text = decoder.decode(bytes);
    let fields = 0;
    const payload = JSON.parse(text, (_, value) => {
        if (value && typeof value === "object" && !Array.isArray(value)) fields += Object.keys(value).length;
        return value;
    });
    // In valid JSON, each colon outside strings denotes one member. Count
    // before trusting JSON.parse's last value for an escaped duplicate name.
    const structure = text.replace(/"(?:[^"\\]|\\.)*"/g, "");
    if (structure.split(":").length !== fields + 1 || !Object.hasOwn(payload, "keys") ||
        !Object.keys(payload).every(name => ["keys", "public_cert", "public_certs"].includes(name))) throw new Error("Invalid keys");
    // Only the JWK set is authoritative. The verifier validates each key
    // and matches by kid, never by array position or PEM.
    return payload.keys;
}

function deadline(headers, start) {
    const age = headers.get("age") ?? "0";
    if (!/^\d{1,3}$/.test(age) || Number(age) >= maxAge) throw new Error("Invalid age");
    let issued = start - Number(age);
    const date = headers.get("date");
    if (date !== null) {
        const parsed = Date.parse(date);
        if (!Number.isFinite(parsed) || new Date(parsed).toUTCString() !== date) throw new Error("Invalid date");
        issued = Math.min(issued, parsed / 1000);
    }
    return issued + maxAge;
}

async function receive(fetch, url, signal, start) {
    const response = await fetch(url, {
        method: "GET", headers: { accept: "application/json", "accept-encoding": "identity" },
        redirect: "error", credentials: "omit", cache: "no-store", signal
    });
    if (!(response instanceof Response) || !response.body) throw new Error("Invalid response");
    const reader = response.body.getReader();
    const cancel = () => reader.cancel().catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    try {
        signal.throwIfAborted();
        const { headers } = response;
        const type = headers.get("content-type") ?? "";
        const length = headers.get("content-length");
        if (response.status !== 200 || response.redirected || response.url !== url ||
            !/^application\/json(?:\s*;\s*charset=(?:"utf-8"|utf-8))?$/i.test(type) ||
            (headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity" ||
            headers.has("www-authenticate") || headers.has("content-range") ||
            (length !== null && (!/^[1-9]\d{0,4}$/.test(length) || Number(length) > maxBytes))) throw new Error("Invalid response");

        const keysExpireAt = deadline(headers, start);
        const bytes = new Uint8Array(maxBytes);
        let size = 0;
        for (;;) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            if (!(value instanceof Uint8Array) || !value.length || value.length > maxBytes - size) throw new Error("Invalid chunk");
            bytes.set(value, size);
            size += value.length;
        }
        if (length !== null && Number(length) !== size) throw new Error("Incomplete response");
        return { keysExpireAt, keys: parseKeys(bytes.subarray(0, size)) };
    } finally {
        signal.removeEventListener("abort", cancel);
        cancel();
    }
}

// Explicit acquisition only. Neither verification nor an unknown kid can
// trigger a request. No callback, token or request metadata reaches fetch.
export function createAccessKeySource(options) {
    const fields = ["issuer", "audience", "fetch", "nowSeconds"];
    const { issuer, audience, fetch, nowSeconds } = options ?? {};
    if (typeof issuer !== "string" || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer) ||
        !URL.canParse(issuer) || typeof audience !== "string" || !/^[a-f0-9]{64}$/.test(audience) ||
        typeof fetch !== "function" || typeof nowSeconds !== "function" ||
        Reflect.ownKeys(options).length !== fields.length || !fields.every(name => Object.hasOwn(options, name))) {
        throw new Error("Invalid Access key source");
    }
    const url = issuer + "/cdn-cgi/access/certs";
    let snapshot, currentLease, pending, last = 0, closed = false;

    function dispose() {
        closed = true;
        currentLease = undefined;
        snapshot = undefined;
        pending?.controller.abort();
    }

    function clock() {
        try {
            const value = nowSeconds();
            if (types.isPromise(value)) value.catch(() => {});
            if (!closed && Number.isSafeInteger(value) && value > 0 && value < 10_000_000_000 && value >= last) {
                last = value;
                return value;
            }
        } catch {
            // A failing or reversing wall clock retires the entire source.
        }
        dispose();
        throw new Error("Invalid Access key source");
    }
    clock();

    // A trusted launcher owns the timer in this process's performance.now()
    // domain. Reserve a full second for the wall clock's integer resolution.
    function issueLease(expiry, until) {
        const expiresAtMs = Math.floor(until) - 1000;
        function fresh() {
            if (currentLease !== ticket) return false;
            try {
                if (clock() + 1 >= expiry || performance.now() >= expiresAtMs) currentLease = undefined;
                return currentLease === ticket;
            } catch {
                return false;
            }
        }
        const ticket = Object.freeze({ expiresAtMs, fresh });
        return ticket;
    }

    function lease() {
        if (!pending && currentLease?.fresh()) return currentLease;
    }

    async function load(controller) {
        const { signal } = controller;
        const stopped = Promise.withResolvers();
        const abort = () => stopped.resolve();
        signal.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            signal.throwIfAborted();
            const began = performance.now(), start = clock();
            const data = await Promise.race([receive(fetch, url, signal, start), stopped.promise]);
            signal.throwIfAborted();
            const expiry = data.keysExpireAt;
            // Reject an older cache result after rotation. Even after expiry,
            // never advance the monotonic cutoff faster than observed freshness.
            if (snapshot && expiry < snapshot.expiry) return false;
            let until = began + (expiry - start) * 1000;
            if (snapshot) until = Math.min(until, snapshot.until + (expiry - snapshot.expiry) * 1000);
            const verify = createAccessVerifier({ issuer, audience, ...data, nowSeconds: clock });
            if (closed || performance.now() >= Math.min(began + timeoutMs, until)) return false;
            snapshot = { verify, until, expiry };
            currentLease = issueLease(expiry, until);
            return true;
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            controller.abort();
        }
    }

    function refresh() {
        if (closed) return Promise.resolve(false);
        if (!pending) {
            // Assertion checks may use the last unexpired snapshot, but an
            // active native attempt never carries across refresh or failure.
            currentLease = undefined;
            const controller = new AbortController();
            const result = Promise.resolve().then(() => load(controller)).finally(() => { pending = undefined; });
            pending = { controller, result };
        }
        return pending.result;
    }

    function accepts(headersDistinct) {
        try {
            if (!snapshot || clock() >= snapshot.expiry || performance.now() >= snapshot.until) return false;
            return snapshot.verify(headersDistinct) && !closed;
        } catch {
            return false;
        }
    }

    return Object.freeze({ refresh, accepts, lease, dispose });
}
