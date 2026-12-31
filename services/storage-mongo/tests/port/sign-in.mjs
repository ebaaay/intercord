// Run only under sign_in.rs, in its private fixture directory. The client is an
// ordinary desktop build with a pinned sign-in service: no lab route, port or
// certificate. publicNetwork.mjs stands in for public DNS and the public roots.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, request } from "node:https";
import { createInterface } from "node:readline";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { publicNetwork, releaseDesktop } from "../../../../apps/vencord/fixtures/publicNetwork.mjs";
import { startIdentity } from "../../../identity/src/startIdentity.mjs";
import { ephemeralTls } from "../../../identity/test/ephemeralTls.mjs";
import { browser, host as login, issuer, materials, provider, scope } from "../../../identity/test/productPeer.mjs";
import { createHostProxy, leaks } from "./hostProxy.mjs";

const { origin, community_id: id } = scope;
const domain = origin.slice(8), address = domain + "/retro", channel = "general";
// The app and the browser use the same Discord account.
const accounts = { alice: "810000000000000001", bob: "810000000000000002" };
// What Discord says about Bob beside the ID.
const bob = { id: accounts.bob, username: "bob", global_name: "Bob Ross", avatar: "0123456789abcdef".repeat(2) };
const cleanup = [];

async function start() {
    const { config, keys, ca, publicKey } = materials();
    const peer = await provider({ mock, after: run => cleanup.push(run) }, config.clientId, config.issuer,
        { extraPeople: [["bob", bob]] });
    const { communityId, name: _name, domain: _domain, origin: _origin, ...service } = config;
    const retro = { origin, domain, communityId, name: "Retro Games" };
    const chess = { origin: "https://chess.unregisteredzone", domain: "chess.unregisteredzone", communityId, name: "Chess Club" };
    // Both ask for the code first, with one community and with several.
    const one = await startIdentity({ ...service, ...retro }, keys);
    const several = await startIdentity({ ...service, destinations: [chess, retro] }, keys);
    cleanup.push(() => Promise.all([one.close(), several.close()]));
    return { peer, ca, one, several, publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url") };
}

// What a person does in the system browser after the app opened the page.
async function approve({ peer, ca, port }, actor, code, url) {
    assert.equal(url, issuer + "/pair");
    const { page, jar } = browser({ ca, port, servername: login });
    let view = await page("/pair");
    assert.ok(view.body.includes('name="handle"') && !jar.size);
    assert.equal((await page("/pair", { handle: code })).location, "/pair");
    view = await page("/pair");
    const { location } = await page("/sign-in", { nonce: view.nonce });
    for (const value of jar.values()) peer.secrets.add(value);
    assert.equal((await page(await peer.authorize(location, actor))).location, "/pair");
    for (const value of jar.values()) peer.secrets.add(value);
    assert.ok((await page("/pair")).body.includes("@" + actor));
    const review = await page("/pair", { handle: code });
    assert.ok([origin, id, "Retro Games"].every(text => review.body.includes(text)));
    assert.equal((await page("/consent", { nonce: review.nonce, action: "approve" })).status, 200);
}

async function visitor(native, account) {
    const event = { sender: new EventEmitter() };
    let visit = randomUUID();
    async function settle() {
        const signal = AbortSignal.timeout(30_000);
        for (;;) {
            const status = await native.status(event, visit);
            if (status.state !== "pending") return status;
            await delay(20, undefined, { signal });
        }
    }
    const observed = await native.observe(event, visit, account, address);
    return {
        observed,
        async signIn() {
            assert.deepEqual(await native.signIn(event, visit, origin, id), { state: "pending" });
            return settle();
        },
        async join() {
            assert.deepEqual(await native.join(event, visit, origin, id), { state: "pending" });
            return settle();
        },
        directory: () => native.community(event, address, visit),
        history: () => native.history(event, address, origin, id, channel, visit).then(page => page.messages),
        send: (text, nonce) => native.send(event, address, origin, id, channel, text, nonce, undefined, undefined, visit),
        hide: () => native.hide(event, visit),
        async back() {
            visit = randomUUID();
            const { state, memberId } = await native.observe(event, visit, account, address);
            return { state, memberId };
        },
        signOut: () => native.signOut(event, visit),
        status: () => native.status(event, visit)
    };
}

// Ask the host directly, as `authorization` if given. Returns the status only.
async function ask({ ca, port }, path, authorization, fields) {
    const body = fields && JSON.stringify(fields);
    const req = request({
        method: body ? "POST" : "GET",
        host: "127.0.0.1", port, servername: domain, ca, agent: false, path: "/v1/communities/" + id + path,
        headers: {
            host: domain, ...authorization && { authorization },
            ...body && { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
        }, signal: AbortSignal.timeout(6000)
    });
    req.end(body);
    const [response] = await once(req, "response");
    response.resume();
    return response.statusCode;
}

// One request to the sign-in service or the host, with its JSON answer.
async function call({ ca, port }, servername, path, headers, fields, method = fields ? "POST" : "GET") {
    const body = fields && JSON.stringify(fields);
    const req = request({
        method, host: "127.0.0.1", port, servername, ca, agent: false, path, signal: AbortSignal.timeout(6000),
        headers: {
            host: servername, ...headers,
            ...body && { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
        }
    });
    req.end(body);
    const [response] = await once(req, "response");
    const text = (await response.toArray()).join("");
    return { status: response.statusCode, body: text && JSON.parse(text) };
}

// What the desktop build cannot show: a changed name, a statement of an earlier
// sign-in, and the name in the directory after a resume and after a join.
async function profiles({ peer, ca, one }, host) {
    async function signIn() {
        const verifier = randomBytes(32).toString("base64url");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        const service = async (route, fields) => (await call({ ca, port: one.port }, login, "/v1/native/" + route,
            { "intercord-profile": "1" }, fields)).body;
        const started = await service("attempts", { origin, community_id: id, challenge, intent: "join" });
        await approve({ peer, ca, port: one.port }, "bob", started.pairing_handle, issuer + "/pair");
        const redeemed = await service("redeem", { request_id: started.request_id, verifier });
        assert.ok(redeemed.profile.startsWith("ipr1."));
        return redeemed;
    }
    const ask = (path, headers, fields, method) =>
        call(host, domain, "/v1/communities/" + id + path, headers, fields, method);
    const resume = ({ proof }, profile) => ask("/membership/resume", { "intercord-profile": profile }, { proof });
    async function listed({ credential }, memberId) {
        const { status, body } = await ask("/directory", { authorization: "Bearer " + credential });
        assert.equal(status, 200);
        const { username, global_name, avatar } = body.buckets.flatMap(bucket => bucket.members)
            .find(member => member.id === memberId);
        return { id: accounts.bob, username, global_name, avatar };
    }

    const first = await signIn();
    const session = await resume(first, first.profile);
    assert.equal(session.status, 200);
    assert.deepEqual(await listed(session.body, first.member_id), bob);

    // A statement from an earlier sign-in says nothing about this one.
    bob.global_name = "Bob B";
    const renamed = await signIn();
    assert.deepEqual(await listed((await resume(renamed, renamed.profile)).body, first.member_id), bob);
    const replay = await signIn();
    const replayed = await resume(replay, first.profile);
    assert.deepEqual(await listed(replayed.body, first.member_id), bob);

    // Leaving, which Alice as the owner could not, then joining again with the
    // offer of an inactive member.
    const authorization = "Bearer " + replayed.body.credential;
    assert.equal((await ask("/membership", { authorization }, undefined, "DELETE")).status, 204);
    bob.global_name = "Bob C";
    const back = await signIn();
    const { body: offer } = await resume(back, back.profile);
    assert.equal(offer.state, "inactive");
    const joined = await ask("/membership/join", { "intercord-profile": back.profile },
        { admission: offer.admission, revision: offer.revision });
    assert.equal(joined.status, 200);
    assert.deepEqual(await listed(joined.body, first.member_id), bob);
}

// The gateway answers 503 until its worker has connected.
async function ready(host) {
    const signal = AbortSignal.timeout(20_000);
    while (await ask(host, "") !== 200) await delay(100, undefined, { signal });
}

async function refused(world) {
    const { native, seen } = await releaseDesktop(issuer);
    const { lookups } = world.network;
    const before = lookups.length;
    const { observed, status } = await visitor(native, "101");
    assert.deepEqual(observed, { state: "untrusted", domain, origin, id, name: "Retro Games" });
    assert.deepEqual(await status(), { state: "disconnected" });
    assert.ok(lookups.length > before && !lookups.includes(login) && !seen.opened.length);
    // Without a pinned service the same host is unavailable.
    const unpinned = await releaseDesktop(undefined);
    assert.equal((await visitor(unpinned.native, "101")).observed.state, "unavailable");
    assert.ok(!lookups.includes(login));
}

async function members({ network, traffic, services }) {
    const { peer, ca, one, several } = services;
    // `actor` signs in on a freshly started app and keeps no earlier session.
    async function app(actor, codeFirst) {
        const { port } = codeFirst ? several : one;
        network.hosts[login].port = port;
        const { native, seen } = await releaseDesktop(issuer, (code, url) =>
            approve({ peer, ca, port }, actor, code, url));
        const person = await visitor(native, accounts[actor]);
        assert.deepEqual(person.observed, { state: "ready", domain, origin, id, name: "Retro Games", direct: true, issuer, invites: true,
            aliases: [address, domain], communityIcon: { version: 1, hash: null, change: false } });
        const status = await person.signIn();
        assert.deepEqual(seen.opened, [issuer + "/pair"]);
        return { ...person, first: status };
    }
    async function join(person) {
        assert.equal(person.first.state, "inactive");
        const { memberId } = person.first;
        assert.deepEqual(await person.join(), { state: "active", memberId });
        const directory = await person.directory();
        assert.ok(directory.memberId === memberId && directory.canSend === true);
        return memberId;
    }

    const alice = await app("alice", false), aliceId = await join(alice);
    const bob = await app("bob", true), bobId = await join(bob);
    assert.notEqual(aliceId, bobId);

    const nonce = randomUUID();
    const sent = [await alice.send("Hello from Alice", nonce), await bob.send("Hello from Bob", nonce)];
    assert.deepEqual(sent.map(message => message.authorId), [aliceId, bobId]);
    assert.deepEqual(await alice.send("Hello from Alice", nonce), sent[0]);
    assert.deepEqual(await alice.history(), sent);
    assert.deepEqual(await bob.history(), sent);

    assert.equal(await alice.signOut(), true);
    assert.deepEqual(await alice.status(), { state: "disconnected" });
    await assert.rejects(alice.history());
    // Ask the host itself whether Alice's old bearer still works.
    const answers = await Promise.all([...traffic.credentials].map(async authorization =>
        [authorization === traffic.ended, await ask(network.hosts[domain], "/channels", authorization)]));
    assert.deepEqual(answers.sort(), [[false, 200], [true, 401]]);
    sent.push(await bob.send("Bob is still here", randomUUID()));

    // A new app process has no session. Signing in again needs no second join.
    const again = await app("alice", true);
    assert.deepEqual(again.first, { state: "active", memberId: aliceId });
    assert.equal((await again.directory()).memberId, aliceId);
    assert.deepEqual(await again.history(), sent);

    await renewal(app, traffic, network.hosts[domain]);
    await profiles(services, network.hosts[domain]);

    // The host never sees a Discord code, token, verifier or browser cookie.
    assert.ok(peer.secrets.size > 0 && !leaks(traffic.received, peer.secrets));
    assert.ok(!traffic.received.some(text => /^(?:cookie|x-fixture-.*)$/i.test(text)));
    assert.equal(network.lookups.length, network.connections.length);
}

// Renewal is due after nine to ten minutes. Bring only that timer forward. The
// host's clocks are the real ones.
async function renewal(app, traffic, host) {
    const { setTimeout: wait } = globalThis;
    const timers = mock.method(globalThis, "setTimeout", (run, ms, ...args) =>
        wait(run, ms > 540_000 && ms <= 600_000 ? 300 : ms, ...args));
    const known = new Set(traffic.credentials);
    const bob = await app("bob", false);
    timers.mock.restore();
    await bob.directory();
    // Back at a Discord server while the renewal falls due.
    await bob.hide();
    const [first] = [...traffic.credentials].filter(bearer => !known.has(bearer));
    const signal = AbortSignal.timeout(10_000);
    let second;
    const path = "/v1/communities/" + id + "/membership/session/renew";
    while (!traffic.received.includes(path)) await delay(50, undefined, { signal });
    assert.deepEqual(await bob.back(), { state: "active", memberId: bob.first.memberId });
    await bob.directory();
    while (!second) {
        await delay(50, undefined, { signal });
        assert.ok((await bob.history()).length);
        [second] = [...traffic.credentials].filter(bearer => !known.has(bearer) && bearer !== first);
    }
    // One request, which holds the next bearer's digest and not the bearer.
    const digest = createHash("sha256").update(second.slice("Bearer ".length)).digest("hex");
    assert.equal(traffic.received.filter(text => text === path).length, 1);
    assert.equal(traffic.received.filter(text => text === JSON.stringify({ next: digest })).length, 1);

    // The old one still works for a moment, and repeating its request changes nothing.
    assert.equal(await ask(host, "/channels", first), 200);
    assert.equal(await ask(host, "/membership/session/renew", first, { next: digest }), 200);
    assert.equal((await bob.status()).state, "active");
    // A second party with the old bearer ends the sign-in for both.
    const theirs = createHash("sha256").update("theirs").digest("hex");
    assert.equal(await ask(host, "/membership/session/renew", first, { next: theirs }), 401);
    for (const bearer of [first, second]) assert.equal(await ask(host, "/channels", bearer), 401);
    await assert.rejects(bob.directory());
    assert.deepEqual(await bob.status(), { state: "disconnected" });
}

async function run() {
    assert.equal(process.env.HOME, process.cwd());
    const lines = createInterface({ input: process.stdin, terminal: false });
    const commands = lines[Symbol.asyncIterator]();
    const tls = ephemeralTls(domain);
    const traffic = createHostProxy(domain);
    const server = createServer(tls, traffic.handler);
    try {
        const services = await start();
        const options = { flag: "wx", mode: 0o400 };
        await writeFile("public", services.publicKey, options);
        await writeFile("admission", randomBytes(32), options);
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const network = publicNetwork(mock, {
            [domain]: { ca: tls.ca, port: server.address().port }, [login]: { ca: services.ca, port: services.one.port }
        });
        const world = { network, traffic, services };
        process.stdout.write("issuer\n");
        for (const phase of ["refused", "members"]) {
            const { value } = await commands.next();
            const match = /^(refused|members) ([1-9]\d{0,4})$/.exec(value);
            assert.equal(match?.[1], phase);
            traffic.backend = Number(match[2]);
            await ready(network.hosts[domain]);
            process.stdout.write("discovery\n");
            if (phase === "refused") await refused(world);
            else await members(world);
            traffic.backend = undefined;
            process.stdout.write(phase + "\n");
        }
        assert.equal((await commands.next()).value, "stop");
    } finally {
        lines.close();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
        for (const close of cleanup.reverse()) await close();
    }
}

// Rust reports only the expected phase. Never print exceptions, assertions,
// HTTP bodies, process output or private credentials.
run().then(() => process.exit(0), () => process.exit(1));
