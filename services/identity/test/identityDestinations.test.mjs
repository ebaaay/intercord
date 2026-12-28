import assert from "node:assert/strict";
import { randomBytes, verify } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { test } from "node:test";

import { browsersPerCode } from "../src/discordIdentity.mjs";
import { createIntercordIssuer } from "../src/intercordIssuer.mjs";
import { configLimit, startIdentity } from "../src/startIdentity.mjs";
import { ephemeralTls } from "./ephemeralTls.mjs";
import { browser, callback, challenge, discord, host, issuer, local, materials, provider, random, scope } from "./productPeer.mjs";

const beginCookie = "__Host-IntercordBegin";
const identityCookie = "__Host-IntercordIdentity";
const reviewCookie = "__Host-IntercordReview";
const aliceId = "810000000000000001";
const retro = { origin: scope.origin, domain: "games.unregisteredzone", communityId: scope.community_id, name: "Retro & Friends" };
const chess = {
    origin: "https://chess.unregisteredzone", domain: "chess.unregisteredzone",
    communityId: "0194ad36-298f-7b7a-aee5-a860e50fef99", name: "Chess Club"
};
// Printed by the single-destination service at bf1a95e, before it accepted a
// list, for this member key and the retro destination. A change here gives
// every existing member a new ID and locks them out of their host.
const memberKey = () => Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const recorded = {
    alice: "m_0qung-EReGMDEEZyt6t4x3f2QjTEWznh-yqeUOByFAo",
    bob: "m_c87sBHJTO2B8d-hiloQe6ShF7jP3RTWz8CgeL_jZp_0"
};

// The shared materials describe one destination in the original layout.
function listed(...destinations) {
    const { config, ...rest } = materials();
    const { origin, domain, communityId, name, ...service } = config;
    return { ...rest, config: { ...service, destinations }, single: { origin, domain, communityId, name } };
}

async function run(t, { ca, config, keys, publicKey }) {
    const peer = await provider(t, config.clientId);
    keys.memberKey = memberKey();
    const app = await startIdentity(config, keys);
    t.after(app.close);
    const client = { ca, port: app.port };
    const native = (route, fields) => local(client, "/v1/native/" + route, { "content-type": "application/json" }, JSON.stringify(fields));
    const target = ({ origin, communityId }) => ({ origin, community_id: communityId });
    const attempt = (fields, verifier = random()) => native("attempts", { ...fields, challenge: challenge(verifier), intent: "join" });

    async function begin(destination) {
        const verifier = random();
        const result = await attempt(target(destination), verifier);
        assert.equal(result.status, 200);
        const { request_id, pairing_handle: handle } = JSON.parse(result.body);
        return { handle, request_id, verifier, redeem: () => native("redeem", { request_id, verifier }) };
    }

    // The code comes first and Discord second, also with a single destination.
    async function enter(b, handle) {
        const blank = await b.page("/pair");
        assert.ok(blank.status === 200 && blank.body.includes('name="handle"') && !b.jar.has(beginCookie));
        const chosen = await b.page("/pair", { handle });
        assert.ok(chosen.status === 303 && chosen.location === "/pair" && b.jar.has(beginCookie));
        return b.page("/pair");
    }
    async function prompt(handle, actor) {
        const b = browser(client);
        const first = await enter(b, handle);
        const redirect = await b.page("/sign-in", { nonce: first.nonce });
        assert.equal(redirect.status, 303);
        return { ...b, first, location: redirect.location, path: await peer.authorize(redirect.location, actor) };
    }
    async function login(handle, actor) {
        const b = await prompt(handle, actor);
        const result = await b.page(b.path);
        assert.ok(result.location === "/pair" && b.jar.has(identityCookie));
        return b;
    }
    async function finish(b, a) {
        const review = await b.page("/pair", { handle: a.handle });
        assert.equal(review.status, 200);
        assert.equal((await b.page("/consent", { nonce: review.nonce, action: "approve" })).status, 200);
        const redeemed = await a.redeem();
        assert.equal(redeemed.status, 200);
        const result = JSON.parse(redeemed.body);
        return { review, result, claims: JSON.parse(Buffer.from(result.proof.split(".")[1], "base64url")) };
    }
    return { client, peer, publicKey, native, target, attempt, begin, enter, prompt, login, finish };
}

// What a gateway checks before it trusts a proof, for the host it serves.
function accepts(destination, proof, publicKey) {
    const [prefix, payload, signature] = proof.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    return verify(null, Buffer.from(prefix + "." + payload), publicKey, Buffer.from(signature, "base64url")) &&
        claims.iss === issuer && claims.aud === destination.origin && claims.community_id === destination.communityId;
}

test("destinations: the original single-destination configuration keeps every member ID", async t => {
    const s = await run(t, materials());
    for (const actor of ["alice", "bob"]) {
        const a = await s.begin(retro);
        const { result } = await s.finish(await s.login(a.handle, actor), a);
        assert.equal(result.member_id, recorded[actor]);
    }
});

test("destinations: moving a destination into a list keeps its member IDs, wherever it is listed", async t => {
    for (const list of [[retro], [chess, retro]]) {
        await t.test(list.length + " listed", async t => {
            const s = await run(t, listed(...list));
            for (const actor of ["alice", "bob"]) {
                const a = await s.begin(retro);
                const { result } = await s.finish(await s.login(a.handle, actor), a);
                assert.equal(result.member_id, recorded[actor]);
            }
        });
    }
});

test("destinations: one Discord account gets unrelated member IDs, and every page names one destination", async t => {
    const s = await run(t, listed(retro, chess));
    const names = new Map([[retro, "Retro &amp; Friends"], [chess, "Chess Club"]]);
    const seen = [];
    for (const [mine, other] of [[retro, chess], [chess, retro]]) {
        const a = await s.begin(mine);
        const b = await s.prompt(a.handle, "alice");
        const facts = [names.get(mine), mine.origin, mine.domain, mine.communityId];
        const named = page => assert.ok(facts.every(fact => page.body.includes(fact)) &&
            ![names.get(other), other.origin, other.communityId].some(fact => page.body.includes(fact)));
        named(b.first);
        const entered = "A code was already entered in this browser. If you did not enter it, ";
        assert.ok(b.first.body.includes(entered + "cancel.") && b.first.body.includes(">Cancel</button>"));
        // Discord learns the ID service and nothing about the community.
        assert.ok(![retro, chess].some(d => [d.origin, d.domain, d.communityId, a.handle]
            .some(fact => decodeURIComponent(b.location).includes(fact))));
        assert.equal((await b.page(b.path)).location, "/pair");
        const account = await b.page("/pair");
        named(account);
        assert.ok(account.body.includes(entered + "sign out of Intercord ID.") && account.body.includes(">Sign out of Intercord ID</button>"));
        assert.ok(account.body.includes("To join another one, sign out first."));
        // The person already entered this code, so they only confirm it.
        assert.ok(account.body.includes("@alice") && account.body.includes('type="hidden" name="handle" value="' + a.handle + '"'));
        const { review, result, claims } = await s.finish(b, a);
        named(review);
        assert.ok(review.body.includes("Approve sign-in"));
        assert.ok(result.origin === mine.origin && result.community_id === mine.communityId);
        assert.ok(claims.sub === result.member_id && claims.discord_id === aliceId);
        assert.ok(accepts(mine, result.proof, s.publicKey) && !accepts(other, result.proof, s.publicKey));
        assert.ok(!JSON.stringify([result, claims]).includes(other.origin) && !JSON.stringify([result, claims]).includes(other.communityId));
        const spent = await b.page("/pair");
        assert.ok(!spent.body.includes(a.handle) && !spent.body.includes(entered) && spent.body.includes("from your own device"));
        seen.push(result.member_id);
    }
    assert.equal(seen[0], recorded.alice);
    assert.notEqual(seen[0], seen[1]);
});

test("destinations: a pairing code, session, approval or redemption is refused for the other destination", async t => {
    const s = await run(t, listed(retro, chess));
    const [a, b] = [await s.begin(retro), await s.begin(chess)];
    const [alice, bob] = await Promise.all([s.login(a.handle, "alice"), s.login(b.handle, "bob")]);

    assert.equal((await alice.page("/pair", { handle: b.handle })).status, 403);
    assert.equal((await bob.page("/pair", { handle: a.handle })).status, 403);
    const mine = await alice.page("/pair", { handle: a.handle });
    const theirs = await bob.page("/pair", { handle: b.handle });
    assert.ok(mine.status === 200 && theirs.status === 200, "A crossed code must not spend the attempt");

    const jar = (identity, review) => ({
        cookie: identityCookie + "=" + identity.jar.get(identityCookie) + "; " + reviewCookie + "=" + review.jar.get(reviewCookie)
    });
    for (const [session, review, nonce] of [
        [alice, bob, theirs.nonce], [bob, alice, mine.nonce], [alice, bob, mine.nonce], [alice, alice, theirs.nonce]
    ]) {
        assert.equal((await alice.page("/consent", { nonce, action: "approve" }, jar(session, review))).status, 403);
    }
    for (const x of [a, b]) assert.equal((await x.redeem()).body, '{"state":"pending"}');

    assert.equal((await alice.page("/consent", { nonce: mine.nonce, action: "approve" })).status, 200);
    assert.equal((await bob.page("/consent", { nonce: theirs.nonce, action: "approve" })).status, 200);
    const results = [JSON.parse((await a.redeem()).body), JSON.parse((await b.redeem()).body)];
    assert.ok(accepts(retro, results[0].proof, s.publicKey) && !accepts(chess, results[0].proof, s.publicKey));
    assert.ok(accepts(chess, results[1].proof, s.publicKey) && !accepts(retro, results[1].proof, s.publicKey));

    const [c, d] = [await s.begin(retro), await s.begin(chess)];
    assert.equal((await s.native("redeem", { request_id: c.request_id, verifier: d.verifier })).status, 403);
    assert.equal((await s.native("cancel", { request_id: d.request_id, verifier: c.verifier })).status, 403);
    for (const x of [c, d]) assert.equal((await x.redeem()).body, '{"state":"pending"}');
});

test("destinations: an OAuth state or code from one destination cannot finish the other's sign-in", async t => {
    const s = await run(t, listed(retro, chess));
    const [a, b] = [await s.begin(retro), await s.begin(chess)];
    const [alice, bob] = [await s.prompt(a.handle, "alice"), await s.prompt(b.handle, "bob")];
    const failed = async (member, path) => {
        assert.equal((await member.page(path)).location, "/failed");
        assert.ok(!member.jar.has(identityCookie));
    };
    await failed(bob, alice.path);
    await failed(alice, bob.path);
    assert.equal(s.peer.stats.grant, 0);

    const query = path => new URLSearchParams(path.slice(callback.length + 1));
    const mixed = new URLSearchParams({ code: query(alice.path).get("code"), iss: discord, state: query(bob.path).get("state") });
    await failed(bob, callback + "?" + mixed);
    assert.ok(s.peer.stats.grant === 1 && s.peer.stats.rejected === 1 && s.peer.stats.profile === 0);

    // Switching communities in one browser abandons the first sign-in.
    const c = await s.begin(retro);
    const old = await s.prompt(c.handle, "alice");
    assert.equal((await old.page("/pair", { handle: b.handle })).location, "/pair");
    const page = await old.page("/pair");
    assert.ok(page.body.includes(chess.origin) && !page.body.includes(retro.origin));
    await failed(old, old.path);
    assert.equal(s.peer.stats.grant, 1);
});

test("destinations: switching communities ends the first sign-in, even with its old cookie or a running exchange", { timeout: 10_000 }, async t => {
    const s = await run(t, listed(retro, chess));
    const [a, b] = [await s.begin(retro), await s.begin(chess)];
    const member = browser(s.client);
    const first = await s.enter(member, a.handle);
    const old = { cookie: beginCookie + "=" + member.jar.get(beginCookie) };
    assert.equal((await member.page("/pair", { handle: b.handle })).status, 303);
    assert.ok(!(await member.page("/pair", undefined, old)).body.includes(retro.origin));
    assert.equal((await member.page("/sign-in", { nonce: first.nonce }, old)).status, 403);

    s.peer.control.mode = "hold";
    const other = await s.prompt(a.handle, "alice");
    const exchange = other.page(other.path);
    await s.peer.waiting.promise;
    assert.equal((await other.page("/pair", { handle: b.handle })).status, 303);
    s.peer.hold.resolve();
    assert.equal((await exchange).location, "/failed");
    assert.ok(!other.jar.has(identityCookie) && (await other.page("/pair")).body.includes(chess.origin));
    assert.equal((await a.redeem()).body, '{"state":"pending"}');
});

test("destinations: one pairing code allows five Discord exchanges, and none once it is cancelled", async t => {
    const s = await run(t, listed(retro, chess));
    const [a, b, c] = [await s.begin(retro), await s.begin(retro), await s.begin(chess)];
    const members = [];
    for (let i = 0; i < 8; i++) members.push(await s.prompt(a.handle, "alice"));
    // Together, so that a count taken after a request would let more through.
    const results = await Promise.all(members.map(member => member.page(member.path)));
    assert.equal(results.filter(result => result.location === "/pair").length, 5);
    assert.equal(results.filter(result => result.location === "/failed").length, 3);
    const late = await s.prompt(a.handle, "alice");
    assert.equal((await late.page(late.path)).location, "/failed");
    assert.ok(!late.jar.has(identityCookie) && s.peer.stats.grant === 5 && s.peer.stats.profile === 5);

    const cancelled = await s.prompt(b.handle, "alice");
    assert.equal((await s.native("cancel", { request_id: b.request_id, verifier: b.verifier })).status, 200);
    assert.equal((await cancelled.page(cancelled.path)).location, "/failed");
    assert.equal(s.peer.stats.grant, 5);

    // The code still completes for its person, and other codes are unaffected.
    const signedIn = members[results.findIndex(result => result.location === "/pair")];
    assert.equal((await s.finish(signedIn, a)).result.origin, retro.origin);
    assert.equal((await s.finish(await s.login(c.handle, "bob"), c)).result.origin, chess.origin);
    assert.equal(s.peer.stats.grant, 6);
});

test("destinations: a sign-in cancelled at Discord counts towards the five returns of its code", async t => {
    const s = await run(t, listed(retro, chess));
    const a = await s.begin(retro);
    for (let i = 0; i < 5; i++) {
        const member = await s.prompt(a.handle, "alice");
        assert.equal((await member.page(member.path.replace(/code=[^&]+/, "error=access_denied"))).location, "/failed");
    }
    const sixth = await s.prompt(a.handle, "alice");
    assert.equal((await sixth.page(sixth.path)).location, "/failed");
    assert.ok(!sixth.jar.has(identityCookie) && s.peer.stats.grant === 0);
    assert.ok((await sixth.page("/failed")).body.includes("start again in the app"));
    // A new code from the app works.
    await s.login((await s.begin(retro)).handle, "alice");
});

test("destinations: an unknown destination is refused before Discord and the list stays private", async t => {
    const s = await run(t, listed(retro, chess));
    const quiet = result => assert.ok(![retro, chess].some(d => [d.origin, d.domain, d.communityId, "Retro", "Chess"]
        .some(fact => (result.body + JSON.stringify(result.headers)).includes(fact))));
    const unknown = { origin: "https://other.unregisteredzone", community_id: retro.communityId };
    const malformed = await s.attempt({ origin: "nonsense", community_id: "nonsense" });
    for (const fields of [
        unknown, { ...s.target(retro), community_id: "0194ad36-298f-7b7a-aee5-a860e50fef00" },
        { origin: retro.origin, community_id: chess.communityId }, { origin: chess.origin, community_id: retro.communityId },
        { origin: retro.origin + "/", community_id: retro.communityId }, { origin: [retro.origin], community_id: retro.communityId }
    ]) {
        const result = await s.attempt(fields);
        assert.deepEqual([result.status, result.body], [403, malformed.body]);
        quiet(result);
    }

    const b = browser(s.client);
    const blank = await b.page("/pair");
    assert.ok(blank.status === 200 && !blank.body.includes("/sign-in") && !b.jar.size);
    quiet(blank);
    const code = (await s.begin(retro)).handle;
    for (const [fields, extra] of [
        [{ handle: random() }], [{ handle: code, origin: retro.origin }], [{ handle: code }, { origin: retro.origin }],
        [{ handle: code }, { "content-type": "text/plain" }]
    ]) {
        const result = await b.page("/pair", fields, extra);
        assert.ok(result.status === 403 && !b.jar.size);
        quiet(result);
    }
    assert.equal((await b.page("/sign-in", { nonce: random() })).status, 403);
    assert.deepEqual(s.peer.stats, { authorize: 0, grant: 0, profile: 0, rejected: 0, aborted: 0 });
});

test("destinations: a full destination leaves the other's attempts and browser sessions alone", { timeout: 30_000 }, async t => {
    const s = await run(t, listed(retro, chess));
    const batches = async (count, work) => {
        const results = [];
        while (results.length < count) {
            results.push(...await Promise.all(Array.from({ length: Math.min(16, count - results.length) }, work)));
        }
        return results;
    };
    const first = await s.begin(retro);
    const last = (await batches(63, () => s.begin(retro))).at(-1);
    assert.equal((await s.attempt(s.target(retro))).status, 503);
    const other = await s.begin(chess);

    // One code in many browsers takes no room from the other codes, and only its
    // latest eight browsers can go on.
    const same = await batches(100, async () => {
        const b = browser(s.client);
        assert.equal((await b.page("/pair", { handle: first.handle })).status, 303);
        return b;
    });
    const usable = await batches(same.length, async () => (await same.pop().page("/pair")).nonce !== undefined);
    assert.equal(usable.filter(Boolean).length, browsersPerCode);
    await s.finish(await s.login(last.handle, "bob"), last);
    const { result } = await s.finish(await s.login(other.handle, "alice"), other);
    assert.equal(result.origin, chess.origin);
});

test("destinations: opening the page takes no room, so sign-in still works after 1,000 visitors", { timeout: 60_000 }, async t => {
    for (const [name, materialsOf] of [["one community", materials], ["several communities", () => listed(retro, chess)]]) {
        await t.test(name, async t => {
            const s = await run(t, materialsOf());
            let answers = [];
            for (let i = 0; i < 1000; i += 20) {
                answers = answers.concat(await Promise.all(Array.from({ length: 20 }, async (_, n) => {
                    const b = browser(s.client);
                    // Also with a code that nobody has, and with a cookie that nobody gave out.
                    if (n % 4 === 1) assert.equal((await b.page("/pair", { handle: random() })).status, 403);
                    if (n % 4 === 2) b.jar.set(beginCookie, random());
                    const { status, headers } = await b.page("/pair");
                    return status === 200 && !headers["set-cookie"];
                })));
            }
            assert.ok(answers.length === 1000 && answers.every(Boolean));
            const a = await s.begin(retro);
            assert.equal((await s.finish(await s.login(a.handle, "alice"), a)).result.member_id, recorded.alice);
        });
    }
});

test("destinations: codes that were cancelled leave no browser session behind", async t => {
    const s = await run(t, materials());
    // More than there is room for codes, one after the other.
    let member;
    for (let i = 0; i < 70; i++) {
        const a = await s.begin(retro);
        member = browser(s.client);
        assert.equal((await member.page("/pair", { handle: a.handle })).status, 303);
        assert.equal((await s.native("cancel", { request_id: a.request_id, verifier: a.verifier })).status, 200);
    }
    const a = await s.begin(retro);
    const alice = await s.login(a.handle, "alice");
    assert.ok(!(await member.page("/pair")).nonce);
    await s.finish(alice, a);
});

test("destinations: the core refuses a session that names no destination, or another one", async t => {
    const sessions = new Map();
    const app = createIntercordIssuer({
        issuer, destinations: [retro, chess], signingSeed: randomBytes(32), memberKey: memberKey(), now: Date.now,
        verifySession: value => sessions.get(value)
    });
    const { ca, cert, key } = ephemeralTls(host);
    const server = createServer({ cert, key }, app.handler);
    t.after(async () => {
        app.dispose();
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const client = { ca, port: server.address().port };
    const started = await local(client, "/v1/native/attempts", { "content-type": "application/json" }, JSON.stringify({
        origin: retro.origin, community_id: retro.communityId, challenge: challenge(random()), intent: "join"
    }));
    const handle = JSON.parse(started.body).pairing_handle;
    const [mine, other] = app.destinations;
    assert.ok(app.locate(handle) === mine && app.locate(random()) === undefined);
    for (const [destination, status] of [[undefined, 403], [{ ...retro }, 403], [other, 403], [mine, 200]]) {
        const b = browser(client), value = random();
        sessions.set(value, { subject: aliceId, displayName: "Alice", signal: AbortSignal.timeout(60_000), destination });
        b.jar.set(identityCookie, value);
        assert.equal((await b.page("/pair", { handle })).status, status);
    }
});

test("destinations: the longest valid list fits the size limit of identity.json", async () => {
    const { config, keys } = listed();
    // Limits: 16 entries, 253-character hosts and 100 characters of four bytes.
    const destinations = Array.from({ length: 16 }, (_, i) => {
        const domain = ("a".repeat(63) + ".").repeat(3) + String(i).padStart(44, "a") + ".unregisteredzone";
        assert.equal(domain.length, 253);
        return { origin: "https://" + domain, domain, communityId: retro.communityId, name: "\u{1f3ae}".repeat(100) };
    });
    const longest = { ...config, clientId: "18446744073709551615", port: 65_535, proofFormat: "icp2", destinations };
    (await startIdentity({ ...longest, port: 0 }, keys)).close();
    // Leave room for the longest possible issuer as well.
    const size = Buffer.byteLength(JSON.stringify(longest) + "\n") + 261 - issuer.length;
    assert.ok(size > 4096 && size <= configLimit);
});

test("destinations: startup accepts only a short, distinct and public reviewed list", async () => {
    const { config, keys, single } = listed(retro, chess);
    // Close at once. A server accepted by mistake would keep the run alive.
    const start = async change => (await startIdentity({ ...config, ...change }, { ...keys })).close();
    const many = count => Array.from({ length: count }, (_, i) => ({
        ...retro, origin: "https://h" + i + ".unregisteredzone", domain: "h" + i + ".unregisteredzone"
    }));
    for (const destinations of [
        many(16),
        [retro, { ...retro, communityId: chess.communityId }],
        [retro, { ...retro, origin: chess.origin, domain: chess.domain }]
    ]) await start({ destinations });
    const { name, ...unnamed } = chess;
    const sparse = [retro];
    sparse[2] = chess;
    // The report is the whole line an operator sees, so compare all of it.
    const rejects = (change, place) => assert.rejects(start(change), {
        message: "Identity startup rejected", report: "identity.json rejected: " + place
    });
    for (const [field, ...changes] of [
        ["origin", ...["http://chess.unregisteredzone", chess.origin + "/", chess.origin + ":8443", "https://10.0.0.1", "https://chess.test",
            "https://chess.internal", "https://Chess.unregisteredzone", issuer].map(origin => ({ origin }))],
        ["domain", { domain: issuer.slice(8) }, { domain: "chess.local" }, { domain: retro.domain }],
        ["communityId", { communityId: "chess" }, { communityId: chess.communityId.toUpperCase() }, retro,
            { ...retro, name: "Again" }, { ...retro, domain: "other.unregisteredzone" }],
        ["name", { name: " Chess" }, { name: "" }, { name: "\u202eChess" }, { name: undefined }],
        ["keys", { clientSecret: "unsupported" }]
    ]) for (const change of changes) await rejects({ destinations: [retro, { ...chess, ...change }] }, "entry 2, " + field);
    const last = many(16);
    last[15].communityId = "wrong";
    await rejects({ destinations: last }, "entry 16, communityId");
    await rejects({ destinations: [retro, unnamed] }, "entry 2, name");
    for (const entry of [null, [chess]]) await rejects({ destinations: [retro, entry] }, "entry 2, keys");
    await rejects({ destinations: sparse }, "entry 2, keys");
    for (const destinations of [[], many(17), { 0: retro, length: 1 }, retro, null, undefined]) await rejects({ destinations }, "destinations");
    // Both layouts at once would leave it unclear which was reviewed.
    await rejects(single, "keys");
    await rejects({ origin: retro.origin }, "keys");
    for (const [field, value] of Object.entries({
        mode: "fixture", issuer: "https://id.test", clientId: "0", port: 443, proofFormat: "icp3",
        tlsSha256: "0".repeat(64), publicKeySha256: "0".repeat(64)
    })) await rejects({ [field]: value }, field);
    // A Unix socket can take the place of the port, but not stand next to it.
    const { port, ...portless } = config;
    for (const socket of ["", "web.sock", "/web.sock", "/run/x/../web.sock", "/run/x//web.sock", "/" + "a".repeat(60) + "/" + "b".repeat(60), 4443]) {
        await assert.rejects(startIdentity({ ...portless, socket }, { ...keys }).then(app => app.close()), { report: "identity.json rejected: socket" });
    }
    await rejects({ socket: "/run/x/web.sock" }, "keys");
    // The original layout has no entries to count.
    const { destinations: _, ...flat } = { ...config, ...single };
    for (const [field, value] of Object.entries({ origin: issuer, domain: "chess.local", communityId: "chess", name: "" })) {
        await assert.rejects(startIdentity({ ...flat, [field]: value }, { ...keys }).then(app => app.close()),
            { report: "identity.json rejected: " + field });
    }
    // Private files are not part of identity.json, so nothing is reported.
    await assert.rejects(startIdentity(config, { ...keys, sessionKey: keys.memberKey }).then(app => app.close()),
        error => error.message === "Identity startup rejected" && error.report === undefined);

    const core = { issuer, signingSeed: randomBytes(32), memberKey: memberKey(), now: Date.now, verifySession: () => undefined };
    for (const change of [{}, { destination: retro, destinations: [retro] }, { destinations: retro }, { destinations: many(17) }]) {
        assert.throws(() => createIntercordIssuer({ ...core, ...change }), /Invalid issuer configuration/);
    }
});
