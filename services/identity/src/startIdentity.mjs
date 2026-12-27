import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:https";
import { isIP } from "node:net";
import { isAbsolute, posix } from "node:path";

import { createDiscordIdentity } from "./discordIdentity.mjs";
import { destinationLimit } from "./intercordIssuer.mjs";

// `report` names a field of identity.json and its place in the list, counted
// from one. Never include a value or an unexpected key.
function reject(field, entry) {
    const place = entry ? "entry " + entry + ", " : "";
    throw Object.assign(new Error("Identity startup rejected"), field && { report: "identity.json rejected: " + place + field });
}
// The first missing field, "keys" for anything unexpected, or nothing.
function misfit(obj, fields) {
    if (!obj || Object.getPrototypeOf(obj) !== Object.prototype) return "keys";
    return fields.find(field => Object.getOwnPropertyDescriptor(obj, field)?.value === undefined) ??
        (Reflect.ownKeys(obj).length === fields.length ? undefined : "keys");
}
const digest = value => createHash("sha256").update(value).digest("hex");

function domain(value) {
    return typeof value === "string" && value.includes(".") && value.length <= 253 && !isIP(value) &&
        value.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
        URL.canParse("https://" + value) && new URL("https://" + value).hostname === value &&
        !/(?:^|\.)(?:test|example|localhost|invalid|local|localdomain|lan|home|internal|arpa|onion|alt|example\.(?:com|net|org))$/.test(value);
}

const destinationKeys = ["origin", "domain", "communityId", "name"];

// Either the four keys of one destination or a reviewed `destinations` list,
// never both. The issuer rejects duplicates, names and community IDs.
function checkPins(config, keys) {
    const listed = Object.hasOwn(config ?? {}, "destinations");
    const address = Object.hasOwn(config ?? {}, "socket") ? "socket" : "port";
    const required = ["mode", "issuer", "clientId", address, "tlsSha256", "publicKeySha256",
        ...(listed ? ["destinations"] : destinationKeys)];
    const configKeys = Object.hasOwn(config ?? {}, "proofFormat") ? [...required, "proofFormat"] : required;
    const wrong = misfit(config, configKeys);
    if (wrong) reject(wrong);
    if (misfit(keys, ["signingSeed", "memberKey", "sessionKey", "cert", "key"])) reject();
    const { issuer, clientId, port, socket, mode } = config;
    const site = value => typeof value === "string" && value.startsWith("https://") && domain(value.slice(8));
    if (mode !== "provider") reject("mode");
    if (!site(issuer)) reject("issuer");
    if (typeof clientId !== "string" || !/^[1-9]\d{0,19}$/.test(clientId) || BigInt(clientId) >= 1n << 64n) reject("clientId");
    if (address === "socket") {
        // Linux allows 107 bytes for the path of a socket.
        if (typeof socket !== "string" || !/^(?:\/[\w.-]+){2,}$/.test(socket) || socket.length > 107 ||
            posix.normalize(socket) !== socket) reject("socket");
    } else if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535) reject("port");
    if (config.proofFormat !== undefined && !["icp1", "icp2"].includes(config.proofFormat)) reject("proofFormat");
    if (listed && (!Array.isArray(config.destinations) || !config.destinations.length ||
        config.destinations.length > destinationLimit)) reject("destinations");
    const destinations = (listed ? Array.from(config.destinations) : [config]).map((entry, index) => {
        const place = listed ? index + 1 : undefined;
        const unfit = listed && misfit(entry, destinationKeys);
        if (unfit) reject(unfit, place);
        const { origin, domain: discovery, communityId, name } = entry;
        if (!site(origin) || origin === issuer) reject("origin", place);
        if (!domain(discovery) || discovery === issuer.slice(8)) reject("domain", place);
        if (typeof name !== "string" || name !== name.trim()) reject("name", place);
        return Object.freeze({ origin, domain: discovery, communityId, name });
    });
    const { signingSeed, memberKey, sessionKey, cert, key } = keys;
    if (![signingSeed, memberKey, sessionKey].every(v => Buffer.isBuffer(v) && v.length === 32 && v.some(Boolean)) ||
        signingSeed.equals(memberKey) || signingSeed.equals(sessionKey) || memberKey.equals(sessionKey) ||
        ![cert, key].every(v => Buffer.isBuffer(v) && v.length && v.length <= 65_536)) reject();
    const leaf = new X509Certificate(cert);
    const host = issuer.slice(8);
    if (digest(leaf.raw) !== config.tlsSha256) reject("tlsSha256");
    if (leaf.ca || leaf.checkHost(host, { subject: "never", wildcards: false }) !== host || !(leaf.validFromDate <= Date.now() && Date.now() < leaf.validToDate)) reject();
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
        const { issuer, clientId, port, socket, proofFormat } = config;
        const { signingSeed, memberKey, sessionKey, cert, key } = keys;
        app = createDiscordIdentity({
            issuer, destinations, clientId, signingSeed, memberKey, sessionKey,
            proofFormat: proofFormat ?? "icp2", unixSocket: Boolean(socket), clock: createClock(expires, fail)
        });
        if (digest(app.publicKey) !== config.publicKeySha256) reject("publicKeySha256");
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
        // Any user of the machine can take a free port and receive what was meant
        // for this service. Nobody else can create a socket in its own folder.
        if (socket && statSync(posix.dirname(socket)).mode & 0o022) reject("socket");
        server.listen(socket ? { path: socket } : { host: "127.0.0.1", port, exclusive: true });
        await once(server, "listening");
        // For the web server, whose user is in this one's group.
        if (socket) chmodSync(socket, 0o660);
        return Object.freeze({ port: server.address().port, close, closed: done.promise, revocations: app.revocations });
    } catch (error) {
        close();
        if (error?.report) throw error;
        const { field, entry } = error?.destination ?? {};
        reject(field, Object.hasOwn(config ?? {}, "destinations") ? entry : undefined);
    }
}

// The only output of a running service: totals, at most once a minute and only
// after new problems, and once more when it stops unless nothing has changed.
// Never add a token, member, community or error text.
export function reportRevocations(service, write) {
    let problems = 0, printed;
    function print() {
        const { revoked, failed, unknown } = service.revocations();
        const line = "intercord-id: Discord token revocations since start: " + failed + " failed, " + unknown +
            " unknown, " + revoked + " succeeded\n";
        problems = failed + unknown;
        if (line !== printed) write(printed = line);
    }
    const timer = setInterval(() => {
        const { failed, unknown } = service.revocations();
        if (failed + unknown !== problems) print();
    }, 60_000).unref();
    service.closed.then(() => {
        clearInterval(timer);
        print();
    });
}

// Bytes in identity.json. The longest valid list needs about 16 KiB.
export const configLimit = 20_480;

// Linux: one owner-only, read-only credential directory. Anchor reads to the
// opened directory. No env secrets, symlinks, shared or unbounded files.
function load(directory) {
    const uid = process.getuid();
    if (!isAbsolute(directory) || realpathSync(directory) !== directory) reject();
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const dir = openSync(directory, flags | constants.O_DIRECTORY);
    function read(name, limit, oversized) {
        const fd = openSync("/proc/self/fd/" + dir + "/" + name, flags);
        try {
            const info = fstatSync(fd);
            if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o7777) !== 0o400 ||
                info.size < 1) reject();
            if (info.size > limit) reject(oversized);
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
        const bytes = read("identity.json", configLimit, "size");
        let raw, config;
        try {
            raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
            config = JSON.parse(raw);
        } catch {
            // The parser's own message quotes the file.
        }
        if (raw === undefined || JSON.stringify(config) + "\n" !== raw) reject("format");
        if (!config?.port && !config?.socket) reject("port");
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
            // Losing the log reader must not stop sign-in.
            process.stderr.on("error", () => {});
            reportRevocations(service, line => process.stderr.write(line));
            // Keep the handlers: a second signal, or closing the terminal, would
            // otherwise cut off the last revocations.
            for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, service.close);
            service.closed.then(status => { if (status !== "closed") process.exitCode = 1; });
        } finally {
            for (const data of Object.values(keys)) data.fill(0);
        }
    } catch (error) {
        if (error?.report) process.stderr.write(error.report + "\n");
        process.exitCode = 1;
    }
}
