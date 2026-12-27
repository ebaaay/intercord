import { ForbiddenResponse, InvalidResponse, NonceConflict, UnauthorizedResponse } from "./chat";
import { type FeatureSession, noBody, type RequestRule, requestTable, route, validGeneration, validMember, validRequestId, validRevision } from "./membershipFeature";
import { reasonProblem } from "./moderationRules";
import { RateLimitedResponse } from "./rateLimit";
import { record, snowflake } from "./validation";

export type TimeoutEntry = { member: string; generation: number; until: number; revision: number; };
export type TimeoutState = { members: { member: string; generation: number; }[]; timeouts: TimeoutEntry[]; };

// A kick or timeout names the membership that the moderator saw, so that it
// never hits someone who left and joined again. A ban is about the person.
export type ModerationAction = { target: string; reason?: string; } & (
    | { kind: "timeout"; generation: number; seconds: number; }
    | { kind: "kick" | "endTimeout"; generation: number; }
    | { kind: "ban" | "unban"; }
);
export type ModerationResult =
    | { state: "done"; until?: number; }
    | { state: "limited"; seconds: number; }
    | { state: "denied" | "conflict" | "invalid" | "unauthorized" | "indeterminate"; };

export type Ban = { member: string; discordId: string | null; by: string; at: number; reason: string | null; };
export type BanPage = { bans: Ban[]; more: boolean; };

const MAX_SECONDS = 2_419_200;
const PAGE = 100;
const paths = {
    timeout: "/moderation/timeouts", endTimeout: "/moderation/timeout-removals", kick: "/moderation/kicks",
    ban: "/bans", unban: "/bans/removals"
} as const;

// Someone who never was a member here has no member ID. Their ban is named after
// the Discord user ID instead.
export const accountKey = (discordId: string) => "d_" + discordId;

function validBanKey(value: unknown): value is string {
    if (validMember(value)) return true;
    try {
        return typeof value === "string" && value === accountKey(snowflake(value.slice(2)));
    } catch {
        return false;
    }
}

// Exactly these fields, and a reason if there is one.
function named(...names: string[]) {
    return (body: unknown) => record(body) && names.every(name => Object.hasOwn(body, name)) &&
        Object.keys(body).length === names.length + (Object.hasOwn(body, "reason") ? 1 : 0);
}

function bansPage(): RequestRule {
    return {
        method: "GET",
        allows(communityId, path, body) {
            const bans = "/v1/communities/" + communityId + paths.ban;
            return body === undefined && (path === bans ||
                path.startsWith(bans + "?after=") && validBanKey(path.slice(bans.length + "?after=".length)));
        }
    };
}

export const moderationRequests = requestTable(
    route("GET", paths.timeout, noBody),
    route("POST", paths.timeout, named("target", "target_generation", "duration_seconds", "request_id")),
    route("POST", paths.endTimeout, named("target", "target_generation", "request_id")),
    route("POST", paths.kick, named("target", "target_generation", "request_id")),
    route("POST", paths.ban, named("target", "request_id")),
    route("POST", paths.unban, named("target", "request_id")),
    bansPage()
);

function validUntil(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function timeoutState(doc: unknown): TimeoutState {
    if (!record(doc) || Object.keys(doc).length !== 2 || !Array.isArray(doc.members) || !Array.isArray(doc.timeouts) ||
        doc.members.length > 256 || doc.timeouts.length > 256) throw new Error("Invalid member timeout state");
    const active = new Map<string, number>();
    const members = doc.members.map(item => {
        if (!record(item) || Object.keys(item).length !== 2) throw new Error("Invalid member timeout state");
        const { member, generation } = item;
        if (!validMember(member) || !validGeneration(generation) || active.has(member)) {
            throw new Error("Invalid member timeout state");
        }
        active.set(member, generation);
        return { member, generation };
    });
    const seen = new Set<string>();
    const timeouts = doc.timeouts.map(item => {
        if (!record(item) || Object.keys(item).length !== 4) throw new Error("Invalid member timeout state");
        const { member, generation, until, revision } = item;
        if (!validMember(member) || !validGeneration(generation) || !validUntil(until) || !validRevision(revision) ||
            active.get(member) !== generation || seen.has(member)) {
            throw new Error("Invalid member timeout state");
        }
        seen.add(member);
        return { member, generation, until, revision };
    });
    return { members, timeouts };
}

function banPage(doc: unknown, after = ""): BanPage {
    if (!record(doc) || Object.keys(doc).length !== 2 || !Array.isArray(doc.bans) || typeof doc.more !== "boolean" ||
        doc.bans.length > PAGE || doc.more && doc.bans.length !== PAGE) throw new Error("Invalid ban list");
    let last = after;
    const bans = doc.bans.map((item): Ban => {
        if (!record(item) || Object.keys(item).length !== 5 || !validBanKey(item.member) || !validMember(item.by) ||
            item.member <= last || !validUntil(item.at) ||
            item.reason !== null && (typeof item.reason !== "string" || ["long", "characters"].includes(reasonProblem(item.reason) ?? ""))) throw new Error("Invalid ban list");
        last = item.member;
        const discordId = item.discordId === null ? null : snowflake(item.discordId);
        if (!validMember(item.member) && item.member !== accountKey(discordId ?? "")) throw new Error("Invalid ban list");
        return { member: item.member, by: item.by, at: item.at, reason: item.reason, discordId };
    });
    return { bans, more: doc.more };
}

function validAction(action: unknown, me: string): action is ModerationAction {
    if (!record(action) || typeof action.kind !== "string" || !Object.hasOwn(paths, action.kind) ||
        !(action.kind === "ban" || action.kind === "unban" ? validBanKey : validMember)(action.target) || action.target === me ||
        action.reason !== undefined && (typeof action.reason !== "string" || reasonProblem(action.reason))) return false;
    if (action.kind === "ban" || action.kind === "unban") return true;
    return validGeneration(action.generation) && (action.kind !== "timeout" ||
        typeof action.seconds === "number" && Number.isSafeInteger(action.seconds) && action.seconds >= 1 && action.seconds <= MAX_SECONDS);
}

function requestBody(action: ModerationAction, requestId: string) {
    return {
        target: action.target,
        ..."generation" in action && { target_generation: action.generation },
        ...action.kind === "timeout" && { duration_seconds: action.seconds },
        ...action.reason !== undefined && { reason: action.reason },
        request_id: requestId
    };
}

// An answer that does not fit the request proves nothing about its outcome.
function answered(doc: unknown, action: ModerationAction): ModerationResult {
    const unclear = { state: "indeterminate" } as const;
    if (!record(doc) || doc.member_id !== action.target || typeof doc.retry !== "boolean") return unclear;
    const count = Object.keys(doc).length;
    if (!("generation" in action)) return count === 2 ? { state: "done" } : unclear;
    if (doc.target_generation !== action.generation || !validRevision(doc.revision)) return unclear;
    if (action.kind === "timeout") return count === 5 && validUntil(doc.until) ? { state: "done", until: doc.until } : unclear;
    return count === 4 && (action.kind !== "kick" || doc.revision === action.generation + 1) ? { state: "done" } : unclear;
}

export function createModeration({ base, status, stop, currentMember, send }: FeatureSession) {
    // Undefined means that this member may not see it.
    async function read<T>(memberId: string, path: string, limit: number, parse: (doc: unknown) => T): Promise<T | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const response = send({ path: base + path, method: "GET", limit });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const result = parse(await response);
            if (status().state !== "active" || !currentMember(memberId)) throw new Error("No member session");
            return result;
        } catch (error) {
            if (error instanceof ForbiddenResponse) return undefined;
            if (error instanceof UnauthorizedResponse) stop("disconnected");
            throw error;
        }
    }

    // After "indeterminate", the same action with the same request ID is safe to
    // send again: the host answers for the first attempt if it was saved.
    async function moderate(memberId: string, action: unknown, requestId: unknown): Promise<ModerationResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        if (!validAction(action, memberId) || !validRequestId(requestId)) return { state: "invalid" };
        try {
            const response = send({
                path: base + paths[action.kind], method: "POST", limit: 16 * 1024, body: requestBody(action, requestId)
            });
            if (!response) {
                stop("expired");
                return { state: "unauthorized" };
            }
            return answered(await response, action);
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                return { state: "unauthorized" };
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NonceConflict) return { state: "conflict" };
            if (error instanceof RateLimitedResponse) return { state: "limited", seconds: Math.ceil(error.limited.retryAfterMs / 1000) };
            if (error instanceof InvalidResponse) return { state: "invalid" };
            return { state: "indeterminate" };
        }
    }

    return {
        moderate,
        timeouts: (memberId: string) => read(memberId, paths.timeout, 256 * 1024, timeoutState),
        async bans(memberId: string, after?: unknown) {
            if (after !== undefined && !validBanKey(after)) throw new Error("Invalid ban list request");
            return read(memberId, paths.ban + (after === undefined ? "" : "?after=" + after), 256 * 1024, doc => banPage(doc, after));
        }
    };
}
