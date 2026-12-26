import { ForbiddenResponse, UnauthorizedResponse } from "./chat";
import { type FeatureSession, requestTable, route } from "./membershipFeature";
import { record } from "./validation";

export type VoiceLease = { lease: string; channelId: string; seat: "listen" | "publish"; expiresAt: number; };
export type VoiceGrant = { grant: string; channelId: string; seat: "listen" | "publish"; expiresAt: number; };

function validChannel(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function validLease(value: unknown): value is string {
    return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function admitBody(body: unknown) {
    return record(body) && Object.keys(body).length === 2 &&
        validChannel(body.channel_id) &&
        (body.seat === "listen" || body.seat === "publish");
}

function leaseBody(body: unknown) {
    return record(body) && Object.keys(body).length === 1 && validLease(body.lease);
}

export const voiceRequests = requestTable(
    route("POST", "/voice/admit", admitBody),
    route("POST", "/voice/grant", leaseBody),
    route("POST", "/voice/renew", leaseBody),
    route("DELETE", "/voice/lease", leaseBody)
);

function voiceLease(doc: unknown, channelId: string, seat: "listen" | "publish"): VoiceLease {
    if (!record(doc) || Object.keys(doc).length !== 5 || doc.version !== 1 ||
        typeof doc.lease !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(doc.lease) ||
        doc.channel_id !== channelId || doc.seat !== seat || typeof doc.expires_at !== "number" ||
        !Number.isSafeInteger(doc.expires_at) || doc.expires_at <= Date.now() ||
        doc.expires_at > Date.now() + 120_000) {
        throw new Error("Invalid voice lease");
    }
    return { lease: doc.lease, channelId, seat, expiresAt: doc.expires_at };
}

function voiceGrantResponse(doc: unknown, channelId: string, seat: "listen" | "publish"): VoiceGrant {
    if (!record(doc) || Object.keys(doc).length !== 5 || doc.version !== 1 ||
        typeof doc.grant !== "string" || !/^icvg1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(doc.grant) ||
        doc.channel_id !== channelId || doc.seat !== seat || typeof doc.expires_at !== "number" ||
        !Number.isSafeInteger(doc.expires_at) || doc.expires_at <= Date.now() ||
        doc.expires_at > Date.now() + 120_000) {
        throw new Error("Invalid voice grant");
    }
    return { grant: doc.grant, channelId, seat, expiresAt: doc.expires_at };
}

export function createVoice({ base, status, stop, currentMember, send }: FeatureSession) {
    let voiceRequest: Promise<VoiceLease> | undefined;

    function voiceAdmit(memberId: string, channelId: string, seat: "listen" | "publish"): Promise<VoiceLease> {
        if (!currentMember(memberId)) return Promise.reject(new Error("No member session"));
        if (!validChannel(channelId) || (seat !== "listen" && seat !== "publish")) {
            return Promise.reject(new Error("Invalid voice admission request"));
        }
        if (voiceRequest) return Promise.reject(new Error("Voice admission already in progress"));
        const pending = (async () => {
            const response = send({
                path: base + "/voice/admit", method: "POST", limit: 16 * 1024,
                body: { channel_id: channelId, seat }
            });
            if (!response) {
                stop("expired");
                throw new Error("No member session");
            }
            try {
                const result = await response;
                if (status().state !== "active") throw new Error("No member session");
                return voiceLease(result, channelId, seat);
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    throw error;
                }
                if (error instanceof ForbiddenResponse) throw new Error("Voice admission was denied", { cause: error });
                throw new Error("Voice admission failed", { cause: error });
            }
        })();
        const tracked = pending.finally(() => {
            if (voiceRequest === tracked) voiceRequest = undefined;
        });
        voiceRequest = tracked;
        return tracked;
    }

    function voiceRenew(memberId: string, lease: VoiceLease): Promise<VoiceLease> {
        if (!currentMember(memberId)) return Promise.reject(new Error("No member session"));
        if (!lease || !validLease(lease.lease) || !validChannel(lease.channelId) ||
            (lease.seat !== "listen" && lease.seat !== "publish")) {
            return Promise.reject(new Error("Invalid voice lease"));
        }
        const pending = (async () => {
            const response = send({
                path: base + "/voice/renew", method: "POST", limit: 16 * 1024,
                body: { lease: lease.lease }
            });
            if (!response) {
                stop("expired");
                throw new Error("No member session");
            }
            try {
                const result = await response;
                if (status().state !== "active") throw new Error("No member session");
                return voiceLease(result, lease.channelId, lease.seat);
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    throw error;
                }
                if (error instanceof ForbiddenResponse) throw new Error("Voice lease was denied", { cause: error });
                throw new Error("Voice lease renewal failed", { cause: error });
            }
        })();
        return pending;
    }

    async function voiceGrant(memberId: string, lease: VoiceLease): Promise<VoiceGrant> {
        if (!currentMember(memberId)) throw new Error("No member session");
        if (!lease || !validLease(lease.lease) || !validChannel(lease.channelId) ||
            (lease.seat !== "listen" && lease.seat !== "publish")) {
            throw new Error("Invalid voice lease");
        }
        const response = send({
            path: base + "/voice/grant", method: "POST", limit: 16 * 1024,
            body: { lease: lease.lease }
        });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const result = await response;
            if (status().state !== "active") throw new Error("No member session");
            return voiceGrantResponse(result, lease.channelId, lease.seat);
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                throw error;
            }
            if (error instanceof ForbiddenResponse) throw new Error("Voice grant was denied", { cause: error });
            throw new Error("Voice grant request failed", { cause: error });
        }
    }

    async function voiceLeave(memberId: string, lease: VoiceLease): Promise<boolean> {
        if (!currentMember(memberId)) throw new Error("No member session");
        if (!lease || !validLease(lease.lease)) throw new Error("Invalid voice lease");
        const response = send({
            path: base + "/voice/lease", method: "DELETE", limit: 16 * 1024,
            body: { lease: lease.lease }
        });
        if (!response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            await response;
            return status().state === "active";
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                throw error;
            }
            if (error instanceof ForbiddenResponse) throw new Error("Voice lease was denied", { cause: error });
            throw new Error("Voice lease release failed", { cause: error });
        }
    }

    return { voiceAdmit, voiceRenew, voiceGrant, voiceLeave };
}
