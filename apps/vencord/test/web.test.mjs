import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
    resolve(name, context, next) {
        if (name === "./webHost" && context.parentURL.endsWith("?trusted"))
            return next('data:text/javascript,export const webHost="chat.example"');
        return next(/^\.\/\w+$/.test(name) ? name + ".ts" : name, context);
    }
});
const { createWebClient } = await import("../plugin/webClient.ts");
globalThis.VencordNative = {};
const disabled = await import("../plugin/api.ts");
const { api } = await import("../plugin/api.ts?trusted");
hooks.deregister();
delete globalThis.VencordNative;

const discovery = { version: 1, default: "retro", communities: { retro: "community" }, origin: "https://chat.example" };

test("web clients discover servers without Vencord globals and keep settings separate", async t => {
    const client = createWebClient("chat.example");
    const fetch = t.mock.method(globalThis, "fetch", async url =>
        Response.json(url.endsWith("/.well-known/communities") ? discovery : { id: "community", name: "Retro" }));
    assert.equal((await client.discover("chat.example")).name, "Retro");
    await assert.rejects(createWebClient("other.example").discover("chat.example"));
    assert.equal(fetch.mock.callCount(), 2);
});

test("web never follows an unconfigured host or a cross-origin discovery document", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ ...discovery, origin: "https://other.example" }));
    assert.equal(disabled.configured, false);
    await assert.rejects(disabled.api.community("chat.example"));
    await assert.rejects(api.community("other.example"));
    assert.equal(fetch.mock.callCount(), 0);
    await assert.rejects(api.community("chat.example"));
    assert.equal(fetch.mock.callCount(), 1);
});

test("web is credential-free, bounded, and read-only even after discovery", async t => {
    const docs = [discovery, { id: "community", name: "Retro" }, {
        channels: [{ id: "chat", name: "chat", topic: "", category: "Channels", type: "text" }], members: []
    }];
    const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
        assert.equal(new URL(url).origin, discovery.origin);
        assert.equal(options.credentials, "omit");
        assert.equal(options.redirect, "error");
        assert.equal(options.referrerPolicy, "no-referrer");
        return docs.length ? Response.json(docs.shift()) : new Response(" ".repeat(16384) + "{}");
    });
    const server = await api.community("chat.example");
    assert.equal(server.canSend, false);
    await assert.rejects(api.send("chat.example", server.origin, server.id, "chat", "hello", "nonce"), /Read-only/);
    assert.equal(fetch.mock.callCount(), 3);
    await assert.rejects(api.discover("chat.example"), /Oversized/);
});

test("web rejects a broken emoji in JSON metadata before requesting channels", async t => {
    const docs = [discovery, { id: "community", name: "Retro \uDFAE" }, { channels: [], members: [] }];
    const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(docs.shift()));
    await assert.rejects(api.community("chat.example"), /Invalid community metadata/);
    assert.equal(fetch.mock.callCount(), 2);
});
