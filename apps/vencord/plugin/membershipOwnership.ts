import { ForbiddenResponse, NonceConflict, UnauthorizedResponse } from "./chat";
import { type FeatureSession, fields, noBody, type RequestRule, route, validGeneration, validMember } from "./membershipFeature";
import { record } from "./validation";

export type OwnershipState = { owner: string; revision: number; targets: { member: string; generation: number; }[]; };
export type OwnershipConsent = { memberId: string; targetGeneration: number; revision: number; };
export type OwnershipTransfer = { member: string; revision: number; retry: boolean; };

export const ownershipRequests: RequestRule[] = [
    route("GET", "/ownership", noBody),
    route("POST", "/ownership/consent", fields("revision")),
    route("POST", "/ownership/transfer", fields("target", "target_generation", "revision"))
];

function ownershipState(doc: unknown, memberId: string): OwnershipState {
    if (!record(doc) || Object.keys(doc).length !== 3 || typeof doc.owner !== "string" || !validMember(doc.owner) ||
        typeof doc.revision !== "number" || !Number.isSafeInteger(doc.revision) || doc.revision < 0 ||
        doc.revision > 9_007_199_254_740_991 || !Array.isArray(doc.targets) || doc.targets.length > 256 ||
        doc.owner !== memberId && doc.targets.length !== 0) {
        throw new Error("Invalid ownership state");
    }
    const seen = new Set<string>();
    const targets = doc.targets.map(target => {
        if (!record(target) || Object.keys(target).length !== 2 || !validMember(target.member) ||
            target.member === doc.owner || !validGeneration(target.generation) || seen.has(target.member)) {
            throw new Error("Invalid ownership state");
        }
        seen.add(target.member);
        return { member: target.member, generation: target.generation };
    });
    return { owner: doc.owner, revision: doc.revision, targets: doc.owner === memberId ? targets : [] };
}

function ownershipConsent(doc: unknown, memberId: string, revision: number): OwnershipConsent {
    if (!record(doc) || Object.keys(doc).length !== 3 || doc.member_id !== memberId ||
        !validGeneration(doc.target_generation) || typeof doc.revision !== "number" ||
        !Number.isSafeInteger(doc.revision) || doc.revision !== revision) {
        throw new Error("Invalid ownership consent response");
    }
    return { memberId, targetGeneration: doc.target_generation, revision };
}

function ownershipTransfer(doc: unknown, target: string, expected: number): OwnershipTransfer {
    if (!record(doc) || Object.keys(doc).length !== 3 || doc.member_id !== target ||
        typeof doc.revision !== "number" || !Number.isSafeInteger(doc.revision) || doc.revision !== expected + 1 ||
        typeof doc.retry !== "boolean") {
        throw new Error("Invalid ownership transfer response");
    }
    return { member: target, revision: doc.revision, retry: doc.retry };
}

export function createOwnership({ id, origin, base, status, stop, currentMember, send }: FeatureSession) {
    let consentRequest: Promise<OwnershipConsent> | undefined;
    let transferRequest: Promise<OwnershipTransfer> | undefined;

    async function ownership(memberId: string) {
        if (!currentMember(memberId)) throw new Error("No member session");
        const response = send({
            path: base + "/ownership", method: "GET", limit: 64 * 1024
        });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const result = await response;
            if (status().state !== "active") throw new Error("No member session");
            const state = ownershipState(result, memberId);
            if (!currentMember(memberId)) throw new Error("No member session");
            return state;
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                throw error;
            }
            if (error instanceof ForbiddenResponse) return undefined;
            throw new Error("Ownership state request failed", { cause: error });
        }
    }

    function consent(memberId: string, approvedOrigin: string, approvedId: string): Promise<OwnershipConsent> {
        if (approvedOrigin !== origin || approvedId !== id) {
            return Promise.reject(new Error("Ownership consent is unavailable for this community"));
        }
        if (!currentMember(memberId)) return Promise.reject(new Error("No member session"));
        if (consentRequest) return consentRequest;
        const pending = (async () => {
            // Consent always binds to the revision read by this authenticated
            // member; the renderer never supplies or caches a revision.
            const current = await ownership(memberId);
            if (!current) throw new Error("Ownership state unavailable");
            const response = send({
                path: base + "/ownership/consent", method: "POST",
                body: { revision: current.revision }
            });
            if (!response) {
                stop("expired");
                throw new Error("No member session");
            }
            try {
                const result = await response;
                if (status().state !== "active") throw new Error("No member session");
                const accepted = ownershipConsent(result, memberId, current.revision);
                if (!currentMember(memberId)) throw new Error("No member session");
                return accepted;
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    throw error;
                }
                if (error instanceof ForbiddenResponse) {
                    throw new Error("Ownership consent was denied", { cause: error });
                }
                if (error instanceof NonceConflict) {
                    throw new Error("Ownership consent failed: stale ownership revision", { cause: error });
                }
                throw new Error("Ownership consent failed", { cause: error });
            }
        })();
        const tracked = pending.finally(() => {
            if (consentRequest === tracked) consentRequest = undefined;
        });
        consentRequest = tracked;
        return tracked;
    }

    function transfer(memberId: string, target: string): Promise<OwnershipTransfer> {
        if (!currentMember(memberId)) return Promise.reject(new Error("No member session"));
        if (!validMember(target) || target === memberId) return Promise.reject(new Error("Invalid ownership transfer"));
        if (transferRequest) return Promise.reject(new Error("Ownership transfer already in progress"));
        const pending = (async () => {
            // Re-read the owner snapshot for every mutation. The renderer supplies
            // only a target ID; generations and the revision come from the host.
            const current = await ownership(memberId);
            if (!current || current.owner !== memberId) throw new Error("Not community owner");
            if (!Number.isSafeInteger(current.revision) ||
                current.revision < 0 || current.revision > 9_007_199_254_740_991 - 1) {
                throw new Error("Invalid ownership transfer");
            }
            const candidate = current.targets.find(entry => entry.member === target);
            if (!candidate || !validGeneration(candidate.generation)) {
                throw new Error("Invalid ownership transfer");
            }
            if (!currentMember(memberId)) throw new Error("No member session");
            const response = send({
                path: base + "/ownership/transfer", method: "POST", limit: 16 * 1024,
                body: { target, target_generation: candidate.generation, revision: current.revision }
            });
            if (!response) {
                stop("expired");
                throw new Error("No member session");
            }
            try {
                const result = await response;
                if (status().state !== "active") throw new Error("No member session");
                const transferred = ownershipTransfer(result, target, current.revision);
                if (!currentMember(memberId)) throw new Error("No member session");
                return transferred;
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    throw error;
                }
                if (error instanceof ForbiddenResponse) {
                    throw new Error("Ownership transfer was denied", { cause: error });
                }
                if (error instanceof NonceConflict) {
                    throw new Error("Ownership transfer failed: stale ownership revision", { cause: error });
                }
                throw new Error("Ownership transfer failed", { cause: error });
            }
        })();
        const tracked = pending.finally(() => {
            if (transferRequest === tracked) transferRequest = undefined;
        });
        transferRequest = tracked;
        return tracked;
    }

    return { ownership, consent, transfer };
}
