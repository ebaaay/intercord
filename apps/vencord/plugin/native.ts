import { X509Certificate } from "node:crypto";
import type https from "node:https";
import { isIPv4 } from "node:net";
import WebSocket from "ws";

import { MAX_MESSAGE_ATTACHMENTS } from "./attachment";
import { type Connection, createChat } from "./chat";
import { createDesktopMembership, type Sender } from "./desktopMembership";
import { publicLookup, requestJson, TIMEOUT_MS } from "./hostTransport";
import { validThreadId } from "./forum";
import { identityLab } from "./identityLab";
import { lab } from "./lab";
import { threadTarget } from "./live";
import { liveBridge } from "./liveBridge";
import type { AuditQuery } from "./membershipAudit";
import type { SearchQuery } from "./membershipSearch";
import type { ReadMark } from "./membershipReadState";
import { createMemberRoute, noMemberRoute } from "./memberRoute";
import type { AutoModSave } from "./membershipAutoMod";
import type { ExpressionAction, PictureName } from "./expressions";
import type { OnboardingAction } from "./onboarding";
import { withNumbers } from "./membershipOnboarding";
import type { ChannelAction } from "./membershipChannelEditor";
import type { ModerationAction } from "./membershipModeration";
import type { RoleAction } from "./membershipRoles";
import type { CommunitySettings, SettingsValues } from "./membershipSettings";
import * as pairingBrowser from "./pairingBrowser";
import { httpsOrigin, iconHash, parseAddress } from "./protocol";
import { readCommunityIcon } from "./nativeCommunityIcon";
import { reportLimit } from "./rateLimit";
import { signInOrigin } from "./signInOrigin";
import { identifier, record } from "./validation";
import type { EditableChannel } from "./channelCatalog";
import type { StageStep } from "./stageCall";
import type { VoiceNews } from "./voiceBridge";

const LAB_HOST = "intercord.test";

function connect(address: string): Connection {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    if (identityLab) {
        if (lab || parseAddress(address).domain !== identityLab.domain) throw new Error("Isolated membership build");
        return identityLab.connection(signal);
    }
    const route = lab && parseAddress(address).domain === LAB_HOST ? lab : undefined;
    if (route && (!isIPv4(route.ip) || !new X509Certificate(route.ca).ca)) throw new Error("Invalid lab route");
    const token = route?.token;
    const canSend = typeof token === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(token);
    function hostOptions(hostname: string): https.RequestOptions {
        if (route && hostname !== LAB_HOST) throw new Error("Unexpected lab origin");
        return {
            port: 443, agent: false, signal, rejectUnauthorized: true,
            ...route ? { hostname: route.ip, servername: LAB_HOST, ca: route.ca } : { hostname, lookup: publicLookup }
        };
    }
    return {
        canSend,
        icon: (hostname, path, hash) => readCommunityIcon({
            ...hostOptions(hostname), path, headers: route ? { Host: LAB_HOST } : undefined
        }, hash),
        request(hostname, path, maxBytes, write) {
            if (write && (!route || !canSend)) throw new Error("Read-only community");
            const options: https.RequestOptions = {
                ...hostOptions(hostname), path, method: write?.method ?? "GET",
                headers: {
                    Accept: "application/json",
                    ...route && { Host: LAB_HOST },
                    ...write && { Authorization: `Bearer ${token}` },
                    ...write?.body && { "Content-Type": "application/json" }
                }
            };
            return requestJson(options, signal, maxBytes, JSON.stringify(write?.body), canSend ? token : undefined);
        }
    };
}

const chat = createChat(connect);
// Decided once, when the module loads. A lab build never reaches the public
// route, and an ordinary build does not contain the lab's route.
const route = lab ? noMemberRoute : identityLab ? identityLab.route : createMemberRoute(signInOrigin, pairingBrowser);
const membership = createDesktopMembership({ anonymous: chat, connect, ...route });

type Event = { sender: Sender; };

export async function communityIcon(_: Event, address: string, origin: string, id: string, hash: string) {
    if (!iconHash(hash)) throw new Error("Invalid icon hash");
    return connect(address).icon?.(new URL(httpsOrigin(origin)).hostname, `/v1/communities/${identifier(id)}/icon/${hash}`, hash);
}

export async function observe(event: Event, visit: string, accountId: string, address: string) {
    return membership.observe(event, visit, accountId, address);
}

export async function signIn({ sender }: Event, visit: string, origin: string, id: string) {
    return membership.action(sender, visit, "resume", origin, id);
}

export async function join({ sender }: Event, visit: string, origin: string, id: string, invite?: string, alias?: string) {
    return membership.action(sender, visit, "join", origin, id, invite, alias);
}

export async function status({ sender }: Event, visit: string) {
    return membership.status(sender, visit);
}

export async function cancel({ sender }: Event, visit: string) {
    membership.close(sender, visit, true);
}

export async function signOut({ sender }: Event, visit: string) {
    return membership.signOut(sender, visit);
}

export async function leave({ sender }: Event, visit: string) {
    return membership.leave(sender, visit);
}

export async function close({ sender }: Event, visit: string) {
    membership.close(sender, visit);
}

export async function hide({ sender }: Event, visit: string, flushReads?: boolean) {
    membership.hide(sender, visit, flushReads === true);
}

export async function account({ sender }: Event, accountId?: string) {
    if (accountId !== undefined && typeof accountId !== "string") throw new Error("Invalid account");
    membership.account(sender, accountId);
}

export async function forget({ sender }: Event, address: string) {
    if (typeof address !== "string") throw new Error("Invalid address");
    membership.forget(sender, address);
}

export async function signedIn({ sender }: Event) {
    return membership.signedIn(sender);
}

export async function ownership({ sender }: Event, visit: string) {
    return membership.ownership(sender, visit);
}

export async function memberSearch({ sender }: Event, visit: string, fields: SearchQuery) {
    return membership.search(sender, visit, fields);
}

export async function readState({ sender }: Event, visit: string, mentions?: boolean) {
    return membership.readState(sender, visit, mentions === true);
}

// The core checks the revision and every mark before it sends them.
export async function markRead({ sender }: Event, visit: string, revision: number, marks: unknown, mentions?: boolean) {
    return membership.markRead(sender, visit, revision, marks as ReadMark[], mentions === true);
}

export async function ownerChannels({ sender }: Event, visit: string) {
    return membership.ownerChannels(sender, visit);
}

export async function replaceChannels({ sender }: Event, visit: string, expectedRevision: number, edits: unknown) {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Array.isArray(edits)) {
        throw new Error("Invalid channel replacement request");
    }
    return membership.replaceChannels(sender, visit, expectedRevision, edits as EditableChannel[]);
}

export async function readChannel({ sender }: Event, visit: string, id: string) {
    return membership.readChannel(sender, visit, id);
}

export async function readChannelPermissions({ sender }: Event, visit: string, id: string) {
    return membership.readChannelPermissions(sender, visit, id);
}

export async function changeChannel({ sender }: Event, visit: string, action: ChannelAction, requestId: string) {
    return membership.changeChannel(sender, visit, action, requestId);
}

export async function readSettings({ sender }: Event, visit: string) {
    return membership.readSettings(sender, visit);
}

export async function roleSettings({ sender }: Event, visit: string, action?: RoleAction, requestId?: string) {
    return membership.roleSettings(sender, visit, action, requestId);
}

export async function saveSettings({ sender }: Event, visit: string, before: CommunitySettings, values: SettingsValues, requestId: string) {
    return membership.saveSettings(sender, visit, before, values, requestId);
}

// The feature checks the hash and the picture before it uses the member's credential.
export async function changeIcon({ sender }: Event, visit: string, from: string | null, data: string | null, requestId: string) {
    return membership.changeIcon(sender, visit, from, data, requestId);
}

// Custom emoji and role icons. The feature checks the action and the name.
export async function expressions({ sender }: Event, visit: string, action: ExpressionAction) {
    return membership.expressions(sender, visit, action);
}

export async function expressionPicture({ sender }: Event, visit: string, name: PictureName) {
    return membership.expressionPicture(sender, visit, name);
}

// The questions for new members and the member's own answers. The feature checks the action.
export async function onboarding({ sender }: Event, visit: string, action: OnboardingAction) {
    return membership.onboarding(sender, visit, action);
}

export async function transfer(event: Event, visit: string, target: string) {
    if (arguments.length !== 3 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        typeof target !== "string" || !/^m_[A-Za-z0-9_-]{43}$/.test(target)) {
        throw new Error("Invalid ownership transfer request");
    }
    return membership.transfer(event.sender, visit, target);
}

export async function timeouts(event: Event, visit: string) {
    if (arguments.length !== 2 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit)) {
        throw new Error("Invalid timeout observation request");
    }
    return membership.timeouts(event.sender, visit);
}

export async function moderate({ sender }: Event, visit: string, action: ModerationAction, requestId: string) {
    return membership.moderate(sender, visit, action, requestId);
}

function validVisit(event: Event, visit: string) {
    return record(event) && record(event.sender) &&
        typeof event.sender.once === "function" && typeof event.sender.removeListener === "function" &&
        typeof visit === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit);
}

export async function invites(event: Event, visit: string) {
    if (arguments.length !== 2 || !validVisit(event, visit)) throw new Error("Invalid invite request");
    return membership.invites(event.sender, visit);
}

// The feature checks the values, before it uses the member's credential.
export async function createInvite(event: Event, visit: string, maxAge: number, maxUses: number, requestId: string) {
    if (arguments.length !== 5 || !validVisit(event, visit)) throw new Error("Invalid invite request");
    return membership.createInvite(event.sender, visit, maxAge, maxUses, requestId);
}

export async function revokeInvite(event: Event, visit: string, id: string, requestId: string) {
    if (arguments.length !== 4 || !validVisit(event, visit)) throw new Error("Invalid invite request");
    return membership.revokeInvite(event.sender, visit, id, requestId);
}

export async function bans({ sender }: Event, visit: string, after?: string) {
    return membership.bans(sender, visit, after);
}

export async function autoMod({ sender }: Event, visit: string, change?: AutoModSave) {
    return membership.autoMod(sender, visit, change);
}

export async function auditLog({ sender }: Event, visit: string, query?: AuditQuery) {
    return reportLimit(membership.auditLog(sender, visit, query));
}

// A voice call belongs to the sign-in of the view that started it. The page names it by a key of
// its own. It gets the signaling of this call, and never the bearer.
export async function voiceStart(event: Event, visit: string, key: string, channelId: string, seat: "listen" | "publish") {
    if (arguments.length !== 5 || !validVisit(event, visit) || !validVisit(event, key) || typeof channelId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(channelId) || seat !== "listen" && seat !== "publish") throw new Error("Invalid voice call");
    return membership.startCall(event.sender, visit, key, channelId, seat);
}

// A camera or screen of that call, sent or watched. What follows takes its key like that of a call.
export async function voicePicture(event: Event, call: string, key: string, source: "camera" | "screen", seat: "send" | "watch") {
    if (arguments.length !== 5 || !validVisit(event, call) || !validVisit(event, key) ||
        source !== "camera" && source !== "screen" || seat !== "send" && seat !== "watch") throw new Error("Invalid picture");
    membership.startPicture(event.sender, call, key, source, seat);
}

// Raise a hand in the stage of that call, accept, invite somebody, or send them back.
export async function voiceStage(event: Event, key: string, step: StageStep) {
    if (arguments.length !== 3 || !validVisit(event, key) || !record(step)) throw new Error("Invalid step");
    return membership.stage(event.sender, key, step);
}

export async function voiceConnect({ sender }: Event, key: string) {
    membership.call(sender, key)?.connect();
}

export async function voiceNext({ sender }: Event, key: string): Promise<VoiceNews> {
    return membership.call(sender, key)?.next() ?? { frames: [], closed: true, over: true };
}

export async function voiceSend({ sender }: Event, key: string, text: string) {
    membership.call(sender, key)?.send(text);
}

export async function voiceDisconnect({ sender }: Event, key: string) {
    membership.call(sender, key)?.disconnect();
}

export async function voiceStop({ sender }: Event, key: string) {
    membership.stopCall(sender, key);
}

export async function consentOwnership(event: Event, visit: string, origin: string, id: string) {
    if (arguments.length !== 4 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        typeof origin !== "string" || typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
        throw new Error("Invalid ownership consent request");
    }
    return membership.consent(event.sender, visit, origin, id);
}

function client(event: Event, visit: string | undefined, address: string) {
    return visit === undefined ? chat : membership.chat(event.sender, visit, address);
}

function subscribe(address: string, origin: string, id: string, channel: string) {
    const target = chat.liveTarget(address, origin, id, channel);
    const route = lab && parseAddress(address).domain === LAB_HOST ? lab : undefined;
    if (route && target.host !== LAB_HOST) throw new Error("Unexpected lab origin");
    return liveBridge((query, handlers) => {
        const { host, path } = chat.liveTarget(address, origin, id, channel);
        const socket = new WebSocket(`wss://${route?.ip ?? host}${path}${query}`, {
            agent: false, followRedirects: false, handshakeTimeout: TIMEOUT_MS,
            maxPayload: 1024, perMessageDeflate: false, rejectUnauthorized: true,
            ...route ? { ca: route.ca, servername: LAB_HOST, headers: { Host: LAB_HOST } } : { lookup: publicLookup }
        });
        socket.on("message", (data, binary) => binary ? handlers.close() : handlers.message(data.toString()));
        socket.on("close", handlers.close);
        socket.on("error", () => handlers.close());
        socket.on("unexpected-response", (_request, response) => {
            response.destroy();
            handlers.close([403, 404].includes(response.statusCode ?? 0) ? 1008 : undefined);
        });
        return { send: text => socket.send(text), close: () => socket.terminate() };
    });
}

type Bridge = ReturnType<typeof liveBridge>;
type Watch = Pick<Bridge, "wait" | "stop"> & { key: string; };
const watches = new WeakMap<Sender, Watch>();
const directoryWatches = new WeakMap<Sender, Map<string, Watch & Bridge>>();

export function watch({ sender }: { sender: Sender; }, key: string, address: string, origin: string, id: string, channel: string) {
    if (typeof key !== "string" || !/^[a-f0-9-]{36}$/.test(key)) throw new Error("Invalid subscription");
    const bridge = subscribe(address, origin, id, channel);
    watches.get(sender)?.stop();
    let lease: ReturnType<typeof setTimeout>;
    function stop() {
        clearTimeout(lease);
        sender.removeListener("destroyed", stop);
        watches.delete(sender);
        bridge.stop();
    }
    function wait() {
        clearTimeout(lease);
        lease = setTimeout(stop, 60_000);
        return bridge.wait();
    }
    watches.set(sender, { key, wait, stop });
    sender.once("destroyed", stop);
    return wait();
}

export async function nextUpdate({ sender }: { sender: Sender; }, key: string) {
    const current = watches.get(sender);
    return current && current.key === key ? current.wait() : "closed" as const;
}

export function unwatch({ sender }: { sender: Sender; }, key: string) {
    const current = watches.get(sender);
    if (current && current.key === key) current.stop();
}

export function watchDirectory({ sender }: { sender: Sender; }, key: string, visit: string,
    origin: string, id: string, follow: { reads?: boolean; unread?: boolean; mentions?: boolean; typing?: boolean; threads?: boolean; } = {}) {
    if (typeof key !== "string" || !/^[a-f0-9-]{36}$/.test(key) || typeof visit !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        typeof origin !== "string" || typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !record(follow)) {
        throw new Error("Invalid directory subscription");
    }
    if (new URL(origin).protocol !== "https:") throw new Error("Invalid directory origin");
    const bridge = liveBridge((query, handlers) => membership.watch(sender, visit,
        `/v1/communities/${id}/channels/live${query}`, handlers), {
        reads: follow.reads === true, unread: follow.unread === true, mentions: follow.mentions === true, typing: follow.typing === true, threads: follow.threads === true
    });
    let lease: ReturnType<typeof setTimeout>;
    function stop() {
        clearTimeout(lease);
        sender.removeListener("destroyed", stop);
        const current = directoryWatches.get(sender);
        current?.delete(key);
        if (current?.size === 0) directoryWatches.delete(sender);
        bridge.stop();
    }
    function wait() {
        clearTimeout(lease);
        lease = setTimeout(stop, 60_000);
        return bridge.wait();
    }
    let current = directoryWatches.get(sender);
    if (!current) directoryWatches.set(sender, current = new Map());
    current.get(key)?.stop();
    current.set(key, { ...bridge, key, wait, stop });
    sender.once("destroyed", stop);
    return wait();
}

export async function nextDirectoryUpdate({ sender }: { sender: Sender; }, key: string) {
    return directoryWatches.get(sender)?.get(key)?.wait() ?? "closed" as const;
}

export function unwatchDirectory({ sender }: { sender: Sender; }, key: string) {
    directoryWatches.get(sender)?.get(key)?.stop();
}

// Notices about the messages of the open channel, on the directory's live socket.
export function watchMessages({ sender }: { sender: Sender; }, key: string, channel: string) {
    if (typeof channel !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(channel)) throw new Error("Invalid message subscription");
    return directoryWatches.get(sender)?.get(key)?.watchMessages(channel) ?? Promise.resolve("closed" as const);
}

export async function nextMessages({ sender }: { sender: Sender; }, key: string, channel: string) {
    return directoryWatches.get(sender)?.get(key)?.nextMessages(channel) ?? "closed" as const;
}

export function unwatchMessages({ sender }: { sender: Sender; }, key: string, channel: string) {
    directoryWatches.get(sender)?.get(key)?.unwatchMessages(channel);
}

// The same for a private thread that is open in place of its channel.
function watchedThread(thread: string) {
    if (!validThreadId(thread)) throw new Error("Invalid thread subscription");
    return threadTarget(thread);
}

export async function watchThread({ sender }: { sender: Sender; }, key: string, thread: string) {
    return directoryWatches.get(sender)?.get(key)?.watchMessages(watchedThread(thread)) ?? "closed" as const;
}

export async function nextThread({ sender }: { sender: Sender; }, key: string, thread: string) {
    return directoryWatches.get(sender)?.get(key)?.nextMessages(watchedThread(thread)) ?? "closed" as const;
}

export async function unwatchThread({ sender }: { sender: Sender; }, key: string, thread: string) {
    directoryWatches.get(sender)?.get(key)?.unwatchMessages(watchedThread(thread));
}

// Who types in the open channel, on the same socket, and that this member does.
export async function nextTyping({ sender }: { sender: Sender; }, key: string, channel: string, fresh: boolean) {
    if (typeof channel !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(channel)) throw new Error("Invalid typing subscription");
    return directoryWatches.get(sender)?.get(key)?.nextTyping(channel, fresh === true) ?? "closed" as const;
}

export async function sendTyping({ sender }: { sender: Sender; }, key: string, channel: string) {
    directoryWatches.get(sender)?.get(key)?.sendTyping(channel);
}

export async function discover(_event: unknown, address: string) {
    return chat.discover(address);
}

export async function community(event: Event, address: string, visit?: string) {
    return withNumbers(await client(event, visit, address).community(address));
}

export async function history(event: Event, address: string, origin: string, id: string, channelId: string, visit?: string, cursor?: string, since?: string) {
    return client(event, visit, address).history(address, origin, id, channelId, cursor, since);
}

export async function send(event: Event, address: string, origin: string, id: string, channelId: string, content: string, nonce: string,
    replyTo?: string, replyDiscordId?: string, visit?: string, attachmentIds?: unknown, mentionAuthor?: boolean, stickerIds?: unknown) {
    if (visit !== undefined && replyDiscordId !== undefined) throw new Error("Unsupported reply");
    if (visit === undefined && (attachmentIds !== undefined || stickerIds !== undefined)) throw new Error("Member visit required");
    return reportLimit(client(event, visit, address).send(address, origin, id, channelId, content, nonce, replyTo, replyDiscordId, attachmentIds, mentionAuthor, stickerIds));
}

export async function forumList(event: Event, address: string, origin: string, id: string, channelId: string, visit?: string, options?: unknown) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid forum list request");
    }
    return reportLimit(client(event, visit, address).forumList(address, origin, id, channelId, options));
}

export async function forumThread(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, visit?: string, cursor?: unknown) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid forum thread request");
    }
    return reportLimit(client(event, visit, address).forumThread(address, origin, id, channelId, threadId, cursor));
}

export async function forumPost(event: Event, address: string, origin: string, id: string, channelId: string, input: unknown, visit?: string) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid forum post request");
    }
    return reportLimit(client(event, visit, address).forumPost(address, origin, id, channelId, input));
}

export async function forumReply(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, input: unknown, visit?: string) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid forum reply request");
    }
    return reportLimit(client(event, visit, address).forumReply(address, origin, id, channelId, threadId, input));
}

export async function forumUpdate(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, input: unknown, visit?: string) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid forum update request");
    }
    return reportLimit(client(event, visit, address).forumUpdate(address, origin, id, channelId, threadId, input));
}

export async function threadMembers(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, visit: string) {
    return reportLimit(membership.chat(event.sender, visit, address).threadMembers(address, origin, id, channelId, threadId));
}

export async function threadMembership(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, visit: string, member: string) {
    return reportLimit(membership.chat(event.sender, visit, address).threadMembership(address, origin, id, channelId, threadId, member));
}

export async function threadMember(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, visit: string, member: string,
    present: boolean, change: unknown) {
    // Anything else must not turn an invite into a removal.
    if (typeof present !== "boolean") throw new Error("Invalid thread member change");
    return reportLimit(membership.chat(event.sender, visit, address).threadMember(address, origin, id, channelId, threadId, member, present, change));
}

export async function threadLeave(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, visit: string, requestId: string) {
    return reportLimit(membership.chat(event.sender, visit, address).threadLeave(address, origin, id, channelId, threadId, requestId));
}

export async function attachmentUpload(event: Event, address: string, origin: string, id: string, channelId: string, input: unknown, visit?: string) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid attachment upload request");
    }
    return reportLimit(client(event, visit, address).attachmentUpload(address, origin, id, channelId, input));
}

function uploadNonces(value: unknown) {
    if (!Array.isArray(value) || value.length > MAX_MESSAGE_ATTACHMENTS) throw new Error("Invalid attachment request");
    return value.map(identifier);
}

export async function attachmentProgress({ sender }: Event, visit: string, nonces: string[]) {
    return membership.uploads(sender, visit)?.progress(uploadNonces(nonces)) ?? null;
}

export async function stopAttachmentUploads({ sender }: Event, visit: string, nonces: string[]) {
    membership.uploads(sender, visit)?.stop(uploadNonces(nonces));
}

export async function attachmentGet(event: Event, address: string, origin: string, id: string, attachment: string, visit?: string) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid attachment request");
    }
    return client(event, visit, address).attachmentGet(address, origin, id, attachment);
}

// A member's host must know these actions. Without them chat.ts has no nonce to
// send and refuses before any request.
export async function edit(event: Event, address: string, origin: string, id: string, channelId: string, messageId: string, content: string, messageDiscordId?: string, visit?: string, nonce?: string) {
    if (visit !== undefined && messageDiscordId !== undefined) throw new Error("Unsupported member action");
    return reportLimit(client(event, visit, address).edit(address, origin, id, channelId, messageId, content, messageDiscordId, nonce));
}

export async function pins(event: Event, address: string, origin: string, id: string, channelId: string, visit: string, before?: string) {
    return reportLimit(client(event, visit, address).pins(address, origin, id, channelId, before));
}

export async function pin(event: Event, address: string, origin: string, id: string, channelId: string, visit: string, messageId: string, pinned: boolean) {
    if (typeof pinned !== "boolean") throw new Error("Invalid pin action");
    return reportLimit(client(event, visit, address).pin(address, origin, id, channelId, messageId, pinned));
}

export async function pollCreate(event: Event, address: string, origin: string, id: string, channelId: string, visit: string, poll: unknown, nonce: string) {
    return reportLimit(client(event, visit, address).pollCreate(address, origin, id, channelId, poll, nonce));
}

export async function pollEnd(event: Event, address: string, origin: string, id: string, channelId: string, visit: string, messageId: string) {
    return reportLimit(client(event, visit, address).pollEnd(address, origin, id, channelId, messageId));
}

export async function pollVote(event: Event, address: string, origin: string, id: string, channelId: string, visit: string, messageId: string, answers: unknown) {
    return reportLimit(client(event, visit, address).pollVote(address, origin, id, channelId, messageId, answers));
}

export async function react(event: Event, address: string, origin: string, id: string, channelId: string, messageId: string, emoji: unknown, reacted: boolean, visit?: string) {
    return reportLimit(client(event, visit, address).react(address, origin, id, channelId, messageId, emoji, reacted === true));
}

export async function reactors(event: Event, address: string, origin: string, id: string, channelId: string, messageId: string, emoji: unknown, after?: string, visit?: string) {
    return reportLimit(client(event, visit, address).reactors(address, origin, id, channelId, messageId, emoji, after));
}

export async function removeReactions(event: Event, address: string, origin: string, id: string, channelId: string, messageId: string, nonce: string, emoji?: unknown, member?: unknown, visit?: string) {
    return reportLimit(client(event, visit, address).removeReactions(address, origin, id, channelId, messageId, nonce, emoji, member));
}

export async function remove(event: Event, address: string, origin: string, id: string, channelId: string, messageId: string, messageDiscordId?: string, visit?: string, nonce?: string) {
    if (visit !== undefined && messageDiscordId !== undefined) throw new Error("Unsupported member action");
    return client(event, visit, address).remove(address, origin, id, channelId, messageId, messageDiscordId, nonce);
}
