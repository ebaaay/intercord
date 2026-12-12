import dns from "node:dns";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

import { resolveCommunity } from "./discover";
import { lab } from "./lab";
import { parseAddress } from "./protocol";

const MAX_BYTES = 16 * 1024;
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

function getJson(hostname: string, path: string, signal: AbortSignal, development?: typeof lab) {
    if (development && hostname !== "intercord.test") throw new Error("Unexpected lab origin");
    return new Promise<unknown>((resolve, reject) => {
        const fail = () => reject(new Error(signal.aborted ? "Community lookup timed out" : "Could not reach a public HTTPS host"));
        const request = https.get({
            path, port: 443, agent: false, signal, rejectUnauthorized: true,
            ...development ? {
                hostname: development.ip, servername: hostname, ca: development.ca,
                headers: { Accept: "application/json", Host: hostname }
            } : {
                hostname, lookup: publicLookup, headers: { Accept: "application/json" }
            }
        }, response => {
            response.on("error", fail);
            if (response.statusCode !== 200) {
                reject(new Error(`Unexpected HTTP status ${response.statusCode}`));
                return response.destroy();
            }
            const tooLarge = () => {
                reject(new Error("Community response exceeds 16 KiB"));
                response.destroy();
            };
            if (Number(response.headers["content-length"]) > MAX_BYTES) return tooLarge();
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
                size += chunk.length;
                if (size > MAX_BYTES) return tooLarge();
                chunks.push(chunk);
            });
            response.on("end", () => {
                try {
                    const json = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
                    resolve(JSON.parse(json));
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
    });
}

export async function discover(_event: unknown, address: string) {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const development = lab && parseAddress(address).domain === "intercord.test" ? lab : undefined;
    return resolveCommunity(address, (hostname, path) => getJson(hostname, path, signal, development));
}
