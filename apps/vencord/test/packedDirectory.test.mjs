import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { gzipSync } from "node:zlib";

const hooks = registerHooks({
    resolve: (specifier, context, next) =>
        next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { createMemberRoute } = await import("../plugin/memberRoute.ts");
hooks.deregister();

const route = createMemberRoute("https://id.example", {});
const directory = "/v1/communities/retro/directory";

// `answer` gets the request's headers and returns the answer's headers and bytes.
function host(t, answer) {
    const sent = [], responses = [];
    t.mock.method(https, "request", (options, onResponse) => {
        sent.push(options);
        const request = new EventEmitter();
        request.end = () => {
            const { headers = {}, chunks } = answer(options);
            const response = Object.assign(Readable.from(chunks), { statusCode: 200, headers });
            responses.push(response);
            onResponse(response);
        };
        return request;
    });
    const read = (path = directory, limit = 5 * 1024 * 1024, method = "GET") =>
        route.request("https://host.example", { path, method, limit, credential: "secret", signal: new AbortController().signal });
    return { sent, responses, read };
}

test("only the directory is asked for in packed form, and a plain answer still works", async t => {
    const { sent, read } = host(t, () => ({ chunks: [Buffer.from('{"version":1}')] }));
    for (const path of [directory, directory + "?known=" + "a".repeat(1056), "/v1/communities/retro/roles", "/v1/communities/retro/directory-export"]) {
        assert.deepEqual(await read(path), { version: 1 });
    }
    await read(directory, 1024, "POST");
    assert.deepEqual(sent.map(({ headers }) => headers["Accept-Encoding"]), ["gzip", "gzip", undefined, undefined, undefined]);
});

test("a packed directory is unpacked, in any pieces", async t => {
    const doc = { version: 1, members: Array.from({ length: 2000 }, (_, n) => ({ id: "m_" + n, name: "ñ" + n })) };
    const bytes = gzipSync(JSON.stringify(doc)), headers = { "content-encoding": "gzip", "content-length": String(bytes.length) };
    const { read } = host(t, () => ({ headers, chunks: Array.from({ length: Math.ceil(bytes.length / 7) }, (_, n) => bytes.subarray(n * 7, n * 7 + 7)) }));
    assert.deepEqual(await read(), doc);
});

test("the size limit counts unpacked bytes and stops the unpacking", async t => {
    const headers = { "content-encoding": "gzip" };
    // Each part is 16 MiB of spaces in 16 KiB, and more keep coming.
    const part = gzipSync(Buffer.alloc(16 * 1024 * 1024, " "));
    const { read, responses } = host(t, () => ({ headers, chunks: (function* () {
        for (let n = 0; n < 1000; n++) yield part;
    })() }));
    await assert.rejects(read(directory, 512 * 1024), /exceeds 512 KiB/);
    await setImmediate();
    assert.equal(responses[0].destroyed, true, "nothing more is read");
    assert.equal(responses[0].readableEnded, false);
});

test("a damaged, cut off or unexpected packed answer fails", async t => {
    const good = gzipSync('{"version":1}'), headers = { "content-encoding": "gzip" };
    for (const [answer, path] of [
        [{ headers, chunks: [Buffer.from('{"version":1}')] }], [{ headers, chunks: [good.subarray(0, -9)] }],
        [{ headers: { "content-encoding": "br" }, chunks: [good] }], [{ headers, chunks: [good] }, "/v1/communities/retro/roles"]
    ]) {
        const { read } = host(t, () => answer);
        await assert.rejects(read(path), /Could not reach|Invalid JSON/);
        https.request.mock.restore();
    }
});
