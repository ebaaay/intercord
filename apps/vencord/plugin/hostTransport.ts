// The native process's own HTTPS and WebSocket transport. Nothing here takes a
// proxy, cookie, redirect, shared agent or address from a host or a renderer.
import { createHash, randomUUID } from "node:crypto";
import dns from "node:dns";
import type { ClientRequest } from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import WebSocket from "ws";

import { BadRequestResponse, ForbiddenResponse, FullResponse, InvalidResponse, NonceConflict, NotFoundResponse, RequirementsResponse, TooLargeResponse, UnauthorizedResponse, UnavailableResponse, UnreadyResponse } from "./chat";
import type { MemberLiveHandlers, MemberLiveSocket } from "./desktopMembership";
import { SearchWordsResponse } from "./membershipSearch";
import { autoModTextWrite, parseAutoModBlock } from "./autoModBlock";
import { parseRateLimit, RateLimitedResponse, UntimedLimitResponse } from "./rateLimit";
import type { Transfer } from "./uploads";
import { record } from "./validation";
import { MAX_LARGE_BYTES, MAX_PICTURE_BYTES, MAX_PICTURE_SIDE, MAX_STICKER_SIDE } from "./expressions";
import { imagePreviewSize } from "./imagePreview";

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

// What a refusal says beyond its status. Read no more than that needs.
async function smallAnswer(response: AsyncIterable<Buffer>, limit = 1024): Promise<unknown> {
    try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
            size += chunk.length;
            if (size > limit) throw new Error();
            chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString());
    } catch {
        return undefined;
    }
}

// Only two fixed words count. Nothing that the host writes is ever shown.
export async function refusedResponse(response: AsyncIterable<Buffer> & { statusCode?: number; }) {
    const doc = await smallAnswer(response);
    // On the routes of Discord's API, `code` is Discord's own number.
    const code = record(doc) ? doc.intercord_code ?? doc.code : undefined;
    const Refused = response.statusCode === 401 ? UnauthorizedResponse : ForbiddenResponse;
    return new Refused(`Unexpected HTTP status ${response.statusCode}`,
        code === "banned" || code === "kicked" && response.statusCode === 401 ? code : undefined);
}

async function limitedResponse(response: AsyncIterable<Buffer> & { headers: { "retry-after"?: string; }; }) {
    // Without a body the header alone may still answer.
    const doc = await smallAnswer(response);
    const limit = parseRateLimit(doc, response.headers["retry-after"]);
    if (limit) return new RateLimitedResponse(limit);
    // A refusal that names no wait at all.
    const full = record(doc) && doc.retryAfterMs === undefined && response.headers["retry-after"] === undefined;
    return new (full ? FullResponse : UntimedLimitResponse)("Unexpected HTTP status 429");
}

// In pieces, each after the one before has left, so that `moved` follows the line.
function sendPieces(request: ClientRequest, body: Buffer, moved: Transfer["moved"]) {
    let sent = 0;
    function next() {
        const piece = body.subarray(sent, sent + 65_536);
        request.write(piece, error => {
            // The request reports its own errors. The host may also answer early.
            if (error || request.destroyed) return;
            sent += piece.length;
            moved(sent, body.length);
            if (sent < body.length) next();
            else request.end();
        });
    }
    next();
}

// A member's emoji, sticker, role icon or banner, or the picture of a link's card. The last three are named by their hash.
const picturePath = /^\/v1\/communities\/[^/]+\/(?:emojis\/[0-9]+|(stickers)\/[0-9]+|(?:(banner)|(?:role-icons|card-pictures\/[^/]+)\/[^/]+)\/([0-9a-f]{32}))$/;
function picture(bytes: Buffer, type: string | undefined, [, sticker, banner, hash]: RegExpExecArray) {
    if (type !== "image/png" && type !== "image/jpeg" || bytes.length > (sticker || banner ? MAX_LARGE_BYTES : MAX_PICTURE_BYTES) ||
        hash && createHash("sha256").update(bytes).digest("hex").slice(0, 32) !== hash) throw new Error("Invalid picture");
    const { width, height } = imagePreviewSize(bytes, type);
    const side = sticker ? MAX_STICKER_SIDE : MAX_PICTURE_SIDE;
    if (width > side || height > side) throw new Error("Invalid picture");
    return { type, data: bytes.toString("base64") };
}

const newExpression = ({ method, path }: { method?: string; path?: string | null; }) =>
    method === "POST" ? /^\/api\/v10\/guilds\/[0-9]+\/(emojis|stickers)$/.exec(path ?? "")?.[1] : undefined;

// JSON, except for a new sticker, which Discord takes as a form. Its fields were
// checked before: a text has no line break, so none can end its part.
export function encodeBody({ method, path, body }: { method: string; path: string; body?: object; }) {
    if (!body || newExpression({ method, path }) !== "stickers") {
        const text = JSON.stringify(body);
        return text === undefined ? undefined : { type: "application/json", content: text };
    }
    const boundary = "intercord-" + randomUUID(), { file, ...words } = body as Record<string, string>;
    const part = (name: string, more = "") => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${more}\r\n\r\n`;
    return {
        type: "multipart/form-data; boundary=" + boundary,
        content: Buffer.concat([
            ...Object.entries(words).map(([name, value]) => Buffer.from(part(name) + value + "\r\n")),
            Buffer.from(part("file", '; filename="sticker.png"\r\nContent-Type: image/png')), Buffer.from(file, "base64"), Buffer.from(`\r\n--${boundary}--\r\n`)
        ])
    };
}

export function requestJson(options: https.RequestOptions, signal: AbortSignal, maxBytes: number, body?: string | Buffer, token?: string, member = false,
    moved?: Transfer["moved"]) {
    return new Promise<unknown>((resolve, reject) => {
        const fail = () => reject(new UnavailableResponse(signal.aborted ? "Community request timed out" : "Could not reach a public HTTPS host"));
        const request = https.request(options, response => {
            response.on("error", fail);
            const pinWrite = member && token && (options.method === "PUT" || options.method === "DELETE") &&
                /^\/v1\/communities\/[^/]+\/channels\/[^/]+\/pins\/msg-[1-9][0-9]{0,18}$/.test(options.path ?? "");
            const stageStep = member && token && options.method === "PATCH" && /^\/api\/v10\/guilds\/[0-9]+\/voice-states\/[^/]+$/.test(options.path ?? "");
            if (response.statusCode === 204 && (pinWrite || stageStep || options.method === "DELETE" && (options.path?.startsWith("/api/v10/") ||
                (member && options.path?.match(/\/(?:membership(?:\/session)?|channels\/[A-Za-z0-9_-]+\/messages\/msg-[0-9]+)$/))))) {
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
            // After the bearer or the proof of this person.
            if (member && (response.statusCode === 401 && token || response.statusCode === 403)) {
                void refusedResponse(response).then(reject);
                return;
            }
            if (member && token && response.statusCode === 422 && options.path?.endsWith("/search")) {
                void smallAnswer(response).then(doc => reject(record(doc) && doc.code === "search_too_many_words" ?
                    new SearchWordsResponse() : new InvalidResponse()));
                return;
            }
            if (member && token && response.statusCode === 422 && autoModTextWrite(options.method, options.path)) {
                void smallAnswer(response, 2048).then(doc => reject(parseAutoModBlock(response.statusCode, doc) ??
                    new InvalidResponse("Unexpected HTTP status 422")));
                return;
            }
            const adding = member && !!token && newExpression(options);
            // Discord's answer if there is no free place. Only its number counts.
            if (adding && response.statusCode === 400) {
                void smallAnswer(response).then(doc => reject(record(doc) && doc.code === (adding === "emojis" ? 30008 : 30039) ? new FullResponse() : new BadRequestResponse()));
                return;
            }
            // Discord's numbers for too few channels. Only they count.
            if (member && token && response.statusCode === 400 && options.method === "PUT" && /^\/api\/v10\/guilds\/[0-9]+\/onboarding$/.test(options.path ?? "")) {
                void smallAnswer(response).then(doc => reject(record(doc) && (doc.code === 350000 || doc.code === 350001) ? new RequirementsResponse() : new BadRequestResponse()));
                return;
            }
            if (response.statusCode !== 200 && !(adding && response.statusCode === 201)) {
                const Failure = member && response.statusCode === 401 ? UnauthorizedResponse :
                    response.statusCode === 403 ? ForbiddenResponse :
                        member && response.statusCode === 413 ? TooLargeResponse :
                            member && response.statusCode === 422 ? InvalidResponse :
                                member && response.statusCode === 409 ? NonceConflict :
                                    member && response.statusCode === 400 ? BadRequestResponse :
                                        member && response.statusCode === 404 ? NotFoundResponse :
                                            response.statusCode === 503 ? UnreadyResponse :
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
                if (moved && body) moved(Buffer.byteLength(body), Buffer.byteLength(body));
            });
            content.on("end", () => {
                try {
                    const pictured = member && token && options.method === "GET" && picturePath.exec(options.path ?? "");
                    if (pictured) return resolve(picture(Buffer.concat(chunks), response.headers["content-type"], pictured));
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
        if (moved && body) sendPieces(request, Buffer.from(body), moved);
        else request.end(body);
    });
}

// A member's live socket. The caller supplies the verified route and bearer.
export function memberSocket(url: string, route: { headers: Record<string, string>; } &
    ({ lookup: LookupFunction; } | { ca: string; servername: string; }), signal: AbortSignal, handlers: MemberLiveHandlers): MemberLiveSocket {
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
