import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import * as oauth from "oauth4webapi";

const lifetimeMs = 120_000;
const capacity = 64;

function canonicalOrigin(value) {
    if (typeof value !== "string" || value.length > 261 || !URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !url.port &&
        url.hostname.length <= 253 && url.hostname.includes(".") && !isIP(url.hostname) &&
        url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function snowflake(value) {
    return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) < 1n << 64n;
}

// Private fixture only. The native caller keeps its own verifier, independent
// of Discord PKCE. The owner is a stable local slot, not a wire identifier.
// Cancel on account/destination changes, even when switching back.
export function createNativeHandoff(options) {
    const now = options?.now;
    if (typeof now !== "function") throw new Error("Invalid native handoff configuration");
    const attempts = new Map();
    let disposed = false;
    let last = 0;

    function retire(owner, attempt) {
        if (attempts.get(owner) !== attempt) return;
        attempts.delete(owner);
        clearTimeout(attempt.timer);
        attempt.subject = undefined;
    }

    function cancel(owner) {
        const attempt = attempts.get(owner);
        if (attempt) retire(owner, attempt);
    }

    function dispose() {
        disposed = true;
        for (const [owner, attempt] of attempts) retire(owner, attempt);
    }

    function tick() {
        let time;
        try {
            if (!disposed) time = now();
        } catch {
            // An unreliable clock invalidates all outstanding requests.
        }
        if (disposed || !Number.isFinite(time) || time < last || time > Number.MAX_SAFE_INTEGER - lifetimeMs) {
            for (const [owner, attempt] of attempts) retire(owner, attempt);
            return;
        }
        last = time;
        for (const [owner, attempt] of attempts) {
            if (time >= attempt.deadline) retire(owner, attempt);
        }
        return time;
    }

    function live(owner, attempt) {
        return attempts.get(owner) === attempt && tick() !== undefined && attempts.get(owner) === attempt;
    }

    // Give this sink to exactly one browser attempt, never to a shared
    // handler. The destination alone cannot identify the original request.
    function publish(owner, attempt, destination, subject) {
        if (attempts.get(owner) === attempt && attempt.phase === "pending") {
            attempt.phase = "publishing";
            try {
                if (destination.origin === attempt.destination.origin &&
                    destination.communityId === attempt.destination.communityId &&
                    snowflake(subject) && live(owner, attempt)) {
                    attempt.subject = subject;
                    attempt.phase = "ready";
                    return;
                }
            } catch {
                // Do not propagate private input or diagnostics to the broker.
            }
            retire(owner, attempt);
        }
        throw new Error("Invalid native handoff");
    }

    function begin(owner, approved, challenge) {
        if (!owner || typeof owner !== "object" || Array.isArray(owner)) return;
        cancel(owner);
        let attempt;
        try {
            const { origin, communityId } = approved;
            if (!canonicalOrigin(origin) || typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId) ||
                typeof challenge !== "string" || challenge.length !== 43 ||
                Buffer.from(challenge, "base64url").toString("base64url") !== challenge) return;
            const start = tick();
            if (start === undefined || attempts.size >= capacity || attempts.has(owner)) return;
            const requestId = oauth.generateRandomNonce();
            attempt = {
                requestId, destination: Object.freeze({ origin, communityId }), challenge,
                deadline: start + lifetimeMs, phase: "pending"
            };
            attempts.set(owner, attempt);
            const cancel = () => retire(owner, attempt);
            attempt.timer = setTimeout(cancel, lifetimeMs).unref();
            return Object.freeze({
                requestId, cancel,
                publish: (destination, subject) => publish(owner, attempt, destination, subject)
            });
        } catch {
            if (attempt) retire(owner, attempt);
        }
    }

    async function redeem(owner, requestId, verifier) {
        const attempt = attempts.get(owner);
        if (attempt?.phase !== "ready" || attempt.requestId !== requestId) return;
        // Claim before hashing, but stay cancelable and counted until the
        // final check. Even a failed proof spends this exchange.
        attempt.phase = "redeeming";
        try {
            if (typeof verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !live(owner, attempt)) return;
            const proof = await oauth.calculatePKCECodeChallenge(verifier);
            if (!timingSafeEqual(Buffer.from(proof), Buffer.from(attempt.challenge)) || !live(owner, attempt)) return;
            return Object.freeze({ destination: attempt.destination, subject: attempt.subject });
        } catch {
            return;
        } finally {
            retire(owner, attempt);
        }
    }

    return { begin, cancel, redeem, dispose };
}
