// Run only under desktop.rs, in its private fixture directory.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, get, request } from "node:https";
import { createInterface } from "node:readline";
import { json } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

import { createDesktopAcceptance } from "../../../../apps/vencord/fixtures/desktopAcceptance.mjs";
import { createMessageAcceptance } from "../../../../apps/vencord/fixtures/messageAcceptance.mjs";
import { startDiscordIssuer } from "../../../identity/fixtures/issuer/discordAcceptance.mjs";
import { ephemeralTls } from "../../../identity/test/ephemeralTls.mjs";
import { fail } from "./failure.mjs";
import { createHostProxy, encode, leaks } from "./hostProxy.mjs";

const host = "intercord.test";
const loopback = "127.0.0.1";
const id = "0194ad36-298f-7b7a-aee5-a860e50fef23";
const community = "/v1/communities/" + id;
const discordIds = ["810000000000000001", "810000000000000002"];

const traffic = createHostProxy(host);

function checkTraffic(secrets) {
    assert.ok(secrets.size > 0);
    for (const secret of secrets) {
        const inner = encode(JSON.stringify({ secret }), "base64url");
        for (const text of [secret, encode(secret, "hex"), inner, encode(inner, "base64url")]) {
            assert.ok(leaks(["x." + text + ".x"], [secret]));
        }
    }
    assert.ok(!leaks(traffic.received, secrets));
    assert.ok(!traffic.received.some(text => /^(?:cookie|x-fixture-.*)$/i.test(text)));
    const accounts = traffic.received.join("\n").matchAll(/"proof":"icp2\.([\w-]+)\.[\w-]{86}"/g).map(([, payload]) => {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        assert.deepEqual(Object.keys(claims), ["iss", "aud", "community_id", "discord_id", "sub", "jti", "iat", "exp", "intent"]);
        return claims.discord_id;
    });
    assert.deepEqual([...new Set(accounts)].sort(), discordIds);
}

async function open(route, path, headers = {}) {
    const req = get({
        host: loopback, port: route.gatewayPort, servername: host, headers: { host, ...headers },
        agent: false, ca: route.gatewayCA, path, signal: AbortSignal.timeout(6000)
    });
    const [response] = await once(req, "response");
    return response;
}

async function inspect(route, path) {
    const response = await open(route, path);
    const body = await json(response);
    assert.equal(response.headers["cache-control"], "no-store");
    if (response.statusCode === 503) return null;
    assert.equal(response.statusCode, 200);
    return body;
}

function discordId(kind, local) {
    const scope = JSON.stringify(["intercord-id-v1", "https://" + host, id, kind, local]);
    return String((createHash("sha256").update(scope).digest().readBigUInt64BE() >> 4n) + 1n);
}

async function checkDiscordHistory(route) {
    const [authorization] = traffic.credentials;
    const channel = discordId("channel", "general");
    const path = `/api/v10/channels/${channel}/messages`;
    const read = async (url, status, headers) => {
        const response = await open(route, url, headers);
        assert.equal(response.statusCode, status);
        return json(response);
    };

    assert.deepEqual(await read(path, 401), { message: "401: Unauthorized", code: 0 });
    assert.deepEqual(await read("/api/v10/channels/1/messages", 403, { authorization }),
        { message: "Missing Access", code: 50001 });
    const legacy = await read(community + "/channels/general/messages", 200, { authorization });
    const first = await read(path + "?limit=4", 200, { authorization });
    assert.equal(first.length, 4);
    const next = await read(path + `?limit=4&before=${first[3].id}`, 200, { authorization });
    assert.equal(next.length, 4);
    assert.deepEqual([...first, ...next].map(row => [row.intercord_id, row.content, row.timestamp]),
        legacy.messages.slice(-8).reverse().map(row => [row.id, row.content, row.createdAt]));
    const guild = await read(`/api/v10/guilds/${discordId("community", id)}`, 200, { authorization });
    assert.equal(guild.intercord_id, id);
    assert.equal(guild.intercord_overwrites, "all");
    assert.equal(guild.members.length, 1);
    assert.equal(guild.channels.find(row => row.id === channel).last_message_id, first[0].id);
}

// Ask the host itself. One of the two sessions signed out just now. Only the
// other member's session, from before the restart, may still be accepted.
async function checkSessions(route) {
    const { credentials, ended } = traffic;
    assert.ok(credentials.size === 2 && credentials.has(ended));
    const accepted = [];
    for (const authorization of [...credentials]) {
        const response = await open(route, community + "/channels", { authorization });
        response.resume();
        if (response.statusCode === 200) accepted.push(authorization);
        else assert.equal(response.statusCode, 401);
    }
    assert.ok(accepted.length === 1 && accepted[0] !== ended);
}

// What the message scenario may do besides using its two clients.
function network({ gatewayCA, gatewayPort }) {
    const { credentials, block, unblock } = traffic;
    return {
        credentials, block, unblock,
        async request({ credential }, method, path, body) {
            const req = request({
                host: loopback, port: gatewayPort, servername: host, agent: false, ca: gatewayCA, method, path,
                headers: { host, authorization: credential, "content-type": "application/json" }, signal: AbortSignal.timeout(6000)
            });
            req.end(JSON.stringify(body));
            const [response] = await once(req, "response");
            response.resume();
            return response.statusCode;
        }
    };
}

async function ready(route, name, voice) {
    assert.deepEqual(await inspect(route, "/.well-known/communities"), {
        version: 1, origin: "https://" + host, default: "retro", communities: { retro: id }
    });
    // This route pings the actual MemberStore port and validates its scope.
    const signal = AbortSignal.timeout(20_000);
    let policy = await inspect(route, community);
    while (policy === null) {
        await delay(100, undefined, { signal });
        policy = await inspect(route, community);
    }
    assert.deepEqual(policy, {
        id, name,
        branding: { version: 1, description: "A community for classic games, hardware and high scores." },
        membership: { version: 1, direct: true },
        signIn: { version: 1, issuer: "https://id.intercord.test" },
        historyPagination: { version: 1 },
        invites: { version: 1 },
        messageAttachments: { version: 1 },
        memberMessageActions: { version: 1 },
        memberMessageReactions: { version: 1 },
        memberPins: { version: 1 },
        memberOnboarding: { version: 1 },
        memberPolls: { version: 1 },
        privateThreads: { version: 1 },
        privateThreadNotices: { version: 1 },
        threadRights: { version: 1 },
        messageThreads: { version: 1 },
        threadAutoArchive: { version: 1 },
        memberMentions: { version: 1 },
        memberMentionCounts: { version: 1 },
        memberMessageWindow: { version: 1 },
        forumPagination: { version: 1 },
        memberDirectory: { version: 1 },
        memberRoles: { version: 1 },
        readState: { version: 1 },
        memberDiscordApi: { version: 1, guildId: discordId("community", id) },
        unreadNotices: { version: 1 },
        auditLog: { version: 1 },
        autoModeration: { version: 1 },
        memberTyping: { version: 1 },
        memberSearch: { version: 1 },
        communityIcon: { version: 1, hash: null, change: false },
        memberEmoji: { version: 1, change: false },
        memberRoleIcons: { version: 1, change: false },
        memberStickers: { version: 1, change: false },
        memberMessageStickers: { version: 1 },
        memberBanner: { version: 1, change: false },
        attachmentLimits: { version: 1, maxFileBytes: 1048576, maxFilesPerMessage: 2 },
        attachmentDimensions: { version: 1 },
        ...voice && {
            voiceChat: { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true },
            voiceChatV2: { version: 2, transport: "sfu", encryption: "dtls-srtp", camera: true, screen: true },
            stageChannels: { version: 1 }
        }
    });
}

async function run() {
    assert.equal(process.env.HOME, process.cwd());
    const lines = createInterface({ input: process.stdin, terminal: false });
    const commands = lines[Symbol.asyncIterator]();
    const tls = ephemeralTls(host);
    let issuer, desktop;
    const server = createServer(tls, traffic.handler);
    server.on("upgrade", traffic.upgrade);
    try {
        issuer = await startDiscordIssuer();
        const options = { flag: "wx", mode: 0o400 };
        await writeFile("public", issuer.publicKey, options);
        await writeFile("admission", randomBytes(32), options);
        server.listen(0, loopback);
        await once(server, "listening");
        const route = { gatewayCA: tls.ca, gatewayPort: server.address().port };
        // The message scenario needs old messages, which only the owner of the
        // database can add. It asks for them once both members have joined.
        desktop = process.argv[2] !== "messages" ? await createDesktopAcceptance({ ...route, issuer }) :
            await createMessageAcceptance({ ...route, issuer, network: network(route), async seed() {
                process.stdout.write("joined\n");
                assert.equal((await commands.next()).value, "seeded");
            } });
        process.stdout.write("issuer\n");

        // The message scenario has no third phase.
        for (const phase of ["before", "after", ...desktop.moderation ? ["moderated"] : []]) {
            const { value } = await commands.next();
            const match = /^(before|after|moderated) ([1-9]\d{0,4})$/.exec(value);
            assert.equal(match?.[1], phase);
            traffic.backend = Number(match[2]);
            assert.ok(traffic.backend <= 65535);
            await ready(route, phase === "moderated" ? "Arcade \u{1f3ae}" : "Retro Games", phase === "after");
            process.stdout.write("discovery\n");
            if (phase === "before") {
                await desktop.beforeRestart();
                if (process.argv[2] === "messages") await checkDiscordHistory(route);
                assert.ok(traffic.liveSockets > 0);
            } else if (phase === "after") await desktop.afterRestart({ ...route, checkSessions: () => checkSessions(route) });
            else await desktop.moderation();
            checkTraffic(issuer.secrets);
            traffic.backend = undefined;
            process.stdout.write(phase + "\n");
        }
        assert.equal((await commands.next()).value, "stop");
    } finally {
        lines.close();
        desktop?.close();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
        await issuer?.close();
    }
}

// Rust reports the expected phase and the line that this prints.
run().then(() => process.exit(0), error => fail(import.meta.url, error));
