// The real gateway, storage worker and MongoDB, and in front of them the plugin's own main-process code, one window for
// each client. The page reaches it only through the calls of native.ts, here carried by the harness.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { lookup } from "node:dns";
import { EventEmitter } from "node:events";
import { chownSync, mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { registerHooks } from "node:module";
import { connect, createServer } from "node:net";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { admissionKey, as, COMMUNITY, GATEWAY_GROUP, GATEWAY_USER, ISSUER, ORIGIN } from "../lib/host.mjs";
import { TURN_ADDRESS } from "../lib/net.mjs";
import { deadline, sleep, until } from "../lib/util.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const plugin = name => import(`../../../apps/vencord/plugin/${name}.ts`);
const { createDesktopMembership } = await plugin("desktopMembership");
const { ForbiddenResponse, UnauthorizedResponse, UnavailableResponse } = await plugin("chat");
const { voiceHeader } = await plugin("membershipFeature");
const { voiceSocket } = await plugin("voiceTransport");
hooks.deregister();

export const stub = false;

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const BASE = `/v1/communities/${COMMUNITY}`;
const ADDRESS = "intercord.test/retro";
const HOST = { host: "intercord.test", "x-forwarded-proto": "https" };
// View, send, read, connect and speak.
const EVERYONE = [10n, 11n, 16n, 20n, 21n].reduce((bits, bit) => bits | 1n << bit, 0n).toString();
const CHANNEL = "voice-it";
// After its start the gateway waits this long with voice, see docs/voice-chat.md, "Cancellation".
const QUIET_MS = 95_000;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const community = {
    domain: "intercord.test", origin: ORIGIN, id: COMMUNITY, name: "voice-it", membership: { version: 1, direct: true }, signIn: { version: 1, issuer: ISSUER },
    // A host does not say this yet. The release step adds it.
    voiceChat: { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true }
};

function proofOf({ id, discord }) {
    const iat = Date.now();
    const payload = `icp2.${Buffer.from(JSON.stringify({
        iss: ISSUER, aud: ORIGIN, community_id: COMMUNITY, discord_id: discord, sub: id, jti: randomBytes(32).toString("base64url"), iat, exp: iat + 100_000, intent: "join"
    })).toString("base64url")}`;
    return `${payload}.${sign(null, Buffer.from(payload), privateKey).toString("base64url")}`;
}

export default function createSignaling({ turnSecret, turnUrls, work, log }, sfu) {
    const directory = `${work}/gateway`;
    const windows = new Map();
    let port = 0;
    let people = 0n;
    let gateway = null;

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

    // Between a client and the gateway, so that a check can cut the line of one client.
    async function createLine() {
        const open = new Set();
        const server = createServer(client => {
            const host = connect(port, "127.0.0.1");
            for (const [one, two] of [[client, host], [host, client]]) {
                open.add(one);
                one.pipe(two);
                one.on("error", () => {}).on("close", () => { open.delete(one); two.destroy(); });
            }
        });
        await new Promise(done => server.listen(0, "127.0.0.1", done));
        return { port: server.address().port, cut: () => { for (const socket of [...open]) socket.destroy(); } };
    }

    async function createWindow(name) {
        const sender = new EventEmitter();
        const member = { id: `m_${randomBytes(32).toString("base64url")}`, discord: String(810000000000000001n + (people += 1n)) };
        const line = await createLine();
        // What the socket carried, without its secrets, and whether anything went where it must not.
        const window = { member, line, sockets: [], direct: 0, leaked: 0, bearers: new Set() };
        const membership = createDesktopMembership({
            anonymous: { discover: async () => community }, connect: () => { throw new Error("No public route"); },
            issuer: ISSUER, configured: () => true, trusts: () => true, watch: () => { throw new Error("No live socket"); },
            identify: async () => ({ memberId: member.id, proof: proofOf(member), format: "icp2", discordId: member.discord }),
            async request(_origin, { method, path, body, credential, endsVoice }) {
                if (credential) window.bearers.add(window.bearer = credential);
                const answer = await call(method, path, body, credential, voiceHeader({ endsVoice }));
                if (answer.status === 200 || answer.status === 204) return answer.body;
                throw new ({ 401: UnauthorizedResponse, 403: ForbiddenResponse }[answer.status] ?? UnavailableResponse)(`HTTP ${answer.status}`,
                    ["kicked", "banned"].includes(answer.body?.code) ? answer.body.code : undefined);
            },
            // The relay of this harness has a private address. Only it gets through, and only here.
            turnLookup: (host, options, done) => lookup(host, options, (error, found) =>
                error || !found.every(({ address }) => address === TURN_ADDRESS) ? done(new Error("Not the relay"), []) : done(null, found)),
            voice(_origin, path, credential, signal, handlers) {
                window.bearers.add(window.bearer = credential);
                const seen = { joined: undefined, resumed: undefined, readies: 0, closed: undefined };
                window.sockets.push(seen);
                const socket = voiceSocket(`ws://127.0.0.1:${line.port}${path}`, {
                    lookup: undefined, headers: { ...HOST, Authorization: `Bearer ${credential}` }
                }, signal, {
                    message(text) {
                        const { type, resumed, reason } = JSON.parse(text);
                        if (type === "ready") { seen.resumed ??= resumed; seen.readies += 1; }
                        if (type === "closed") seen.closed = reason;
                        handlers.message(text);
                    },
                    close(status, removal) { seen.closed ??= status ?? "lost"; handlers.close(status, removal); }
                });
                return {
                    send(text) {
                        const { type, resume } = JSON.parse(text);
                        if (type === "join") seen.joined = resume === false ? "fresh" : "resume";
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
                voiceStart: (_visit, key, channel, seat) => membership.startCall(sender, window.visit, key, channel, seat),
                voiceConnect: key => of(key)?.connect(),
                voiceNext: key => of(key)?.next() ?? { frames: [], closed: true, over: true },
                voiceSend: (key, text) => of(key)?.send(text),
                voiceDisconnect: key => of(key)?.disconnect(),
                voiceStop: key => membership.stopCall(sender, key)
            },
            async signIn() {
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
                if (state !== "active") throw new Error(`${name} could not sign in: ${state}`);
            },
            act: (action, ...values) => membership[action](sender, window.visit, ...values)
        });
        await window.signIn();
        windows.set(name, window);
        return window;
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

    async function startGateway(database) {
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
            createInterface({ input: gateway.stdout }).on("line", text => { if (text.startsWith("ready ")) resolve(Number(text.slice(6))); });
            gateway.on("exit", code => reject(new Error(`the gateway stopped with ${code}`)));
        }));
        await until("a connected worker", 20_000, async () => (await call("GET", "/health")).status === 200);
        await sfu.connected();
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
            await startGateway(await startDatabase());
            const quiet = sleep(QUIET_MS + 1000);
            // The first member of all becomes the owner.
            const owner = await createWindow("owner");
            await owner.act("timeouts");
            const change = async (method, path, body) => {
                const { status, body: answer } = await call(method, BASE + path, body, owner.bearer);
                if (status !== 200) throw new Error(`${method} ${path} answered ${status}`);
                return answer;
            };
            const channel = (id, type, position) => ({ id, name: id, type, parentId: null, position, topic: null, slowmode: 0 });
            const channels = [channel("general", "text", 0), channel(CHANNEL, "voice", 1)];
            const { revision } = await change("PUT", "/channels", { revision: (await change("GET", "/roles")).revision, channels });
            await change("PUT", "/roles", {
                revision, assignments: [], channels: channels.map(({ id }) => ({ id, overwrites: [] })),
                roles: [{ id: "everyone", name: "@everyone", position: 0, color: null, hoist: false, permissions: EVERYONE }]
            });
            await Promise.all([createWindow("a"), createWindow("b")]);
            await quiet;
        },
        get pid() { return gateway?.pid ?? null; },
        window: name => windows.get(name),
        // One line for all calls of a page. Only the names of `native` can be called.
        connect({ user, send }) {
            return {
                async receive(text) {
                    // The page opens its line before its member has signed in.
                    const window = windows.get(user);
                    const { id, name, args } = JSON.parse(text);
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
        // A kick by the owner. Resolves with the gateway's answer, as the moderator's client understands it.
        async remove(name) {
            const owner = windows.get("owner"), { member } = windows.get(name);
            const { generation } = (await owner.act("timeouts")).members.find(entry => entry.member === member.id);
            const answer = await owner.act("moderate", { kind: "kick", target: member.id, generation }, randomUUID());
            if (answer.state !== "done") throw new Error(`the kick was ${answer.state}`);
            return answer;
        }
    };
}
