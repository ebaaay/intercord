// Keeps a member signed in without the browser. The rules are in
// docs/host-membership-increment.md, "Session renewal". Native process only.
import { createHash, randomBytes } from "node:crypto";

import { BadRequestResponse, ForbiddenResponse, InvalidResponse, NotFoundResponse, UnauthorizedResponse } from "./chat";
import { RateLimitedResponse } from "./rateLimit";

const MINUTE = 60_000;
// The host accepts a replaced bearer for 30 seconds and then takes it for
// theft. Stop using one well before that while an answer is missing.
const DOUBT_MS = 20_000;
// The host's own refusals, which change nothing.
const refusals = [BadRequestResponse, InvalidResponse, NotFoundResponse];

interface Dependencies {
    // Ask the host to replace the bearer. Rejects as requestJson does.
    send: (nextDigest: string) => Promise<unknown>;
    // Check the answer and use the next bearer from now on. Returns the time it
    // has left, or undefined for an answer that is not one.
    install: (result: unknown, bearer: string, sent: { wall: number; monotonic: number; }) => number | undefined;
    // The host has ended the sign-in.
    ended: () => void;
    signal: AbortSignal;
}

export function createRenewal(remaining: number, { send, install, ended, signal }: Dependencies) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The one bearer that every request asks for until the host has accepted it.
    let pending: string | undefined;
    // Since when the host may have accepted it without our knowing.
    let doubt: { wall: number; monotonic: number; } | undefined;
    let tries = 0;
    let sending = false;

    function later(ms: number) {
        clearTimeout(timer);
        if (signal.aborted) return;
        timer = setTimeout(attempt, ms);
        timer.unref?.();
    }

    // Five to six minutes early, so that not every client asks at once. Less than
    // ten minutes means that the sign-in reaches its seven days, or an old host.
    function schedule(left: number) {
        if (left >= 10 * MINUTE) later(left - 5 * MINUTE - Math.random() * MINUTE);
    }

    async function attempt() {
        if (sending || signal.aborted) return;
        sending = true;
        const sent = { wall: Date.now(), monotonic: performance.now() };
        const first = !doubt;
        doubt ??= sent;
        const bearer = pending ??= randomBytes(32).toString("base64url");
        try {
            const result = await send(createHash("sha256").update(bearer).digest("hex"));
            if (signal.aborted) return;
            const left = install(result, bearer, sent);
            if (left === undefined) throw new Error("Invalid renewal");
            pending = doubt = undefined;
            tries = 0;
            schedule(left);
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof UnauthorizedResponse || error instanceof ForbiddenResponse) return ended();
            const wait = error instanceof RateLimitedResponse ? Math.min(error.limited.retryAfterMs, 5 * MINUTE) : 0;
            // Refused without a change, and no earlier try can have been accepted.
            if (first && (wait || refusals.some(Refusal => error instanceof Refusal))) {
                doubt = undefined;
                // A host that does not know renewal ends the session at its time.
                if (wait) later(wait);
                return;
            }
            // Anything else decides nothing, and a refusal now says nothing about
            // the earlier try. Only the same request is safe, until it is
            // answered or the session ends.
            tries++;
            later(Math.max(wait, Math.min(1000 * 2 ** tries, 30_000)));
        } finally {
            sending = false;
        }
    }

    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    schedule(remaining);

    return {
        // Whether the current bearer may still be sent. If not, ask again now.
        safe() {
            if (!doubt || Date.now() - doubt.wall < DOUBT_MS && performance.now() - doubt.monotonic < DOUBT_MS) return true;
            if (!sending) later(0);
            return false;
        }
    };
}
