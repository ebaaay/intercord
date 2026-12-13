import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { after, mock } from "node:test";

import { createDiscordBroker } from "../src/discordBroker.mjs";

// Nothing in this suite opens a listener or contacts Discord. Even an
// accidental fall-through in the OAuth client must fail the suite.
const ambient = mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network call"); });
after(() => {
    assert.equal(ambient.mock.callCount(), 0);
    ambient.mock.restore();
});

const clientId = "101";
const clientSecret = "synthetic-only";
const redirectUri = "https://login.example/oauth/discord/callback";
const target = { origin: "https://chat.example", communityId: "retro" };
const issuer = "https://discord.com";
const tokenUrl = issuer + "/api/oauth2/token";
const userUrl = issuer + "/api/v10/users/@me";
const tokens = {
    token_type: "Bearer", access_token: "synthetic-access", refresh_token: "synthetic-refresh",
    scope: "identify", expires_in: 604800
};
const person = { id: "202", username: "discard", avatar: "discard" };

function reply(url) {
    if (url === tokenUrl) return Response.json(tokens);
    if (url === userUrl) return Response.json(person);
    throw new Error("Unexpected test destination");
}

function fixture(respond = reply) {
    const requests = [];
    const published = [];
    const clock = { value: 1000 };
    const config = {
        clientId, clientSecret, redirectUri,
        now: () => clock.value,
        mockFetch: async (url, init) => {
            requests.push({ url, ...init });
            return respond(url);
        },
        publish: (...args) => { published.push(args); }
    };
    return { broker: createDiscordBroker(config), config, clock, published, requests };
}

function callback(prompt, update = () => {}) {
    const state = new URL(prompt.authorizationUrl).searchParams.get("state");
    const params = new URLSearchParams({ state, iss: issuer, code: "synthetic-code" });
    update(params);
    return redirectUri + "?" + params;
}

test("exact identify request, independent S256 proof, one Basic exchange and one private subject", async () => {
    const { broker, requests, published, config } = fixture();
    const browser = {};
    const approved = { ...target };
    const pending = broker.begin(browser, approved);
    approved.origin = "https://other.example";
    config.redirectUri = "https://other.example/oauth/discord/callback";
    const prompt = await pending;
    const url = new URL(prompt.authorizationUrl);
    const state = url.searchParams.get("state");
    const challenge = url.searchParams.get("code_challenge");
    assert.equal(url.origin + url.pathname, issuer + "/api/oauth2/authorize");
    assert.match(state, /^[A-Za-z0-9_-]{43}$/);
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(state, challenge);
    assert.equal(url.searchParams.size, 8);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "identify",
        prompt: "consent", state, code_challenge_method: "S256", code_challenge: challenge
    });
    assert.equal(requests.length, 0);
    const result = callback(prompt);
    assert.equal(await broker.finish(browser, result), true);
    assert.equal(await broker.finish(browser, result), false);
    assert.deepEqual(requests.map(r => [r.method, r.url, r.redirect]), [
        ["POST", tokenUrl, "manual"], ["GET", userUrl, "manual"]
    ]);
    const [token, profile] = requests;
    const [scheme, basic] = token.headers.authorization.split(" ");
    assert.equal(scheme, "Basic");
    const pair = Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent);
    assert.deepEqual(pair, [clientId, clientSecret]);
    assert.match(token.headers["content-type"], /^application\/x-www-form-urlencoded\b/);
    const form = new URLSearchParams(token.body);
    const verifier = form.get("code_verifier");
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
    assert.equal(form.size, 4);
    assert.deepEqual(Object.fromEntries(form), {
        grant_type: "authorization_code", redirect_uri: redirectUri, code: "synthetic-code", code_verifier: verifier
    });
    assert.equal(profile.headers.authorization, "Bearer " + tokens.access_token);
    assert.equal(profile.body, undefined);
    assert.deepEqual(published, [[target, person.id]]);
    assert.ok(Object.isFrozen(published[0][0]));
});

test("explicit fixture configuration and an approved canonical destination are required", async () => {
    const { broker, config, requests } = fixture();
    for (const invalid of [
        { clientId: "0" }, { clientSecret: "" }, { mockFetch: undefined }, { mockFetch: globalThis.fetch },
        { now: null }, { publish: async () => {} },
        ...["http://login.example", "https://Login.example", "https://login.example:443", "https://127.0.0.1",
            "https://user@login.example", "https://login.example/extra"].map(origin => ({ redirectUri: origin + "/oauth/discord/callback" })),
        { redirectUri: redirectUri + "?next=other" }, { redirectUri: redirectUri + "#" }
    ]) assert.throws(() => createDiscordBroker({ ...config, ...invalid }), /Invalid broker configuration/);
    for (const session of [undefined, "browser", 123, []]) assert.equal(await broker.begin(session, target), undefined);
    for (const change of [{ communityId: "" }, { origin: "https://chat.example/" }, { origin: "http://chat.example" }]) {
        assert.equal(await broker.begin({}, { ...target, ...change }), undefined);
    }
    assert.equal(requests.length, 0);
});

test("browser identity, callback and fresh state bind one attempt without consuming another", async () => {
    const { broker, requests } = fixture();
    const a = {}, b = {};
    const first = await broker.begin(a, target);
    const second = await broker.begin(b, target);
    for (const key of ["state", "code_challenge"]) {
        assert.notEqual(new URL(first.authorizationUrl).searchParams.get(key), new URL(second.authorizationUrl).searchParams.get(key));
    }
    assert.equal(await broker.finish(b, callback(first)), false);
    assert.equal(await broker.finish({}, callback(first)), false);
    for (const raw of [
        callback(first, p => p.delete("state")), callback(first, p => p.append("state", "other")),
        callback(first).replace("login.example", "other.example"), callback(first).replace("callback?", "callback/?"),
        callback(first).replace("login.example", "login.example:443"), callback(first) + "#fragment"
    ]) assert.equal(await broker.finish(a, raw), false);
    assert.equal(requests.length, 0);
    assert.equal(await broker.finish(a, callback(first)), true);
    assert.equal(await broker.finish(b, callback(second)), true);
});

test("a bound denial or malformed authorization result consumes the attempt without an exchange", async () => {
    const { broker, requests } = fixture();
    const browser = {};
    for (const update of [
        p => p.delete("iss"), p => p.set("iss", issuer + "/"), p => p.set("iss", "https://other.example"),
        p => p.append("iss", issuer), p => p.delete("code"), p => p.set("code", ""),
        p => p.append("code", "another"), p => p.set("redirect_uri", "https://other.example"),
        p => { p.delete("code"); p.set("error", "access_denied"); }
    ]) {
        const prompt = await broker.begin(browser, target);
        assert.equal(await broker.finish(browser, callback(prompt, update)), false);
        assert.equal(await broker.finish(browser, callback(prompt)), false);
    }
    assert.equal(requests.length, 0);
});

test("replacement during challenge generation or before the callback invalidates only the previous attempt", async () => {
    const { broker } = fixture();
    const browser = {};
    const old = broker.begin(browser, target);
    const pending = broker.begin(browser, target);
    assert.equal(await old, undefined);
    const first = await pending;
    const latest = await broker.begin(browser, target);
    first.cancel();
    assert.equal(await broker.finish(browser, callback(first)), false);
    assert.equal(await broker.finish(browser, callback(latest)), true);
    const invalidated = await broker.begin(browser, target);
    assert.equal(await broker.begin(browser, { ...target, communityId: "" }), undefined);
    assert.equal(await broker.finish(browser, callback(invalidated)), false);
});

function paused(endpoint) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const context = fixture(async url => {
        if (url === endpoint) {
            entered.resolve();
            await release.promise;
        }
        return reply(url);
    });
    return { ...context, entered: entered.promise, release: release.resolve };
}

test("consume before the first await; a duplicate cannot disturb a pending success", async () => {
    const { broker, entered, release, requests, published } = paused(tokenUrl);
    const browser = {};
    const result = callback(await broker.begin(browser, target));
    const pending = broker.finish(browser, result);
    assert.equal(await broker.finish(browser, result), false);
    await entered;
    assert.equal(requests.length, 1);
    release();
    assert.equal(await pending, true);
    assert.equal(requests.length, 2);
    assert.deepEqual(published, [[target, person.id]]);
});

test("a cancel, replacement or deadline wins at either mocked request, even if the mock delivers late", async () => {
    for (const endpoint of [tokenUrl, userUrl]) {
        for (const action of ["cancel", "replacement", "expire"]) {
            const { broker, entered, release, clock, requests, published } = paused(endpoint);
            const browser = {};
            const prompt = await broker.begin(browser, target);
            const pending = broker.finish(browser, callback(prompt));
            await entered;
            let next;
            if (action === "cancel") prompt.cancel();
            if (action === "replacement") next = await broker.begin(browser, target);
            if (action === "expire") clock.value += 120_000;
            release();
            assert.equal(await pending, false);
            assert.equal(requests.length, endpoint === tokenUrl ? 1 : 2);
            assert.ok(requests.at(-1).signal.aborted);
            assert.equal(published.length, 0);
            if (next) assert.equal(await broker.finish(browser, callback(next)), true);
        }
    }
});

test("cancel before the OAuth client dispatches prevents even the first mock call", async () => {
    const { broker, requests, published } = fixture();
    const browser = {};
    const prompt = await broker.begin(browser, target);
    const pending = broker.finish(browser, callback(prompt));
    prompt.cancel();
    assert.equal(await pending, false);
    assert.equal(requests.length, 0);
    assert.equal(published.length, 0);
});

test("the final publication fence also covers a delayed profile body", async () => {
    const reading = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { broker, requests, published } = fixture(url => {
        if (url === tokenUrl) return reply(url);
        const body = new ReadableStream({
            async pull(controller) {
                reading.resolve();
                await release.promise;
                controller.enqueue(new TextEncoder().encode(JSON.stringify(person)));
                controller.close();
            }
        }, { highWaterMark: 0 });
        return new Response(body, { headers: { "content-type": "application/json" } });
    });
    const browser = {};
    const prompt = await broker.begin(browser, target);
    const pending = broker.finish(browser, callback(prompt));
    await reading.promise;
    broker.cancel(browser);
    release.resolve();
    assert.equal(await pending, false);
    assert.equal(requests.length, 2);
    assert.equal(published.length, 0);
});

test("the exclusive lifetime admits no clock rollback and an earlier token expiry also stops publication", async () => {
    for (const elapsed of [119_999, 120_000, -1, Infinity, NaN]) {
        const { broker, clock, requests } = fixture();
        const browser = {};
        const prompt = await broker.begin(browser, target);
        clock.value += elapsed;
        assert.equal(await broker.finish(browser, callback(prompt)), elapsed === 119_999);
        assert.equal(requests.length, elapsed === 119_999 ? 2 : 0);
    }
    const { broker, clock, published } = fixture(url => {
        if (url === tokenUrl) return Response.json({ ...tokens, expires_in: 1 });
        clock.value += 1000;
        return reply(url);
    });
    const browser = {};
    assert.equal(await broker.finish(browser, callback(await broker.begin(browser, target))), false);
    assert.equal(published.length, 0);
});

test("the fixed capacity includes preparing and in-flight attempts; cancellation and expiry free slots", async () => {
    const { broker, entered, release, clock } = paused(tokenUrl);
    const sessions = Array.from({ length: 64 }, () => ({}));
    const pending = sessions.map(browser => broker.begin(browser, target));
    assert.equal(await broker.begin({}, target), undefined);
    const prompts = await Promise.all(pending);
    const exchange = broker.finish(sessions[0], callback(prompts[0]));
    await entered;
    assert.equal(await broker.begin({}, target), undefined);
    broker.cancel(sessions[0]);
    release();
    assert.equal(await exchange, false);
    assert.ok(await broker.begin({}, target));
    assert.equal(await broker.begin({}, target), undefined);
    clock.value += 120_000;
    const fresh = await broker.begin({}, target);
    assert.ok(fresh);
    fresh.cancel();
});

test("missing, broader or unusable grants stop at the token step; retries require a new prompt", async () => {
    for (const change of [
        { scope: undefined }, { scope: "" }, { scope: "email" }, { scope: "identify email" }, { scope: "identify identify" },
        { token_type: "DPoP" }, { access_token: "" }, { access_token: "not valid" },
        { expires_in: 0 }, { expires_in: undefined }, { error: "invalid_grant" }
    ]) {
        const { broker, requests, published } = fixture(() => Response.json({ ...tokens, ...change }));
        const browser = {};
        const result = callback(await broker.begin(browser, target));
        assert.equal(await broker.finish(browser, result), false);
        assert.equal(await broker.finish(browser, result), false);
        assert.equal(requests.length, 1);
        assert.equal(published.length, 0);
    }
});

test("only a validated, immutable human subject reaches the private sink", async () => {
    for (const value of [null, {}, { id: 202 }, { id: "0202" }, { id: "0" }, { id: "18446744073709551616" },
        { ...person, bot: true }, { ...person, system: true }]) {
        const { broker, requests, published } = fixture(url => url === tokenUrl ? reply(url) : Response.json(value));
        const browser = {};
        assert.equal(await broker.finish(browser, callback(await broker.begin(browser, target))), false);
        assert.equal(requests.length, 2);
        assert.equal(published.length, 0);
    }
});

test("redirections, provider failures and private errors return only a generic denial", async () => {
    for (const failed of [tokenUrl, userUrl]) {
        for (const failure of [
            () => { throw new Error("synthetic provider failure"); },
            () => Response.redirect("https://other.example/"),
            () => Response.json({ error: "unauthorized" }, { status: 401 }),
            () => new Response("{}"), () => new Response("not JSON", { headers: { "content-type": "application/json" } })
        ]) {
            const { broker, published, requests } = fixture(url => url === failed ? failure() : reply(url));
            const browser = {};
            assert.equal(await broker.finish(browser, callback(await broker.begin(browser, target))), false);
            assert.equal(published.length, 0);
            assert.equal(requests.length, failed === tokenUrl ? 1 : 2);
        }
    }
    const browser = {};
    let called = 0;
    const broker = createDiscordBroker({ ...fixture().config, publish: () => { called++; throw new Error("private"); } });
    const result = callback(await broker.begin(browser, target));
    assert.equal(await broker.finish(browser, result), false);
    assert.equal(await broker.finish(browser, result), false);
    assert.equal(called, 1);
});

test("a mistakenly returned sink promise cannot publish a diagnostic or make an attempt reusable", async () => {
    const { config } = fixture();
    const broker = createDiscordBroker({ ...config, publish: () => Promise.reject(new Error("synthetic sink failure")) });
    const browser = {};
    const result = callback(await broker.begin(browser, target));
    assert.equal(await broker.finish(browser, result), false);
    assert.equal(await broker.finish(browser, result), false);
});
