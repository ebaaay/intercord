import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { createServer } from "node:https";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";

import { createDiscordIdentity } from "./discordIdentity.mjs";
import { destinationLimit } from "./intercordIssuer.mjs";

const reject = () => { throw new Error("Identity startup rejected"); };
const exact = (obj, fields) => obj && Object.getPrototypeOf(obj) === Object.prototype &&
    Reflect.ownKeys(obj).length === fields.length &&
    fields.every(field => Object.getOwnPropertyDescriptor(obj, field)?.value !== undefined);
const digest = value => createHash("sha256").update(value).digest("hex");

function domain(value) {
    return typeof value === "string" && value.includes(".") && value.length <= 253 && !isIP(value) &&
        value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
        URL.canParse("https://" + value) && new URL("https://" + value).hostname === value &&
        !/(?:^|\.)(?:test|example|localhost|invalid|local|localdomain|lan|home|internal|arpa|onion|alt|example\.(?:com|net|org))$/.test(value);
}

const destinationKeys = ["origin", "domain", "communityId", "name"];

// Either the four keys of one destination or a reviewed `destinations` list,
// never both. The issuer rejects duplicates and an empty or oversized list.
function checkPins(config, keys) {
    const listed = Object.hasOwn(config ?? {}, "destinations");
    const required = ["mode", "issuer", "clientId", "port", "tlsSha256", "publicKeySha256",
        ...(listed ? ["destinations"] : destinationKeys)];
    const configKeys = Object.hasOwn(config ?? {}, "proofFormat") ? [...required, "proofFormat"] : required;
    if (!exact(config, configKeys) || !exact(keys, ["signingSeed", "memberKey", "sessionKey", "cert", "key"])) reject();
    const { issuer, clientId, port, mode } = config;
    if (listed && (!Array.isArray(config.destinations) || config.destinations.length > destinationLimit)) reject();
    const destinations = (listed ? Array.from(config.destinations) : [config]).map(entry => {
        if (listed && !exact(entry, destinationKeys)) reject();
        const { origin, domain, communityId, name } = entry;
        return Object.freeze({ origin, domain, communityId, name });
    });
    if (config.proofFormat !== undefined && !["icp1", "icp2"].includes(config.proofFormat)) reject();
    const { signingSeed, memberKey, sessionKey, cert, key } = keys;
    const site = value => typeof value === "string" && value.startsWith("https://") && domain(value.slice(8));
    if (mode !== "provider" || !site(issuer) || !destinations.every(entry => site(entry.origin) && domain(entry.domain) &&
        issuer !== entry.origin && issuer.slice(8) !== entry.domain &&
        typeof entry.name === "string" && entry.name === entry.name.trim()) ||
        typeof clientId !== "string" || !/^[1-9]\d{0,19}$/.test(clientId) || BigInt(clientId) >= 1n << 64n ||
        !Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535 ||
        ![signingSeed, memberKey, sessionKey].every(v => Buffer.isBuffer(v) && v.length === 32 && v.some(Boolean)) ||
        signingSeed.equals(memberKey) || signingSeed.equals(sessionKey) || memberKey.equals(sessionKey) ||
        ![cert, key].every(v => Buffer.isBuffer(v) && v.length && v.length <= 65_536)) reject();
    const leaf = new X509Certificate(cert);
    const host = issuer.slice(8);
    if (leaf.ca || leaf.checkHost(host, { subject: "never", wildcards: false }) !== host ||
        digest(leaf.raw) !== config.tlsSha256 || !(leaf.validFromDate <= Date.now() && Date.now() < leaf.validToDate)) reject();
    return { expires: leaf.validToDate.getTime(), destinations };
}

// A broken or discontinuous clock cannot extend a browser session, an OAuth
// exchange, certificate validity or an outstanding native approval.
function createClock(expires, fail) {
    let previous = Date.now();
    const offset = previous - performance.now();
    return () => {
        const wall = Date.now();
        if (!Number.isSafeInteger(wall) || wall < previous || wall >= expires ||
            Math.abs(wall - performance.now() - offset) > 2000) {
            fail();
            return NaN;
        }
        previous = wall;
        return wall;
    };
}

// No provider or transport injection. Importing this module starts nothing;
// the CLI below owns file validation and explicitly selects the product path.
export async function startIdentity(config, keys) {
    let app, server, failed = false, stopped = false;
    const done = Promise.withResolvers();
    const sockets = new Set();
    // Settles once the last Discord tokens are revoked or given up, in seconds.
    function close() {
        if (stopped) return done.promise;
        stopped = true;
        app?.dispose();
        server?.close();
        for (const socket of sockets) socket.destroy();
        return done.promise;
    }
    // Every session is already lost, so stop listening and let a supervisor
    // restart the process. Denials in flight get one second to leave.
    function fail() {
        if (failed || stopped) return;
        failed = true;
        app?.dispose();
        server?.close();
        setTimeout(close, 1000).unref();
    }
    try {
        const { expires, destinations } = checkPins(config, keys);
        const { issuer, clientId, port, proofFormat } = config;
        const { signingSeed, memberKey, sessionKey, cert, key } = keys;
        app = createDiscordIdentity({
            issuer, destinations, clientId, signingSeed, memberKey, sessionKey,
            proofFormat: proofFormat ?? "icp2", clock: createClock(expires, fail)
        });
        if (digest(app.publicKey) !== config.publicKeySha256) reject();
        server = createServer({
            cert, key, minVersion: "TLSv1.3", maxVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"],
            maxHeaderSize: 16_384, requestTimeout: 15_000, headersTimeout: 5000, handshakeTimeout: 5000
        }, (req, res) => {
            app.handler(req, res).catch(() => res.destroy());
        });
        // Never silently truncate duplicate security headers.
        server.maxHeadersCount = 0;
        server.maxConnections = 64;
        server.maxRequestsPerSocket = 1;
        server.setTimeout(25_000, socket => socket.destroy());
        server.on("connection", socket => {
            sockets.add(socket);
            socket.once("close", () => sockets.delete(socket));
        });
        for (const type of ["connect", "upgrade", "checkContinue", "checkExpectation"]) {
            server.on(type, req => req.socket.destroy());
        }
        server.on("clientError", (_, socket) => socket.destroy());
        server.on("error", close);
        server.once("close", async () => {
            await app.settled;
            done.resolve(failed ? "unavailable" : "closed");
        });
        server.listen({ host: "127.0.0.1", port, exclusive: true });
        await once(server, "listening");
        return Object.freeze({ port: server.address().port, close, closed: done.promise, revocations: app.revocations });
    } catch {
        close();
        reject();
    }
}

// The service's only output: running totals, at most once a minute and only
// after new failures. Never add a token, member, community or error text.
export function reportRevocations(service, write) {
    let reported = 0;
    function report() {
        const { revoked, failed } = service.revocations();
        if (failed === reported) return;
        reported = failed;
        write("intercord-id: Discord token revocations since start: " + failed + " failed, " + revoked + " succeeded\n");
    }
    const timer = setInterval(report, 60_000).unref();
    service.closed.then(() => {
        clearInterval(timer);
        report();
    });
}

// Linux: one owner-only, read-only credential directory. Anchor reads to the
// opened directory. No env secrets, symlinks, shared or unbounded files.
function load(directory) {
    const uid = process.getuid();
    if (!isAbsolute(directory) || realpathSync(directory) !== directory) reject();
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const dir = openSync(directory, flags | constants.O_DIRECTORY);
    function read(name, limit) {
        const fd = openSync("/proc/self/fd/" + dir + "/" + name, flags);
        try {
            const info = fstatSync(fd);
            if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o7777) !== 0o400 ||
                info.size < 1 || info.size > limit) reject();
            const data = Buffer.alloc(info.size);
            if (readSync(fd, data) !== info.size || readSync(fd, Buffer.alloc(1)) !== 0) reject();
            return data;
        } finally {
            closeSync(fd);
        }
    }
    try {
        const info = fstatSync(dir);
        if (info.uid !== uid || (info.mode & 0o7777) !== 0o500) reject();
        // Sixteen destinations with the longest names and hosts still fit.
        const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read("identity.json", 20_480));
        const config = JSON.parse(raw);
        if (JSON.stringify(config) + "\n" !== raw || !config?.port) reject();
        return {
            config, keys: {
                signingSeed: read("signing-key", 32), memberKey: read("member-key", 32),
                sessionKey: read("session-key", 32), cert: read("cert.pem", 65_536), key: read("key.pem", 65_536)
            }
        };
    } finally {
        closeSync(dir);
    }
}

if (import.meta.main) {
    try {
        if (process.platform !== "linux" || process.argv.length !== 4 || process.argv[2] !== "--serve" ||
            process.execArgv.length || Object.keys(process.env).length || process.send ||
            !process.getuid() || process.getuid() !== process.geteuid() || !process.getgid() ||
            process.getgid() !== process.getegid() || process.getgroups().some(id => id !== process.getgid())) reject();
        const { config, keys } = load(process.argv[3]);
        try {
            const service = await startIdentity(config, keys);
            reportRevocations(service, line => process.stderr.write(line));
            process.once("SIGTERM", service.close);
            process.once("SIGINT", service.close);
            service.closed.then(status => { if (status !== "closed") process.exitCode = 1; });
        } finally {
            for (const data of Object.values(keys)) data.fill(0);
        }
    } catch {
        process.exitCode = 1;
    }
}
