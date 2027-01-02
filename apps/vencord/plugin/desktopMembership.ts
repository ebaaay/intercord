import type { IconCommunity } from "./communityIconCache";
import { type Connection, BadRequestResponse, createChat, ForbiddenResponse, FullResponse, NonceConflict, NotFoundResponse, type Removal, UnauthorizedResponse, UnavailableResponse } from "./chat";
import { createHostSessionCoordinator } from "./hostSessionCoordinator";
import { parseOffer, type WireFormat } from "./identityWire";
import type { Profile } from "./memberProfile";
import type { MemberRoute, SignedProfile } from "./memberRoute";
import { parseAddress } from "./protocol";
import { AutoModBlock } from "./autoModBlock";
import { RateLimitedResponse } from "./rateLimit";
import { record, snowflake } from "./validation";
import type { EditableChannel } from "./channelCatalog";
import { parseMemberForumRequest } from "./forum";
import { type ChannelAction, createChannelEditor } from "./membershipChannelEditor";
import { createChannels } from "./membershipChannels";
import { ENDS_VOICE_MS, type FeatureRequest, type FeatureSession } from "./membershipFeature";
import { validInviteCode } from "./inviteCodes";
import type { ExpressionAction, PictureName } from "./expressions";
import { createExpressions } from "./membershipExpressions";
import { createIcon } from "./membershipIcon";
import { createInvites } from "./membershipInvites";
import { createModeration, type ModerationAction } from "./membershipModeration";
import type { OnboardingAction } from "./onboarding";
import { createOnboarding } from "./membershipOnboarding";
import { createOwnership } from "./membershipOwnership";
import { createAutoMod, type AutoModSave } from "./membershipAutoMod";
import { type AuditQuery, createAudit } from "./membershipAudit";
import { allowedThreadRequest } from "./membershipThreads";
import { createSearch, type SearchQuery } from "./membershipSearch";
import { createReadState, READ_FLUSH_MS, type ReadMark } from "./membershipReadState";
import { createRenewal } from "./membershipRenewal";
import { allowedLivePath, allowedMemberRequest, allowedRequest, memberRequests } from "./membershipRequests";
import { type CommunitySettings, createSettings, type SettingsValues } from "./membershipSettings";
import { createRoles, type RoleAction } from "./membershipRoles";
import { type FailureReason, SignInFailure } from "./signInFailure";
import { createUploads } from "./uploads";
import { createStage, knowsNumbers } from "./membershipStage";
import type { StageResult, StageStep } from "./stageCall";
import { createVoiceLine, type VoiceLine, type VoiceSocket, type VoiceSocketHandlers } from "./voiceBridge";
import type { PictureSeat, PictureSource, VoiceSeat, VoiceVersion } from "./voiceSignal";
import { createTurnCheck } from "./voiceTurn";

type CommunityLocation = { domain: string; origin: string; id: string; name: string; };
// `issuer` is the sign-in service the person will use. The lab has none to name.
// `invites` is set if members can make and manage invites here.
type Destination = CommunityLocation & Pick<IconCommunity, "communityIcon"> & { direct: boolean; issuer?: string; invites?: true; aliases?: string[];
    // Set if the host offers voice, in the one form this client knows.
    voice?: true;
    // And this if it has cameras and screens too.
    pictures?: true;
    // And this if its channels can be stages.
    stages?: true; };
export type MembershipObservation =
    | ({ state: "ready"; } & Destination)
    // Still signed in from an earlier visit.
    | ({ state: "active"; memberId: string; } & Destination)
    | ({ state: "unavailable" | "untrusted"; } & CommunityLocation)
    | { state: "unsupported" | "failed"; };
export type MembershipStatus = { state: "active" | "inactive"; memberId: string; shares?: Profile; } |
    { state: "pending" | "expired"; } | { state: "disconnected"; reason?: Removal; } | { state: "failed"; reason?: FailureReason; };

// The page behind a visit is gone: its window closed, it reloaded or went to
// another document, or its process crashed. Discord's own routing stays in one
// document and fires none of these.
const pageEnds = ["destroyed", "did-navigate", "render-process-gone"] as const;
type PageEnd = typeof pageEnds[number];

export interface Sender {
    once(event: PageEnd, listener: () => void): void;
    removeListener(event: PageEnd, listener: () => void): void;
}

type Chat = ReturnType<typeof createChat>;
// `sender` comes from Electron's IPC event, never from a renderer's arguments.
type Owner = { sender: Sender; accountId: string; address: string; visit: string; controller: AbortController; };

export interface MemberLiveHandlers {
    message(text: string): void;
    close(code?: number): void;
}

export interface MemberLiveSocket {
    send(text: string): void;
    close(): void;
}

interface Driver extends MemberRoute {
    anonymous: Chat;
    connect: (address: string) => Connection;
}

function admission(doc: Record<string, unknown>, memberId: string, wall: number, started: number,
    expectedFormat: WireFormat, expectedDiscordId?: string, profile?: SignedProfile) {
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
    // Joining sends the same profile as the sign-in that made the offer.
    return { memberId, valid, body: { admission, revision }, profile };
}

function session(route: Driver, owner: Owner, target: Destination) {
    const { domain, origin, id, name, direct } = target;
    const { controller, address, accountId, sender } = owner;
    const { signal } = controller;
    const base = "/v1/communities/" + id;
    const host = new URL(origin).hostname;
    let state: MembershipStatus | undefined;
    // Every request of this session goes through here, so that none can lose
    // what the host said about its end.
    let removal: Removal | undefined;
    const driver: Driver = {
        ...route,
        request: (to, request) => route.request(to, request).catch(error => {
            if (error instanceof UnauthorizedResponse) removal = error.removal;
            throw error;
        })
    };
    let offer: ReturnType<typeof admission> | undefined;
    const liveSockets = new Set<MemberLiveSocket | VoiceSocket>();
    let over = false;
    const readFlushes = new Map<string, AbortSignal>();
    const uploads = createUploads();
    let active: {
        member: string; chat: Chat; logout: () => void; use: (run?: (token: string) => undefined) => boolean;
        renewal: ReturnType<typeof createRenewal>;
    } | undefined;

    function stop(reason: "expired" | "failed" | "disconnected", why?: FailureReason) {
        over = true;
        for (const socket of liveSockets) socket.close();
        liveSockets.clear();
        readFlushes.clear();
        active?.logout();
        active = undefined;
        offer = undefined;
        // Only the public route explains itself. The lab has its own operator.
        state = reason === "failed" && why && (driver.issuer || why === "invite" || why === "banned") ? { state: reason, reason: why }
            : reason === "disconnected" && removal ? { state: reason, reason: removal } : { state: reason };
        controller.abort();
    }

    function status(): MembershipStatus {
        if (offer && !offer.valid() || active && !active.use()) stop("expired");
        return state ?? { state: "disconnected" };
    }

    // Run one request with the bearer. While a renewal has had no answer for too
    // long, the bearer may be a replaced one, and using it would end the sign-in.
    function withBearer(run: (token: string) => undefined) {
        if (active && !active.renewal.safe()) throw new UnavailableResponse("Waiting for the session to be renewed");
        return !!active?.use(run);
    }

    // For a request that takes minutes. Call the result once it is over.
    function holdBearer() {
        if (!active) throw new Error("No member session");
        return active.renewal.hold();
    }

    // This client and its directory cache belong to a single visit. Discovery
    // stays anonymous. Only the approved v1 member routes can receive a bearer.
    function client(memberId: string) {
        return createChat(key => {
            const anonymous = driver.connect(key);
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
            return {
                member: {
                    domain, origin, id, memberId,
                    current: () => !signal.aborted && status().state === "active",
                    invalidate: () => stop("disconnected"),
                    trusts: issuer => driver.trusts(origin, issuer)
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
                    const request = { path, method: write?.method ?? "GET" as const, body: write?.body, limit };
                    function start(send: (credential: string) => Promise<unknown>) {
                        let response: Promise<unknown> | undefined;
                        if (!withBearer(credential => { response = send(credential); }) || !response) {
                            stop("expired");
                            throw new Error("No member session");
                        }
                        return response;
                    }
                    const response = path === base + "/attachments" && write?.body && "data" in write.body
                        ? uploads.run(write.body.nonce, holdBearer, upload =>
                            start(credential => driver.request(origin, { ...request, credential, signal, upload })))
                        : start(credential => driver.request(origin, { ...request, credential, signal: deadline }));
                    try {
                        const result = await response;
                        if (status().state !== "active") throw new Error();
                        return result;
                    } catch (error) {
                        if (error instanceof Error && error.message === "Upload stopped") throw error;
                        const forum = parseMemberForumRequest(id, request.method, path, write?.body);
                        const threadMembers = allowedThreadRequest(id, request.method, path, write?.body);
                        // Attachment denial can mean a missing file or a channel
                        // permission change. A message or forum write can race
                        // with a lock or a role change, and one channel or forum
                        // can be hidden. Session failures use HTTP 401.
                        if (error instanceof ForbiddenResponse &&
                            (path.startsWith(base + "/channels/") || path === base + "/attachments" || path.startsWith(base + "/attachments/") ||
                                write && /^\/v1\/channels\/[^/]+\/messages$/.test(path) ||
                                forum || threadMembers)) throw error;
                        if (error instanceof ForbiddenResponse || error instanceof UnauthorizedResponse) {
                            stop("disconnected");
                            throw new ForbiddenResponse("Member access revoked");
                        }
                        if (error instanceof AutoModBlock || error instanceof NonceConflict || error instanceof BadRequestResponse ||
                            error instanceof RateLimitedResponse) throw error;
                        // The open thread closes, and nothing else does.
                        // So does the message that a new thread would start from.
                        if (error instanceof NotFoundResponse && (forum === "forum-thread" || threadMembers ||
                            forum === "forum-post" && write?.body && "source" in write.body)) throw error;
                        // A channel or private thread that can hold no more says so without a wait.
                        if (error instanceof FullResponse && write && (forum || threadMembers)) throw new FullResponse("Member request failed");
                    }
                    throw new Error("Member request failed");
                }
            };
        });
    }

    async function exchange(memberId: string, action: "resume" | "join", body: object | undefined,
        valid?: (current: Awaited<ReturnType<Chat["discover"]>>) => boolean,
        expectedFormat?: WireFormat, expectedDiscordId?: string, profile?: SignedProfile) {
        // Recheck after external browser consent and again at the Join click.
        const current = await driver.anonymous.discover(address);
        signal.throwIfAborted();
        if (valid && !valid(current)) return stop("expired");
        if (current.domain !== domain || current.origin !== origin || current.id !== id ||
            current.name !== name || current.membership?.direct !== direct ||
            !driver.trusts(origin, current.signIn?.issuer)) throw new Error("Destination changed");

        const scope = { accountId, domain, origin, communityId: id, memberId };
        let next: ReturnType<typeof admission> | undefined;
        let refused: "invite" | "banned" | undefined;
        const coordinator = createHostSessionCoordinator({
            now: () => performance.now(),
            operate: () => undefined,
            async exchange() {
                const wall = Date.now(), at = performance.now();
                const sent = profile;
                const request = driver.request(origin, {
                    path: base + "/membership/" + action, method: "POST", body, signal, profile: sent?.statement
                });
                const withInvite = !!body && "invite" in body;
                // The session keeps this function. Only an offer to join keeps the statement.
                body = profile = undefined;
                const result = await request.catch(error => {
                    // The host answers the same for every code that does not work.
                    if (error instanceof ForbiddenResponse) refused = error.removal === "banned" ? "banned" : withInvite ? "invite" : undefined;
                    throw error;
                });
                signal.throwIfAborted();
                if (record(result) && result.state === "inactive" && action === "resume") {
                    if (!expectedFormat) throw new Error("Invalid offer");
                    next = admission(result, memberId, wall, at, expectedFormat, expectedDiscordId, sent);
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
                use: run => coordinator.use(scope, run && ((_destination, credential) => run(credential))),
                renewal: createRenewal(coordinator.left(), {
                    signal, ended: () => stop("disconnected"),
                    install: (result, bearer, sent) => coordinator.replace(scope, result, bearer, sent),
                    async send(next) {
                        let response: Promise<unknown> | undefined;
                        if (!active?.use(credential => {
                            response = driver.request(origin, {
                                path: base + "/membership/session/renew", method: "POST", body: { next }, credential,
                                signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])
                            });
                        }) || !response) {
                            stop("expired");
                            throw new Error("No member session");
                        }
                        return response;
                    }
                })
            };
            state = { state: "active", memberId };
        } else if (next) {
            offer = next;
            state = { state: "inactive", memberId, ...next.profile && { shares: next.profile.shares } };
        } else stop("failed", refused ?? "community");
    }

    function start(action: "resume" | "join", approvedOrigin: string, approvedId: string, invite?: string, alias?: string): MembershipStatus {
        if (signal.aborted || approvedOrigin !== origin || approvedId !== id) return { state: "failed" };
        if (action === "join" && (direct ? invite !== undefined : !validInviteCode(invite))) return { state: "failed" };
        if (action === "resume" ? !!state : status().state !== "inactive" || !offer) return { state: "failed" };
        const selected = offer;
        offer = undefined;
        state = { state: "pending" };
        const work = selected ? exchange(selected.memberId, "join", invite ? { ...selected.body, invite } : selected.body, current => {
            if (alias !== undefined && !current.aliases?.includes(alias)) throw new SignInFailure("invite");
            return selected.valid();
        }, undefined, undefined, selected.profile) :
            driver.identify(target, signal, { sender, accountId }).then(({ memberId, proof, format, discordId, profile }) => {
                signal.throwIfAborted();
                // From here on the community decides, not the sign-in service.
                return exchange(memberId, "resume", { proof }, undefined, format, discordId, profile)
                    .catch(() => { throw new SignInFailure("community"); });
            });
        void work.catch(error => { if (!signal.aborted) stop("failed", error instanceof SignInFailure ? error.reason : undefined); });
        return state;
    }

    function revoke(scope: "device" | "membership") {
        let response: Promise<unknown> | undefined;
        // Signing out works with a replaced bearer too. Leaving does not.
        if (scope === "membership" && active && !active.renewal.safe()) return undefined;
        active?.use(credential => {
            response = driver.request(origin, {
                path: base + (scope === "device" ? "/membership/session" : "/membership"),
                method: "DELETE", credential, signal: AbortSignal.timeout(5000)
            });
        });
        return response;
    }

    function currentMember(memberId: string): boolean {
        if (!active || status().state !== "active" || active.member !== memberId) {
            stop("expired");
            return false;
        }
        return true;
    }

    function watch(path: string, handlers: MemberLiveHandlers): MemberLiveSocket {
        if (!allowedLivePath(id, path)) throw new Error("Unsupported live path");
        let socket: MemberLiveSocket | undefined;
        if (!withBearer(credential => {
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

    // The one voice path of this community. Every connection uses the bearer of that moment.
    function voice(handlers: VoiceSocketHandlers): VoiceSocket {
        // The same answer as from a host that no longer knows the sign-in.
        const close = (status?: number) => over ? handlers.close(401, removal) : handlers.close(status);
        if (status().state !== "active") {
            close();
            return { send() {}, close() {} };
        }
        let socket: VoiceSocket | undefined;
        if (!withBearer(credential => {
            socket = driver.voice(origin, base + "/voice/live", credential, signal, {
                message: handlers.message,
                close(status, why) {
                    if (socket) liveSockets.delete(socket);
                    // The host no longer knows this sign-in, as after any other request.
                    if (status === 401 && !over) {
                        removal = why;
                        stop("disconnected");
                    }
                    close(status);
                }
            });
        }) || !socket) {
            stop("expired");
            throw new Error("No member session");
        }
        liveSockets.add(socket);
        return socket;
    }

    // All a feature file gets. It names a request from its own row of
    // memberRequests; the bearer, origin and deadline are added here only.
    function feature(name: keyof typeof memberRequests): FeatureSession {
        function send(request: FeatureRequest) {
            const { path, method, body, limit, endsVoice } = request;
            if (!allowedRequest(memberRequests[name], id, method, path, body)) {
                stop("disconnected");
                throw new Error("Unsupported member request");
            }
            if (request.upload) return uploads.run(request.upload, holdBearer, async upload => {
                let response: Promise<unknown> | undefined;
                if (!withBearer(credential => {
                    response = driver.request(origin, { path, method, body, limit, credential, signal, upload });
                })) throw new UnauthorizedResponse("No member session");
                return response;
            });
            const signals = [signal, AbortSignal.timeout(endsVoice ? ENDS_VOICE_MS : 5000)];
            if (request.signal) signals.push(request.signal);
            const deadline = AbortSignal.any(signals);
            deadline.throwIfAborted();
            let response: Promise<unknown> | undefined;
            if (!withBearer(credential => {
                response = driver.request(origin, { path, method, body, limit, credential, signal: deadline, ...endsVoice && { endsVoice } });
            })) return undefined;
            return response;
        }
        return { id, origin, base, status, stop, currentMember, send };
    }

    return {
        ...createAudit(feature("audit")),
        autoMod: createAutoMod(feature("autoMod")),
        ...createChannelEditor(feature("channelEditor")),
        ...createChannels(feature("channels")),
        ...createExpressions(feature("expressions")),
        ...createIcon(feature("icon")),
        ...createInvites(feature("invites")),
        ...createModeration(feature("moderation")),
        onboarding: createOnboarding(feature("onboarding")),
        ...createOwnership(feature("ownership")),
        ...createReadState(feature("readState")),
        ...createSearch(feature("search")),
        roleSettings: createRoles(feature("roles")),
        ...createSettings(feature("settings")),
        stage: createStage(feature("stage")),
        target, start, status, stop, revoke, watch, voice, uploads, readFlushes, chat: () => {
            const current = status();
            return current.state === "active" ? active?.chat : undefined;
        }
    };
}

// Communities that stay signed in while another view is open, per window.
const maxKept = 16;

function onPageEnd(sender: Sender, run: () => void) {
    for (const event of pageEnds) sender.once(event, run);
    return () => { for (const event of pageEnds) sender.removeListener(event, run); };
}

// No global "current user": IPC sender + visit lifetime is the local owner.
// A visit ID is not a credential and cannot be used by another webContents.
export function createDesktopMembership(driver: Driver) {
    type Session = ReturnType<typeof session>;
    // `release` gives up the visit without ending its session.
    type Slot = Owner & { release: () => void; close: (told?: boolean) => void; session?: Session; };
    type Kept = { accountId: string; address: string; session: Session; };
    const owners = new WeakMap<Sender, Slot>();
    const kept = new WeakMap<Sender, { entries: Map<string, Kept>; stopWatching: () => void; }>();
    // A call belongs to a sign-in, not to its view, so it goes on while another one is open.
    const calls = new WeakMap<Sender, { key: string; channelId: string; line: VoiceLine; session: Session; pictures: Map<string, { key: string; line: VoiceLine; }>; }>();
    const keptKey = (accountId: string, { domain, origin, id }: CommunityLocation) => JSON.stringify([accountId, domain, origin, id]);

    // The end of a sign-in on this device. The host hears of it once, if it can.
    // Otherwise its session ends within 15 minutes, because nobody renews it.
    function finish(sender: Sender, session: Session | undefined, told = false) {
        // While the sign-in still works, so that the host hears of it.
        if (session && calls.get(sender)?.session === session) endCall(sender);
        if (!told) void session?.revoke("device")?.catch(() => {});
        session?.stop("disconnected");
    }

    function endCall(sender: Sender) {
        const call = calls.get(sender);
        calls.delete(sender);
        endPictures(call);
        call?.line.stop();
    }

    // Before the call, because the host ends them with it.
    function endPictures(call: { pictures: Map<string, { line: VoiceLine; }>; } | undefined) {
        for (const { line } of call?.pictures.values() ?? []) line.stop();
        call?.pictures.clear();
    }

    // Takes a kept session out of the list, without ending it.
    function take(sender: Sender, key: string) {
        const mine = kept.get(sender);
        const entry = mine?.entries.get(key);
        if (mine?.entries.delete(key) && !mine.entries.size) {
            mine.stopWatching();
            kept.delete(sender);
        }
        return entry;
    }

    function endKept(sender: Sender, match: (entry: Kept, key: string) => boolean) {
        for (const [key, entry] of [...kept.get(sender)?.entries ?? []]) if (match(entry, key)) {
            take(sender, key);
            finish(sender, entry.session);
        }
    }

    // Leave the view but stay signed in.
    function hide(sender: Sender, visit: string, flushReads = false) {
        const owner = find(sender, visit);
        const { session, accountId, address } = owner ?? {};
        if (!owner || !session || session.status().state !== "active") return owner?.close();
        owner.release();
        const key = keptKey(accountId!, session.target);
        finish(sender, take(sender, key)?.session);
        // The first one was left the longest ago. Only that one makes room, and never the one with the call.
        const [oldest] = [...kept.get(sender)?.entries ?? []].find(([, entry]) => entry.session !== calls.get(sender)?.session) ?? [];
        if (oldest !== undefined && (kept.get(sender)?.entries.size ?? 0) >= maxKept) finish(sender, take(sender, oldest)?.session);
        let mine = kept.get(sender);
        // One set of listeners for all of them.
        if (!mine) kept.set(sender, mine = { entries: new Map(), stopWatching: onPageEnd(sender, () => endKept(sender, () => true)) });
        if (flushReads) {
            const deadline = AbortSignal.timeout(READ_FLUSH_MS);
            session.readFlushes.set(visit, deadline);
            deadline.addEventListener("abort", () => session.readFlushes.delete(visit), { once: true });
        }
        mine.entries.set(key, { accountId: accountId!, address: address!, session });
    }

    function find(sender: Sender, visit: string) {
        const owner = owners.get(sender);
        if (owner && owner.visit === visit) return owner;
    }

    async function end(sender: Sender, visit: string, scope: "device" | "membership") {
        const owner = find(sender, visit);
        if (scope === "membership" && owner?.session?.status().state !== "active") return false;
        // Retire local access before awaiting the host. A lost response can hide a committed leave.
        const response = owner?.session?.revoke(scope);
        owner?.close(!!response);
        if (!response) return false;
        try {
            return await response === undefined;
        } catch {
            return false;
        }
    }

    async function observe({ sender }: { sender: Sender; }, visit: string, accountId: string, address: string): Promise<MembershipObservation> {
        const previous = owners.get(sender);
        if (previous) hide(sender, previous.visit);
        const controller = new AbortController();
        let stopWatching = () => {};
        function release() {
            if (owners.get(sender) === owner) owners.delete(sender);
            stopWatching();
        }
        // `told` if the host already has the request that ends the session.
        function close(told = false) {
            if (owners.get(sender) !== owner) return;
            release();
            finish(sender, owner.session, told);
            controller.abort();
        }
        const owner: Slot = { sender, visit, accountId, address, controller, release, close };
        try {
            if (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit)) {
                throw new Error("Invalid visit");
            }
            snowflake(accountId);
            const { domain } = parseAddress(address);
            owners.set(sender, owner);
            stopWatching = onPageEnd(sender, () => close());
            // Another Discord account never meets this one's sessions.
            endKept(sender, entry => entry.accountId !== accountId);
            const { origin, id, name, membership, signIn, invites, aliases, communityIcon, voiceChat, voiceChatV2, stageChannels } = await driver.anonymous.discover(address);
            controller.signal.throwIfAborted();
            const location = { domain, origin, id, name };
            // A community that moved is another one and needs a new approval.
            const key = keptKey(accountId, location);
            endKept(sender, (entry, other) => entry.address === address && other !== key);
            const configured = driver.configured(domain);
            // The public route also opens communities without members. The lab doesn't.
            if (!configured || !membership && driver.issuer) {
                close();
                return membership ? { state: "unavailable", ...location } : { state: "unsupported" };
            }
            if (!membership) throw new Error("Membership unavailable");
            // Refuse before anything reaches a sign-in service.
            if (!driver.trusts(origin, signIn?.issuer)) {
                endKept(sender, (_entry, other) => other === key);
                close();
                return { state: "untrusted", ...location };
            }
            const destination = { ...location, direct: membership.direct, ...driver.issuer && { issuer: driver.issuer },
                ...communityIcon && { communityIcon }, ...invites && { invites: true as const }, ...aliases && { aliases }, ...voiceChat && { voice: true as const },
                ...voiceChatV2 && { pictures: true as const }, ...knowsNumbers(origin, id, stageChannels?.guildId) && { stages: true as const } };
            const earlier = take(sender, key);
            const status = earlier?.session.status();
            if (earlier && status?.state === "active") {
                owner.session = earlier.session;
                // The host may have changed this since the last visit.
                earlier.session.target.voice = destination.voice;
                earlier.session.target.pictures = destination.pictures;
                earlier.session.target.stages = destination.stages;
                const call = calls.get(sender);
                if (call?.session === earlier.session) {
                    if (!destination.voice) endCall(sender);
                    else if (!destination.pictures) endPictures(call);
                }
                return { state: "active", memberId: status.memberId, ...destination };
            }
            owner.session = session(driver, owner, destination);
            return { state: "ready", ...destination };
        } catch {
            close();
            return { state: "failed" };
        }
    }

    return {
        observe,
        action(sender: Sender, visit: string, action: "resume" | "join", origin: string, id: string, invite?: string, alias?: string): MembershipStatus {
            return find(sender, visit)?.session?.start(action, origin, id, invite, alias) ?? { state: "failed" };
        },
        status(sender: Sender, visit: string): MembershipStatus {
            return find(sender, visit)?.session?.status() ?? { state: "disconnected" };
        },
        close(sender: Sender, visit: string, pendingOnly = false) {
            const owner = find(sender, visit);
            if (!pendingOnly || owner?.session?.status().state !== "active") owner?.close();
        },
        hide,
        // The app now uses this Discord account, or none.
        account(sender: Sender, accountId?: string) {
            const owner = owners.get(sender);
            if (owner && owner.accountId !== accountId) owner.close();
            endKept(sender, entry => entry.accountId !== accountId);
        },
        // The person removed this community from the sidebar.
        forget(sender: Sender, address: string) {
            const owner = owners.get(sender);
            if (owner?.address === address) owner.close();
            endKept(sender, entry => entry.address === address);
        },
        // Where this device is signed in, open or not. No credentials.
        signedIn(sender: Sender) {
            const owner = owners.get(sender);
            const open = owner?.session ? [{ address: owner.address!, session: owner.session }] : [];
            return [...open, ...kept.get(sender)?.entries.values() ?? []].flatMap(({ address, session }) => {
                const status = session.status();
                return status.state === "active"
                    ? [{ address, memberId: status.memberId, name: session.target.name, id: session.target.id, origin: session.target.origin }] : [];
            });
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
        invites(sender: Sender, visit: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.invites(status.memberId);
        },
        createInvite(sender: Sender, visit: string, maxAge: number, maxUses: number, requestId: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.createInvite(status.memberId, maxAge, maxUses, requestId);
        },
        revokeInvite(sender: Sender, visit: string, id: string, requestId: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.revokeInvite(status.memberId, id, requestId);
        },
        moderate(sender: Sender, visit: string, action: ModerationAction, requestId: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.moderate(status.memberId, action, requestId);
        },
        bans(sender: Sender, visit: string, after?: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.bans(status.memberId, after);
        },
        autoMod(sender: Sender, visit: string, change?: AutoModSave) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.autoMod(status.memberId, change);
        },
        auditLog(sender: Sender, visit: string, query?: AuditQuery) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.auditLog(status.memberId, query);
        },
        search(sender: Sender, visit: string, fields: SearchQuery) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") throw new Error("No member session");
            return session.search(status.memberId, fields);
        },
        readState(sender: Sender, visit: string, mentions = false) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.readState(status.memberId, mentions);
        },
        markRead(sender: Sender, visit: string, revision: number, marks: ReadMark[], mentions = false) {
            const owner = find(sender, visit);
            // Only read marks can outlive the visit, even after reattachment.
            const active = owners.get(sender)?.session;
            const hidden = active?.readFlushes.has(visit) ? active
                : [...kept.get(sender)?.entries.values() ?? []].find(entry => entry.session.readFlushes.has(visit))?.session;
            const session = owner?.session ?? hidden;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.markRead(status.memberId, revision, marks, mentions, hidden?.readFlushes.get(visit));
        },
        // At most one call for each window. `key` is the page's own name for it. Returns
        // the version of its messages.
        startCall(sender: Sender, visit: string, key: string, channelId: string, seat: VoiceSeat): VoiceVersion {
            const owner = find(sender, visit);
            const session = owner?.session;
            if (!owner || !session?.target.voice || session.status().state !== "active") throw new Error("No voice here");
            endCall(sender);
            const version = session.target.pictures ? 2 : 1;
            const line = createVoiceLine(channelId, seat, session.voice, createTurnCheck(driver.turnLookup), version);
            calls.set(sender, { key, channelId, session, line, pictures: new Map() });
            return version;
        },
        // A camera or screen of the call that runs, one of each kind. It gets a key of its own and ends with the call.
        startPicture(sender: Sender, callKey: string, key: string, source: PictureSource, seat: PictureSeat) {
            const call = calls.get(sender);
            if (call?.key !== callKey || key === callKey || !call.session.target.pictures || call.session.status().state !== "active") throw new Error("No call here");
            const kind = source + " " + seat;
            call.pictures.get(kind)?.line.stop();
            call.pictures.set(kind, { key, line: createVoiceLine(call.channelId, seat, call.session.voice, createTurnCheck(driver.turnLookup), 2, source) });
        },
        // A step on the stage of the call that runs. Only after the host's yes may the page ask for the seat that speaks.
        async stage(sender: Sender, key: string, step: StageStep): Promise<StageResult> {
            const call = calls.get(sender);
            const status = call?.session.status();
            if (call?.key !== key || !call.session.target.stages || status?.state !== "active") return { state: "unauthorized" };
            const result = await call.session.stage(status.memberId, call.channelId, step);
            if (step.do === "speak" && result.state === "done" && calls.get(sender) === call) call.line.permit();
            return result;
        },
        call(sender: Sender, key: string): VoiceLine | undefined {
            const call = calls.get(sender);
            return call?.key === key ? call.line : [...call?.pictures.values() ?? []].find(picture => picture.key === key)?.line;
        },
        stopCall(sender: Sender, key: string) {
            const call = calls.get(sender);
            if (call?.key === key) return endCall(sender);
            for (const [kind, picture] of call?.pictures ?? []) {
                if (picture.key !== key) continue;
                picture.line.stop();
                call!.pictures.delete(kind);
            }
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
        readChannel(sender: Sender, visit: string, id: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.readChannel(status.memberId, id);
        },
        readChannelPermissions(sender: Sender, visit: string, id: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.readChannelPermissions(status.memberId, id);
        },
        changeChannel(sender: Sender, visit: string, action: ChannelAction, requestId: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.changeChannel(status.memberId, action, requestId);
        },
        readSettings(sender: Sender, visit: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.reject(new Error("No member session"));
            return session.readSettings(status.memberId);
        },
        roleSettings(sender: Sender, visit: string, action?: RoleAction, requestId?: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.roleSettings(status.memberId, action, requestId);
        },
        expressions(sender: Sender, visit: string, action: ExpressionAction) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.expressions(status.memberId, action);
        },
        onboarding(sender: Sender, visit: string, action: OnboardingAction) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.onboarding(status.memberId, action);
        },
        expressionPicture(sender: Sender, visit: string, name: PictureName) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve(undefined);
            return session.expressionPicture(status.memberId, name);
        },
        changeIcon(sender: Sender, visit: string, from: string | null, data: string | null, requestId: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.changeIcon(status.memberId, from, data, requestId);
        },
        saveSettings(sender: Sender, visit: string, before: CommunitySettings, values: SettingsValues, requestId: string) {
            const session = find(sender, visit)?.session;
            const status = session?.status();
            if (!session || status?.state !== "active") return Promise.resolve({ state: "unauthorized" } as const);
            return session.saveSettings(status.memberId, before, values, requestId);
        },
        uploads(sender: Sender, visit: string) {
            return find(sender, visit)?.session?.uploads;
        },
        chat(sender: Sender, visit: string, address: string) {
            const owner = find(sender, visit);
            const chat = owner?.session?.chat();
            if (!chat || owner?.address !== address) throw new Error("No member session");
            return chat;
        }
    };
}
