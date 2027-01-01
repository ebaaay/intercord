import { AutoModBlock } from "./autoModBlock";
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
// `until` is on performance.now(), because anyone can change the date meanwhile.
// The host may lift or change its rules before then. `rules` says which it had.
export interface ActiveLimit extends RateLimit {
    until: number;
    // The host takes a few uploads at once, also from other members.
    uploading?: boolean;
    rules?: LimitRules;
}

// The revision changes with every edit of a channel or role. Each edit, and
// becoming the owner, can shorten or end a wait. The host has the last word, so
// a wait that ends here too early only means one more refusal, with the new wait.
export interface LimitRules {
    revision?: number;
    // Unknown while the ownership is read again.
    owner?: boolean;
}

export function limitRules({ server, session, ownership }: {
    server: { catalogRevision?: number; }; session?: { memberId: string; }; ownership?: { owner: string; };
}): LimitRules {
    return { revision: server.catalogRevision, owner: session && ownership ? ownership.owner === session.memberId : undefined };
}

function sameRules(made: LimitRules | undefined, now: LimitRules) {
    return !!made && made.revision === now.revision &&
        (made.owner === now.owner || made.owner === undefined || now.owner === undefined);
}

export class RateLimitedResponse extends Error {
    limited: ActiveLimit;
    constructor({ retryAfterMs, slowmode }: RateLimit, uploading = false) {
        super("Rate limited");
        this.limited = { retryAfterMs, slowmode, until: performance.now() + retryAfterMs, ...uploading && { uploading } };
    }
}

export function limitText({ limited }: RateLimitedResponse) {
    const seconds = Math.ceil(limited.retryAfterMs / 1000);
    return `Too many requests. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

// A limit whose end the host did not say, or that is further off than any wait.
export class UntimedLimitResponse extends Error {}

function validWait(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_WAIT_MS;
}

// The body is exact. A proxy in front of the host may answer with only a header.
export function parseRateLimit(doc: unknown, header?: string): RateLimit | undefined {
    if (record(doc) && Object.keys(doc).length === 3 && doc.error === "Too Many Requests" && validWait(doc.retryAfterMs) &&
        (doc.reason === "slowmode" || doc.reason === "burst")) {
        return { retryAfterMs: doc.retryAfterMs, slowmode: doc.reason === "slowmode" };
    }
    if (record(doc) && Object.keys(doc).length === 3 && doc.message === "You are being rate limited." &&
        doc.global === false && typeof doc.retry_after === "number") {
        const retryAfterMs = Math.ceil(doc.retry_after * 1000);
        if (validWait(retryAfterMs)) return { retryAfterMs, slowmode: false };
    }
    const wait = header && /^[1-9][0-9]{0,4}$/.test(header) ? Number(header) * 1000 : undefined;
    return validWait(wait) ? { retryAfterMs: wait, slowmode: false } : undefined;
}

// Electron keeps only the text of an error that crosses from the main process,
// so a refusal crosses as a value and becomes an error again in the view.
type WriteRefusal = RateLimited | { autoModMessage: string; };

export async function reportLimit<T>(request: Promise<T>): Promise<T | WriteRefusal> {
    try {
        return await request;
    } catch (error) {
        if (error instanceof AutoModBlock) return { autoModMessage: error.message };
        if (!(error instanceof RateLimitedResponse)) throw error;
        const { retryAfterMs, slowmode } = error.limited;
        return { rateLimited: { retryAfterMs, slowmode } };
    }
}

export function unlessLimited<T>(result: T | WriteRefusal, uploading?: boolean): T {
    if (typeof result === "object" && result !== null && "autoModMessage" in result) throw new AutoModBlock(result.autoModMessage);
    if (typeof result === "object" && result !== null && "rateLimited" in result) throw new RateLimitedResponse(result.rateLimited, uploading);
    return result as T;
}

// Whole seconds left.
export function secondsLeft(limit: ActiveLimit | undefined, now?: number, rules = limit?.rules) {
    if (limit?.rules && !sameRules(limit.rules, rules!)) return 0;
    return limit ? Math.ceil(Math.max(limit.until - (now ?? performance.now()), 0) / 1000) : 0;
}

// Milliseconds until secondsLeft changes. Timers can fire a moment early, so
// aim just past it.
export function untilNextSecond(limit: ActiveLimit) {
    const left = Math.max(limit.until - performance.now(), 0);
    return left - (Math.ceil(left / 1000) - 1) * 1000 + 5;
}

export function formatWait(seconds: number) {
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    if (!parts[0]) parts.shift();
    return parts.map((part, index) => index ? String(part).padStart(2, "0") : part).join(":");
}
