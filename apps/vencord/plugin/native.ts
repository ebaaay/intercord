import { X509Certificate } from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import { BlockList, isIP, isIPv4, type LookupFunction } from "node:net";
import WebSocket from "ws";

import { type Connection, createChat, ForbiddenResponse, InvalidResponse, NonceConflict, TooLargeResponse, UnauthorizedResponse } from "./chat";
import { identify } from "./desktopIdentity";
import { createDesktopMembership, type MemberLiveHandlers, type MemberLiveSocket, type Sender } from "./desktopMembership";
import { identityLab, type TestRoute } from "./identityLab";
import { lab } from "./lab";
import { liveBridge } from "./liveBridge";
import type { VoiceGrant, VoiceLease } from "./membershipVoice";
import { parseAddress } from "./protocol";
import { parseRateLimit, RateLimitedResponse, reportLimit } from "./rateLimit";
import { record } from "./validation";
import type { EditableChannel } from "./channelCatalog";

const LAB_HOST = "intercord.test";
const TIMEOUT_MS = 5000;

// Exclude special-use IPv4 networks. For IPv6 start with allocated global
// unicast space, excluding transition, documentation and reserved prefixes.
const blocked = new BlockList();
for (const [network, bits] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
    ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]
] as const) blocked.addSubnet(network, bits);

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");
blocked.addSubnet("3ffe::", 16, "ipv6");
blocked.addSubnet("3fff::", 20, "ipv6");

function isPublic({ address, family }: dns.LookupAddress) {
    if (address.includes("%") || isIP(address) !== family) return false;
    if (family === 4) return !blocked.check(address);
    return family === 6 && globalV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

// This is the socket's own resolver. Node can only try the addresses checked
// here, while the original hostname still drives TLS verification and SNI.
const publicLookup: LookupFunction = (hostname, options, callback) => {
    dns.lookup(hostname, { all: true }, (error, addresses) => {
        if (error || !addresses.length || !addresses.every(isPublic)) {
            return callback(new Error("Expected a public host"), []);
        }
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
    });
};

function connect(address: string): Connection {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    if (identityLab) {
        if (parseAddress(address).domain !== LAB_HOST) throw new Error("Isolated membership build");
        const { gateway } = identityLab;
        return {
            canSend: false,
            request(hostname, path, maxBytes, write) {
                if (hostname !== LAB_HOST || write) throw new Error("Invalid member discovery");
                return privateRequest(gateway, LAB_HOST, { method: "GET", path, signal, limit: maxBytes });
            }
        };
    }
    const route = lab && parseAddress(address).domain === LAB_HOST ? lab : undefined;
    if (route && (!isIPv4(route.ip) || !new X509Certificate(route.ca).ca)) throw new Error("Invalid lab route");
    const token = route?.token;
    const canSend = typeof token === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(token);
    return {
        canSend,
        request(hostname, path, maxBytes, write) {
            if (route && hostname !== LAB_HOST) throw new Error("Unexpected lab origin");
            if (write && (!route || !canSend)) throw new Error("Read-only community");
            const options: https.RequestOptions = {
                path, port: 443, agent: false, signal, rejectUnauthorized: true,
                method: write?.method ?? "GET",
                ...route ? { hostname: route.ip, servername: LAB_HOST, ca: route.ca } : { hostname, lookup: publicLookup },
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

// A refused write says how long to wait. Read no more than that needs.
async function limitedResponse(response: AsyncIterable<Buffer> & { headers: { "retry-after"?: string; }; }) {
    let doc: unknown;
    try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
            size += chunk.length;
            if (size > 1024) throw new Error();
            chunks.push(chunk);
        }
        doc = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
        // The header alone may still answer.
    }
    const limit = parseRateLimit(doc, response.headers["retry-after"]);
    return limit ? new RateLimitedResponse(limit) : new Error("Unexpected HTTP status 429");
}

function requestJson(options: https.RequestOptions, signal: AbortSignal, maxBytes: number, body?: string, token?: string, member = false) {
    return new Promise<unknown>((resolve, reject) => {
        const fail = () => reject(new Error(signal.aborted ? "Community request timed out" : "Could not reach a public HTTPS host"));
        const request = https.request(options, response => {
            response.on("error", fail);
            if (response.statusCode === 204 && options.method === "DELETE" && (options.path?.startsWith("/api/v10/") ||
                (member && options.path?.match(/\/(?:membership(?:\/session)?|voice\/lease)$/)))) {
                response.on("end", () => resolve(undefined));
                response.resume();
                return;
            }
            if (member && response.statusCode === 429) {
                void limitedResponse(response).then(reject);
                return;
            }
            if (response.statusCode !== 200) {
                const Failure = member && response.statusCode === 401 ? UnauthorizedResponse :
                    response.statusCode === 403 ? ForbiddenResponse :
                        member && response.statusCode === 413 ? TooLargeResponse :
                            member && response.statusCode === 422 ? InvalidResponse :
                                member && response.statusCode === 409 ? NonceConflict : Error;
                reject(new Failure(`Unexpected HTTP status ${response.statusCode}`));
                return response.destroy();
            }
            const tooLarge = () => {
                reject(new Error(`Community response exceeds ${maxBytes / 1024} KiB`));
                response.destroy();
            };
            if (Number(response.headers["content-length"]) > maxBytes) return tooLarge();
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > maxBytes) return tooLarge();
                chunks.push(chunk);
            });
            response.on("end", () => {
                try {
                    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
                    const doc = JSON.parse(json);
                    // A misconfigured operator might echo authorization data.
                    if (token && JSON.stringify(doc).includes(token)) throw new Error();
                    resolve(doc);
                } catch {
                    reject(new Error("Invalid JSON response"));
                }
            });
        });
        request.on("error", fail);
        request.on("upgrade", (_response, socket) => {
            socket.destroy();
            fail();
        });
        request.end(body);
    });
}

// Only the separately staged test build has these pins. Use no ambient CA,
// cookies, DNS overrides, proxy, global agent, guest token or redirects.
function privateRequest(route: TestRoute, host: string, request: {
    method: string; path: string; body?: object; credential?: string; signal: AbortSignal; limit?: number;
}) {
    if (lab || !Number.isInteger(route.port) || route.port < 1 || route.port > 65535 || !new X509Certificate(route.ca).ca) {
        throw new Error("Invalid isolated route");
    }
    const { path, method, credential, limit = 16 * 1024 } = request;
    const body = JSON.stringify(request.body);
    const hostname = route.network === "isolated-compose" && host === LAB_HOST && route.port === 443 ? LAB_HOST : "127.0.0.1";
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    signal.throwIfAborted();
    return requestJson({
        path, method, hostname, port: route.port, servername: host, ca: route.ca,
        agent: false, rejectUnauthorized: true, signal,
        headers: {
            Host: host, Accept: "application/json",
            ...credential && { Authorization: `Bearer ${credential}` },
            ...body && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
        }
    }, signal, limit, body, credential, true);
}

const chat = createChat(connect);
const membership = createDesktopMembership({
    anonymous: chat, connect,
    configured: domain => !!identityLab && !lab && domain === LAB_HOST,
    async identify(target, signal) {
        if (!identityLab || target.origin !== "https://" + LAB_HOST) throw new Error("No issuer");
        const { issuer, pair } = identityLab;
        return identify(target, (path, body, signal) =>
            privateRequest(issuer, "id.intercord.test", { path, body, method: "POST", signal }), pair, signal);
    },
    async request(origin, options) {
        if (!identityLab || origin !== "https://" + LAB_HOST) throw new Error("No member route");
        return privateRequest(identityLab.gateway, LAB_HOST, options);
    },
    watch(origin, path, credential, signal, handlers: MemberLiveHandlers): MemberLiveSocket {
        const hostname = new URL(origin).hostname;
        const route = identityLab?.gateway;
        if (route && (lab || !Number.isInteger(route.port) || route.port < 1 || route.port > 65535 ||
            !new X509Certificate(route.ca).ca || hostname !== LAB_HOST)) {
            throw new Error("Invalid isolated member route");
        }
        const isolatedHost = route?.network === "isolated-compose" && route.port === 443 ? LAB_HOST : "127.0.0.1";
        const socket = new WebSocket(route ? `wss://${isolatedHost}:${route.port}${path}` : `wss://${hostname}${path}`, {
            agent: false, followRedirects: false, handshakeTimeout: TIMEOUT_MS,
            maxPayload: 1024, perMessageDeflate: false, rejectUnauthorized: true,
            ...route ? { ca: route.ca, servername: LAB_HOST } : { lookup: publicLookup },
            headers: { Authorization: `Bearer ${credential}`, ...route && { Host: LAB_HOST } }
        });
        const abort = () => socket.terminate();
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        socket.on("message", (data, binary) => binary ? handlers.close() : handlers.message(data.toString()));
        socket.on("close", code => {
            signal.removeEventListener("abort", abort);
            handlers.close(code);
        });
        socket.on("error", () => handlers.close());
        socket.on("unexpected-response", (_request, response) => {
            response.destroy();
            handlers.close([401, 403].includes(response.statusCode ?? 0) ? 1008 : undefined);
        });
        return { send: text => socket.send(text), close: () => socket.terminate() };
    }
});

type Event = { sender: Sender; };

export async function observe(event: Event, visit: string, accountId: string, address: string) {
    return membership.observe(event, visit, accountId, address);
}

export async function signIn({ sender }: Event, visit: string, origin: string, id: string) {
    return membership.action(sender, visit, "resume", origin, id);
}

export async function join({ sender }: Event, visit: string, origin: string, id: string, invite?: string) {
    return membership.action(sender, visit, "join", origin, id, invite);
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

export async function ownership({ sender }: Event, visit: string) {
    return membership.ownership(sender, visit);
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

export async function applyTimeout(event: Event, visit: string, target: string, durationSeconds: number, requestId: string) {
    if (arguments.length !== 5 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        typeof target !== "string" || !/^m_[A-Za-z0-9_-]{43}$/.test(target) ||
        typeof durationSeconds !== "number" || !Number.isSafeInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 2_419_200 ||
        typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) {
        throw new Error("Invalid member timeout request");
    }
    return membership.applyTimeout(event.sender, visit, target, durationSeconds, requestId);
}

export async function kickMember(event: Event, visit: string, target: string, requestId: string) {
    if (arguments.length !== 4 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        typeof target !== "string" || !/^m_[A-Za-z0-9_-]{43}$/.test(target) ||
        typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) {
        throw new Error("Invalid member kick request");
    }
    return membership.kickMember(event.sender, visit, target, requestId);
}

export async function voiceAdmit(event: Event, visit: string, channelId: string, seat: "listen" | "publish") {
    if (arguments.length !== 4 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        typeof channelId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(channelId) ||
        (seat !== "listen" && seat !== "publish")) {
        throw new Error("Invalid voice admission request");
    }
    return membership.voiceAdmit(event.sender, visit, channelId, seat);
}

export async function voiceRenew(event: Event, visit: string, lease: VoiceLease) {
    if (arguments.length !== 3 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        !record(lease) || typeof lease.lease !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(lease.lease)) {
        throw new Error("Invalid voice lease");
    }
    return membership.voiceRenew(event.sender, visit, lease);
}

export async function voiceGrant(event: Event, visit: string, lease: VoiceLease): Promise<VoiceGrant> {
    if (arguments.length !== 3 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        !record(lease) || typeof lease.lease !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(lease.lease)) {
        throw new Error("Invalid voice lease");
    }
    return membership.voiceGrant(event.sender, visit, lease);
}

export async function voiceLeave(event: Event, visit: string, lease: VoiceLease) {
    if (arguments.length !== 3 || !record(event) || !record(event.sender) ||
        typeof event.sender.once !== "function" || typeof event.sender.removeListener !== "function" ||
        typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        !record(lease) || typeof lease.lease !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(lease.lease)) {
        throw new Error("Invalid voice lease");
    }
    return membership.voiceLeave(event.sender, visit, lease);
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

type Watch = ReturnType<typeof liveBridge> & { key: string; };
const watches = new WeakMap<Sender, Watch>();
const directoryWatches = new WeakMap<Sender, Map<string, Watch>>();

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
    origin: string, id: string) {
    if (typeof key !== "string" || !/^[a-f0-9-]{36}$/.test(key) || typeof visit !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit) ||
        typeof origin !== "string" || typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
        throw new Error("Invalid directory subscription");
    }
    if (new URL(origin).protocol !== "https:") throw new Error("Invalid directory origin");
    const bridge = liveBridge((query, handlers) => membership.watch(sender, visit,
        `/v1/communities/${id}/channels/live${query}`, handlers));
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
    current.set(key, { key, wait, stop });
    sender.once("destroyed", stop);
    return wait();
}

export async function nextDirectoryUpdate({ sender }: { sender: Sender; }, key: string) {
    return directoryWatches.get(sender)?.get(key)?.wait() ?? "closed" as const;
}

export function unwatchDirectory({ sender }: { sender: Sender; }, key: string) {
    directoryWatches.get(sender)?.get(key)?.stop();
}

export async function discover(_event: unknown, address: string) {
    return chat.discover(address);
}

export async function community(event: Event, address: string, visit?: string) {
    return client(event, visit, address).community(address);
}

export async function history(event: Event, address: string, origin: string, id: string, channelId: string, visit?: string, cursor?: string) {
    return client(event, visit, address).history(address, origin, id, channelId, cursor);
}

export async function send(event: Event, address: string, origin: string, id: string, channelId: string, content: string, nonce: string,
    replyTo?: string, replyDiscordId?: string, visit?: string, attachmentIds?: unknown) {
    if (visit !== undefined && (replyTo !== undefined || replyDiscordId !== undefined)) throw new Error("Unsupported reply");
    if (visit === undefined && attachmentIds !== undefined) throw new Error("Member visit required");
    return reportLimit(client(event, visit, address).send(address, origin, id, channelId, content, nonce, replyTo, replyDiscordId, attachmentIds));
}

export async function forumList(event: Event, address: string, origin: string, id: string, channelId: string, visit?: string, options?: unknown) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid forum list request");
    }
    return client(event, visit, address).forumList(address, origin, id, channelId, options);
}

export async function forumThread(event: Event, address: string, origin: string, id: string, channelId: string, threadId: string, visit?: string, cursor?: unknown) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid forum thread request");
    }
    return client(event, visit, address).forumThread(address, origin, id, channelId, threadId, cursor);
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
    return client(event, visit, address).forumUpdate(address, origin, id, channelId, threadId, input);
}

export async function attachmentUpload(event: Event, address: string, origin: string, id: string, channelId: string, input: unknown, visit?: string) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid attachment upload request");
    }
    return client(event, visit, address).attachmentUpload(address, origin, id, channelId, input);
}

export async function attachmentGet(event: Event, address: string, origin: string, id: string, attachment: string, visit?: string) {
    if (visit !== undefined && (typeof visit !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(visit))) {
        throw new Error("Invalid attachment request");
    }
    return client(event, visit, address).attachmentGet(address, origin, id, attachment);
}

export async function edit(_event: unknown, address: string, origin: string, id: string, channelId: string, messageId: string, content: string, messageDiscordId?: string, visit?: string) {
    if (visit !== undefined) throw new Error("Unsupported member action");
    return chat.edit(address, origin, id, channelId, messageId, content, messageDiscordId);
}

export async function remove(_event: unknown, address: string, origin: string, id: string, channelId: string, messageId: string, messageDiscordId?: string, visit?: string) {
    if (visit !== undefined) throw new Error("Unsupported member action");
    return chat.remove(address, origin, id, channelId, messageId, messageDiscordId);
}
