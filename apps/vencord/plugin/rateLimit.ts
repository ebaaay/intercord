import { record } from "./validation";

// The longest slowmode, six hours. No host may lock the composer for longer.
const MAX_WAIT_MS = 21_600_000;

export interface RateLimit {
    retryAfterMs: number;
    slowmode: boolean;
}

export interface RateLimited {
    rateLimited: RateLimit;
}

// A wait that began when the refusal arrived, so it never ends before the host's.
export interface ActiveLimit extends RateLimit {
    until: number;
}

export class RateLimitedResponse extends Error {
    limited: ActiveLimit;
    constructor({ retryAfterMs, slowmode }: RateLimit) {
        super("Rate limited");
        this.limited = { retryAfterMs, slowmode, until: Date.now() + retryAfterMs };
    }
}

function validWait(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_WAIT_MS;
}

// The body is exact. A proxy in front of the host may answer with only a header.
export function parseRateLimit(doc: unknown, header?: string): RateLimit | undefined {
    if (record(doc) && Object.keys(doc).length === 3 && doc.error === "Too Many Requests" && validWait(doc.retryAfterMs) &&
        (doc.reason === "slowmode" || doc.reason === "burst")) {
        return { retryAfterMs: doc.retryAfterMs, slowmode: doc.reason === "slowmode" };
    }
    const wait = header && /^[1-9][0-9]{0,4}$/.test(header) ? Number(header) * 1000 : undefined;
    return validWait(wait) ? { retryAfterMs: wait, slowmode: false } : undefined;
}

// Electron keeps only the text of an error that crosses from the main process,
// so a refusal crosses as a value and becomes an error again in the view.
export async function reportLimit<T>(request: Promise<T>): Promise<T | RateLimited> {
    try {
        return await request;
    } catch (error) {
        if (!(error instanceof RateLimitedResponse)) throw error;
        const { retryAfterMs, slowmode } = error.limited;
        return { rateLimited: { retryAfterMs, slowmode } };
    }
}

export function unlessLimited<T>(result: T | RateLimited): T {
    if (typeof result === "object" && result !== null && "rateLimited" in result) throw new RateLimitedResponse(result.rateLimited);
    return result as T;
}

// Whole seconds left. A clock that was set back cannot make the wait longer.
export function secondsLeft(limit: ActiveLimit | undefined, now = Date.now()) {
    if (!limit) return 0;
    return Math.ceil(Math.min(Math.max(limit.until - now, 0), limit.retryAfterMs) / 1000);
}

export function formatWait(seconds: number) {
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    if (!parts[0]) parts.shift();
    return parts.map((part, index) => index ? String(part).padStart(2, "0") : part).join(":");
}
