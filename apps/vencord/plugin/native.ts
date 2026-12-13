import { X509Certificate } from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import { BlockList, isIP, isIPv4, type LookupFunction } from "node:net";

import { type Connection, createChat } from "./chat";
import { lab } from "./lab";
import { parseAddress } from "./protocol";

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

function requestJson(options: https.RequestOptions, signal: AbortSignal, maxBytes: number, body?: string, token?: string) {
    return new Promise<unknown>((resolve, reject) => {
        const fail = () => reject(new Error(signal.aborted ? "Community request timed out" : "Could not reach a public HTTPS host"));
        const request = https.request(options, response => {
            response.on("error", fail);
            if (response.statusCode === 204 && options.method === "DELETE" && options.path?.startsWith("/api/v10/")) {
                response.on("end", () => resolve(undefined));
                response.resume();
                return;
            }
            if (response.statusCode !== 200) {
                reject(new Error(`Unexpected HTTP status ${response.statusCode}`));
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

const chat = createChat(connect);

export async function discover(_event: unknown, address: string) {
    return chat.discover(address);
}

export async function community(_event: unknown, address: string) {
    return chat.community(address);
}

export async function history(_event: unknown, address: string, origin: string, id: string, channelId: string) {
    return chat.history(address, origin, id, channelId);
}

export async function send(_event: unknown, address: string, origin: string, id: string, channelId: string, content: string, nonce: string, replyTo?: string, replyDiscordId?: string) {
    return chat.send(address, origin, id, channelId, content, nonce, replyTo, replyDiscordId);
}

export async function edit(_event: unknown, address: string, origin: string, id: string, channelId: string, messageId: string, content: string, messageDiscordId?: string) {
    return chat.edit(address, origin, id, channelId, messageId, content, messageDiscordId);
}

export async function remove(_event: unknown, address: string, origin: string, id: string, channelId: string, messageId: string, messageDiscordId?: string) {
    return chat.remove(address, origin, id, channelId, messageId, messageDiscordId);
}
