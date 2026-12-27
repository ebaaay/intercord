// The native process's own HTTPS and WebSocket transport. Nothing here takes a
// proxy, cookie, redirect, shared agent or address from a host or a renderer.
import dns from "node:dns";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import WebSocket from "ws";

import { BadRequestResponse, ForbiddenResponse, InvalidResponse, NonceConflict, NotFoundResponse, TooLargeResponse, UnauthorizedResponse, UnavailableResponse } from "./chat";
import type { MemberLiveHandlers, MemberLiveSocket } from "./desktopMembership";
import { parseRateLimit, RateLimitedResponse } from "./rateLimit";
import { MAX_VOICE_FRAME, type VoiceSocket, type VoiceSocketHandlers } from "./voiceBridge";

export const TIMEOUT_MS = 5000;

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
export const publicLookup: LookupFunction = (hostname, options, callback) => {
    dns.lookup(hostname, { all: true }, (error, addresses) => {
        if (error || !addresses.length || !addresses.every(isPublic)) {
            return callback(new Error("Expected a public host"), []);
        }
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
    });
};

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

export function requestJson(options: https.RequestOptions, signal: AbortSignal, maxBytes: number, body?: string, token?: string, member = false) {
    return new Promise<unknown>((resolve, reject) => {
        const fail = () => reject(new UnavailableResponse(signal.aborted ? "Community request timed out" : "Could not reach a public HTTPS host"));
        const request = https.request(options, response => {
            response.on("error", fail);
            if (response.statusCode === 204 && options.method === "DELETE" && (options.path?.startsWith("/api/v10/") ||
                (member && options.path?.match(/\/(?:membership(?:\/session)?|voice\/lease)$/)))) {
                response.on("end", () => resolve(undefined));
                response.resume();
                return;
            }
            // Only the host limits a member's writes. A busy sign-in service gets
            // no credential, and counts as unavailable below.
            if (member && token && response.statusCode === 429) {
                void limitedResponse(response).then(reject);
                return;
            }
            if (response.statusCode !== 200) {
                const Failure = member && response.statusCode === 401 ? UnauthorizedResponse :
                    response.statusCode === 403 ? ForbiddenResponse :
                        member && response.statusCode === 413 ? TooLargeResponse :
                            member && response.statusCode === 422 ? InvalidResponse :
                                member && response.statusCode === 409 ? NonceConflict :
                                    member && response.statusCode === 400 ? BadRequestResponse :
                                        member && response.statusCode === 404 ? NotFoundResponse :
                                            response.statusCode === 429 || (response.statusCode ?? 0) >= 500 ? UnavailableResponse : Error;
                reject(new Failure(`Unexpected HTTP status ${response.statusCode}`));
                return response.destroy();
            }
            // Only a caller that asked for it gets a packed answer. The limit is on
            // the unpacked bytes, and unpacking stops there.
            const packed = !!options.headers && "Accept-Encoding" in options.headers && response.headers["content-encoding"] === "gzip";
            const content = packed ? pipeline(response, createGunzip(), () => {}) : response;
            content.on("error", fail);
            const tooLarge = () => {
                reject(new Error(`Community response exceeds ${maxBytes / 1024} KiB`));
                content.destroy();
            };
            if (Number(response.headers["content-length"]) > maxBytes) return tooLarge();
            const chunks: Buffer[] = [];
            let size = 0;
            content.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > maxBytes) return tooLarge();
                chunks.push(chunk);
            });
            content.on("end", () => {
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

type SocketRoute = { headers: Record<string, string>; } & ({ lookup: LookupFunction; } | { ca: string; servername: string; });

const VOICE_PING_MS = 10_000;
const VOICE_SILENCE_MS = 15_000;
const VOICE_CLOSE_MS = 2000;
/** Text that the host has not taken yet. A call needs a few KB. */
const MAX_VOICE_UNSENT = 1024 * 1024;

// The page gets the text as it came, so an escaped bearer counts as well, also
// under a repeated key, which JSON.parse would drop.
function repeats(text: string, bearer: string) {
    return text.replace(/\\u([0-9a-f]{4})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16))).includes(bearer);
}

// The signaling socket of a voice call. Pings find a dead connection within 15
// seconds, long before TCP does.
export function voiceSocket(url: string, route: SocketRoute, signal: AbortSignal, handlers: VoiceSocketHandlers): VoiceSocket {
    const bearer = route.headers.Authorization?.replace(/^Bearer /, "");
    if (!bearer) throw new Error("No member session");
    const socket = new WebSocket(url, {
        ...route, agent: false, followRedirects: false, handshakeTimeout: TIMEOUT_MS,
        maxPayload: MAX_VOICE_FRAME, perMessageDeflate: false, rejectUnauthorized: true
    });
    let over = false;
    let silence: ReturnType<typeof setTimeout> | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    // What the page sent before the upgrade was done.
    let early: string[] = [];
    let earlyBytes = 0;
    function end(status?: number) {
        if (over) return;
        over = true;
        early = [];
        clearTimeout(silence);
        clearInterval(ping);
        signal.removeEventListener("abort", abort);
        handlers.close(status);
    }
    function abort() {
        socket.terminate();
        end();
    }
    function heard() {
        clearTimeout(silence);
        if (!over) silence = setTimeout(abort, VOICE_SILENCE_MS);
    }
    if (signal.aborted) queueMicrotask(abort);
    else signal.addEventListener("abort", abort, { once: true });
    socket.on("open", () => {
        heard();
        for (const text of early.splice(0)) socket.send(text);
        ping = setInterval(() => socket.ping(), VOICE_PING_MS);
    });
    for (const event of ["ping", "pong"]) socket.on(event, heard);
    socket.on("message", (data, binary) => {
        if (over) return;
        heard();
        const text = binary ? undefined : data.toString();
        // A host might echo what the client sent. The page must never see the bearer.
        if (text === undefined || repeats(text, bearer)) abort();
        else handlers.message(text);
    });
    socket.on("close", () => end());
    socket.on("error", () => end());
    socket.on("unexpected-response", (_request, response) => {
        response.destroy();
        end(response.statusCode);
    });
    return {
        // A host that stops reading must not fill the memory of the app.
        send(text) {
            if (over) return;
            const waiting = socket.readyState === WebSocket.CONNECTING;
            const size = Buffer.byteLength(text);
            if (size + (waiting ? earlyBytes : socket.bufferedAmount) > MAX_VOICE_UNSENT) return abort();
            if (waiting) {
                early.push(text);
                earlyBytes += size;
            } else if (socket.readyState === WebSocket.OPEN) socket.send(text);
        },
        close() {
            end();
            if (socket.readyState !== WebSocket.OPEN) return socket.terminate();
            socket.close(1000);
            setTimeout(() => socket.terminate(), VOICE_CLOSE_MS).unref();
        }
    };
}

// A member's live socket. The caller supplies the verified route and bearer.
export function memberSocket(url: string, route: SocketRoute, signal: AbortSignal, handlers: MemberLiveHandlers): MemberLiveSocket {
    const options = {
        ...route, agent: false, followRedirects: false, handshakeTimeout: TIMEOUT_MS,
        maxPayload: 1024, perMessageDeflate: false, rejectUnauthorized: true
    };
    const socket = new WebSocket(url, options);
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
