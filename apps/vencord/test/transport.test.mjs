import assert from "node:assert/strict";
import dns from "node:dns";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import test from "node:test";

import example from "../../../packages/protocol/examples/discovery.json" with { type: "json" };

// Match Vencord's extensionless TypeScript imports when running directly in Node.
const hooks = registerHooks({
    resolve(specifier, context, next) {
        return next(/^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context);
    }
});
const { discover } = await import("../plugin/native.ts");
hooks.deregister();

const id = example.communities.retro;
const metadata = { id, name: "Retro Games" };
const json = doc => Buffer.from(JSON.stringify(doc));

// Exercise the exact lookup passed to the socket without contacting a host.
function simulate(t, replies, records = []) {
    const requests = [];
    const v4 = "1.1.1.1";
    const v6 = "2606:4700:4700::1111";
    t.mock.method(dns, "lookup", (_hostname, options, done) => {
        assert.equal(options.all, true);
        const addresses = records.shift() ?? [requests.length === 1 ? v4 : v6];
        done(null, addresses.map(address => ({ address, family: isIP(address) })));
    });
    t.mock.method(https, "get", (options, onResponse) => {
        const request = new EventEmitter();
        requests.push(options);
        queueMicrotask(() => {
            const all = requests.length === 1;
            options.lookup(options.hostname, { all }, (error, result, family) => {
                if (error) return request.emit("error", error);
                assert.deepEqual(all ? result : [{ address: result, family }], all
                    ? [{ address: v4, family: 4 }]
                    : [{ address: v6, family: 6 }]);
                const { status = 200, headers = {}, chunks } = replies.shift();
                const response = Readable.from(chunks);
                response.statusCode = status;
                response.headers = headers;
                onResponse(response);
            });
        });
        return request;
    });
    return requests;
}

test("uses anonymous, fixed HTTPS requests and one deadline for both documents", async t => {
    const body = json(example);
    const requests = simulate(t, [
        { chunks: [body, Buffer.alloc(16384 - body.length, " ")] },
        { chunks: [json(metadata)] }
    ]);
    assert.deepEqual(await discover(null, "GAMES.EXAMPLE/retro"), {
        domain: "games.example", origin: example.origin, ...metadata
    });
    assert.deepEqual(requests.map(({ hostname, path }) => [hostname, path]), [
        ["games.example", "/.well-known/communities"],
        ["chat.host.example", `/v1/communities/${id}`]
    ]);
    for (const options of requests) {
        assert.equal(options.port, 443);
        assert.equal(options.agent, false);
        assert.equal(options.rejectUnauthorized, true);
        assert.deepEqual(options.headers, { Accept: "application/json" });
        assert.equal(options.signal, requests[0].signal);
    }
});

test("rejects mixed DNS answers with private, reserved or mapped addresses", async t => {
    const blocked = [
        "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.31.0.1",
        "192.0.0.1", "192.0.2.1", "192.168.0.1", "198.18.0.1", "198.51.100.1", "203.0.113.1",
        "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "64:ff9b::a00:1",
        "2001::1", "2001:db8::1", "2002:7f00:1::1", "3fff::1", "fd00::1", "fe80::1", "ff02::1"
    ];
    simulate(t, [], blocked.map(ip => ["1.1.1.1", ip]));
    for (const ip of blocked) await assert.rejects(discover(null, "games.example"), /public HTTPS/, ip);
});

test("checks DNS again for metadata even when the domain is unchanged", async t => {
    simulate(t, [{ chunks: [json(example)] }], [["1.1.1.1"], ["127.0.0.1"]]);
    await assert.rejects(discover(null, "chat.host.example"), /public HTTPS/);
});

test("stops at redirects and malformed responses, and counts streamed bytes", async t => {
    const requests = simulate(t, [
        { status: 302, chunks: [json(example)] },
        { chunks: [Buffer.from("{")] },
        { headers: { "content-length": "16385" }, chunks: [] },
        { chunks: [json(example)] },
        { chunks: [json(metadata), Buffer.alloc(16384, " ")] }
    ]);
    await assert.rejects(discover(null, "games.example"), /302/);
    await assert.rejects(discover(null, "games.example"), /Invalid JSON/);
    await assert.rejects(discover(null, "games.example"), /16 KiB/);
    await assert.rejects(discover(null, "games.example"), /16 KiB/);
    assert.equal(requests.length, 5);
});

test("aborts a stalled lookup", async t => {
    const controller = new AbortController();
    t.mock.method(AbortSignal, "timeout", ms => {
        assert.equal(ms, 5000);
        return controller.signal;
    });
    t.mock.method(dns, "lookup", () => {});
    const pending = discover(null, "games.example");
    controller.abort();
    await assert.rejects(pending, /timed out/);
});
