// The real gateway, storage worker and MongoDB, and in front of them the plugin's own main-process code, one window for
// each client. The page reaches it only through the calls of native.ts, here carried by the harness.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { lookup } from "node:dns";
import { EventEmitter } from "node:events";
import { chownSync, mkdirSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { registerHooks } from "node:module";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { admissionKey, as, COMMUNITY, GATEWAY_GROUP, GATEWAY_USER, ISSUER, ORIGIN } from "../lib/host.mjs";
import { TURN_ADDRESS } from "../lib/net.mjs";
import { deadline, sleep, until } from "../lib/util.mjs";
import { startWeb } from "../lib/web.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const plugin = name => import(`../../../apps/vencord/plugin/${name}.ts`);
const { createDesktopMembership } = await plugin("desktopMembership");
const { ForbiddenResponse, UnauthorizedResponse, UnavailableResponse } = await plugin("chat");
const { voiceHeader } = await plugin("membershipFeature");
const { voiceSocket } = await plugin("voiceTransport");
// The plugin's own route, for the check of HTTPS. The stand-in for the sign-in makes the proofs.
const route = (await plugin("memberRoute")).createMemberRoute(ISSUER, {});
hooks.deregister();

export const stub = false;

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const HTTPS_PORT = 8443;
const BASE = `/v1/communities/${COMMUNITY}`;
const ADDRESS = "intercord.test/retro";
const HOST = { host: "intercord.test", "x-forwarded-proto": "https" };
const bits = (...numbers) => numbers.reduce((sum, bit) => sum | 1n << BigInt(bit), 0n).toString();
/** What a member needs for a call. */
export const RIGHTS = { view: 10, connect: 20, speak: 21 };
const READER = [RIGHTS.view, 11, 16];
const CHANNEL = "voice-it";
// After its start the gateway waits this long with voice, see docs/voice-chat.md, "Cancellation".
const QUIET_MS = 95_000;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const community = {
    domain: "intercord.test", origin: ORIGIN, id: COMMUNITY, name: "voice-it", membership: { version: 1, direct: true }, signIn: { version: 1, issuer: ISSUER },
    // A host does not say this yet. The release step adds it.
    voiceChat: { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true },
    voiceChatV2: { version: 2, transport: "sfu", encryption: "dtls-srtp", camera: true, screen: true }
};

function proofOf({ id, discord }) {
    const iat = Date.now();
    const payload = `icp2.${Buffer.from(JSON.stringify({
        iss: ISSUER, aud: ORIGIN, community_id: COMMUNITY, discord_id: discord, sub: id, jti: randomBytes(32).toString("base64url"), iat, exp: iat + 100_000, intent: "join"
    })).toString("base64url")}`;
    return `${payload}.${sign(null, Buffer.from(payload), privateKey).toString("base64url")}`;
}

export default function createSignaling({ turnSecret, turnUrls, work, log, kill }, sfu) {
    const directory = `${work}/gateway`;
    const windows = new Map();
    let port = 0;
    let people = 0n;
    let gateway = null;
    // Until then the gateway takes no voice decision.
    let quietUntil = 0;

    async function call(method, path, body, credential, more) {
        const text = body && JSON.stringify(body);
        const answer = await new Promise((resolve, reject) => {
            request({ host: "127.0.0.1", port, method, path, agent: false, signal: AbortSignal.timeout(10_000), headers: {
                ...HOST, ...more, ...credential && { authorization: `Bearer ${credential}` },
                ...text && { "content-type": "application/json", "content-length": Buffer.byteLength(text) }
            } }, resolve).on("error", reject).end(text);
        });
        return { status: answer.statusCode, body: await json(answer).catch(() => undefined) };
    }

    // Between a client and the gateway, so that a check can cut the line of one client, keep it down, or hold back what
    // the gateway says.
    async function createLine(https) {
        const open = new Set();
        const answers = new Set();
        let down = false, held = false;
        const server = createServer(client => {
            if (down) return client.destroy();
            const host = connect(https ? HTTPS_PORT : port, "127.0.0.1");
            answers.add(host);
            host.on("close", () => answers.delete(host));
            if (held) queueMicrotask(() => host.pause());
            for (const [one, two] of [[client, host], [host, client]]) {
                open.add(one);
                one.pipe(two);
                one.on("error", () => {}).on("close", () => { open.delete(one); two.destroy(); });
            }
        });
        // The plugin's own route knows only port 443 of the name.
        await new Promise(done => server.listen(https ? 443 : 0, https ? TURN_ADDRESS : "127.0.0.1", done));
        return {
            port: server.address().port,
            stop() { server.close(); this.cut(); },
            cut() { for (const socket of [...open]) socket.destroy(); },
            set down(value) { down = value; },
            /** The gateway goes on hearing the client. */
            hold() {
                held = true;
                for (const host of answers) host.pause();
            },
            release() {
                held = false;
                for (const host of answers) host.resume();
            }
        };
    }

    const newMember = () => ({ id: `m_${randomBytes(32).toString("base64url")}`, discord: String(810000000000000001n + (people += 1n)) });

    // A new window for the client `name`, with a new member unless one is given.
    async function createWindow(name, member = newMember(), { https = false } = {}) {
        const sender = new EventEmitter();
        const line = await createLine(https);
        // What the socket carried, without its secrets, and whether anything went where it must not.
        const window = { member, line, offered: true, deaf: false, sockets: [], direct: 0, leaked: 0, bearers: new Set() };
        const membership = createDesktopMembership({
            anonymous: { discover: async () => window.offered ? community : { ...community, voiceChat: undefined } }, connect: () => { throw new Error("No public route"); },
            issuer: ISSUER, configured: () => true, trusts: () => true, watch: () => { throw new Error("No live socket"); },
            identify: async () => ({ memberId: member.id, proof: proofOf(member), format: "icp2", discordId: member.discord }),
            async request(_origin, { method, path, body, credential, signal, endsVoice }) {
                if (credential) window.bearers.add(window.bearer = credential);
                if (https) return await route.request(ORIGIN, { method, path, body, credential, signal, endsVoice });
                window.answered = "none";
                const answer = await call(method, path, body, credential, voiceHeader({ endsVoice }));
                window.answered = answer.status;
                if (answer.status === 200 || answer.status === 204) return answer.body;
                throw new ({ 401: UnauthorizedResponse, 403: ForbiddenResponse }[answer.status] ?? UnavailableResponse)(`HTTP ${answer.status}`,
                    ["kicked", "banned"].includes(answer.body?.code) ? answer.body.code : undefined);
            },
            // The relay of this harness has a private address. Only it gets through, and only here.
            turnLookup: (host, options, done) => lookup(host, options, (error, found) =>
                error || !found.every(({ address }) => address === TURN_ADDRESS) ? done(new Error("Not the relay"), []) : done(null, found)),
            voice(_origin, path, credential, signal, handlers) {
                window.bearers.add(window.bearer = credential);
                const seen = { joined: undefined, takeover: undefined, resumed: undefined, readies: 0, closed: undefined };
                window.sockets.push(seen);
                const open = https ? (abort, told) => route.voice(ORIGIN, path, credential, abort, told)
                    : (abort, told) => voiceSocket(`ws://127.0.0.1:${line.port}${path}`, {
                        lookup: undefined, headers: { ...HOST, Authorization: `Bearer ${credential}` }
                    }, abort, told);
                const socket = open(signal, {
                    message(text) {
                        if (window.deaf) return;
                        const { type, resumed, reason } = JSON.parse(text);
                        if (type === "ready") { seen.resumed ??= resumed; seen.readies += 1; }
                        if (type === "closed") seen.closed = reason;
                        handlers.message(text);
                    },
                    close(status, removal) { if (window.deaf) return; seen.closed ??= status ?? "lost"; handlers.close(status, removal); }
                });
                return {
                    send(text) {
                        const { type, resume, takeover } = JSON.parse(text);
                        if (type === "join") Object.assign(seen, { joined: resume === false ? "fresh" : "resume", takeover });
                        if (/ typ (?!relay)/.test(text)) window.direct += 1;
                        socket.send(text);
                    },
                    close: socket.close
                };
            }
        });
        // The same calls as in native.ts. The page does not know its visit, so the harness adds it.
        const of = key => membership.call(sender, key);
        Object.assign(window, {
            native: {
                voiceStart: (_visit, key, channel, seat) => membership.startCall(sender, window.visit, window.key = key, channel, seat),
                voiceConnect: key => of(key)?.connect(),
                voiceNext: key => of(key)?.next() ?? { frames: [], closed: true, over: true },
                voiceSend: (key, text) => of(key)?.send(text),
                voiceDisconnect: key => of(key)?.disconnect(),
                voiceStop: key => membership.stopCall(sender, key)
            },
            // Again if the host was busy, as a member would try again.
            async signIn(tries = 3) {
                window.visit = randomUUID();
                const seen = await membership.observe({ sender }, window.visit, member.discord, ADDRESS);
                const settled = () => until(`${name} signing in`, 10_000, () => membership.status(sender, window.visit).state !== "pending");
                if (seen.state === "ready") {
                    membership.action(sender, window.visit, "resume", ORIGIN, COMMUNITY);
                    await settled();
                    if (membership.status(sender, window.visit).state === "inactive") {
                        membership.action(sender, window.visit, "join", ORIGIN, COMMUNITY);
                        await settled();
                    }
                }
                const { state } = membership.status(sender, window.visit);
                if (state === "active") return;
                if (tries === 1) throw new Error(`${name} could not sign in: ${state}, the last answer was ${window.answered}`);
                await sleep(1000);
                await window.signIn(tries - 1);
            },
            act: (action, ...values) => membership[action](sender, window.visit, ...values),
            /** The main process ends the call, and the page need not know. */
            endCall: () => membership.stopCall(sender, window.key),
            /** In place of the main process, one that checks nothing. The result puts the real one back. */
            changeClient() {
                const real = window.native;
                window.native = uncheckedNative(window);
                return () => { window.native = real; };
            }
        });
        await window.signIn();
        // The first request with the bearer, which the checks need for a changed client.
        await window.act("readState");
        windows.set(name, window);
        return window;
    }

    // What a changed client would use: the page's words go to the host as they are.
    function uncheckedNative(window) {
        let socket = null, frames = [], closed = false;
        return {
            voiceStart() {},
            voiceConnect() {
                frames = [];
                closed = false;
                const early = [];
                const mine = new WebSocket(`ws://127.0.0.1:${port}${BASE}/voice/live`, { headers: { ...HOST, Authorization: `Bearer ${window.bearer}` } });
                socket = { send: text => mine.readyState === WebSocket.OPEN ? mine.send(text) : early.push(text), close: () => mine.terminate() };
                mine.on("open", () => { for (const text of early) mine.send(text); });
                mine.on("message", data => { frames.push(data.toString()); });
                mine.on("error", () => {}).on("close", () => { if (socket?.mine === mine) closed = true; });
                socket.mine = mine;
            },
            async voiceNext() {
                while (!frames.length && !closed) await sleep(20);
                return { frames: frames.splice(0), ...closed && { closed: true } };
            },
            voiceSend(_key, text) {
                if (/ typ (?!relay)/.test(text)) window.direct += 1;
                socket.send(text);
            },
            voiceDisconnect() { closed = true; socket?.close(); },
            voiceStop() { closed = true; socket?.close(); }
        };
    }

    // The web server of deploy/web with this certificate. The name leads to a line that leads to it.
    let web = null;
    async function serveHttps(certificate) {
        await web?.stop();
        web = await startWeb({ certificate, gateway: port, port: HTTPS_PORT, name: new URL(ORIGIN).hostname, work, output: log("nginx") });
        return async () => {
            await web.stop();
            web = null;
            windows.get("a").line.stop();
        };
    }

    async function startDatabase() {
        const child = spawn(...as(GATEWAY_USER, process.env.VOICE_IT_STORE_TESTS, "--ignored", "--exact", "voice_it::database", "--nocapture"), {
            env: { PATH: process.env.PATH, TMPDIR: process.env.VOICE_IT_HOST_DIR, INTERCORD_TEST_MONGOD: process.env.INTERCORD_TEST_MONGOD, INTERCORD_TEST_RUNNER: "voice-it" },
            stdio: ["pipe", "ignore", "pipe"]
        });
        const said = [];
        return deadline("MongoDB", 60_000, new Promise((resolve, reject) => {
            createInterface({ input: child.stderr }).on("line", text => {
                said.push(text);
                const at = text.indexOf("ready /");
                if (at >= 0) resolve(text.slice(at + 6));
            });
            child.on("exit", () => reject(new Error(`the database stopped: ${said.join("; ")}`)));
        }));
    }

    let database;
    async function startGateway() {
        await sfu.startTap();
        gateway = spawn(...as(GATEWAY_USER, "elixir", "-pa", "_build/dev/lib/*/ebin", "services/storage-mongo/tests/port/gateway.exs"), {
            cwd: ROOT, stdio: ["pipe", "pipe", log("gateway")],
            env: {
                PATH: process.env.PATH, HOME: process.env.VOICE_IT_HOST_DIR, LANG: "C.UTF-8", ERL_CRASH_DUMP: "/dev/null",
                INTERCORD_MEMBERSHIP: "1", INTERCORD_ORIGIN: ORIGIN, INTERCORD_COMMUNITY_ID: COMMUNITY, INTERCORD_ID_ISSUER: ISSUER,
                INTERCORD_MEMBER_STORE: process.env.VOICE_IT_STORE, INTERCORD_MONGO_URI_FILE: `${database}/uri`,
                INTERCORD_ATTACHMENT_OBJECT_DIR: `${database}/objects`, INTERCORD_ATTACHMENT_MAX_BYTES: "1048576", INTERCORD_ATTACHMENT_MAX_FILES: "2",
                INTERCORD_ID_PUBLIC_KEY_FILE: `${directory}/public`, INTERCORD_MEMBER_KEY_FILE: `${directory}/admission`,
                INTERCORD_TURN_URLS: turnUrls.join(), INTERCORD_TURN_SECRET_FILE: `${directory}/turn`, INTERCORD_SFU_SOCKET: sfu.socket
            }
        });
        port = await deadline("the gateway", 30_000, new Promise((resolve, reject) => {
            createInterface({ input: gateway.stdout }).on("line", text => {
                if (text.startsWith("ready ")) resolve(Number(text.slice(6)));
            });
            gateway.on("exit", code => reject(new Error(`the gateway stopped with ${code}`)));
        }));
        quietUntil = Date.now() + QUIET_MS;
        await until("a connected worker", 20_000, async () => (await call("GET", "/health")).status === 200);
        await sfu.connected();
    }

    async function restoreOwner() {
        const owner = windows.get("owner");
        // It learns that its sign-in is over only from the first refusal.
        await owner.act("timeouts").catch(() => {});
        if (owner.act("status").state !== "active") await owner.signIn();
        await owner.act("timeouts");
    }

    async function change(method, path, body) {
        const { status, body: answer } = await call(method, BASE + path, body, windows.get("owner").bearer);
        if (status !== 200) throw new Error(`${method} ${path} answered ${status}`);
        return answer;
    }

    // By the owner. Resolves with the gateway's answer, as the moderator's client understands it.
    async function moderate(name, kind, more = {}) {
        const owner = windows.get("owner"), { member } = windows.get(name);
        const { generation } = (await owner.act("timeouts")).members.find(entry => entry.member === member.id) ?? {};
        const answer = await owner.act("moderate", { kind, target: member.id, ...kind !== "ban" && kind !== "unban" && { generation }, ...more }, randomUUID());
        if (answer.state !== "done") throw new Error(`the ${kind} was ${answer.state}`);
        return answer;
    }

    // One text channel and these voice channels.
    let rooms = [];
    async function setChannels(names, topic = null) {
        const channel = (id, type, position) => ({ id, name: id, type, parentId: null, position, topic: type === "text" ? topic : null, slowmode: 0 });
        rooms = ["general", ...names];
        const { revision } = await change("GET", "/roles");
        await change("PUT", "/channels", { revision, channels: rooms.map((id, index) => channel(id, index ? "voice" : "text", index)) });
    }

    // Who may do what. `everyone` are the rights that all have, `roles` the rights of more roles, `holders` the windows
    // that have each role, and `deny` what a role must not do in a channel.
    async function setRights({ everyone = Object.values(RIGHTS), roles = {}, holders = {}, deny = {} }) {
        const ids = Object.keys(roles);
        const generations = new Map((await windows.get("owner").act("timeouts")).members.map(({ member, generation }) => [member, generation]));
        const has = new Map();
        for (const [role, names] of Object.entries(holders)) {
            for (const name of names) {
                const { member } = windows.get(name);
                if (generations.has(member.id)) has.set(member.id, [...has.get(member.id) ?? [], role]);
            }
        }
        const role = (id, position, rights) => ({ id, name: id, position, color: null, hoist: false, permissions: bits(...rights) });
        const { revision } = await change("GET", "/roles");
        await change("PUT", "/roles", {
            revision, roles: [{ ...role("everyone", 0, [...READER.slice(1), ...everyone]), name: "@everyone" }, ...ids.map((id, index) => role(id, index + 1, roles[id]))],
            assignments: [...has].map(([member, roleIds]) => ({ member, generation: generations.get(member), roleIds })),
            channels: rooms.map(id => ({
                id, overwrites: Object.entries(deny[id] ?? {}).map(([to, rights]) => ({ type: "role", id: to, generation: null, allow: "0", deny: bits(...rights) }))
            }))
        });
    }

    // A changed client: only a socket and a bearer, without any check of the plugin. Resolves once the host has decided.
    function knock(name, { channel = CHANNEL, seat = "publish", resume = false, takeover = true, community = COMMUNITY, bearer = windows.get(name).bearer } = {}) {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/communities/${community}/voice/live`, { headers: { ...HOST, Authorization: `Bearer ${bearer}` } });
        const said = [];
        let sent = 0;
        const knocked = {
            said,
            send(type, fields) { socket.send(JSON.stringify({ version: 1, seq: sent += 1, type, ...fields })); },
            close: () => socket.terminate(),
            /** An HTTP status, `ready`, or the reason of a `closed`. */
            answer: deadline("an answer to a changed client", 8000, new Promise(resolve => {
                socket.on("open", () => knocked.send("join", { channel_id: channel, seat, muted: false, deafened: false, takeover, resume }));
                socket.on("message", data => {
                    const signal = JSON.parse(data.toString());
                    said.push(signal);
                    if (signal.type === "ready") resolve("ready");
                    if (signal.type === "closed") resolve(signal.reason);
                });
                socket.on("unexpected-response", (_request, response) => { response.destroy(); resolve(response.statusCode); });
                socket.on("close", () => resolve("lost"));
                socket.on("error", () => resolve("lost"));
            })),
            ended: () => said.findLast(({ type }) => type === "closed")?.reason ?? (socket.readyState === WebSocket.CLOSED ? "lost" : null)
        };
        return knocked;
    }

    return {
        async start() {
            mkdirSync(directory, { mode: 0o700 });
            const files = { public: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"), admission: admissionKey, turn: turnSecret };
            for (const [name, content] of Object.entries(files)) {
                writeFileSync(`${directory}/${name}`, content, { mode: 0o400 });
                chownSync(`${directory}/${name}`, GATEWAY_USER, GATEWAY_GROUP);
            }
            chownSync(directory, GATEWAY_USER, GATEWAY_GROUP);
            database = await startDatabase();
            await startGateway();
            // The first member of all becomes the owner.
            const owner = await createWindow("owner");
            await owner.act("timeouts");
            await setChannels([CHANNEL]);
            await setRights({});
            await Promise.all([createWindow("a"), createWindow("b"), createWindow("c")]);
            await this.decides();
        },
        setChannels, setRights, createWindow, knock, serveHttps,
        /** Like SIGKILL for the gateway. Its worker ends with it, and the database stays. */
        async kill() { if (gateway) await kill(gateway); },
        /** Everybody stays signed in, because the host stores their sign-ins. */
        async restart() {
            await startGateway();
            await restoreOwner();
        },
        restoreOwner,
        killWorker() {
            // The gateway starts a new one by itself after each end, so only the system knows it.
            const workers = readdirSync("/proc").filter(name => {
                try { return /^\d+$/.test(name) && readlinkSync(`/proc/${name}/exe`) === realpathSync(process.env.VOICE_IT_STORE); } catch { return false; /* It has ended. */ }
            });
            if (workers.length !== 1) throw new Error(`the gateway has ${workers.length} workers`);
            process.kill(Number(workers[0]), "SIGKILL");
            quietUntil = Date.now() + QUIET_MS;
        },
        get givesSeatsAt() { return quietUntil; },
        /** Joins before that are refused and would use up the limit of the member. */
        decides: () => sleep(Math.max(0, quietUntil + 1000 - Date.now())),
        get pid() { return gateway?.pid ?? null; },
        window: name => windows.get(name),
        // One line for all calls of a page. Only the names of `native` can be called.
        connect({ user, send }) {
            return {
                async receive(text) {
                    // The page opens its line before its member has signed in.
                    const { id, name, args, as } = JSON.parse(text);
                    const window = windows.get(as ?? user);
                    let answer;
                    try {
                        answer = { id, result: await window.native[name](...args) };
                    } catch (error) { answer = { id, error: error.message }; }
                    const reply = JSON.stringify(answer);
                    if ([...window.bearers].some(bearer => reply.includes(bearer))) window.leaked += 1;
                    send(reply);
                },
                close() {}
            };
        },
        // A kick.
        remove: name => moderate(name, "kick"),
        moderate
    };
}
