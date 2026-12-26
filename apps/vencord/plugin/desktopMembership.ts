import { allowedAttachmentUpload, parseAttachmentIds, validAttachmentId } from "./attachment";
import { type Connection, createChat, ForbiddenResponse, InvalidResponse, NonceConflict, parseMemberHistoryPath, TooLargeResponse, UnauthorizedResponse } from "./chat";
import { createHostSessionCoordinator } from "./hostSessionCoordinator";
import { parseOffer, type WireFormat } from "./identityWire";
import { parseAddress } from "./protocol";
import { record, snowflake } from "./validation";
import { parseOwnerChannels, serializeChannels, type EditableChannel, type OwnerChannelSnapshot, type RawChannel } from "./channelCatalog";
import { parseMemberForumRequest } from "./forum";

type CommunityLocation = { domain: string; origin: string; id: string; name: string; };
type Destination = CommunityLocation & { direct: boolean; };
export type MembershipObservation =
    | ({ state: "ready"; } & Destination)
    | ({ state: "unavailable"; } & CommunityLocation)
    | { state: "unsupported" | "failed"; };
export type OwnershipState = { owner: string; revision: number; targets: { member: string; generation: number; }[]; };
export type OwnershipConsent = { memberId: string; targetGeneration: number; revision: number; };
export type OwnershipTransfer = { member: string; revision: number; retry: boolean; };
export type ChannelReplacementResult =
    | { state: "saved"; revision: number; }
    | { state: "conflict"; }
    | { state: "denied" | "invalid" | "unauthorized" | "unavailable" | "indeterminate"; };
export type TimeoutEntry = { member: string; generation: number; until: number; revision: number; };
export type TimeoutState = { members: { member: string; generation: number; }[]; timeouts: TimeoutEntry[]; };
export type KickResult = { memberId: string; targetGeneration: number; revision: number; retry: boolean; };
export type TimeoutResult = { memberId: string; targetGeneration: number; until: number; revision: number; retry: boolean; };
export type VoiceLease = { lease: string; channelId: string; seat: "listen" | "publish"; expiresAt: number; };
export type VoiceGrant = { grant: string; channelId: string; seat: "listen" | "publish"; expiresAt: number; };
export type MembershipStatus = { state: "active" | "inactive"; memberId: string; } |
    { state: "pending" | "failed" | "expired" | "disconnected"; };

export interface Sender {
    once(event: "destroyed", listener: () => void): void;
    removeListener(event: "destroyed", listener: () => void): void;
}

type Chat = ReturnType<typeof createChat>;
type Owner = { accountId: string; address: string; visit: string; controller: AbortController; };
type MemberRequest = {
    path: string;
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    body?: object;
    credential?: string;
    limit?: number;
    signal: AbortSignal;
};

export interface MemberLiveHandlers {
    message(text: string): void;
    close(code?: number): void;
}

export interface MemberLiveSocket {
    send(text: string): void;
    close(): void;
}

function validInvite(invite: unknown): invite is string {
    return typeof invite === "string" && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(invite);
}

export function allowedMemberRequest(communityId: string, method: MemberRequest["method"], path: string, body?: unknown) {
    if (typeof communityId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(communityId) || typeof path !== "string") return false;
    const base = "/v1/communities/" + communityId;
    const attachments = base + "/attachments";
    const voice = base + "/voice";
    if (path === voice + "/admit") {
        return method === "POST" && record(body) && Object.keys(body).length === 2 &&
            typeof body.channel_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(body.channel_id) &&
            (body.seat === "listen" || body.seat === "publish");
    }
    if (path === voice + "/grant") {
        return method === "POST" && record(body) && Object.keys(body).length === 1 &&
            typeof body.lease === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.lease);
    }
    if (path === voice + "/renew") {
        return method === "POST" && record(body) && Object.keys(body).length === 1 &&
            typeof body.lease === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.lease);
    }
    if (path === voice + "/lease") {
        return method === "DELETE" && record(body) && Object.keys(body).length === 1 &&
            typeof body.lease === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.lease);
    }
    if (path === attachments) return method === "POST" && allowedAttachmentUpload(body);
    if (path.startsWith(attachments + "/")) {
        return method === "GET" && body === undefined && validAttachmentId(path.slice(attachments.length + 1));
    }
    if (method === "GET") {
        if (body !== undefined) return false;
        if (path === base + "/channels") return true;
        if (path.startsWith("/v1/channels/")) {
            try {
                parseMemberHistoryPath(path);
                return true;
            } catch {
                return false;
            }
        }
        const forum = parseMemberForumRequest(communityId, "GET", path);
        return forum === "forum-list" || forum === "forum-thread";
    }
    if (path === base + "/channels") return false;
    if (/^\/v1\/channels\/[A-Za-z0-9_-]{1,128}\/messages$/.test(path)) {
        if (method !== "POST" || !record(body) || "replyTo" in body) return false;
        if (!("attachments" in body)) return true;
        try {
            parseAttachmentIds(body.attachments);
            return Object.keys(body).length === 3 && typeof body.content === "string" &&
                typeof body.nonce === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(body.nonce);
        } catch {
            return false;
        }
    }
    const forum = parseMemberForumRequest(communityId, method, path, body);
    return (forum === "forum-post" || forum === "forum-reply") && method === "POST" ||
        forum === "forum-update" && method === "PATCH";
}

interface Driver {
    anonymous: Chat;
    connect: (address: string) => Connection;
    configured: (domain: string) => boolean;
    identify: (target: Destination, signal: AbortSignal) => Promise<{ memberId: string; proof: string; format: WireFormat; discordId?: string; }>;
    request: (origin: string, request: MemberRequest) => Promise<unknown>;
    watch: (origin: string, path: string, credential: string, signal: AbortSignal,
        handlers: MemberLiveHandlers) => MemberLiveSocket;
}

function admission(doc: Record<string, unknown>, memberId: string, wall: number, started: number,
    expectedFormat: WireFormat, expectedDiscordId?: string) {
    const { admission, revision, remaining_ms: remaining } = doc;
    if (Object.keys(doc).length !== 5 || doc.member_id !== memberId ||
        typeof admission !== "string" || typeof revision !== "number" ||
        !Number.isSafeInteger(revision) || revision < 0 ||
        typeof remaining !== "number" || !Number.isSafeInteger(remaining) || remaining < 1 || remaining > 120_000) {
        throw new Error("Invalid offer");
    }
    parseOffer(admission, memberId, revision, expectedFormat, expectedDiscordId);
    // Don't give time back to the client if the machine slept during the request.
    const valid = () => Date.now() < wall + remaining && performance.now() < started + remaining;
    return { memberId, valid, body: { admission, revision } };
}

function session(driver: Driver, owner: Owner, target: Destination) {
    const { domain, origin, id, name, direct } = target;
    const { controller, address, accountId } = owner;
    const { signal } = controller;
    const base = "/v1/communities/" + id;
    const host = new URL(origin).hostname;
    let state: MembershipStatus | undefined;
    let offer: ReturnType<typeof admission> | undefined;
    let consentRequest: Promise<OwnershipConsent> | undefined;
    let transferRequest: Promise<OwnershipTransfer> | undefined;
    let timeoutRequest: Promise<TimeoutResult> | undefined;
    let kickRequest: Promise<KickResult> | undefined;
    // Sent kicks whose outcome is unknown, by request ID. The member may already
    // be gone from the list, so an exact retry reuses the generation it named.
    const unconfirmedKicks = new Map<string, { target: string; generation: number; }>();
    let voiceRequest: Promise<VoiceLease> | undefined;
    const liveSockets = new Set<MemberLiveSocket>();
    let channelMutation: Promise<ChannelReplacementResult> | undefined;
    let active: { member: string; chat: Chat; logout: () => void; use: (run?: (token: string) => undefined) => boolean; } | undefined;

    function stop(reason: "expired" | "failed" | "disconnected") {
        for (const socket of liveSockets) socket.close();
        liveSockets.clear();
        active?.logout();
        active = undefined;
        offer = undefined;
        state = { state: reason };
        controller.abort();
    }

    function status(): MembershipStatus {
        if (offer && !offer.valid() || active && !active.use()) stop("expired");
        return state ?? { state: "disconnected" };
    }

    // This client and its directory cache belong to a single visit. Discovery
    // stays anonymous. Only the approved v1 member routes can receive a bearer.
    function client(memberId: string) {
        return createChat(key => {
            const anonymous = driver.connect(key);
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            return {
                member: {
                    domain, origin, id, name, direct, memberId,
                    current: () => !signal.aborted && status().state === "active",
                    invalidate: () => stop("disconnected")
                },
                canSend: true,
                async request(hostname, path, limit, write) {
                    deadline.throwIfAborted();
                    if (!write && ((hostname === domain && path === "/.well-known/communities") ||
                        (hostname === host && path === base))) {
                        try {
                            return await anonymous.request(hostname, path, limit);
                        } catch (error) {
                            if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) stop("disconnected");
                            throw error;
                        }
                    }
                    // Validate the complete route, query and body before any credential is consumed.
                    if (hostname !== host || !allowedMemberRequest(id, write?.method ?? "GET", path, write?.body)) {
                        stop("disconnected");
                        throw new Error("Unsupported member request");
                    }
                    let response: Promise<unknown> | undefined;
                    if (!active?.use(credential => {
                        response = driver.request(origin, { path, method: write?.method ?? "GET", body: write?.body, credential, signal: deadline, limit });
                    }) || !response) {
                        stop("expired");
                        throw new Error("No member session");
                    }
                    try {
                        const result = await response;
                        if (status().state !== "active") throw new Error();
                        return result;
                    } catch (error) {
                        // Attachment denial can mean a missing file or a channel
                        // permission change. A forum write can race with a lock
                        // or a role change. Session failures use HTTP 401.
                        if (error instanceof ForbiddenResponse &&
                            (path === base + "/attachments" || path.startsWith(base + "/attachments/") ||
                                write && parseMemberForumRequest(id, write.method, path, write.body))) throw error;
                        if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) {
                            stop("disconnected");
                            throw new ForbiddenResponse("Member access revoked");
                        }
                        if (error instanceof NonceConflict) throw error;
                    }
                    throw new Error("Member request failed");
                }
            };
        });
    }

    async function exchange(memberId: string, action: "resume" | "join", body: object | undefined, valid?: () => boolean,
        expectedFormat?: WireFormat, expectedDiscordId?: string) {
        // Recheck after external browser consent and again at the Join click.
        const current = await driver.anonymous.discover(address);
        signal.throwIfAborted();
        if (valid && !valid()) return stop("expired");
        if (current.domain !== domain || current.origin !== origin || current.id !== id ||
            current.name !== name || current.membership?.direct !== direct) throw new Error("Destination changed");

        const scope = { accountId, domain, origin, communityId: id, memberId };
        let next: ReturnType<typeof admission> | undefined;
        const coordinator = createHostSessionCoordinator({
            now: () => performance.now(),
            operate: () => undefined,
            async exchange() {
                const wall = Date.now(), at = performance.now();
                const request = driver.request(origin, { path: base + "/membership/" + action, method: "POST", body, signal });
                body = undefined;
                const result = await request;
                signal.throwIfAborted();
                if (record(result) && result.state === "inactive" && action === "resume") {
                    if (!expectedFormat) throw new Error("Invalid offer");
                    next = admission(result, memberId, wall, at, expectedFormat, expectedDiscordId);
                    return;
                }
                if (!record(result) || Object.keys(result).length !== 2 || !record(result.metadata) ||
                    Object.keys(result.metadata).length !== 4) throw new Error("Invalid grant");
                return result;
            }
        });
        const installed = await coordinator.begin(scope).approve(scope);
        if (signal.aborted) return coordinator.logout();
        if (installed) {
            active = {
                member: memberId,
                chat: client(memberId), logout: coordinator.logout,
                use: run => coordinator.use(scope, run && ((_destination, credential) => run(credential)))
            };
            state = { state: "active", memberId };
        } else if (next) {
            offer = next;
            state = { state: "inactive", memberId };
        } else stop("failed");
    }

    function start(action: "resume" | "join", approvedOrigin: string, approvedId: string, invite?: string): MembershipStatus {
        if (signal.aborted || approvedOrigin !== origin || approvedId !== id) return { state: "failed" };
        if (action === "join" && (direct ? invite !== undefined : !validInvite(invite))) return { state: "failed" };
        if (action === "resume" ? !!state : status().state !== "inactive" || !offer) return { state: "failed" };
        const selected = offer;
        offer = undefined;
        state = { state: "pending" };
        const work = selected ? exchange(selected.memberId, "join", invite ? { ...selected.body, invite } : selected.body, selected.valid) :
            driver.identify(target, signal).then(({ memberId, proof, format, discordId }) => {
                signal.throwIfAborted();
                return exchange(memberId, "resume", { proof }, undefined, format, discordId);
            });
        void work.catch(() => { if (!signal.aborted) stop("failed"); });
        return state;
    }

    function revoke(scope: "device" | "membership") {
        let response: Promise<unknown> | undefined;
        active?.use(credential => {
            response = driver.request(origin, {
                path: base + (scope === "device" ? "/membership/session" : "/membership"),
                method: "DELETE", credential, signal: AbortSignal.timeout(5000)
            });
        });
        return response;
    }

    function validMember(value: unknown): value is string {
        return typeof value === "string" && /^m_[A-Za-z0-9_-]{43}$/.test(value);
    }

    function validGeneration(value: unknown): value is number {
        return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 9_007_199_254_740_991;
    }

    function validUntil(value: unknown): value is number {
        return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 9_007_199_254_740_991;
    }

    function validRevision(value: unknown): value is number {
        return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 9_007_199_254_740_991;
    }

    function validRequestId(value: unknown): value is string {
        return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
    }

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

    function currentMember(memberId: string): boolean {
        if (!active || status().state !== "active" || active.member !== memberId) {
            stop("expired");
            return false;
        }
        return true;
    }

    function watch(path: string, handlers: MemberLiveHandlers): MemberLiveSocket {
        let socket: MemberLiveSocket | undefined;
        if (!active?.use(credential => {
            // The native transport owns its handshake timeout. The session signal
            // must remain usable for the entire socket lifetime so it only closes
            // when the visit is actually retired.
            socket = driver.watch(origin, path, credential, signal, handlers);
        }) || !socket) {
            stop("expired");
            throw new Error("No member session");
        }
        const liveSocket = socket;
        liveSockets.add(liveSocket);
        return {
            send: text => liveSocket.send(text),
            close: () => {
                liveSockets.delete(liveSocket);
                liveSocket.close();
            }
        };
    }

    async function ownership(memberId: string) {
        if (!currentMember(memberId)) throw new Error("No member session");
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        let response: Promise<unknown> | undefined;
        if (!active!.use(credential => {
            response = driver.request(origin, {
                path: base + "/ownership", method: "GET", credential, signal: deadline, limit: 64 * 1024
            });
        }) || !response) {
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

    async function timeouts(memberId: string): Promise<TimeoutState | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        let response: Promise<unknown> | undefined;
        if (!active!.use(credential => {
            response = driver.request(origin, {
                path: base + "/moderation/timeouts", method: "GET", credential, signal: deadline, limit: 256 * 1024
            });
        }) || !response) {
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
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            let response: Promise<unknown> | undefined;
            try {
                if (!active!.use(credential => {
                    response = driver.request(origin, {
                        path: base + "/moderation/timeouts", method: "POST", credential, signal: deadline, limit: 16 * 1024,
                        body: { target, target_generation: candidate.generation, duration_seconds: durationSeconds, request_id: requestId }
                    });
                }) || !response) {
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
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            let response: Promise<unknown> | undefined;
            try {
                if (!active!.use(credential => {
                    response = driver.request(origin, {
                        path: base + "/moderation/kicks", method: "POST", credential, signal: deadline, limit: 16 * 1024,
                        body: { target, target_generation: generation, request_id: requestId }
                    });
                }) || !response) {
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

    function voiceAdmit(memberId: string, channelId: string, seat: "listen" | "publish"): Promise<VoiceLease> {
        if (!currentMember(memberId)) return Promise.reject(new Error("No member session"));
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(channelId) || (seat !== "listen" && seat !== "publish")) {
            return Promise.reject(new Error("Invalid voice admission request"));
        }
        if (voiceRequest) return Promise.reject(new Error("Voice admission already in progress"));
        const pending = (async () => {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            let response: Promise<unknown> | undefined;
            if (!active!.use(credential => {
                response = driver.request(origin, {
                    path: base + "/voice/admit", method: "POST", credential, signal: deadline, limit: 16 * 1024,
                    body: { channel_id: channelId, seat }
                });
            }) || !response) {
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
        if (!lease || !/^[A-Za-z0-9_-]{43}$/.test(lease.lease) ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(lease.channelId) ||
            (lease.seat !== "listen" && lease.seat !== "publish")) {
            return Promise.reject(new Error("Invalid voice lease"));
        }
        const pending = (async () => {
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            let response: Promise<unknown> | undefined;
            if (!active!.use(credential => {
                response = driver.request(origin, {
                    path: base + "/voice/renew", method: "POST", credential, signal: deadline, limit: 16 * 1024,
                    body: { lease: lease.lease }
                });
            }) || !response) {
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
        if (!lease || !/^[A-Za-z0-9_-]{43}$/.test(lease.lease) ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(lease.channelId) ||
            (lease.seat !== "listen" && lease.seat !== "publish")) {
            throw new Error("Invalid voice lease");
        }
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        let response: Promise<unknown> | undefined;
        if (!active!.use(credential => {
            response = driver.request(origin, {
                path: base + "/voice/grant", method: "POST", credential, signal: deadline, limit: 16 * 1024,
                body: { lease: lease.lease }
            });
        }) || !response) {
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
        if (!lease || !/^[A-Za-z0-9_-]{43}$/.test(lease.lease)) throw new Error("Invalid voice lease");
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        let response: Promise<unknown> | undefined;
        if (!active!.use(credential => {
            response = driver.request(origin, {
                path: base + "/voice/lease", method: "DELETE", credential, signal: deadline, limit: 16 * 1024,
                body: { lease: lease.lease }
            });
        }) || !response) {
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

    async function ownerCatalog(memberId: string): Promise<{ raw: RawChannel[]; snapshot: OwnerChannelSnapshot; } | undefined> {
        if (!currentMember(memberId)) throw new Error("No member session");
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        let response: Promise<unknown> | undefined;
        if (!active!.use(credential => {
            response = driver.request(origin, {
                path: base + "/roles", method: "GET", credential, signal: deadline, limit: 1_048_576
            });
        }) || !response) {
            stop("expired");
            throw new Error("No member session");
        }
        try {
            const result = await response;
            if (status().state !== "active") throw new Error("No member session");
            return parseOwnerChannels(result);
        } catch (error) {
            if (error instanceof UnauthorizedResponse) {
                stop("disconnected");
                throw error;
            }
            if (error instanceof ForbiddenResponse) return undefined;
            throw new Error("Owner channel catalog request failed", { cause: error });
        }
    }

    async function replaceChannels(memberId: string, expectedRevision: number, edits: EditableChannel[]): Promise<ChannelReplacementResult> {
        if (!currentMember(memberId)) return { state: "unauthorized" };
        if (channelMutation) return { state: "indeterminate" };
        const pending = (async (): Promise<ChannelReplacementResult> => {
            let catalog: { raw: RawChannel[]; snapshot: OwnerChannelSnapshot; } | undefined;
            let preflight = true;
            try {
                try {
                    catalog = await ownerCatalog(memberId);
                } catch (error) {
                    if (error instanceof UnauthorizedResponse) {
                        stop("disconnected");
                        return { state: "unauthorized" };
                    }
                    if (error instanceof ForbiddenResponse) return { state: "denied" };
                    return { state: "unavailable" };
                }
                if (!catalog) return { state: "denied" };
                if (catalog.snapshot.revision !== expectedRevision) return { state: "conflict" };
                let channels: ReturnType<typeof serializeChannels>;
                try {
                    channels = serializeChannels(catalog.raw, edits);
                } catch {
                    return { state: "invalid" };
                }
                const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
                let response: Promise<unknown> | undefined;
                if (!active!.use(credential => {
                    response = driver.request(origin, {
                        path: base + "/channels", method: "PUT", credential, signal: deadline,
                        limit: 1_048_576, body: { revision: expectedRevision, channels }
                    });
                }) || !response) return { state: "unauthorized" };
                preflight = false;
                const result = await response;
                if (!record(result) || Object.keys(result).length !== 1 || typeof result.revision !== "number" ||
                    !Number.isSafeInteger(result.revision) || result.revision !== expectedRevision + 1) {
                    return { state: "indeterminate" };
                }
                return { state: "saved", revision: result.revision };
            } catch (error) {
                if (error instanceof UnauthorizedResponse) {
                    stop("disconnected");
                    return { state: "unauthorized" };
                }
                if (error instanceof NonceConflict) return { state: "conflict" };
                if (error instanceof ForbiddenResponse) return { state: "denied" };
                if (error instanceof InvalidResponse || error instanceof TooLargeResponse) return { state: "invalid" };
                if (preflight) return { state: "unavailable" };
                return { state: "indeterminate" };
            }
        })();
        const tracked = pending.finally(() => {
            if (channelMutation === tracked) channelMutation = undefined;
        });
        channelMutation = tracked;
        return tracked;
    }

    function ownershipTransfer(doc: unknown, target: string, expected: number): OwnershipTransfer {
        if (!record(doc) || Object.keys(doc).length !== 3 || doc.member_id !== target ||
            typeof doc.revision !== "number" || !Number.isSafeInteger(doc.revision) || doc.revision !== expected + 1 ||
            typeof doc.retry !== "boolean") {
            throw new Error("Invalid ownership transfer response");
        }
        return { member: target, revision: doc.revision, retry: doc.retry };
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
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            let response: Promise<unknown> | undefined;
            if (!active!.use(credential => {
                response = driver.request(origin, {
                    path: base + "/ownership/consent", method: "POST",
                    body: { revision: current.revision }, credential, signal: deadline
                });
            }) || !response) {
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
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            let response: Promise<unknown> | undefined;
            if (!active!.use(credential => {
                response = driver.request(origin, {
                    path: base + "/ownership/transfer", method: "POST", credential, signal: deadline, limit: 16 * 1024,
                    body: { target, target_generation: candidate.generation, revision: current.revision }
                });
            }) || !response) {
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

    return { start, status, stop, revoke, ownership, ownerCatalog, replaceChannels, consent, transfer, timeouts, applyTimeout, kickMember,
        voiceAdmit, voiceRenew, voiceGrant, voiceLeave, watch, chat: () => {
            const current = status();
            return current.state === "active" ? active?.chat : undefined;
        } };
}

// No global "current user": IPC sender + visit lifetime is the local owner.
// A visit ID is not a credential and cannot be used by another webContents.
export function createDesktopMembership(driver: Driver) {
    type Slot = Owner & { close: () => void; session?: ReturnType<typeof session>; };
    const owners = new WeakMap<Sender, Slot>();

    function find(sender: Sender, visit: string) {
        const owner = owners.get(sender);
        if (owner && owner.visit === visit) return owner;
    }

    async function end(sender: Sender, visit: string, scope: "device" | "membership") {
        const owner = find(sender, visit);
        if (scope === "membership" && owner?.session?.status().state !== "active") return false;
        // Retire local access before awaiting the host. A lost response can hide a committed leave.
        const response = owner?.session?.revoke(scope);
        owner?.close();
        if (!response) return false;
        try {
            return await response === undefined;
        } catch {
            return false;
        }
    }

    async function observe({ sender }: { sender: Sender; }, visit: string, accountId: string, address: string): Promise<MembershipObservation> {
        owners.get(sender)?.close();
        const controller = new AbortController();
        function close() {
            if (owners.get(sender) !== owner) return;
            owners.delete(sender);
            sender.removeListener("destroyed", close);
            owner.session?.stop("disconnected");
            controller.abort();
        }
        const owner: Slot = { visit, accountId, address, controller, close };
        try {
            if (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit)) {
                throw new Error("Invalid visit");
            }
            snowflake(accountId);
            const { domain } = parseAddress(address);
            owners.set(sender, owner);
            sender.once("destroyed", close);
            const { origin, id, name, membership } = await driver.anonymous.discover(address);
            controller.signal.throwIfAborted();
            const location = { domain, origin, id, name };
            if (!driver.configured(domain)) {
                close();
                return membership ? { state: "unavailable", ...location } : { state: "unsupported" };
            }
            if (!membership) throw new Error("Membership unavailable");
            const destination = { ...location, direct: membership.direct };
            owner.session = session(driver, owner, destination);
            return { state: "ready", ...destination };
        } catch {
            close();
            return { state: "failed" };
        }
    }

    return {
        observe,
        action(sender: Sender, visit: string, action: "resume" | "join", origin: string, id: string, invite?: string): MembershipStatus {
            return find(sender, visit)?.session?.start(action, origin, id, invite) ?? { state: "failed" };
        },
        status(sender: Sender, visit: string): MembershipStatus {
            return find(sender, visit)?.session?.status() ?? { state: "disconnected" };
        },
        close(sender: Sender, visit: string, pendingOnly = false) {
            const owner = find(sender, visit);
            if (!pendingOnly || owner?.session?.status().state !== "active") owner?.close();
        },
        signOut: (sender: Sender, visit: string) => end(sender, visit, "device"),
        leave: (sender: Sender, visit: string) => end(sender, visit, "membership"),
        ownership(sender: Sender, visit: string) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.ownership(status.memberId);
        },
        consent(sender: Sender, visit: string, origin: string, id: string) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.consent(status.memberId, origin, id);
        },
        transfer(sender: Sender, visit: string, target: string) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.transfer(status.memberId, target);
        },
        timeouts(sender: Sender, visit: string) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.timeouts(status.memberId);
        },
        applyTimeout(sender: Sender, visit: string, target: string, durationSeconds: number, requestId: string) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.applyTimeout(status.memberId, target, durationSeconds, requestId);
        },
        kickMember(sender: Sender, visit: string, target: string, requestId: string) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.kickMember(status.memberId, target, requestId);
        },
        voiceAdmit(sender: Sender, visit: string, channelId: string, seat: "listen" | "publish") {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.voiceAdmit(status.memberId, channelId, seat);
        },
        voiceRenew(sender: Sender, visit: string, lease: VoiceLease) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.voiceRenew(status.memberId, lease);
        },
        voiceGrant(sender: Sender, visit: string, lease: VoiceLease) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.voiceGrant(status.memberId, lease);
        },
        voiceLeave(sender: Sender, visit: string, lease: VoiceLease) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.voiceLeave(status.memberId, lease);
        },
        watch(sender: Sender, visit: string, path: string, handlers: MemberLiveHandlers) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") throw new Error("No member session");
            return session.watch(path, handlers);
        },
        ownerChannels(sender: Sender, visit: string) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.ownerCatalog(status.memberId).then(result => result?.snapshot);
        },
        replaceChannels(sender: Sender, visit: string, expectedRevision: number, edits: EditableChannel[]) {
            const owner = find(sender, visit);
            const session = owner?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.replaceChannels(status.memberId, expectedRevision, edits);
        },
        chat(sender: Sender, visit: string, address: string) {
            const owner = find(sender, visit);
            const chat = owner?.session?.chat();
            if (!chat || owner?.address !== address) throw new Error("No member session");
            return chat;
        }
    };
}
