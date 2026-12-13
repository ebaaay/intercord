import { randomBytes } from "node:crypto";

import { callbackPath, createDiscordBroker, createStagedDiscordBroker, validStagingClient } from "./discordBroker.mjs";
import { createNativeHandoff } from "./nativeHandoff.mjs";

const lifetimeMs = 120_000;
const capacity = 64;

// Private, unmounted fixture. A trusted caller configures one verified destination
// and keeps the native owner and paired browser slot as local object references.
// Neither a request body nor a callback can choose an owner or destination.
export function createAttemptRouter(options = {}) {
    const { mode, now, clientId, clientSecret, redirectUri, mockFetch } = options;
    if (mode !== "fixture" || typeof now !== "function" || typeof mockFetch !== "function" || mockFetch === globalThis.fetch)
        throw new Error("Invalid attempt router configuration");
    const brokerFor = (clock, publish) => createDiscordBroker({ clientId, clientSecret, redirectUri, mockFetch, now: clock, publish });
    return createRouter(options.destination, now, redirectUri, brokerFor);
}

// Staging is never selected by a fixture option. Only the private router can
// supply the per-attempt publication sink, deadline clock and browser slot.
export function createCanaryAttemptRouter({ mode, clientId, loginOrigin, fetch, now, destination } = {}) {
    if (!validStagingClient(mode, clientId, loginOrigin, fetch) || typeof now !== "function")
        throw new Error("Invalid canary router configuration");
    const brokerFor = (clock, publish) => createStagedDiscordBroker({ mode, clientId, loginOrigin, fetch, now: clock, publish });
    return createRouter(destination, now, loginOrigin + callbackPath, brokerFor);
}

function createRouter(approved, now, redirectUri, brokerFor) {
    const { origin, communityId } = approved ?? {};
    const destination = Object.freeze({ origin, communityId });
    const owners = new Map(), handles = new Map();
    const handoff = createNativeHandoff({ now: clock });
    let last = 0, disposed = false;

    function retire(attempt) {
        if (!attempt || owners.get(attempt.owner) !== attempt) return;
        owners.delete(attempt.owner);
        handles.delete(attempt.handle);
        clearTimeout(attempt.timer);
        const notify = attempt.onRetire;
        attempt.onRetire = undefined;
        attempt.request.cancel();
        attempt.broker.cancel(attempt);
        notify?.();
    }

    // The HTTP clock can observe a bad sample first. Never read it again here.
    function invalidate() {
        for (const attempt of owners.values()) retire(attempt);
    }

    // Start the deadline at native approval, not pairing or provider consent.
    // Both the broker and the handoff consult this clock during asynchronous work.
    function clock() {
        let time;
        try {
            if (!disposed) time = now();
        } catch {
            // Treat an unavailable clock like an invalid sample.
        }
        if (!Number.isFinite(time) || time < last || time > Number.MAX_SAFE_INTEGER - lifetimeMs) {
            invalidate();
            return NaN;
        }
        last = time;
        for (const attempt of owners.values()) {
            if (time >= attempt.deadline) retire(attempt);
        }
        return time;
    }

    function live(attempt) {
        return owners.get(attempt.owner) === attempt && Number.isFinite(clock()) && owners.get(attempt.owner) === attempt;
    }

    // Call only after explicit desktop consent. The native verifier stays with
    // its owner; only the independent one-use pairing handle crosses to the browser.
    function approveNative(owner, challenge) {
        retire(owners.get(owner));
        const start = clock();
        if (!Number.isFinite(start) || owners.size >= capacity || owners.has(owner)) return;
        const request = handoff.begin(owner, destination, challenge);
        if (!request) return;
        try {
            const handle = randomBytes(32).toString("base64url");
            if (handles.has(handle) || handle === request.requestId) return request.cancel();
            const broker = brokerFor(clock, request.publish);
            const attempt = { owner, request, handle, broker, deadline: start + lifetimeMs };
            attempt.timer = setTimeout(() => retire(attempt), lifetimeMs).unref();
            owners.set(owner, attempt);
            handles.set(handle, attempt);
            if (live(attempt)) return Object.freeze({ requestId: request.requestId, pairingHandle: handle });
        } catch {
            request.cancel();
        }
    }

    function cancelNative(owner, requestId) {
        const attempt = owners.get(owner);
        if (attempt && attempt.request.requestId === requestId) retire(attempt);
    }

    // This result stays private to the trusted caller. It is not a host assertion.
    async function redeem(owner, requestId, verifier) {
        const attempt = owners.get(owner);
        if (!attempt || attempt.request.requestId !== requestId || !live(attempt) || attempt.phase !== "ready") return;
        attempt.phase = "redeeming";
        try {
            const result = await handoff.redeem(owner, requestId, verifier);
            if (live(attempt)) return result;
        } finally {
            retire(attempt);
        }
    }

    // Keep this slot server-side for one browser session. Pairing permits review,
    // not consent. Only the destination, approval URL and final boolean are public.
    // One optional server-side notification releases the corresponding browser review.
    function pair(handle, onRetire) {
        if (typeof handle !== "string" || handle.length !== 43 ||
            (onRetire !== undefined && typeof onRetire !== "function")) return;
        const attempt = handles.get(handle);
        if (!attempt || !live(attempt)) return;
        handles.delete(handle);
        attempt.handle = undefined;
        attempt.onRetire = onRetire;
        attempt.phase = "paired";

        async function approve() {
            if (attempt.phase !== "paired" || !live(attempt)) return;
            attempt.phase = "opening";
            const prompt = await attempt.broker.begin(attempt, destination);
            if (!prompt || !live(attempt)) {
                prompt?.cancel();
                retire(attempt);
                return;
            }
            attempt.state = new URL(prompt.authorizationUrl).searchParams.get("state");
            attempt.phase = "redirected";
            return prompt.authorizationUrl;
        }

        // A crossed callback must not claim another browser's valid attempt.
        async function finish(query) {
            if (attempt.phase !== "redirected" || !live(attempt) || typeof query !== "string" ||
                redirectUri.length + query.length + 1 > 8192 || query.startsWith("?") || query.includes("#")) return false;
            const states = new URLSearchParams(query).getAll("state");
            if (states.length !== 1 || states[0] !== attempt.state) return false;
            attempt.state = undefined;
            attempt.phase = "exchanging";
            const accepted = await attempt.broker.finish(attempt, redirectUri + "?" + query);
            if (!accepted || !live(attempt)) {
                retire(attempt);
                return false;
            }
            // HTTP cleanup and native redemption now have independent lifetimes.
            attempt.onRetire = undefined;
            attempt.phase = "ready";
            return true;
        }

        function cancel() {
            attempt.onRetire = undefined;
            if (attempt.phase !== "ready" && attempt.phase !== "redeeming") retire(attempt);
        }

        return Object.freeze({ destination, approve, finish, cancel });
    }

    function dispose() {
        disposed = true;
        invalidate();
        handoff.dispose();
    }

    const native = Object.freeze({ destination, approve: approveNative, cancel: cancelNative, redeem });
    return { native, pair, invalidate, dispose };
}
