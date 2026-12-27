import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import https, { createServer } from "node:https";
import { registerHooks } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { ephemeralTls } from "../../../services/identity/test/ephemeralTls.mjs";
import { createRuntime, modules } from "./componentRuntime.mjs";

const hooks = registerHooks({
    resolve: (specifier, context, next) => next(context.parentURL?.includes("/vencord/plugin/") && /^\.\/\w+$/.test(specifier) ? specifier + ".ts" : specifier, context)
});
const { requestJson } = await import("../plugin/hostTransport.ts");
const { createMemberRoute } = await import("../plugin/memberRoute.ts");
const { createUploads, UPLOAD_MAX_MS, UPLOAD_PAUSE_MS } = await import("../plugin/uploads.ts");
hooks.deregister();
const { deliverDraft, stopUploads, uploadDraftAttachments } = modules["./draft"];

const host = "intercord.test", body = JSON.stringify({ data: "A".repeat(6_000_000) });

// A real connection, because the progress comes from what the line takes.
async function server(t, answer) {
    const tls = ephemeralTls(host);
    const listening = createServer(tls, answer);
    listening.listen(0, "127.0.0.1");
    await once(listening, "listening");
    t.after(() => {
        listening.closeAllConnections();
        listening.close();
    });
    const { port } = listening.address();
    return ({ signal, moved }) => requestJson({
        method: "POST", path: "/v1/communities/retro/attachments", hostname: "127.0.0.1", port, servername: host, ca: tls.ca, agent: false, signal,
        headers: { Host: host, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, signal, 1024, body, "secret-token", true, moved);
}

async function slowly(request) {
    for await (const chunk of request) await delay(chunk.length && 50);
}

function reply(response, status, doc) {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(doc));
}

test("an upload follows the speed of the host, and the whole file arrives", async t => {
    let received = "";
    const send = await server(t, async (request, response) => {
        request.setEncoding("utf8");
        for await (const chunk of request) {
            if (received.length < 2_000_000) await delay(5);
            received += chunk;
        }
        reply(response, 200, { ok: true });
    });
    const uploads = createUploads(), seen = [];
    const done = uploads.run("n", send).finally(() => clearInterval(timer));
    const timer = setInterval(() => seen.push(uploads.progress(["other", "n"])), 10);
    assert.deepEqual(await done, { ok: true });
    assert.equal(received, body);
    const steps = seen.filter(entry => entry?.total).map(({ sent, total }) => sent / total);
    assert.ok(new Set(steps).size > 3, "it is not all or nothing");
    assert.deepEqual(steps, steps.toSorted((a, b) => a - b));
    assert.equal(uploads.progress(["n"]), null);
});

test("a stopped upload closes its connection and says so", async t => {
    let closed;
    const gone = new Promise(resolve => { closed = resolve; });
    // Reads too slowly for the upload to finish.
    const send = await server(t, request => slowly(request).catch(closed));
    const uploads = createUploads();
    const sending = uploads.run("n", send);
    await assert.rejects(uploads.run("n", send), /being uploaded already/);
    while (!uploads.progress(["n"])?.sent) await delay(5);
    uploads.stop(["other"]);
    assert.ok(uploads.progress(["n"]));
    uploads.stop(["n"]);
    await assert.rejects(sending, { message: "Upload stopped" });
    await gone;
});

test("an early refusal ends the upload", async t => {
    let closed;
    const gone = new Promise(resolve => { closed = resolve; });
    const send = await server(t, (request, response) => {
        request.socket.on("close", closed);
        slowly(request).catch(() => {});
        reply(response, 429, { error: "Too Many Requests", retryAfterMs: 2_000, reason: "burst" });
    });
    await assert.rejects(createUploads().run("n", send), error => error.limited.retryAfterMs === 2_000);
    await gone;
});

test("only a pause or a very long time ends an upload", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    function start() {
        let transfer;
        const sending = createUploads().run("n", given => {
            transfer = given;
            return new Promise((_, reject) => given.signal.addEventListener("abort", () => reject(new Error("timed out"))));
        });
        sending.catch(() => {});
        return { sending, transfer };
    }
    const paused = start();
    for (let i = 1; i <= 5; i++) {
        t.mock.timers.tick(UPLOAD_PAUSE_MS - 1);
        assert.equal(paused.transfer.signal.aborted, false);
        paused.transfer.moved(i, 10);
    }
    t.mock.timers.tick(UPLOAD_PAUSE_MS);
    await assert.rejects(paused.sending, /timed out/);

    const silent = start();
    t.mock.timers.tick(UPLOAD_PAUSE_MS);
    await assert.rejects(silent.sending, /timed out/, "nothing moved at all");

    const endless = start();
    for (let ms = 0; ms < UPLOAD_MAX_MS - 10_000; ms += 10_000) {
        t.mock.timers.tick(10_000);
        endless.transfer.moved(1, 10);
    }
    assert.equal(endless.transfer.signal.aborted, false);
    t.mock.timers.tick(10_000);
    await assert.rejects(endless.sending, /timed out/);
});

test("whatever the answer, nothing goes on after it", async () => {
    for (const end of [async () => "ok", async () => { throw new Error("refused"); }]) {
        let transfer;
        await createUploads().run("n", given => { transfer = given; return end(); }).catch(() => {});
        assert.equal(transfer.signal.aborted, true);
        transfer.moved(1, 2);
    }
});

test("only other requests keep the short time limit", async t => {
    const limits = [], sent = [];
    t.mock.method(AbortSignal, "timeout", ms => { limits.push(ms); return new AbortController().signal; });
    t.mock.method(https, "request", options => {
        sent.push(options);
        return Object.assign(new EventEmitter(), { end() {}, write() {} });
    });
    const route = createMemberRoute("https://signin.example", {});
    const { signal } = new AbortController(), upload = new AbortController();
    const request = { method: "POST", path: "/v1/x", body: { data: "A" }, signal };
    void route.request("https://host.example", { ...request, upload: { signal: upload.signal, moved() {} } });
    assert.deepEqual(limits, []);
    upload.abort();
    assert.equal(sent[0].signal.aborted, true);
    void route.request("https://host.example", request);
    assert.deepEqual(limits, [5_000]);
});

test("stopping keeps the message and its files, and a repeat uses the same request", async () => {
    const files = ["one", "two"].map(nonce => ({ file: new File(["hello"], nonce + ".txt"), nonce }));
    const receipts = new WeakMap(), sent = [];
    let draft = { text: "Hello", attachments: files }, stop = true;
    const update = change => { draft = typeof change === "function" ? change(draft) : change; };
    const send = async (_draft, nonce) => {
        const ids = await uploadDraftAttachments(files, receipts, () => true, async (entry, check) => {
            // Between two files nothing is on its way that could be stopped.
            if (stop && entry === files[1]) stopUploads(files);
            check();
            sent.push(entry.nonce);
            return "id-" + entry.nonce;
        });
        sent.push([nonce, ids]);
    };
    assert.equal(await deliverDraft(draft, update, send), false);
    assert.deepEqual([draft.text, draft.attachments, draft.unsent, sent], ["Hello", files, true, ["one"]]);
    const { failedNonce } = draft;
    stop = false;
    assert.equal(await deliverDraft(draft, update, send), true);
    assert.deepEqual(sent, ["one", "two", [failedNonce, ["id-one", "id-two"]]]);

    draft = { text: "Hello" };
    await deliverDraft(draft, update, async () => { throw new Error("Error invoking remote method 'x': Error: Upload stopped"); });
    assert.equal(draft.unsent, true, "as Electron passes it on");
    await deliverDraft(draft, update, async () => { throw new Error("Member request failed"); });
    assert.equal(draft.unsent, undefined, "nobody knows whether this one was sent");
});

test("the composer shows the file, how far it is, and a way to stop", async () => {
    let tick;
    const calls = [], ui = createRuntime({ globals: { setInterval: run => { tick = run; return 1; }, clearInterval() {} } });
    const files = ["one", "two"].map(nonce => ({ file: new File(["hello"], nonce + ".txt"), nonce }));
    const done = new WeakMap([[files[0], "att"]]);
    const { UploadStatus } = ui.load("UploadStatus.tsx", "UploadStatus", {
        attachmentApi: {
            attachmentProgress: async (...args) => { calls.push(args); return { nonce: "two", sent: 456, total: 1000 }; },
            stopAttachmentUploads: async (...args) => { calls.push(["stop", ...args]); }
        }
    });
    const show = () => ui.render(UploadStatus, { files, done, visit: "visit" });
    show();
    assert.match(ui.text(), /Uploading two\.txt \(2 of 2\)0%/);
    await tick();
    await ui.settle();
    assert.match(ui.text(), /45%/);
    assert.equal(ui.find("Upload of two.txt").props.value, 45);
    assert.deepEqual(Array.from(calls[0][1]), ["one", "two"]);
    ui.button("Stop upload").props.onClick();
    assert.equal(calls.at(-1)[0], "stop");
    done.set(files[1], "att");
    show();
    assert.equal(ui.text(), "Sending…");
    assert.equal(ui.button("Stop upload"), undefined, "the message is on its way");
});

test("the composer tells an unsent message from an unclear one", () => {
    const ui = createRuntime();
    const { Composer } = ui.load("Composer.tsx", "Composer", { Tooltip: ({ children }) => children[0]({}) });
    const channel = { id: "general", name: "general", type: "text", canSend: true };
    const server = { id: "retro", origin: "https://host.test", name: "Retro", canSend: true, members: [] };
    const show = draft => ui.render(Composer, { room: { channel, server }, people: [], update() {}, send() {}, sent() {}, draft: { text: "Hello", plain: true, failedNonce: "n", ...draft } });
    show({ unsent: true });
    assert.match(ui.text(), /This message wasn’t sent\. It was kept with its files\./);
    show({});
    assert.match(ui.text(), /Couldn’t confirm delivery/);
});
