// Keeps a member signed in without the browser. The rules are in
// docs/host-membership-increment.md, "Session renewal". Native process only.
import { createHash, randomBytes } from "node:crypto";

import { ForbiddenResponse, UnauthorizedResponse, UnavailableResponse } from "./chat";
import { RateLimitedResponse } from "./rateLimit";

const MINUTE = 60_000;
// The host accepts a replaced bearer for 30 seconds and then takes it for
// theft. Stop using one well before that while an answer is missing.
const DOUBT_MS = 20_000;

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
    // A bearer that the host may already have accepted.
    let pending: { bearer: string; wall: number; monotonic: number; tries: number; } | undefined;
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
        const current = pending ??= { bearer: randomBytes(32).toString("base64url"), ...sent, tries: 0 };
        const { bearer } = current;
        try {
            const result = await send(createHash("sha256").update(bearer).digest("hex"));
            if (signal.aborted) return;
            const left = install(result, bearer, sent);
            if (left === undefined) throw new UnavailableResponse("Invalid renewal");
            pending = undefined;
            schedule(left);
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof UnauthorizedResponse || error instanceof ForbiddenResponse) return ended();
            if (error instanceof UnavailableResponse) {
                // It may have been accepted. Only the same request is safe.
                current.tries++;
                later(Math.min(1000 * 2 ** current.tries, 30_000));
            } else {
                // Refused without a change, for example by a host that does not
                // know renewal. This session ends at its own time.
                pending = undefined;
                if (error instanceof RateLimitedResponse) later(Math.min(error.limited.retryAfterMs, 5 * MINUTE));
            }
        } finally {
            sending = false;
        }
    }

    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    schedule(remaining);

    return {
        // Whether the current bearer may still be sent. If not, ask again now.
        safe() {
            if (!pending || Date.now() - pending.wall < DOUBT_MS && performance.now() - pending.monotonic < DOUBT_MS) return true;
            if (!sending) later(0);
            return false;
        }
    };
}
