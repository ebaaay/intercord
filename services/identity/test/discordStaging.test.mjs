import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Server } from "node:net";
import test from "node:test";

import { createNativeHandoff } from "../src/nativeHandoff.mjs";

const issuer = "https://discord.com";
const tokenUrl = issuer + "/api/oauth2/token";
const profileUrl = issuer + "/api/v10/users/@me";
const destination = { origin: "https://chat.example", communityId: "retro" };
const grant = {
    token_type: "Bearer", scope: "identify", expires_in: 60,
    access_token: "synthetic-access", refresh_token: "discard"
};
const person = { id: "303", username: "discard" };

function offline(name, run) {
    test(name, async t => {
        const deny = () => { throw new Error("Unexpected I/O"); };
        const ambient = t.mock.method(globalThis, "fetch", deny);
        const listener = t.mock.method(Server.prototype, "listen", deny);
        const { createStagedDiscordBroker } = await import("../src/discordBroker.mjs");
        await run(t, createStagedDiscordBroker);
        assert.equal(ambient.mock.callCount(), 0);
        assert.equal(listener.mock.callCount(), 0);
    });
}

// A real fetch sets Response.url. Synthetic responses have no URL by default.
function at(url, response) {
    return Object.defineProperty(response, "url", { value: url });
}

function reply(url) {
    return at(url, Response.json(url === tokenUrl ? grant : person));
}

function fixture(create, respond = reply) {
    const requests = [], published = [];
    const config = {
        mode: "discord-staging", loginOrigin: "https://login.example", clientId: "101", now: () => 1000,
        fetch: async (url, init) => {
            requests.push({ url, ...init });
            return respond(url, init);
        },
        publish: (...args) => { published.push(args); }
    };
    async function start(overrides) {
        const browser = {};
        const broker = create({ ...config, ...overrides });
        const prompt = await broker.begin(browser, destination);
        const url = new URL(prompt.authorizationUrl);
        const state = url.searchParams.get("state");
        const query = new URLSearchParams({ code: "synthetic-code", state, iss: issuer });
        const callback = url.searchParams.get("redirect_uri") + "?" + query;
        const finish = (value = callback) => broker.finish(browser, value);
        return { url, callback, finish, cancel: prompt.cancel };
    }
    return { config, start, requests, published };
}

offline("staging is explicit, takes one trusted sign-in origin and never falls back to a secret or ambient transport", async (_, create) => {
    const { config, requests } = fixture(create);
    for (const change of [
        { mode: undefined }, { mode: "fixture" }, { fetch: undefined }, { clientId: "0" }, { now: null }, { publish: async () => {} },
        { clientSecret: "synthetic" }, { mockFetch: config.fetch }, { redirectUri: "https://other.example/oauth/discord/callback" },
        { tokenEndpoint: "https://other.example" },
        ...[undefined, "http://login.example", "https://Login.example", "https://login.example/", "https://login.example:443",
            "https://login.example?extra", "https://login.example#fragment", "https://127.0.0.1"].map(loginOrigin => ({ loginOrigin }))
    ]) assert.throws(() => create({ ...config, ...change }), /Invalid broker configuration/);
    const inherited = Object.create(config);
    assert.throws(() => create(inherited), /Invalid broker configuration/);
    assert.throws(() => create(null), /Invalid broker configuration/);
    const { createDiscordBroker } = await import("../src/discordBroker.mjs");
    assert.throws(() => createDiscordBroker(config), /Invalid broker configuration/);
    assert.equal(requests.length, 0);
});

offline("staging sends one secretless S256 form and redeems the private subject once, independently of Discord PKCE", async (t, create) => {
    const { config, start, requests } = fixture(create);
    const native = createNativeHandoff({ now: config.now });
    t.after(native.dispose);
    const owner = {}, proof = "A".repeat(43);
    const digest = value => createHash("sha256").update(value).digest("base64url");
    const pending = native.begin(owner, destination, digest(proof));
    const { url, finish } = await start({ loginOrigin: "https://second.example", publish: pending.publish });
    const redirect = "https://second.example/oauth/discord/callback";
    const params = url.searchParams;
    assert.equal(requests.length, 0);
    assert.equal(url.origin + url.pathname, issuer + "/api/oauth2/authorize");
    assert.equal(params.size, 8);
    assert.deepEqual(Object.fromEntries(params), {
        client_id: "101", redirect_uri: redirect, response_type: "code", scope: "identify", prompt: "consent",
        state: params.get("state"), code_challenge_method: "S256", code_challenge: params.get("code_challenge")
    });
    assert.match(params.get("state"), /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(params.get("code_challenge"), digest(proof));
    assert.ok(!url.href.includes(pending.requestId));
    assert.equal(await finish(), true);
    assert.equal(await finish(), false);
    assert.deepEqual(requests.map(r => [r.method, r.url, r.redirect, r.credentials]), [
        ["POST", tokenUrl, "manual", "omit"], ["GET", profileUrl, "manual", "omit"]
    ]);
    const [token, profile] = requests;
    assert.equal(token.headers.authorization, undefined);
    assert.match(token.headers["content-type"], /^application\/x-www-form-urlencoded\b/);
    for (const { headers } of requests) {
        assert.match(headers["user-agent"], /^DiscordBot \(.+?, .+\)/);
        assert.equal(headers.cookie, undefined);
    }
    const form = new URLSearchParams(token.body);
    const verifier = form.get("code_verifier");
    assert.equal(digest(verifier), params.get("code_challenge"));
    assert.equal(form.size, 5);
    assert.deepEqual(Object.fromEntries(form), {
        grant_type: "authorization_code", client_id: "101", code: "synthetic-code", redirect_uri: redirect, code_verifier: verifier
    });
    assert.equal(profile.headers.authorization, "Bearer " + grant.access_token);
    assert.equal(profile.body, undefined);
    assert.equal(await native.redeem({}, pending.requestId, proof), undefined);
    assert.deepEqual(await native.redeem(owner, pending.requestId, proof), { destination, subject: "303" });
    assert.equal(await native.redeem(owner, pending.requestId, proof), undefined);
});

offline("staging checks callback origin, state, issuer and consent before dispatch", async (_, create) => {
    const { start, requests, published } = fixture(create);
    for (const update of [
        value => value.replace("login.example", "other.example"), value => value + "&state=wrong",
        value => value.replace("state=", "state=no"), value => value.replace("discord.com", "other.example"),
        value => value.replace("code=synthetic-code", "error=access_denied")
    ]) {
        const { finish, callback, cancel } = await start();
        assert.equal(await finish(update(callback)), false);
        cancel();
    }
    assert.deepEqual(requests, []);
    assert.deepEqual(published, []);
});

offline("provider failures, redirects, unverified responses and broader grants stop without retry or private output", async (_, create) => {
    for (const endpoint of [tokenUrl, profileUrl]) {
        for (const failure of [
            () => { throw new Error("private provider diagnostic"); },
            () => Response.json(endpoint === tokenUrl ? grant : person),
            () => at(endpoint, Response.redirect(endpoint + "/other")),
            () => at(endpoint, new Response(JSON.stringify(endpoint === tokenUrl ? grant : person))),
            () => Object.defineProperty(reply(endpoint), "redirected", { value: true }),
            () => at(endpoint, Response.json({ error: "invalid_client" }, { status: 401 })),
            () => at(endpoint, Response.json({ error: "slow_down" }, { status: 429 })),
            () => at(endpoint, Response.json(endpoint === tokenUrl ? { ...grant, scope: "identify email" } : { ...person, bot: true })),
            ...[endpoint + "?extra", endpoint + "/", endpoint.replace("discord.com", "other.example")].map(url =>
                () => at(url, Response.json(endpoint === tokenUrl ? grant : person)))
        ]) {
            const { start, requests, published } = fixture(create, url => url === endpoint ? failure() : reply(url));
            const { finish } = await start();
            assert.equal(await finish(), false);
            assert.equal(await finish(), false);
            assert.equal(requests.length, endpoint === tokenUrl ? 1 : 2);
            assert.deepEqual(published, []);
        }
    }
});

offline("the 64 KiB limit covers declared and streamed bytes for both requests", async (_, create) => {
    for (const endpoint of [tokenUrl, profileUrl]) {
        for (const size of [65_536, 65_537]) {
            for (const declared of [true, false]) {
                const { start, published } = fixture(create, url => {
                    if (url !== endpoint) return reply(url);
                    const json = JSON.stringify(url === tokenUrl ? grant : person);
                    const headers = { "content-type": "application/json" };
                    if (declared) headers["content-length"] = String(size);
                    const body = new ReadableStream({
                        start(controller) {
                            controller.enqueue(Buffer.from(json));
                            if (!declared || size === 65_536) controller.enqueue(Buffer.alloc(size - json.length, 32));
                            controller.close();
                        }
                    });
                    return at(url, new Response(body, { headers }));
                });
                const { finish } = await start();
                assert.equal(await finish(), size === 65_536);
                assert.equal(published.length, size === 65_536 ? 1 : 0);
            }
        }
    }
});

offline("a cancel or ten-second request deadline stops stalled headers and bodies at either step", async (t, create) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const endpoint of [tokenUrl, profileUrl]) {
        for (const stage of ["headers", "body"]) {
            for (const reason of ["cancel", "timeout"]) {
                const entered = Promise.withResolvers();
                let cancelled = false;
                const { start, requests, published } = fixture(create, url => {
                    if (url !== endpoint) return reply(url);
                    if (stage === "headers") {
                        entered.resolve(true);
                        return new Promise(() => {});
                    }
                    const body = new ReadableStream({
                        pull() { entered.resolve(true); return new Promise(() => {}); },
                        cancel() { cancelled = true; }
                    }, { highWaterMark: 0 });
                    return at(url, new Response(body, { headers: { "content-type": "application/json" } }));
                });
                const { finish, cancel } = await start();
                const result = finish();
                assert.equal(await Promise.race([entered.promise, result.then(() => false)]), true);
                t.mock.timers.tick(9999);
                assert.equal(requests.at(-1).signal.aborted, false);
                if (reason === "timeout") t.mock.timers.tick(1);
                else cancel();
                assert.equal(await result, false);
                assert.equal(requests.at(-1).signal.aborted, true);
                assert.equal(cancelled, stage === "body");
                assert.equal(requests.length, endpoint === tokenUrl ? 1 : 2);
                assert.deepEqual(published, []);
            }
        }
    }
});
