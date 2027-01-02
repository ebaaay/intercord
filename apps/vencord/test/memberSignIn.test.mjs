import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import { createServer } from "node:https";
import { json } from "node:stream/consumers";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";

import { ephemeralTls } from "../../../services/identity/test/ephemeralTls.mjs";
import { publicNetwork, releaseDesktop } from "../fixtures/publicNetwork.mjs";
import { encodeProof, makeOffer, makeStatement } from "./identityWireFixture.mjs";

// An ordinary desktop build against local TLS servers. See publicNetwork.mjs for
// what stands in for public DNS and certificates.
const id = "retro", base = "/v1/communities/" + id;
const random = () => randomBytes(32).toString("base64url");
const discordId = "810000000000000001";
let worlds = 0;

async function serve(t, names, handler, { redirect, upgrade } = {}) {
    const { ca, cert, key } = ephemeralTls(...names);
    const requests = [];
    const server = createServer({ cert, key }, async (req, res) => {
        const body = req.headers["content-type"] === "application/json" ? await json(req) : undefined;
        const request = { method: req.method, path: req.url, headers: req.headers, body };
        requests.push(request);
        const reply = await handler(request, res);
        if (!reply) return;
        const moved = redirect?.(req.url);
        if (moved) reply.splice(0, 3, moved, reply[1], { location: "https://elsewhere.unregisteredzone/" });
        const [status, doc, headers] = reply;
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(doc === undefined ? undefined : JSON.stringify(doc));
    });
    server.on("upgrade", (req, socket, head) => {
        requests.push({ method: "UPGRADE", path: req.url, headers: req.headers });
        if (upgrade) return upgrade(req, socket, head);
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return { ca, port: server.address().port, requests };
}

// A community host and the sign-in service it trusts, each on its own server.
async function world(t, options = {}) {
    const zone = ++worlds + ".unregisteredzone", login = "signin" + zone, domain = "games" + zone;
    const issuer = "https://" + login, origin = "https://" + domain, address = domain + "/retro";
    const attempts = new Map(), sessions = new Set();
    const member = "m_" + random();
    let joined = false;
    const metadata = { id, name: "Retro Games", membership: { version: 1, direct: true }, signIn: { version: 1, issuer } };
    const discovery = { version: 1, default: "retro", communities: { retro: id }, origin };

    const service = await serve(t, options.serviceNames ?? [login], async ({ path, body }, res) => {
        const custom = await options.service?.(path, res);
        if (custom !== undefined) return custom;
        if (path === "/v1/native/attempts") {
            assert.deepEqual(body, { origin, community_id: id, challenge: body.challenge, intent: "join" });
            const requestId = random(), code = random();
            attempts.set(requestId, { code, challenge: body.challenge });
            return [200, { request_id: requestId, pairing_handle: code }];
        }
        const attempt = attempts.get(body.request_id);
        if (path === "/v1/native/cancel") return [200, { state: "cancelled" }];
        assert.equal(path, "/v1/native/redeem");
        assert.equal(createHash("sha256").update(body.verifier).digest("base64url"), attempt.challenge);
        if (!attempt.approved) return [200, { state: "pending" }];
        const iat = Date.now() - 1000;
        const claims = {
            iss: options.iss ?? issuer, aud: origin, community_id: id, discord_id: discordId,
            sub: member, jti: random(), iat, exp: iat + 60_000, intent: "join"
        };
        const proof = options.proof?.(claims) ?? encodeProof("icp2", claims).proof;
        const profile = options.profile?.(claims);
        return [200, { member_id: member, origin, community_id: id, proof, ...profile && { profile }, ...options.extra }];
    }, { redirect: options.moveService });

    const host = await serve(t, options.hostNames?.(domain, login) ?? [domain], async ({ path, method, body, headers }, res) => {
        const custom = await options.host?.(path, res);
        if (custom !== undefined) return custom;
        if (path === "/.well-known/communities") return [200, discovery];
        if (path === base) return [200, metadata];
        const grant = () => {
            const credential = random();
            sessions.add(credential);
            return [200, { metadata: { origin, community_id: id, member_id: member, remaining_ms: 60_000 }, credential }];
        };
        if (path === base + "/membership/resume") {
            if (joined) return grant();
            const claims = JSON.parse(Buffer.from(body.proof.split(".")[1], "base64url"));
            const { offer } = makeOffer({ member, discordId, jti: claims.jti, issued: claims.iat, expires: claims.exp });
            return [200, { state: "inactive", member_id: member, admission: offer, revision: 0, remaining_ms: 50_000 }];
        }
        if (path === base + "/membership/join") {
            joined = true;
            return grant();
        }
        if (!sessions.has(headers.authorization?.slice(7))) return [401, { error: "redacted" }];
        if (path === base + "/membership/session" && method === "DELETE") {
            sessions.delete(headers.authorization.slice(7));
            return [204];
        }
        if (path === base + "/channels") {
            return [200, {
                channels: [{ id: "general", name: "general", category: "Text channels", topic: "", type: "text" }],
                members: [{ id: member, name: "Member " + member.slice(2, 10), role: "Members", color: "#C0C5CE" }]
            }];
        }
        assert.fail("Unexpected route " + path);
    }, { redirect: options.moveHost, upgrade: options.upgrade });

    const hosts = { [login]: service, [domain]: host, ...options.hosts?.({ service, host, login, domain }) };
    const network = publicNetwork(t.mock, hosts);
    const desktop = await releaseDesktop(options.pin ? options.pin(issuer) : issuer, options.pair ?? (code => {
        const attempt = [...attempts.values()].find(entry => entry.code === code);
        attempt.approved = true;
    }), options.lab);
    const { native } = desktop;
    const event = { sender: new EventEmitter() }, visit = randomUUID();
    t.after(() => { event.sender.emit("destroyed"); });
    async function settle() {
        for (;;) {
            const status = await native.status(event, visit);
            if (status.state !== "pending") return status;
            await delay(5);
        }
    }
    return {
        ...desktop, login, domain, issuer, origin, address, network, service, host, metadata, discovery, sessions, member, hosts, event, visit, settle,
        observe: () => native.observe(event, visit, options.accountId ?? discordId, address),
        async signIn() {
            assert.equal((await native.observe(event, visit, options.accountId ?? discordId, address)).state, "ready");
            assert.deepEqual(await native.signIn(event, visit, origin, id), { state: "pending" });
            return settle();
        },
        async join() {
            assert.deepEqual(await native.join(event, visit, origin, id), { state: "pending" });
            return settle();
        }
    };
}

test("an ordinary build with a pinned service signs in, joins, reads and signs out over checked public HTTPS", async t => {
    const w = await world(t);
    const { login, domain, issuer, origin, address } = w;
    assert.deepEqual(await w.observe(), { state: "ready", domain, origin, id, name: "Retro Games", direct: true, issuer, aliases: [address, domain] });
    assert.equal(w.service.requests.length, 0, "nothing reaches the sign-in service before the person starts");
    assert.deepEqual(await w.signIn(), { state: "inactive", memberId: w.member });
    assert.deepEqual(await w.join(), { state: "active", memberId: w.member });
    const directory = await w.native.community(w.event, address, w.visit);
    assert.equal(directory.memberId, w.member);
    const [credential] = w.sessions;
    // The bearer stays in the native process and goes to this host only.
    assert.ok(!JSON.stringify([directory, await w.native.status(w.event, w.visit), w.seen]).includes(credential));
    assert.ok(!JSON.stringify(w.service.requests).includes(credential));
    assert.equal(await w.native.signOut(w.event, w.visit), true);
    assert.equal(w.sessions.size, 0);

    for (const { headers } of [...w.service.requests, ...w.host.requests]) {
        for (const name of ["cookie", "origin", "referer", "x-forwarded-for", "proxy-authorization"]) assert.equal(headers[name], undefined);
    }
    assert.ok(w.service.requests.every(r => r.method === "POST" && r.headers.host === login && !r.headers.authorization));
    // One DNS answer per connection, and that answer is what it dialled.
    assert.equal(w.network.lookups.length, w.network.connections.length);
    assert.ok(w.network.connections.every(([name, ...used]) => [login, domain].includes(name) && used.join() === "1.1.1.1"));
});

const picture = "0123456789abcdef0123456789abcdef";

test("the signed profile goes to the host with the sign-in and with the join, and nowhere else", async t => {
    let statement;
    const w = await world(t, { profile: claims => statement = makeStatement(claims) });
    const shares = { username: "ann.smith", global_name: "Ann", avatar: picture };
    assert.deepEqual(await w.signIn(), { state: "inactive", memberId: w.member, shares });
    assert.deepEqual(await w.join(), { state: "active", memberId: w.member });

    const [attempt] = w.service.requests;
    assert.equal(attempt.path, "/v1/native/attempts");
    assert.equal(attempt.headers["intercord-profile"], "1");
    const sent = w.host.requests.filter(r => r.headers["intercord-profile"] !== undefined);
    assert.deepEqual(sent.map(r => [r.path, r.headers["intercord-profile"]]),
        [[base + "/membership/resume", statement], [base + "/membership/join", statement]]);
    // Only the header carries it, so that an older host still reads the body.
    assert.deepEqual(Object.keys(sent[0].body), ["proof"]);
    assert.deepEqual(Object.keys(sent[1].body), ["admission", "revision"]);
});

test("a statement about another proof or with an unfit value is not sent on, and the sign-in goes on", async t => {
    for (const profile of [
        claims => makeStatement({ ...claims, jti: random() }),
        claims => makeStatement({ ...claims, discord_id: "7" }),
        claims => makeStatement(claims, { global_name: "Ann\u202e" }),
        claims => makeStatement(claims, { avatar: "https://elsewhere.unregisteredzone/a.png" }),
        () => "ipr1.e30.AA",
        () => 5
    ]) {
        const w = await world(t, { profile });
        assert.deepEqual(await w.signIn(), { state: "inactive", memberId: w.member });
        assert.deepEqual(await w.join(), { state: "active", memberId: w.member });
        assert.ok(w.host.requests.every(r => r.headers["intercord-profile"] === undefined));
    }
});

test("an answer with a field that nobody knows ends the sign-in", async t => {
    const w = await world(t, { extra: { email: "ann@example.test" } });
    assert.equal((await w.signIn()).state, "failed");
    assert.equal(w.host.requests.filter(r => r.path.includes("/membership/")).length, 0);
});

test("pairing shows the code natively, opens only the pinned page and keeps the code out of the URL", async t => {
    const w = await world(t), { issuer } = w;
    await w.signIn();
    const [dialog] = w.seen.dialogs, [code] = w.seen.copied;
    assert.match(code, /^[\w-]{43}$/);
    assert.deepEqual(w.seen.opened, [issuer + "/pair"]);
    assert.ok(dialog.detail.includes(code) && dialog.detail.includes(issuer + "/pair"));
    // With several communities the page wants the code before Discord.
    assert.match(dialog.detail, /either before or after you sign in with Discord/);
    // A page that shows one community while pairing another cannot change this.
    assert.ok(dialog.detail.startsWith("Community operator: " + w.origin + "\n"));
    assert.ok(dialog.buttons[dialog.cancelId] === "Cancel" && dialog.defaultId === dialog.cancelId);
    assert.ok(dialog.signal instanceof AbortSignal);
});

test("cancelling the pairing dialog copies nothing, opens nothing and retires the attempt", async t => {
    const w = await world(t);
    w.press(1);
    assert.deepEqual(await w.signIn(), { state: "failed", reason: "cancelled" });
    assert.deepEqual([w.seen.copied, w.seen.opened], [[], []]);
    while (w.service.requests.length < 2) await delay(5);
    assert.deepEqual(w.service.requests.map(r => r.path), ["/v1/native/attempts", "/v1/native/cancel"]);
    assert.ok(!w.host.requests.some(r => r.path.includes("/membership/")));
});

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
function platform(t, name) {
    Object.defineProperty(process, "platform", { ...realPlatform, value: name });
    t.after(() => Object.defineProperty(process, "platform", realPlatform));
}

test("on macOS the dialog belongs to the window that asked, elsewhere it leaves Discord usable", async t => {
    for (const name of ["darwin", "win32", "linux"]) {
        await t.test(name, async t => {
            platform(t, name);
            const w = await world(t), parent = { isDestroyed: () => false };
            w.windows.set(w.event.sender, parent);
            w.windows.set({ sender: "another window" }, { isDestroyed: () => false });
            assert.equal((await w.signIn()).state, "inactive");
            assert.deepEqual(w.seen.parents, [name === "darwin" ? parent : undefined]);
        });
    }
});

test("on macOS a missing or destroyed window ends the attempt without a dialog", async t => {
    platform(t, "darwin");
    for (const window of [undefined, { isDestroyed: () => true }]) {
        const w = await world(t);
        if (window) w.windows.set(w.event.sender, window);
        assert.deepEqual(await w.signIn(), { state: "failed", reason: "cancelled" });
        assert.deepEqual([w.seen.dialogs, w.seen.copied, w.seen.opened], [[], [], []]);
        while (w.service.requests.length < 2) await delay(5);
        assert.equal(w.service.requests.at(-1).path, "/v1/native/cancel");
    }
});

for (const [label, leave] of [
    ["leaving the community", w => w.native.close(w.event, w.visit)],
    ["cancelling", w => w.native.cancel(w.event, w.visit)],
    ["closing the window", w => w.event.sender.emit("destroyed")],
    ["reloading the page", w => w.event.sender.emit("did-navigate", {}, "https://discord.com/app", 200, "OK")],
    ["a crashed page", w => w.event.sender.emit("render-process-gone", {}, { reason: "crashed" })]
]) {
    test(label + " closes an open pairing dialog and retires the attempt", async t => {
        // The answer can also be a click on "Copy" that arrives too late.
        for (const [name, answer] of [["darwin"], ["darwin", 0], ["win32"], ["win32", 0]]) {
            platform(t, name);
            const w = await world(t);
            w.windows.set(w.event.sender, { isDestroyed: () => false });
            w.hold(answer);
            assert.equal((await w.observe()).state, "ready");
            await w.native.signIn(w.event, w.visit, w.origin, id);
            while (!w.seen.dialogs.length) await delay(5);
            assert.equal(w.seen.dialogs[0].signal.aborted, false);
            await leave(w);
            assert.equal(w.seen.dialogs[0].signal.aborted, true);
            while (w.service.requests.length < 2) await delay(5);
            assert.deepEqual(w.service.requests.map(r => r.path), ["/v1/native/attempts", "/v1/native/cancel"]);
            assert.deepEqual([w.seen.copied, w.seen.opened], [[], []]);
            assert.deepEqual(await w.native.status(w.event, w.visit), { state: "disconnected" });
        }
    });
}

test("the pairing code leaves the clipboard however pairing ends, but nothing else does", async t => {
    let atPaste;
    const done = await world(t);
    await done.signIn();
    assert.deepEqual([done.seen.copied.length, done.pasted()], [1, ""]);

    const refused = await world(t, { service: path => path.endsWith("/redeem") ? [403, { state: "denied" }] : undefined });
    assert.deepEqual(await refused.signIn(), { state: "failed", reason: "refused" });
    assert.deepEqual([refused.seen.copied.length, refused.pasted()], [1, ""]);

    // Nobody approves, so the person leaves while the browser is open.
    const left = await world(t, { pair() { atPaste = left.pasted(); } });
    await left.observe();
    await left.native.signIn(left.event, left.visit, left.origin, id);
    while (!left.seen.opened.length) await delay(5);
    assert.equal(atPaste, left.seen.copied[0], "the code stays until the person can paste it");
    await left.native.close(left.event, left.visit);
    while (left.pasted()) await delay(5);

    const replaced = await world(t, { service(path) { if (path.endsWith("/redeem")) replaced.copy("something else"); } });
    await replaced.signIn();
    assert.equal(replaced.pasted(), "something else");
});

test("another Discord account in the browser needs a native confirmation before the operator learns it", async t => {
    for (const accept of [true, false]) {
        const w = await world(t, { accountId: "101" });
        w.press(options => options.buttons[0].startsWith("Copy") || accept ? 0 : 1);
        assert.deepEqual(await w.signIn(), accept ? { state: "inactive", memberId: w.member } : { state: "failed", reason: "account" });
        const [, asked, ...more] = w.seen.dialogs;
        assert.equal(more.length, 0);
        for (const text of ["Signed in: Discord user ID " + discordId, "This app: Discord user ID 101", w.origin]) assert.ok(asked.detail.includes(text));
        assert.equal(asked.defaultId, asked.cancelId);
        assert.equal(w.host.requests.some(r => r.path.endsWith("/membership/resume")), accept);
    }
    const same = await world(t);
    await same.signIn();
    assert.equal(same.seen.dialogs.length, 1);

    // Leaving while the question is open sends nothing, whatever is clicked.
    const left = await world(t, { accountId: "101" });
    left.press(() => {
        if (left.seen.dialogs.length === 2) left.event.sender.emit("did-navigate");
        return 0;
    });
    await left.observe();
    await left.native.signIn(left.event, left.visit, left.origin, id);
    while (left.seen.dialogs.length < 2) await delay(5);
    await delay(50);
    assert.ok(!left.host.requests.some(r => r.path.endsWith("/membership/resume")));
});

test("the account question closes after a minute, and a proof without a Discord ID is never used", async t => {
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", ms => timeout.call(AbortSignal, ms === 60_000 ? 200 : ms));
    const w = await world(t, { accountId: "101" });
    w.press(options => options.buttons[0].startsWith("Copy") ? 0 : once(options.signal, "abort").then(() => 0));
    assert.deepEqual(await w.signIn(), { state: "failed", reason: "timeout" });
    assert.equal(w.seen.dialogs.length, 2);
    assert.equal(w.seen.dialogs[1].signal.aborted, true);

    // An old form of the proof. Nobody could check which account it is for.
    const old = await world(t, { proof: ({ discord_id: _id, ...claims }) => encodeProof("icp1", claims).proof });
    assert.deepEqual(await old.signIn(), { state: "failed" });
    for (const { host } of [w, old]) assert.ok(!host.requests.some(r => r.path.includes("/membership/")));
});

test("leaving cuts off a question to the service that is still open", async t => {
    const asked = Promise.withResolvers(), cut = Promise.withResolvers();
    const w = await world(t, { service: (path, res) => {
        if (!path.endsWith("/redeem")) return undefined;
        res.on("close", cut.resolve);
        asked.resolve();
        return null;
    } });
    await w.observe();
    await w.native.signIn(w.event, w.visit, w.origin, id);
    await asked.promise;
    const left = performance.now();
    await w.native.close(w.event, w.visit);
    await cut.promise;
    // Its own limit would take five seconds.
    assert.ok(performance.now() - left < 2000);
});

test("reloading the page ends an active session, moving inside Discord does not", async t => {
    for (const event of ["did-navigate", "render-process-gone"]) {
        const w = await world(t);
        await w.signIn();
        await w.join();
        w.event.sender.emit("did-navigate-in-page", {}, "https://discord.com/channels/@me", true);
        assert.equal((await w.native.status(w.event, w.visit)).state, "active");
        const before = w.host.requests.length;
        w.event.sender.emit(event);
        assert.deepEqual(await w.native.status(w.event, w.visit), { state: "disconnected" });
        await assert.rejects(w.native.community(w.event, w.address, w.visit));
        assert.equal(w.host.requests.length, before);
        for (const name of ["destroyed", "did-navigate", "render-process-gone"]) assert.equal(w.event.sender.listenerCount(name), 0);
    }
});

test("each way a sign-in can end has its own reason", async t => {
    const answer = (path, reply) => ({ service: asked => asked.endsWith(path) ? reply : undefined });
    for (const [reason, options] of [
        ["unlisted", answer("/attempts", [403, { state: "denied" }])],
        ["unreachable", answer("/attempts", [503, { state: "denied" }])],
        ["unreachable", { hosts: ({ service, login }) => ({ [login]: { ...service, addresses: [[]] } }) }],
        ["refused", answer("/redeem", [403, { state: "denied" }])],
        ["browser", { pair() { throw new Error("no handler"); } }],
        ["community", { host: path => path.endsWith("/resume") ? [403, {}] : undefined }],
        ["community", { host: path => path.endsWith("/resume") ? [503, {}] : undefined }],
        ["banned", { host: path => path.endsWith("/resume") ? [403, { error: "Forbidden", code: "banned" }] : undefined }],
        // Only that word counts, and only with this status.
        ["community", { host: path => path.endsWith("/resume") ? [403, { code: "kicked" }] : undefined }],
        ["community", { host: path => path.endsWith("/resume") ? [403, { code: "<b>banned</b>" }] : undefined }],
        ["community", { host: path => path.endsWith("/resume") ? [503, { code: "banned" }] : undefined }],
        ["community", { host: path => path.endsWith("/resume") ? [403, { code: "banned", more: "x".repeat(2000) }] : undefined }],
        [undefined, answer("/attempts", [200, { unexpected: true }])],
        [undefined, answer("/redeem", [200, { unexpected: true }])]
    ]) {
        const w = await world(t, options);
        assert.deepEqual(await w.signIn(), { state: "failed", ...reason && { reason } }, reason);
        assert.equal(w.pasted(), "");
    }
});

test("an ended session says that a moderator ended it, and nothing else the host writes", async t => {
    for (const [answer, reason] of [
        [[401, { error: "Unauthorized", code: "kicked" }], "kicked"], [[401, { error: "Unauthorized", code: "banned" }], "banned"],
        [[401, { error: "Unauthorized" }]], [[401, { code: "You owe us money" }]], [[401, { code: ["kicked"] }]], [[401, "kicked"]]
    ]) {
        let over = false;
        const w = await world(t, { host: path => over && !path.startsWith("/.well-known") && !path.endsWith("/" + path.split("/")[3]) ? answer : undefined });
        await w.signIn();
        await w.join();
        assert.equal((await w.native.status(w.event, w.visit)).state, "active");
        over = true;
        await assert.rejects(w.native.community(w.event, w.address, w.visit), { message: "Member access revoked" });
        assert.deepEqual(await w.native.status(w.event, w.visit), { state: "disconnected", ...reason && { reason } });
    }
});

// There `code` is Discord's own number. After a live notice these can be the first to hear of the end.
test("a list that is refused first also says that a moderator ended the session", async t => {
    const guildId = "900000000000000001";
    for (const [why, reason] of [["banned", "banned"], ["kicked", "kicked"], ["You owe us money"], [undefined]]) {
        for (const [name, action] of [["expressions", "list"], ["expressions", "stickers"], ["onboarding", "read"]]) {
            const w = await world(t, { host: path => path.startsWith("/api/v10/")
                ? [401, { message: "401: Unauthorized", code: 0, ...why && { intercord_code: why } }] : undefined });
            await w.signIn();
            await w.join();
            assert.deepEqual(await w.native[name](w.event, w.visit, { action, guildId }), { state: "unauthorized" });
            assert.deepEqual(await w.native.status(w.event, w.visit), { state: "disconnected", ...reason && { reason } }, `${name} ${action} ${why}`);
        }
    }
});

test("a short outage while the person approves in the browser does not end the sign-in", async t => {
    let asked = 0;
    const w = await world(t, { service: (path, res) => {
        if (!path.endsWith("/redeem") || ++asked > 3) return undefined;
        if (asked === 1) return [503, {}];
        if (asked === 2) return [429, {}];
        res.destroy();
        return null;
    } });
    assert.deepEqual(await w.signIn(), { state: "inactive", memberId: w.member });
    assert.equal(asked, 4);
    assert.ok(!w.service.requests.some(r => r.path.endsWith("/cancel")));
});

test("a refusal right after a lost answer is not blamed on the person", async t => {
    let asked = 0;
    // The service took the approval, then restarted and no longer knows the code.
    const w = await world(t, { service: (path, res) => {
        if (!path.endsWith("/redeem")) return undefined;
        if (++asked > 1) return [403, { state: "denied" }];
        res.destroy();
        return null;
    } });
    assert.deepEqual(await w.signIn(), { state: "failed", reason: "unreachable" });
    assert.equal(asked, 2);
});

test("a computer that slept past the deadline reads that it took too long", async t => {
    const { now } = Date;
    let slept = 0;
    t.mock.method(Date, "now", () => now() + slept);
    const w = await world(t, { service: path => {
        if (path.endsWith("/redeem")) slept = 180_000;
    } });
    assert.deepEqual(await w.signIn(), { state: "failed", reason: "timeout" });
    assert.ok(!w.host.requests.some(r => r.path.includes("/membership/")));
});

test("the deadline ends a sign-in as too long, or as unreachable if the service was silent", async t => {
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", ms => timeout.call(AbortSignal, ms === 120_000 ? 1500 : ms));
    for (const [reason, reply] of [["timeout", [200, { state: "pending" }]], ["unreachable", [502, {}]]]) {
        const w = await world(t, { service: path => path.endsWith("/redeem") ? reply : undefined });
        assert.deepEqual(await w.signIn(), { state: "failed", reason });
        assert.equal(w.pasted(), "");
    }
    // Nobody answers the dialog.
    const open = await world(t);
    open.hold();
    assert.deepEqual(await open.signIn(), { state: "failed", reason: "timeout" });
});

test("a kept session is not used for a community that moved, and the old host is told", async t => {
    const w = await world(t, {
        hostNames: domain => [domain, "moved" + domain], hosts: ({ host, domain }) => ({ ["moved" + domain]: host })
    });
    await w.signIn();
    await w.join();
    await w.native.hide(w.event, w.visit);
    w.discovery.origin = "https://moved" + w.domain;
    const next = await w.native.observe(w.event, randomUUID(), discordId, w.address);
    assert.deepEqual([next.state, next.origin], ["ready", w.discovery.origin]);
    for (let i = 0; i < 400 && w.sessions.size; i++) await delay(5);
    assert.equal(w.sessions.size, 0, "the old host must be told");
    const ended = w.host.requests.filter(r => r.method === "DELETE");
    assert.deepEqual(ended.map(r => r.headers.host), [w.domain]);
});

test("one visit signs in once", async t => {
    const w = await world(t);
    await w.observe();
    const again = () => w.native.signIn(w.event, w.visit, w.origin, id);
    assert.deepEqual(await again(), { state: "pending" });
    assert.deepEqual(await again(), { state: "failed" });
    assert.equal((await w.settle()).state, "inactive");
    assert.deepEqual(await again(), { state: "failed" });
    assert.equal((await w.join()).state, "active");
    assert.deepEqual(await again(), { state: "failed" });
    assert.equal((await w.native.status(w.event, w.visit)).state, "active");
    assert.deepEqual([w.service.requests.filter(r => r.path.endsWith("/attempts")).length, w.seen.dialogs.length], [1, 1]);
});

test("a guest-lab build has no member sign-in, even with a pinned service", async t => {
    const lab = { ip: "192.0.2.42", ca: ephemeralTls("intercord.test").ca.toString() };
    const w = await world(t, { lab });
    assert.equal((await w.observe()).state, "unavailable");
    assert.deepEqual(await w.native.signIn(w.event, w.visit, w.origin, id), { state: "failed" });
    assert.deepEqual([w.service.requests, w.seen.dialogs], [[], []]);
});

test("a host that repeats the bearer in a reply cannot pass it to the page", async t => {
    const w = await world(t, { host: path => path === base + "/channels" ? [200, {
        channels: [{ id: "general", name: "general", category: "Text channels", topic: [...w.sessions][0], type: "text" }],
        members: [{ id: w.member, name: "Member " + w.member.slice(2, 10), role: "Members", color: "#C0C5CE" }]
    }] : undefined });
    await w.signIn();
    await w.join();
    await assert.rejects(w.native.community(w.event, w.address, w.visit), error => !error.message.includes([...w.sessions][0]));
});

test("the member socket follows no redirect and drops a message over 1 KiB", async t => {
    const target = await serve(t, ["elsewhere.unregisteredzone"], () => [200, {}]);
    async function watch(upgrade) {
        const w = await world(t, { upgrade, hosts: () => ({ "elsewhere.unregisteredzone": target }) });
        await w.signIn();
        await w.join();
        const key = randomUUID();
        t.after(() => w.native.unwatchDirectory(w.event, key));
        void w.native.watchDirectory(w.event, key, w.visit, w.origin, id);
        return w;
    }
    for (const status of [301, 302, 307, 308]) {
        const w = await watch((_req, socket) => socket.end("HTTP/1.1 " + status +
            " Moved\r\nLocation: https://elsewhere.unregisteredzone/v1\r\nConnection: close\r\n\r\n"));
        while (!w.host.requests.some(r => r.method === "UPGRADE")) await delay(5);
        await delay(50);
        assert.ok(!w.network.lookups.includes("elsewhere.unregisteredzone"));
    }
    assert.equal(target.requests.length, 0);

    for (const [size, expected] of [[1024, 1006], [1025, 1009]]) {
        const sockets = new WebSocketServer({ noServer: true });
        const closed = Promise.withResolvers();
        await watch((req, socket, head) => sockets.handleUpgrade(req, socket, head, live => {
            assert.equal(live.extensions, "");
            live.on("close", closed.resolve);
            live.send("x".repeat(size));
        }));
        // 1009 is the transport's own limit. At the limit the text still gets
        // through and is dropped later because it is not a valid event.
        assert.equal(await closed.promise, expected);
    }
});

test("only what ends a call asks about it, and waits longer than the host does", async t => {
    const bob = "m_" + "B".repeat(42) + "A";
    const w = await world(t, { host: path => path.startsWith(base + "/moderation/") || path.startsWith(base + "/bans")
        ? [200, { member_id: bob, retry: false, ...!path.includes("/bans") && { target_generation: 7, revision: 8 }, ...path.endsWith("/timeouts") && { until: 5 }, ...path.endsWith("/kicks") && { voice: "closing" } }] : undefined });
    await w.signIn();
    await w.join();
    const timeout = t.mock.method(AbortSignal, "timeout");
    for (const [kind, ends, fields] of [["kick", true, { generation: 7 }], ["ban", true, {}], ["timeout", true, { generation: 7, seconds: 60 }], ["endTimeout", false, { generation: 7 }], ["unban", false, {}]]) {
        timeout.mock.resetCalls();
        const { state, voice } = await w.native.moderate(w.event, w.visit, { kind, target: bob, ...fields }, randomUUID());
        assert.deepEqual([state, voice], ["done", kind === "kick" ? "closing" : undefined], kind);
        assert.equal(w.host.requests.at(-1).headers["intercord-voice"], ends ? "1" : undefined, kind);
        // The host may take five seconds for the change and two more for the audio.
        assert.ok(timeout.mock.calls.length && timeout.mock.calls.every(({ arguments: [ms] }) => ends ? ms > 7000 : ms === 5000), kind);
    }
    assert.ok(w.host.requests.filter(r => r.headers["intercord-voice"]).every(r => r.method === "POST" && /\/(kicks|bans|timeouts)$/.test(r.path)));
});

test("a voice call reaches the host over checked HTTPS, and the page never gets the bearer", async t => {
    const sockets = new WebSocketServer({ noServer: true }), heard = [];
    let status = 403;
    const w = await world(t, { upgrade: (req, socket, head) => {
        if (status) return void socket.end("HTTP/1.1 " + status + " No\r\nConnection: close\r\n\r\n");
        sockets.handleUpgrade(req, socket, head, live => {
            live.on("message", data => heard.push(JSON.parse(data)));
            // A host that answers with what it was sent.
            live.send(JSON.stringify({ version: 1, seq: 1, type: "answer", sdp: req.headers.authorization.slice(7) }));
        });
    } });
    w.metadata.voiceChat = { version: 1, transport: "sfu", encryption: "dtls-srtp", audioOnly: true };
    await w.signIn();
    await w.join();
    const key = randomUUID(), { native, event, visit } = w;
    for (const values of [["x", key, "voice", "publish"], [visit, "x", "voice", "publish"], [visit, key, "a/b", "publish"],
        [visit, key, ["voice"], "publish"], [visit, key, "voice", "admin"], [visit, key, "voice"], [visit, key, "voice", "listen", "more"]]) {
        await assert.rejects(native.voiceStart(event, ...values), /Invalid voice call/);
    }
    assert.equal(await native.voiceStart(event, visit, key, "voice", "listen"), 1);
    const picture = randomUUID();
    for (const values of [["x", picture, "camera", "send"], [key, "x", "camera", "send"], [key, picture, "microphone", "send"],
        [key, picture, "camera", "publish"], [key, picture, "camera"], [key, picture, "camera", "send", "more"]]) {
        await assert.rejects(native.voicePicture(event, ...values), /Invalid picture/);
    }
    await assert.rejects(native.voicePicture(event, key, picture, "camera", "send"), /No call here/, "the host has none");
    await native.voiceConnect(event, key);
    assert.deepEqual(await native.voiceNext(event, key), { frames: [], closed: true, status: 403 });
    status = 0;
    await native.voiceConnect(event, key);
    await native.voiceSend(event, key, JSON.stringify({ version: 1, seq: 1, type: "join", channel_id: "voice", seat: "listen", muted: false, deafened: false, takeover: true, resume: false }));
    const news = await native.voiceNext(event, key);
    assert.deepEqual(news, { frames: [], closed: true }, "the echoed bearer must not reach the page");
    while (!heard.length) await delay(5);
    assert.equal(heard[0].type, "join");
    const upgrades = w.host.requests.filter(r => r.method === "UPGRADE");
    assert.deepEqual(upgrades.map(r => r.path), Array(2).fill(base + "/voice/live"));
    assert.ok(upgrades.every(r => r.headers.authorization === "Bearer " + [...w.sessions][0] && !r.headers.cookie && !r.headers.origin));
    const other = { sender: new EventEmitter() }, over = { frames: [], closed: true, over: true };
    assert.deepEqual(await native.voiceNext(other, key), over);
    await native.voiceStop(event, key);
    assert.deepEqual(await native.voiceNext(event, key), over);
});

test("a build without a valid sign-in service has no sign-in, whatever the host says", async t => {
    for (const pin of [() => undefined, () => "", issuer => issuer.slice(8), issuer => issuer.replace("https", "http"),
        issuer => issuer + "/", issuer => issuer + ":443", issuer => issuer + "/pair", () => "https://127.0.0.1", () => "https://[::1]",
        issuer => issuer.replace("//", "//user@"), issuer => issuer.replace("signin", "SIGNIN"), () => 7, () => null, () => ({})]) {
        await t.test(String(JSON.stringify(pin("https://signin"))), async t => {
            const w = await world(t, { pin }), { domain, origin } = w;
            assert.deepEqual(await w.observe(), { state: "unavailable", domain, origin, id, name: "Retro Games" });
            assert.deepEqual(await w.native.signIn(w.event, w.visit, origin, id), { state: "failed" });
            assert.deepEqual(await w.native.join(w.event, w.visit, origin, id), { state: "failed" });
            assert.deepEqual([w.service.requests, w.seen.opened, w.seen.dialogs], [[], [], []]);
            assert.ok(w.host.requests.every(r => r.method === "GET" && !r.headers.authorization));
        });
    }
});

test("the committed build constant is unset or a canonical HTTPS origin", async () => {
    const { signInOrigin } = await import("../plugin/signInOrigin.ts");
    const { httpsOrigin } = await import("../plugin/protocol.ts");
    if (signInOrigin !== undefined) assert.equal(httpsOrigin(signInOrigin), signInOrigin);
});

test("a host that names no sign-in service, another one or itself is refused before sign-in starts", async t => {
    const w = await world(t), { login, domain, issuer, origin } = w;
    const location = { domain, origin, id, name: "Retro Games" };
    for (const named of [undefined, "https://signin.other", "https://" + login + ".other", origin]) {
        if (named) w.metadata.signIn = { version: 1, issuer: named };
        else delete w.metadata.signIn;
        assert.deepEqual(await w.observe(), { state: "untrusted", ...location }, named);
        assert.deepEqual(await w.native.signIn(w.event, w.visit, origin, id), { state: "failed" });
    }
    for (const named of [null, 1, "", login, issuer + "/", "http://" + login, issuer + ":8443", [issuer]]) {
        w.metadata.signIn = { version: 1, issuer: named };
        assert.deepEqual(await w.observe(), { state: "failed" }, String(named));
    }
    for (const signIn of [null, issuer, [], { issuer }, { version: "1", issuer }, { version: 1 }, { version: 1, issuer, other: true }]) {
        w.metadata.signIn = signIn;
        assert.deepEqual(await w.observe(), { state: "failed" }, JSON.stringify(signIn));
    }
    // A later form is not an error. This client only can't sign in with it.
    w.metadata.signIn = { version: 2, issuers: [issuer] };
    assert.deepEqual(await w.observe(), { state: "untrusted", ...location });
    assert.deepEqual([w.service.requests, w.seen.opened], [[], []]);

    // A host without members still opens as a public community.
    delete w.metadata.membership;
    assert.deepEqual(await w.observe(), { state: "unsupported" });
});

test("the sign-in service cannot also be the community's host", async t => {
    const both = await world(t, { hostNames: (domain, login) => [domain, login], hosts: ({ host, login }) => ({ [login]: host }) });
    both.discovery.origin = both.issuer;
    assert.equal((await both.observe()).state, "untrusted");
    assert.ok(!both.host.requests.some(r => r.method !== "GET"));
});

test("a host that switches to another sign-in service during pairing or a session gets no proof and no bearer", async t => {
    let w;
    const change = () => { w.metadata.signIn.issuer = "https://signin.other"; };
    w = await world(t, { host: (path) => { if (path === base && w?.service.requests.length) change(); } });
    assert.deepEqual(await w.signIn(), { state: "failed", reason: "community" });
    assert.ok(!w.host.requests.some(r => r.path.includes("/membership/")));

    const other = await world(t);
    await other.signIn();
    await other.join();
    other.metadata.signIn.issuer = "https://signin.other";
    const before = other.host.requests.length;
    await assert.rejects(other.native.community(other.event, other.address, other.visit));
    assert.deepEqual(await other.native.status(other.event, other.visit), { state: "disconnected" });
    assert.ok(other.host.requests.slice(before).every(r => !r.headers.authorization));
});

test("a proof from another issuer never reaches the host", async t => {
    const w = await world(t, { iss: "https://signin.other" });
    assert.deepEqual(await w.signIn(), { state: "failed" });
    assert.ok(w.service.requests.some(r => r.path === "/v1/native/redeem"));
    assert.ok(!w.host.requests.some(r => r.path.includes("/membership/")));
});

for (const [label, answer] of [
    ["loopback", ["127.0.0.1"]], ["private", ["192.168.1.20"]], ["link-local", ["169.254.169.254"]],
    ["mixed public and loopback", ["1.1.1.1", "127.0.0.1"]], ["mixed with loopback first", ["127.0.0.1", "1.1.1.1"]],
    ["IPv6 loopback", ["::1"]], ["mapped loopback", ["::ffff:127.0.0.1"]], ["no", []]
]) {
    test(label + " addresses are refused for the host and for the sign-in service", async t => {
        const w = await world(t), { login, domain } = w;
        w.hosts[domain].addresses = [answer];
        assert.deepEqual(await w.observe(), { state: "failed" });
        assert.deepEqual([w.host.requests, w.network.connections], [[], []]);

        w.hosts[domain].addresses = [["1.1.1.1"]];
        w.hosts[login].addresses = [answer];
        assert.deepEqual(await w.signIn(), { state: "failed", reason: "unreachable" });
        assert.deepEqual([w.service.requests, w.seen.opened], [[], []]);
        assert.ok(!w.network.connections.some(([name]) => name === login));
    });
}

test("a DNS answer that changes after the check is not used, and the next connection checks again", async t => {
    const w = await world(t), { domain, origin, address } = w;
    await w.signIn();
    await w.join();
    await w.native.community(w.event, address, w.visit);
    const [credential] = w.sessions;
    w.hosts[domain].addresses = [["127.0.0.1"]];
    const { requests } = w.host, before = requests.length, asked = w.network.lookups.length;
    await assert.rejects(w.native.history(w.event, address, origin, id, "general", w.visit));
    assert.equal(w.network.lookups.length, asked + 1);
    assert.equal(requests.length, before);
    assert.ok(w.sessions.has(credential));

    const once = await world(t, { hosts: ({ host, domain }) => ({ [domain]: { ...host, addresses: [["1.1.1.1"], ["127.0.0.1"]] } }) });
    assert.deepEqual(await once.observe(), { state: "failed" });
    // Discovery used the answer it checked. The metadata request was refused.
    assert.deepEqual(once.network.connections, [[once.domain, "1.1.1.1"]]);
    assert.deepEqual(once.host.requests.map(r => r.path), ["/.well-known/communities"]);
});

test("certificates must be publicly trusted and match the name, for both servers", async t => {
    // The plugin asks for the check itself, so this switch cannot turn it off.
    const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    t.after(() => {
        if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved;
    });
    for (const [label, options] of [
        ["host for another name", { hostNames: () => ["other.unregisteredzone"] }],
        ["service for another name", { serviceNames: ["other.unregisteredzone"] }],
        ["host outside the public roots", { hosts: ({ host, domain }) => ({ [domain]: { ...host, ca: undefined } }) }],
        ["service outside the public roots", { hosts: ({ service, login }) => ({ [login]: { ...service, ca: undefined } }) }],
        ["host signed by another authority", { hosts: ({ service, host, domain }) => ({ [domain]: { ...host, ca: service.ca } }) }]
    ]) {
        await t.test(label, async t => {
            const w = await world(t, options);
            if (label.startsWith("host")) assert.deepEqual(await w.observe(), { state: "failed" });
            else assert.deepEqual(await w.signIn(), { state: "failed", reason: "unreachable" });
            assert.deepEqual([label.startsWith("host") ? w.host.requests : w.service.requests, w.seen.opened], [[], []]);
        });
    }
});

test("redirects are never followed, from either server", async t => {
    const target = await serve(t, ["elsewhere.unregisteredzone"], () => [200, {}]);
    const elsewhere = { "elsewhere.unregisteredzone": target };
    // Each redirect also carries the reply the client wanted, which it must not use.
    for (const status of [301, 302, 303, 307, 308]) {
        const host = await world(t, { hosts: () => elsewhere, moveHost: path => path === base && status });
        assert.deepEqual(await host.observe(), { state: "failed" });
        const service = await world(t, { hosts: () => elsewhere, moveService: () => status });
        assert.deepEqual(await service.signIn(), { state: "failed" });
        const member = await world(t, { hosts: () => elsewhere, moveHost: path => path.endsWith("/channels") && status });
        await member.signIn();
        await member.join();
        await assert.rejects(member.native.community(member.event, member.address, member.visit));
    }
    assert.equal(target.requests.length, 0);
});

test("oversized replies are cut off, whether declared or streamed", async t => {
    const big = { padding: "x".repeat(17 * 1024) };
    const stream = (_path, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        const timer = setInterval(() => res.write(" ".repeat(8 * 1024)), 1);
        res.on("close", () => clearInterval(timer));
        return null;
    };
    for (const reply of [() => [200, big], stream]) {
        const host = await world(t, { host: reply });
        assert.deepEqual(await host.observe(), { state: "failed" });
        const service = await world(t, { service: reply });
        assert.deepEqual(await service.signIn(), { state: "failed" });
        assert.deepEqual(service.seen.opened, []);
    }
});

test("a silent or trickling server is dropped after five seconds", async t => {
    const silent = () => null;
    const trickle = (_path, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        const timer = setInterval(() => res.write(" "), 200);
        res.on("close", () => clearInterval(timer));
        return null;
    };
    const cases = [];
    for (const reply of [silent, trickle]) {
        cases.push([await world(t, { host: reply }), "observe"], [await world(t, { service: reply }), "signIn"]);
    }
    const started = performance.now();
    await Promise.all(cases.map(async ([w, step]) => assert.deepEqual(await w[step](), { state: "failed", ...step === "signIn" && { reason: "unreachable" } })));
    const elapsed = performance.now() - started;
    assert.ok(elapsed > 4500 && elapsed < 8000, "took " + elapsed);
});

test("a proxy configured for Node does not change the route", async t => {
    const w = await world(t);
    const names = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "NODE_USE_ENV_PROXY"];
    const saved = names.map(name => process.env[name]);
    let restore;
    names.forEach(name => { process.env[name] = name.startsWith("NODE") ? "1" : "http://127.0.0.1:9"; });
    try {
        restore = http.setGlobalProxyFromEnv?.();
        assert.equal((await w.signIn()).state, "inactive");
        assert.equal((await w.join()).state, "active");
    } finally {
        restore?.();
        names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
    }
});

test("a renderer cannot send the bearer or a sign-in to another origin, community or path", async t => {
    const w = await world(t);
    const { native, event, visit, login, domain, issuer, origin, address } = w;
    await w.observe();
    for (const [target, community] of [[issuer, id], ["https://other.unregisteredzone", id], [origin + "/", id], [origin, "other"], [origin, undefined]]) {
        assert.deepEqual(await native.signIn(event, visit, target, community), { state: "failed" });
    }
    assert.equal(w.service.requests.length, 0);
    await w.signIn();
    for (const [target, community] of [[issuer, id], ["https://other.unregisteredzone", id], [origin, "other"]]) {
        assert.deepEqual(await native.join(event, visit, target, community), { state: "failed" });
    }
    await w.join();
    await native.community(event, address, visit);
    const before = w.host.requests.length, service = w.service.requests.length;
    for (const call of [
        () => native.community(event, login, visit),
        () => native.community(event, "other.unregisteredzone/retro", visit),
        () => native.history(event, address, issuer, id, "general", visit),
        () => native.history(event, address, origin, "other", "general", visit),
        () => native.history(event, address, origin, id, "../../membership", visit),
        () => native.send(event, address, issuer, id, "general", "hey", "n", undefined, undefined, visit),
        () => native.attachmentGet(event, address, issuer, id, "a", visit),
        () => native.consentOwnership(event, visit, issuer, id)
    ]) await assert.rejects(call);
    const key = randomUUID();
    await native.watchDirectory(event, key, visit, origin, "other");
    native.unwatchDirectory(event, key);
    assert.ok(w.host.requests.slice(before).every(r => !r.headers.authorization));
    assert.equal(w.service.requests.length, service);
    assert.ok(w.network.lookups.every(name => [login, domain].includes(name)));

    // Another window has its own visits and cannot use this one.
    const other = { sender: new EventEmitter() };
    await assert.rejects(native.community(other, address, visit));
    assert.deepEqual(await native.status(other, visit), { state: "disconnected" });
});

test("the live socket uses the same checked route and carries the bearer to the host only", async t => {
    const w = await world(t), { origin } = w;
    await w.signIn();
    await w.join();
    const [credential] = w.sessions, key = randomUUID();
    await w.native.watchDirectory(w.event, key, w.visit, origin, id);
    while (!w.host.requests.some(r => r.method === "UPGRADE")) await delay(5);
    w.native.unwatchDirectory(w.event, key);
    const upgrade = w.host.requests.find(r => r.method === "UPGRADE");
    assert.equal(upgrade.path, base + "/channels/live");
    assert.equal(upgrade.headers.authorization, "Bearer " + credential);
    assert.equal(upgrade.headers.cookie, undefined);

    const blocked = await world(t);
    await blocked.signIn();
    await blocked.join();
    blocked.hosts[blocked.domain].addresses = [["1.1.1.1", "127.0.0.1"]];
    const { length } = blocked.network.connections;
    const again = randomUUID();
    await blocked.native.watchDirectory(blocked.event, again, blocked.visit, blocked.origin, id);
    blocked.native.unwatchDirectory(blocked.event, again);
    assert.equal(blocked.network.connections.length, length);
    assert.ok(!blocked.host.requests.some(r => r.method === "UPGRADE"));
});

test("an ordinary build treats the lab's names as public names and has no lab route", async t => {
    const { ca, port, requests } = await serve(t, ["intercord.test", "id.intercord.test"], () => [200, {}]);
    for (const addresses of [[], [["127.0.0.1"]]]) {
        const lab = { ca, port, addresses };
        const w = await world(t, { hosts: () => ({ "intercord.test": lab, "id.intercord.test": lab }) });
        assert.deepEqual(await w.native.observe(w.event, w.visit, discordId, "intercord.test/retro"), { state: "failed" });
        // A host cannot ask for the lab's sign-in service either.
        w.metadata.signIn.issuer = "https://id.intercord.test";
        assert.equal((await w.observe()).state, "untrusted");
        assert.ok(!w.network.connections.some(([name]) => name.endsWith(".test")));
    }
    assert.equal(requests.length, 0);
});

test("the plugin's files contain no lab route and no pins", async () => {
    const { identityLab } = await import("../plugin/identityLab.ts");
    const { lab } = await import("../plugin/lab.ts");
    assert.deepEqual([identityLab, lab], [undefined, undefined]);
    const directory = new URL("../plugin/", import.meta.url);
    for (const file of readdirSync(directory).filter(file => /\.tsx?$/.test(file))) {
        const source = readFileSync(new URL(file, directory), "utf8");
        assert.doesNotMatch(source, /createLab|labRoute|id\.intercord\.test|isolated-compose|(?:from|import) ?\(?"\.\.\//, file);
    }
});

test("a restart keeps no session: the person must sign in again, without joining again", async t => {
    const w = await world(t), { issuer, address } = w;
    await w.signIn();
    await w.join();
    const { native, seen } = await releaseDesktop(issuer);
    assert.deepEqual(await native.status(w.event, w.visit), { state: "disconnected" });
    await assert.rejects(native.community(w.event, address, w.visit));
    assert.deepEqual(seen.opened, []);
    // Same computer, new process: the host still knows the member.
    w.event.sender.emit("destroyed");
    assert.deepEqual(await w.signIn(), { state: "active", memberId: w.member });
    assert.equal(w.host.requests.filter(r => r.path.endsWith("/membership/join")).length, 1);
});

test("a window that follows read state or unread notices asks the host over the socket and hears of changes", async t => {
    const unread = { op: "unread", channel: "news", message: "msg-9" };
    for (const [follow, frame, expected] of [
        [{ reads: true }, { op: "reads" }, "reads"], [{ unread: true }, unread, { unread: [["news", "msg-9"]] }], [{}]
    ]) {
        const received = [];
        let send;
        const w = await world(t, { upgrade: (req, socket, head) => new WebSocketServer({ noServer: true }).handleUpgrade(req, socket, head, client => {
            client.on("message", data => received.push(data.toString()));
            send = text => client.send(text);
            send('{"op":"ready","epoch":"e","seq":0}');
        }) });
        await w.signIn();
        await w.join();
        const key = randomUUID();
        let notice = w.native.watchDirectory(w.event, key, w.visit, w.origin, id, follow);
        assert.equal(await notice, "refresh");
        if (frame) {
            while (!received.length) await delay(5);
            send(JSON.stringify(frame));
            while ((notice = await w.native.nextDirectoryUpdate(w.event, key)) === "refresh");
            assert.deepEqual(notice, expected);
        } else await delay(50);
        assert.deepEqual(received, frame ? [JSON.stringify({ op: frame.op })] : []);
        w.native.unwatchDirectory(w.event, key);
    }
});

test("an answered question clears an earlier outage, so a later refusal is one", async t => {
    let asked = 0;
    const w = await world(t, { service: path => path.endsWith("/redeem")
        ? [[503, {}], [200, { state: "pending" }], [403, { state: "denied" }]][asked++] : undefined });
    assert.deepEqual(await w.signIn(), { state: "failed", reason: "refused" });
    assert.equal(asked, 3);
});

test("the two minutes also cut off a question that is still open", async t => {
    const timeout = AbortSignal.timeout, cut = Promise.withResolvers();
    t.mock.method(AbortSignal, "timeout", ms => timeout.call(AbortSignal, ms === 120_000 ? 1000 : ms));
    const w = await world(t, { service: (path, res) => {
        if (!path.endsWith("/redeem")) return undefined;
        res.on("close", cut.resolve);
        return null;
    } });
    const started = performance.now();
    assert.deepEqual(await w.signIn(), { state: "failed", reason: "timeout" });
    await cut.promise;
    // The question's own limit would take five seconds.
    assert.ok(performance.now() - started < 4000);
});
