// Acceptance only. Never mounted by the service. This runs the product's
// Discord sign-in for the desktop test. Only discord.com is simulated.
// startIdentity refuses .test names, while the desktop lab accepts no others,
// so a loopback listener with the same TLS policy mounts its handler here.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { mock } from "node:test";

import { createDiscordIdentity } from "../../src/discordIdentity.mjs";
import { ephemeralTls } from "../../test/ephemeralTls.mjs";
import { browser, callback, discord, provider, recordRequest } from "../../test/productPeer.mjs";

const clientId = "111222333444555666";
const beginCookie = "__Host-IntercordBegin";
const identityCookie = "__Host-IntercordIdentity";
const labDestination = Object.freeze({
    name: "Retro Games", domain: "intercord.test",
    origin: "https://intercord.test", communityId: "0194ad36-298f-7b7a-aee5-a860e50fef23"
});

// `keys` keeps the same members when the fixture starts again.
export async function startDiscordIssuer({ received, discordRequests, bobId, usernames, extraPeople, neighbours = [],
    host = "id.intercord.test", destination = labDestination, keys } = {}) {
    const issuer = "https://" + host;
    const cleanup = [];
    const peer = await provider({ mock, after: run => cleanup.push(run) }, clientId, issuer, { received: discordRequests, bobId, usernames, extraPeople });
    const app = createDiscordIdentity({
        issuer, destinations: [destination, ...neighbours], clientId, clock: Date.now,
        signingSeed: randomBytes(32), memberKey: randomBytes(32), sessionKey: randomBytes(32), ...keys
    });
    const { ca, cert, key } = ephemeralTls(host);
    const server = createServer({
        cert, key, minVersion: "TLSv1.3", maxVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"],
        maxHeaderSize: 16_384, requestTimeout: 15_000
    }, (req, res) => {
        recordRequest(received, req);
        app.handler(req, res).catch(() => res.destroy());
    });
    server.maxConnections = 16;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = server.address().port;
    // The cookies a browser held and the states, codes, verifiers and tokens
    // that Discord saw. None of them may reach the community host.
    const secrets = peer.secrets;

    // One browser with its own cookies, like a member's own computer.
    function visitor() {
        const { page, jar } = browser({ ca, port, servername: host });
        async function visit(...request) {
            const result = await page(...request);
            for (const value of jar.values()) secrets.add(value);
            return result;
        }
        async function start(code) {
            const blank = await visit("/pair");
            assert.ok(blank.status === 200 && blank.body.includes('name="handle"') && !blank.nonce && !blank.headers["set-cookie"]);
            assert.equal((await visit("/pair", { handle: code })).status, 303);
            const first = await visit("/pair");
            assert.ok(first.status === 200 && first.nonce && first.body.includes('action="/sign-in"') &&
                !first.body.includes('name="handle"') && !jar.has(identityCookie));
            const { status, location } = await visit("/sign-in", { nonce: first.nonce });
            assert.equal(status, 303);
            return location;
        }
        async function fails(path, cookie) {
            const result = await visit(path, null, cookie ? { cookie } : {});
            assert.ok(result.status === 303 && result.location === "/failed" && !result.body && !result.headers["set-cookie"]);
        }
        return { visit, start, fails, jar };
    }

    async function pair(handle, actor, target = destination) {
        const member = visitor(), other = visitor();
        const before = { ...peer.stats };
        const spent = () => ({
            grant: peer.stats.grant - before.grant, profile: peer.stats.profile - before.profile,
            rejected: peer.stats.rejected - before.rejected
        });

        // Cancelling at Discord signs nobody in and leaves the app waiting.
        const cancelled = await peer.authorize(await member.start(handle), actor, "cancel");
        await member.fails(cancelled);
        assert.deepEqual(spent(), { grant: 0, profile: 0, rejected: 0 });

        // Another browser with its own pending sign-in cannot use this callback.
        const path = await peer.authorize(await member.start(handle), actor);
        const pending = new URL(await other.start(handle)).searchParams.get("state");
        secrets.add(pending);
        await other.fails(path);
        assert.deepEqual(spent(), { grant: 0, profile: 0, rejected: 0 });

        const started = beginCookie + "=" + member.jar.get(beginCookie);
        const signedIn = await member.visit(path);
        assert.ok(signedIn.status === 303 && signedIn.location === "/pair" && !signedIn.body);
        assert.ok(member.jar.has(identityCookie) && !member.jar.has(beginCookie));
        assert.deepEqual(spent(), { grant: 1, profile: 1, rejected: 0 });

        // The state works once, whichever cookie comes with it.
        await member.fails(path);
        await member.fails(path, started);
        assert.deepEqual(spent(), { grant: 1, profile: 1, rejected: 0 });
        // A used code behind a fresh state reaches Discord, which refuses it.
        const code = new URLSearchParams(path.slice(callback.length + 1)).get("code");
        await other.fails(callback + "?" + new URLSearchParams({ code, iss: discord, state: pending }));
        assert.ok(!other.jar.has(identityCookie));
        assert.deepEqual(spent(), { grant: 2, profile: 1, rejected: 1 });

        const name = "@" + (usernames?.[actor] ?? actor);
        const account = await member.visit("/pair");
        assert.ok(account.status === 200 && account.body.includes(name) && account.body.includes('name="handle"'));
        const review = await member.visit("/pair", { handle });
        assert.ok(review.status === 200 && review.nonce && review.body.includes(name) &&
            [target.name, target.origin, target.communityId].every(text => review.body.includes(text)));
        const approved = await member.visit("/consent", { nonce: review.nonce, action: "approve" });
        assert.ok(approved.status === 200 && approved.body.includes("Last step: go back to Discord"));
    }

    async function close() {
        app.dispose();
        // A late token revocation must not outlive the simulated Discord.
        await app.settled;
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
        for (const run of cleanup) await run();
        mock.restoreAll();
    }

    return Object.freeze({ ca, port, publicKey: app.publicKey, secrets, pair, close });
}
