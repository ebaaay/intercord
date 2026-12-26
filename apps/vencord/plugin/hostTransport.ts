// The native process's own HTTPS and WebSocket transport. Nothing here takes a
// proxy, cookie, redirect, shared agent or address from a host or a renderer.
import dns from "node:dns";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import WebSocket from "ws";

import { AttachmentRefusedResponse, parseStorageFull } from "./attachmentRefusal";
import { BadRequestResponse, ForbiddenResponse, InvalidResponse, NonceConflict, TooLargeResponse, UnauthorizedResponse, UnavailableResponse } from "./chat";
import type { MemberLiveHandlers, MemberLiveSocket } from "./desktopMembership";
import { parseRateLimit, RateLimitedResponse } from "./rateLimit";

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

// Read no more of a refusal than its reason needs.
async function refusalBody(response: AsyncIterable<Buffer>): Promise<unknown> {
    try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
            size += chunk.length;
            if (size > 1024) throw new Error();
            chunks.push(chunk);
        }
        return JSON.parse(Buffer.concat(chunks).toString());
    } catch {
        // The status or a header alone may still answer.
    }
}

async function limitedResponse(response: AsyncIterable<Buffer> & { headers: { "retry-after"?: string; }; }) {
    const limit = parseRateLimit(await refusalBody(response), response.headers["retry-after"]);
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
            // An upload is also refused when the space for files is used up.
            if (member && token && response.statusCode === 413 && options.path?.endsWith("/attachments")) {
                void refusalBody(response).then(doc => {
                    const reason = parseStorageFull(doc);
                    reject(reason ? new AttachmentRefusedResponse(reason) : new TooLargeResponse("Unexpected HTTP status 413"));
                });
                return;
            }
            if (response.statusCode !== 200) {
                const Failure = member && response.statusCode === 401 ? UnauthorizedResponse :
                    response.statusCode === 403 ? ForbiddenResponse :
                        member && response.statusCode === 413 ? TooLargeResponse :
                            member && response.statusCode === 422 ? InvalidResponse :
                                member && response.statusCode === 409 ? NonceConflict :
                                    member && response.statusCode === 400 ? BadRequestResponse :
                                        response.statusCode === 429 || (response.statusCode ?? 0) >= 500 ? UnavailableResponse : Error;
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
