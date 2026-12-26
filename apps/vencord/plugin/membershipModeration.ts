import { ForbiddenResponse, NonceConflict, UnauthorizedResponse } from "./chat";
import { type FeatureSession, fields, noBody, type RequestRule, route, validGeneration, validMember, validRequestId, validRevision } from "./membershipFeature";
import { record } from "./validation";

export type TimeoutEntry = { member: string; generation: number; until: number; revision: number; };
export type TimeoutState = { members: { member: string; generation: number; }[]; timeouts: TimeoutEntry[]; };
export type KickResult = { memberId: string; targetGeneration: number; revision: number; retry: boolean; };
export type TimeoutResult = { memberId: string; targetGeneration: number; until: number; revision: number; retry: boolean; };

export const moderationRequests: RequestRule[] = [
    route("GET", "/moderation/timeouts", noBody),
    route("POST", "/moderation/timeouts", fields("target", "target_generation", "duration_seconds", "request_id")),
    route("POST", "/moderation/kicks", fields("target", "target_generation", "request_id"))
];

function validUntil(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 9_007_199_254_740_991;
}

function timeoutState(doc: unknown): TimeoutState {
    if (!record(doc) || Object.keys(doc).length !== 2 || !Array.isArray(doc.members) || !Array.isArray(doc.timeouts) ||
        doc.members.length > 256 || doc.timeouts.length > 256) throw new Error("Invalid member timeout state");
    const active = new Map<string, number>();
    const members = doc.members.map(item => {
        if (!record(item) || Object.keys(item).length !== 2) throw new Error("Invalid member timeout state");
        const member = item.member, generation = item.generation;
        if (!validMember(member) || !validGeneration(generation) || active.has(member)) {
            throw new Error("Invalid member timeout state");
        }
        active.set(member, generation);
        return { member, generation };
    });
    const seen = new Set<string>();
    const timeouts = doc.timeouts.map(item => {
        if (!record(item) || Object.keys(item).length !== 4) throw new Error("Invalid member timeout state");
        const member = item.member, generation = item.generation, until = item.until, revision = item.revision;
        if (!validMember(member) || !validGeneration(generation) || !validUntil(until) || !validRevision(revision) ||
            active.get(member) !== generation || seen.has(member)) {
            throw new Error("Invalid member timeout state");
        }
        seen.add(member);
        return { member, generation, until, revision };
    });
    return { members, timeouts };
}

function timeoutResult(doc: unknown, target: string, expectedGeneration: number): TimeoutResult {
    if (!record(doc) || Object.keys(doc).length !== 5 || doc.member_id !== target ||
        !validGeneration(doc.target_generation) || doc.target_generation !== expectedGeneration ||
        !validUntil(doc.until) || !validRevision(doc.revision) || typeof doc.retry !== "boolean") {
        throw new Error("Invalid member timeout response");
    }
    return { memberId: target, targetGeneration: expectedGeneration, until: doc.until, revision: doc.revision, retry: doc.retry };
}

function kickResult(doc: unknown, target: string, expectedGeneration: number): KickResult {
    if (!record(doc) || Object.keys(doc).length !== 4 || doc.member_id !== target ||
        doc.target_generation !== expectedGeneration || !validRevision(doc.revision) ||
        doc.revision !== expectedGeneration + 1 || typeof doc.retry !== "boolean") {
        throw new Error("Invalid member kick response");
    }
    return { memberId: target, targetGeneration: expectedGeneration, revision: doc.revision, retry: doc.retry };
}

export function createModeration({ base, status, stop, currentMember, send }: FeatureSession) {
    let timeoutRequest: Promise<TimeoutResult> | undefined;
    let kickRequest: Promise<KickResult> | undefined;
    // Sent kicks whose outcome is unknown, by request ID. The member may already
    // be gone from the list, so an exact retry reuses the generation it named.
    const unconfirmedKicks = new Map<string, { target: string; generation: number; }>();

    async function timeouts(memberId: string): Promise<TimeoutState | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const response = send({
            path: base + "/moderation/timeouts", method: "GET", limit: 256 * 1024
        });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const result = await response;
            if (status().state !== "active") throw new Error("No member session");
            const state = timeoutState(result);
            if (!currentMember(memberId)) throw new Error("No member session");
            return state;
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                throw error;
            }
            if (error instanceof ForbiddenResponse) return undefined;
            throw new Error("Member timeout state request failed", { cause: error });
        }
    }

    function applyTimeout(memberId: string, target: string, durationSeconds: number, requestId: string): Promise<TimeoutResult> {
        if (!currentMember(memberId)) return Promise.reject(new Error("No member session"));
        if (!validMember(target) || target === memberId) return Promise.reject(new Error("Invalid member timeout"));
        if (typeof durationSeconds !== "number" || !Number.isSafeInteger(durationSeconds) ||
            durationSeconds < 1 || durationSeconds > 2_419_200) {
            return Promise.reject(new Error("Invalid member timeout"));
        }
        if (!validRequestId(requestId)) return Promise.reject(new Error("Invalid member timeout"));
        if (timeoutRequest) return Promise.reject(new Error("Member timeout already in progress"));
        const pending = (async (): Promise<TimeoutResult> => {
            // The renderer supplies only a target and duration. Re-read the
            // authoritative active generation before every mutation, even an
            // explicit retry, and never invent or cache one.
            const state = await timeouts(memberId);
            if (!state) throw new Error("Member timeout was denied");
            const candidate = state.members.find(entry => entry.member === target);
            if (!candidate) throw new Error("Target is not an active member");
            if (!currentMember(memberId)) throw new Error("No member session");
            try {
                const response = send({
                    path: base + "/moderation/timeouts", method: "POST", limit: 16 * 1024,
                    body: { target, target_generation: candidate.generation, duration_seconds: durationSeconds, request_id: requestId }
                });
                if (!response) {
                    stop("expired");
                    throw new Error("No member session");
                }
                const result = await response;
                if (status().state !== "active") throw new Error("No member session");
                const applied = timeoutResult(result, target, candidate.generation);
                if (!currentMember(memberId)) throw new Error("No member session");
                return applied;
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    throw error;
                }
                if (error instanceof ForbiddenResponse) throw new Error("Member timeout was denied", { cause: error });
                if (error instanceof NonceConflict) {
                    throw new Error("Member timeout failed: stale target or request conflict", { cause: error });
                }
                throw new Error("Member timeout failed", { cause: error });
            }
        })();
        const tracked = pending.finally(() => {
            if (timeoutRequest === tracked) timeoutRequest = undefined;
        });
        timeoutRequest = tracked;
        return tracked;
    }

    function kickMember(memberId: string, target: string, requestId: string): Promise<KickResult> {
        if (!currentMember(memberId)) return Promise.reject(new Error("No member session"));
        if (!validMember(target) || target === memberId) return Promise.reject(new Error("Invalid member kick"));
        if (!validRequestId(requestId)) return Promise.reject(new Error("Invalid member kick"));
        if (kickRequest) return Promise.reject(new Error("Member kick already in progress"));
        const pending = (async (): Promise<KickResult> => {
            // The renderer supplies only a target. Read the authoritative
            // active generation before every new kick and never invent one.
            const unconfirmed = unconfirmedKicks.get(requestId);
            let generation = unconfirmed?.target === target ? unconfirmed.generation : undefined;
            if (generation === undefined) {
                const state = await timeouts(memberId);
                if (!state) throw new Error("Member kick was denied");
                generation = state.members.find(entry => entry.member === target)?.generation;
                if (generation === undefined) throw new Error("Target is not an active member");
            }
            if (!currentMember(memberId)) throw new Error("No member session");
            try {
                const response = send({
                    path: base + "/moderation/kicks", method: "POST", limit: 16 * 1024,
                    body: { target, target_generation: generation, request_id: requestId }
                });
                if (!response) {
                    stop("expired");
                    throw new Error("No member session");
                }
                const result = await response;
                if (status().state !== "active") throw new Error("No member session");
                const kicked = kickResult(result, target, generation);
                unconfirmedKicks.delete(requestId);
                if (!currentMember(memberId)) throw new Error("No member session");
                return kicked;
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    throw error;
                }
                unconfirmedKicks.delete(requestId);
                if (!(error instanceof ForbiddenResponse || error instanceof NonceConflict)) {
                    if (unconfirmedKicks.size >= 32) unconfirmedKicks.delete(unconfirmedKicks.keys().next().value!);
                    unconfirmedKicks.set(requestId, { target, generation });
                }
                if (error instanceof ForbiddenResponse) throw new Error("Member kick was denied", { cause: error });
                if (error instanceof NonceConflict) {
                    throw new Error("Member kick failed: stale target or request conflict", { cause: error });
                }
                throw new Error("Member kick failed", { cause: error });
            }
        })();
        const tracked = pending.finally(() => {
            if (kickRequest === tracked) kickRequest = undefined;
        });
        kickRequest = tracked;
        return tracked;
    }

    return { timeouts, applyTimeout, kickMember };
}
