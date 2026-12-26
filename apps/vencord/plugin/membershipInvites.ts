import { BadRequestResponse, ForbiddenResponse, InvalidResponse, NonceConflict, NotFoundResponse, TooLargeResponse, UnauthorizedResponse } from "./chat";
import { validInviteCode } from "./inviteCodes";
import { type FeatureRequest, type FeatureSession, fields, noBody, requestTable, route, validMember, validRequestId } from "./membershipFeature";
import { RateLimitedResponse, UntimedLimitResponse } from "./rateLimit";
import { record } from "./validation";

// The host's own bounds. It has no invite without an end.
export const INVITE_AGE = { min: 60, max: 604_800 };
export const INVITE_USES = { min: 1, max: 1_000 };

// An invite that the operator added by hand has no inviter, start or total.
export type Invite = {
    id: string; expires: number; remaining: number;
    inviter: string | null; created: number | null; maxUses: number | null;
};

// Plain values, because Electron keeps only the text of an error. "unknown"
// means that the host may have done it. Repeat the same request to find out.
export type InviteList = { state: "listed"; all: boolean; invites: Invite[]; } | { state: "denied" | "unavailable"; };
export type InviteCreated =
    // The code is shown once. The host keeps only its digest.
    | { state: "created"; invite: Invite; code: string; }
    // A repeated request found that someone has used the invite already.
    | { state: "used"; }
    | { state: "limited"; retryAfterMs?: number; }
    | { state: "denied" | "refused" | "unknown"; };
export type InviteRevoked = { state: "revoked" | "gone" | "limited" | "denied" | "refused" | "unknown"; };

export const inviteRequests = requestTable(
    route("GET", "/invites", noBody),
    route("POST", "/invites", fields("max_age", "max_uses", "request_id")),
    route("POST", "/invites/revoke", fields("id", "request_id"))
);

const LIST_LIMIT = 1_000;

function count(value: unknown, min: number, max: number): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function validInviteId(value: unknown): value is string {
    return typeof value === "string" && /^inv-[0-9a-f]{32}$/.test(value);
}

function parseInvite(doc: unknown): Invite {
    if (!record(doc) || Object.keys(doc).length !== 6) throw new Error("Invalid invite");
    const { id, inviter, created, expires, remaining, max_uses: maxUses } = doc;
    if (!validInviteId(id) || !count(expires, 0, Number.MAX_SAFE_INTEGER) || !count(remaining, 1, INVITE_USES.max)) {
        throw new Error("Invalid invite");
    }
    if (inviter === null && created === null && maxUses === null) return { id, expires, remaining, inviter, created, maxUses };
    if (!validMember(inviter) || !count(created, 0, Number.MAX_SAFE_INTEGER) || !count(maxUses, remaining, INVITE_USES.max)) {
        throw new Error("Invalid invite");
    }
    return { id, expires, remaining, inviter, created, maxUses };
}

function parseList(doc: unknown): InviteList {
    if (!record(doc) || Object.keys(doc).length !== 2 || typeof doc.all !== "boolean" || !Array.isArray(doc.invites) ||
        doc.invites.length > LIST_LIMIT) throw new Error("Invalid invite list");
    const invites = doc.invites.map(parseInvite);
    if (new Set(invites.map(invite => invite.id)).size !== invites.length) throw new Error("Duplicate invite");
    return { state: "listed", all: doc.all, invites };
}

function parseCreated(doc: unknown, memberId: string, maxUses: number): InviteCreated {
    if (!record(doc) || Object.keys(doc).length !== 3 || !("invite" in doc) || typeof doc.retry !== "boolean") {
        throw new Error("Invalid invite response");
    }
    const invite = doc.invite === null ? undefined : parseInvite(doc.invite);
    if (invite && (invite.inviter !== memberId || invite.maxUses !== maxUses)) throw new Error("Invalid invite response");
    if (doc.code === null && doc.retry) return { state: "used" };
    if (!invite || !validInviteCode(doc.code)) throw new Error("Invalid invite response");
    return { state: "created", invite, code: doc.code };
}

export function createInvites({ base, status, stop, currentMember, send }: FeatureSession) {
    // `parse` runs only on an answer that arrived while the member was signed in.
    async function ask<T>(memberId: string, request: FeatureRequest, parse: (doc: unknown) => T):
    Promise<T | { state: "denied"; } | { state: "gone"; } | { state: "refused"; } | { state: "unknown"; } | { state: "limited"; retryAfterMs?: number; }> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const response = send(request);
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const doc = await response;
            if (status().state !== "active") throw new Error("No member session");
            return parse(doc);
        } catch (error) {
            // Refused before it was looked at, so nothing was created or revoked.
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                throw new Error("No member session", { cause: error });
            }
            if (error instanceof ForbiddenResponse) return { state: "denied" };
            if (error instanceof NotFoundResponse) return { state: "gone" };
            if (error instanceof RateLimitedResponse) return { state: "limited", retryAfterMs: error.limited.retryAfterMs };
            if (error instanceof UntimedLimitResponse) return { state: "limited" };
            if (error instanceof NonceConflict || error instanceof BadRequestResponse || error instanceof InvalidResponse ||
                error instanceof TooLargeResponse) return { state: "refused" };
            // Never pass the answer on, not even in an error: it can hold a code.
            return { state: "unknown" };
        }
    }

    async function invites(memberId: string): Promise<InviteList> {
        const result = await ask(memberId, { path: base + "/invites", method: "GET", limit: 512 * 1024 }, parseList);
        return result.state === "listed" || result.state === "denied" ? result : { state: "unavailable" };
    }

    async function createInvite(memberId: string, maxAge: number, maxUses: number, requestId: string): Promise<InviteCreated> {
        if (!count(maxAge, INVITE_AGE.min, INVITE_AGE.max) || !count(maxUses, INVITE_USES.min, INVITE_USES.max) || !validRequestId(requestId)) {
            throw new Error("Invalid invite request");
        }
        const result = await ask(memberId, {
            path: base + "/invites", method: "POST", limit: 16 * 1024,
            body: { max_age: maxAge, max_uses: maxUses, request_id: requestId }
        }, doc => parseCreated(doc, memberId, maxUses));
        return result.state === "gone" ? { state: "refused" } : result;
    }

    async function revokeInvite(memberId: string, id: string, requestId: string): Promise<InviteRevoked> {
        if (!validInviteId(id) || !validRequestId(requestId)) throw new Error("Invalid invite request");
        const { state } = await ask(memberId, {
            path: base + "/invites/revoke", method: "POST", limit: 16 * 1024, body: { id, request_id: requestId }
        }, doc => {
            if (!record(doc) || Object.keys(doc).length !== 2 || doc.id !== id || typeof doc.retry !== "boolean") {
                throw new Error("Invalid invite response");
            }
            return { state: "revoked" as const };
        });
        return { state };
    }

    return { invites, createInvite, revokeInvite };
}
