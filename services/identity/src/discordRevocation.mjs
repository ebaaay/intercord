import { setTimeout as delay } from "node:timers/promises";

import { revokeToken } from "./discordGrant.mjs";

// Room for revocations, and separately for exchanges whose browser has left.
// Anyone can cause the second kind, so they must not crowd out the first.
const capacity = 64;
const lateCapacity = 32;
const pause = 1000;
const grace = 2000;
// Seconds to hold off after a 429 that does not say how long, and at most.
const holdOff = 60;
const longestHoldOff = 3600;

// Discord tokens are useless to this service after one profile read, but stay
// valid for days. Revoke each one in the background: at most two attempts, a
// fixed number at a time, and no sign-in ever waits for the result.
//
// Discord blocks an address that collects 10,000 answers of 401, 403 or 429 in
// ten minutes, so a refusal is final. Nothing is sent while a 429 lasts.
export function createRevoker(clientId) {
    const active = new Set(), pending = new Set(), late = new Set();
    const closing = new AbortController(), stop = new AbortController();
    const settled = Promise.withResolvers();
    let revoked = 0, failed = 0, unknown = 0, limitedUntil = 0, timer;

    function check() {
        if (!closing.signal.aborted || active.size + pending.size + late.size) return;
        clearTimeout(timer);
        stop.abort();
        settled.resolve();
    }

    // The status of Discord's answer, or 0 without one.
    async function attempt(token) {
        if (performance.now() < limitedUntil) return 429;
        try {
            const { status, headers } = await revokeToken(clientId, token, stop.signal);
            if (status === 429) {
                const wait = headers.get("retry-after") ?? "";
                const seconds = /^\d{1,9}(?:\.\d+)?$/.test(wait) ? Math.min(Number(wait), longestHoldOff) : holdOff;
                limitedUntil = Math.max(limitedUntil, performance.now() + seconds * 1000);
            }
            return status;
        } catch {
            return 0;
        }
    }

    async function revoke(token) {
        if (stop.signal.aborted || pending.size >= capacity) {
            failed++;
            return;
        }
        pending.add(token);
        let status = await attempt(token);
        if (!status || status >= 500) {
            // Closing skips the pause but still allows the second attempt.
            await delay(pause, undefined, { signal: closing.signal }).catch(() => {});
            status = await attempt(token);
        }
        if (status === 200) revoked++;
        else failed++;
        pending.delete(token);
        check();
    }

    // The exchange is over. Without a token or a refusal, Discord may have
    // issued one that this service never got to see.
    function finish(slot) {
        if (slot.token) revoke(slot.token);
        else if (slot.asked && !slot.refused) unknown++;
        check();
    }

    // The browser left while Discord was answering. Wait for that answer, or
    // its timeout, because it may still carry a token.
    async function wait(slot) {
        if (stop.signal.aborted || late.size >= lateCapacity) slot.late.cancel();
        else {
            late.add(slot);
            await slot.late.outcome.catch(() => {});
            late.delete(slot);
        }
        finish(slot);
    }

    // Run one exchange. However it ends, revoke the token left in its slot.
    async function run(exchange) {
        const slot = {};
        active.add(slot);
        try {
            return await exchange(slot);
        } finally {
            active.delete(slot);
            if (slot.late && !slot.token) wait(slot);
            else finish(slot);
        }
    }

    // Work in flight gets a short grace period, then everything stops.
    function close() {
        if (closing.signal.aborted) return;
        timer = setTimeout(() => {
            stop.abort();
            for (const slot of late) slot.late.cancel();
        }, grace);
        closing.abort();
        check();
    }

    return Object.freeze({ run, close, settled: settled.promise, counts: () => ({ revoked, failed, unknown }) });
}
