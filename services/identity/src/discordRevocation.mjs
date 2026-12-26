import { setTimeout as delay } from "node:timers/promises";

import { revokeToken } from "./discordGrant.mjs";

// Room for revocations, and separately for exchanges whose browser has left.
// Anyone can cause the second kind, so they must not crowd out the first.
const capacity = 64;
const lateCapacity = 32;
const pause = 1000;
const grace = 2000;

// Discord tokens are useless to this service after one profile read, but stay
// valid for days. Revoke each one in the background: at most two attempts, a
// fixed number at a time, and no sign-in ever waits for the result.
export function createRevoker(clientId) {
    const active = new Set(), pending = new Set(), late = new Set();
    const closing = new AbortController(), stop = new AbortController();
    const settled = Promise.withResolvers();
    let revoked = 0, failed = 0, timer;

    function check() {
        if (!closing.signal.aborted || active.size + pending.size + late.size) return;
        clearTimeout(timer);
        stop.abort();
        settled.resolve();
    }

    async function attempt(token) {
        try {
            await revokeToken(clientId, token, stop.signal);
            return true;
        } catch {
            return false;
        }
    }

    async function revoke(token) {
        if (stop.signal.aborted || pending.size >= capacity) {
            failed++;
            return;
        }
        pending.add(token);
        let done = await attempt(token);
        if (!done) {
            // Closing skips the pause but still allows the second attempt.
            await delay(pause, undefined, { signal: closing.signal }).catch(() => {});
            done = await attempt(token);
        }
        if (done) revoked++;
        else failed++;
        pending.delete(token);
        check();
    }

    // The browser left while Discord was answering. Wait for that answer, or
    // its timeout, because it may still carry a token.
    async function wait(slot) {
        if (stop.signal.aborted || late.size >= lateCapacity) return slot.late.cancel();
        late.add(slot);
        await slot.late.outcome.catch(() => {});
        late.delete(slot);
        if (slot.token) revoke(slot.token);
        check();
    }

    // Run one exchange. However it ends, revoke the token left in its slot.
    async function run(exchange) {
        const slot = {};
        active.add(slot);
        try {
            return await exchange(slot);
        } finally {
            active.delete(slot);
            if (slot.token) revoke(slot.token);
            else if (slot.late) wait(slot);
            check();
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

    return Object.freeze({ run, close, settled: settled.promise, counts: () => ({ revoked, failed }) });
}
